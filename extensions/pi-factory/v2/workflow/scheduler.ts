/**
 * E5-04 bounded parallel workflow scheduler with conditional/skip routing,
 * bounded `repeat` loops, durable attempt tracking, cancellation, and recovery.
 *
 * Uses E5-01 injected contracts only (`ExecutionBundle`, `ArtifactStore`,
 * `AttemptLedger`, `ResourceSlotManager`, `WorkflowCancellationHandle`,
 * `CommandAdapterRunner`, `AgentAdapterRunner`).
 * No real subprocesses, concrete slot locking, or trust writes.
 */
import fs from "node:fs";
import path from "node:path";

import {
	canonicalJson,
	sha256Hex,
	type ArtifactHandle,
	type ArtifactKind,
	type AttemptIdentity,
	type AttemptRecord,
	type FlowCheckpoint,
	type FlowStatus,
	type GraphEdgeOptions,
	type GraphValidationIssue,
	type NodeSpec,
	type ReplayPolicy,
	type SubGraphSpec,
	type VerdictRef,
	type WorkflowCancellationReason,
	type WorkflowCancellationState,
	type WorkflowSpec,
} from "../types.ts";
import { setOwn, specSha256, type GraphNodeRunState } from "../graph/executor.ts";
import {
	ownPort,
	parseEndpoint,
	referencedSubgraphIds,
	topologicalOrder,
	validateWorkflowSpec,
} from "../graph/validator.ts";
import {
	DEFAULT_MAX_ARTIFACT_BYTES,
	DEFAULT_MAX_CONCURRENCY,
	MAX_CONCURRENCY_LIMIT,
	MAX_REPEAT_ITERATIONS,
	MAX_SUBGRAPH_DEPTH,
	MAX_TOTAL_EXPANSIONS_LIMIT,
	isCheckpointCompatible,
	isPositiveBoundedInt,
	isVerdictRef,
	type AdapterExecutionResult,
	type AgentAdapterRunner,
	type ArtifactStore,
	type BranchInputOutcome,
	type CheckpointCompatibilityExpected,
	type CheckpointCompatibilityResult,
	type CommandAdapterRunner,
	type ExecutionBundle,
	type GraphValidationOptions,
	type ResolvedAdapter,
	type ResourceSlotLease,
	type SkipReason,
	type WorkflowCancellationHandle,
	type WorkflowSchedulerOptions,
} from "./contracts.ts";
import {
	ADMISSION_STOPPED_CODE,
	SUPERSEDED_BY_RETRY_CODE,
	classifyNodeAttempts,
	computeAttemptInputDigest,
	createAttemptId,
	isOpenAttemptStatus,
	validateAttemptRecord,
} from "./attempts.ts";
import { isProcessOrGroupAlive } from "./slots.ts";

// Pure helpers & constructors -----------------------------------------------------------

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(obj: object, key: string): boolean {
	return Object.prototype.hasOwnProperty.call(obj, key);
}

function jsonClone<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}

// Module-private dispatch binding for scheduler-issued adapter inputOutcomes (E5-07b) ---
// No issuance helper is exported: only WorkflowScheduler may bind an active dispatch.

interface BoundDispatchInputOutcomes {
	readonly identityJson: string;
	readonly inputsJson: string;
	readonly outcomesJson: string;
	readonly identitySnapshot: unknown;
	readonly inputsSnapshot: unknown;
	readonly outcomesSnapshot: unknown;
	readonly adapterKind: "command" | "agent";
	readonly adapterId: string;
	readonly bundle: ExecutionBundle;
	readonly artifacts: ArtifactStore;
	readonly attemptDir: string;
	consumed: boolean;
}

const dispatchedInputBindings = new WeakMap<object, BoundDispatchInputOutcomes>();

function strictJsonValueEqual(raw: unknown, snapshot: unknown): boolean {
	if (snapshot === null || typeof snapshot === "boolean" || typeof snapshot === "string") {
		return raw === snapshot;
	}
	if (typeof snapshot === "number") {
		return typeof raw === "number" && Number.isFinite(raw) && raw === snapshot;
	}
	if (Array.isArray(snapshot)) {
		if (!Array.isArray(raw) || raw.length !== snapshot.length) return false;
		if (Object.getOwnPropertySymbols(raw).length !== 0) return false;
		for (let i = 0; i < snapshot.length; i += 1) {
			if (!hasOwn(raw, String(i)) || !strictJsonValueEqual(raw[i], snapshot[i])) return false;
		}
		return true;
	}
	if (!isPlainRecord(snapshot) || !isPlainRecord(raw)) return false;
	const proto = Object.getPrototypeOf(raw);
	if (proto !== Object.prototype && proto !== null) return false;
	if (Object.getOwnPropertySymbols(raw).length !== 0) return false;
	const rawKeys = Object.keys(raw);
	const snapKeys = Object.keys(snapshot);
	if (rawKeys.length !== snapKeys.length) return false;
	for (const key of snapKeys) {
		if (!hasOwn(raw, key)) return false;
		if (!strictJsonValueEqual(raw[key], snapshot[key])) return false;
	}
	return true;
}

function bindDispatchedInputOutcomes(input: {
	identity: AttemptIdentity;
	adapterKind: "command" | "agent";
	adapterId: string;
	bundle: ExecutionBundle;
	artifacts: ArtifactStore;
	attemptDir: string;
	inputs: Readonly<Record<string, ArtifactHandle>>;
	inputOutcomes: Readonly<Record<string, BranchInputOutcome>>;
}): () => void {
	const identityJson = canonicalJson(input.identity);
	const inputsJson = canonicalJson(input.inputs);
	const outcomesJson = canonicalJson(input.inputOutcomes);
	dispatchedInputBindings.set(input.identity, {
		identityJson,
		inputsJson,
		outcomesJson,
		identitySnapshot: JSON.parse(identityJson) as unknown,
		inputsSnapshot: JSON.parse(inputsJson) as unknown,
		outcomesSnapshot: JSON.parse(outcomesJson) as unknown,
		adapterKind: input.adapterKind,
		adapterId: input.adapterId,
		bundle: input.bundle,
		artifacts: input.artifacts,
		attemptDir: input.attemptDir,
		consumed: false,
	});
	return () => {
		dispatchedInputBindings.delete(input.identity);
	};
}

export interface VerifyDispatchedInputOutcomesRequest {
	identity: AttemptIdentity;
	adapterKind: "command" | "agent";
	adapterId: string;
	bundle: ExecutionBundle;
	artifacts: ArtifactStore;
	attemptDir: string;
	inputs: Readonly<Record<string, ArtifactHandle>>;
	inputOutcomes: Readonly<Record<string, BranchInputOutcome>> | undefined;
}

export type VerifyDispatchedInputOutcomesResult =
	| {
			ok: true;
			identity: AttemptIdentity;
			inputs: Readonly<Record<string, ArtifactHandle>>;
			inputOutcomes: Readonly<Record<string, BranchInputOutcome>> | undefined;
	  }
	| {
			ok: false;
			code: "forged_skip";
			message: string;
	  };

/**
 * Verifies that any adapter `inputOutcomes` payload matches an active, unconsumed
 * scheduler-issued dispatch binding for this exact identity, adapter, bundle, artifact
 * store, attemptDir, present inputs, and outcomes.
 *
 * When `inputOutcomes` is `undefined` and no active binding exists for `identity`,
 * non-skip callers pass through unchanged so existing staging rules continue to apply.
 * Returns fresh JSON-parsed snapshots when bound to prevent getter/mutation TOCTOU.
 */
export function verifyDispatchedAdapterInputOutcomes(
	req: VerifyDispatchedInputOutcomesRequest,
): VerifyDispatchedInputOutcomesResult {
	const fail = (message: string): VerifyDispatchedInputOutcomesResult => ({
		ok: false,
		code: "forged_skip",
		message,
	});
	const bound = isPlainRecord(req.identity) ? dispatchedInputBindings.get(req.identity) : undefined;
	if (!bound) {
		if (req.inputOutcomes === undefined) {
			return { ok: true, identity: req.identity, inputs: req.inputs, inputOutcomes: undefined };
		}
		return fail("inputOutcomes requires an active scheduler-issued dispatch binding");
	}
	if (bound.consumed) {
		return fail("dispatch binding for inputOutcomes was already consumed");
	}
	if (req.adapterKind !== bound.adapterKind || req.adapterId !== bound.adapterId) {
		return fail("inputOutcomes dispatch binding does not match adapter identity");
	}
	if (req.bundle !== bound.bundle) {
		return fail("inputOutcomes dispatch binding does not match execution bundle");
	}
	if (req.artifacts !== bound.artifacts) {
		return fail("inputOutcomes dispatch binding does not match artifact store");
	}
	if (req.attemptDir !== bound.attemptDir) {
		return fail("inputOutcomes dispatch binding does not match attemptDir");
	}
	if (!isPlainRecord(req.inputOutcomes)) {
		return fail("inputOutcomes must match the bound scheduler-issued plain object");
	}
	try {
		if (!strictJsonValueEqual(req.identity, bound.identitySnapshot)) {
			return fail("inputOutcomes dispatch binding does not match attempt identity");
		}
		if (!strictJsonValueEqual(req.inputs, bound.inputsSnapshot)) {
			return fail("inputOutcomes dispatch binding does not match present inputs");
		}
		if (!strictJsonValueEqual(req.inputOutcomes, bound.outcomesSnapshot)) {
			return fail("inputOutcomes does not match scheduler-bound branch outcomes");
		}
	} catch {
		return fail("inputOutcomes dispatch binding verification threw during comparison");
	}
	bound.consumed = true;
	return {
		ok: true,
		identity: JSON.parse(bound.identityJson) as AttemptIdentity,
		inputs: JSON.parse(bound.inputsJson) as Record<string, ArtifactHandle>,
		inputOutcomes: JSON.parse(bound.outcomesJson) as Record<string, BranchInputOutcome>,
	};
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

const SAFE_ATTEMPT_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

type AttemptDirResult =
	| { ok: true; attemptDir: string }
	| { ok: false; code: "path_escape"; message: string };

function isSameOrInsidePath(child: string, parent: string): boolean {
	if (child === parent) return true;
	const prefix = parent.endsWith(path.sep) ? parent : parent + path.sep;
	return child.startsWith(prefix);
}

function pathsOverlap(a: string, b: string): boolean {
	return isSameOrInsidePath(a, b) || isSameOrInsidePath(b, a);
}

function errnoCode(error: unknown): string | undefined {
	return error && typeof error === "object" ? (error as NodeJS.ErrnoException).code : undefined;
}

function resolveCanonicalPathSafe(
	targetPath: string,
): { ok: true; canonical: string; existingAncestor: string; existingStat: fs.Stats } | { ok: false; message: string } {
	const abs = path.resolve(targetPath);
	const tail: string[] = [];
	let current = abs;
	while (true) {
		let st: fs.Stats | undefined;
		try {
			st = fs.lstatSync(current, { throwIfNoEntry: false });
		} catch (error) {
			return { ok: false, message: `failed to inspect path '${current}': ${errorMessage(error)}` };
		}
		if (st) {
			let realAncestor: string;
			try {
				realAncestor = fs.realpathSync(current);
			} catch (error) {
				const code = errnoCode(error);
				if (code === "ENOENT" || code === "ELOOP") {
					return { ok: false, message: `unresolvable symlink while resolving path '${targetPath}'` };
				}
				return { ok: false, message: `failed to resolve path '${current}': ${errorMessage(error)}` };
			}
			let realStat: fs.Stats;
			try {
				realStat = fs.lstatSync(realAncestor);
			} catch (error) {
				return { ok: false, message: `failed to inspect resolved ancestor '${realAncestor}': ${errorMessage(error)}` };
			}
			const canonical = tail.length === 0 ? realAncestor : path.join(realAncestor, ...tail);
			return { ok: true, canonical, existingAncestor: realAncestor, existingStat: realStat };
		}
		const parent = path.dirname(current);
		if (parent === current) {
			return { ok: false, message: `cannot resolve ancestor for '${targetPath}'` };
		}
		tail.unshift(path.basename(current));
		current = parent;
	}
}

function checkExistingPrivateDir(
	dirPath: string,
	label: string,
	requireOwnerOnly = false,
): { ok: true; exists: boolean } | { ok: false; message: string } {
	let st: fs.Stats | undefined;
	try {
		st = fs.lstatSync(dirPath, { throwIfNoEntry: false });
	} catch (error) {
		return { ok: false, message: `failed to inspect ${label} '${dirPath}': ${errorMessage(error)}` };
	}
	if (!st) return { ok: true, exists: false };
	if (st.isSymbolicLink()) return { ok: false, message: `${label} must not be a symlink` };
	if (!st.isDirectory()) return { ok: false, message: `${label} is not a directory` };
	if ((st.mode & 0o002) !== 0) return { ok: false, message: `${label} must not be world-writable` };
	if (requireOwnerOnly && (st.mode & 0o077) !== 0) {
		return { ok: false, message: `${label} must not be group- or world-accessible` };
	}
	if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
		return { ok: false, message: `${label} is not owned by the current user` };
	}
	return { ok: true, exists: true };
}

