/**
 * pi-factory CLI — Orchestration run & preview execution engine (E7-05).
 *
 * Isolation invariants:
 * - Zero external runtime dependencies; never imports `@earendil-works/pi-*` or `typebox`.
 * - Never imports sibling Wave 1 CLI modules (`./ascii.ts`, `./lease.ts`, `./inspect.ts`,
 *   `./cmd-ops.ts`, `./cmd-tracker.ts`); accepts optional `onProgress` and `acquireLease`
 *   hooks via `ExecuteRunDeps` for Wave 2 wiring in `cli/main.ts`.
 * - No TypeScript constructor parameter properties (Node v26 type-stripping compatible).
 */

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { gitTopLevel } from "../context.ts";
import {
	DEFAULT_BUILDER_MODEL,
	type FactoryEngineOptions,
	type FactoryRunInput,
	FactoryEngine,
	parseLens,
	providerFamily,
} from "../engine.ts";
import {
	type ModelCatalog,
	loadCachedCatalogSync,
	loadRunnerUserConfigSync,
} from "../runners/catalog.ts";
import {
	SeatPlanError,
	type SeatSubstitution,
	createDefaultRunnerRegistry,
	planSeats,
} from "../runners/planner.ts";
import type { RunnerRegistry } from "../runners/registry.ts";
import type {
	FactoryResult,
	FactoryState,
	Finding,
	LaneSpec,
	LaneState,
	LensSpec,
	QuotaReport,
	RunnerUserConfig,
	SeatState,
	ThinkingLevel,
} from "../types.ts";
import { type WorktreeProbe, probeWorktreeSupport } from "../worktree.ts";
import {
	assertNotRecursiveDepth,
	childEnvForNextDepth,
	computeCanonicalPlanHash,
	computeTaskSha256,
} from "./args.ts";
import {
	CliError,
	type CliRunOutput,
	EXIT_CODE,
	type ExitCode,
	type InspectFinding,
	type InspectLaneSummary,
	type ParsedRunCommand,
	type PlanPreview,
	type PlanPreviewLane,
	type PlanPreviewSeat,
	type ProgressLaneSnapshot,
	type ProgressProjection,
	type ProgressSeatSnapshot,
	type RunMode,
} from "./types.ts";

// --- Dependency injection types for Wave 2 wiring & testing ---------------------------

export interface RunLeaseHandle {
	update?: (patch: { runId?: string; activeWorktreePaths?: string[] }) => void;
	release: () => void | Promise<void>;
}

export interface AcquireLeaseRequest {
	repoRoot: string;
	mode: RunMode;
}

export interface EngineLike {
	run(): Promise<FactoryResult>;
	abort(): void;
}

export interface SignalTarget {
	on(event: "SIGINT" | "SIGTERM", listener: () => void): unknown;
	off(event: "SIGINT" | "SIGTERM", listener: () => void): unknown;
}

export interface ExecuteRunDeps {
	/** Environment override (defaults to `process.env`). */
	env?: NodeJS.ProcessEnv;
	/** Pre-constructed runner registry (defaults to `createDefaultRunnerRegistry` with child depth env). */
	registry?: RunnerRegistry;
	/** Pre-loaded user runner config (defaults to `loadRunnerUserConfigSync`). */
	config?: RunnerUserConfig;
	/** Pre-loaded model catalog (defaults to `loadCachedCatalogSync`). */
	catalog?: ModelCatalog;
	/** Optional pre-fetched quota reports passed to `planSeats`. */
	quotaReports?: QuotaReport[];
	/** Optional `runsRoot` override passed to `FactoryEngine` (never created during `--preview`). */
	runsRoot?: string;
	/** Optional git worktree probe override (defaults to `probeWorktreeSupport`). */
	probeWorktree?: (cwd: string) => Promise<WorktreeProbe>;
	/** Optional git top-level resolver override for unborn/sparse repos (defaults to `gitTopLevel`). */
	resolveGitTopLevel?: (cwd: string) => Promise<string>;
	/** Optional seat planner override (defaults to `planSeats`). */
	planSeatsFn?: typeof planSeats;
	/** Optional repo lease acquisition hook (wired in Wave 2 from `lease.ts`). */
	acquireLease?: (req: AcquireLeaseRequest) => RunLeaseHandle | Promise<RunLeaseHandle>;
	/** Optional live progress callback receiving frozen `ProgressProjection` snapshots. */
	onProgress?: (projection: ProgressProjection) => void;
	/** Optional `FactoryEngine` factory override (primarily for tests). */
	createEngine?: (opts: FactoryEngineOptions, input: FactoryRunInput) => EngineLike;
	/** Install `SIGINT`/`SIGTERM` handlers that call `engine.abort()` (default `true`). */
	installSignals?: boolean;
	/** Custom signal emitter target for tests (defaults to `process`). */
	signalTarget?: SignalTarget;
	/** Clock override (defaults to `Date.now`). */
	now?: () => number;
	/** Record per-seat advisory metrics on settlement (default `true`). */
	recordMetrics?: boolean;
}

