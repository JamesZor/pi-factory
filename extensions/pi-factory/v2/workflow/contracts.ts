/**
 * E5-01 frozen contracts shared by bundle/trust (E5-02), artifact store (E5-03),
 * scheduler/recovery (E5-04), command/slots (E5-05), agent adapter (E5-06),
 * and workflow manager (E5-07).
 *
 * Pure types, limits, and side-effect-free validation helpers only.
 * No runtime scheduling, subprocesses, filesystem I/O, or trust writes.
 */
import {
	canonicalJson,
	type AdapterSpec,
	type AgentAdapterSpec,
	type ArtifactHandle,
	type ArtifactKind,
	type ArtifactTypeSpec,
	type AttemptIdentity,
	type AttemptRecord,
	type AttemptSpawnState,
	type AttemptStatus,
	type CommandAdapterSpec,
	type FlowCheckpoint,
	type FlowIsolation,
	type GraphLimits,
	type ReplayPolicy,
	type RepeatSpec,
	type SubGraphSpec,
	type VerdictRef,
	type VerdictStatus,
	type WorkflowCancellationReason,
	type WorkflowCancellationState,
	type WorkflowCheckpointMeta,
	type WorkflowSpec,
} from "../types.ts";

export type {
	AdapterSpec,
	AgentAdapterSpec,
	ArtifactHandle,
	ArtifactKind,
	ArtifactTypeSpec,
	AttemptIdentity,
	AttemptRecord,
	AttemptSpawnState,
	AttemptStatus,
	CommandAdapterSpec,
	GraphLimits,
	ReplayPolicy,
	RepeatSpec,
	VerdictRef,
	VerdictStatus,
	WorkflowCancellationReason,
	WorkflowCancellationState,
	WorkflowCheckpointMeta,
};

// Limits and identifier patterns --------------------------------------------------------

/** Hard cap on `repeat.maxIterations`. */
export const MAX_REPEAT_ITERATIONS = 8;
/** Default concurrency when unspecified (sequential execution). */
export const DEFAULT_MAX_CONCURRENCY = 1;
export const MAX_CONCURRENCY_LIMIT = 16;
/** Default bound on static worst-case node/iteration expansions across nested loops. */
export const DEFAULT_MAX_TOTAL_EXPANSIONS = 64;
export const MAX_TOTAL_EXPANSIONS_LIMIT = 256;
/** Default and hard cap on subgraph nesting depth. */
export const DEFAULT_MAX_DEPTH = 8;
export const MAX_SUBGRAPH_DEPTH = 8;
/** Default and hard cap on single artifact payload size in bytes. */
export const DEFAULT_MAX_ARTIFACT_BYTES = 16 * 1024 * 1024;
export const MAX_ARTIFACT_BYTES_LIMIT = 64 * 1024 * 1024;
/** Default and hard cap on agent prompt payload size in bytes. */
export const DEFAULT_MAX_PROMPT_BYTES = 256 * 1024;
export const MAX_PROMPT_BYTES_LIMIT = 1024 * 1024;
/** Default and hard cap on single adapter invocation timeout in milliseconds. */
export const DEFAULT_ADAPTER_TIMEOUT_MS = 5 * 60 * 1000;
export const MAX_ADAPTER_TIMEOUT_MS = 60 * 60 * 1000;
/** Limits for explicit command argv arrays (no shell interpolation). */
export const MAX_ADAPTER_ARGS = 64;
export const MAX_ADAPTER_ARG_LENGTH = 4096;
/** Default and hard cap on named shared resource capacities. */
export const DEFAULT_RESOURCE_CAPACITY = 1;
export const MAX_RESOURCE_CAPACITY_LIMIT = 16;
/** Default and hard cap on captured stdout/stderr bytes per command attempt. */
export const DEFAULT_MAX_STDIO_BYTES = 1024 * 1024;
export const MAX_STDIO_BYTES_LIMIT = 4 * 1024 * 1024;

/** Custom project-local artifact kinds must use the `x-` prefix with lowercase safe characters. */
export const CUSTOM_ARTIFACT_KIND_PATTERN = /^x-[a-z0-9][a-z0-9_-]*$/;
export const ADAPTER_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
export const ROLE_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;
export const RESOURCE_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;
export const RUNTIME_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

// Validation options --------------------------------------------------------------------