/**
 * Allocates a deterministic, private, disjoint attempt directory as a sibling of the
 * canonical artifact store rootDir, namespaced by store root hash, flowId hash, and
 * attemptId. Read-only: never creates directories (fake stores never touch the filesystem)
 * and fails closed if no safe location can be verified.
 */
function allocateAttemptDir(
	rootDir: string,
	snapshotDir: string,
	flowId: string,
	attemptId: string,
): AttemptDirResult {
	const fail = (message: string): AttemptDirResult => ({ ok: false, code: "path_escape", message });

	if (typeof rootDir !== "string" || rootDir.length === 0 || rootDir.includes("\0") || !path.isAbsolute(rootDir)) {
		return fail("attemptDir allocation failed: artifact store rootDir must be an absolute non-empty path without NUL bytes");
	}
	if (!isNonEmptyString(flowId) || flowId.includes("\0")) {
		return fail("attemptDir allocation failed: flowId must be a non-empty string without NUL bytes");
	}
	if (!SAFE_ATTEMPT_SEGMENT_PATTERN.test(attemptId) || attemptId.includes("..")) {
		return fail("attemptDir allocation failed: attemptId is not a safe path segment");
	}

	const absRoot = path.resolve(rootDir);
	let rootLstat: fs.Stats | undefined;
	try {
		rootLstat = fs.lstatSync(absRoot, { throwIfNoEntry: false });
	} catch (error) {
		return fail(`attemptDir allocation failed: unable to inspect artifact rootDir: ${errorMessage(error)}`);
	}
	if (rootLstat?.isSymbolicLink()) {
		return fail("attemptDir allocation failed: artifact store rootDir must not be a symlink");
	}
	if (rootLstat && !rootLstat.isDirectory()) {
		return fail("attemptDir allocation failed: artifact store rootDir is not a directory");
	}

	const rootRes = resolveCanonicalPathSafe(absRoot);
	if (!rootRes.ok) {
		return fail(`attemptDir allocation failed: ${rootRes.message}`);
	}
	const canonicalRoot = rootRes.canonical;
	const parentDir = path.dirname(canonicalRoot);
	if (parentDir === canonicalRoot) {
		return fail("attemptDir allocation failed: artifact store rootDir has no safe sibling parent");
	}

	const parentRes = resolveCanonicalPathSafe(parentDir);
	if (!parentRes.ok) {
		return fail(`attemptDir allocation failed: ${parentRes.message}`);
	}
	if ((parentRes.existingStat.mode & 0o002) !== 0) {
		return fail("attemptDir allocation failed: parent area is world-writable");
	}
	const parentCheck = checkExistingPrivateDir(parentRes.canonical, "attempt parent directory");
	if (!parentCheck.ok) {
		return fail(`attemptDir allocation failed: ${parentCheck.message}`);
	}

	const storeHash = sha256Hex(canonicalRoot).slice(0, 32);
	const flowHash = sha256Hex(flowId).slice(0, 32);
	const attemptsRoot = path.join(parentRes.canonical, `.pi-factory-attempts-${storeHash}`);
	const flowDir = path.join(attemptsRoot, flowHash);
	const attemptDir = path.join(flowDir, attemptId);

	for (const [candidate, label] of [
		[attemptsRoot, "attempts root directory"],
		[flowDir, "flow attempts directory"],
		[attemptDir, "attempt directory"],
	] as const) {
		const check = checkExistingPrivateDir(candidate, label, true);
		if (!check.ok) {
			return fail(`attemptDir allocation failed: ${check.message}`);
		}
	}

	const attemptRes = resolveCanonicalPathSafe(attemptDir);
	if (!attemptRes.ok) {
		return fail(`attemptDir allocation failed: ${attemptRes.message}`);
	}
	if (!isSameOrInsidePath(attemptRes.canonical, parentRes.canonical) || attemptRes.canonical === parentRes.canonical) {
		return fail("attemptDir allocation failed: resolved attemptDir escaped parent directory");
	}
	if (pathsOverlap(canonicalRoot, attemptRes.canonical)) {
		return fail("attemptDir allocation failed: attemptDir overlaps artifact store rootDir");
	}

	if (isNonEmptyString(snapshotDir)) {
		if (snapshotDir.includes("\0") || !path.isAbsolute(snapshotDir)) {
			return fail("attemptDir allocation failed: bundle snapshotDir must be an absolute path without NUL bytes");
		}
		const snapRes = resolveCanonicalPathSafe(snapshotDir);
		if (!snapRes.ok) {
			return fail(`attemptDir allocation failed: ${snapRes.message}`);
		}
		if (pathsOverlap(snapRes.canonical, attemptRes.canonical)) {
			return fail("attemptDir allocation failed: attemptDir overlaps bundle snapshotDir");
		}
	}

	return { ok: true, attemptDir: attemptRes.canonical };
}

/** Creates an idempotent cancellation handle backed by a standard `AbortController`. */
export function createCancellationHandle(
	initial?: WorkflowCancellationState,
	now: () => string = () => new Date().toISOString(),
): WorkflowCancellationHandle {
	const controller = new AbortController();
	let current: WorkflowCancellationState = initial?.cancelled
		? { ...initial, cancelled: true }
		: { cancelled: false };
	if (current.cancelled) controller.abort();
	return {
		get signal() {
			return controller.signal;
		},
		state(): WorkflowCancellationState {
			return { ...current };
		},
		requestCancel(reason: WorkflowCancellationReason, requestedBy?: string): void {
			if (current.cancelled) return;
			current = {
				cancelled: true,
				reason,
				requestedAt: now(),
				...(requestedBy !== undefined ? { requestedBy } : {}),
			};
			controller.abort();
		},
	};
}

/** Canonical per-port input hash map bound into `workflowMeta.inputHashes`. */
export function computeInputHashes(inputs: Readonly<Record<string, ArtifactHandle>>): Record<string, string> {
	const hashes: Record<string, string> = {};
	for (const port of Object.keys(inputs).sort()) {
		const h = ownPort(inputs, port);
		if (!h) continue;
		setOwn(
			hashes,
			port,
			sha256Hex(canonicalJson({ kind: h.kind, id: h.id, sha256: h.sha256, bytes: h.bytes ?? null })),
		);
	}
	return hashes;
}

export interface CreateWorkflowCheckpointInput {
	flowId: string;
	bundle: ExecutionBundle;
	receiptDigest: string;
	/** Optional verified flow-bound input handles persisted for resume by flow ID alone. */
	inputs?: Readonly<Record<string, ArtifactHandle>>;
	inputHashes: Readonly<Record<string, string>>;
	maxConcurrency: number;
	now?: string;
}

/** Creates a fresh bound v1 `FlowCheckpoint` with `workflowMeta` populated. */
export function createWorkflowCheckpoint(input: CreateWorkflowCheckpointInput): FlowCheckpoint {
	const ts = input.now ?? new Date().toISOString();
	return {
		version: 1,
		flowId: input.flowId,
		workflowId: input.bundle.manifest.workflowId,
		workflowSha256: input.bundle.manifest.workflowSha256,
		isolation: "read_research",
		status: "pending",
		nodes: {},
		tickets: {},
		createdAt: ts,
		updatedAt: ts,
		workflowMeta: {
			repoId: input.bundle.manifest.repoId,
			commitSha: input.bundle.manifest.commitSha,
			bundleSha256: input.bundle.manifest.bundleSha256,
			policySha256: input.bundle.manifest.policySha256,
			receiptDigest: input.receiptDigest,
			...(input.inputs !== undefined ? { inputs: jsonClone(input.inputs) } : {}),
			inputHashes: jsonClone(input.inputHashes),
			maxConcurrency: input.maxConcurrency,
			attempts: {},
			skippedNodes: {},
			cancellation: { cancelled: false },
		},
	};
}

/**
 * Strict bound compatibility check for E5 resume.
 *
 * Unlike bare `isCheckpointCompatible` (which treats optional expected fields as unchecked),
 * this function fails closed if ANY of `repoId`, `commitSha`, `bundleSha256`, `policySha256`,
 * `receiptDigest`, or `inputHashes` is missing/empty/mismatched, and validates every recorded
 * attempt in `workflowMeta.attempts` (including map key == `identity.attemptId`).
 */
export function checkBoundCheckpointCompatibility(
	cp: FlowCheckpoint,
	expected: CheckpointCompatibilityExpected,
): CheckpointCompatibilityResult {
	const fail = (message: string): CheckpointCompatibilityResult => ({ ok: false, code: "checkpoint_mismatch", message });

	if (!isPlainRecord(expected)) return fail("expected compatibility identity must be an object");
	if (
		!isNonEmptyString(expected.flowId) ||
		!isNonEmptyString(expected.workflowId) ||
		!isNonEmptyString(expected.workflowSha256) ||
		!isNonEmptyString(expected.repoId) ||
		!isNonEmptyString(expected.commitSha) ||
		!isNonEmptyString(expected.bundleSha256) ||
		!isNonEmptyString(expected.policySha256) ||
		!isNonEmptyString(expected.receiptDigest)
	) {
		return fail("expected bound identity is missing one or more required fields (repoId, commitSha, bundleSha256, policySha256, receiptDigest)");
	}
	if (!isPlainRecord(expected.inputHashes)) {
		return fail("expected inputHashes must be provided for bound resume");
	}

	const base = isCheckpointCompatible(cp, expected);
	if (!base.ok) return base;

	const meta = cp.workflowMeta;
	if (!isPlainRecord(meta)) return fail("checkpoint workflowMeta is missing");
	if (meta.repoId !== expected.repoId) return fail("checkpoint repoId mismatch");
	if (meta.commitSha !== expected.commitSha) return fail("checkpoint commitSha mismatch");
	if (meta.bundleSha256 !== expected.bundleSha256) return fail("checkpoint bundleSha256 mismatch");
	if (meta.policySha256 !== expected.policySha256) return fail("checkpoint policySha256 mismatch");
	if (meta.receiptDigest !== expected.receiptDigest) return fail("checkpoint receiptDigest mismatch");
	if (!isPlainRecord(meta.inputHashes)) return fail("checkpoint inputHashes missing");
	if (canonicalJson(meta.inputHashes) !== canonicalJson(expected.inputHashes)) {
		return fail("checkpoint inputHashes mismatch");
	}

	if (meta.attempts !== undefined) {
		if (!isPlainRecord(meta.attempts)) return fail("checkpoint workflowMeta.attempts must be an object");
		for (const key of Object.keys(meta.attempts)) {
			const rec = ownPort(meta.attempts, key);
			const check = validateAttemptRecord(rec, {
				recordKey: key,
				flowId: expected.flowId,
				bundleSha256: expected.bundleSha256,
				policySha256: expected.policySha256,
				receiptDigest: expected.receiptDigest,
			});
			if (!check.ok) return fail(`checkpoint attempt '${key}' invalid: ${check.message}`);
		}
	}

	return { ok: true };
}

// Optional fallback handlers for join/non-adapter nodes ---------------------------------

export type WorkflowFallbackNodeOutcome =
	| { status: "done"; outputs: Record<string, ArtifactHandle>; verdicts?: Record<string, VerdictRef> }
	| { status: "rejected"; outputs: Record<string, ArtifactHandle>; verdicts: Record<string, VerdictRef>; reason?: string }
	| { status: "needs_you"; reason: string; uncertainEffect?: boolean }
	| { status: "failed"; code?: string; error: string };

export interface WorkflowFallbackHandlers {
	/** Invoked when a join node receives at least one `{ state: "skipped" }` input on `onSkipped: "pass_outcome"`. */
	join?: (
		node: NodeSpec,
		outcomes: Record<string, BranchInputOutcome>,
		ctx: { flowId: string; nodeKey: string; attemptId: string; signal: AbortSignal },
	) => Promise<WorkflowFallbackNodeOutcome>;
	/** Optional handler for non-adapter nodes (e.g. memory or built-in gates/agents). */
	node?: (
		node: NodeSpec,
		inputs: Record<string, ArtifactHandle>,
		ctx: { flowId: string; nodeKey: string; attemptId: string; signal: AbortSignal },
	) => Promise<WorkflowFallbackNodeOutcome>;
}

export interface WorkflowSchedulerRunInput {
	flowId: string;
	checkpoint: FlowCheckpoint;
	inputs: Readonly<Record<string, ArtifactHandle>>;
	/** Required for bound E5 execution and resume. */
	receiptDigest: string;
	/** Optional expected input hashes (computed canonically from `inputs` when omitted). */
	inputHashes?: Readonly<Record<string, string>>;
	/** Serialized checkpoint persistence callback. */
	onCheckpoint?: (cp: FlowCheckpoint) => void | Promise<void>;
	/** Optional handlers for join nodes receiving `BranchInputOutcome` or non-adapter nodes. */
	fallbackHandlers?: WorkflowFallbackHandlers;
}