export interface BuiltPlanPreview {
	preview: PlanPreview;
	plannedInput: FactoryRunInput;
	repoRoot: string;
	isGit: boolean;
}

// --- Atomic output file writer --------------------------------------------------------

function assertNotSymlinkOrDir(targetPath: string): void {
	try {
		const stat = fs.lstatSync(targetPath);
		if (stat.isSymbolicLink()) {
			throw new CliError(
				EXIT_CODE.REFUSED,
				"UNSAFE_OUT_PATH",
				`Refused: output path is a symbolic link (${targetPath}).`,
			);
		}
		if (stat.isDirectory()) {
			throw new CliError(
				EXIT_CODE.REFUSED,
				"UNSAFE_OUT_PATH",
				`Refused: output path is an existing directory (${targetPath}).`,
			);
		}
	} catch (err) {
		if (err instanceof CliError) throw err;
		const errno = err as NodeJS.ErrnoException;
		if (errno && errno.code === "ENOENT") return;
		throw err;
	}
}

/**
 * Atomically writes `content` to `outPath` via a unique `0o600` temp sibling and rename.
 * Refuses if `outPath` is an existing symbolic link (`CliError(REFUSED, 'UNSAFE_OUT_PATH')`).
 */
export function writeOutputFileAtomic(outPath: string, content: string): void {
	if (typeof outPath !== "string" || outPath.trim().length === 0 || outPath.includes("\0")) {
		throw new CliError(
			EXIT_CODE.USAGE,
			"INVALID_OUT_PATH",
			"Output path must be a non-empty path without NUL bytes.",
		);
	}
	const absOut = path.resolve(outPath);
	assertNotSymlinkOrDir(absOut);

	const dir = path.dirname(absOut);
	const base = path.basename(absOut);
	fs.mkdirSync(dir, { recursive: true });

	const tmpPath = path.join(dir, `.${base}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`);
	let createdTmp = false;
	try {
		const fd = fs.openSync(
			tmpPath,
			fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
			0o600,
		);
		createdTmp = true;
		try {
			fs.writeFileSync(fd, content, { encoding: "utf8" });
		} finally {
			fs.closeSync(fd);
		}
		assertNotSymlinkOrDir(absOut);
		fs.renameSync(tmpPath, absOut);
		createdTmp = false;
	} finally {
		if (createdTmp) {
			try {
				fs.unlinkSync(tmpPath);
			} catch {
				// Best-effort cleanup of temp file.
			}
		}
	}
}

// --- Immutable live progress projection -----------------------------------------------

function projectSeat(seat: SeatState, nowMs: number): ProgressSeatSnapshot {
	const elapsedMs =
		seat.startedAt !== undefined
			? Math.max(0, (seat.endedAt ?? nowMs) - seat.startedAt)
			: undefined;

	const metrics = Object.freeze({
		tokens: seat.totalTokens,
		cost: seat.cost,
		...(elapsedMs !== undefined ? { elapsedMs } : {}),
	});

	const snap: ProgressSeatSnapshot = {
		id: seat.id,
		role: seat.role,
		label: seat.label,
		model: seat.model,
		status: seat.status,
		epistemic: seat.epistemic,
		activity: seat.activity,
		turn: seat.turn,
		...(seat.toolName !== undefined ? { toolName: seat.toolName } : {}),
		metrics,
	};
	return Object.freeze(snap);
}

