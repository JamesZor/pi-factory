/**
 * pi-factory — shared Stage-0 types (pure; no runtime imports).
 */

export type FactoryMode = "review_only" | "build_review";
export type Family = "anthropic" | "openai" | "google" | "unknown";
export type Severity = "P0" | "P1" | "P2" | "NIT";
export type Verdict = "APPROVED" | "APPROVED_WITH_NOTES" | "REQUEST_CHANGES";

/** Terminal + in-flight run status. */
export type RunStatus = "running" | "verified" | "needs_you" | "failed" | "aborted";

/** Why a run stopped in `needs_you` / `failed`. */
export type NeedsYouReason =
	| "blocking_findings"
	| "max_repairs"
	| "parse_error"
	| "DIRTY_MUTATION"
	| "quota_paused"
	| "owns_violation"
	| "check_failed"
	| "runner_error";

export type SeatRole = "recon" | "builder" | "gate" | "reviewer";
export type SeatStatus = "pending" | "working" | "needs_you" | "done" | "failed";
export type Phase = "recon" | "build" | "gate" | "review" | "repair" | "done";

export type SurfaceMode = "topbar" | "topbar-rail" | "rail" | "clean" | "shaded" | "framed";
export const SURFACE_MODES: readonly SurfaceMode[] = ["topbar", "topbar-rail", "rail", "clean", "shaded", "framed"];
export type WidgetView = "drawer" | "compact" | "hidden";

export interface LensSpec {
	/** Lens name, e.g. "correctness", "security". */
	name: string;
	/** Fully-qualified `provider/model` id. */
	model: string;
	/** Set when cross-family enforcement replaced the requested model. */
	swappedFrom?: string;
}

export interface Finding {
	severity: Severity;
	title: string;
	file?: string;
	detail?: string;
	/** Lens that reported the finding (filled in by the engine). */
	lens?: string;
}

export type ParsedVerdict =
	| {
			ok: true;
			/** Effective verdict after the deterministic P0/P1 override. */
			verdict: Verdict;
			/** Verdict as literally emitted by the reviewer. */
			rawVerdict: Verdict;
			findings: Finding[];
			/** True when REQUEST_CHANGES was downgraded (no P0/P1) or APPROVED upgraded (P0/P1 present). */
			overridden: boolean;
	  }
	| { ok: false; reason: "parse_error"; detail: string };

/** Frozen, self-contained run packet (Pattern 6: verbatim user prompt + context card). */
export interface RunPacket {
	runId: string;
	mode: FactoryMode;
	verbatimPrompt: string;
	contextCard: string;
	cwd: string;
	owns: string[];
	checkCommand?: string;
	builderModel: string;
	lenses: LensSpec[];
	maxRepairs: number;
	createdAt: string;
	/** review_only: commit the review scope is diffed from (default HEAD). */
	reviewBase?: string;
	/** review_only: optional pinned target commit (used when clean-tree HEAD~1..HEAD was confirmed). */
	reviewTarget?: string;
}

/** Live telemetry streamed by a runner. */
export interface RunnerTelemetry {
	turn: number;
	activity: string;
	toolName?: string;
	inputTokens: number;
	outputTokens: number;
	totalTokens: number;
	cost: number;
	sessionId?: string;
	sessionFile?: string;
}

export type RunnerStatus = "ok" | "quota_paused" | "error" | "timeout" | "aborted";

export interface RunnerResult {
	status: RunnerStatus;
	text: string;
	sessionId?: string;
	sessionFile?: string;
	telemetry: RunnerTelemetry;
	error?: string;
	stderrTail: string;
	exitCode: number | null;
	signal: string | null;
}

export interface RunOptions {
	cwd: string;
	prompt: string;
	model?: string;
	/** Resume an existing session file (`--session <file>`). */
	sessionFile?: string;
	/** Read-only reviewer: `--no-extensions --tools read,grep,find,ls,bash --exclude-tools edit,write`. */
	readOnly?: boolean;
	extraArgs?: string[];
	stderrLogPath?: string;
	timeoutMs?: number;
	idleTimeoutMs?: number;
	signal?: AbortSignal;
	onTelemetry?: (t: RunnerTelemetry) => void;
}