export interface WorkflowSchedulerRunResult {
	status: FlowStatus;
	checkpoint: FlowCheckpoint;
	outputs: Record<string, ArtifactHandle>;
	issues: GraphValidationIssue[];
	error?: string;
}

// Internal graph structures & semaphore -------------------------------------------------

interface Semaphore {
	acquire(): Promise<void>;
	release(): void;
}

function createSemaphore(limit: number): Semaphore {
	let active = 0;
	const waiters: Array<() => void> = [];
	return {
		acquire(): Promise<void> {
			if (active < limit) {
				active += 1;
				return Promise.resolve();
			}
			return new Promise<void>((resolve) => {
				waiters.push(() => {
					active += 1;
					resolve();
				});
			});
		},
		release(): void {
			active -= 1;
			const next = waiters.shift();
			if (next) next();
		},
	};
}

interface IncomingEdge {
	from: string;
	toPort: string;
	options?: GraphEdgeOptions;
}

interface GraphShape {
	order: string[];
	byId: Map<string, NodeSpec>;
	incoming: Map<string, IncomingEdge[]>;
	upstream: Map<string, Set<string>>;
	dependents: Map<string, Set<string>>;
	outEdges: Array<[string, string]>;
}

function buildShape(spec: SubGraphSpec): GraphShape {
	const order = topologicalOrder(spec);
	const byId = new Map(spec.nodes.map((n) => [n.id, n]));
	const incoming = new Map<string, IncomingEdge[]>();
	const upstream = new Map<string, Set<string>>();
	const dependents = new Map<string, Set<string>>();
	for (const id of order) {
		incoming.set(id, []);
		upstream.set(id, new Set());
		dependents.set(id, new Set());
	}
	const outEdges: Array<[string, string]> = [];
	for (const edge of spec.edges) {
		const from = edge[0];
		const to = edge[1];
		const options = edge.length === 3 ? edge[2] : undefined;
		const target = parseEndpoint(to)!;
		const source = parseEndpoint(from)!;
		if (target.scope === "out") {
			outEdges.push([from, target.port]);
			continue;
		}
		if (target.scope !== "node") continue;
		incoming.get(target.nodeId)!.push({ from, toPort: target.port, options });
		if (source.scope === "node") {
			upstream.get(target.nodeId)!.add(source.nodeId);
			dependents.get(source.nodeId)!.add(target.nodeId);
		}
	}
	return { order, byId, incoming, upstream, dependents, outEdges };
}

function transitiveDependents(shape: GraphShape, id: string): string[] {
	const out: string[] = [];
	const queue = [...shape.dependents.get(id)!];
	while (queue.length > 0) {
		const next = queue.shift()!;
		if (out.includes(next)) continue;
		out.push(next);
		queue.push(...shape.dependents.get(next)!);
	}
	return out;
}

interface NodeResolvedResult {
	state: "done" | "skipped";
	outputs: Record<string, ArtifactHandle>;
	verdicts: Record<string, VerdictRef>;
	skipReason?: SkipReason;
	skipVerdict?: ArtifactHandle;
}

type GraphRunStatus = "done" | "needs_you" | "failed" | "aborted" | "stopped";

interface GraphRunResult {
	status: GraphRunStatus;
	outputs: Record<string, ArtifactHandle>;
	verdicts: Record<string, VerdictRef>;
	error?: string;
}

function createCombinedSignal(a: AbortSignal, b: AbortSignal): { signal: AbortSignal; dispose(): void } {
	if (a.aborted || b.aborted) {
		return { signal: AbortSignal.abort(), dispose: () => undefined };
	}
	const controller = new AbortController();
	const onAbort = () => controller.abort();
	a.addEventListener("abort", onAbort, { once: true });
	b.addEventListener("abort", onAbort, { once: true });
	return {
		signal: controller.signal,
		dispose: () => {
			a.removeEventListener("abort", onAbort);
			b.removeEventListener("abort", onAbort);
		},
	};
}

interface SchedulerScope {
	flowId: string;
	cp: FlowCheckpoint;
	receiptDigest: string;
	inputHashes: Record<string, string>;
	workflow: WorkflowSpec;
	subgraphs: ReadonlyMap<string, SubGraphSpec>;
	deepHashes: Map<string, string>;
	effectiveMaxConcurrency: number;
	leafSemaphore: Semaphore;
	admissionStopController: AbortController;
	admissionStopReason?: "needs_you" | "failed";
	stopPendingAdmissions(reason: "needs_you" | "failed"): void;
	persistChain: Promise<void>;
	onCheckpoint?: (cp: FlowCheckpoint) => void | Promise<void>;
	fallbackHandlers?: WorkflowFallbackHandlers;
}

const RUNNING_CHECKPOINTS = new WeakSet<object>();

// WorkflowScheduler ---------------------------------------------------------------------

export class WorkflowScheduler {
	readonly options: WorkflowSchedulerOptions;
	private readonly now: () => string;

	constructor(options: WorkflowSchedulerOptions) {
		this.options = options;
		this.now = options.now ?? (() => new Date().toISOString());
	}

	async run(input: WorkflowSchedulerRunInput): Promise<WorkflowSchedulerRunResult> {
		const cp = input.checkpoint;
		if (RUNNING_CHECKPOINTS.has(cp)) {
			throw new Error(`checkpoint_busy: flow '${String(cp.flowId)}' checkpoint is already executing`);
		}
		RUNNING_CHECKPOINTS.add(cp);
		try {
			return await this.runExclusive(input);
		} finally {
			RUNNING_CHECKPOINTS.delete(cp);
		}
	}

	private async runExclusive(input: WorkflowSchedulerRunInput): Promise<WorkflowSchedulerRunResult> {
		const opts = this.options;
		const bundle = opts.bundle;
		const manifest = bundle.manifest;
		const cp = input.checkpoint;
		const issues: GraphValidationIssue[] = [];

		const admissionStopController = new AbortController();
		const scope: SchedulerScope = {
			flowId: input.flowId,
			cp,
			receiptDigest: input.receiptDigest,
			inputHashes: {},
			workflow: bundle.workflow,
			subgraphs: bundle.subgraphs,
			deepHashes: new Map(),
			effectiveMaxConcurrency: 1,
			leafSemaphore: createSemaphore(1),
			admissionStopController,
			stopPendingAdmissions(reason: "needs_you" | "failed"): void {
				if (!this.admissionStopReason) {
					this.admissionStopReason = reason;
					admissionStopController.abort();
				}
			},
			persistChain: Promise.resolve(),
			onCheckpoint: input.onCheckpoint,
			fallbackHandlers: input.fallbackHandlers,
		};

		// 1. Validate scheduler options and bound identity (fail closed).
		if (!isNonEmptyString(input.flowId)) {
			return this.settle(scope, "failed", {}, issues, "checkpoint_mismatch: flowId must be a non-empty string");
		}
		if (!isNonEmptyString(input.receiptDigest)) {
			return this.settle(scope, "failed", {}, issues, "checkpoint_mismatch: receiptDigest is required for bound execution");
		}
		if (!isPositiveBoundedInt(opts.maxConcurrency, MAX_CONCURRENCY_LIMIT)) {
			return this.settle(scope, "failed", {}, issues, `unsafe_limit: maxConcurrency must be an integer in [1, ${MAX_CONCURRENCY_LIMIT}]`);
		}
		if (!isPositiveBoundedInt(opts.maxTotalExpansions, MAX_TOTAL_EXPANSIONS_LIMIT)) {
			return this.settle(scope, "failed", {}, issues, `unsafe_limit: maxTotalExpansions must be an integer in [1, ${MAX_TOTAL_EXPANSIONS_LIMIT}]`);
		}
		if (!isPositiveBoundedInt(opts.maxDepth, MAX_SUBGRAPH_DEPTH)) {
			return this.settle(scope, "failed", {}, issues, `unsafe_limit: maxDepth must be an integer in [1, ${MAX_SUBGRAPH_DEPTH}]`);
		}
		if (opts.artifacts.flowId !== input.flowId) {
			return this.settle(scope, "failed", {}, issues, `cross_run: artifact store flowId '${opts.artifacts.flowId}' does not match '${input.flowId}'`);
		}

		// 2. Verify private execution bundle integrity before any validation or dispatch.
		const intact = bundle.verifyIntact();
		if (!intact.ok) {
			return this.settle(scope, "failed", {}, issues, `bundle_tampered: ${intact.code}: ${intact.message}`);
		}

		// 3. Static validation using trusted limits and bundle-approved runtimes.
		const allowedRuntimes = new Set<string>();
		for (const adapter of bundle.adapters.values()) {
			if (adapter.kind === "command" && adapter.runtimeId !== "node") {
				allowedRuntimes.add(adapter.runtimeId);
			}
		}
		const effectiveLimits = manifest.effectiveLimits;
		if (
			effectiveLimits.maxConcurrency !== undefined &&
			!isPositiveBoundedInt(effectiveLimits.maxConcurrency, MAX_CONCURRENCY_LIMIT)
		) {
			return this.settle(
				scope,
				"failed",
				{},
				issues,
				`unsafe_limit: manifest effectiveLimits.maxConcurrency must be an integer in [1, ${MAX_CONCURRENCY_LIMIT}]`,
			);
		}
		if (
			effectiveLimits.maxTotalExpansions !== undefined &&
			!isPositiveBoundedInt(effectiveLimits.maxTotalExpansions, MAX_TOTAL_EXPANSIONS_LIMIT)
		) {
			return this.settle(
				scope,
				"failed",
				{},
				issues,
				`unsafe_limit: manifest effectiveLimits.maxTotalExpansions must be an integer in [1, ${MAX_TOTAL_EXPANSIONS_LIMIT}]`,
			);
		}
		if (
			effectiveLimits.maxDepth !== undefined &&
			!isPositiveBoundedInt(effectiveLimits.maxDepth, MAX_SUBGRAPH_DEPTH)
		) {
			return this.settle(
				scope,
				"failed",
				{},
				issues,
				`unsafe_limit: manifest effectiveLimits.maxDepth must be an integer in [1, ${MAX_SUBGRAPH_DEPTH}]`,
			);
		}
		const maxArtifactBytes = Math.min(
			effectiveLimits.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES,
			DEFAULT_MAX_ARTIFACT_BYTES,
		);
		const maxConcurrencyLimit = Math.min(
			opts.maxConcurrency,
			effectiveLimits.maxConcurrency ?? MAX_CONCURRENCY_LIMIT,
			MAX_CONCURRENCY_LIMIT,
		);
		const maxTotalExpansionsLimit = Math.min(
			opts.maxTotalExpansions,
			effectiveLimits.maxTotalExpansions ?? MAX_TOTAL_EXPANSIONS_LIMIT,
			MAX_TOTAL_EXPANSIONS_LIMIT,
		);
		const maxDepthLimit = Math.min(
			opts.maxDepth,
			effectiveLimits.maxDepth ?? MAX_SUBGRAPH_DEPTH,
			MAX_SUBGRAPH_DEPTH,
		);
		const validationOptions: GraphValidationOptions = {
			maxConcurrencyLimit,
			maxTotalExpansionsLimit,
			maxDepthLimit,
			maxArtifactBytesLimit: maxArtifactBytes,
			allowConditionalEdges: true,
			...(allowedRuntimes.size > 0 ? { allowedRuntimes: [...allowedRuntimes] } : {}),
		};
		const specDeclaredConcurrency = bundle.workflow.limits?.maxConcurrency ?? bundle.workflow.maxConcurrency;
		const requestedConcurrency = specDeclaredConcurrency ?? DEFAULT_MAX_CONCURRENCY;
		const effectiveMaxConcurrency = Math.min(requestedConcurrency, maxConcurrencyLimit);
		scope.effectiveMaxConcurrency = Math.max(1, effectiveMaxConcurrency);
		scope.leafSemaphore = createSemaphore(scope.effectiveMaxConcurrency);

		if (bundle.workflow.isolation !== "read_research") {
			return this.settle(scope, "failed", {}, issues, "invalid_isolation: WorkflowScheduler only supports read_research workflows");
		}
		// Avoid failing validation solely because a spec asks for maxConcurrency higher than the approved/operator cap:
		// the scheduler already caps execution to `effectiveMaxConcurrency`. Preserve conflicting declared fields.
		const declaredConcurrencyAgrees =
			bundle.workflow.maxConcurrency === undefined ||
			bundle.workflow.limits?.maxConcurrency === undefined ||
			bundle.workflow.maxConcurrency === bundle.workflow.limits.maxConcurrency;
		const validationSpec: WorkflowSpec =
			declaredConcurrencyAgrees && specDeclaredConcurrency !== undefined && specDeclaredConcurrency > validationOptions.maxConcurrencyLimit!
				? {
						...bundle.workflow,
						...(bundle.workflow.maxConcurrency !== undefined ? { maxConcurrency: validationOptions.maxConcurrencyLimit } : {}),
						...(bundle.workflow.limits?.maxConcurrency !== undefined
							? { limits: { ...bundle.workflow.limits, maxConcurrency: validationOptions.maxConcurrencyLimit } }
							: {}),
				  }
				: bundle.workflow;
		const validation = validateWorkflowSpec(validationSpec, bundle.subgraphs, validationOptions);
		if (!validation.ok) {
			issues.push(...validation.issues);
			return this.settle(scope, "failed", {}, issues, `graph_invalid: ${validation.issues.map((i) => i.code).join(", ")}`);
		}

		// 4. Verify workflow inputs through ArtifactStore before touching checkpoint state.
		const inputs: Record<string, ArtifactHandle> = {};
		const inputVerdicts: Record<string, VerdictRef> = {};
		for (const [port, kind] of Object.entries(bundle.workflow.inputs)) {
			const handle = ownPort(input.inputs, port);
			if (!handle) {
				return this.settle(scope, "failed", {}, issues, `missing_input: workflow input '$in.${port}' requires ${kind}`);
			}
			const check = opts.artifacts.verifyHandle(handle, kind, {
				maxBytes: this.maxBytesForKind(bundle.workflow, kind),
				expectedFlowId: input.flowId,
			});
			if (!check.ok) {
				return this.settle(scope, "failed", {}, issues, `invalid_input: $in.${port}: ${check.code}: ${check.message}`);
			}
			setOwn(inputs, port, jsonClone(handle));
			if (check.verdict) setOwn(inputVerdicts, port, check.verdict);
		}
		const computedHashes = computeInputHashes(inputs);
		const expectedInputHashes = input.inputHashes ? jsonClone(input.inputHashes) : computedHashes;
		if (canonicalJson(expectedInputHashes) !== canonicalJson(computedHashes)) {
			return this.settle(scope, "failed", {}, issues, "checkpoint_mismatch: provided inputHashes do not match verified inputs");
		}
		scope.inputHashes = expectedInputHashes;

		// 5. Bound checkpoint compatibility check (fresh vs resume).
		const isFreshCheckpoint =
			cp.status === "pending" &&
			cp.workflowMeta === undefined &&
			(!cp.nodes || Object.keys(cp.nodes).length === 0);
		if (isFreshCheckpoint) {
			const freshCompat = isCheckpointCompatible(cp, {
				flowId: input.flowId,
				workflowId: manifest.workflowId,
				workflowSha256: manifest.workflowSha256,
				isolation: "read_research",
			});
			if (!freshCompat.ok) {
				const error = `${freshCompat.code}: ${freshCompat.message}`;
				return { status: "failed", checkpoint: scope.cp, outputs: {}, issues, error };
			}
			cp.workflowMeta = {
				repoId: manifest.repoId,
				commitSha: manifest.commitSha,
				bundleSha256: manifest.bundleSha256,
				policySha256: manifest.policySha256,
				receiptDigest: input.receiptDigest,
				inputs: jsonClone(inputs),
				inputHashes: jsonClone(expectedInputHashes),
				maxConcurrency: scope.effectiveMaxConcurrency,
				attempts: {},
				skippedNodes: {},
				cancellation: opts.cancellation.state(),
			};
		} else {
			const compat = checkBoundCheckpointCompatibility(cp, {
				flowId: input.flowId,
				workflowId: manifest.workflowId,
				workflowSha256: manifest.workflowSha256,
				isolation: "read_research",
				repoId: manifest.repoId,
				commitSha: manifest.commitSha,
				bundleSha256: manifest.bundleSha256,
				policySha256: manifest.policySha256,
				receiptDigest: input.receiptDigest,
				inputHashes: expectedInputHashes,
			});
			if (!compat.ok) {
				return this.settle(scope, "failed", {}, issues, `${compat.code}: ${compat.message}`);
			}
		}

		if (!cp.nodes || typeof cp.nodes !== "object" || Array.isArray(cp.nodes)) cp.nodes = {};
		if (!cp.tickets || typeof cp.tickets !== "object") cp.tickets = {};
		if (!cp.workflowMeta!.attempts) cp.workflowMeta!.attempts = {};
		if (!cp.workflowMeta!.skippedNodes) cp.workflowMeta!.skippedNodes = {};
		cp.workflowMeta!.maxConcurrency = scope.effectiveMaxConcurrency;

		// 6. Honor pre-existing cancellation before starting any node.
		if (opts.cancellation.signal.aborted) {
			cp.workflowMeta!.cancellation = opts.cancellation.state();
			return this.settle(scope, "aborted", {}, issues, "aborted");
		}

		cp.status = "running";
		delete cp.lastError;
		cp.workflowMeta!.cancellation = opts.cancellation.state();
		await this.persist(scope);

		const binding = sha256Hex(canonicalJson({ workflow: manifest.workflowSha256, bundle: manifest.bundleSha256 }));
		const run = await this.runGraph(scope, bundle.workflow, "", inputs, inputVerdicts, binding, undefined);
		if (opts.cancellation.signal.aborted) {
			cp.workflowMeta!.cancellation = opts.cancellation.state();
		}
		const finalStatus: FlowStatus =
			run.status === "done"
				? "completed"
				: run.status === "stopped"
					? scope.admissionStopReason === "needs_you"
						? "needs_you"
						: "failed"
					: run.status;
		return this.settle(scope, finalStatus, run.outputs, issues, run.error);
	}