function projectLane(lane: LaneState): ProgressLaneSnapshot {
	const snap: ProgressLaneSnapshot = {
		id: lane.id,
		status: lane.status,
		phase: lane.phase,
		round: lane.round,
		...(lane.verdict !== undefined ? { verdict: lane.verdict } : {}),
		...(lane.needsYouReason !== undefined ? { needsYouReason: lane.needsYouReason } : {}),
	};
	return Object.freeze(snap);
}

/**
 * Produces a deeply frozen scalar `ProgressProjection` snapshot from live `FactoryState`.
 * Retains zero mutable references to `FactoryState` or `SeatState` and isolates volatile
 * counters (`tokens`, `cost`, `elapsedMs`) under `metrics`.
 */
export function projectFactoryState(state: FactoryState): ProgressProjection {
	const nowMs = Date.now();
	const seats = Object.freeze(state.seats.map((s) => projectSeat(s, nowMs)));

	let totalTokens = 0;
	let totalCost = 0;
	for (const s of state.seats) {
		totalTokens += s.totalTokens;
		totalCost += s.cost;
	}
	const elapsedMs =
		state.startedAt !== undefined
			? Math.max(0, (state.endedAt ?? nowMs) - state.startedAt)
			: undefined;

	const metrics = Object.freeze({
		tokens: totalTokens,
		cost: totalCost,
		...(elapsedMs !== undefined ? { elapsedMs } : {}),
	});

	const lanes =
		state.laneStates && state.laneStates.length > 0
			? Object.freeze(state.laneStates.map(projectLane))
			: undefined;

	const projection: ProgressProjection = {
		runId: state.runId,
		mode: state.mode,
		status: state.status,
		phase: state.phase,
		round: state.round,
		maxRepairs: state.maxRepairs,
		...(state.message !== undefined ? { message: state.message } : {}),
		seats,
		...(lanes !== undefined ? { lanes } : {}),
		metrics,
	};
	return Object.freeze(projection);
}

// --- Exit code mapping ----------------------------------------------------------------

/** Maps a settled `FactoryResult` (plus optional interrupting signal) to the CLI exit code. */
export function mapFactoryResultToExitCode(
	res: FactoryResult,
	interruptedSignal?: "SIGINT" | "SIGTERM",
): ExitCode {
	if (interruptedSignal === "SIGINT") return EXIT_CODE.SIGINT;
	if (interruptedSignal === "SIGTERM") return EXIT_CODE.SIGTERM;

	switch (res.status) {
		case "verified":
			return EXIT_CODE.OK;
		case "needs_you":
			if (res.needsYouReason === "quota_paused") return EXIT_CODE.QUOTA_BLOCKED;
			return EXIT_CODE.NEEDS_YOU;
		case "aborted":
			return EXIT_CODE.ERROR;
		case "failed":
			return EXIT_CODE.ERROR;
		default:
			return EXIT_CODE.ERROR;
	}
}

// --- Plan preview builder -------------------------------------------------------------

function buildFactoryInputFromCommand(cmd: ParsedRunCommand): FactoryRunInput {
	const spec = cmd.spec;
	const input: FactoryRunInput = {
		mode: cmd.mode,
		// Pattern 6: preserve task verbatim (never trim).
		task: spec.task,
		cwd: cmd.cwd,
	};
	if (spec.contextCard !== undefined) {
		// Pattern 6: preserve contextCard verbatim (never trim).
		input.contextCard = spec.contextCard;
	}
	if (spec.autoRecon !== undefined) input.autoRecon = spec.autoRecon;
	if (spec.checkCommand !== undefined) input.checkCommand = spec.checkCommand;
	if (spec.builderModel !== undefined) input.builderModel = spec.builderModel;
	if (spec.builderThinking !== undefined) {
		input.builderThinking = spec.builderThinking as ThinkingLevel;
	}
	if (spec.lenses !== undefined) input.lenses = [...spec.lenses];
	if (spec.councilSeats !== undefined) input.councilSeats = [...spec.councilSeats];
	if (spec.owns !== undefined) input.owns = [...spec.owns];
	if (spec.maxRepairs !== undefined) input.maxRepairs = spec.maxRepairs;
	if (spec.isolation !== undefined) input.isolation = spec.isolation;
	if (spec.lanes !== undefined) {
		input.lanes = spec.lanes.map((lane): LaneSpec => {
			const mapped: LaneSpec = {
				id: lane.id,
				// Pattern 6: preserve lane task verbatim (never trim).
				task: lane.task,
				owns: [...lane.owns],
			};
			if (lane.checkCommand !== undefined) mapped.checkCommand = lane.checkCommand;
			if (lane.builderModel !== undefined) mapped.builderModel = lane.builderModel;
			if (lane.lenses !== undefined) mapped.lenses = [...lane.lenses];
			return mapped;
		});
	}
	return input;
}

