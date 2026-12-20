/**
 * pi-factory CLI — Wave 0 Foundation Contract types (pure; zero runtime imports).
 *
 * Invariants:
 * - Zero external runtime dependencies.
 * - Never imports `@earendil-works/pi-*` or `typebox`.
 * - No TypeScript constructor parameter properties (Node v26 type-stripping compatible).
 */

export const EXIT_CODE = {
	/** Verified / command succeeded; `inspect` always exits 0 on successful read. */
	OK: 0,
	/** Unexpected internal/runtime error. */
	ERROR: 1,
	/** CLI usage / `--spec` validation / flag conflict error. */
	USAGE: 2,
	/** `needs_you` triage: `max_repairs`, `plan_changed`, `check_failed`, `parse_error`, `worktree_conflict`, etc. */
	NEEDS_YOU: 3,
	/** Quota / cooldown block: pre-flight `SeatPlanError` or runtime `quota_paused`. */
	QUOTA_BLOCKED: 4,
	/** Active repo lease conflict. */
	BUSY: 5,
	/** Missing runId / ticket / uninitialized `.factory/` when tracker command requires it. */
	NOT_FOUND: 6,
	/** Refused operation: recursion guard `PI_FACTORY_DEPTH >= 1`, non-git dir for mutating/git modes, human-only op. */
	REFUSED: 7,
	SIGINT: 130,
	SIGTERM: 143,
} as const;

export type ExitCode = (typeof EXIT_CODE)[keyof typeof EXIT_CODE];

export type OutputFormat = "ascii" | "json";
export type RunMode = "council" | "review_only" | "build_review" | "parallel_lanes";

export interface CliErrorEnvelope {
	ok: false;
	exitCode: ExitCode;
	code: string;
	message: string;
	detail?: string;
}

export class CliError extends Error {
	readonly exitCode: ExitCode;
	readonly code: string;
	readonly detail?: string;

	constructor(exitCode: ExitCode, code: string, message: string, detail?: string) {
		super(message);
		this.name = "CliError";
		this.exitCode = exitCode;
		this.code = code;
		this.detail = detail;
	}

	toEnvelope(): CliErrorEnvelope {
		const env: CliErrorEnvelope = {
			ok: false,
			exitCode: this.exitCode,
			code: this.code,
			message: this.message,
		};
		if (this.detail !== undefined) env.detail = this.detail;
		return env;
	}
}

// --- Run specification (v1) -----------------------------------------------------------

export interface RunSpecLane {
	id: string;
	task: string;
	owns: string[];
	checkCommand?: string;
	builderModel?: string;
	lenses?: string[];
	maxRepairs?: number;
}

export interface RunSpecV1 {
	version: 1;
	mode: RunMode;
	task: string;
	contextCard?: string;
	autoRecon?: boolean;
	checkCommand?: string;
	builderModel?: string;
	builderThinking?: string;
	reviewerThinking?: string;
	lenses?: string[];
	councilSeats?: string[];
	owns?: string[];
	maxRepairs?: number;
	allowExplicitFallback?: boolean;
	isolation?: "worktree" | "inplace";
	lanes?: RunSpecLane[];
}

// --- Plan preview ---------------------------------------------------------------------

export interface PlanPreviewSeat {
	role: string;
	label: string;
	requested?: string;
	resolved: string;
	family: string;
	substituted?: boolean;
	reason?: string;
}

export interface PlanPreviewLane {
	id: string;
	owns: string[];
	checkCommand?: string;
	builderModel: string;
	lenses: string[];
}

export interface PlanPreview {
	version: 1;
	mode: RunMode;
	cwd: string;
	isGit: boolean;
	planHash: string;
	taskSha256: string;
	checkCommand?: string;
	owns?: string[];
	lanes?: PlanPreviewLane[];
	seats: PlanPreviewSeat[];
	warnings: string[];
	blocked?: string;
}

// --- Repo lease -----------------------------------------------------------------------

export interface LeaseRecord {
	version: 1;
	repoRoot: string;
	repoSlug: string;
	pid: number;
	startedAt: string;
	mode: string;
	runId?: string;
	activeWorktreePaths?: string[];
}

// --- Inspect & run outputs ------------------------------------------------------------

export interface InspectFinding {
	severity: string;
	title: string;
	file?: string;
	detail?: string;
	lens?: string;
}