	private maxBytesForKind(spec: SubGraphSpec, kind: ArtifactKind): number {
		const declared = ownPort(spec.artifacts, kind)?.maxBytes;
		const limit = this.options.bundle.manifest.effectiveLimits.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES;
		return declared !== undefined ? Math.min(declared, limit) : limit;
	}

	private deepSubgraphHash(scope: SchedulerScope, id: string): string {
		const memo = scope.deepHashes.get(id);
		if (memo) return memo;
		const spec = scope.subgraphs.get(id);
		const hash = spec
			? sha256Hex(
					canonicalJson({
						spec: specSha256(spec),
						refs: referencedSubgraphIds(spec).map((ref) => [ref, this.deepSubgraphHash(scope, ref)]),
					}),
			  )
			: "missing";
		scope.deepHashes.set(id, hash);
		return hash;
	}

	private childBinding(scope: SchedulerScope, parent: string, node: NodeSpec & { kind: "loop" }, iteration?: number): string {
		return sha256Hex(
			canonicalJson({
				parent,
				loop: node.id,
				subgraph: node.subgraph,
				revision: this.deepSubgraphHash(scope, node.subgraph),
				iteration: iteration ?? null,
			}),
		);
	}

	private persist(scope: SchedulerScope): Promise<void> {
		scope.cp.updatedAt = this.now();
		const snapshot = structuredClone(scope.cp);
		const next = scope.persistChain.then(async () => {
			await scope.onCheckpoint?.(snapshot);
		});
		scope.persistChain = next.catch(() => undefined);
		return next;
	}

	private mirrorAttempt(scope: SchedulerScope, record: AttemptRecord): void {
		if (!scope.cp.workflowMeta) scope.cp.workflowMeta = {};
		if (!scope.cp.workflowMeta.attempts) scope.cp.workflowMeta.attempts = {};
		setOwn(scope.cp.workflowMeta.attempts, record.identity.attemptId, jsonClone(record));
	}

	private recordSkip(scope: SchedulerScope, nodeKey: string, reason: SkipReason, sourceNodeId: string): void {
		if (!scope.cp.workflowMeta) scope.cp.workflowMeta = {};
		if (!scope.cp.workflowMeta.skippedNodes) scope.cp.workflowMeta.skippedNodes = {};
		setOwn(scope.cp.workflowMeta.skippedNodes, nodeKey, { reason, sourceNodeId, at: this.now() });
	}

	private invalidate(scope: SchedulerScope, keys: string[], reason: string): boolean {
		const nodes = scope.cp.nodes;
		let changed = false;
		for (const existing of Object.keys(nodes)) {
			if (!keys.some((k) => existing === k || existing.startsWith(`${k}/`) || existing.startsWith(`${k}#`))) continue;
			const st = ownPort(nodes, existing);
			if (!st || st.status === "pending" || st.status === "running") continue;
			setOwn(nodes, existing, { nodeId: existing, status: "pending", lastError: `invalidated: ${reason}` });
			if (scope.cp.workflowMeta?.skippedNodes && hasOwn(scope.cp.workflowMeta.skippedNodes, existing)) {
				delete scope.cp.workflowMeta.skippedNodes[existing];
			}
			changed = true;
		}
		return changed;
	}

	private async settle(
		scope: SchedulerScope,
		status: FlowStatus,
		outputs: Record<string, ArtifactHandle>,
		issues: GraphValidationIssue[],
		error?: string,
	): Promise<WorkflowSchedulerRunResult> {
		scope.cp.status = status;
		if (error) scope.cp.lastError = error;
		else delete scope.cp.lastError;
		await this.persist(scope);
		return { status, checkpoint: scope.cp, outputs, issues, error };
	}

	private resolveAdapter(spec: SubGraphSpec, node: NodeSpec): ResolvedAdapter | undefined {
		const adapterId =
			(node.kind === "agent" && node.impl === "adapter" && typeof node.adapter === "string" && node.adapter) ||
			(node.kind === "gate" && node.via === "cmd" && typeof node.adapter === "string" && node.adapter) ||
			undefined;
		if (!adapterId) return undefined;
		const resolved = this.options.bundle.adapters.get(adapterId);
		if (resolved) return resolved;
		// Defensive: bundle must contain every referenced adapter.
		void spec;
		return undefined;
	}

	private verifyNodeOutputs(
		spec: SubGraphSpec,
		node: NodeSpec,
		rawOutputs: unknown,
		rawVerdicts: Readonly<Record<string, VerdictRef>> | undefined,
		requireRejectVerdict: boolean,
	): { ok: true; outputs: Record<string, ArtifactHandle>; verdicts: Record<string, VerdictRef> } | { ok: false; code: string; error: string } {
		if (!isPlainRecord(rawOutputs)) {
			return { ok: false, code: "invalid_output", error: `node '${node.id}' returned non-object outputs` };
		}
		const declared = node.outputs ?? {};
		for (const port of Object.keys(rawOutputs)) {
			if (!ownPort(declared, port)) {
				return { ok: false, code: "extra_output", error: `node '${node.id}' returned undeclared output '${port}'` };
			}
		}
		const outputs: Record<string, ArtifactHandle> = {};
		const verdicts: Record<string, VerdictRef> = {};
		let sawRejectVerdict = false;
		for (const [port, kind] of Object.entries(declared)) {
			const handle = ownPort(rawOutputs as Record<string, ArtifactHandle>, port);
			if (!handle) {
				return { ok: false, code: "missing_output", error: `node '${node.id}' did not produce declared output '${port}'` };
			}
			const check = this.options.artifacts.verifyHandle(handle, kind, {
				maxBytes: this.maxBytesForKind(spec, kind),
				expectedFlowId: this.options.artifacts.flowId,
			});
			if (!check.ok) {
				return { ok: false, code: check.code, error: `node '${node.id}' output '${port}': ${check.message}` };
			}
			setOwn(outputs, port, jsonClone(handle));
			if (kind === "VerdictRef") {
				if (!check.verdict || !isVerdictRef(check.verdict)) {
					return { ok: false, code: "invalid_verdict", error: `node '${node.id}' output '${port}' did not verify as a valid VerdictRef` };
				}
				const claimed = rawVerdicts ? ownPort(rawVerdicts, port) : undefined;
				if (claimed !== undefined) {
					if (!isVerdictRef(claimed) || canonicalJson(claimed) !== canonicalJson(check.verdict)) {
						return { ok: false, code: "invalid_verdict", error: `node '${node.id}' verdict claim for '${port}' does not match verified artifact` };
					}
				}
				setOwn(verdicts, port, jsonClone(check.verdict));
				if (check.verdict.status === "reject") sawRejectVerdict = true;
			}
		}
		if (requireRejectVerdict && !sawRejectVerdict) {
			return { ok: false, code: "invalid_verdict", error: `node '${node.id}' reported rejection without a rejecting VerdictRef output` };
		}
		return { ok: true, outputs, verdicts };
	}