function findSubstitution(
	subs: readonly SeatSubstitution[],
	seat: string,
	role?: string,
): SeatSubstitution | undefined {
	return subs.find((s) => s.seat === seat && (role === undefined || s.role === role));
}

function toPreviewSeat(
	role: string,
	label: string,
	resolved: string,
	sub: SeatSubstitution | undefined,
	requestedFallback?: string,
	swappedFrom?: string,
): PlanPreviewSeat {
	const seat: PlanPreviewSeat = {
		role,
		label,
		resolved,
		family: providerFamily(resolved),
	};
	if (sub) {
		seat.requested = sub.from;
		seat.substituted = true;
		seat.reason = sub.reason;
	} else if (swappedFrom) {
		seat.requested = swappedFrom;
		seat.substituted = true;
	} else if (requestedFallback !== undefined) {
		seat.requested = requestedFallback;
	}
	return seat;
}

function formatLensEntry(lens: string | LensSpec): string {
	if (typeof lens === "string") return lens;
	return `${lens.name}=${lens.model}`;
}

function extractPreviewSeatsAndLanes(
	mode: RunMode,
	plannedInput: FactoryRunInput,
	substitutions: readonly SeatSubstitution[],
	spec: ParsedRunCommand["spec"],
): { seats: PlanPreviewSeat[]; lanes?: PlanPreviewLane[] } {
	const seats: PlanPreviewSeat[] = [];

	if (mode === "build_review") {
		const builderModel = plannedInput.builderModel ?? DEFAULT_BUILDER_MODEL;
		seats.push(
			toPreviewSeat(
				"builder",
				"builder",
				builderModel,
				findSubstitution(substitutions, "builder", "builder"),
				spec.builderModel,
			),
		);
		for (const rawLens of plannedInput.lenses ?? []) {
			const parsed = parseLens(rawLens);
			const swappedFrom = typeof rawLens === "object" ? rawLens.swappedFrom : undefined;
			seats.push(
				toPreviewSeat(
					"reviewer",
					parsed.name,
					parsed.model,
					findSubstitution(substitutions, parsed.name, "reviewer"),
					undefined,
					swappedFrom,
				),
			);
		}
		return { seats };
	}

	if (mode === "review_only") {
		for (const rawLens of plannedInput.lenses ?? []) {
			const parsed = parseLens(rawLens);
			const swappedFrom = typeof rawLens === "object" ? rawLens.swappedFrom : undefined;
			seats.push(
				toPreviewSeat(
					"reviewer",
					parsed.name,
					parsed.model,
					findSubstitution(substitutions, parsed.name, "reviewer"),
					undefined,
					swappedFrom,
				),
			);
		}
		return { seats };
	}

	if (mode === "council") {
		for (const rawSeat of plannedInput.councilSeats ?? []) {
			const parsed = parseLens(rawSeat);
			const swappedFrom = typeof rawSeat === "object" ? rawSeat.swappedFrom : undefined;
			seats.push(
				toPreviewSeat(
					"council",
					parsed.name,
					parsed.model,
					findSubstitution(substitutions, parsed.name, "council"),
					undefined,
					swappedFrom,
				),
			);
		}
		return { seats };
	}

	// parallel_lanes
	const previewLanes: PlanPreviewLane[] = [];
	for (const lane of plannedInput.lanes ?? []) {
		const laneBuilder = lane.builderModel ?? plannedInput.builderModel ?? DEFAULT_BUILDER_MODEL;
		const builderSeatKey = `lane-${lane.id}:builder`;
		seats.push(
			toPreviewSeat(
				"builder",
				builderSeatKey,
				laneBuilder,
				findSubstitution(substitutions, builderSeatKey, "builder"),
			),
		);
		const laneLenses = lane.lenses ?? [];
		for (const rawLens of laneLenses) {
			const parsed = parseLens(rawLens);
			const lensSeatKey = `lane-${lane.id}:${parsed.name}`;
			seats.push(
				toPreviewSeat(
					"reviewer",
					lensSeatKey,
					parsed.model,
					findSubstitution(substitutions, lensSeatKey, "reviewer"),
				),
			);
		}
		const previewLane: PlanPreviewLane = {
			id: lane.id,
			owns: [...lane.owns],
			builderModel: laneBuilder,
			lenses: laneLenses.map(formatLensEntry),
		};
		if (lane.checkCommand !== undefined) previewLane.checkCommand = lane.checkCommand;
		previewLanes.push(previewLane);
	}
	return { seats, lanes: previewLanes };
}