export interface InspectLaneSummary {
	id: string;
	status: string;
	phase: string;
	round: number;
	verdict?: string;
	needsYouReason?: string;
	worktreePath?: string;
	worktreeBranch?: string;
	owns?: string[];
	changedPaths?: string[];
	openFindings: InspectFinding[];
}

export interface InspectSeatSummary {
	id: string;
	label: string;
	model: string;
	status: string;
	epistemic: string;
	activity: string;
	turn?: number;
	toolName?: string;
}

export interface InspectResult {
	version: 1;
	cwd: string;
	repoRoot: string;
	runId: string;
	runDir: string;
	mode: string;
	status: string;
	phase: string;
	round: number;
	needsYouReason?: string;
	message?: string;
	councilReportPath?: string;
	worktreePath?: string;
	worktreeBranch?: string;
	changedPaths?: string[];
	openFindings: InspectFinding[];
	lanes?: InspectLaneSummary[];
	staleLease?: LeaseRecord;
	seats: InspectSeatSummary[];
}

/**
 * Immutable scalar seat snapshot for live ASCII progress rendering.
 * Volatile counters (`tokens`, `elapsedMs`, `cost`) are isolated under `metrics`
 * so `ascii.ts` can deduplicate structural/turn/tool updates without token churn.
 */
export interface ProgressSeatSnapshot {
	readonly id: string;
	readonly role: string;
	readonly label: string;
	readonly model: string;
	readonly status: string;
	readonly epistemic: string;
	readonly activity: string;
	readonly turn?: number;
	readonly toolName?: string;
	readonly metrics?: {
		readonly tokens?: number;
		readonly inputTokens?: number;
		readonly outputTokens?: number;
		readonly elapsedMs?: number;
		readonly cost?: number;
	};
}

export interface ProgressLaneSnapshot {
	readonly id: string;
	readonly status: string;
	readonly phase: string;
	readonly round: number;
	readonly verdict?: string;
	readonly needsYouReason?: string;
}

/**
 * Immutable scalar projection of live run state consumed by `ascii.ts`.
 * Never retains mutable `FactoryState` references; keeps volatile counters
 * (`tokens`, `elapsedMs`) separate from structural/turn/tool fields.
 */
export interface ProgressProjection {
	readonly runId: string;
	readonly mode: RunMode;
	readonly status: string;
	readonly phase: string;
	readonly round: number;
	readonly maxRepairs: number;
	readonly message?: string;
	readonly seats: readonly ProgressSeatSnapshot[];
	readonly lanes?: readonly ProgressLaneSnapshot[];
	readonly metrics?: {
		readonly tokens?: number;
		readonly elapsedMs?: number;
		readonly cost?: number;
	};
}

export interface CliRunOutput {
	ok: boolean;
	exitCode: ExitCode;
	mode: RunMode;
	preview?: PlanPreview;
	runId?: string;
	runDir?: string;
	status?: string;
	needsYouReason?: string;
	message?: string;
	councilReportPath?: string;
	worktreePath?: string;
	worktreeBranch?: string;
	openFindings?: InspectFinding[];
	lanes?: InspectLaneSummary[];
	planHash?: string;
	summary?: string;
}

// --- Parsed CLI command discriminated union -------------------------------------------

export type TrackerPreset = "git-hybrid" | "sqlite-git" | "trackercheck";
export type TrackerReReviewPolicy = "always" | "code_delta";
export type TrackerTicketKind = "epic" | "feature" | "bug" | "research" | "chore";
export type TrackerTicketStatus = "draft" | "ready" | "in_progress" | "needs_you" | "review" | "done";
export type TrackerSprintStatus = "planned" | "active" | "completed";
export type TrackerDecisionStatus = "provisional" | "settled" | "rejected";

export interface ParsedHelpCommand {
	kind: "help";
	topic?: string;
}

export interface ParsedRunCommand {
	kind: "run";
	mode: RunMode;
	cwd: string;
	format: OutputFormat;
	outPath?: string;
	preview: boolean;
	expectPlan?: string;
	liveIntervalMs: number;
	spec: RunSpecV1;
}

export interface ParsedInspectCommand {
	kind: "inspect";
	cwd: string;
	format: OutputFormat;
	outPath?: string;
	runId?: string;
}

export interface ParsedRunnersCommand {
	kind: "runners";
	cwd: string;
	format: OutputFormat;
	outPath?: string;
	action: "status" | "sync" | "metrics" | "note";
	forceRefresh?: boolean;
	role?: string;
	model?: string;
	avoidRoles?: string[];
	clear?: boolean;
	noteText?: string;
}

