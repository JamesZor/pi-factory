/**
 * E5-04 durable attempt ledger, identity hashing, strict record validation,
 * interruption recovery classification, and human reconciliation helpers.
 *
 * Pure state machine over injected `AttemptLedger` / `ResourceSlotManager` / checkpoint
 * persistence hooks. No real subprocesses, filesystem I/O, or trust writes.
 */
import {
	canonicalJson,
	sha256Hex,
	type ArtifactHandle,
	type ArtifactKind,
	type ArtifactTypeSpec,
	type AttemptIdentity,
	type AttemptRecord,
	type AttemptSpawnState,
	type AttemptStatus,
	type FlowCheckpoint,
	type GraphEdgeOptions,
	type NodeSpec,
	type ReplayPolicy,
	type SubGraphSpec,
	type VerdictRef,
} from "../types.ts";
import { parseEndpoint } from "../graph/validator.ts";
import { isProcessOrGroupAlive } from "./slots.ts";
import {
	MAX_ARTIFACT_BYTES_LIMIT,
	MAX_REPEAT_ITERATIONS,
	isPositiveBoundedInt,
	isVerdictRef,
	type ArtifactStore,
	type AttemptLedger,
	type BranchInputOutcome,
	type ExecutionBundle,
	type ReconciliationAction,
	type ReconciliationInput,
	type ResourceSlotManager,
	type SkipReason,
} from "./contracts.ts";

export const VALID_ATTEMPT_STATUSES: readonly AttemptStatus[] = Object.freeze([
	"pending",
	"admitted",
	"running",
	"succeeded",
	"rejected",
	"failed",
	"aborted",
	"uncertain",
	"reconciled",
]);

export const OPEN_ATTEMPT_STATUSES: readonly AttemptStatus[] = Object.freeze([
	"pending",
	"admitted",
	"running",
	"uncertain",
]);

export const REPLAY_POLICIES: readonly ReplayPolicy[] = Object.freeze([
	"never",
	"idempotent_only",
	"operator_only",
]);

export const RECONCILED_SAFE_TO_RETRY_CODE = "reconciled_safe_to_retry";
export const RECONCILED_ABORTED_SAFE_CODE = "reconciled_aborted_safe";
export const SUPERSEDED_BY_RETRY_CODE = "superseded_by_retry";
export const ADMISSION_STOPPED_CODE = "admission_stopped";

const VALID_SPAWN_STATES = new Set<AttemptSpawnState>([
	"reserved",
	"dispatch_possible",
	"child_registered",
]);

const VALID_RECONCILIATION_ACTIONS = new Set<ReconciliationAction>([
	"mark_failed_safe_to_retry",
	"mark_aborted_safe",
	"keep_blocked",
]);

const HEX_64 = /^[0-9a-f]{64}$/;

