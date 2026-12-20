/** Frozen V2 contracts shared by the store, graph, memory, and integration lanes. */
import { createHash } from "node:crypto";

export const V2_LOCKED_SPEC =
	"V1:box-swimlanes | V2:split-accordion | V3:inline-container | V4:flow-tabs | V5:ready-card | V6:dual-wizard | V7:tri-ledger";

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

function writeCanonical(value: JsonValue): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(writeCanonical).join(",")}]`;
	// Emit members directly: ordinary object enumeration would reorder integer-like keys.
	return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${writeCanonical(value[key])}`).join(",")}}`;
}

/** Stable JSON for content hashes. Throws if the value has no top-level JSON representation. */
export function canonicalJson(value: unknown): string {
	// Let native JSON serialization define the data model (e.g. omit undefined object
	// members, keep undefined array slots as null, and reject cyclic or BigInt values).
	const serialized = JSON.stringify(value);
	if (serialized === undefined) throw new TypeError("Value has no JSON representation");
	return writeCanonical(JSON.parse(serialized) as JsonValue);
}

export function sha256Hex(input: string | Uint8Array): string {
	return createHash("sha256").update(input).digest("hex");
}

// Graph and artifact contracts ---------------------------------------------------------

export type BuiltinArtifactKind = "SpecRef" | "TicketBatch" | "WorktreeRef" | "VerdictRef" | "DecisionRef" | "MemoryPatch";
export type CustomArtifactKind = `x-${string}`;
export type ArtifactKind = BuiltinArtifactKind | CustomArtifactKind;

export type VerdictStatus = "pass" | "reject";

/**
 * Structured scientific/gate verdict.
 * `reject` is a clean domain rejection (not a process error); execution failures settle node status `failed`.
 */
export interface VerdictRef {
	v: 1;
	status: VerdictStatus;
	summary: string;
	code?: string;
	score?: number;
	reason?: string;
	metrics?: Record<string, number | string | boolean | null>;
	details?: Record<string, unknown>;
}

export type ArtifactFormat = "json" | "text" | "binary";

export interface ArtifactTypeSpec {
	maxBytes: number;
	mediaType?: string;
	format?: ArtifactFormat;
	description?: string;
}

export interface ArtifactHandle {
	kind: ArtifactKind;
	id: string;
	/** Path under the flow's runtime artifacts directory. */
	path?: string;
	sha256: string;
	summary?: string;
	/** Optional verified byte size for bounded artifact checks. */
	bytes?: number;
}

export type FlowIsolation = "read_research" | "branch_build";
export type AgentNodeImpl = "review_only" | "build_review" | "council" | "parallel_lanes" | "tmux_ticket" | "recon" | "ticketizer" | "adapter";
export type GateVia = "cmd" | "route" | "human" | "mockup";
export type LoopOver = "once" | "tickets" | "repeat";
export type TicketLoopMode = "sequential" | "disjoint_parallel" | "sprint_filter";
export type MemoryTier = "state" | "finding" | "decision";
export type NodePortMap = Record<string, ArtifactKind>;

export type ReplayPolicy = "never" | "idempotent_only" | "operator_only";

export interface CommandAdapterSpec {
	id: string;
	kind: "command";
	/** Relative POSIX path inside the committed repository snapshot. */
	script: string;
	/** Defaults to "node"; other runtimes require explicit local trust opt-in. */
	runtime?: string;
	/** Explicit argv template tokens (no shell interpolation). */
	args?: string[];
	inputs: NodePortMap;
	outputs: NodePortMap;
	/** Named shared capacity slot governed by operator local policy (default capacity 1). */
	resource?: string;
	timeoutMs: number;
	maxOutputBytes: number;
	/** Exit codes (1..255) representing a clean rejection when a VerdictRef output is produced. */
	rejectExitCodes?: number[];
	replayPolicy?: ReplayPolicy;
	description?: string;
}

export interface AgentAdapterSpec {
	id: string;
	kind: "agent";
	/** Operator-selected local role name (model, binary and flags live in local policy, never repo data). */
	role: string;
	/** Relative POSIX path inside the committed repository snapshot. */
	prompt: string;
	inputs: NodePortMap;
	outputs: NodePortMap;
	/** Named shared capacity slot governed by operator local policy (default capacity 1). */
	resource?: string;
	timeoutMs: number;
	maxPromptBytes: number;
	maxOutputBytes: number;
	/** Must be true for artifact-only project-local adapters. */
	readOnly: true;
	/** Agent adapters must never declare "idempotent_only" auto-replay. */
	replayPolicy?: Exclude<ReplayPolicy, "idempotent_only">;
	description?: string;
}

export type AdapterSpec = CommandAdapterSpec | AgentAdapterSpec;

export interface GraphLimits {
	/** Max concurrent nodes in this graph (integer >= 1, capped by local policy). Default 1. */
	maxConcurrency?: number;
	/** Max static worst-case node/iteration expansions (integer >= 1, capped by local policy). */
	maxTotalExpansions?: number;
	/** Max subgraph nesting depth (integer >= 1, capped by local policy). */
	maxDepth?: number;
	/** Max bytes allowed for any single artifact when not overridden (integer >= 1, capped by local policy). */
	maxArtifactBytes?: number;
}

export interface RepeatSpec {
	/** Maximum number of iterations (integer in [1, 8]). */
	maxIterations: number;
	/** Subgraph output port (must be VerdictRef) that triggers early stop when status === "pass". */
	untilVerdict: string;
	/** Mapping from child subgraph input port -> child subgraph output port carried into iteration i+1. */
	carry: Record<string, string>;
	/**
	 * Mapping from loop node input port -> child subgraph input port supplied on iteration 1
	 * (and reused for non-carried static inputs). Defaults to identity matching when omitted.
	 */
	initialInputs?: Record<string, string>;
	/**
	 * Mapping from child subgraph output port -> loop node output port exported after the final iteration.
	 * Defaults to identity matching when omitted.
	 */
	finalOutputs?: Record<string, string>;
}

export type EdgeCondition = "always" | "verdict_pass" | "verdict_reject";
export type SkippedInputPolicy = "skip" | "pass_outcome";

export interface GraphEdgeOptions {
	/** Gate downstream execution on a source VerdictRef; unsatisfied conditions skip cleanly. */
	when?: EdgeCondition;
	/** When "pass_outcome", a join node receives an explicit skipped-branch outcome instead of skipping itself. */
	onSkipped?: SkippedInputPolicy;
}

interface NodeBase {
	id: string;
	label?: string;
	inputs?: NodePortMap;
	outputs?: NodePortMap;
	config?: Record<string, unknown>;
}

export type NodeSpec = NodeBase & (
	| { kind: "agent"; impl: AgentNodeImpl; readOnly?: boolean; adapter?: string }
	| { kind: "gate"; via: GateVia; adapter?: string }
	| { kind: "loop"; over: "once" | "tickets"; mode?: TicketLoopMode; sprint?: string; subgraph: string; repeat?: never }
	| { kind: "loop"; over: "repeat"; subgraph: string; repeat?: RepeatSpec; mode?: never; sprint?: never }
	| { kind: "memory"; op: "read" | "write"; tier: MemoryTier }
);

/** Ports are addressed as nodeId.portName, $in.portName (source), or $out.portName (sink). */
export type GraphEdge = [fromPort: string, toPort: string] | [fromPort: string, toPort: string, options: GraphEdgeOptions];

export interface SubGraphSpec {
	version: 1;
	id: string;
	label: string;
	inputs: NodePortMap;
	outputs: NodePortMap;
	nodes: NodeSpec[];
	edges: GraphEdge[];
	/** Declared bounds for custom `x-*` artifact kinds (and optional overrides for built-ins). */
	artifacts?: Record<string, ArtifactTypeSpec>;
	/** Declarative command/agent adapters scoped to this graph (read_research only). */
	adapters?: Record<string, AdapterSpec>;
	/** Static concurrency, expansion, depth and artifact size bounds (capped by local policy). */
	limits?: GraphLimits;
}

export interface WorkflowSpec extends SubGraphSpec {
	isolation: FlowIsolation;
	targetBranch?: string;
	/** Optional workflow-level concurrency request (capped by local policy; default 1). */
	maxConcurrency?: number;
}

export interface GraphValidationIssue {
	code: string;
	message: string;
	nodeId?: string;
	edge?: GraphEdge;
}

export interface GraphValidationResult {
	ok: boolean;
	issues: GraphValidationIssue[];
	order: string[];
}

// Tickets, sprints, and controlled memory ---------------------------------------------

export type StorePresetKind = "git-hybrid" | "sqlite-git" | "trackercheck";

export interface ProjectConfig {
	version: 1;
	preset: StorePresetKind;
	defaultTargetBranch?: string;
	trackerRoot?: string;
	reReviewPolicy?: "always" | "code_delta";
	createdAt: string;
}

export type TicketKind = "epic" | "feature" | "bug" | "research" | "chore";
export type TicketStatus = "draft" | "ready" | "in_progress" | "needs_you" | "review" | "done";

export interface TicketRecord {
	key: string;
	name: string;
	title: string;
	kind: TicketKind;
	status: TicketStatus;
	parentKey?: string;
	blockedBy: string[];
	sprint?: string;
	owns: string[];
	subgraph?: string;
	briefPath?: string;
	description?: string;
	assignedFlowId?: string;
	activePaneId?: string;
	worktreePath?: string;
	baseHead?: string;
	publishedCommit?: string;
	lastError?: string;
	rev: number;
	createdAt: string;
	updatedAt: string;
}

export type UpsertTicketInput = Pick<TicketRecord, "key" | "name" | "title" | "kind"> &
	Partial<Pick<TicketRecord, "status" | "parentKey" | "blockedBy" | "sprint" | "owns" | "subgraph" | "briefPath" | "description">> & {
		/** Optimistic concurrency precondition when supplied. */
		expectedRev?: number;
	};

export interface SprintRecord {
	id: string;
	name: string;
	goal?: string;
	status: "planned" | "active" | "completed";
	targetBranch?: string;
	createdAt: string;
	updatedAt: string;
}

export interface FindingEvidence {
	kind: "cmd" | "test" | "file_line";
	ref: string;
	exitCode?: number;
	outputDigest?: string;
}

export interface FindingRecord {
	id: string;
	date: string;
	claim: string;
	commitSha: string;
	verifiedBy: FindingEvidence;
	ticketKey?: string;
	flowId?: string;
	createdAt: string;
}

export type FindingInput = Omit<FindingRecord, "id" | "createdAt">;
export type DecisionStatus = "provisional" | "settled" | "rejected";

export interface DecisionRecord {
	id: string;
	date: string;
	title: string;
	text: string;
	status: DecisionStatus;
	proposedBy: string;
	settledBy?: "human";
	userWords?: string;
	artifactSha256?: string;
	specTokens?: string;
	supersedesId?: string;
	supersededById?: string;
	ticketKey?: string;
	flowId?: string;
	createdAt: string;
	settledAt?: string;
}

/** Proposal inputs cannot set settlement or supersession state. */
export type ProposeDecisionInput = Pick<DecisionRecord,
	"date" | "title" | "text" | "proposedBy" | "artifactSha256" | "specTokens" | "ticketKey" | "flowId"
>;

export interface SettleDecisionAction {
	outcome: "settled" | "rejected";
	text?: string;
	userWords?: string;
	supersedesId?: string;
	settledBy: "human";
}

export type MemoryValidationResult<T> = { ok: true; value: T } | { ok: false; code: string; message: string };

/** One op per JSONL line; fold in (lc, opId) order. */
export interface StoreOp {
	v: 1;
	opId: string;
	lc: number;
	ts: string;
	actor: string;
	kind: "ticket_upsert" | "ticket_transition" | "ticket_delete" | "sprint_upsert" | "finding_add" | "decision_propose" | "decision_settle" | "spec_approve";
	payload: Record<string, unknown>;
}

export interface TicketQuarantineError {
	ticketKey?: string;
	code: string;
	message: string;
}

export interface ProjectSnapshot {
	config: ProjectConfig;
	tickets: TicketRecord[];
	sprints: SprintRecord[];
	findings: FindingRecord[];
	decisions: DecisionRecord[];
	/** Map of spec IDs to human-approved canonical SHA-256 hashes. */
	approvedSpecs: Record<string, string>;
	errors: TicketQuarantineError[];
	lamportClock: number;
}

export interface ReadyCardProjection {
	version: 1;
	preset: StorePresetKind;
	updatedAt: string;
	counts: { ready: number; inProgress: number; needsYou: number; done: number; provisionalDecisions: number };
	activeSprint?: string;
	headline: string;
}

// Short-lived leases and git integration ----------------------------------------------

export interface LockOwner {
	pid: number;
	host: string;
	createdAt: string;
	token: string;
	name: string;
}

export interface LockHandle {
	name: string;
	token: string;
	dirPath: string;
	release(): void;
}

export interface LeaseManager {
	readonly locksDir: string;
	/** Throws if the lease cannot be acquired. Never hold it across a test or model call. */
	acquire(name: string): LockHandle;
	/** Returns undefined on contention. */
	tryAcquire(name: string): LockHandle | undefined;
}

export interface CandidateReplayInput {
	ticketKey: string;
	/** H0: base of the worker snapshot. */
	baseHead: string;
	/** S: snapshot tree supplied by the manager, not the live worker worktree. */
	snapshotTree: string;
	/** H1: pinned tip onto which to replay. */
	targetHead: string;
	owns: string[];
}

interface IntegrationFailure {
	ok: false;
	code: string;
	message: string;
	paths?: string[];
}

export type CandidateReplayResult = IntegrationFailure | {
	ok: true;
	intent: PublishIntent;
	candidateTree: string;
	changedPaths: string[];
	/** H0..H1 paths used by the manager to decide whether to re-review. */
	upstreamPaths: string[];
};

/** Save before publishing so recovery can recognize a candidate already in the target history. */
export interface PublishIntent {
	ticketKey: string;
	expectedOld: string;
	candidate: string;
}

export interface PublishCandidateInput extends PublishIntent {
	/** Fully qualified, non-checked-out integration ref. */
	targetRef: string;
}

export type PublishResult = IntegrationFailure | {
	ok: true;
	commit: string;
	alreadyPublished: boolean;
};

export interface LandFlowInput {
	flowId: string;
	flowRef: string;
	/** Pin both refs to the commits the human confirmed. */
	flowHead: string;
	targetRef: string;
	expectedOld: string;
}

export type LandFlowResult = IntegrationFailure | { ok: true; commit: string; changedPaths: string[] };

export interface RefIntegrator {
	readonly repoRoot: string;
	ensureTargetRef(targetBranch: string, fromRev?: string): Promise<
		{ ok: true; targetRef: string; head: string; created: boolean } | { ok: false; code: string; message: string }
	>;
	snapshotWorktreeTree(worktreePath: string): Promise<string>;
	replayCandidate(input: CandidateReplayInput): Promise<CandidateReplayResult>;
	/** Caller must gate and (if required) re-review the pinned candidate before calling. */
	publishCandidate(input: PublishCandidateInput): Promise<PublishResult>;
	landFlow(input: LandFlowInput): Promise<LandFlowResult>;
}

// Worker IPC and durable flow checkpoints ----------------------------------------------

export type WorkerEventKind = "hello" | "heartbeat" | "turn_end" | "input" | "checkpoint" | "needs_you" | "handoff" | "stopped";
export type ManagerInboxKind = "steer" | "abort" | "note";

interface TicketIpcEnvelope {
	v: 1;
	flowId: string;
	ticketKey: string;
	attemptId: string;
	nonce: string;
	/** Monotonically increasing per sender and attempt. */
	seq: number;
	payload: Record<string, unknown>;
}

export interface WorkerOutboxEvent extends TicketIpcEnvelope {
	kind: WorkerEventKind;
}

export interface ManagerInboxMessage extends TicketIpcEnvelope {
	kind: ManagerInboxKind;
}

export type FlowStatus = "pending" | "running" | "needs_you" | "paused" | "completed" | "failed" | "aborted";
export type NodeRunStatus = "pending" | "running" | "needs_you" | "done" | "failed" | "skipped";

export interface NodeRunState {
	nodeId: string;
	status: NodeRunStatus;
	outputs?: Record<string, ArtifactHandle>;
	startedAt?: string;
	endedAt?: string;
	lastError?: string;
}

export interface TicketRunState {
	ticketKey: string;
	status: TicketStatus;
	attemptId?: string;
	nonce?: string;
	lastOutboxSeq?: number;
	lastInboxSeq?: number;
	activePaneId?: string;
	worktreePath?: string;
	baseHead?: string;
	publishIntent?: PublishIntent;
	publishedCommit?: string;
	lastError?: string;
	/** Per-ticket subgraph state; keys are node IDs scoped to this ticket. */
	nodes?: Record<string, NodeRunState>;
}

export type AttemptStatus =
	| "pending"
	| "admitted"
	| "running"
	| "succeeded"
	| "rejected"
	| "failed"
	| "aborted"
	| "uncertain"
	| "reconciled";

export interface AttemptIdentity {
	flowId: string;
	nodeKey: string;
	/** 1-based monotonic attempt number per (flowId, nodeKey). */
	attemptNumber: number;
	attemptId: string;
	/** Hash binding bundle, policy, receipt (when bound), node spec, input handles, and repeat iteration. */
	inputDigest: string;
	bundleSha256: string;
	policySha256: string;
	/** Digest of the `ApprovalReceipt` authorizing this attempt; prevents reusing attempts across different approval receipts. */
	receiptDigest?: string;
	/** Present for iterations inside a repeat loop. */
	iteration?: number;
}

export type AttemptSpawnState = "reserved" | "dispatch_possible" | "child_registered";

export interface AttemptRecord {
	identity: AttemptIdentity;
	adapterId?: string;
	adapterKind?: "command" | "agent";
	replayPolicy: ReplayPolicy;
	status: AttemptStatus;
	resourceLeaseId?: string;
	resourceName?: string;
	/** Durable spawn provenance: reserved (never dispatched), dispatch_possible, or child_registered. */
	spawnState?: AttemptSpawnState;
	pid?: number;
	pgid?: number;
	startedAt?: string;
	endedAt?: string;
	exitCode?: number;
	outputs?: Record<string, ArtifactHandle>;
	verdict?: VerdictRef;
	error?: string;
	errorCode?: string;
	/** True when interruption left side effects or child liveness unconfirmed. */
	effectUncertain?: boolean;
	reconciledBy?: "human";
	reconciledAt?: string;
	reconcileNote?: string;
}

export type WorkflowCancellationReason = "operator_cancelled" | "timeout" | "upstream_failure" | "shutdown";

export interface WorkflowCancellationState {
	cancelled: boolean;
	reason?: WorkflowCancellationReason;
	requestedAt?: string;
	requestedBy?: string;
}

export interface SkippedNodeRecord {
	reason: "verdict_reject" | "verdict_pass" | "upstream_skipped";
	sourceNodeId: string;
	at: string;
}

/**
 * Optional E5 metadata persisted alongside a v1 FlowCheckpoint.
 * A checkpoint is NEVER trust authority: launch and resume must re-verify spec approval and local receipts.
 */
export interface WorkflowCheckpointMeta {
	repoId?: string;
	commitSha?: string;
	bundleSha256?: string;
	policySha256?: string;
	/** Digest of the `ApprovalReceipt` that authorized this run (never trust authority on its own). */
	receiptDigest?: string;
	/** Verified flow-bound input artifact handles keyed by declared workflow input port. Never stores raw source paths or content. */
	inputs?: Record<string, ArtifactHandle>;
	inputHashes?: Record<string, string>;
	maxConcurrency?: number;
	attempts?: Record<string, AttemptRecord>;
	skippedNodes?: Record<string, SkippedNodeRecord>;
	cancellation?: WorkflowCancellationState;
}

export interface FlowCheckpoint {
	version: 1;
	flowId: string;
	workflowId: string;
	/** Hash of the approved workflow spec used to start this run. */
	workflowSha256: string;
	isolation: FlowIsolation;
	status: FlowStatus;
	/** Fully qualified integration ref for branch builds; absent in read-research flows. */
	targetRef?: string;
	targetBranch?: string;
	sprint?: string;
	nodes: Record<string, NodeRunState>;
	tickets: Record<string, TicketRunState>;
	createdAt: string;
	updatedAt: string;
	lastError?: string;
	/** Optional E5 workflow execution metadata (never used as trust authority). */
	workflowMeta?: WorkflowCheckpointMeta;
}

export interface ProjectStore {
	readonly preset: StorePresetKind;
	readonly repoRoot: string;
	isInitialized(): boolean;
	init(config: ProjectConfig): void;
	loadSnapshot(): ProjectSnapshot;
	/** Read the cached projection without folding the log or spawning subprocesses. */
	readReadyCard(): ReadyCardProjection | undefined;
	refreshReadyCard(): ReadyCardProjection;
	upsertTicket(input: UpsertTicketInput): TicketRecord;
	transitionTicket(key: string, status: TicketStatus, details?: Pick<TicketRecord,
		"assignedFlowId" | "activePaneId" | "worktreePath" | "baseHead" | "publishedCommit" | "lastError"
	> & { expectedRev?: number }): TicketRecord;
	upsertSprint(input: Omit<SprintRecord, "createdAt" | "updatedAt">): SprintRecord;
	saveCheckpoint(checkpoint: FlowCheckpoint): void;
	loadCheckpoint(flowId: string): FlowCheckpoint | undefined;
	listCheckpoints(): FlowCheckpoint[];
	recordFinding(input: FindingInput): FindingRecord;
	proposeDecision(input: ProposeDecisionInput): DecisionRecord;
	settleDecision(id: string, action: SettleDecisionAction): DecisionRecord;
	listWorkflowSpecs(): WorkflowSpec[];
	listSubGraphSpecs(): SubGraphSpec[];
	saveWorkflowSpec(spec: WorkflowSpec): void;
	saveSubGraphSpec(spec: SubGraphSpec): void;
	isSpecApproved(specId: string, sha256: string): boolean;
	/** Called by the human approval path with the hash of the previewed spec. */
	approveSpec(specId: string, sha256: string): void;
}