export interface ParsedPruneCommand {
	kind: "prune";
	cwd: string;
	format: OutputFormat;
	outPath?: string;
	dryRun: boolean;
}

interface ParsedTrackerBase {
	kind: "tracker";
	cwd: string;
	format: OutputFormat;
	outPath?: string;
}

export interface ParsedTrackerInitCommand extends ParsedTrackerBase {
	subcommand: "init";
	preset?: TrackerPreset;
	targetBranch?: string;
	reReviewPolicy?: TrackerReReviewPolicy;
}

export interface ParsedTrackerBoardCommand extends ParsedTrackerBase {
	subcommand: "board";
	sprint?: string;
	status?: TrackerTicketStatus;
}

export type ParsedTrackerSprintCommand = ParsedTrackerBase &
	(
		| { subcommand: "sprint"; action: "list" }
		| {
				subcommand: "sprint";
				action: "upsert";
				id: string;
				name: string;
				goal?: string;
				status?: TrackerSprintStatus;
				targetBranch?: string;
		  }
		| {
				subcommand: "sprint";
				action: "close";
				id: string;
				status: "completed";
				expectedRev?: number;
		  }
	);

export type ParsedTrackerTicketCommand = ParsedTrackerBase &
	(
		| {
				subcommand: "ticket";
				action: "list";
				sprint?: string;
				status?: TrackerTicketStatus;
		  }
		| {
				subcommand: "ticket";
				action: "show";
				key: string;
		  }
		| {
				subcommand: "ticket";
				action: "upsert";
				key: string;
				name: string;
				title: string;
				ticketKind: TrackerTicketKind;
				status?: TrackerTicketStatus;
				parentKey?: string;
				blockedBy?: string[];
				sprint?: string;
				owns?: string[];
				subgraph?: string;
				briefPath?: string;
				description?: string;
				expectedRev?: number;
		  }
		| {
				subcommand: "ticket";
				action: "move";
				key: string;
				status: TrackerTicketStatus;
				expectedRev?: number;
		  }
	);

export type ParsedTrackerDecisionCommand = ParsedTrackerBase &
	(
		| {
				subcommand: "decision";
				action: "list";
				status?: TrackerDecisionStatus;
		  }
		| {
				subcommand: "decision";
				action: "propose";
				title: string;
				text: string;
				proposedBy?: string;
				date?: string;
				ticketKey?: string;
				flowId?: string;
				artifactSha256?: string;
				specTokens?: string;
		  }
	);

export type ParsedTrackerCommand =
	| ParsedTrackerInitCommand
	| ParsedTrackerBoardCommand
	| ParsedTrackerSprintCommand
	| ParsedTrackerTicketCommand
	| ParsedTrackerDecisionCommand;

// --- Workflow commands (E5-08) --------------------------------------------------------

export type WorkflowCancelReason = "operator_cancelled" | "timeout" | "upstream_failure" | "shutdown";
export type WorkflowReconcileAction = "mark_failed_safe_to_retry" | "mark_aborted_safe" | "keep_blocked";

interface ParsedWorkflowBase {
	kind: "workflow";
	cwd: string;
	format: OutputFormat;
	outPath?: string;
}

export interface ParsedWorkflowListCommand extends ParsedWorkflowBase {
	action: "list";
	rev?: string;
}

export interface ParsedWorkflowPreviewCommand extends ParsedWorkflowBase {
	action: "preview";
	workflowId: string;
	rev?: string;
}

export interface ParsedWorkflowApproveCommand extends ParsedWorkflowBase {
	action: "approve";
	workflowId: string;
	rev?: string;
}

export interface ParsedWorkflowRunCommand extends ParsedWorkflowBase {
	action: "run";
	workflowId: string;
	flowId?: string;
	rev?: string;
	inputFiles?: Record<string, string>;
	expectedBundleSha256?: string;
	expectedPolicySha256?: string;
	maxConcurrency?: number;
}

export interface ParsedWorkflowResumeCommand extends ParsedWorkflowBase {
	action: "resume";
	flowId: string;
	workflowId?: string;
	rev?: string;
	inputFiles?: Record<string, string>;
	expectedBundleSha256?: string;
	expectedPolicySha256?: string;
	maxConcurrency?: number;
}

export interface ParsedWorkflowStatusCommand extends ParsedWorkflowBase {
	action: "status";
	flowId?: string;
}