const REPLAY_RANK: Record<ReplayPolicy, number> = {
	idempotent_only: 0,
	operator_only: 1,
	never: 2,
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(obj: object, key: string): boolean {
	return Object.prototype.hasOwnProperty.call(obj, key);
}

function ownValue<V>(obj: Readonly<Record<string, V>> | undefined, key: string): V | undefined {
	return obj !== undefined && obj !== null && hasOwn(obj, key) ? obj[key] : undefined;
}

function setOwn<V>(obj: Record<string, V>, key: string, value: V): void {
	Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

function cloneJson<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function isHex64(value: unknown): value is string {
	return typeof value === "string" && HEX_64.test(value);
}

export function isValidAttemptStatus(value: unknown): value is AttemptStatus {
	return typeof value === "string" && (VALID_ATTEMPT_STATUSES as readonly string[]).includes(value);
}

export function isValidReplayPolicy(value: unknown): value is ReplayPolicy {
	return typeof value === "string" && (REPLAY_POLICIES as readonly string[]).includes(value);
}

export function isValidAttemptSpawnState(value: unknown): value is AttemptSpawnState {
	return typeof value === "string" && VALID_SPAWN_STATES.has(value as AttemptSpawnState);
}

export function isOpenAttemptStatus(status: AttemptStatus): boolean {
	return (OPEN_ATTEMPT_STATUSES as readonly string[]).includes(status);
}

/** Returns whichever replay policy is stricter (`never` > `operator_only` > `idempotent_only`). */
export function moreRestrictiveReplayPolicy(a: ReplayPolicy, b: ReplayPolicy): ReplayPolicy {
	return REPLAY_RANK[a] >= REPLAY_RANK[b] ? a : b;
}

// Attempt identity & digest helpers -----------------------------------------------------

export interface AttemptDigestInput {
	bundleSha256: string;
	policySha256: string;
	receiptDigest: string;
	binding: string;
	node: NodeSpec;
	subgraphHash: string | null;
	inputs: Readonly<Record<string, ArtifactHandle | BranchInputOutcome>>;
	iteration?: number;
}

/**
 * Canonical SHA-256 digest binding bundle, policy, approval receipt, enclosing graph binding,
 * node spec, optional subgraph revision, exact inputs (including skipped branch outcomes),
 * and repeat iteration.
 */
export function computeAttemptInputDigest(input: AttemptDigestInput): string {
	return sha256Hex(
		canonicalJson({
			v: 1,
			bundleSha256: input.bundleSha256,
			policySha256: input.policySha256,
			receiptDigest: input.receiptDigest,
			binding: input.binding,
			node: input.node,
			subgraph: input.subgraphHash,
			inputs: input.inputs,
			iteration: input.iteration ?? null,
		}),
	);
}

/** Deterministic, filesystem-safe attempt identifier for `(flowId, nodeKey, attemptNumber, inputDigest)`. */
export function createAttemptId(flowId: string, nodeKey: string, attemptNumber: number, inputDigest: string): string {
	const digest = sha256Hex(`${flowId}\0${nodeKey}\0${attemptNumber}\0${inputDigest}`).slice(0, 16);
	return `att-${attemptNumber}-${digest}`;
}

// Strict attempt record validation ------------------------------------------------------

export interface AttemptExpectedBinding {
	flowId?: string;
	bundleSha256?: string;
	policySha256?: string;
	/** When supplied, strictly requires `identity.receiptDigest` to match exactly. */
	receiptDigest?: string;
	/** When supplied, strictly requires `identity.attemptId === recordKey` (prevents key-swap forgery). */
	recordKey?: string;
	/** When true, strictly requires `identity.attemptId === createAttemptId(flowId, nodeKey, attemptNumber, inputDigest)`. */
	verifyDeterministicId?: boolean;
}

export type AttemptValidationResult =
	| { ok: true; record: AttemptRecord }
	| { ok: false; code: "invalid_attempt" | "identity_mismatch"; message: string };

export function validateAttemptRecord(value: unknown, expected?: AttemptExpectedBinding): AttemptValidationResult {
	const bad = (message: string, code: "invalid_attempt" | "identity_mismatch" = "invalid_attempt"): AttemptValidationResult => ({
		ok: false,
		code,
		message,
	});
	if (!isPlainRecord(value)) return bad("attempt record must be a plain object");
	const identity = value.identity;
	if (!isPlainRecord(identity)) return bad("attempt record missing identity object");

	if (!isNonEmptyString(identity.flowId)) return bad("attempt identity.flowId must be a non-empty string");
	if (!isNonEmptyString(identity.nodeKey)) return bad("attempt identity.nodeKey must be a non-empty string");
	if (!isNonEmptyString(identity.attemptId)) return bad("attempt identity.attemptId must be a non-empty string");
	if (!isPositiveBoundedInt(identity.attemptNumber, Number.MAX_SAFE_INTEGER)) {
		return bad("attempt identity.attemptNumber must be a positive integer");
	}
	if (!isHex64(identity.inputDigest)) return bad("attempt identity.inputDigest must be a 64-char hex sha256");
	if (!isHex64(identity.bundleSha256)) return bad("attempt identity.bundleSha256 must be a 64-char hex sha256");
	if (!isHex64(identity.policySha256)) return bad("attempt identity.policySha256 must be a 64-char hex sha256");
	if (identity.receiptDigest !== undefined && !isNonEmptyString(identity.receiptDigest)) {
		return bad("attempt identity.receiptDigest must be a non-empty string when present");
	}
	if (identity.iteration !== undefined && !isPositiveBoundedInt(identity.iteration, MAX_REPEAT_ITERATIONS)) {
		return bad(`attempt identity.iteration must be an integer in [1, ${MAX_REPEAT_ITERATIONS}]`);
	}

	if (!isValidReplayPolicy(value.replayPolicy)) return bad("attempt replayPolicy is invalid");
	if (!isValidAttemptStatus(value.status)) return bad(`attempt status ${JSON.stringify(value.status)} is invalid`);

	if (value.adapterId !== undefined && !isNonEmptyString(value.adapterId)) {
		return bad("attempt adapterId must be a non-empty string when present");
	}
	if (value.adapterKind !== undefined && value.adapterKind !== "command" && value.adapterKind !== "agent") {
		return bad("attempt adapterKind must be 'command' | 'agent' when present");
	}
	if (value.adapterKind === "agent" && value.replayPolicy === "idempotent_only") {
		return bad("agent adapter attempt must never declare replayPolicy 'idempotent_only'");
	}
	if (value.resourceLeaseId !== undefined && !isNonEmptyString(value.resourceLeaseId)) {
		return bad("attempt resourceLeaseId must be a non-empty string when present");
	}
	if (value.resourceName !== undefined && !isNonEmptyString(value.resourceName)) {
		return bad("attempt resourceName must be a non-empty string when present");
	}
	if (value.spawnState !== undefined && !isValidAttemptSpawnState(value.spawnState)) {
		return bad("attempt spawnState must be 'reserved' | 'dispatch_possible' | 'child_registered' when present");
	}
	if (value.pid !== undefined && !isPositiveBoundedInt(value.pid, Number.MAX_SAFE_INTEGER)) {
		return bad("attempt pid must be a positive integer when present");
	}
	if (value.pgid !== undefined && !isPositiveBoundedInt(value.pgid, Number.MAX_SAFE_INTEGER)) {
		return bad("attempt pgid must be a positive integer when present");
	}
	if (value.exitCode !== undefined && (typeof value.exitCode !== "number" || !Number.isInteger(value.exitCode))) {
		return bad("attempt exitCode must be an integer when present");
	}
	if (value.effectUncertain !== undefined && typeof value.effectUncertain !== "boolean") {
		return bad("attempt effectUncertain must be a boolean when present");
	}
	if (value.reconciledBy !== undefined && value.reconciledBy !== "human") {
		return bad("attempt reconciledBy must be 'human' when present");
	}
	if (value.outputs !== undefined && !isPlainRecord(value.outputs)) {
		return bad("attempt outputs must be a plain object when present");
	}
	if (value.verdict !== undefined && !isVerdictRef(value.verdict)) {
		return bad("attempt verdict is not a valid VerdictRef");
	}

	if (expected) {
		if (expected.recordKey !== undefined && identity.attemptId !== expected.recordKey) {
			return bad(`attempt map key '${expected.recordKey}' does not match identity.attemptId '${identity.attemptId}'`, "identity_mismatch");
		}
		if (expected.flowId !== undefined && identity.flowId !== expected.flowId) {
			return bad(`attempt flowId '${identity.flowId}' does not match expected '${expected.flowId}'`, "identity_mismatch");
		}
		if (expected.bundleSha256 !== undefined && identity.bundleSha256 !== expected.bundleSha256) {
			return bad(`attempt '${identity.attemptId}' bundleSha256 mismatch`, "identity_mismatch");
		}
		if (expected.policySha256 !== undefined && identity.policySha256 !== expected.policySha256) {
			return bad(`attempt '${identity.attemptId}' policySha256 mismatch`, "identity_mismatch");
		}
		if (expected.receiptDigest !== undefined) {
			if (!isNonEmptyString(expected.receiptDigest)) {
				return bad("expected receiptDigest must be a non-empty string", "identity_mismatch");
			}
			if (identity.receiptDigest !== expected.receiptDigest) {
				return bad(`attempt '${identity.attemptId}' receiptDigest mismatch`, "identity_mismatch");
			}
		}
		if (expected.verifyDeterministicId === true) {
			const expectedId = createAttemptId(identity.flowId, identity.nodeKey, identity.attemptNumber, identity.inputDigest);
			if (identity.attemptId !== expectedId) {
				return bad(
					`attempt '${identity.attemptId}' does not match deterministic identity for (${identity.flowId}, ${identity.nodeKey}, ${identity.attemptNumber}, inputDigest)`,
					"identity_mismatch",
				);
			}
		}
	}

	return { ok: true, record: value as unknown as AttemptRecord };
}

// Checkpoint-backed AttemptLedger -------------------------------------------------------

export interface CheckpointAttemptLedgerOptions {
	checkpoint: FlowCheckpoint;
	/** Durable persistence callback called after every write (propagates errors so callers fail closed). */
	persist?: (snapshot: FlowCheckpoint) => void | Promise<void>;
	/** Optional shared serializer to coordinate concurrent writes with a scheduler. */
	runSerialized?: <T>(fn: () => Promise<T>) => Promise<T>;
	now?: () => string;
}

const ALLOWED_TRANSITIONS: Readonly<Record<AttemptStatus, ReadonlySet<AttemptStatus>>> = Object.freeze({
	pending: new Set<AttemptStatus>(["pending", "admitted", "running", "succeeded", "rejected", "failed", "aborted", "uncertain", "reconciled"]),
	admitted: new Set<AttemptStatus>(["admitted", "running", "succeeded", "rejected", "failed", "aborted", "uncertain", "reconciled"]),
	running: new Set<AttemptStatus>(["running", "succeeded", "rejected", "failed", "aborted", "uncertain", "reconciled"]),
	uncertain: new Set<AttemptStatus>(["uncertain", "aborted", "reconciled"]),
	failed: new Set<AttemptStatus>(["failed", "aborted", "uncertain", "reconciled"]),
	aborted: new Set<AttemptStatus>(["aborted", "uncertain", "reconciled"]),
	succeeded: new Set<AttemptStatus>(["succeeded"]),
	rejected: new Set<AttemptStatus>(["rejected"]),
	reconciled: new Set<AttemptStatus>(["reconciled"]),
});

/**
 * Durable `AttemptLedger` backed by `checkpoint.workflowMeta.attempts`.
 * Serializes concurrent mutations so overlapping parallel branches never clobber attempt records.
 */
export class CheckpointAttemptLedger implements AttemptLedger {
	private readonly checkpoint: FlowCheckpoint;
	private readonly persistFn?: (snapshot: FlowCheckpoint) => void | Promise<void>;
	private readonly runSerializedFn?: <T>(fn: () => Promise<T>) => Promise<T>;
	private readonly now: () => string;
	private chain: Promise<void> = Promise.resolve();

	constructor(options: CheckpointAttemptLedgerOptions) {
		this.checkpoint = options.checkpoint;
		this.persistFn = options.persist;
		this.runSerializedFn = options.runSerialized;
		this.now = options.now ?? (() => new Date().toISOString());
	}

	private ensureMap(): Record<string, AttemptRecord> {
		if (!this.checkpoint.workflowMeta || typeof this.checkpoint.workflowMeta !== "object" || Array.isArray(this.checkpoint.workflowMeta)) {
			this.checkpoint.workflowMeta = {};
		}
		if (!this.checkpoint.workflowMeta.attempts || typeof this.checkpoint.workflowMeta.attempts !== "object" || Array.isArray(this.checkpoint.workflowMeta.attempts)) {
			this.checkpoint.workflowMeta.attempts = {};
		}
		return this.checkpoint.workflowMeta.attempts;
	}

	private serialize<T>(fn: () => Promise<T>): Promise<T> {
		if (this.runSerializedFn) return this.runSerializedFn(fn);
		const run = this.chain.then(fn);
		this.chain = run.then(() => undefined, () => undefined);
		return run;
	}

	private async flush(): Promise<void> {
		this.checkpoint.updatedAt = this.now();
		if (this.persistFn) {
			await this.persistFn(structuredClone(this.checkpoint));
		}
	}

	async recordIntent(record: AttemptRecord): Promise<void> {
		const check = validateAttemptRecord(record);
		if (!check.ok) throw new Error(`${check.code}: ${check.message}`);
		return this.serialize(async () => {
			const attempts = this.ensureMap();
			const id = record.identity.attemptId;
			if (hasOwn(attempts, id)) {
				throw new Error(`duplicate_attempt: attempt '${id}' already exists`);
			}
			setOwn(attempts, id, cloneJson(record));
			await this.flush();
		});
	}

	async updateAttempt(attemptId: string, patch: Partial<AttemptRecord>): Promise<AttemptRecord> {
		if (!isNonEmptyString(attemptId)) throw new Error("invalid_attempt: attemptId must be a non-empty string");
		if (!isPlainRecord(patch)) throw new Error("invalid_attempt: patch must be a plain object");
		if (hasOwn(patch, "identity")) {
			throw new Error("immutable_attempt_identity: attempt identity cannot be modified via updateAttempt");
		}
		return this.serialize(async () => {
			const attempts = this.ensureMap();
			const existing = ownValue(attempts, attemptId);
			if (!existing) throw new Error(`unknown_attempt: attempt '${attemptId}' does not exist`);
			const existingCheck = validateAttemptRecord(existing, { recordKey: attemptId });
			if (!existingCheck.ok) throw new Error(`${existingCheck.code}: ${existingCheck.message}`);

			const nextStatus = patch.status ?? existing.status;
			if (!isValidAttemptStatus(nextStatus)) {
				throw new Error(`invalid_attempt: status ${JSON.stringify(nextStatus)} is invalid`);
			}
			if (!ALLOWED_TRANSITIONS[existing.status].has(nextStatus)) {
				throw new Error(`invalid_attempt_transition: cannot transition '${attemptId}' from '${existing.status}' to '${nextStatus}'`);
			}
			if (existing.status === "reconciled") {
				throw new Error(`immutable_attempt: reconciled attempt '${attemptId}' cannot be modified`);
			}

			const merged: AttemptRecord = cloneJson({
				...existing,
				...patch,
				identity: existing.identity,
			});
			const check = validateAttemptRecord(merged, { recordKey: attemptId });
			if (!check.ok) throw new Error(`${check.code}: ${check.message}`);

			setOwn(attempts, attemptId, merged);
			await this.flush();
			return cloneJson(merged);
		});
	}

	async getAttempt(attemptId: string): Promise<AttemptRecord | undefined> {
		const attempts = this.checkpoint.workflowMeta?.attempts;
		if (!attempts || !isPlainRecord(attempts)) return undefined;
		const existing = ownValue(attempts, attemptId);
		return existing ? cloneJson(existing) : undefined;
	}

	async listNodeAttempts(flowId: string, nodeKey: string): Promise<AttemptRecord[]> {
		const attempts = this.checkpoint.workflowMeta?.attempts;
		if (!attempts || !isPlainRecord(attempts)) return [];
		const matched: AttemptRecord[] = [];
		for (const key of Object.keys(attempts)) {
			const rec = ownValue(attempts, key);
			if (!rec || !isPlainRecord(rec) || !isPlainRecord(rec.identity)) continue;
			if (rec.identity.flowId === flowId && rec.identity.nodeKey === nodeKey) {
				matched.push(cloneJson(rec));
			}
		}
		matched.sort((a, b) => a.identity.attemptNumber - b.identity.attemptNumber);
		return matched;
	}

	async listOpenAttempts(flowId: string): Promise<AttemptRecord[]> {
		const attempts = this.checkpoint.workflowMeta?.attempts;
		if (!attempts || !isPlainRecord(attempts)) return [];
		const open: AttemptRecord[] = [];
		for (const key of Object.keys(attempts)) {
			const rec = ownValue(attempts, key);
			if (!rec || !isPlainRecord(rec) || !isPlainRecord(rec.identity)) continue;
			if (rec.identity.flowId !== flowId) continue;
			if (isOpenAttemptStatus(rec.status) || rec.effectUncertain === true) {
				open.push(cloneJson(rec));
			}
		}
		open.sort((a, b) => {
			if (a.identity.nodeKey !== b.identity.nodeKey) return a.identity.nodeKey.localeCompare(b.identity.nodeKey);
			return a.identity.attemptNumber - b.identity.attemptNumber;
		});
		return open;
	}
}

// Recovery classification ---------------------------------------------------------------

export interface ClassifyNodeAttemptsInput {
	attempts: readonly AttemptRecord[];
	flowId: string;
	nodeKey: string;
	bundleSha256: string;
	policySha256: string;
	receiptDigest: string;
	inputDigest: string;
	iteration?: number;
	effectiveReplayPolicy: ReplayPolicy;
	activeLeaseAttemptIds: ReadonlySet<string>;
	/** True when the checkpoint claims this node is `done` (catches forged checkpoints without attempts). */
	checkpointClaimsDone?: boolean;
}

export type AttemptRecoveryDecision =
	| { action: "run_new"; nextAttemptNumber: number }
	| { action: "reuse"; attempt: AttemptRecord }
	| { action: "retry"; nextAttemptNumber: number; priorAttempt: AttemptRecord; reason: string }
	| { action: "block_needs_you"; attempt: AttemptRecord; reason: string; uncertainEffect: boolean; shouldMarkUncertain: boolean }
	| { action: "aborted"; attempt: AttemptRecord; reason: string }
	| { action: "fail"; attempt?: AttemptRecord; code: string; error: string };

/**
 * Classifies persisted attempts for `(flowId, nodeKey)` under strict bound identity rules.
 *
 * Guarantees:
 * - Missing or malformed expected identity (including `receiptDigest`) fails closed.
 * - Any `uncertain` / `effectUncertain` attempt blocks as `needs_you` until human reconciliation,
 *   even if inputs changed or the spec declares `idempotent_only`.
 * - Interrupted `pending` / `admitted` / `running` attempts only auto-retry when BOTH recorded
 *   and effective replay policies are `idempotent_only` AND no active lease holds the attempt.
 * - A checkpoint claiming `done` with no matching attempt record fails closed.
 */
export function classifyNodeAttempts(input: ClassifyNodeAttemptsInput): AttemptRecoveryDecision {
	if (
		!isNonEmptyString(input.flowId) ||
		!isNonEmptyString(input.nodeKey) ||
		!isHex64(input.bundleSha256) ||
		!isHex64(input.policySha256) ||
		!isNonEmptyString(input.receiptDigest) ||
		!isHex64(input.inputDigest) ||
		!isValidReplayPolicy(input.effectiveReplayPolicy)
	) {
		return {
			action: "fail",
			code: "missing_identity",
			error: `missing or malformed expected identity for node '${input.nodeKey}'`,
		};
	}

	const sorted: AttemptRecord[] = [];
	const seenIds = new Set<string>();
	for (const raw of input.attempts) {
		const check = validateAttemptRecord(raw, {
			flowId: input.flowId,
			bundleSha256: input.bundleSha256,
			policySha256: input.policySha256,
			receiptDigest: input.receiptDigest,
		});
		if (!check.ok) {
			return { action: "fail", code: check.code, error: check.message };
		}
		if (check.record.identity.nodeKey !== input.nodeKey) {
			return {
				action: "fail",
				attempt: check.record,
				code: "identity_mismatch",
				error: `attempt '${check.record.identity.attemptId}' nodeKey '${check.record.identity.nodeKey}' does not match '${input.nodeKey}'`,
			};
		}
		if (seenIds.has(check.record.identity.attemptId)) {
			return {
				action: "fail",
				attempt: check.record,
				code: "duplicate_attempt",
				error: `duplicate attempt '${check.record.identity.attemptId}' in node '${input.nodeKey}' history`,
			};
		}
		seenIds.add(check.record.identity.attemptId);
		sorted.push(check.record);
	}
	sorted.sort((a, b) => a.identity.attemptNumber - b.identity.attemptNumber);

	if (sorted.length === 0) {
		if (input.checkpointClaimsDone) {
			return {
				action: "fail",
				code: "forged_checkpoint",
				error: `checkpoint claims node '${input.nodeKey}' is done without a matching attempt record`,
			};
		}
		return { action: "run_new", nextAttemptNumber: 1 };
	}

	const latest = sorted[sorted.length - 1];
	const nextAttemptNumber = latest.identity.attemptNumber + 1;

	// Never ignore an uncertain or active open attempt anywhere in this node's history.
	for (const attempt of sorted) {
		if (attempt.status === "uncertain" || attempt.effectUncertain === true) {
			return {
				action: "block_needs_you",
				attempt,
				reason: attempt.error ?? `node '${input.nodeKey}' attempt '${attempt.identity.attemptId}' has uncertain effects`,
				uncertainEffect: true,
				shouldMarkUncertain: attempt.status !== "uncertain",
			};
		}
		if (attempt.status === "pending" || attempt.status === "admitted" || attempt.status === "running") {
			if (input.activeLeaseAttemptIds.has(attempt.identity.attemptId)) {
				return {
					action: "block_needs_you",
					attempt,
					reason: `node '${input.nodeKey}' attempt '${attempt.identity.attemptId}' still holds an active resource lease`,
					uncertainEffect: true,
					shouldMarkUncertain: true,
				};
			}
			const strictPolicy = moreRestrictiveReplayPolicy(attempt.replayPolicy, input.effectiveReplayPolicy);
			if (strictPolicy !== "idempotent_only") {
				return {
					action: "block_needs_you",
					attempt,
					reason: `interrupted ${strictPolicy} attempt '${attempt.identity.attemptId}' requires human reconciliation`,
					uncertainEffect: true,
					shouldMarkUncertain: true,
				};
			}
			if (attempt !== latest) {
				return {
					action: "block_needs_you",
					attempt,
					reason: `older open attempt '${attempt.identity.attemptId}' on node '${input.nodeKey}' requires human reconciliation`,
					uncertainEffect: true,
					shouldMarkUncertain: true,
				};
			}
		}
	}

	const sameInputs =
		latest.identity.inputDigest === input.inputDigest &&
		(latest.identity.iteration ?? null) === (input.iteration ?? null);

	if (sameInputs) {
		if (latest.status === "succeeded" || latest.status === "rejected") {
			return { action: "reuse", attempt: latest };
		}
		if (
			latest.status === "reconciled" &&
			latest.errorCode === RECONCILED_SAFE_TO_RETRY_CODE &&
			latest.reconciledBy === "human" &&
			latest.effectUncertain !== true
		) {
			return { action: "retry", nextAttemptNumber, priorAttempt: latest, reason: "human reconciled safe to retry" };
		}
		if (
			latest.status === "aborted" &&
			latest.errorCode === RECONCILED_ABORTED_SAFE_CODE &&
			latest.reconciledBy === "human"
		) {
			return { action: "aborted", attempt: latest, reason: latest.reconcileNote ?? "human reconciled as aborted safe" };
		}
		if (
			latest.status === "aborted" &&
			latest.errorCode === ADMISSION_STOPPED_CODE &&
			latest.spawnState === "reserved" &&
			latest.pid === undefined &&
			latest.pgid === undefined &&
			latest.effectUncertain !== true &&
			!input.activeLeaseAttemptIds.has(latest.identity.attemptId)
		) {
			return { action: "run_new", nextAttemptNumber };
		}
		if (latest.status === "pending" || latest.status === "admitted" || latest.status === "running") {
			return {
				action: "retry",
				nextAttemptNumber,
				priorAttempt: latest,
				reason: "replay-safe attempt interrupted after lease release",
			};
		}
		if (latest.status === "failed" || latest.status === "aborted") {
			const strictPolicy = moreRestrictiveReplayPolicy(latest.replayPolicy, input.effectiveReplayPolicy);
			if (strictPolicy === "idempotent_only" && !latest.effectUncertain) {
				return {
					action: "retry",
					nextAttemptNumber,
					priorAttempt: latest,
					reason: "replay-safe attempt failed cleanly without uncertain effects",
				};
			}
			return {
				action: "block_needs_you",
				attempt: latest,
				reason: `prior ${strictPolicy} attempt '${latest.identity.attemptId}' (${latest.status}) requires human reconciliation before retry`,
				uncertainEffect: false,
				shouldMarkUncertain: false,
			};
		}
		return {
			action: "block_needs_you",
			attempt: latest,
			reason: `attempt '${latest.identity.attemptId}' in status '${latest.status}' requires human reconciliation`,
			uncertainEffect: Boolean(latest.effectUncertain),
			shouldMarkUncertain: false,
		};
	}

	// Inputs changed (stale previous attempt). No open/uncertain attempts exist (checked above).
	if (
		latest.status === "succeeded" ||
		latest.status === "rejected" ||
		(latest.status === "reconciled" &&
			latest.errorCode === RECONCILED_SAFE_TO_RETRY_CODE &&
			latest.reconciledBy === "human" &&
			latest.effectUncertain !== true)
	) {
		return { action: "run_new", nextAttemptNumber };
	}
	if (latest.status === "pending" || latest.status === "admitted" || latest.status === "running") {
		return {
			action: "retry",
			nextAttemptNumber,
			priorAttempt: latest,
			reason: "replay-safe interrupted attempt superseded by new inputs after lease release",
		};
	}
	if (
		latest.status === "aborted" &&
		latest.errorCode === RECONCILED_ABORTED_SAFE_CODE &&
		latest.reconciledBy === "human"
	) {
		return { action: "aborted", attempt: latest, reason: latest.reconcileNote ?? "human reconciled as aborted safe" };
	}
	if (
		latest.status === "aborted" &&
		latest.errorCode === ADMISSION_STOPPED_CODE &&
		latest.spawnState === "reserved" &&
		latest.pid === undefined &&
		latest.pgid === undefined &&
		latest.effectUncertain !== true &&
		!input.activeLeaseAttemptIds.has(latest.identity.attemptId)
	) {
		return { action: "run_new", nextAttemptNumber };
	}
	const strictPolicy = moreRestrictiveReplayPolicy(latest.replayPolicy, input.effectiveReplayPolicy);
	if ((latest.status === "failed" || latest.status === "aborted") && strictPolicy === "idempotent_only" && !latest.effectUncertain) {
		return { action: "run_new", nextAttemptNumber };
	}
	return {
		action: "block_needs_you",
		attempt: latest,
		reason: `prior ${strictPolicy} attempt '${latest.identity.attemptId}' (${latest.status}) requires human reconciliation`,
		uncertainEffect: Boolean(latest.effectUncertain),
		shouldMarkUncertain: false,
	};
}

// Human reconciliation ------------------------------------------------------------------

/**
 * Explicitly reconciles an interrupted or uncertain attempt as a human operator.
 * Releases/reconciles any associated resource lease FIRST before marking safe to retry or abort.
 */
export async function reconcileAttempt(
	ledger: AttemptLedger,
	slots: ResourceSlotManager,
	input: ReconciliationInput,
	opts?: { repoId?: string },
): Promise<AttemptRecord> {
	if (input.by !== "human") throw new Error("reconciliation_unauthorized: reconciliation must be performed by 'human'");
	if (!VALID_RECONCILIATION_ACTIONS.has(input.action)) {
		throw new Error(`invalid_reconciliation: unknown action ${JSON.stringify(input.action)}`);
	}
	if (!isNonEmptyString(input.flowId) || !isNonEmptyString(input.nodeKey) || !isNonEmptyString(input.attemptId)) {
		throw new Error("invalid_reconciliation: flowId, nodeKey, and attemptId must be non-empty strings");
	}
	if (!isNonEmptyString(input.note) || input.note.trim().length === 0) {
		throw new Error("invalid_reconciliation: reconciliation note must be non-empty");
	}
	if (!isNonEmptyString(input.at)) {
		throw new Error("invalid_reconciliation: timestamp 'at' must be a non-empty string");
	}

	const attempt = await ledger.getAttempt(input.attemptId);
	if (!attempt) throw new Error(`unknown_attempt: attempt '${input.attemptId}' not found`);
	if (attempt.identity.flowId !== input.flowId || attempt.identity.nodeKey !== input.nodeKey) {
		throw new Error(`identity_mismatch: attempt '${input.attemptId}' does not match (${input.flowId}, ${input.nodeKey})`);
	}
	if (attempt.status === "succeeded" || attempt.status === "rejected" || attempt.status === "reconciled") {
		throw new Error(`invalid_reconciliation: attempt '${input.attemptId}' is already terminal (${attempt.status})`);
	}

	if (input.action === "keep_blocked") {
		return ledger.updateAttempt(input.attemptId, {
			status: "uncertain",
			effectUncertain: true,
			reconciledBy: "human",
			reconciledAt: input.at,
			reconcileNote: input.note,
		});
	}

	if (attempt.pid !== undefined || attempt.pgid !== undefined) {
		if (isProcessOrGroupAlive(attempt.pid, attempt.pgid)) {
			throw new Error(
				`child_still_alive: cannot reconcile attempt '${input.attemptId}' while recorded child ${attempt.pid ?? "?"} (pgid ${attempt.pgid ?? "?"}) may still be alive`,
			);
		}
	} else if (attempt.spawnState === "dispatch_possible" || attempt.spawnState === "child_registered") {
		throw new Error(
			`child_liveness_unknown: cannot reconcile attempt '${input.attemptId}' with spawnState '${attempt.spawnState}' and no confirmed child identity`,
		);
	}

	if (attempt.resourceLeaseId) {
		const reconciled = await slots.reconcileLease({
			leaseId: attempt.resourceLeaseId,
			by: "human",
			note: input.note,
			at: input.at,
			...(opts?.repoId !== undefined ? { expectedRepoId: opts.repoId } : {}),
			expectedFlowId: input.flowId,
			expectedAttemptId: input.attemptId,
		});
		if (!reconciled) {
			if (!opts?.repoId) {
				throw new Error(
					`lease_still_active: failed to reconcile lease '${attempt.resourceLeaseId}' for attempt '${input.attemptId}'`,
				);
			}
			const remaining = await slots.listLeases(opts.repoId);
			if (remaining.some((lease) => lease.leaseId === attempt.resourceLeaseId || lease.attemptId === attempt.identity.attemptId)) {
				throw new Error(
					`lease_still_active: failed to reconcile lease '${attempt.resourceLeaseId}' for attempt '${input.attemptId}'`,
				);
			}
		}
	}

	if (input.action === "mark_failed_safe_to_retry") {
		return ledger.updateAttempt(input.attemptId, {
			status: "reconciled",
			effectUncertain: false,
			reconciledBy: "human",
			reconciledAt: input.at,
			reconcileNote: input.note,
			errorCode: RECONCILED_SAFE_TO_RETRY_CODE,
			endedAt: attempt.endedAt ?? input.at,
		});
	}

	return ledger.updateAttempt(input.attemptId, {
		status: "aborted",
		effectUncertain: false,
		reconciledBy: "human",
		reconciledAt: input.at,
		reconcileNote: input.note,
		errorCode: RECONCILED_ABORTED_SAFE_CODE,
		endedAt: attempt.endedAt ?? input.at,
	});
}

// Adapter BranchInputOutcome verification & sanitization (E5-07b) -----------------------

const DANGEROUS_OUTCOME_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const PRESENT_OUTCOME_KEYS = new Set(["state", "port", "source", "handle"]);
const SKIPPED_OUTCOME_KEYS = new Set(["state", "port", "source", "reason", "verdict"]);
const VALID_SKIP_REASONS = new Set<SkipReason>(["verdict_reject", "verdict_pass", "upstream_skipped"]);

export type SanitizedInputOutcome =
	| {
			state: "present";
			port: string;
			source: string;
			kind: string;
			sha256: string;
			bytes?: number;
	  }
	| {
			state: "skipped";
			port: string;
			source: string;
			reason: SkipReason;
			verdictHandle?: {
				id: string;
				kind: "VerdictRef";
				sha256: string;
				bytes?: number;
				summary?: string;
			};
			verdict?: VerdictRef;
	  };

export interface VerifyAdapterInputOutcomesInput {
	bundle: ExecutionBundle;
	artifacts: ArtifactStore;
	flowId: string;
	nodeKey: string;
	adapterId: string;
	adapterKind: "command" | "agent";
	inputs: Readonly<Record<string, ArtifactHandle>>;
	inputOutcomes: Readonly<Record<string, BranchInputOutcome>> | undefined;
	declaredInputs: Readonly<Record<string, ArtifactKind>>;
	artifactTypes?: Readonly<Record<string, ArtifactTypeSpec>>;
	defaultMaxBytes: number;
}

export type VerifyAdapterInputOutcomesResult =
	| {
			ok: true;
			presentDeclaredInputs: Record<string, ArtifactKind>;
			inputOutcomes?: Record<string, SanitizedInputOutcome>;
	  }
	| {
			ok: false;
			code: string;
			message: string;
	  };

interface ResolvedBundleNode {
	graph: SubGraphSpec;
	prefix: string;
	node: NodeSpec;
	artifactTypes?: Readonly<Record<string, ArtifactTypeSpec>>;
}

interface ParsedEdgeInfo {
	from: string;
	fromEndpoint: NonNullable<ReturnType<typeof parseEndpoint>>;
	toPort: string;
	options?: GraphEdgeOptions;
}

function resolveNodeInBundle(bundle: ExecutionBundle, nodeKey: string): ResolvedBundleNode | undefined {
	if (!isNonEmptyString(nodeKey)) return undefined;
	const parts = nodeKey.split("/");
	if (parts.some((p) => p.length === 0)) return undefined;

	let graph: SubGraphSpec = bundle.workflow;
	let artifactTypes: Readonly<Record<string, ArtifactTypeSpec>> | undefined = bundle.workflow.artifacts;
	let prefix = "";

	for (let i = 0; i < parts.length - 1; i += 1) {
		const seg = parts[i]!;
		const hashIdx = seg.indexOf("#");
		if (hashIdx >= 0) {
			const loopNodeId = seg.slice(0, hashIdx);
			const iterStr = seg.slice(hashIdx + 1);
			if (!/^[1-9][0-9]*$/.test(iterStr)) return undefined;
			const iter = Number(iterStr);
			const loopNode = graph.nodes.find((n) => n.id === loopNodeId);
			if (!loopNode || loopNode.kind !== "loop" || loopNode.over !== "repeat" || !loopNode.repeat) return undefined;
			if (!isPositiveBoundedInt(iter, loopNode.repeat.maxIterations)) return undefined;
			const child = bundle.subgraphs.get(loopNode.subgraph);
			if (!child) return undefined;
			graph = child;
			artifactTypes = child.artifacts ?? artifactTypes;
			prefix += `${seg}/`;
		} else {
			const loopNode = graph.nodes.find((n) => n.id === seg);
			if (!loopNode || loopNode.kind !== "loop" || loopNode.over !== "once") return undefined;
			const child = bundle.subgraphs.get(loopNode.subgraph);
			if (!child) return undefined;
			graph = child;
			artifactTypes = child.artifacts ?? artifactTypes;
			prefix += `${seg}/`;
		}
	}

	const leafId = parts[parts.length - 1]!;
	const node = graph.nodes.find((n) => n.id === leafId);
	if (!node) return undefined;
	return { graph, prefix, node, artifactTypes };
}

function getIncomingEdges(graph: SubGraphSpec, nodeId: string): ParsedEdgeInfo[] | undefined {
	const out: ParsedEdgeInfo[] = [];
	for (const edge of graph.edges) {
		const toEp = parseEndpoint(edge[1]);
		if (!toEp || toEp.scope !== "node" || toEp.nodeId !== nodeId) continue;
		const fromEp = parseEndpoint(edge[0]);
		if (!fromEp) return undefined;
		out.push({ from: edge[0], fromEndpoint: fromEp, toPort: toEp.port, options: edge[2] });
	}
	return out;
}

function collectUpstreamConditionalTriggers(
	graph: SubGraphSpec,
	startNodeId: string,
): Array<{ from: string; mismatchStatus: "pass" | "reject" }> {
	const triggers: Array<{ from: string; mismatchStatus: "pass" | "reject" }> = [];
	const visited = new Set<string>();
	const stack = [startNodeId];
	while (stack.length > 0) {
		const cur = stack.pop()!;
		if (visited.has(cur)) continue;
		visited.add(cur);
		const incoming = getIncomingEdges(graph, cur) ?? [];
		for (const edge of incoming) {
			const when = edge.options?.when ?? "always";
			if (when === "verdict_pass") {
				triggers.push({ from: edge.from, mismatchStatus: "reject" });
			} else if (when === "verdict_reject") {
				triggers.push({ from: edge.from, mismatchStatus: "pass" });
			}
			if (edge.fromEndpoint.scope === "node" && !visited.has(edge.fromEndpoint.nodeId)) {
				stack.push(edge.fromEndpoint.nodeId);
			}
		}
	}
	return triggers;
}

function checkNodeMatchesAdapter(
	node: NodeSpec,
	adapterId: string,
	adapterKind: "command" | "agent",
	declaredInputs: Readonly<Record<string, ArtifactKind>>,
): string | undefined {
	if (adapterKind === "command") {
		if (node.kind !== "gate" || node.via !== "cmd" || node.adapter !== adapterId) {
			return `node '${node.id}' does not bind command adapter '${adapterId}'`;
		}
	} else if (node.kind !== "agent" || node.impl !== "adapter" || node.adapter !== adapterId) {
		return `node '${node.id}' does not bind agent adapter '${adapterId}'`;
	}
	const nodeInputs = node.inputs ?? {};
	const nodePorts = Object.keys(nodeInputs).sort();
	const declaredPorts = Object.keys(declaredInputs).sort();
	if (nodePorts.length !== declaredPorts.length) {
		return `node '${node.id}' declared inputs do not match adapter '${adapterId}'`;
	}
	for (let i = 0; i < nodePorts.length; i += 1) {
		const p = nodePorts[i]!;
		if (p !== declaredPorts[i] || ownValue(nodeInputs, p) !== ownValue(declaredInputs, p)) {
			return `node '${node.id}' input '${p}' does not match adapter '${adapterId}'`;
		}
	}
	return undefined;
}

/**
 * Validates optional adapter `inputOutcomes` before staging.
 *
 * Guarantees:
 * - When `inputOutcomes` is omitted (`undefined`), all `declaredInputs` remain strictly required
 *   so missing inputs continue failing in `ArtifactStore.stageAttemptInputs`.
 * - Skipped ports are permitted ONLY when `nodeKey` resolves in `bundle`, the graph edge declares
 *   `onSkipped: "pass_outcome"`, `source`/`port`/`reason` match, and the rejecting/passing
 *   `VerdictRef` evidence verifies through `ArtifactStore.readVerifiedBytes` for `flowId`.
 * - Validates structure, graph topology, and artifact evidence. Authoritative scheduler dispatch
 *   provenance is enforced separately by `verifyDispatchedAdapterInputOutcomes` in `scheduler.ts`.
 * - Output `SanitizedInputOutcome` strips all store/filesystem paths before reaching manifests or prompts.
 */
export async function verifyAdapterInputOutcomes(
	input: VerifyAdapterInputOutcomesInput,
): Promise<VerifyAdapterInputOutcomesResult> {
	const fail = (code: string, message: string): VerifyAdapterInputOutcomesResult => ({ ok: false, code, message });
	if (!isPlainRecord(input.declaredInputs) || !isPlainRecord(input.inputs)) {
		return fail("invalid_input_outcome", "declaredInputs and inputs must be plain objects");
	}
	if (input.inputOutcomes === undefined) {
		const presentDeclaredInputs: Record<string, ArtifactKind> = {};
		for (const port of Object.keys(input.declaredInputs)) {
			setOwn(presentDeclaredInputs, port, input.declaredInputs[port]!);
		}
		return { ok: true, presentDeclaredInputs, inputOutcomes: undefined };
	}
	if (!isPlainRecord(input.inputOutcomes)) {
		return fail("invalid_input_outcome", "inputOutcomes must be a plain object when provided");
	}
	if (!isPositiveBoundedInt(input.defaultMaxBytes, MAX_ARTIFACT_BYTES_LIMIT)) {
		return fail("size_exceeded", `defaultMaxBytes must be an integer in [1, ${MAX_ARTIFACT_BYTES_LIMIT}]`);
	}

	for (const key of Object.keys(input.inputs)) {
		if (DANGEROUS_OUTCOME_KEYS.has(key)) {
			return fail("invalid_input_outcome", `inputs contains forbidden key '${key}'`);
		}
	}
	for (const key of Object.keys(input.inputOutcomes)) {
		if (DANGEROUS_OUTCOME_KEYS.has(key)) {
			return fail("invalid_input_outcome", `inputOutcomes contains forbidden key '${key}'`);
		}
		if (!hasOwn(input.declaredInputs, key)) {
			return fail("extra_output", `undeclared port '${key}' supplied in inputOutcomes`);
		}
	}

	const declaredPorts = Object.keys(input.declaredInputs);
	const parsedPresent = new Map<string, { source: string; handle: ArtifactHandle }>();
	const parsedSkipped = new Map<string, { source: string; reason: SkipReason; verdict?: ArtifactHandle }>();

	for (const port of declaredPorts) {
		if (!hasOwn(input.inputOutcomes, port)) {
			return fail("invalid_input_outcome", `inputOutcomes is missing declared input port '${port}'`);
		}
		const raw = ownValue(input.inputOutcomes, port);
		if (!isPlainRecord(raw)) {
			return fail("invalid_input_outcome", `inputOutcomes['${port}'] must be a plain object`);
		}
		if (raw.port !== port) {
			return fail("invalid_input_outcome", `inputOutcomes['${port}'].port must match '${port}'`);
		}
		if (!isNonEmptyString(raw.source)) {
			return fail("invalid_input_outcome", `inputOutcomes['${port}'].source must be a non-empty string`);
		}

		if (raw.state === "present") {
			for (const k of Object.keys(raw)) {
				if (!PRESENT_OUTCOME_KEYS.has(k)) {
					return fail("invalid_input_outcome", `inputOutcomes['${port}'] contains unexpected key '${k}'`);
				}
			}
			if (!isPlainRecord(raw.handle)) {
				return fail("invalid_input_outcome", `inputOutcomes['${port}'].handle must be a plain object`);
			}
			if (!hasOwn(input.inputs, port) || input.inputs[port] === undefined) {
				return fail("invalid_handle", `present inputOutcomes['${port}'] missing matching handle in req.inputs`);
			}
			if (canonicalJson(raw.handle) !== canonicalJson(input.inputs[port])) {
				return fail("invalid_input_outcome", `inputOutcomes['${port}'].handle does not match req.inputs['${port}']`);
			}
			parsedPresent.set(port, { source: raw.source, handle: input.inputs[port]! });
		} else if (raw.state === "skipped") {
			for (const k of Object.keys(raw)) {
				if (!SKIPPED_OUTCOME_KEYS.has(k)) {
					return fail("invalid_input_outcome", `inputOutcomes['${port}'] contains unexpected key '${k}'`);
				}
			}
			if (typeof raw.reason !== "string" || !VALID_SKIP_REASONS.has(raw.reason as SkipReason)) {
				return fail("invalid_input_outcome", `inputOutcomes['${port}'].reason '${String(raw.reason)}' is invalid`);
			}
			if (hasOwn(input.inputs, port) && input.inputs[port] !== undefined) {
				return fail("invalid_input_outcome", `skipped port '${port}' must not also be supplied in req.inputs`);
			}
			if (raw.verdict !== undefined && !isPlainRecord(raw.verdict)) {
				return fail("invalid_input_outcome", `inputOutcomes['${port}'].verdict must be a plain object when present`);
			}
			parsedSkipped.set(port, {
				source: raw.source,
				reason: raw.reason as SkipReason,
				...(raw.verdict !== undefined ? { verdict: raw.verdict as unknown as ArtifactHandle } : {}),
			});
		} else {
			return fail("invalid_input_outcome", `inputOutcomes['${port}'].state must be 'present' or 'skipped'`);
		}
	}

	const resolved = resolveNodeInBundle(input.bundle, input.nodeKey);
	if (parsedSkipped.size > 0 && !resolved) {
		return fail("forged_skip", `cannot accept skipped input outcome: nodeKey '${input.nodeKey}' not found in bundle`);
	}

	const presentDeclaredInputs: Record<string, ArtifactKind> = {};
	const sanitized: Record<string, SanitizedInputOutcome> = {};

	if (!resolved) {
		for (const port of declaredPorts) {
			const kind = input.declaredInputs[port]!;
			const pres = parsedPresent.get(port)!;
			setOwn(presentDeclaredInputs, port, kind);
			setOwn(sanitized, port, {
				state: "present",
				port,
				source: pres.source,
				kind,
				sha256: pres.handle.sha256,
				...(pres.handle.bytes !== undefined ? { bytes: pres.handle.bytes } : {}),
			});
		}
		return { ok: true, presentDeclaredInputs, inputOutcomes: sanitized };
	}

	const bindErr = checkNodeMatchesAdapter(resolved.node, input.adapterId, input.adapterKind, input.declaredInputs);
	if (bindErr) {
		return fail("forged_skip", bindErr);
	}
	const incomingEdges = getIncomingEdges(resolved.graph, resolved.node.id);
	if (!incomingEdges) {
		return fail("forged_skip", `node '${input.nodeKey}' has malformed incoming edges in bundle`);
	}
	const incomingByPort = new Map<string, ParsedEdgeInfo>();
	for (const edge of incomingEdges) {
		if (incomingByPort.has(edge.toPort)) {
			return fail("forged_skip", `node '${input.nodeKey}' port '${edge.toPort}' has multiple incoming edges`);
		}
		incomingByPort.set(edge.toPort, edge);
	}

	const effectiveTypes = input.artifactTypes ?? resolved.artifactTypes;
	const verdictTypeSpec = effectiveTypes && hasOwn(effectiveTypes, "VerdictRef") ? effectiveTypes.VerdictRef : undefined;
	const verdictMaxBytes = Math.min(input.defaultMaxBytes, verdictTypeSpec?.maxBytes ?? input.defaultMaxBytes);

	const expectedSourceFor = (edge: ParsedEdgeInfo): string | undefined => {
		if (edge.fromEndpoint.scope === "in") return `$in.${edge.fromEndpoint.port}`;
		if (edge.fromEndpoint.scope === "node") return `${resolved.prefix}${edge.fromEndpoint.nodeId}`;
		return undefined;
	};

	const verifyVerdictEvidence = async (
		port: string,
		verdictHandle: ArtifactHandle | undefined,
	): Promise<{ ok: true; verdict: VerdictRef; handle: ArtifactHandle } | { ok: false; code: string; message: string }> => {
		if (!verdictHandle) {
			return { ok: false, code: "forged_skip", message: `skipped port '${port}' requires verified VerdictRef evidence` };
		}
		const res = await input.artifacts.readVerifiedBytes(verdictHandle, "VerdictRef", {
			expectedFlowId: input.flowId,
			maxBytes: verdictMaxBytes,
		});
		if (!res.ok) {
			return { ok: false, code: res.code, message: `skipped port '${port}' verdict evidence failed: ${res.message}` };
		}
		if (!res.verdict || !isVerdictRef(res.verdict)) {
			return { ok: false, code: "invalid_verdict", message: `skipped port '${port}' evidence is not a valid VerdictRef` };
		}
		if (!isNonEmptyString(verdictHandle.id) || !isHex64(verdictHandle.sha256)) {
			return { ok: false, code: "invalid_handle", message: `skipped port '${port}' verdict handle is malformed` };
		}
		return { ok: true, verdict: res.verdict, handle: verdictHandle };
	};

	for (const port of declaredPorts) {
		const edge = incomingByPort.get(port);
		if (!edge) {
			return fail("forged_skip", `node '${input.nodeKey}' port '${port}' has no incoming edge in bundle`);
		}
		const expectedSource = expectedSourceFor(edge);
		if (!expectedSource) {
			return fail("forged_skip", `node '${input.nodeKey}' port '${port}' has invalid incoming source '${edge.from}'`);
		}
		const kind = input.declaredInputs[port]!;
		const pres = parsedPresent.get(port);
		if (pres) {
			if (pres.source !== expectedSource) {
				return fail(
					"invalid_input_outcome",
					`inputOutcomes['${port}'].source '${pres.source}' does not match edge source '${expectedSource}'`,
				);
			}
			setOwn(presentDeclaredInputs, port, kind);
			setOwn(sanitized, port, {
				state: "present",
				port,
				source: pres.source,
				kind,
				sha256: pres.handle.sha256,
				...(pres.handle.bytes !== undefined ? { bytes: pres.handle.bytes } : {}),
			});
			continue;
		}

		const skip = parsedSkipped.get(port)!;
		if (edge.options?.onSkipped !== "pass_outcome") {
			return fail(
				"forged_skip",
				`port '${port}' edge does not declare onSkipped: 'pass_outcome' and cannot accept a skipped outcome`,
			);
		}
		if (skip.source !== expectedSource) {
			return fail(
				"forged_skip",
				`skipped port '${port}' source '${skip.source}' does not match edge source '${expectedSource}'`,
			);
		}

		const when = edge.options?.when ?? "always";
		let verifiedEvidence: { verdict: VerdictRef; handle: ArtifactHandle } | undefined;

		if (skip.reason === "verdict_reject" || skip.reason === "verdict_pass") {
			const expectedWhen = skip.reason === "verdict_reject" ? "verdict_pass" : "verdict_reject";
			if (when !== expectedWhen) {
				return fail(
					"forged_skip",
					`skipped port '${port}' reason '${skip.reason}' requires incoming edge condition '${expectedWhen}'`,
				);
			}
			const expectedStatus = skip.reason === "verdict_reject" ? "reject" : "pass";
			const ev = await verifyVerdictEvidence(port, skip.verdict);
			if (!ev.ok) return fail(ev.code, ev.message);
			if (ev.verdict.status !== expectedStatus) {
				return fail(
					"forged_skip",
					`skipped port '${port}' verdict status '${ev.verdict.status}' does not match skip reason '${skip.reason}'`,
				);
			}
			verifiedEvidence = { verdict: ev.verdict, handle: ev.handle };
		} else {
			if (edge.fromEndpoint.scope !== "node") {
				return fail("forged_skip", `skipped port '${port}' reason 'upstream_skipped' cannot apply to graph input '${edge.from}'`);
			}
			const triggers = collectUpstreamConditionalTriggers(resolved.graph, edge.fromEndpoint.nodeId);
			if (triggers.length === 0) {
				return fail(
					"forged_skip",
					`skipped port '${port}' upstream '${expectedSource}' has no conditional edge and cannot be skipped`,
				);
			}
			const ev = await verifyVerdictEvidence(port, skip.verdict);
			if (!ev.ok) return fail(ev.code, ev.message);
			if (!triggers.some((t) => t.mismatchStatus === ev.verdict.status)) {
				return fail(
					"forged_skip",
					`skipped port '${port}' verdict status '${ev.verdict.status}' cannot trigger upstream skip of '${expectedSource}'`,
				);
			}
			if (triggers.length === 1) {
				const triggerFrom = triggers[0]!.from;
				for (const otherEdge of incomingEdges) {
					if (otherEdge.from !== triggerFrom) continue;
					const otherPresent = parsedPresent.get(otherEdge.toPort);
					if (!otherPresent) continue;
					if (otherPresent.handle.id !== ev.handle.id || otherPresent.handle.sha256 !== ev.handle.sha256) {
						return fail(
							"forged_skip",
							`skipped port '${port}' verdict evidence does not match present input '${otherEdge.toPort}' from '${triggerFrom}'`,
						);
					}
				}
			}
			verifiedEvidence = { verdict: ev.verdict, handle: ev.handle };
		}

		const vh = verifiedEvidence.handle;
		setOwn(sanitized, port, {
			state: "skipped",
			port,
			source: skip.source,
			reason: skip.reason,
			verdictHandle: {
				id: vh.id,
				kind: "VerdictRef",
				sha256: vh.sha256,
				...(vh.bytes !== undefined ? { bytes: vh.bytes } : {}),
				...(vh.summary !== undefined ? { summary: vh.summary } : {}),
			},
			verdict: cloneJson(verifiedEvidence.verdict),
		});
	}

	return { ok: true, presentDeclaredInputs, inputOutcomes: sanitized };
}

export type { AttemptIdentity };