export interface GraphValidationOptions {
	/** Optional external declarative adapter registry (conflicts with spec.adapters are rejected). */
	adapters?: ReadonlyMap<string, AdapterSpec>;
	/** Trusted operator upper bounds capping spec-declared limits. */
	maxConcurrencyLimit?: number;
	maxTotalExpansionsLimit?: number;
	maxDepthLimit?: number;
	maxArtifactBytesLimit?: number;
	maxAdapterTimeoutMs?: number;
	maxPromptBytesLimit?: number;
	/** Non-"node" command runtimes explicitly permitted by trusted local policy (default: none). */
	allowedRuntimes?: readonly string[];
	/**
	 * Explicit opt-in indicating the caller's execution engine supports E5 conditional/skip
	 * edge semantics (`when: "verdict_pass" | "verdict_reject"`, `onSkipped`).
	 * Defaults to false so legacy callers (including `GraphExecutor`) fail closed.
	 * Never permitted in `branch_build` workflows.
	 */
	allowConditionalEdges?: boolean;
}

// Rejection, skip and join outcome semantics --------------------------------------------

/**
 * Distinguishes domain/gate outcomes from execution errors:
 * - `"pass"`: evaluation succeeded and produced a passing `VerdictRef`.
 * - `"reject"`: evaluation succeeded cleanly and produced a rejecting `VerdictRef` (NOT a process error).
 * - `"failure"`: unexpected exit code, timeout, crash, missing/malformed output, or bound violation.
 */
export type GateOutcomeKind = "pass" | "reject" | "failure";

export type SkipReason = "verdict_reject" | "verdict_pass" | "upstream_skipped";

/**
 * Explicit discriminated input delivered to a join node on an edge with `onSkipped: "pass_outcome"`.
 * A skipped branch can never masquerade as a valid `ArtifactHandle`.
 *
 * Rules:
 * - Normal edge (`onSkipped: "skip"`, default): an unsatisfied `when` condition or skipped upstream
 *   marks the target node `skipped` and propagates `upstream_skipped`.
 * - Join edge (`onSkipped: "pass_outcome"`): when upstream is `skipped` or `when` is false, the join
 *   still executes once all upstream branches reach a terminal state (`done` or `skipped`), receiving
 *   `{ state: "skipped", ... }` for that port.
 * - `failed` or `needs_you` upstream nodes are NEVER converted into skipped-branch outcomes.
 */
export type BranchInputOutcome =
	| { state: "present"; port: string; source: string; handle: ArtifactHandle }
	| { state: "skipped"; port: string; source: string; reason: SkipReason; verdict?: ArtifactHandle };

export type WorkflowNodeOutcome =
	| { status: "done"; outputs: Record<string, ArtifactHandle>; verdicts?: Record<string, VerdictRef> }
	| { status: "skipped"; reason: SkipReason; verdict?: ArtifactHandle }
	| { status: "needs_you"; reason: string; uncertainEffect?: boolean; outputs?: Record<string, ArtifactHandle> }
	| { status: "failed"; error: string; code?: string };

/**
 * Runtime state tracked across iterations of a `loop` node with `over: "repeat"`.
 *
 * Repeat semantics:
 * - Iteration 1 receives `initialInputs` (defaults to identity from loop node inputs to child inputs).
 * - Iteration `i >= 2` receives `carry` outputs from iteration `i - 1` mapped into child inputs,
 *   plus any static non-carried entries from `initialInputs`.
 * - If the `untilVerdict` output port produces a `VerdictRef` with `status === "pass"`, the loop
 *   stops early and emits `finalOutputs` from that iteration.
 * - Otherwise it continues up to `maxIterations` (integer in `[1, 8]`) and emits `finalOutputs`
 *   from the final iteration.
 * - An execution failure (node status `failed`) or uncertainty (`needs_you`) aborts the repeat
 *   immediately rather than counting as a rejection or advancing the iteration counter.
 */
export interface RepeatIterationState {
	iteration: number;
	maxIterations: number;
	carry: Record<string, ArtifactHandle>;
	lastVerdict?: VerdictRef;
	stopReason?: "verdict_pass" | "max_iterations";
}

// Local policy and adapter resolution (E5-02, E5-05, E5-06) -----------------------------

export interface ExecutablePolicy {
	id: string;
	executablePath: string;
	allowedExtensions?: string[];
	allowNonNode?: boolean;
}

export interface AgentRoleProfile {
	role: string;
	runner: string;
	model?: string;
	binaryPath?: string;
	timeoutMs?: number;
	maxPromptBytes?: number;
	maxOutputBytes?: number;
	envAllowlist?: string[];
}