export interface ParsedWorkflowCancelCommand extends ParsedWorkflowBase {
	action: "cancel";
	flowId: string;
	reason?: WorkflowCancelReason;
}

export interface ParsedWorkflowReconcileCommand extends ParsedWorkflowBase {
	action: "reconcile";
	flowId: string;
	nodeKey: string;
	attemptId: string;
	reconcileAction: WorkflowReconcileAction;
	note: string;
}

export type ParsedWorkflowCommand =
	| ParsedWorkflowListCommand
	| ParsedWorkflowPreviewCommand
	| ParsedWorkflowApproveCommand
	| ParsedWorkflowRunCommand
	| ParsedWorkflowResumeCommand
	| ParsedWorkflowStatusCommand
	| ParsedWorkflowCancelCommand
	| ParsedWorkflowReconcileCommand;

// Pure scalar workflow view models for ASCII rendering (keeps ascii.ts free of v2 imports).

export interface WorkflowListItemView {
	id: string;
	relPath: string;
	source: "committed" | "working_tree_only";
	dirty: boolean;
	valid: boolean;
	isolation?: string;
	label?: string;
	error?: string;
}

export interface WorkflowFlowSummaryView {
	flowId: string;
	workflowId: string;
	recordedStatus: string;
	effectiveStatus: string;
	ownershipState: string;
	artifactsState: string;
	retainedLeases: number;
	uncertainAttempts: number;
	cancelRequested: boolean;
	teardownState: string;
	updatedAt: string;
}

export interface WorkflowListView {
	repoRoot: string;
	repoId: string;
	rev: string;
	commitSha?: string;
	storeInitialized: boolean;
	workflows: WorkflowListItemView[];
	flows: WorkflowFlowSummaryView[];
}

export interface WorkflowGraphNodeView {
	id: string;
	kind: string;
	detail?: string;
}

export interface WorkflowGraphEdgeView {
	from: string;
	to: string;
	when?: string;
	onSkipped?: string;
}

export interface WorkflowSubgraphView {
	id: string;
	label: string;
	inputs: Record<string, string>;
	outputs: Record<string, string>;
	nodes: WorkflowGraphNodeView[];
	edges: WorkflowGraphEdgeView[];
	repeatSummary?: string[];
}

export interface WorkflowSpecApprovalView {
	kind: string;
	id: string;
	relPath: string;
	sha256: string;
	approved: boolean;
}

export interface WorkflowFileEntryView {
	role: string;
	relPath: string;
	bytes: number;
	mode: string;
	sha256: string;
}

export interface WorkflowAdapterView {
	id: string;
	kind: string;
	specSha256: string;
	executableOrRole: string;
	resource?: string;
	capacity?: number;
	timeoutMs: number;
	maxOutputBytes: number;
	maxPromptBytes?: number;
	replayPolicy: string;
	runtimeId?: string;
	scriptRelPath?: string;
	scriptSha256?: string;
	args?: string[];
	rejectExitCodes?: number[];
	maxStdioBytes?: number;
	inputs?: Record<string, string>;
	outputs?: Record<string, string>;
	role?: string;
	runner?: string;
	model?: string;
	binaryPath?: string;
	promptRelPath?: string;
	promptSha256?: string;
	envAllowlist?: string[];
}

export interface WorkflowPreviewView {
	repoId: string;
	repoRoot: string;
	workflowId: string;
	requestedRev: string;
	commitSha: string;
	isolation: string;
	policyPath: string;
	policySha256: string;
	workflowSha256: string;
	bundleSha256: string;
	authorization: {
		ok: boolean;
		code?: string;
		message?: string;
		receiptId?: string;
		receiptDigest?: string;
		approvedAt?: string;
		expiresAt?: string;
	};
	pinningNote: string;
	reapprovalTriggers: string[];
	inputs: Record<string, string>;
	outputs: Record<string, string>;
	graph: {
		nodes: WorkflowGraphNodeView[];
		edges: WorkflowGraphEdgeView[];
		subgraphs: WorkflowSubgraphView[];
	};
	requiredSpecApprovals: WorkflowSpecApprovalView[];
	files: WorkflowFileEntryView[];
	adapters: WorkflowAdapterView[];
	pinnedAgentBinaries: Record<string, string>;
	effectiveLimits: {
		maxConcurrency?: number;
		maxTotalExpansions?: number;
		maxDepth?: number;
		maxArtifactBytes?: number;
	};
}

export interface WorkflowArtifactHandleView {
	port: string;
	kind: string;
	path: string;
	sha256: string;
	bytes?: number;
	summary?: string;
}

