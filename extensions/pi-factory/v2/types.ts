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

export type ArtifactKind = "SpecRef" | "TicketBatch" | "WorktreeRef" | "VerdictRef" | "DecisionRef" | "MemoryPatch";

export interface ArtifactHandle {
	kind: ArtifactKind;
	id: string;
	/** Path under the flow's runtime artifacts directory. */
	path?: string;
	sha256: string;
	summary?: string;
}

export type FlowIsolation = "read_research" | "branch_build";
export type AgentNodeImpl = "review_only" | "build_review" | "council" | "parallel_lanes" | "tmux_ticket" | "recon" | "ticketizer";
export type GateVia = "cmd" | "route" | "human" | "mockup";
export type TicketLoopMode = "sequential" | "disjoint_parallel" | "sprint_filter";
export type MemoryTier = "state" | "finding" | "decision";
export type NodePortMap = Record<string, ArtifactKind>;

interface NodeBase {
	id: string;
	label?: string;
	inputs?: NodePortMap;
	outputs?: NodePortMap;
	config?: Record<string, unknown>;
}

export type NodeSpec = NodeBase & (
	| { kind: "agent"; impl: AgentNodeImpl; readOnly?: boolean }
	| { kind: "gate"; via: GateVia }
	| { kind: "loop"; over: "once" | "tickets"; mode?: TicketLoopMode; sprint?: string; subgraph: string }
	| { kind: "memory"; op: "read" | "write"; tier: MemoryTier }
);

/** Ports are addressed as nodeId.portName, $in.portName (source), or $out.portName (sink). */
export type GraphEdge = [fromPort: string, toPort: string];

export interface SubGraphSpec {
	version: 1;
	id: string;
	label: string;
	inputs: NodePortMap;
	outputs: NodePortMap;
	nodes: NodeSpec[];
	edges: GraphEdge[];
}

export interface WorkflowSpec extends SubGraphSpec {
	isolation: FlowIsolation;
	targetBranch?: string;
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