export interface ResourceLimitSpec {
	name: string;
	capacity: number;
}

export interface WorkflowLocalPolicy {
	version: 1;
	/** Node runtime is permitted by default; all other runtimes require explicit entries in `runtimes`. */
	allowNodeRuntime: boolean;
	runtimes: Record<string, ExecutablePolicy>;
	roles: Record<string, AgentRoleProfile>;
	/** Trusted shared resource capacities (default 1 per resource name). */
	resources: Record<string, number>;
	/** Upper bounds capping anything a repository spec requests. */
	limits: {
		maxConcurrency: number;
		maxTotalExpansions: number;
		maxDepth: number;
		maxArtifactBytes: number;
		maxPromptBytes: number;
		maxAdapterTimeoutMs: number;
		maxStdioBytes: number;
	};
	policySha256?: string;
}

export interface ResolvedCommandAdapter {
	adapterId: string;
	kind: "command";
	spec: CommandAdapterSpec;
	executablePath: string;
	runtimeId: string;
	scriptRelPath: string;
	scriptSha256: string;
	resource?: ResourceLimitSpec;
	effectiveTimeoutMs: number;
	effectiveMaxOutputBytes: number;
	effectiveMaxStdioBytes: number;
	replayPolicy: ReplayPolicy;
}

export interface ResolvedAgentAdapter {
	adapterId: string;
	kind: "agent";
	spec: AgentAdapterSpec;
	roleProfile: AgentRoleProfile;
	promptRelPath: string;
	promptSha256: string;
	resource?: ResourceLimitSpec;
	effectiveTimeoutMs: number;
	effectiveMaxPromptBytes: number;
	effectiveMaxOutputBytes: number;
	replayPolicy: Exclude<ReplayPolicy, "idempotent_only">;
}

export type ResolvedAdapter = ResolvedCommandAdapter | ResolvedAgentAdapter;

export interface AdapterResolver {
	resolve(spec: AdapterSpec, bundle: ExecutionBundle): ResolvedAdapter;
}

// Committed snapshot, preview manifest and private bundle (E5-02) -----------------------

export interface BundleFileEntry {
	relPath: string;
	sha256: string;
	bytes: number;
	mode: number;
	role: "spec" | "script" | "prompt" | "data";
}

export interface BundleSpecEntry {
	kind: "workflow" | "subgraph";
	id: string;
	relPath?: string;
	sha256: string;
}

export interface BundleAdapterSummary {
	id: string;
	kind: "command" | "agent";
	specSha256: string;
	executableOrRole: string;
	resource?: string;
	capacity?: number;
	timeoutMs: number;
	maxOutputBytes: number;
	maxPromptBytes?: number;
	replayPolicy: ReplayPolicy;
}

export interface ExecutionBundleManifest {
	version: 1;
	/** Canonical Git common-dir repository identity hash. */
	repoId: string;
	/** Exact committed revision (40- or 64-char hex SHA). */
	commitSha: string;
	workflowId: string;
	workflowSha256: string;
	isolation: "read_research";
	specs: BundleSpecEntry[];
	adapters: BundleAdapterSummary[];
	files: BundleFileEntry[];
	policySha256: string;
	effectiveLimits: GraphLimits & { maxStdioBytes: number };
	/** Canonical SHA-256 of this manifest (excluding `bundleSha256`). */
	bundleSha256: string;
}

export interface ExecutionBundle {
	manifest: ExecutionBundleManifest;
	/** Absolute path to private snapshot directory (never the live checkout). */
	snapshotDir: string;
	workflow: WorkflowSpec;
	subgraphs: ReadonlyMap<string, SubGraphSpec>;
	adapters: ReadonlyMap<string, ResolvedAdapter>;
	verifyIntact(): { ok: true } | { ok: false; code: string; message: string; relPath?: string };
}

export interface BundlePreviewBuilder {
	buildPreview(input: {
		repoRoot: string;
		workflowId: string;
		rev?: string;
		policy: WorkflowLocalPolicy;
	}): Promise<ExecutionBundle>;
}

// Local approval receipt and trust verification (E5-02, E5-07) --------------------------

export interface ApprovalReceipt {
	version: 1;
	receiptId: string;
	repoId: string;
	commitSha: string;
	workflowId: string;
	workflowSha256: string;
	bundleSha256: string;
	policySha256: string;
	approvedBy: "human";
	approvedAt: string;
	expiresAt?: string;
	digest: string;
}

