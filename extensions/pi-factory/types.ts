/**
 * pi-factory — shared Stage-0 types (pure; no runtime imports).
 */

export type FactoryMode = "review_only" | "build_review" | "council" | "parallel_lanes";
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
	| "runner_error"
	/** Live checkout drifted / scratch HEAD diverged / unsafe delta: verified work NOT integrated (worktree preserved). */
	| "worktree_conflict"
	/** `isolation: "worktree"` could not be honoured (non-git, unborn HEAD, sparse checkout, or setup failure). */
	| "worktree_unavailable"
	/** `council` uncovered irreducible architectural clashes (or a tied top Borda vote) requiring human ruling. */
	| "council_clashes"
	/** `parallel_lanes`: two lanes' `Owns:` languages intersect or collide blob-vs-tree (concrete witness in message). */
	| "lane_owns_overlap";

// --- Slice 3: parallel_lanes -----------------------------------------------------------

/** One disjoint lane of a `parallel_lanes` run. */
export interface LaneSpec {
	id: string;
	task: string;
	owns: string[];
	builderModel?: string;
	checkCommand?: string;
	lenses?: string[];
}

export type LaneStatus = "pending" | "running" | "verified" | "needs_you" | "failed" | "aborted";

/** Live per-lane progress (FactoryState.laneStates). */
export interface LaneState {
	id: string;
	task: string;
	owns: string[];
	builderModel: string;
	status: LaneStatus;
	phase: Phase;
	round: number;
	verdict?: Verdict;
	needsYouReason?: NeedsYouReason;
	message?: string;
	worktreePath?: string;
	worktreeBranch?: string;
	builderSessionFile?: string;
	/** Snapshot tree approved by this lane's reviewers (staging input). */
	verifiedTree?: string;
	/** Paths in the lane's verified delta (scratchBaseTree → verifiedTree). */
	changedPaths?: string[];
	openFindings: Finding[];
	notes: Finding[];
}

/**
 * V1.1 schema reservation for a `best_of_n` tournament (Pattern 3). Never set or executed by V1: the mode is
 * NOT part of `FactoryMode`; the shape is frozen here so packets written later remain readable.
 */
export interface BestOfNReservation {
	/** Number of independent candidate builds (2..8). */
	n: number;
	/** Deterministic eval command scoring each candidate (exit 0 + parsed score). */
	evalCommand: string;
	/** Optional per-candidate builder models (cross-family diversity). */
	builderModels?: string[];
	selection?: "eval_score" | "first_pass";
}

/** build_review execution isolation: scratch `git worktree` (default in a git repo with a commit) or in place. */
export type IsolationMode = "worktree" | "inplace";

export type SeatRole = "recon" | "builder" | "gate" | "reviewer" | "council";
export type SeatStatus = "pending" | "working" | "needs_you" | "done" | "failed";
export type Phase = "recon" | "build" | "gate" | "review" | "repair" | "propose" | "critique" | "synthesize" | "done";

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
	/** Effective isolation (set once the run has probed the repository). */
	isolation?: IsolationMode;
	/** council: participating cross-family proposer/judge seats. */
	councilSeats?: LensSpec[];
	/** council: Stage-1 unanchored first pass (omits contextCard in proposals, supplies it in blind critique). */
	unanchored?: boolean;
	/** council: include 4th Minimalist Challenger seat (Ousterhout Design It Twice). */
	challenger?: boolean;
	/** council: serve ephemeral loopback ShowMe HTML comparator on completion. */
	showMe?: boolean;
	/** parallel_lanes: frozen, validated disjoint lanes (normalized Owns). */
	lanes?: LaneSpec[];
	/** Opt-in repo work-tracker directory (relative to the repo root); omitted = zero files written. */
	trackDir?: string;
	/** V1.1 reservation (never set in V1). */
	bestOfN?: BestOfNReservation;
}

export interface CouncilClash {
	topic: string;
	positions: string[];
	recommended?: string;
	reportedBy: string[];
}