function canonicalPath(p: string): string {
	const abs = path.resolve(p);
	try {
		return fs.realpathSync(abs);
	} catch {
		return abs;
	}
}

function buildPlanHashPayload(args: {
	mode: RunMode;
	repoRoot: string;
	cwd: string;
	isGit: boolean;
	taskSha256: string;
	contextCardSha256: string | null;
	autoRecon: boolean | null;
	checkCommand: string | null;
	builderThinking: string | null;
	reviewerThinking: string | null;
	owns: readonly string[] | null;
	isolation: string | null;
	maxRepairs: number | null;
	seats: readonly PlanPreviewSeat[];
	lanes: readonly LaneSpec[] | undefined;
	blocked: string | null;
}): Record<string, unknown> {
	return {
		mode: args.mode,
		repoRoot: args.repoRoot,
		cwd: args.cwd,
		isGit: args.isGit,
		taskSha256: args.taskSha256,
		contextCardSha256: args.contextCardSha256,
		autoRecon: args.autoRecon,
		checkCommand: args.checkCommand,
		builderThinking: args.builderThinking,
		reviewerThinking: args.reviewerThinking,
		owns: args.owns ? [...args.owns] : null,
		isolation: args.isolation,
		maxRepairs: args.maxRepairs,
		seats: args.seats.map((s) => ({
			role: s.role,
			label: s.label,
			resolved: s.resolved,
			family: s.family,
		})),
		lanes: args.lanes
			? args.lanes.map((lane) => ({
					id: lane.id,
					taskSha256: computeTaskSha256(lane.task),
					owns: [...lane.owns],
					checkCommand: lane.checkCommand ?? null,
					builderModel: lane.builderModel ?? null,
					lenses: lane.lenses ? [...lane.lenses] : [],
				}))
			: null,
		blocked: args.blocked,
	};
}

/**
 * Pure pre-flight plan builder: probes git support, enforces the non-git capability matrix,
 * runs `planSeats`, and computes canonical `planHash`.
 * NEVER instantiates `FactoryEngine` or `RunStore` (creates ZERO files or directories on disk).
 */