export type TrustFailureCode =
	| "missing_receipt"
	| "malformed_receipt"
	| "repo_mismatch"
	| "commit_mismatch"
	| "workflow_mismatch"
	| "bundle_drift"
	| "policy_drift"
	| "spec_unapproved"
	| "expired"
	| "unsafe_path"
	| "dirty_input";

export type TrustVerificationResult =
	| { ok: true; receipt: ApprovalReceipt }
	| { ok: false; code: TrustFailureCode; message: string };

export interface TrustStore {
	readonly receiptsDir: string;
	writeReceipt(receipt: Omit<ApprovalReceipt, "digest">): ApprovalReceipt;
	readReceipt(repoId: string, workflowId: string): ApprovalReceipt | undefined;
	verifyAuthorization(input: {
		manifest: ExecutionBundleManifest;
		isSpecApproved: (specId: string, sha256: string) => boolean;
		now?: string;
	}): TrustVerificationResult;
	revokeReceipt(repoId: string, workflowId: string): boolean;
}

// Artifact store and verification (E5-03) -----------------------------------------------

export type ArtifactErrorCode =
	| "missing_output"
	| "extra_output"
	| "bad_kind"
	| "size_exceeded"
	| "path_escape"
	| "symlink"
	| "not_regular_file"
	| "hash_mismatch"
	| "cross_run"
	| "invalid_verdict"
	| "invalid_handle"
	| "io_error";

export interface ArtifactValidationError {
	ok: false;
	code: ArtifactErrorCode;
	message: string;
	port?: string;
}

export interface ArtifactStore {
	readonly flowId: string;
	readonly rootDir: string;
	collectAttemptOutputs(input: {
		attemptId: string;
		nodeKey: string;
		declaredOutputs: Readonly<Record<string, ArtifactKind>>;
		artifactTypes?: Readonly<Record<string, ArtifactTypeSpec>>;
		defaultMaxBytes: number;
		attemptDir: string;
		outputPaths: Readonly<Record<string, string>>;
	}): Promise<{ ok: true; handles: Record<string, ArtifactHandle>; verdicts: Record<string, VerdictRef> } | ArtifactValidationError>;
	verifyHandle(
		handle: ArtifactHandle,
		expectedKind: ArtifactKind,
		opts?: { maxBytes?: number; expectedFlowId?: string },
	): { ok: true; bytes: number; verdict?: VerdictRef } | ArtifactValidationError;
	readVerifiedBytes(
		handle: ArtifactHandle,
		expectedKind: ArtifactKind,
		opts?: { maxBytes?: number; expectedFlowId?: string },
	): Promise<{ ok: true; bytes: Uint8Array; verdict?: VerdictRef } | ArtifactValidationError>;
	stageAttemptInputs(input: {
		attemptDir: string;
		inputs: Readonly<Record<string, ArtifactHandle>>;
		declaredInputs: Readonly<Record<string, ArtifactKind>>;
		artifactTypes?: Readonly<Record<string, ArtifactTypeSpec>>;
		defaultMaxBytes: number;
	}): Promise<{ ok: true; stagedPaths: Record<string, string> } | ArtifactValidationError>;
}

// Durable attempts and reconciliation (E5-04, E5-05, E5-06, E5-07) ----------------------

export interface AttemptLedger {
	recordIntent(record: AttemptRecord): Promise<void>;
	updateAttempt(attemptId: string, patch: Partial<AttemptRecord>): Promise<AttemptRecord>;
	getAttempt(attemptId: string): Promise<AttemptRecord | undefined>;
	listNodeAttempts(flowId: string, nodeKey: string): Promise<AttemptRecord[]>;
	listOpenAttempts(flowId: string): Promise<AttemptRecord[]>;
}

export type ReconciliationAction = "mark_failed_safe_to_retry" | "mark_aborted_safe" | "keep_blocked";

export interface ReconciliationInput {
	flowId: string;
	nodeKey: string;
	attemptId: string;
	action: ReconciliationAction;
	by: "human";
	note: string;
	at: string;
}

// Shared resource slots and process control (E5-05) -------------------------------------

export interface ResourceSlotLeaseInfo {
	leaseId: string;
	repoId: string;
	resourceName: string;
	slotIndex: number;
	capacity: number;
	flowId: string;
	attemptId: string;
	ownerPid: number;
	ownerHost: string;
	/** Durable spawn phase. Legacy records omit this field and are treated as ambiguous. */
	spawnState?: AttemptSpawnState;
	childPid?: number;
	childPgid?: number;
	uncertain?: boolean;
	reason?: string;
	acquiredAt: string;
}