	private async runGraph(
		scope: SchedulerScope,
		spec: SubGraphSpec,
		prefix: string,
		graphInputs: Record<string, ArtifactHandle>,
		graphInputVerdicts: Record<string, VerdictRef>,
		binding: string,
		iteration: number | undefined,
	): Promise<GraphRunResult> {
		const shape = buildShape(spec);
		const results = new Map<string, NodeResolvedResult>();
		const settled = new Map<string, "done" | "skipped" | "needs_you" | "failed" | "aborted" | "stopped">();
		const launched = new Set<string>();
		const inFlight = new Map<string, Promise<void>>();
		let failure: string | undefined;
		let needsYou: string | undefined;
		let aborted = false;
		let persistError: unknown;
		let hasPersistError = false;
		let wake: (() => void) | undefined;

		const notify = () => {
			const fn = wake;
			wake = undefined;
			fn?.();
		};
		const waitChange = () =>
			new Promise<void>((resolveWait) => {
				wake = resolveWait;
			});

		const evaluateIncoming = (
			nodeId: string,
		):
			| { kind: "skip"; reason: SkipReason; sourceNodeId: string; verdict?: ArtifactHandle }
			| { kind: "run"; outcomes: Record<string, BranchInputOutcome>; presentInputs: Record<string, ArtifactHandle>; hasSkipped: boolean }
			| { kind: "fail"; error: string } => {
			const outcomes: Record<string, BranchInputOutcome> = {};
			const presentInputs: Record<string, ArtifactHandle> = {};
			let hasSkipped = false;
			let firstSkip: { reason: SkipReason; sourceNodeId: string; verdict?: ArtifactHandle } | undefined;

			for (const edge of shape.incoming.get(nodeId)!) {
				const ep = parseEndpoint(edge.from)!;
				const when = edge.options?.when ?? "always";
				const onSkipped = edge.options?.onSkipped ?? "skip";

				if (ep.scope === "in") {
					const handle = ownPort(graphInputs, ep.port);
					if (!handle) return { kind: "fail", error: `missing graph input '$in.${ep.port}' for node '${prefix + nodeId}'` };
					if (when !== "always") {
						const verdict = ownPort(graphInputVerdicts, ep.port);
						if (!verdict || !isVerdictRef(verdict)) return { kind: "fail", error: `missing verified VerdictRef for '$in.${ep.port}'` };
						const pass = (when === "verdict_pass" && verdict.status === "pass") || (when === "verdict_reject" && verdict.status === "reject");
						if (!pass) {
							const reason: SkipReason = verdict.status === "reject" ? "verdict_reject" : "verdict_pass";
							const outcome: BranchInputOutcome = { state: "skipped", port: edge.toPort, source: `$in.${ep.port}`, reason, verdict: handle };
							setOwn(outcomes, edge.toPort, outcome);
							hasSkipped = true;
							if (onSkipped === "skip" && !firstSkip) firstSkip = { reason, sourceNodeId: `$in.${ep.port}`, verdict: handle };
							continue;
						}
					}
					setOwn(presentInputs, edge.toPort, handle);
					setOwn(outcomes, edge.toPort, { state: "present", port: edge.toPort, source: `$in.${ep.port}`, handle });
					continue;
				}

				if (ep.scope !== "node") continue;
				const srcRes = results.get(ep.nodeId);
				if (!srcRes) return { kind: "fail", error: `upstream '${prefix + ep.nodeId}' result unavailable` };
				const srcKey = prefix + ep.nodeId;
				if (srcRes.state === "skipped") {
					const outcome: BranchInputOutcome = {
						state: "skipped",
						port: edge.toPort,
						source: srcKey,
						reason: "upstream_skipped",
						...(srcRes.skipVerdict ? { verdict: srcRes.skipVerdict } : {}),
					};
					setOwn(outcomes, edge.toPort, outcome);
					hasSkipped = true;
					if (onSkipped === "skip" && !firstSkip) {
						firstSkip = { reason: "upstream_skipped", sourceNodeId: srcKey, verdict: srcRes.skipVerdict };
					}
					continue;
				}

				const handle = ownPort(srcRes.outputs, ep.port);
				if (!handle) {
					return { kind: "fail", error: `upstream '${srcKey}' did not produce declared output '${ep.port}'` };
				}
				if (when !== "always") {
					const verdict = ownPort(srcRes.verdicts, ep.port);
					if (!verdict || !isVerdictRef(verdict)) {
						return { kind: "fail", error: `upstream '${srcKey}.${ep.port}' missing verified VerdictRef for condition '${when}'` };
					}
					const pass = (when === "verdict_pass" && verdict.status === "pass") || (when === "verdict_reject" && verdict.status === "reject");
					if (!pass) {
						const reason: SkipReason = verdict.status === "reject" ? "verdict_reject" : "verdict_pass";
						const outcome: BranchInputOutcome = { state: "skipped", port: edge.toPort, source: srcKey, reason, verdict: handle };
						setOwn(outcomes, edge.toPort, outcome);
						hasSkipped = true;
						if (onSkipped === "skip" && !firstSkip) firstSkip = { reason, sourceNodeId: srcKey, verdict: handle };
						continue;
					}
				}
				setOwn(presentInputs, edge.toPort, handle);
				setOwn(outcomes, edge.toPort, { state: "present", port: edge.toPort, source: srcKey, handle });
			}

			if (firstSkip) return { kind: "skip", ...firstSkip };
			return { kind: "run", outcomes, presentInputs, hasSkipped };
		};

		const executeNode = async (
			id: string,
			node: NodeSpec,
			key: string,
			outcomes: Record<string, BranchInputOutcome>,
			presentInputs: Record<string, ArtifactHandle>,
			hasSkipped: boolean,
		): Promise<void> => {
			const isContainer = node.kind === "loop" && (node.over === "once" || node.over === "repeat");
			let slotHeld = false;
			try {
				if (failure || needsYou || hasPersistError || scope.admissionStopReason) {
					settled.set(id, "stopped");
					return;
				}
				if (!isContainer) {
					await scope.leafSemaphore.acquire();
					slotHeld = true;
					if (failure || needsYou || hasPersistError || scope.admissionStopReason) {
						settled.set(id, "stopped");
						return;
					}
					if (this.options.cancellation.signal.aborted) {
						aborted = true;
						return;
					}
				}

				if (node.kind === "loop" && node.over === "once") {
					const child = scope.subgraphs.get(node.subgraph);
					if (!child) {
						settled.set(id, "failed");
						if (!failure) failure = `unknown subgraph '${node.subgraph}'`;
						return;
					}
					const childVerdicts: Record<string, VerdictRef> = {};
					for (const edge of shape.incoming.get(id)!) {
						const ep = parseEndpoint(edge.from)!;
						if (ep.scope === "in") {
							const v = ownPort(graphInputVerdicts, ep.port);
							if (v) setOwn(childVerdicts, edge.toPort, v);
						} else if (ep.scope === "node") {
							const v = ownPort(results.get(ep.nodeId)?.verdicts, ep.port);
							if (v) setOwn(childVerdicts, edge.toPort, v);
						}
					}
					const childRun = await this.runGraph(
						scope,
						child,
						`${key}/`,
						presentInputs,
						childVerdicts,
						this.childBinding(scope, binding, node, iteration),
						iteration,
					);
					if (childRun.status !== "done") {
						settled.set(id, childRun.status);
						if (childRun.status === "failed") {
							if (!failure) failure = childRun.error;
							scope.stopPendingAdmissions("failed");
						} else if (childRun.status === "needs_you") {
							if (!needsYou) needsYou = childRun.error;
							scope.stopPendingAdmissions("needs_you");
						} else if (childRun.status === "aborted") {
							aborted = true;
						}
						return;
					}
					const verified = this.verifyNodeOutputs(spec, node, childRun.outputs, childRun.verdicts, false);
					if (!verified.ok) {
						settled.set(id, "failed");
						if (!failure) failure = `${verified.code}: ${verified.error}`;
						return;
					}
					setOwn(scope.cp.nodes, key, { nodeId: key, status: "done", endedAt: this.now(), outputs: verified.outputs });
					await this.persist(scope);
					results.set(id, { state: "done", outputs: verified.outputs, verdicts: verified.verdicts });
					settled.set(id, "done");
					return;
				}

				if (node.kind === "loop" && node.over === "repeat") {
					const loopVerdicts: Record<string, VerdictRef> = {};
					for (const edge of shape.incoming.get(id)!) {
						const ep = parseEndpoint(edge.from)!;
						if (ep.scope === "in") {
							const v = ownPort(graphInputVerdicts, ep.port);
							if (v && isVerdictRef(v)) setOwn(loopVerdicts, edge.toPort, v);
						} else if (ep.scope === "node") {
							const v = ownPort(results.get(ep.nodeId)?.verdicts, ep.port);
							if (v && isVerdictRef(v)) setOwn(loopVerdicts, edge.toPort, v);
						}
					}
					const repRes = await this.runRepeatLoop(scope, spec, node, key, presentInputs, loopVerdicts, binding);
					if (repRes.status !== "done") {
						settled.set(id, repRes.status);
						setOwn(scope.cp.nodes, key, {
							nodeId: key,
							status: repRes.status === "aborted" || repRes.status === "stopped" ? "pending" : repRes.status,
							endedAt: repRes.status === "aborted" || repRes.status === "stopped" ? undefined : this.now(),
							...(repRes.error ? { lastError: repRes.error } : {}),
						});
						await this.persist(scope);
						if (repRes.status === "failed") {
							if (!failure) failure = repRes.error;
							scope.stopPendingAdmissions("failed");
						} else if (repRes.status === "needs_you") {
							if (!needsYou) needsYou = repRes.error;
							scope.stopPendingAdmissions("needs_you");
						} else if (repRes.status === "aborted") {
							aborted = true;
						}
						return;
					}
					const verified = this.verifyNodeOutputs(spec, node, repRes.outputs, repRes.verdicts, false);
					if (!verified.ok) {
						settled.set(id, "failed");
						if (!failure) failure = `${verified.code}: ${verified.error}`;
						return;
					}
					setOwn(scope.cp.nodes, key, { nodeId: key, status: "done", endedAt: this.now(), outputs: verified.outputs });
					await this.persist(scope);
					results.set(id, { state: "done", outputs: verified.outputs, verdicts: verified.verdicts });
					settled.set(id, "done");
					return;
				}

				const outcome = await this.executeLeafNode(scope, spec, node, key, outcomes, presentInputs, hasSkipped, binding, iteration);
				settled.set(id, outcome.status);
				if (outcome.status === "done") {
					results.set(id, { state: "done", outputs: outcome.outputs, verdicts: outcome.verdicts });
				} else if (outcome.status === "failed") {
					if (!failure) failure = outcome.error;
					scope.stopPendingAdmissions("failed");
				} else if (outcome.status === "needs_you") {
					if (!needsYou) needsYou = outcome.error;
					scope.stopPendingAdmissions("needs_you");
				} else if (outcome.status === "aborted") {
					aborted = true;
				}
			} catch (error) {
				if (!hasPersistError) {
					hasPersistError = true;
					persistError = error;
				}
				settled.set(id, "failed");
				if (!failure) failure = `node '${key}' failed: ${errorMessage(error)}`;
				scope.stopPendingAdmissions("failed");
			} finally {
				if (slotHeld) scope.leafSemaphore.release();
				inFlight.delete(id);
				notify();
			}
		};

		while (true) {
			let progressed = false;
			for (const id of shape.order) {
				if (launched.has(id) || settled.has(id)) continue;
				const ups = [...shape.upstream.get(id)!];
				const badUp = ups.find((u) => {
					const st = settled.get(u);
					return st === "failed" || st === "needs_you" || st === "aborted" || st === "stopped";
				});
				if (badUp) {
					launched.add(id);
					if (this.invalidate(scope, [prefix + id], `upstream '${prefix + badUp}' is not done/skipped`)) {
						await this.persist(scope);
					}
					progressed = true;
					continue;
				}
				if (ups.some((u) => !settled.has(u))) continue;
				if (failure || needsYou || hasPersistError || scope.admissionStopReason) break;
				if (this.options.cancellation.signal.aborted) {
					aborted = true;
					break;
				}

				const node = shape.byId.get(id)!;
				const key = prefix + id;
				const incomingEval = evaluateIncoming(id);
				if (incomingEval.kind === "fail") {
					launched.add(id);
					settled.set(id, "failed");
					failure = incomingEval.error;
					scope.stopPendingAdmissions("failed");
					progressed = true;
					break;
				}
				if (incomingEval.kind === "skip") {
					launched.add(id);
					this.invalidate(scope, transitiveDependents(shape, id).map((d) => prefix + d), `upstream '${key}' skipped`);
					this.recordSkip(scope, key, incomingEval.reason, incomingEval.sourceNodeId);
					setOwn(scope.cp.nodes, key, {
						nodeId: key,
						status: "skipped",
						endedAt: this.now(),
						lastError: `skipped: ${incomingEval.reason} (${incomingEval.sourceNodeId})`,
					});
					await this.persist(scope);
					results.set(id, {
						state: "skipped",
						outputs: {},
						verdicts: {},
						skipReason: incomingEval.reason,
						skipVerdict: incomingEval.verdict,
					});
					settled.set(id, "skipped");
					progressed = true;
					continue;
				}

				launched.add(id);
				progressed = true;
				const p = executeNode(id, node, key, incomingEval.outcomes, incomingEval.presentInputs, incomingEval.hasSkipped);
				inFlight.set(id, p);
				if (scope.effectiveMaxConcurrency === 1) {
					await p;
					if (failure || needsYou || aborted || hasPersistError || scope.admissionStopReason) break;
				}
			}

			if (inFlight.size === 0) {
				if (!progressed || failure || needsYou || aborted || hasPersistError || scope.admissionStopReason) break;
				continue;
			}
			await waitChange();
		}

		if (inFlight.size > 0) await Promise.allSettled([...inFlight.values()]);
		if (hasPersistError) throw persistError;

		const outputs: Record<string, ArtifactHandle> = {};
		const verdicts: Record<string, VerdictRef> = {};
		for (const [from, port] of shape.outEdges) {
			const ep = parseEndpoint(from)!;
			if (ep.scope === "in") {
				const h = ownPort(graphInputs, ep.port);
				if (h) setOwn(outputs, port, h);
				const v = ownPort(graphInputVerdicts, ep.port);
				if (v) setOwn(verdicts, port, v);
			} else if (ep.scope === "node") {
				const res = results.get(ep.nodeId);
				if (res?.state === "done") {
					const h = ownPort(res.outputs, ep.port);
					if (h) setOwn(outputs, port, h);
					const v = ownPort(res.verdicts, ep.port);
					if (v) setOwn(verdicts, port, v);
				}
			}
		}

		if (failure) return { status: "failed", outputs, verdicts, error: failure };
		if (needsYou) return { status: "needs_you", outputs, verdicts, error: needsYou };
		if (aborted) return { status: "aborted", outputs, verdicts, error: "aborted" };
		const incompleteForAdmissionStop =
			scope.admissionStopReason !== undefined &&
			shape.order.some((nodeId) => {
				const st = settled.get(nodeId);
				return st !== "done" && st !== "skipped";
			});
		if (incompleteForAdmissionStop) {
			return {
				status: "stopped",
				outputs,
				verdicts,
				error: `pending admission stopped (${scope.admissionStopReason})`,
			};
		}
		for (const port of Object.keys(spec.outputs)) {
			if (!hasOwn(outputs, port)) {
				return { status: "failed", outputs, verdicts, error: `graph '${spec.id}' did not produce declared output '$out.${port}'` };
			}
		}
		return { status: "done", outputs, verdicts };
	}