/** Anything that can execute one agent prompt (PiRpcRunner, or a test double). */
export interface AgentRunner {
	run(opts: RunOptions): Promise<RunnerResult>;
}

export interface SeatState {
	id: string;
	role: SeatRole;
	label: string;
	lens?: string;
	model: string;
	family: Family;
	status: SeatStatus;
	round: number;
	turn: number;
	activity: string;
	toolName?: string;
	totalTokens: number;
	cost: number;
	epistemic: string;
	startedAt?: number;
	endedAt?: number;
	sessionFile?: string;
	verdict?: Verdict;
}

export interface FactoryState {
	runId: string;
	repoSlug: string;
	mode: FactoryMode;
	cwd: string;
	status: RunStatus;
	phase: Phase;
	round: number;
	maxRepairs: number;
	startedAt: number;
	endedAt?: number;
	seats: SeatState[];
	verdict?: Verdict;
	needsYouReason?: NeedsYouReason;
	message?: string;
	/** Open P0/P1 ledger. */
	openFindings: Finding[];
	notes: Finding[];
	prevReviewedSha?: string;
	headSha?: string;
	runDir?: string;
	builderSessionFile?: string;
}

export interface GateResult {
	ok: boolean;
	reason?: "owns_violation" | "check_failed" | "check_timeout";
	changedPaths: string[];
	violatingPaths?: string[];
	exitCode?: number | null;
	tail?: string;
	logPath?: string;
	durationMs: number;
}

// --- Slice 1: JIT recon -----------------------------------------------------------------

export interface ReconSignature {
	/** Repo-relative path (POSIX separators). */
	file: string;
	/** 1-indexed line number. */
	line: number;
	kind: string;
	name: string;
	/** Sanitised, clipped declaration line. */
	text: string;
}

export interface ReconSkip {
	path: string;
	reason: string;
}

export interface ReconResult {
	isGit: boolean;
	/** Repository top-level (or the cwd when not a git repository). */
	root: string;
	branch?: string;
	/** Short HEAD sha, `"UNBORN"` for a repo without commits, `""` outside git. */
	head: string;
	dirtyPaths: string[];
	/** `HEAD~1..HEAD` paths (only when the tree is clean and HEAD~1 exists). */
	changedPaths: string[];
	/** Full sha of the HEAD~1 commit `changedPaths` was computed against (set iff changedPaths was computed). */
	recentBase?: string;
	/** Full sha of HEAD when `recentBase` was computed on a clean tree. */
	recentHead?: string;
	/** Files actually scanned. */
	files: string[];
	skipped: ReconSkip[];
	signatures: ReconSignature[];
	/** Compact card (≤ maxLines lines, ≤ 3500 chars). */
	contextCard: string;
	durationMs: number;
	error?: string;
}

// --- Slice 1: launcher / factory_propose -----------------------------------------------

export type FactoryRecipe = "solo" | FactoryMode;

/** Seed for the D5:hybrid pre-launch alignment. Every field is optional; recon fills the gaps. */
export interface LaunchSeed {
	mode?: FactoryMode;
	/** Verbatim user task. */
	task?: string;
	lenses?: string[];
	owns?: string[];
	checkCommand?: string;
	builderModel?: string;
	maxRepairs?: number;
	contextCard?: string;
	/** Coordination-tax rationale / estimate shown in the launcher title (factory_propose). */
	reason?: string;
	estimatedTax?: string;
}

export interface LaunchInference {
	mode: FactoryMode;
	lenses: string[];
	checkCommand?: string;
	owns: string[];
	fileCount: number;
	summary: string;
}

export interface FactoryResult {
	runId: string;
	status: RunStatus;
	verdict?: Verdict;
	needsYouReason?: NeedsYouReason;
	rounds: number;
	openFindings: Finding[];
	notes: Finding[];
	summary: string;
	runDir?: string;
	builderSessionFile?: string;
	message?: string;
}