export interface ResourceSlotLease extends ResourceSlotLeaseInfo {
	/** Durably marks that dispatch is about to begin (irreversible back to `reserved`). */
	markDispatchPossible?(): Promise<void>;
	markChild(pid: number, pgid?: number): Promise<void>;
	markUncertain(reason: string): Promise<void>;
	release(confirmation: "child_exited" | "never_spawned" | "operator_reconciled"): Promise<void>;
}

export interface ResourceSlotManager {
	acquire(input: {
		repoId: string;
		resourceName: string;
		capacity: number;
		flowId: string;
		attemptId: string;
		signal?: AbortSignal;
	}): Promise<ResourceSlotLease>;
	tryAcquire(input: {
		repoId: string;
		resourceName: string;
		capacity: number;
		flowId: string;
		attemptId: string;
	}): Promise<ResourceSlotLease | undefined>;
	listLeases(repoId: string, resourceName?: string): Promise<ResourceSlotLeaseInfo[]>;
	reconcileLease(input: {
		leaseId: string;
		by: "human";
		note: string;
		at: string;
		expectedRepoId?: string;
		expectedFlowId?: string;
		expectedAttemptId?: string;
	}): Promise<boolean>;
	/**
	 * Safely reclaims a matched non-uncertain terminal lease under the resource metadata lock
	 * only when local ownership, exact identity, `child_registered`, and confirmed child exit hold.
	 * Returns `true` if reclaimed, `false` if already absent (idempotent).
	 */
	releaseExitedLease?(input: {
		leaseId: string;
		expectedRepoId: string;
		expectedFlowId: string;
		expectedAttemptId: string;
		expectedResourceName?: string;
		note: string;
		at: string;
	}): Promise<boolean>;
}

// Adapter execution runners (E5-05, E5-06) ----------------------------------------------

export interface CommandRunRequest {
	identity: AttemptIdentity;
	adapter: ResolvedCommandAdapter;
	bundle: ExecutionBundle;
	artifacts: ArtifactStore;
	/** Genuinely present staged input handles ONLY (skipped ports are omitted). */
	inputs: Readonly<Record<string, ArtifactHandle>>;
	/**
	 * Optional per-port branch outcomes (including explicit skipped inputs for incoming edges
	 * declaring `onSkipped: "pass_outcome"`). Adapter runners require an active scheduler-issued
	 * dispatch binding matching the exact identity, inputs, and outcomes before staging or spawn.
	 */
	inputOutcomes?: Readonly<Record<string, BranchInputOutcome>>;
	lease?: ResourceSlotLease;
	signal?: AbortSignal;
	attemptDir: string;
	/** Records `dispatch_possible` provenance on the durable attempt (including unleased runs). */
	onDispatchPossible?: () => Promise<void>;
	/** Records child PID/PGID provenance on the durable attempt (including unleased runs or failed lease registration). */
	onChildSpawned?: (pid: number, pgid?: number) => Promise<void>;
}

export interface AgentRunRequest {
	identity: AttemptIdentity;
	adapter: ResolvedAgentAdapter;
	bundle: ExecutionBundle;
	artifacts: ArtifactStore;
	/** Genuinely present staged input handles ONLY (skipped ports are omitted). */
	inputs: Readonly<Record<string, ArtifactHandle>>;
	/**
	 * Optional per-port branch outcomes (including explicit skipped inputs for incoming edges
	 * declaring `onSkipped: "pass_outcome"`). Adapter runners require an active scheduler-issued
	 * dispatch binding matching the exact identity, inputs, and outcomes before staging or spawn.
	 */
	inputOutcomes?: Readonly<Record<string, BranchInputOutcome>>;
	lease?: ResourceSlotLease;
	signal?: AbortSignal;
	attemptDir: string;
	/** Records `dispatch_possible` provenance on the durable attempt (including unleased runs). */
	onDispatchPossible?: () => Promise<void>;
	/** Records child PID/PGID provenance on the durable attempt (including unleased runs or failed lease registration). */
	onChildSpawned?: (pid: number, pgid?: number) => Promise<void>;
}