export interface WorkflowRetainedLeaseView {
	leaseId: string;
	resourceName: string;
	slotIndex: number;
	capacity: number;
	attemptId: string;
	ownerPid: number;
	ownerHost: string;
	spawnState?: string;
	childPid?: number;
	childPgid?: number;
	uncertain: boolean;
	reason?: string;
	liveness: string;
	terminalAttempt: boolean;
}

export interface WorkflowProcessIdentityView {
	source: string;
	attemptId: string;
	nodeKey?: string;
	leaseId?: string;
	resourceName?: string;
	spawnState?: string;
	pid?: number;
	pgid?: number;
	ownerHost?: string;
	liveness: string;
	reason?: string;
}

export interface WorkflowAttemptView {
	attemptId: string;
	nodeKey: string;
	status: string;
	spawnState?: string;
	pid?: number;
	pgid?: number;
	effectUncertain?: boolean;
	errorCode?: string;
	resourceLeaseId?: string;
}

export interface WorkflowStatusView {
	flowId: string;
	repoId: string;
	workflowId: string;
	recordedStatus: string;
	effectiveStatus: string;
	commitSha?: string;
	bundleSha256?: string;
	policySha256?: string;
	receiptDigest?: string;
	ownership: {
		state: string;
		lockPath: string;
		isCurrentProcess: boolean;
		pid?: number;
		host?: string;
		createdAt?: string;
		reason?: string;
	};
	teardown: {
		requested: boolean;
		state: string;
		reason?: string;
		requestedAt?: string;
		requestedBy?: string;
		unconfirmedReasons: string[];
	};
	artifacts: {
		state: string;
		checkedInputs: number;
		verifiedInputs: number;
		checkedOutputs: number;
		verifiedOutputs: number;
		issues: Array<{ scope: string; name: string; code: string; message: string }>;
		unverifiedReasons: string[];
	};
	retainedCapacity: {
		count: number;
		resources: string[];
		uncertainCount: number;
		unresolvedCount: number;
		liveCount: number;
		exitedTerminalCount: number;
		leases: WorkflowRetainedLeaseView[];
	};
	processIdentity: {
		unresolvedCount: number;
		liveCount: number;
		unknownCount: number;
		exitedCount: number;
		entries: WorkflowProcessIdentityView[];
	};
	inputs: WorkflowArtifactHandleView[];
	outputs: Array<WorkflowArtifactHandleView & { nodeId: string }>;
	openAttempts: WorkflowAttemptView[];
	uncertainAttempts: WorkflowAttemptView[];
	artifactsDir: string;
	checkpointPath: string;
	updatedAt: string;
}

export interface WorkflowRunView {
	ok: boolean;
	exitCode: ExitCode;
	flowId: string;
	repoId: string;
	workflowId: string;
	commitSha: string;
	bundleSha256: string;
	policySha256: string;
	receiptDigest: string;
	status: string;
	error?: string;
	issues: Array<{ code: string; message: string; nodeId?: string }>;
	outputs: WorkflowArtifactHandleView[];
	artifactsDir: string;
	checkpointPath: string;
}

export interface WorkflowApproveView {
	ok: boolean;
	workflowId: string;
	repoId: string;
	commitSha: string;
	workflowSha256: string;
	bundleSha256: string;
	policySha256: string;
	approvedSpecs: Array<{ kind: string; id: string; sha256: string; newlyApproved: boolean }>;
	receiptId: string;
	receiptDigest: string;
	receiptReused: boolean;
	approvedAt: string;
	expiresAt?: string;
	receiptsDir: string;
}

export interface WorkflowCancelView {
	ok: boolean;
	flowId: string;
	repoId: string;
	alreadyCancelled: boolean;
	activeOwnerDetected: boolean;
	cancelled: boolean;
	reason?: string;
	requestedAt?: string;
	requestedBy?: string;
}

export interface WorkflowReconcileView {
	ok: boolean;
	flowId: string;
	nodeKey: string;
	attemptId: string;
	action: WorkflowReconcileAction;
	attemptStatus: string;
	flowStatus: string;
	reconciledLeaseIds: string[];
	note: string;
}

export type ParsedCliCommand =
	| ParsedHelpCommand
	| ParsedRunCommand
	| ParsedInspectCommand
	| ParsedRunnersCommand
	| ParsedPruneCommand
	| ParsedTrackerCommand
	| ParsedWorkflowCommand;