	private async runRepeatLoop(
		scope: SchedulerScope,
		parentSpec: SubGraphSpec,
		node: NodeSpec & { kind: "loop"; over: "repeat" },
		key: string,
		loopInputs: Record<string, ArtifactHandle>,
		loopInputVerdicts: Record<string, VerdictRef>,
		parentBinding: string,
	): Promise<GraphRunResult> {
		const repeat = node.repeat;
		if (!repeat) return { status: "failed", outputs: {}, verdicts: {}, error: `loop '${key}' missing repeat spec` };
		const child = scope.subgraphs.get(node.subgraph);
		if (!child) return { status: "failed", outputs: {}, verdicts: {}, error: `unknown subgraph '${node.subgraph}'` };
		if (!isPositiveBoundedInt(repeat.maxIterations, MAX_REPEAT_ITERATIONS)) {
			return { status: "failed", outputs: {}, verdicts: {}, error: `loop '${key}' repeat.maxIterations exceeds bound ${MAX_REPEAT_ITERATIONS}` };
		}

		const initialMap = repeat.initialInputs ?? Object.fromEntries(Object.keys(node.inputs ?? {}).map((p) => [p, p]));
		const finalMap = repeat.finalOutputs ?? Object.fromEntries(Object.keys(node.outputs ?? {}).map((p) => [p, p]));
		const staticInputs: Record<string, ArtifactHandle> = {};
		const firstIterInputs: Record<string, ArtifactHandle> = {};
		const staticVerdicts: Record<string, VerdictRef> = {};
		const firstIterVerdicts: Record<string, VerdictRef> = {};

		for (const [loopIn, childIn] of Object.entries(initialMap)) {
			const h = ownPort(loopInputs, loopIn);
			if (!h) return { status: "failed", outputs: {}, verdicts: {}, error: `loop '${key}' missing input '${loopIn}'` };
			setOwn(firstIterInputs, childIn, h);
			if (!hasOwn(repeat.carry, childIn)) setOwn(staticInputs, childIn, h);
			const v = ownPort(loopInputVerdicts, loopIn);
			if (v && isVerdictRef(v)) {
				setOwn(firstIterVerdicts, childIn, v);
				if (!hasOwn(repeat.carry, childIn)) setOwn(staticVerdicts, childIn, v);
			}
		}

		let currentInputs = firstIterInputs;
		let currentVerdicts = firstIterVerdicts;
		let lastOutputs: Record<string, ArtifactHandle> = {};
		let lastVerdicts: Record<string, VerdictRef> = {};

		for (let iter = 1; iter <= repeat.maxIterations; iter += 1) {
			if (this.options.cancellation.signal.aborted) {
				return { status: "aborted", outputs: {}, verdicts: {}, error: "aborted" };
			}
			if (scope.admissionStopReason) {
				return {
					status: "stopped",
					outputs: {},
					verdicts: {},
					error: `pending admission stopped (${scope.admissionStopReason})`,
				};
			}
			const iterBinding = this.childBinding(scope, parentBinding, node, iter);
			const iterRun = await this.runGraph(scope, child, `${key}#${iter}/`, currentInputs, currentVerdicts, iterBinding, iter);
			if (iterRun.status !== "done") {
				return iterRun;
			}
			lastOutputs = iterRun.outputs;
			lastVerdicts = iterRun.verdicts;

			const untilHandle = ownPort(iterRun.outputs, repeat.untilVerdict);
			if (!untilHandle) {
				return {
					status: "failed",
					outputs: {},
					verdicts: {},
					error: `loop '${key}' iteration ${iter} did not produce untilVerdict '${repeat.untilVerdict}'`,
				};
			}
			const verdictCheck = this.options.artifacts.verifyHandle(untilHandle, "VerdictRef", {
				maxBytes: this.maxBytesForKind(child, "VerdictRef"),
				expectedFlowId: this.options.artifacts.flowId,
			});
			if (!verdictCheck.ok || !verdictCheck.verdict) {
				return {
					status: "failed",
					outputs: {},
					verdicts: {},
					error: `loop '${key}' iteration ${iter} untilVerdict failed verification: ${verdictCheck.ok ? "invalid verdict" : verdictCheck.message}`,
				};
			}
			if (verdictCheck.verdict.status === "pass") {
				break;
			}
			if (iter < repeat.maxIterations) {
				const nextInputs: Record<string, ArtifactHandle> = { ...staticInputs };
				const nextVerdicts: Record<string, VerdictRef> = { ...staticVerdicts };
				for (const [childIn, childOut] of Object.entries(repeat.carry)) {
					const carried = ownPort(iterRun.outputs, childOut);
					if (!carried) {
						return {
							status: "failed",
							outputs: {},
							verdicts: {},
							error: `loop '${key}' iteration ${iter} missing carried output '${childOut}'`,
						};
					}
					setOwn(nextInputs, childIn, carried);
					const carriedVerdict = ownPort(iterRun.verdicts, childOut);
					if (carriedVerdict && isVerdictRef(carriedVerdict)) {
						if (ownPort(child.outputs, childOut) === "VerdictRef") {
							const check = this.options.artifacts.verifyHandle(carried, "VerdictRef", {
								maxBytes: this.maxBytesForKind(child, "VerdictRef"),
								expectedFlowId: this.options.artifacts.flowId,
							});
							if (!check.ok || !check.verdict || canonicalJson(check.verdict) !== canonicalJson(carriedVerdict)) {
								return {
									status: "failed",
									outputs: {},
									verdicts: {},
									error: `loop '${key}' iteration ${iter} carried verdict '${childOut}' failed verification`,
								};
							}
						}
						setOwn(nextVerdicts, childIn, carriedVerdict);
					}
				}
				currentInputs = nextInputs;
				currentVerdicts = nextVerdicts;
			}
		}

		const outputs: Record<string, ArtifactHandle> = {};
		const verdicts: Record<string, VerdictRef> = {};
		for (const [childOut, loopOut] of Object.entries(finalMap)) {
			const h = ownPort(lastOutputs, childOut);
			if (h) setOwn(outputs, loopOut, h);
			const v = ownPort(lastVerdicts, childOut);
			if (v) setOwn(verdicts, loopOut, v);
		}
		void parentSpec;
		return { status: "done", outputs, verdicts };
	}