export type AdapterExecutionResult =
	| {
			status: "done";
			outputs: Record<string, ArtifactHandle>;
			verdicts: Record<string, VerdictRef>;
			exitCode: number;
			stdoutBytes: number;
			stderrBytes: number;
			durationMs: number;
	  }
	| {
			status: "rejected";
			outputs: Record<string, ArtifactHandle>;
			verdicts: Record<string, VerdictRef>;
			exitCode: number;
			stdoutBytes: number;
			stderrBytes: number;
			durationMs: number;
			reason: string;
	  }
	| {
			status: "needs_you";
			reason: string;
			code: "quota_paused" | "effect_uncertain" | "timeout_uncertain" | "abort_uncertain" | "orphan_child";
			uncertainEffect: boolean;
			exitCode?: number;
			durationMs: number;
	  }
	| {
			status: "failed";
			code: string;
			error: string;
			exitCode?: number;
			stdoutBytes?: number;
			stderrBytes?: number;
			durationMs: number;
	  };

export interface CommandAdapterRunner {
	run(req: CommandRunRequest): Promise<AdapterExecutionResult>;
}

export interface AgentAdapterRunner {
	run(req: AgentAdapterRunnerRequest): Promise<AdapterExecutionResult>;
}
type AgentAdapterRunnerRequest = AgentRunRequest;

// Cancellation and scheduler options (E5-04, E5-07) -------------------------------------

export interface WorkflowCancellationHandle {
	readonly signal: AbortSignal;
	state(): WorkflowCancellationState;
	requestCancel(reason: WorkflowCancellationReason, requestedBy?: string): void;
}

export interface WorkflowSchedulerOptions {
	maxConcurrency: number;
	maxTotalExpansions: number;
	maxDepth: number;
	bundle: ExecutionBundle;
	artifacts: ArtifactStore;
	attempts: AttemptLedger;
	slots: ResourceSlotManager;
	cancellation: WorkflowCancellationHandle;
	commandRunner?: CommandAdapterRunner;
	agentRunner?: AgentAdapterRunner;
	now?: () => string;
}

// Checkpoint compatibility (E5-04, E5-07) -----------------------------------------------

export interface CheckpointCompatibilityExpected {
	flowId: string;
	workflowId: string;
	workflowSha256: string;
	isolation: FlowIsolation;
	repoId?: string;
	commitSha?: string;
	bundleSha256?: string;
	policySha256?: string;
	/**
	 * When supplied, both `workflowMeta.receiptDigest` and every recorded attempt's
	 * `identity.receiptDigest` must match exactly so recovery cannot reuse an attempt
	 * under a different approval receipt.
	 */
	receiptDigest?: string;
	inputHashes?: Readonly<Record<string, string>>;
}

export type CheckpointCompatibilityResult =
	| { ok: true }
	| { ok: false; code: "checkpoint_mismatch"; message: string };

// Pure contract helpers -----------------------------------------------------------------

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True if `value` is a positive finite integer in `[1, max]`. */
export function isPositiveBoundedInt(value: unknown, max: number): value is number {
	return typeof value === "number" && Number.isInteger(value) && Number.isFinite(value) && value >= 1 && value <= max;
}

/** True if `kind` matches the project-local `x-*` custom artifact kind grammar. */
export function isCustomArtifactKind(kind: unknown): kind is `x-${string}` {
	return typeof kind === "string" && CUSTOM_ARTIFACT_KIND_PATTERN.test(kind);
}

const VERDICT_KEYS = new Set(["v", "status", "summary", "code", "score", "reason", "metrics", "details"]);

/** Strict runtime validator for structured `VerdictRef` payloads. */
export function isVerdictRef(value: unknown): value is VerdictRef {
	if (!isPlainRecord(value)) return false;
	for (const key of Object.keys(value)) {
		if (!VERDICT_KEYS.has(key)) return false;
	}
	if (value.v !== 1) return false;
	if (value.status !== "pass" && value.status !== "reject") return false;
	if (typeof value.summary !== "string") return false;
	if (value.code !== undefined && typeof value.code !== "string") return false;
	if (value.reason !== undefined && typeof value.reason !== "string") return false;
	if (value.score !== undefined && (typeof value.score !== "number" || !Number.isFinite(value.score))) return false;
	if (value.metrics !== undefined) {
		if (!isPlainRecord(value.metrics)) return false;
		for (const v of Object.values(value.metrics)) {
			if (v !== null && typeof v !== "string" && typeof v !== "boolean" && (typeof v !== "number" || !Number.isFinite(v))) {
				return false;
			}
		}
	}
	if (value.details !== undefined && !isPlainRecord(value.details)) return false;
	return true;
}

