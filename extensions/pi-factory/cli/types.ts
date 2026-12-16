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

export type ParsedCliCommand =
	| ParsedHelpCommand
	| ParsedRunCommand
	| ParsedInspectCommand
	| ParsedRunnersCommand
	| ParsedPruneCommand
	| ParsedTrackerCommand;