export async function buildPlanPreview(
	cmd: ParsedRunCommand,
	deps?: ExecuteRunDeps,
): Promise<BuiltPlanPreview> {
	const env = deps?.env ?? process.env;
	const probeFn = deps?.probeWorktree ?? probeWorktreeSupport;
	const probe = await probeFn(cmd.cwd);
	const canonicalCwd = canonicalPath(cmd.cwd);

	let isGit: boolean;
	let repoRoot: string;
	const extraWarnings: string[] = [];

	if (probe.ok) {
		if (!probe.repoRoot || probe.repoRoot.trim().length === 0) {
			throw new CliError(
				EXIT_CODE.ERROR,
				"GIT_ROOT_RESOLUTION_FAILED",
				`Failed to resolve git repository root for ${cmd.cwd}: empty repoRoot from worktree probe.`,
			);
		}
		isGit = true;
		repoRoot = canonicalPath(probe.repoRoot);
	} else if (probe.reason === "not_git") {
		isGit = false;
		repoRoot = canonicalCwd;
	} else {
		// unborn HEAD or sparse checkout: still inside a git repo, so resolve the actual git top-level
		// directory for lease scoping and plan hashing. Fail closed if resolution fails so sibling
		// subdirectories can never bypass the shared repository lease.
		isGit = true;
		const resolveTopLevel = deps?.resolveGitTopLevel ?? gitTopLevel;
		let rawTop: string;
		try {
			rawTop = await resolveTopLevel(cmd.cwd);
		} catch (err) {
			const detail = err instanceof Error ? err.message : String(err);
			throw new CliError(
				EXIT_CODE.ERROR,
				"GIT_ROOT_RESOLUTION_FAILED",
				`Failed to resolve git repository root for ${cmd.cwd} (${probe.reason}): ${detail}`,
			);
		}
		if (!rawTop || rawTop.trim().length === 0) {
			throw new CliError(
				EXIT_CODE.ERROR,
				"GIT_ROOT_RESOLUTION_FAILED",
				`Failed to resolve git repository root for ${cmd.cwd} (${probe.reason}): empty top-level path.`,
			);
		}
		repoRoot = canonicalPath(rawTop);
		extraWarnings.push(probe.detail);
	}

	if (!isGit && cmd.mode !== "council") {
		throw new CliError(
			EXIT_CODE.REFUSED,
			"GIT_REQUIRED",
			`Refused: mode '${cmd.mode}' requires a git repository (${cmd.cwd}). Only 'council' may run outside git.`,
		);
	}

	const rawInput = buildFactoryInputFromCommand(cmd);
	const config = deps?.config ?? loadRunnerUserConfigSync(undefined, env);
	const catalog = deps?.catalog ?? loadCachedCatalogSync(undefined, env);
	const planFn = deps?.planSeatsFn ?? planSeats;

	let registry = deps?.registry;
	if (!registry && deps?.quotaReports === undefined) {
		const childEnv = childEnvForNextDepth(env);
		registry = createDefaultRunnerRegistry({
			piOptions: { env: childEnv },
			cliOptions: { env: childEnv },
		});
	}

	const taskSha256 = computeTaskSha256(cmd.spec.task);
	const contextCardSha256 =
		cmd.spec.contextCard !== undefined ? computeTaskSha256(cmd.spec.contextCard) : null;

	let plannedInput: FactoryRunInput = rawInput;
	let seats: PlanPreviewSeat[] = [];
	let previewLanes: PlanPreviewLane[] | undefined;
	const warnings: string[] = [...extraWarnings];
	let blocked: string | undefined;

	try {
		const planned = await planFn(rawInput, {
			registry,
			config,
			catalog,
			quotaReports: deps?.quotaReports,
			allowExplicitFallback: cmd.spec.allowExplicitFallback,
			now: deps?.now,
		});
		plannedInput = planned.input;
		warnings.push(...planned.warnings);
		const extracted = extractPreviewSeatsAndLanes(
			cmd.mode,
			plannedInput,
			planned.substitutions,
			cmd.spec,
		);
		seats = extracted.seats;
		previewLanes = extracted.lanes;
	} catch (err) {
		if (err instanceof SeatPlanError) {
			if (!cmd.preview) {
				throw new CliError(EXIT_CODE.QUOTA_BLOCKED, "SEAT_PLAN_BLOCKED", err.message);
			}
			blocked = err.message;
		} else {
			throw err;
		}
	}

	const planHash = computeCanonicalPlanHash(
		buildPlanHashPayload({
			mode: cmd.mode,
			repoRoot,
			cwd: canonicalCwd,
			isGit,
			taskSha256,
			contextCardSha256,
			autoRecon: cmd.spec.autoRecon ?? null,
			checkCommand: cmd.spec.checkCommand ?? null,
			builderThinking: cmd.spec.builderThinking ?? null,
			reviewerThinking: cmd.spec.reviewerThinking ?? null,
			owns: cmd.spec.owns ?? null,
			isolation: cmd.spec.isolation ?? null,
			maxRepairs: cmd.spec.maxRepairs ?? null,
			seats,
			lanes: plannedInput.lanes,
			blocked: blocked ?? null,
		}),
	);

	const preview: PlanPreview = {
		version: 1,
		mode: cmd.mode,
		cwd: cmd.cwd,
		isGit,
		planHash,
		taskSha256,
		seats,
		warnings,
	};
	if (cmd.spec.checkCommand !== undefined) preview.checkCommand = cmd.spec.checkCommand;
	if (cmd.spec.owns !== undefined) preview.owns = [...cmd.spec.owns];
	if (previewLanes !== undefined) preview.lanes = previewLanes;
	if (blocked !== undefined) preview.blocked = blocked;

	return {
		preview,
		plannedInput,
		repoRoot,
		isGit,
	};
}