	private async executeLeafNode(
		scope: SchedulerScope,
		spec: SubGraphSpec,
		node: NodeSpec,
		key: string,
		outcomes: Record<string, BranchInputOutcome>,
		presentInputs: Record<string, ArtifactHandle>,
		hasSkipped: boolean,
		binding: string,
		iteration: number | undefined,
	): Promise<
		| { status: "done"; outputs: Record<string, ArtifactHandle>; verdicts: Record<string, VerdictRef> }
		| { status: "needs_you"; error: string }
		| { status: "failed"; error: string }
		| { status: "aborted" }
		| { status: "stopped" }
	> {
		const opts = this.options;
		const manifest = opts.bundle.manifest;
		const adapter = this.resolveAdapter(spec, node);
		const isAdapterNode =
			(node.kind === "agent" && node.impl === "adapter") ||
			(node.kind === "gate" && node.via === "cmd" && node.adapter !== undefined);
		if (isAdapterNode && !adapter) {
			return { status: "failed", error: `unknown_adapter: node '${key}' adapter missing from execution bundle` };
		}

		const effectiveReplayPolicy: ReplayPolicy = adapter ? adapter.replayPolicy : "never";
		const inputDigest = computeAttemptInputDigest({
			bundleSha256: manifest.bundleSha256,
			policySha256: manifest.policySha256,
			receiptDigest: scope.receiptDigest,
			binding,
			node,
			subgraphHash: null,
			inputs: outcomes,
			iteration,
		});

		const priorAttempts = await opts.attempts.listNodeAttempts(scope.flowId, key);
		const leases = await opts.slots.listLeases(manifest.repoId);
		const activeLeaseAttemptIds = new Set(
			leases.filter((l) => l.flowId === scope.flowId).map((l) => l.attemptId),
		);
		const existingNodeState = ownPort(scope.cp.nodes, key) as GraphNodeRunState | undefined;
		const checkpointClaimsDone = existingNodeState?.status === "done";

		const decision = classifyNodeAttempts({
			attempts: priorAttempts,
			flowId: scope.flowId,
			nodeKey: key,
			bundleSha256: manifest.bundleSha256,
			policySha256: manifest.policySha256,
			receiptDigest: scope.receiptDigest,
			inputDigest,
			iteration,
			effectiveReplayPolicy,
			activeLeaseAttemptIds,
			checkpointClaimsDone,
		});

		if (decision.action === "fail") {
			setOwn(scope.cp.nodes, key, { nodeId: key, status: "failed", endedAt: this.now(), lastError: `${decision.code}: ${decision.error}` });
			await this.persist(scope);
			return { status: "failed", error: `${decision.code}: ${decision.error}` };
		}
		if (decision.action === "aborted") {
			return { status: "aborted" };
		}
		if (decision.action === "block_needs_you") {
			if (decision.shouldMarkUncertain) {
				const updated = await opts.attempts.updateAttempt(decision.attempt.identity.attemptId, {
					status: "uncertain",
					effectUncertain: true,
					error: decision.reason,
					endedAt: this.now(),
				});
				this.mirrorAttempt(scope, updated);
			}
			setOwn(scope.cp.nodes, key, {
				nodeId: key,
				status: "needs_you",
				endedAt: this.now(),
				lastError: decision.reason,
			});
			await this.persist(scope);
			return { status: "needs_you", error: decision.reason };
		}
		if (decision.action === "reuse") {
			if (decision.attempt.effectUncertain === true) {
				const reason = `terminal attempt '${decision.attempt.identity.attemptId}' is flagged effectUncertain`;
				setOwn(scope.cp.nodes, key, { nodeId: key, status: "needs_you", endedAt: this.now(), lastError: reason });
				await this.persist(scope);
				return { status: "needs_you", error: reason };
			}
			const verified = this.verifyNodeOutputs(
				spec,
				node,
				decision.attempt.outputs,
				undefined,
				decision.attempt.status === "rejected",
			);
			if (!verified.ok) {
				setOwn(scope.cp.nodes, key, {
					nodeId: key,
					status: "failed",
					endedAt: this.now(),
					lastError: `tampered_or_invalid_artifact: ${verified.code}: ${verified.error}`,
				});
				await this.persist(scope);
				return { status: "failed", error: `${verified.code}: ${verified.error}` };
			}
			const firstVerifiedVerdict = Object.values(verified.verdicts)[0];
			if (
				decision.attempt.verdict !== undefined &&
				(!firstVerifiedVerdict || canonicalJson(decision.attempt.verdict) !== canonicalJson(firstVerifiedVerdict))
			) {
				const errMsg = `tampered_or_invalid_artifact: invalid_verdict: node '${node.id}' persisted verdict does not match verified artifact`;
				setOwn(scope.cp.nodes, key, { nodeId: key, status: "failed", endedAt: this.now(), lastError: errMsg });
				await this.persist(scope);
				return { status: "failed", error: errMsg };
			}
			// Recover any stranded matched terminal lease ONLY after result, identity, and child exit verify.
			const mismatchedLease = leases.find(
				(l) =>
					decision.attempt.resourceLeaseId !== undefined &&
					l.leaseId === decision.attempt.resourceLeaseId &&
					(l.repoId !== manifest.repoId || l.flowId !== scope.flowId || l.attemptId !== decision.attempt.identity.attemptId),
			);
			if (mismatchedLease) {
				const errMsg = `identity_mismatch: terminal attempt '${decision.attempt.identity.attemptId}' resourceLeaseId '${decision.attempt.resourceLeaseId}' does not match active lease owner`;
				setOwn(scope.cp.nodes, key, { nodeId: key, status: "needs_you", endedAt: this.now(), lastError: errMsg });
				await this.persist(scope);
				return { status: "needs_you", error: errMsg };
			}
			const strandedLeases = leases.filter(
				(l) => l.flowId === scope.flowId && l.attemptId === decision.attempt.identity.attemptId,
			);
			if (strandedLeases.length > 0) {
				if (isProcessOrGroupAlive(decision.attempt.pid, decision.attempt.pgid)) {
					const errMsg = `child_still_alive: cannot recover stranded lease for terminal attempt '${decision.attempt.identity.attemptId}' while recorded child ${decision.attempt.pid ?? "?"} (pgid ${decision.attempt.pgid ?? "?"}) may still be alive`;
					setOwn(scope.cp.nodes, key, { nodeId: key, status: "needs_you", endedAt: this.now(), lastError: errMsg });
					await this.persist(scope);
					return { status: "needs_you", error: errMsg };
				}
				for (const stranded of strandedLeases) {
					if (decision.attempt.resourceLeaseId !== undefined && stranded.leaseId !== decision.attempt.resourceLeaseId) {
						const errMsg = `identity_mismatch: stranded lease '${stranded.leaseId}' does not match terminal attempt resourceLeaseId '${decision.attempt.resourceLeaseId}'`;
						setOwn(scope.cp.nodes, key, { nodeId: key, status: "needs_you", endedAt: this.now(), lastError: errMsg });
						await this.persist(scope);
						return { status: "needs_you", error: errMsg };
					}
					if (!opts.slots.releaseExitedLease) {
						const errMsg = `stranded_lease: slot manager does not support safe terminal lease recovery for lease '${stranded.leaseId}'`;
						setOwn(scope.cp.nodes, key, { nodeId: key, status: "needs_you", endedAt: this.now(), lastError: errMsg });
						await this.persist(scope);
						return { status: "needs_you", error: errMsg };
					}
					try {
						await opts.slots.releaseExitedLease({
							leaseId: stranded.leaseId,
							expectedRepoId: manifest.repoId,
							expectedFlowId: scope.flowId,
							expectedAttemptId: decision.attempt.identity.attemptId,
							...(decision.attempt.resourceName !== undefined ? { expectedResourceName: decision.attempt.resourceName } : {}),
							note: `recovered stranded lease for verified ${decision.attempt.status} attempt '${decision.attempt.identity.attemptId}'`,
							at: this.now(),
						});
					} catch (error) {
						const errMsg = `stranded_lease_recovery_failed: ${errorMessage(error)}`;
						setOwn(scope.cp.nodes, key, { nodeId: key, status: "needs_you", endedAt: this.now(), lastError: errMsg });
						await this.persist(scope);
						return { status: "needs_you", error: errMsg };
					}
				}
			}
			this.mirrorAttempt(scope, decision.attempt);
			const reusedState: GraphNodeRunState = {
				nodeId: key,
				status: "done",
				startedAt: decision.attempt.startedAt,
				endedAt: decision.attempt.endedAt ?? this.now(),
				outputs: verified.outputs,
				inputDigest,
			};
			setOwn(scope.cp.nodes, key, reusedState);
			await this.persist(scope);
			return { status: "done", outputs: verified.outputs, verdicts: verified.verdicts };
		}

		// Start a new attempt (`run_new` or `retry`).
		if (opts.cancellation.signal.aborted) {
			return { status: "aborted" };
		}
		if (scope.admissionStopReason) {
			return { status: "stopped" };
		}

		// Close any superseded open attempt (already proven replay-safe with no active lease)
		// BEFORE recording intent for the retry so a node never accumulates two open attempts.
		if (decision.action === "retry" && isOpenAttemptStatus(decision.priorAttempt.status)) {
			const superseded = await opts.attempts.updateAttempt(decision.priorAttempt.identity.attemptId, {
				status: "aborted",
				effectUncertain: false,
				errorCode: SUPERSEDED_BY_RETRY_CODE,
				error: decision.reason,
				endedAt: this.now(),
			});
			this.mirrorAttempt(scope, superseded);
			await this.persist(scope);
		}

		const attemptNumber = decision.nextAttemptNumber;
		const attemptId = createAttemptId(scope.flowId, key, attemptNumber, inputDigest);
		const identity = {
			flowId: scope.flowId,
			nodeKey: key,
			attemptNumber,
			attemptId,
			inputDigest,
			bundleSha256: manifest.bundleSha256,
			policySha256: manifest.policySha256,
			receiptDigest: scope.receiptDigest,
			...(iteration !== undefined ? { iteration } : {}),
		};
		const intentRecord: AttemptRecord = {
			identity,
			...(adapter ? { adapterId: adapter.adapterId, adapterKind: adapter.kind } : {}),
			replayPolicy: effectiveReplayPolicy,
			status: "pending",
			spawnState: "reserved",
		};

		// 1. Persist attempt intent BEFORE acquiring lease or dispatching.
		await opts.attempts.recordIntent(intentRecord);
		this.mirrorAttempt(scope, intentRecord);
		await this.persist(scope);

		// 2. Acquire shared capacity slot if declared on the adapter.
		let lease: ResourceSlotLease | undefined;
		if (adapter?.resource) {
			const combined = createCombinedSignal(opts.cancellation.signal, scope.admissionStopController.signal);
			try {
				lease = await opts.slots.acquire({
					repoId: manifest.repoId,
					resourceName: adapter.resource.name,
					capacity: adapter.resource.capacity,
					flowId: scope.flowId,
					attemptId,
					signal: combined.signal,
				});
			} catch (error) {
				const cancelled = opts.cancellation.signal.aborted;
				const stoppedByAdmission = !cancelled && scope.admissionStopController.signal.aborted;
				const updated = await opts.attempts.updateAttempt(attemptId, {
					status: cancelled || stoppedByAdmission ? "aborted" : "failed",
					spawnState: "reserved",
					effectUncertain: false,
					errorCode: cancelled ? "cancelled" : stoppedByAdmission ? ADMISSION_STOPPED_CODE : "lease_error",
					error: stoppedByAdmission
						? `pending admission stopped before lease acquisition (${scope.admissionStopReason ?? "stopped"})`
						: errorMessage(error),
					endedAt: this.now(),
				});
				this.mirrorAttempt(scope, updated);
				if (cancelled) {
					setOwn(scope.cp.nodes, key, { nodeId: key, status: "pending", lastError: "aborted before lease acquisition" });
					await this.persist(scope);
					return { status: "aborted" };
				}
				if (stoppedByAdmission) {
					setOwn(scope.cp.nodes, key, { nodeId: key, status: "pending", lastError: "pending admission stopped before lease acquisition" });
					await this.persist(scope);
					return { status: "stopped" };
				}
				setOwn(scope.cp.nodes, key, { nodeId: key, status: "failed", endedAt: this.now(), lastError: errorMessage(error) });
				await this.persist(scope);
				return { status: "failed", error: errorMessage(error) };
			} finally {
				combined.dispose();
			}
			const admitted = await opts.attempts.updateAttempt(attemptId, {
				status: "admitted",
				resourceLeaseId: lease.leaseId,
				resourceName: lease.resourceName,
			});
			this.mirrorAttempt(scope, admitted);
			await this.persist(scope);
		}

		// Final cancellation / admission-stop check before dispatch (guaranteed nothing spawned).
		if (opts.cancellation.signal.aborted) {
			await lease?.release("never_spawned");
			const updated = await opts.attempts.updateAttempt(attemptId, {
				status: "aborted",
				spawnState: "reserved",
				effectUncertain: false,
				errorCode: "cancelled",
				error: "aborted before dispatch",
				endedAt: this.now(),
			});
			this.mirrorAttempt(scope, updated);
			setOwn(scope.cp.nodes, key, { nodeId: key, status: "pending", lastError: "aborted before dispatch" });
			await this.persist(scope);
			return { status: "aborted" };
		}
		if (scope.admissionStopReason) {
			if (lease) {
				try {
					await lease.release("never_spawned");
				} catch (error) {
					const msg = `admission stop release failed: ${errorMessage(error)}`;
					await lease.markUncertain(msg).catch(() => undefined);
					const updated = await opts.attempts.updateAttempt(attemptId, {
						status: "uncertain",
						effectUncertain: true,
						errorCode: "lease_error",
						error: msg,
						endedAt: this.now(),
					});
					this.mirrorAttempt(scope, updated);
					setOwn(scope.cp.nodes, key, { nodeId: key, status: "needs_you", endedAt: this.now(), lastError: msg });
					await this.persist(scope);
					return { status: "needs_you", error: msg };
				}
			}
			const updated = await opts.attempts.updateAttempt(attemptId, {
				status: "aborted",
				spawnState: "reserved",
				effectUncertain: false,
				errorCode: ADMISSION_STOPPED_CODE,
				error: `pending admission stopped before dispatch (${scope.admissionStopReason})`,
				endedAt: this.now(),
			});
			this.mirrorAttempt(scope, updated);
			setOwn(scope.cp.nodes, key, { nodeId: key, status: "pending", lastError: "pending admission stopped before dispatch" });
			await this.persist(scope);
			return { status: "stopped" };
		}

		// 3. Persist running state BEFORE invoking the runner.
		const startedAt = this.now();
		const runningRecord = await opts.attempts.updateAttempt(attemptId, { status: "running", startedAt });
		this.mirrorAttempt(scope, runningRecord);
		setOwn(scope.cp.nodes, key, { nodeId: key, status: "running", startedAt });
		await this.persist(scope);

		let dispatchPossibleCalled = false;
		let childSpawnedCalled = false;
		const onDispatchPossible = async (): Promise<void> => {
			const rec = await opts.attempts.updateAttempt(attemptId, { spawnState: "dispatch_possible" });
			this.mirrorAttempt(scope, rec);
			dispatchPossibleCalled = true;
		};
		const onChildSpawned = async (pid: number, pgid?: number): Promise<void> => {
			const rec = await opts.attempts.updateAttempt(attemptId, {
				spawnState: "child_registered",
				pid,
				...(pgid !== undefined ? { pgid } : {}),
			});
			this.mirrorAttempt(scope, rec);
			childSpawnedCalled = true;
		};

		// 4. Dispatch runner (join handler receives BranchInputOutcome; adapter runners receive present handles in `inputs` plus dispatch-bound `inputOutcomes`).
		let execResult: AdapterExecutionResult;
		try {
			if (hasSkipped && scope.fallbackHandlers?.join) {
				const fb = await scope.fallbackHandlers.join(node, jsonClone(outcomes), {
					flowId: scope.flowId,
					nodeKey: key,
					attemptId,
					signal: opts.cancellation.signal,
				});
				execResult = this.normalizeFallback(fb);
			} else if (adapter?.kind === "command") {
				if (!opts.commandRunner) {
					await lease?.release("never_spawned");
					const updated = await opts.attempts.updateAttempt(attemptId, {
						status: "failed",
						effectUncertain: false,
						errorCode: "missing_runner",
						error: `no commandRunner configured for adapter '${adapter.adapterId}'`,
						endedAt: this.now(),
					});
					this.mirrorAttempt(scope, updated);
					setOwn(scope.cp.nodes, key, { nodeId: key, status: "failed", endedAt: this.now(), lastError: updated.error });
					await this.persist(scope);
					return { status: "failed", error: updated.error! };
				}
				const attemptDirRes = allocateAttemptDir(opts.artifacts.rootDir, opts.bundle.snapshotDir, scope.flowId, attemptId);
				if (!attemptDirRes.ok) {
					return await this.failBeforeDispatch(scope, key, attemptId, lease, attemptDirRes.code, attemptDirRes.message);
				}
				const dispatchIdentity = jsonClone(identity);
				const dispatchInputs = jsonClone(presentInputs);
				const dispatchOutcomes = jsonClone(outcomes);
				const revokeBinding = bindDispatchedInputOutcomes({
					identity: dispatchIdentity,
					adapterKind: "command",
					adapterId: adapter.adapterId,
					bundle: opts.bundle,
					artifacts: opts.artifacts,
					attemptDir: attemptDirRes.attemptDir,
					inputs: dispatchInputs,
					inputOutcomes: dispatchOutcomes,
				});
				try {
					execResult = await opts.commandRunner.run({
						identity: dispatchIdentity,
						adapter,
						bundle: opts.bundle,
						artifacts: opts.artifacts,
						inputs: dispatchInputs,
						inputOutcomes: dispatchOutcomes,
						lease,
						signal: opts.cancellation.signal,
						attemptDir: attemptDirRes.attemptDir,
						onDispatchPossible,
						onChildSpawned,
					});
				} finally {
					revokeBinding();
				}
			} else if (adapter?.kind === "agent") {
				if (!opts.agentRunner) {
					await lease?.release("never_spawned");
					const updated = await opts.attempts.updateAttempt(attemptId, {
						status: "failed",
						effectUncertain: false,
						errorCode: "missing_runner",
						error: `no agentRunner configured for adapter '${adapter.adapterId}'`,
						endedAt: this.now(),
					});
					this.mirrorAttempt(scope, updated);
					setOwn(scope.cp.nodes, key, { nodeId: key, status: "failed", endedAt: this.now(), lastError: updated.error });
					await this.persist(scope);
					return { status: "failed", error: updated.error! };
				}
				const attemptDirRes = allocateAttemptDir(opts.artifacts.rootDir, opts.bundle.snapshotDir, scope.flowId, attemptId);
				if (!attemptDirRes.ok) {
					return await this.failBeforeDispatch(scope, key, attemptId, lease, attemptDirRes.code, attemptDirRes.message);
				}
				const dispatchIdentity = jsonClone(identity);
				const dispatchInputs = jsonClone(presentInputs);
				const dispatchOutcomes = jsonClone(outcomes);
				const revokeBinding = bindDispatchedInputOutcomes({
					identity: dispatchIdentity,
					adapterKind: "agent",
					adapterId: adapter.adapterId,
					bundle: opts.bundle,
					artifacts: opts.artifacts,
					attemptDir: attemptDirRes.attemptDir,
					inputs: dispatchInputs,
					inputOutcomes: dispatchOutcomes,
				});
				try {
					execResult = await opts.agentRunner.run({
						identity: dispatchIdentity,
						adapter,
						bundle: opts.bundle,
						artifacts: opts.artifacts,
						inputs: dispatchInputs,
						inputOutcomes: dispatchOutcomes,
						lease,
						signal: opts.cancellation.signal,
						attemptDir: attemptDirRes.attemptDir,
						onDispatchPossible,
						onChildSpawned,
					});
				} finally {
					revokeBinding();
				}
			} else if (scope.fallbackHandlers?.node) {
				const fb = await scope.fallbackHandlers.node(node, jsonClone(presentInputs), {
					flowId: scope.flowId,
					nodeKey: key,
					attemptId,
					signal: opts.cancellation.signal,
				});
				execResult = this.normalizeFallback(fb);
			} else {
				await lease?.release("never_spawned");
				const updated = await opts.attempts.updateAttempt(attemptId, {
					status: "failed",
					effectUncertain: false,
					errorCode: "missing_runner",
					error: `no runner configured for node '${key}'`,
					endedAt: this.now(),
				});
				this.mirrorAttempt(scope, updated);
				setOwn(scope.cp.nodes, key, { nodeId: key, status: "failed", endedAt: this.now(), lastError: updated.error });
				await this.persist(scope);
				return { status: "failed", error: updated.error! };
			}
		} catch (error) {
			// Unexpected throw during dispatch: fail closed as uncertain effect and KEEP lease!
			const msg = `runner threw: ${errorMessage(error)}`;
			await lease?.markUncertain(msg);
			const endedAt = this.now();
			const updated = await opts.attempts.updateAttempt(attemptId, {
				status: "uncertain",
				effectUncertain: true,
				errorCode: "runner_threw",
				error: msg,
				endedAt,
			});
			this.mirrorAttempt(scope, updated);
			setOwn(scope.cp.nodes, key, { nodeId: key, status: "needs_you", startedAt, endedAt, lastError: msg });
			await this.persist(scope);
			return { status: "needs_you", error: msg };
		}

		const wasChildRegistered =
			childSpawnedCalled ||
			lease?.spawnState === "child_registered" ||
			lease?.childPid !== undefined ||
			lease?.childPgid !== undefined;
		const wasDispatchPossible = dispatchPossibleCalled || lease?.spawnState === "dispatch_possible";

		// 5. Verify results and persist attempt + checkpoint BEFORE releasing dependents.
		const endedAt = this.now();
		if (execResult.status === "done" || execResult.status === "rejected") {
			const verified = this.verifyNodeOutputs(
				spec,
				node,
				execResult.outputs,
				execResult.verdicts,
				execResult.status === "rejected",
			);
			if (!verified.ok) {
				if (wasDispatchPossible && !wasChildRegistered) {
					const msg = `${verified.error} (child liveness unconfirmed after dispatch_possible)`;
					await lease?.markUncertain(msg);
					const updated = await opts.attempts.updateAttempt(attemptId, {
						status: "uncertain",
						effectUncertain: true,
						errorCode: verified.code,
						error: msg,
						exitCode: execResult.exitCode,
						endedAt,
					});
					this.mirrorAttempt(scope, updated);
					setOwn(scope.cp.nodes, key, { nodeId: key, status: "needs_you", startedAt, endedAt, lastError: msg });
					await this.persist(scope);
					return { status: "needs_you", error: msg };
				}
				await lease?.release(wasChildRegistered ? "child_exited" : "never_spawned");
				const updated = await opts.attempts.updateAttempt(attemptId, {
					status: "failed",
					effectUncertain: false,
					errorCode: verified.code,
					error: verified.error,
					exitCode: execResult.exitCode,
					endedAt,
				});
				this.mirrorAttempt(scope, updated);
				setOwn(scope.cp.nodes, key, { nodeId: key, status: "failed", startedAt, endedAt, lastError: verified.error });
				await this.persist(scope);
				return { status: "failed", error: verified.error };
			}
			const firstVerdict = Object.values(verified.verdicts)[0];
			const updated = await opts.attempts.updateAttempt(attemptId, {
				status: execResult.status === "rejected" ? "rejected" : "succeeded",
				effectUncertain: false,
				exitCode: execResult.exitCode,
				outputs: verified.outputs,
				...(firstVerdict ? { verdict: firstVerdict } : {}),
				endedAt,
			});
			this.mirrorAttempt(scope, updated);
			if (lease) {
				try {
					await lease.release("child_exited");
				} catch (error) {
					const msg = `lease_release_failed: ${errorMessage(error)}`;
					setOwn(scope.cp.nodes, key, { nodeId: key, status: "needs_you", startedAt, endedAt, lastError: msg });
					await this.persist(scope);
					return { status: "needs_you", error: msg };
				}
			}
			const doneState: GraphNodeRunState = {
				nodeId: key,
				status: "done",
				startedAt,
				endedAt,
				outputs: verified.outputs,
				inputDigest,
			};
			setOwn(scope.cp.nodes, key, doneState);
			await this.persist(scope);
			return { status: "done", outputs: verified.outputs, verdicts: verified.verdicts };
		}

		if (execResult.status === "needs_you") {
			const mustKeepUncertain = execResult.uncertainEffect || (wasDispatchPossible && !wasChildRegistered);
			if (mustKeepUncertain) {
				await lease?.markUncertain(execResult.reason);
			} else if (lease) {
				try {
					await lease.release(wasChildRegistered ? "child_exited" : "never_spawned");
				} catch (error) {
					const msg = `${execResult.reason} (lease release failed: ${errorMessage(error)})`;
					await lease.markUncertain(msg).catch(() => undefined);
					const updated = await opts.attempts.updateAttempt(attemptId, {
						status: "uncertain",
						effectUncertain: true,
						errorCode: execResult.code,
						error: msg,
						...(execResult.exitCode !== undefined ? { exitCode: execResult.exitCode } : {}),
						endedAt,
					});
					this.mirrorAttempt(scope, updated);
					setOwn(scope.cp.nodes, key, { nodeId: key, status: "needs_you", startedAt, endedAt, lastError: msg });
					await this.persist(scope);
					return { status: "needs_you", error: msg };
				}
			}
			const updated = await opts.attempts.updateAttempt(attemptId, {
				status: mustKeepUncertain ? "uncertain" : "failed",
				effectUncertain: mustKeepUncertain,
				errorCode: execResult.code,
				error: execResult.reason,
				...(execResult.exitCode !== undefined ? { exitCode: execResult.exitCode } : {}),
				endedAt,
			});
			this.mirrorAttempt(scope, updated);
			setOwn(scope.cp.nodes, key, { nodeId: key, status: "needs_you", startedAt, endedAt, lastError: execResult.reason });
			await this.persist(scope);
			return { status: "needs_you", error: execResult.reason };
		}

		// Safe pre-spawn operator cancellation (distinct from hard failure and from auto-retry).
		if (
			!wasChildRegistered &&
			!wasDispatchPossible &&
			opts.cancellation.signal.aborted &&
			(execResult.code === "cancelled" || execResult.code === "cancelled_before_spawn")
		) {
			await lease?.release("never_spawned");
			const updated = await opts.attempts.updateAttempt(attemptId, {
				status: "aborted",
				spawnState: "reserved",
				effectUncertain: false,
				errorCode: "cancelled",
				error: execResult.error,
				endedAt,
			});
			this.mirrorAttempt(scope, updated);
			setOwn(scope.cp.nodes, key, { nodeId: key, status: "pending", lastError: execResult.error });
			await this.persist(scope);
			return { status: "aborted" };
		}

		if (wasDispatchPossible && !wasChildRegistered) {
			const msg = `${execResult.error} (child liveness unconfirmed after dispatch_possible)`;
			await lease?.markUncertain(msg);
			const updated = await opts.attempts.updateAttempt(attemptId, {
				status: "uncertain",
				effectUncertain: true,
				errorCode: execResult.code,
				error: msg,
				...(execResult.exitCode !== undefined ? { exitCode: execResult.exitCode } : {}),
				endedAt,
			});
			this.mirrorAttempt(scope, updated);
			setOwn(scope.cp.nodes, key, { nodeId: key, status: "needs_you", startedAt, endedAt, lastError: msg });
			await this.persist(scope);
			return { status: "needs_you", error: msg };
		}

		// Hard execution failure (never converted into a rejection or skipped outcome).
		if (lease) {
			try {
				await lease.release(wasChildRegistered ? "child_exited" : "never_spawned");
			} catch (error) {
				const msg = `${execResult.error} (lease release failed: ${errorMessage(error)})`;
				await lease.markUncertain(msg).catch(() => undefined);
				const updated = await opts.attempts.updateAttempt(attemptId, {
					status: "uncertain",
					effectUncertain: true,
					errorCode: execResult.code,
					error: msg,
					...(execResult.exitCode !== undefined ? { exitCode: execResult.exitCode } : {}),
					endedAt,
				});
				this.mirrorAttempt(scope, updated);
				setOwn(scope.cp.nodes, key, { nodeId: key, status: "needs_you", startedAt, endedAt, lastError: msg });
				await this.persist(scope);
				return { status: "needs_you", error: msg };
			}
		}
		const updated = await opts.attempts.updateAttempt(attemptId, {
			status: "failed",
			effectUncertain: false,
			errorCode: execResult.code,
			error: execResult.error,
			...(execResult.exitCode !== undefined ? { exitCode: execResult.exitCode } : {}),
			endedAt,
		});
		this.mirrorAttempt(scope, updated);
		setOwn(scope.cp.nodes, key, { nodeId: key, status: "failed", startedAt, endedAt, lastError: execResult.error });
		await this.persist(scope);
		return { status: "failed", error: `node '${key}' failed: ${execResult.error}` };
	}