/**
 * Validates a relative POSIX path inside a repository snapshot.
 * Returns an error string when unsafe, or `undefined` when valid.
 */
export function validateRelativeRepoPath(relPath: unknown): string | undefined {
	if (typeof relPath !== "string" || relPath.length === 0) return "path must be a non-empty string";
	if (/[\x00-\x1f\x7f]/.test(relPath)) return "path must not contain control characters";
	if (relPath.includes("\\")) return "path must use POSIX '/' separators only";
	if (relPath.startsWith("/") || relPath.endsWith("/")) return "path must be relative and must not end with '/'";
	const parts = relPath.split("/");
	if (parts.some((p) => p.length === 0 || p === "." || p === "..")) {
		return "path must not contain empty, '.', or '..' segments";
	}
	if (parts[0] === ".git") return "path must not point inside '.git'";
	return undefined;
}

/**
 * Checks whether a persisted v1 `FlowCheckpoint` is compatible with the current launch/resume parameters.
 * Note: compatibility does NOT grant trust authority; callers must still verify `isSpecApproved` and local receipts.
 */
export function isCheckpointCompatible(cp: FlowCheckpoint, expected: CheckpointCompatibilityExpected): CheckpointCompatibilityResult {
	const fail = (message: string): CheckpointCompatibilityResult => ({ ok: false, code: "checkpoint_mismatch", message });
	if (!isPlainRecord(cp) || cp.version !== 1) return fail("checkpoint version must be 1");
	if (cp.flowId !== expected.flowId) return fail(`checkpoint flowId '${cp.flowId}' does not match expected '${expected.flowId}'`);
	if (cp.workflowId !== expected.workflowId) return fail(`checkpoint workflowId '${cp.workflowId}' does not match expected '${expected.workflowId}'`);
	if (cp.isolation !== expected.isolation) return fail(`checkpoint isolation '${cp.isolation}' does not match expected '${expected.isolation}'`);
	if (cp.workflowSha256 !== expected.workflowSha256) return fail("workflow spec sha256 mismatch");

	const meta = cp.workflowMeta;
	if (expected.repoId !== undefined && meta?.repoId !== expected.repoId) return fail("checkpoint repoId mismatch");
	if (expected.commitSha !== undefined && meta?.commitSha !== expected.commitSha) return fail("checkpoint commitSha mismatch");
	if (expected.bundleSha256 !== undefined && meta?.bundleSha256 !== expected.bundleSha256) return fail("checkpoint bundleSha256 mismatch");
	if (expected.policySha256 !== undefined && meta?.policySha256 !== expected.policySha256) return fail("checkpoint policySha256 mismatch");
	if (expected.receiptDigest !== undefined) {
		if (typeof expected.receiptDigest !== "string" || expected.receiptDigest.length === 0) {
			return fail("expected receiptDigest must be a non-empty string");
		}
		if (meta?.receiptDigest !== expected.receiptDigest) return fail("checkpoint receiptDigest mismatch");
		if (isPlainRecord(meta.attempts)) {
			for (const [attemptKey, attempt] of Object.entries(meta.attempts)) {
				if (!isPlainRecord(attempt) || !isPlainRecord(attempt.identity) || attempt.identity.receiptDigest !== expected.receiptDigest) {
					return fail(`checkpoint attempt '${attemptKey}' receiptDigest mismatch`);
				}
			}
		}
	}
	if (expected.inputHashes !== undefined) {
		if (!isPlainRecord(meta?.inputHashes)) return fail("checkpoint inputHashes missing");
		if (canonicalJson(meta.inputHashes) !== canonicalJson(expected.inputHashes)) return fail("checkpoint inputHashes mismatch");
	}
	return { ok: true };
}

export type ExpansionCheckResult =
	| { ok: true; totalExpansions: number; maxDepth: number }
	| { ok: false; code: "subgraph_recursion" | "expansion_limit_exceeded" | "depth_limit_exceeded" | "unsafe_limit"; message: string };

/**
 * Computes static worst-case node/iteration expansion count and nesting depth across a graph
 * and its reachable subgraphs. Pure and side-effect free; guards against overflow and cycles.
 */