// --- Result mappers -------------------------------------------------------------------

function mapFinding(f: Finding): InspectFinding {
	const out: InspectFinding = {
		severity: f.severity,
		title: f.title,
	};
	if (f.file !== undefined) out.file = f.file;
	if (f.detail !== undefined) out.detail = f.detail;
	if (f.lens !== undefined) out.lens = f.lens;
	return out;
}

function mapLaneSummary(lane: LaneState): InspectLaneSummary {
	const out: InspectLaneSummary = {
		id: lane.id,
		status: lane.status,
		phase: lane.phase,
		round: lane.round,
		openFindings: lane.openFindings.map(mapFinding),
	};
	if (lane.verdict !== undefined) out.verdict = lane.verdict;
	if (lane.needsYouReason !== undefined) out.needsYouReason = lane.needsYouReason;
	if (lane.worktreePath !== undefined) out.worktreePath = lane.worktreePath;
	if (lane.worktreeBranch !== undefined) out.worktreeBranch = lane.worktreeBranch;
	if (lane.owns !== undefined) out.owns = [...lane.owns];
	if (lane.changedPaths !== undefined) out.changedPaths = [...lane.changedPaths];
	return out;
}

function collectActiveWorktreePaths(state: FactoryState): string[] {
	const paths: string[] = [];
	if (state.worktreePath) paths.push(state.worktreePath);
	if (state.laneStates) {
		for (const lane of state.laneStates) {
			if (lane.worktreePath) paths.push(lane.worktreePath);
		}
	}
	return paths;
}

// --- Orchestration command executor ---------------------------------------------------

/**
 * Executes an orchestration run command (`council`, `review`, `build`, `lanes`)
 * with recursion guard, pre-flight plan preview, `--expect-plan` enforcement,
 * repo lease lifecycle, `PI_FACTORY_DEPTH` propagation, graceful signal abort,
 * and live `ProgressProjection` streaming.
 */