	private async failBeforeDispatch(
		scope: SchedulerScope,
		key: string,
		attemptId: string,
		lease: ResourceSlotLease | undefined,
		errorCode: string,
		error: string,
	): Promise<{ status: "failed"; error: string }> {
		await lease?.release("never_spawned");
		const endedAt = this.now();
		const updated = await this.options.attempts.updateAttempt(attemptId, {
			status: "failed",
			effectUncertain: false,
			errorCode,
			error,
			endedAt,
		});
		this.mirrorAttempt(scope, updated);
		setOwn(scope.cp.nodes, key, { nodeId: key, status: "failed", endedAt, lastError: error });
		await this.persist(scope);
		return { status: "failed", error };
	}

	private normalizeFallback(fb: WorkflowFallbackNodeOutcome): AdapterExecutionResult {
		if (fb.status === "done") {
			return {
				status: "done",
				outputs: fb.outputs,
				verdicts: fb.verdicts ?? {},
				exitCode: 0,
				stdoutBytes: 0,
				stderrBytes: 0,
				durationMs: 0,
			};
		}
		if (fb.status === "rejected") {
			return {
				status: "rejected",
				outputs: fb.outputs,
				verdicts: fb.verdicts,
				exitCode: 2,
				stdoutBytes: 0,
				stderrBytes: 0,
				durationMs: 0,
				reason: fb.reason ?? "rejected",
			};
		}
		if (fb.status === "needs_you") {
			return {
				status: "needs_you",
				code: fb.uncertainEffect ? "effect_uncertain" : "quota_paused",
				reason: fb.reason,
				uncertainEffect: Boolean(fb.uncertainEffect),
				durationMs: 0,
			};
		}
		return {
			status: "failed",
			code: fb.code ?? "fallback_failed",
			error: fb.error,
			durationMs: 0,
		};
	}
}

export type {
	AdapterExecutionResult,
	AgentAdapterRunner,
	BranchInputOutcome,
	CommandAdapterRunner,
	ExecutionBundle,
	WorkflowCancellationHandle,
	WorkflowSchedulerOptions,
};