export interface CouncilRankEntry {
	label: string;
	seatId: string;
	seatLabel: string;
	model: string;
	family: Family;
	bordaScore: number;
	firstPlaceVotes: number;
	rank: number;
}

export interface CouncilSynthesis {
	winner?: CouncilRankEntry;
	tiedTop: boolean;
	rankings: CouncilRankEntry[];
	agreements: string[];
	traps: Array<{ text: string; reportedBy: string[] }>;
	clashes: CouncilClash[];
	reportMarkdown: string;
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

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface ProgressPolicy {
	/** Send an RPC `steer` nudge if 0 write/edit tool calls have occurred after this many ms (0 disables). */
	scoutingNudgeMs?: number;
	/** Auto-extend wall-clock budget by this chunk when active write/edit/test progress occurred in the window (0 disables). */
	extensionChunkMs?: number;
	/** Hard upper ceiling on total wall-clock duration across all auto-extensions. */
	maxTimeoutMs?: number;
}

export interface RunOptions {
	cwd: string;
	prompt: string;
	model?: string;
	/** Explicit `--thinking <level>` passed to headless Pi RPC children (builders default to `"medium"`). */
	thinking?: ThinkingLevel;
	/** Resume an existing session file (`--session <file>`). */
	sessionFile?: string;
	/** Read-only reviewer: `--no-extensions --tools read,grep,find,ls,bash --exclude-tools edit,write`. */
	readOnly?: boolean;
	extraArgs?: string[];
	stderrLogPath?: string;
	timeoutMs?: number;
	idleTimeoutMs?: number;
	/** Soft wall-clock progress check & pure-scouting nudge policy (PiRpcRunner builders). */
	progressPolicy?: ProgressPolicy;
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
	/** parallel_lanes: lane this seat belongs to. */
	lane?: string;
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
	/** Effective isolation of this run (undefined until decided). */
	isolation?: IsolationMode;
	/** Scratch worktree root (set while it exists; preserved on needs_you/failed, cleared after removal). */
	worktreePath?: string;
	worktreeBranch?: string;
	/** council: deterministic clash-preserving Borda synthesis. */
	council?: CouncilSynthesis;
	/** council: URL of ephemeral ShowMe HTML comparator when `showMe` was enabled. */
	showMeUrl?: string;
	/** parallel_lanes: per-lane live state. */
	laneStates?: LaneState[];
	/** Paths integrated into the live checkout (build_review / parallel_lanes). */
	changedPaths?: string[];
	/** Files written by opt-in tracker sync (after settlement). */
	trackedFiles?: string[];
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
	councilSeats?: string[];
	unanchored?: boolean;
	challenger?: boolean;
	showMe?: boolean;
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
	isolation?: IsolationMode;
	/** Preserved scratch worktree (needs_you / failed) so no builder work is lost. */
	worktreePath?: string;
	worktreeBranch?: string;
	council?: CouncilSynthesis;
	showMeUrl?: string;
	laneStates?: LaneState[];
	trackedFiles?: string[];
}

// --- E6: Runner contract, quota reporting, model telemetry & trusted user config --------

export type AuthStatus = "ready" | "expiring_soon" | "not_ready" | "invalid" | "unknown";

export type ModelInfoSource = "discovered" | "static" | "inferred";

/** Metadata describing a model handled by a `RegisteredRunner`. */
export interface ModelInfo {
	/** Canonical model identifier (e.g. `"cpro/claude-opus-5-5"`, `"cli:claude/sonnet"`, `"cli:agy/gemini-4-neon"`). */
	id: string;
	/** Registered runner ID that owns this model (e.g. `"pi"`, `"cli:claude"`, `"cli:agy"`). */
	runnerId: string;
	family: Family;
	/** Provider / quota-bucket key (e.g. `"cpro"`, `"openai-codex"`, `"cli:claude"`, `"cli:agy:google"`). */
	providerKey: string;
	displayName?: string;
	contextWindow?: number;
	maxOutputTokens?: number;
	thinking?: boolean;
	images?: boolean;
	source: ModelInfoSource;
	/** Explicit model slug pinned for execution when distinct from a bare/aliased ref. */
	pinnedModel?: string;
}

export type QuotaWindowStatus = "ok" | "low" | "exhausted" | "unknown";

export interface QuotaWindow {
	id: string;
	window: string;
	label?: string;
	/** Remaining quota percentage in 0..100 (never rounding a strictly positive fraction down to 0/exhausted). */
	remainingPct?: number;
	/** Raw remaining fraction in 0..1 when available. */
	remainingFraction?: number;
	/** ISO-8601 timestamp when this quota window resets. */
	resetsAt?: string;
	status: QuotaWindowStatus;
	/** Model IDs, slugs, or family tags this quota bucket applies to. */
	appliesTo?: string[];
}

export interface ProviderQuotaStatus {
	authStatus: AuthStatus;
	cooldownUntil?: string;
	resetsAt?: string;
	detail?: string;
}

export interface QuotaReport {
	runnerId: string;
	supported: boolean;
	authStatus: AuthStatus;
	windows: QuotaWindow[];
	providers?: Record<string, ProviderQuotaStatus>;
	cooldownUntil?: string;
	checkedAt: string;
	diagnostic?: string;
}

export interface ProbeOptions {
	timeoutMs?: number;
	target?: string;
	forceRefresh?: boolean;
	signal?: AbortSignal;
}

/** Real execution backend registered in `RunnerRegistry` (extends minimal `AgentRunner`). */
export interface RegisteredRunner extends AgentRunner {
	readonly id: string;
	canHandle(model: string): boolean;
	/** Synchronous, zero-I/O metadata lookup or inference for a model handled by this runner. */
	describe(model: string): ModelInfo;
	listModels(opts?: ProbeOptions): Promise<ModelInfo[]>;
	checkQuota(opts?: ProbeOptions): Promise<QuotaReport>;
}

/** Per-seat advisory telemetry record appended to `~/.pi/agent/factory-model-metrics.jsonl`. */
export interface ModelMetricEvent {
	timestamp: string;
	runId: string;
	model: string;
	runnerId: string;
	family: Family;
	role: SeatRole;
	status: RunnerStatus;
	parseError?: boolean;
	dirtyMutation?: boolean;
	quotaPaused?: boolean;
	durationMs: number;
	turns?: number;
	totalTokens?: number;
	cost?: number;
	gatePassedFirstRound?: boolean;
	repairRounds?: number;
	verdict?: Verdict;
	blockingFindings?: number;
	bordaPts?: number;
	bordaMax?: number;
	firstPlace?: boolean;
}

/** Aggregated advisory scorecard derived from `ModelMetricEvent` records. */
export interface ModelScorecard {
	model: string;
	runnerId?: string;
	family: Family;
	runs: number;
	okCount: number;
	errorCount: number;
	quotaPausedCount: number;
	parseErrorCount: number;
	dirtyMutationCount: number;
	avgDurationMs?: number;
	avgTurns?: number;
	totalTokens: number;
	totalCost: number;
	firstPassGateRate?: number;
	avgRepairRounds?: number;
	blockingFindingsTotal: number;
	councilRuns: number;
	bordaPtsTotal: number;
	bordaMaxTotal: number;
	bordaRate?: number;
	firstPlaceCount: number;
	lastUsedAt?: string;
}

/** Advisory user note for a model ref (strictly model refs only; never binary paths). */
export interface ModelNote {
	avoidRoles?: SeatRole[];
	note?: string;
}

/** Trusted user-global runner preferences (`~/.pi/agent/factory-runners.json`, model refs only). */
export interface RunnerUserConfig {
	roles?: Record<string, string[]>;
	fallbacks?: Record<string, string[]>;
	modelNotes?: Record<string, ModelNote>;
}