export async function executeRunCommand(
	cmd: ParsedRunCommand,
	deps?: ExecuteRunDeps,
): Promise<CliRunOutput> {
	const baseEnv = deps?.env ?? process.env;
	// Enforce recursion guard even on --preview to consistently block nested orchestration.
	assertNotRecursiveDepth(baseEnv);
	const childEnv = childEnvForNextDepth(baseEnv);

	const sharedRegistry =
		deps?.registry ??
		(deps?.quotaReports === undefined
			? createDefaultRunnerRegistry({
					piOptions: { env: childEnv },
					cliOptions: { env: childEnv },
				})
			: undefined);

	const { preview, plannedInput, repoRoot } = await buildPlanPreview(cmd, {
		...deps,
		env: baseEnv,
		registry: sharedRegistry,
	});

	if (cmd.preview) {
		const out: CliRunOutput = {
			ok: !preview.blocked,
			exitCode: preview.blocked ? EXIT_CODE.QUOTA_BLOCKED : EXIT_CODE.OK,
			mode: cmd.mode,
			preview,
			planHash: preview.planHash,
		};
		if (preview.blocked !== undefined) out.message = preview.blocked;
		return out;
	}

	if (
		cmd.expectPlan !== undefined &&
		cmd.expectPlan.toLowerCase() !== preview.planHash.toLowerCase()
	) {
		throw new CliError(
			EXIT_CODE.NEEDS_YOU,
			"PLAN_CHANGED",
			`Plan changed: expected ${cmd.expectPlan}, got ${preview.planHash}.`,
			"Re-run with --preview to inspect the current plan.",
		);
	}

	let lease: RunLeaseHandle | undefined;
	if (deps?.acquireLease) {
		lease = await deps.acquireLease({ repoRoot, mode: cmd.mode });
	}

	const hadPrevDepth = Object.prototype.hasOwnProperty.call(process.env, "PI_FACTORY_DEPTH");
	const prevDepth = process.env.PI_FACTORY_DEPTH;
	const installSignals = deps?.installSignals !== false;
	const signalTarget: SignalTarget = deps?.signalTarget ?? process;
	let interruptedSignal: "SIGINT" | "SIGTERM" | undefined;
	let onSigInt: (() => void) | undefined;
	let onSigTerm: (() => void) | undefined;

	try {
		process.env.PI_FACTORY_DEPTH = childEnv.PI_FACTORY_DEPTH!;

		const runner =
			sharedRegistry ??
			createDefaultRunnerRegistry({
				piOptions: { env: childEnv },
				cliOptions: { env: childEnv },
			});

		const engineOpts: FactoryEngineOptions = {
			runner,
			reviewerThinking: cmd.spec.reviewerThinking as ThinkingLevel | undefined,
			runsRoot: deps?.runsRoot,
			now: deps?.now,
			recordMetrics: deps?.recordMetrics ?? true,
			onState: (st: FactoryState) => {
				if (lease?.update) {
					lease.update({
						runId: st.runId,
						activeWorktreePaths: collectActiveWorktreePaths(st),
					});
				}
				if (deps?.onProgress) {
					deps.onProgress(projectFactoryState(st));
				}
			},
		};

		const engine: EngineLike = deps?.createEngine
			? deps.createEngine(engineOpts, plannedInput)
			: new FactoryEngine(engineOpts, plannedInput);

		if (installSignals) {
			onSigInt = () => {
				if (!interruptedSignal) interruptedSignal = "SIGINT";
				engine.abort();
			};
			onSigTerm = () => {
				if (!interruptedSignal) interruptedSignal = "SIGTERM";
				engine.abort();
			};
			signalTarget.on("SIGINT", onSigInt);
			signalTarget.on("SIGTERM", onSigTerm);
		}

		const result = await engine.run();
		const exitCode = mapFactoryResultToExitCode(result, interruptedSignal);

		let councilReportPath: string | undefined;
		if (cmd.mode === "council" && result.runDir) {
			const candidate = path.join(result.runDir, "council-report.md");
			if (fs.existsSync(candidate)) {
				councilReportPath = candidate;
			}
		}

		const lanes =
			result.laneStates && result.laneStates.length > 0
				? result.laneStates.map(mapLaneSummary)
				: undefined;

		const out: CliRunOutput = {
			ok: exitCode === EXIT_CODE.OK,
			exitCode,
			mode: cmd.mode,
			runId: result.runId,
			status: result.status,
			planHash: preview.planHash,
			summary: result.summary,
			openFindings: result.openFindings.map(mapFinding),
		};
		if (result.runDir !== undefined) out.runDir = result.runDir;
		if (result.needsYouReason !== undefined) out.needsYouReason = result.needsYouReason;
		if (result.message !== undefined) out.message = result.message;
		if (councilReportPath !== undefined) out.councilReportPath = councilReportPath;
		if (result.worktreePath !== undefined) out.worktreePath = result.worktreePath;
		if (result.worktreeBranch !== undefined) out.worktreeBranch = result.worktreeBranch;
		if (lanes !== undefined) out.lanes = lanes;

		return out;
	} finally {
		if (installSignals && onSigInt && onSigTerm) {
			signalTarget.off("SIGINT", onSigInt);
			signalTarget.off("SIGTERM", onSigTerm);
		}
		if (hadPrevDepth && prevDepth !== undefined) {
			process.env.PI_FACTORY_DEPTH = prevDepth;
		} else {
			delete process.env.PI_FACTORY_DEPTH;
		}
		if (lease) {
			await lease.release();
		}
	}
}