export function computeWorkflowExpansion(
	spec: SubGraphSpec | WorkflowSpec,
	subgraphs?: ReadonlyMap<string, SubGraphSpec>,
	bounds?: { maxTotalExpansions?: number; maxDepth?: number },
): ExpansionCheckResult {
	const maxTotal = bounds?.maxTotalExpansions ?? DEFAULT_MAX_TOTAL_EXPANSIONS;
	const maxDepth = bounds?.maxDepth ?? DEFAULT_MAX_DEPTH;
	const memo = new Map<SubGraphSpec, { cost: number; depth: number }>();
	const fetched = new Map<string, SubGraphSpec | undefined>();
	const stack = new Set<SubGraphSpec>();
	const stackNames: string[] = [];

	const lookup = (key: string): SubGraphSpec | undefined => {
		if (fetched.has(key)) return fetched.get(key);
		const value = subgraphs?.get(key);
		fetched.set(key, value);
		return value;
	};

	const visit = (graph: SubGraphSpec, graphKey: string, currentDepth: number): ExpansionCheckResult => {
		if (currentDepth > maxDepth) {
			return {
				ok: false,
				code: "depth_limit_exceeded",
				message: `subgraph nesting depth ${currentDepth} exceeds limit ${maxDepth} at '${graph.id}'`,
			};
		}
		if (stack.has(graph)) {
			const at = stackNames.indexOf(graphKey);
			const chain = at >= 0 ? [...stackNames.slice(at), graphKey] : [...stackNames, graphKey];
			return {
				ok: false,
				code: "subgraph_recursion",
				message: `recursive subgraph chain: ${chain.join(" -> ")}`,
			};
		}
		const cached = memo.get(graph);
		if (cached) {
			if (currentDepth + cached.depth > maxDepth) {
				return {
					ok: false,
					code: "depth_limit_exceeded",
					message: `subgraph nesting depth ${currentDepth + cached.depth} exceeds limit ${maxDepth} at '${graph.id}'`,
				};
			}
			return { ok: true, totalExpansions: cached.cost, maxDepth: cached.depth };
		}

		stack.add(graph);
		stackNames.push(graphKey);
		let cost = 0;
		let subMaxDepth = 0;
		for (const node of Array.isArray(graph.nodes) ? graph.nodes : []) {
			if (!isPlainRecord(node)) continue;
			cost += 1;
			if (cost > maxTotal) {
				stack.delete(graph);
				stackNames.pop();
				return {
					ok: false,
					code: "expansion_limit_exceeded",
					message: `worst-case workflow expansion exceeds limit ${maxTotal} at '${graph.id}'`,
				};
			}
			if (node.kind === "loop" && typeof node.subgraph === "string" && subgraphs) {
				const child = node.subgraph === graphKey ? graph : lookup(node.subgraph);
				if (!child || !isPlainRecord(child)) continue;
				const multiplier =
					node.over === "repeat"
						? isPlainRecord(node.repeat) && isPositiveBoundedInt(node.repeat.maxIterations, MAX_REPEAT_ITERATIONS)
							? node.repeat.maxIterations
							: undefined
						: 1;
				if (multiplier === undefined) {
					stack.delete(graph);
					stackNames.pop();
					return {
						ok: false,
						code: "unsafe_limit",
						message: `loop node '${node.id}' repeat.maxIterations must be an integer in [1, ${MAX_REPEAT_ITERATIONS}]`,
					};
				}
				const childRes = visit(child, node.subgraph, currentDepth + 1);
				if (!childRes.ok) {
					stack.delete(graph);
					stackNames.pop();
					return childRes;
				}
				if (subMaxDepth < childRes.maxDepth + 1) subMaxDepth = childRes.maxDepth + 1;
				// Overflow-safe check against remaining expansion budget.
				const remaining = maxTotal - cost;
				if (childRes.totalExpansions > Math.floor(remaining / multiplier)) {
					stack.delete(graph);
					stackNames.pop();
					return {
						ok: false,
						code: "expansion_limit_exceeded",
						message: `worst-case workflow expansion exceeds limit ${maxTotal} through loop '${node.id}'`,
					};
				}
				cost += childRes.totalExpansions * multiplier;
			}
		}
		stack.delete(graph);
		stackNames.pop();
		memo.set(graph, { cost, depth: subMaxDepth });
		return { ok: true, totalExpansions: cost, maxDepth: subMaxDepth };
	};

	const res = visit(spec, spec.id, 0);
	if (!res.ok) return res;
	return { ok: true, totalExpansions: res.totalExpansions, maxDepth: res.maxDepth };
}
