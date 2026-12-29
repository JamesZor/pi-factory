/**
 * pi-factory — Stage-0 extension entry.
 *
 * Registers:
 *  - "pi-factory" aboveEditor widget (D1:box-dag | D2:topbar | D3:urgency | D6:sticky | G1:spacer),
 *  - alt+w: drawer → compact → hidden (auto-pops drawer on needs_you; alt+f is Pi's cursorWordRight),
 *  - /factory [launch|review [notes]|build [notes]|status|surface <mode>|clear|abort]
 *    (bare /factory opens the D5:hybrid launcher, or shows status while a run is active),
 *  - factory_run tool (background by default; completion is steered back via pi.sendMessage),
 *  - factory_propose tool (agent-recommended recipe → TUI pre-launch alignment → background run),
 *  - factory_status tool (status | abort | clear).
 * Cleans up child processes and the widget refresh interval on session_shutdown.
 */

import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { Type } from "typebox";

import { FactoryEngine, type FactoryRunInput, summarizeState } from "./engine.ts";
import {
	type ModelCatalog,
	isValidModelRef,
	loadCachedCatalogSync,
	loadRunnerUserConfigSync,
	saveModelNote,
	syncCatalog,
} from "./runners/catalog.ts";
import { formatScorecardTable, loadSeatMetricsSync, summarizeModelMetrics } from "./runners/metrics.ts";
import { type PlannedRun, createDefaultRunnerRegistry, planSeats } from "./runners/planner.ts";
import { type CooldownRecord, RunnerRegistry } from "./runners/registry.ts";
import { signalGroup } from "./runners/pi-rpc.ts";
import {
	SURFACE_MODES,
	type AgentRunner,
	type FactoryMode,
	type FactoryResult,
	type FactoryState,
	type LaunchSeed,
	type QuotaReport,
	type RunnerUserConfig,
	type SeatRole,
	type SurfaceMode,
	type WidgetView,
} from "./types.ts";
import { RunStore, repoSlug, runsRoot } from "./store.ts";
import { sanitizeLine, sanitizeText } from "./sanitize.ts";
import type { ShowMeServer } from "./ui/html-server.ts";
import { type AlignResult, type LauncherContext, alignAndBuildRunInput } from "./ui/launcher.ts";
import { type InspectorAction, type InspectorUiContext, INSPECT_SHORTCUT, openInspector } from "./ui/overlay.ts";
import { type WidgetTheme, renderFactoryWidget } from "./ui/widget.ts";
import { createV2Controller, V2_SUBCOMMANDS } from "./v2/index.ts";
import { formatPruneSummary, pruneScratchWorktrees } from "./worktree.ts";

/**
 * Extract a `--track <dir>` / `--track=<dir>` OPTION from /factory args. It is honoured only in option position:
 * before the subcommand (`/factory --track d build …`) or immediately after it, before the payload
 * (`/factory build --track d …`). Anywhere else (inside free-form notes) it is part of the verbatim payload and
 * is left untouched. Returns the remaining args (payload preserved byte-for-byte) and the directory.
 */
export function extractTrackFlag(args: string): { args: string; trackDir?: string } {
	const OPT = /^(\s*)--track(?:=(\S+)|\s+(\S+))(?=\s|$)/;
	const lead = OPT.exec(args);
	if (lead) {
		const rest = args.slice(lead[0].length);
		return { args: rest.replace(/^\s+/, ""), trackDir: lead[2] ?? lead[3] };
	}
	const sub = /^\s*\S+/.exec(args);
	if (!sub || sub[0].trim().startsWith("--")) return { args };
	const after = args.slice(sub[0].length);
	const m = /^\s+--track(?:=(\S+)|\s+(\S+))(?=\s|$)/.exec(after);
	if (!m) return { args };
	return { args: `${sub[0].trimStart()}${after.slice(m[0].length)}`, trackDir: m[1] ?? m[2] };
}

export const WIDGET_KEY = "pi-factory";
const REFRESH_MS = 1000;

/**
 * Split `/factory` args into the subcommand and its VERBATIM payload. Pi passes everything after
 * `/factory ` unchanged; only leading whitespace before the subcommand, the subcommand itself, and exactly
 * ONE separator character are consumed — indentation and trailing whitespace inside the notes survive.
 */
export function parseFactoryArgs(args: string): { sub: string; payload: string } {
	const m = /^\s*(\S+)/.exec(args);
	if (!m) return { sub: "", payload: "" };
	const after = args.slice(m[0].length);
	const payload = after.length > 0 && /\s/.test(after[0]) ? after.slice(after.startsWith("\r\n") ? 2 : 1) : after;
	return { sub: m[1], payload };
}

/** Agent hand-off for `/factory lanes <task>`: verbatim task + explicit trackDir (when opted in). */
export function lanesLaunchMessage(task: string, trackDir?: string): string {
	return [
		'Run pi-factory parallel_lanes for this task: split it into 2..8 lanes [{ id, task, owns }] whose Owns are pairwise disjoint (no shared path, no file-vs-directory prefix), then call factory_run with mode "parallel_lanes", task copied VERBATIM, lanes, and the integration checkCommand.',
		trackDir ? `Pass trackDir: ${JSON.stringify(trackDir)} (the user opted in with --track).` : "Do not pass trackDir (the user did not opt in).",
		"",
		"Task (verbatim):",
		task,
	].join("\n");
}

export interface PiFactoryOptions {
	/** Override the agent runner (tests). */
	runner?: AgentRunner;
	runsRoot?: string;
	/** Optional overrides for user catalog, runner config, and metrics JSONL paths (tests). */
	catalogPath?: string;
	runnersConfigPath?: string;
	metricsPath?: string;
	/** Optional injectable clock (tests). */
	now?: () => number;
}

const RunParams = Type.Object({
	mode: StringEnum(["review_only", "build_review", "council", "parallel_lanes"] as const, {
		description:
			"review_only: read-only cross-family review. build_review: isolated build → gate → review ⇄ repair. council: 3-stage blind-ranked cross-family design council. parallel_lanes: 2..8 disjoint-Owns lanes built concurrently, then a staging integration gate.",
	}),
	lanes: Type.Optional(
		Type.Array(
			Type.Object({
				id: Type.String({ description: "Lane id ([A-Za-z0-9._-], not build/staging)." }),
				task: Type.String({ description: "Lane task (verbatim slice of the user's request)." }),
				owns: Type.Array(Type.String(), { description: "Lane Owns: patterns; must be disjoint from every other lane (no overlap, no file-vs-directory prefix)." }),
				builderModel: Type.Optional(Type.String()),
				checkCommand: Type.Optional(Type.String()),
				lenses: Type.Optional(Type.Array(Type.String())),
			}),
			{ description: "parallel_lanes: 2..8 lanes." },
		),
	),
	trackDir: Type.Optional(Type.String({ description: "Opt-in repo tracker dir (inside the repo): STATE.md + DECISIONS.md written after the run settles." })),
	task: Type.String({ description: "The user's instruction or council design question, VERBATIM (never paraphrased)." }),
	contextCard: Type.Optional(Type.String({ description: "≤40-line decisions/context card passed verbatim to every seat." })),
	cwd: Type.Optional(Type.String({ description: "Repository directory (defaults to the session cwd)." })),
	owns: Type.Optional(Type.Array(Type.String(), { description: "Owns: path patterns the builder may change (dir/ prefix, exact file, or * / ** glob)." })),
	checkCommand: Type.Optional(Type.String({ description: "Mechanical check command; must exit 0 (run via sh -c, stdin /dev/null)." })),
	builderModel: Type.Optional(Type.String({ description: "provider/model for the builder (default cpro/claude-opus-5-6, or cli:claude / cli:codex / cli:agy)." })),
	lenses: Type.Optional(
		Type.Array(Type.String(), { description: 'Reviewer lenses: "correctness", "security", or "name=provider/model". Default: correctness.' }),
	),
	maxRepairs: Type.Optional(Type.Number({ description: "Max repair rounds before NEEDS YOU (default 2)." })),
	background: Type.Optional(Type.Boolean({ description: "Run in the background (default true); a summary message arrives on completion." })),
	autoRecon: Type.Optional(
		Type.Boolean({ description: "Run the <1s JIT structural recon seat to build the context card (default: true when contextCard is omitted; false disables)." }),
	),
	reviewBase: Type.Optional(
		Type.String({ description: "review_only: optional base git revision to diff from (e.g. HEAD~1 or main; auto-defaults to HEAD~1 when working tree is clean)." }),
	),
	isolation: Type.Optional(
		StringEnum(["worktree", "inplace"] as const, {
			description: "build_review execution isolation: scratch git worktree (default when cwd is a git repository with a commit) or inplace.",
		}),
	),
	builderThinking: Type.Optional(
		StringEnum(["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const, {
			description: 'build_review: builder thinking level (default "medium" to prevent over-deliberation on scouting).',
		}),
	),
	resumeSessionFile: Type.Optional(
		Type.String({ description: "build_review: optional builderSessionFile to resume/extend a quota-paused or checkpointed builder session." }),
	),
	resumeWorktreePath: Type.Optional(
		Type.String({ description: "build_review: optional preserved worktreePath from a paused run so prior edits & commits survive resume." }),
	),
	councilSeats: Type.Optional(
		Type.Array(Type.String(), { description: 'council: custom seats ("role=provider/model"). Default: architect + systems + adversary across 3 families.' }),
	),
	unanchored: Type.Optional(Type.Boolean({ description: "council: Stage-1 unanchored first pass (omits contextCard in proposals, supplies it in blind critique)." })),
	challenger: Type.Optional(Type.Boolean({ description: "council: append 4th Minimalist Challenger seat (Ousterhout Design It Twice)." })),
	showMe: Type.Optional(Type.Boolean({ description: "council: serve ephemeral loopback ShowMe HTML comparator on completion." })),
});

const ProposeParams = Type.Object({
	recommendedRecipe: StringEnum(["solo", "review_only", "build_review", "council"] as const, {
		description: "solo: stay single-agent (0x tax). review_only: read-only cross-family review. build_review: isolated builder → gate → reviewers ⇄ repair. council: blind-ranked design council.",
	}),
	task: Type.String({ description: "The user's task, VERBATIM (never paraphrased)." }),
	reason: Type.String({ description: "One-sentence coordination-tax rationale for the recommendation." }),
	estimatedTax: Type.String({ description: 'Estimated coordination tax, e.g. "~2.1x tokens, 2 parallel read-only lenses".' }),
	lenses: Type.Optional(Type.Array(Type.String(), { description: 'Proposed reviewer lenses ("correctness", "security", "name=provider/model").' })),
	owns: Type.Optional(Type.Array(Type.String(), { description: "build_review: Owns: path patterns the builder may change." })),
	checkCommand: Type.Optional(Type.String({ description: "build_review: mechanical check command that must exit 0." })),
	builderModel: Type.Optional(Type.String({ description: "provider/model for the builder." })),
	maxRepairs: Type.Optional(Type.Number({ description: "Max repair rounds before NEEDS YOU (default 2)." })),
});

const StatusParams = Type.Object({
	action: Type.Optional(StringEnum(["status", "abort", "clear"] as const)),
	runId: Type.Optional(Type.String()),
});

const RunnersParams = Type.Object({
	action: Type.Optional(
		StringEnum(["status", "sync", "metrics"] as const, {
			description:
				"status (default): live runner health, quota windows, auth readiness, cooldowns, models & notes. sync: refresh model catalog across all runners. metrics: folded per-model advisory scorecards.",
		}),
	),
	role: Type.Optional(
		StringEnum(["recon", "builder", "gate", "reviewer", "council"] as const, {
			description: "metrics: optional role filter.",
		}),
	),
	forceRefresh: Type.Optional(
		Type.Boolean({ description: "status: bypass probe TTL cache and re-probe live runner health/quota." }),
	),
});

const VALID_SEAT_ROLES = new Set<SeatRole>(["recon", "builder", "gate", "reviewer", "council"]);

class LaunchBusyError extends Error {
	constructor() {
		super("busy");
		this.name = "LaunchBusyError";
	}
}

function formatRunnersStatusText(
	reports: readonly QuotaReport[],
	cooldowns: readonly CooldownRecord[],
	catalog: ModelCatalog | undefined,
	config: RunnerUserConfig,
): string {
	const lines: string[] = ["pi-factory runners status:"];
	if (reports.length === 0) {
		lines.push("- No RunnerRegistry active (custom runner injected).");
	} else {
		for (const r of reports) {
			const parts = [`auth=${r.authStatus}`];
			if (r.cooldownUntil) parts.push(`cooldown=${r.cooldownUntil}`);
			if (r.diagnostic) parts.push(`diag=${sanitizeLine(r.diagnostic, 120)}`);
			lines.push(`- ${r.runnerId}: ${parts.join(" · ")}`);
			if (r.providers && Object.keys(r.providers).length > 0) {
				for (const [pk, pv] of Object.entries(r.providers)) {
					const pParts = [`auth=${pv.authStatus}`];
					if (pv.cooldownUntil) pParts.push(`cooldown=${pv.cooldownUntil}`);
					if (pv.detail) pParts.push(sanitizeLine(pv.detail, 100));
					lines.push(`  provider ${pk}: ${pParts.join(" · ")}`);
				}
			}
			for (const w of r.windows) {
				const pct = w.remainingPct !== undefined ? `${w.remainingPct}%` : "?";
				const scope = w.appliesTo?.length ? ` [${w.appliesTo.join(",")}]` : "";
				const reset = w.resetsAt ? ` resets ${w.resetsAt}` : "";
				lines.push(`  quota ${w.label || w.id || w.window}: ${pct} (${w.status})${scope}${reset}`);
			}
		}
	}
	if (cooldowns.length > 0) {
		lines.push("Active cooldowns:");
		for (const cd of cooldowns) {
			lines.push(`- ${cd.key} until ${cd.untilIso}${cd.detail ? ` (${sanitizeLine(cd.detail, 80)})` : ""}`);
		}
	}
	if (catalog) {
		const active = catalog.models.filter((m) => m.status === "active");
		const missing = catalog.models.filter((m) => m.status === "missing");
		lines.push(`Catalog (${catalog.syncedAt}): ${active.length} active, ${missing.length} missing`);
	} else {
		lines.push("Catalog: not synced yet (run /factory runners sync)");
	}
	if (config.modelNotes && Object.keys(config.modelNotes).length > 0) {
		lines.push("Model notes:");
		for (const [m, n] of Object.entries(config.modelNotes)) {
			const avoid = n.avoidRoles?.length ? ` [avoid:${n.avoidRoles.join(",")}]` : "";
			const note = n.note ? ` ${sanitizeLine(n.note, 100)}` : "";
			lines.push(`- ${m}${avoid}${note}`);
		}
	}
	return lines.join("\n");
}

function parseRunnersNoteArgs(
	rest: string,
): { ok: true; model: string; clear: boolean; avoidRoles?: SeatRole[]; note?: string; inspectOnly: boolean } | { ok: false; error: string } {
	const tokens = rest.trim().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) {
		return { ok: false, error: "Usage: /factory runners note <model> [--avoid <r1,r2>] [--clear] [text]" };
	}
	const model = tokens[0]!;
	if (!isValidModelRef(model)) {
		return { ok: false, error: `Invalid model reference: ${sanitizeLine(model, 80)}` };
	}
	let clear = false;
	let avoidRoles: SeatRole[] | undefined;
	const noteWords: string[] = [];
	for (let i = 1; i < tokens.length; i++) {
		const tok = tokens[i]!;
		if (tok === "--clear") {
			clear = true;
			continue;
		}
		if (tok === "--avoid" || tok.startsWith("--avoid=")) {
			const rawVal = tok === "--avoid" ? tokens[++i] : tok.slice("--avoid=".length);
			if (!rawVal) {
				return { ok: false, error: "--avoid requires a comma-separated role list (recon,builder,gate,reviewer,council)" };
			}
			const parsed: SeatRole[] = [];
			for (const r of rawVal.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)) {
				if (!VALID_SEAT_ROLES.has(r as SeatRole)) {
					return { ok: false, error: `Unknown role "${sanitizeLine(r, 40)}" for --avoid (valid: recon, builder, gate, reviewer, council)` };
				}
				if (!parsed.includes(r as SeatRole)) parsed.push(r as SeatRole);
			}
			avoidRoles = parsed;
			continue;
		}
		noteWords.push(tok);
	}
	const note = noteWords.length > 0 ? noteWords.join(" ") : undefined;
	const inspectOnly = !clear && avoidRoles === undefined && note === undefined;
	return { ok: true, model, clear, avoidRoles, note, inspectOnly };
}

export function parsePruneArgs(rest: string): { ok: true; dryRun: boolean } | { ok: false; error: string } {
	const tokens = rest.trim().split(/\s+/).filter(Boolean);
	let dryRun = false;
	for (const tok of tokens) {
		if (tok === "--dry-run" || tok === "-n") {
			dryRun = true;
			continue;
		}
		return { ok: false, error: "Usage: /factory prune [--dry-run]" };
	}
	return { ok: true, dryRun };
}

function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException)?.code === "EPERM";
	}
}

export default function piFactory(pi: ExtensionAPI, options: PiFactoryOptions = {}): void {
	// Headless children spawned by pi-factory must never register pi-factory again (no recursion).
	if (process.env.PI_FACTORY_CHILD === "1") return;
	const v2 = createV2Controller();
	let disposed = false;
	/** Bumped on every session_start/session_shutdown: async work started in one session never acts in another. */
	let epoch = 0;
	/** Aborted on session_shutdown: cancels in-flight recon/modals of launcher alignments. */
	let sessionAbort = new AbortController();
	let ctxRef: ExtensionContext | undefined;
	let state: FactoryState | undefined;
	let lastResult: FactoryResult | undefined;
	let engine: FactoryEngine | undefined;
	/** Identity-scoped reservation token acquired synchronously BEFORE awaiting `planSeats` so stale preflights can never release a newer session's reservation. */
	let activeLaunchToken: symbol | undefined;
	/** Count of in-flight live (mutating) `/factory prune` operations; mutually excluded with launching/resuming runs. */
	let livePruneInFlight = 0;
	let view: WidgetView = "drawer";
	let surface: SurfaceMode = "topbar";
	let installed = false;
	let tuiRef: TUI | undefined;
	let refreshTimer: ReturnType<typeof setInterval> | undefined;
	let lastStatus: string | undefined;
	let activeShowMe: ShowMeServer | undefined;
	const children = new Set<ChildProcess>();

	function closeShowMe(): void {
		const srv = activeShowMe;
		activeShowMe = undefined;
		if (srv) void srv.close();
	}

	const onChildSpawn = (child: ChildProcess) => {
		children.add(child);
		child.once("exit", () => children.delete(child));
	};
	const defaultRegistry = options.runner
		? undefined
		: createDefaultRunnerRegistry({
				cliOptions: { onSpawn: onChildSpawn },
				piOptions: { onSpawn: onChildSpawn },
				registryOptions: options.now ? { now: options.now } : undefined,
			});
	const registry: RunnerRegistry | undefined =
		options.runner instanceof RunnerRegistry ? options.runner : defaultRegistry;
	const runner: AgentRunner = options.runner ?? defaultRegistry!;
	const shouldRecordMetrics = !options.runner || Boolean(options.metricsPath);
	const isBusy = () => Boolean(engine || activeLaunchToken !== undefined || livePruneInFlight > 0);

	const hasUI = () => !disposed && !!ctxRef?.hasUI;


	function requestRender(): void {
		try {
			tuiRef?.requestRender();
		} catch {
			// TUI torn down
		}
	}

	function stopRefresh(): void {
		if (refreshTimer) clearInterval(refreshTimer);
		refreshTimer = undefined;
	}

	function startRefresh(): void {
		if (refreshTimer) return;
		refreshTimer = setInterval(() => {
			if (!state || state.status !== "running") return stopRefresh();
			requestRender();
		}, REFRESH_MS);
		refreshTimer.unref?.();
	}

	function installWidget(): void {
		if (!hasUI() || !ctxRef) return;
		if (!state || view === "hidden") {
			if (installed) {
				try {
					ctxRef.ui.setWidget(WIDGET_KEY, undefined);
				} catch {
					// ignore
				}
			}
			installed = false;
			tuiRef = undefined;
			return;
		}
		if (installed) return requestRender();
		try {
			ctxRef.ui.setWidget(
				WIDGET_KEY,
				(tui, theme) => {
					tuiRef = tui;
					return {
						render: (width: number) =>
							renderFactoryWidget(state, width, theme as unknown as WidgetTheme, {
								view: view === "compact" ? "compact" : "drawer",
								surface,
							}),
						invalidate: () => {},
						dispose: () => {
							if (tuiRef === tui) tuiRef = undefined;
						},
					};
				},
				{ placement: "aboveEditor" },
			);
			installed = true;
		} catch {
			installed = false;
		}
	}

	function onState(s: FactoryState): void {
		if (disposed) return;
		state = s;
		if (s.status !== lastStatus) {
			if (s.status === "needs_you") view = "drawer"; // auto-pop on NEEDS YOU
			lastStatus = s.status;
			installWidget();
		}
		if (s.status === "running") startRefresh();
		requestRender();
		for (const fn of stateListeners) {
			try {
				fn();
			} catch {
				// ignore
			}
		}
	}

	function clearWidget(): string {
		if (isBusy() && (activeLaunchToken !== undefined || state?.status === "running")) return "A run is active; use /factory abort first.";
		closeShowMe();
		state = undefined;
		lastResult = undefined;
		lastStatus = undefined;
		stopRefresh();
		installWidget();
		return "pi-factory widget cleared.";
	}

	function abortRun(): string {
		if (!engine || !state || state.status !== "running") return "No active pi-factory run.";
		engine.abort();
		return `Aborting pi-factory run ${state.runId}…`;
	}

	const stateListeners = new Set<() => void>();

	function inspectorAction(ctx: ExtensionContext, a: InspectorAction): string {
		switch (a) {
			case "abort":
				return abortRun();
			case "clear":
				return clearWidget();
			case "showme":
				return state?.showMeUrl ? `ShowMe: ${state.showMeUrl}` : "No ShowMe URL for this run.";
			case "resume":
				return resumeRun(ctx, "");
			case "fallback_claude":
			case "fallback_agy":
				return resumeRun(ctx, "", a === "fallback_claude" ? "cli:claude" : "cli:agy");
		}
	}

	let eventsCache: { file: string; size: number; mtimeMs: number; items: Array<Record<string, unknown>> } | undefined;

	function readRecentEvents(): Array<Record<string, unknown>> {
		if (!state?.runDir) return [];
		const file = path.join(state.runDir, "events.jsonl");
		try {
			const st = fs.statSync(file);
			if (eventsCache && eventsCache.file === file && eventsCache.size === st.size && eventsCache.mtimeMs === st.mtimeMs) {
				return eventsCache.items;
			}
			const raw = fs.readFileSync(file, "utf8");
			const items = raw
				.split("\n")
				.slice(-80)
				.filter(Boolean)
				.map((line) => {
					try {
						return JSON.parse(line) as Record<string, unknown>;
					} catch {
						return undefined;
					}
				})
				.filter((x): x is Record<string, unknown> => x !== undefined);
			eventsCache = { file, size: st.size, mtimeMs: st.mtimeMs, items };
			return items;
		} catch {
			return [];
		}
	}

	async function inspect(ctx: ExtensionContext): Promise<void> {
		if (!ctx.hasUI) {
			ctx.ui.notify(statusText(), "info");
			return;
		}
		const r = await openInspector(ctx as unknown as InspectorUiContext, {
			getState: () => state,
			getEvents: readRecentEvents,
			onAction: (a) => inspectorAction(ctx, a),
			subscribe: (fn) => {
				stateListeners.add(fn);
				return () => stateListeners.delete(fn);
			},
			signal: sessionAbort.signal,
		});
		if (r === "busy") ctx.ui.notify("pi-factory inspector is already open.", "info");
	}

	/**
	 * Resume eligibility (single source of truth for `/factory resume` and the inspector's r / f / F):
	 *  - only a settled `needs_you` / `failed` run is resumable (never verified, aborted, or running);
	 *  - `build_review`: resumes the same builder session (or, for a CLI fallback, a NEW session in the preserved
	 *    worktree — so a quota pause without a session file is still eligible for fallback);
	 *  - `parallel_lanes`: resumes the first paused lane (its preserved worktree, session, Owns and check) as a
	 *    build_review run; siblings were cancelled and must be re-run separately.
	 */
	function resumeTarget(builderOverride?: string): { error: string } | { input: Omit<FactoryRunInput, "task">; baseTask: string } {
		if (!state) return { error: "pi-factory: no run in this session to resume." };
		if (builderOverride && (state.status !== "needs_you" || state.needsYouReason !== "quota_paused")) return { error: "CLI fallback is only offered on quota_paused runs." };
		if (state.status !== "needs_you" && state.status !== "failed") return { error: `pi-factory: run ${state.runId} is ${state.status}; only a paused (needs_you/failed) run can be resumed.` };
		const prev = state.runDir ? new RunStore(state.cwd, state.runId, options.runsRoot).readPacket() : undefined;
		if (state.mode === "build_review") {
			if (!builderOverride && !state.builderSessionFile) return { error: "pi-factory: no paused build_review builder session to resume (use f for a CLI fallback on quota pauses)." };
			return {
				baseTask: prev?.verbatimPrompt ?? "",
				input: {
					mode: "build_review",
					contextCard: prev?.contextCard,
					cwd: state.cwd,
					owns: prev?.owns,
					checkCommand: prev?.checkCommand,
					builderModel: builderOverride ?? prev?.builderModel,
					lenses: prev?.lenses,
					maxRepairs: prev?.maxRepairs,
					autoRecon: false,
					isolation: state.worktreePath ? "worktree" : prev?.isolation,
					// A different backend cannot continue a Pi session file; it starts fresh in the preserved worktree.
					resumeSessionFile: builderOverride ? undefined : state.builderSessionFile,
					resumeWorktreePath: state.worktreePath,
					trackDir: prev?.trackDir,
				},
			};
		}
		if (state.mode === "parallel_lanes") {
			// Never integrate a lane on its own: the resume is a full parallel_lanes run (same lanes, same top-level
			// check) that reattaches every paused lane's preserved worktree and re-runs the rest, so the staging
			// integration gate decides what lands.
			if (!prev?.lanes?.length) return { error: "pi-factory: the paused parallel_lanes packet is missing; cannot resume." };
			const paused = (state.laneStates ?? []).filter((l) => (l.status === "needs_you" || l.status === "failed") && l.worktreePath && (builderOverride || l.builderSessionFile || l.needsYouReason === "quota_paused"));
			if (!paused.length) return { error: "pi-factory: no paused lane with a preserved worktree to resume." };
			const resumeLanes = Object.create(null) as NonNullable<FactoryRunInput["resumeLanes"]>;
			for (const l of paused) resumeLanes[l.id] = { worktreePath: l.worktreePath!, sessionFile: builderOverride ? undefined : l.builderSessionFile };
			const pausedIds = new Set(paused.map((l) => l.id));
			return {
				baseTask: prev.verbatimPrompt,
				input: {
					mode: "parallel_lanes",
					contextCard: prev.contextCard,
					cwd: state.cwd,
					lanes: prev.lanes.map((l) => (builderOverride && pausedIds.has(l.id) ? { ...l, builderModel: builderOverride } : l)),
					checkCommand: prev.checkCommand,
					builderModel: prev.builderModel,
					lenses: prev.lenses,
					maxRepairs: prev.maxRepairs,
					autoRecon: false,
					resumeLanes,
					trackDir: prev.trackDir,
				},
			};
		}
		return { error: `pi-factory: ${state.mode} runs have no builder to resume.` };
	}

	function resumeRun(ctx: ExtensionContext, rest: string, builderOverride?: string, trackDirOverride?: string): string {
		void ctx;
		if (isBusy()) return busyText();
		const target = resumeTarget(builderOverride);
		if ("error" in target) return target.error;
		const resumeTask = rest.trim()
			? `${target.baseTask ? `${target.baseTask}\n\n` : ""}Resume instruction (verbatim): ${rest}`
			: target.baseTask || "Continue from your current progress, finish any remaining edits, run the check command, and wrap up cleanly.";
		try {
			const started = startRun({ ...target.input, task: resumeTask, trackDir: trackDirOverride ?? target.input.trackDir });
			steerOnCompletion(started);
			return sanitizeText(startedText(started.engine));
		} catch (err) {
			return `pi-factory failed to resume: ${sanitizeLine((err as Error)?.message ?? String(err))}`;
		}
	}

	function statusText(): string {
		if (!state) return "pi-factory: no run in this session.";
		return sanitizeText(summarizeState(state));
	}

	/** SIGTERM each child's process group, escalating to SIGKILL after 1000ms (timer cleared on exit). */
	function killChildren(): void {
		for (const c of children) {
			try {
				c.stdin?.end();
			} catch {
				// ignore
			}
			signalGroup(c, "SIGTERM");
			const t = setTimeout(() => signalGroup(c, "SIGKILL"), 1000);
			t.unref?.();
			c.once("exit", () => {
				clearTimeout(t);
				// reap any grandchildren left in the group
				signalGroup(c, "SIGKILL");
			});
		}
		children.clear();
	}

	/**
	 * Start a run. `engine` stays set to `e` until the caller's finalization (`finish`) has run, so a new
	 * run cannot start in between and stale engines can never write state/widgets/messages.
	 */
	function startRun(input: FactoryRunInput): { engine: FactoryEngine; promise: Promise<FactoryResult>; isCurrent: () => boolean; finish: () => void } {
		// Invariant: no engine (and so no child process) is ever created for a disposed session, and two engines (or a live prune) never overlap.
		if (disposed) throw new Error("session has ended; refusing to start a run");
		if (engine || livePruneInFlight > 0) throw new LaunchBusyError();
		closeShowMe();
		const holder: { e?: FactoryEngine } = {};
		const isCurrent = () => !disposed && holder.e !== undefined && engine === holder.e;
		const e = new FactoryEngine(
			{
				runner,
				onState: (s) => {
					if (isCurrent()) onState(s);
				},
				runsRoot: options.runsRoot,
				metricsPath: options.metricsPath,
				recordMetrics: shouldRecordMetrics,
				now: options.now,
				onShowMeServer: (srv) => {
					if (!isCurrent()) {
						void srv.close();
						return;
					}
					closeShowMe();
					activeShowMe = srv;
				},
			},
			input,
		);
		holder.e = e;
		engine = e;
		lastResult = undefined;
		lastStatus = undefined;
		view = view === "hidden" ? "compact" : view;
		onState(e.state);
		const finish = () => {
			if (engine === e) engine = undefined;
		};
		const promise = e.run().then(
			(res) => {
				if (isCurrent()) {
					lastResult = res;
					onState(e.state);
					stopRefresh();
				}
				return res;
			},
			(err: unknown) => {
				if (isCurrent()) stopRefresh();
				throw err;
			},
		);
		return { engine: e, promise, isCurrent, finish };
	}

	/** Background completion: steer the summary (or crash notice) back into the session, then release. */
	function steerOnCompletion(started: ReturnType<typeof startRun>): void {
		const { engine: e, promise, isCurrent, finish } = started;
		promise.then(
			(res) => {
				try {
					if (isCurrent()) pi.sendMessage({ customType: "pi-factory", content: sanitizeText(res.summary), display: true, details: res }, { triggerTurn: true, deliverAs: "steer" });
				} catch {
					// session gone
				} finally {
					finish();
				}
			},
			(err: unknown) => {
				try {
					if (isCurrent()) {
						pi.sendMessage(
							{ customType: "pi-factory", content: sanitizeText(`pi-factory run ${e.state.runId} crashed: ${(err as Error)?.message ?? String(err)}`), display: true, details: { runId: e.state.runId } },
							{ triggerTurn: true, deliverAs: "steer" },
						);
					}
				} catch {
					// ignore
				} finally {
					finish();
				}
			},
		);
	}

	/**
	 * Reserve the busy slot synchronously BEFORE awaiting async seat pre-flight (`planSeats`),
	 * then construct `FactoryEngine` synchronously with the resolved plan.
	 * Skips live probes cleanly when a custom non-registry `options.runner` test double is injected.
	 */
	async function planAndStartRun(
		input: FactoryRunInput,
		signal?: AbortSignal,
	): Promise<{ started: ReturnType<typeof startRun>; planned?: PlannedRun }> {
		if (disposed) throw new Error("session has ended; refusing to start a run");
		if (isBusy()) throw new LaunchBusyError();
		const token = Symbol("launch");
		activeLaunchToken = token;
		const myEpoch = epoch;
		const combined = signal ? AbortSignal.any([signal, sessionAbort.signal]) : sessionAbort.signal;
		let resolvedInput = input;
		let planned: PlannedRun | undefined;
		try {
			if (registry) {
				const config = loadRunnerUserConfigSync(options.runnersConfigPath);
				const catalog = loadCachedCatalogSync(options.catalogPath);
				planned = await planSeats(input, {
					registry,
					config,
					catalog,
					probeOpts: { signal: combined },
					now: options.now,
				});
				resolvedInput = planned.input;
			}
			if (disposed || epoch !== myEpoch || sessionAbort.signal.aborted || activeLaunchToken !== token) {
				throw new Error("session has ended; refusing to start a run");
			}
			if (signal?.aborted) {
				throw new Error("cancelled");
			}
			const started = startRun(resolvedInput);
			return { started, planned };
		} finally {
			// Only release our own reservation; never clear a newer session's in-flight launch token.
			if (activeLaunchToken === token) {
				activeLaunchToken = undefined;
			}
		}
	}

	async function runRunnersStatus(
		forceRefresh: boolean | undefined,
		signal?: AbortSignal,
	): Promise<{ text: string; details: Record<string, unknown> }> {
		const combined = signal ? AbortSignal.any([signal, sessionAbort.signal]) : sessionAbort.signal;
		const reports = registry ? await registry.probeAll({ forceRefresh: Boolean(forceRefresh), signal: combined }) : [];
		const cooldowns = registry ? registry.getActiveCooldowns() : [];
		const catalog = loadCachedCatalogSync(options.catalogPath);
		const config = loadRunnerUserConfigSync(options.runnersConfigPath);
		const scorecards = summarizeModelMetrics(loadSeatMetricsSync({ metricsPath: options.metricsPath }));
		const text = formatRunnersStatusText(reports, cooldowns, catalog, config);
		return {
			text,
			details: {
				action: "status",
				runners: reports,
				cooldowns,
				catalog: catalog ?? null,
				models: catalog?.models ?? [],
				config,
				scorecards,
			},
		};
	}

	async function runRunnersSync(signal?: AbortSignal): Promise<{ text: string; details: Record<string, unknown> }> {
		if (!registry) {
			return {
				text: "pi-factory runners sync: no RunnerRegistry active (custom runner injected).",
				details: { action: "sync", error: "no_registry" },
			};
		}
		const combined = signal ? AbortSignal.any([signal, sessionAbort.signal]) : sessionAbort.signal;
		const res = await syncCatalog(registry, {
			catalogPath: options.catalogPath,
			configPath: options.runnersConfigPath,
			probeOpts: { signal: combined },
			now: options.now,
		});
		const lines = [
			`pi-factory runners sync complete (${res.catalog.models.length} cataloged model(s)):`,
			`- added: ${res.diff.added.length ? res.diff.added.join(", ") : "none"}`,
			`- removed: ${res.diff.removed.length ? res.diff.removed.join(", ") : "none"}`,
		];
		if (res.diff.staleConfiguredModels.length > 0) {
			lines.push(`- stale configured: ${res.diff.staleConfiguredModels.join(", ")}`);
		}
		return {
			text: lines.join("\n"),
			details: { action: "sync", catalog: res.catalog, diff: res.diff },
		};
	}

	function runRunnersMetrics(role?: SeatRole): { text: string; details: Record<string, unknown> } {
		const events = loadSeatMetricsSync({ metricsPath: options.metricsPath });
		const scorecards = summarizeModelMetrics(events, role ? { role } : {});
		const config = loadRunnerUserConfigSync(options.runnersConfigPath);
		const header = role ? `pi-factory model metrics (role: ${role}):\n` : "pi-factory model metrics:\n";
		const table = formatScorecardTable(scorecards, config.modelNotes);
		return {
			text: `${header}${table}`,
			details: { action: "metrics", role: role ?? null, scorecards, modelNotes: config.modelNotes ?? {} },
		};
	}

	function startedText(e: FactoryEngine, planned?: PlannedRun): string {
		const subNote =
			planned && planned.substitutions.length > 0
				? ` Auto-substitutions: ${planned.substitutions.map((s) => `${s.seat}:${s.from}→${s.to} (${s.reason})`).join("; ")}.`
				: "";
		if (e.packet.mode === "council") {
			const seats = (e.packet.councilSeats ?? []).map((s) => `${s.name}=${s.model}`).join(", ");
			return `pi-factory run ${e.state.runId} started in the background (council; seats ${seats}).${subNote} A summary message will arrive on completion; do not poll. Run dir: ${e.store.dir}`;
		}
		const lenses = e.packet.lenses.map((l) => `${l.name}=${l.model}${l.swappedFrom ? ` (swapped from ${l.swappedFrom})` : ""}`).join(", ");
		return `pi-factory run ${e.state.runId} started in the background (${e.packet.mode}; builder ${e.packet.mode === "build_review" ? e.packet.builderModel : "n/a"}; lenses ${lenses}).${subNote} A summary message will arrive on completion; do not poll. Run dir: ${e.store.dir}`;
	}

	function currentRunId(): string | undefined {
		return engine?.state.runId;
	}

	/** Collect run IDs and worktree paths that must NEVER be pruned (in-process active run/lanes + live-PID state files). */
	function collectActiveWorktreeProtection(cwd: string): { activeRunIds: Set<string>; activeWorktreePaths: Set<string> } {
		const activeRunIds = new Set<string>();
		const activeWorktreePaths = new Set<string>();
		const recordState = (s: FactoryState | undefined) => {
			if (!s) return;
			if (s.runId) activeRunIds.add(s.runId);
			if (s.worktreePath) activeWorktreePaths.add(s.worktreePath);
			if (s.laneStates) {
				for (const lane of s.laneStates) {
					if (lane.worktreePath) activeWorktreePaths.add(lane.worktreePath);
				}
			}
		};
		if (engine) recordState(engine.state);
		if (state?.status === "running") recordState(state);

		const scanDirs = [
			path.join(options.runsRoot ?? runsRoot(), repoSlug(cwd)),
			path.join(cwd, ".factory", "runs"),
		];
		for (const dir of scanDirs) {
			let entries: fs.Dirent[];
			try {
				entries = fs.readdirSync(dir, { withFileTypes: true });
			} catch {
				continue;
			}
			for (const ent of entries) {
				if (!ent.isDirectory()) continue;
				const stateFile = path.join(dir, ent.name, "state.json");
				try {
					const raw = JSON.parse(fs.readFileSync(stateFile, "utf8")) as FactoryState & { pid?: unknown };
					if (raw.status !== "running") continue;
					if (typeof raw.pid === "number" && isPidAlive(raw.pid)) {
						recordState(raw);
					}
				} catch {
					// ignore unreadable or corrupt state files
				}
			}
		}
		return { activeRunIds, activeWorktreePaths };
	}

	async function handlePruneCommand(rest: string, ctx: ExtensionContext): Promise<void> {
		const parsed = parsePruneArgs(rest);
		if (!parsed.ok) {
			ctx.ui.notify(parsed.error, "warning");
			return;
		}
		if (!parsed.dryRun && activeLaunchToken !== undefined) {
			ctx.ui.notify("pi-factory prune: a run is currently starting; wait a moment or use --dry-run.", "warning");
			return;
		}
		if (!parsed.dryRun) livePruneInFlight++;
		try {
			const { activeRunIds, activeWorktreePaths } = collectActiveWorktreeProtection(ctx.cwd);
			const res = await pruneScratchWorktrees({
				cwd: ctx.cwd,
				dryRun: parsed.dryRun,
				activeRunIds,
				activeWorktreePaths,
				getActiveProtection: () => collectActiveWorktreeProtection(ctx.cwd),
			});
			const summary = sanitizeText(formatPruneSummary(res));
			ctx.ui.notify(summary, res.errors.length > 0 ? "warning" : "info");
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			ctx.ui.notify(`pi-factory prune: ${sanitizeLine(msg)}`, "warning");
		} finally {
			if (!parsed.dryRun) livePruneInFlight = Math.max(0, livePruneInFlight - 1);
		}
	}

	function busyText(): string {
		if (livePruneInFlight > 0) {
			return "A pi-factory prune is currently in progress. Wait a moment and retry.";
		}
		if (activeLaunchToken !== undefined && !engine) {
			return "A pi-factory run is currently starting (seat pre-flight in progress). Wait a moment or use /factory status.";
		}
		return `A pi-factory run (${engine?.state.runId ?? "?"}) is already active. Use /factory status or factory_status to inspect or abort it.`;
	}

	type LaunchOutcome =
		| { kind: "launched"; engine: FactoryEngine; planned?: PlannedRun }
		| { kind: "solo"; reason: string }
		| { kind: "unavailable"; reason: string }
		| { kind: "busy" }
		| { kind: "error"; error: string };

	/**
	 * D5:hybrid alignment → background run (shared by /factory and factory_propose).
	 * Session-lifetime invariant: alignment is cancelled by session_shutdown (combined AbortSignal), and a
	 * run is started only if the SAME session that began the alignment is still live afterwards.
	 */
	async function alignAndLaunch(ctx: ExtensionContext, seed: LaunchSeed, signal?: AbortSignal, trackDir?: string): Promise<LaunchOutcome> {
		if (disposed) return { kind: "solo", reason: "session ended" };
		if (isBusy()) return { kind: "busy" };
		const myEpoch = epoch;
		const combined = signal ? AbortSignal.any([signal, sessionAbort.signal]) : sessionAbort.signal;
		const stale = () => disposed || epoch !== myEpoch || sessionAbort.signal.aborted;
		let aligned: AlignResult;
		try {
			aligned = await alignAndBuildRunInput(ctx as unknown as LauncherContext, {
				seed,
				signal: combined,
				runnersConfigPath: options.runnersConfigPath,
				catalogPath: options.catalogPath,
			});
		} catch (err) {
			if (stale()) return { kind: "solo", reason: "session ended" };
			return { kind: "error", error: (err as Error)?.message ?? String(err) };
		}
		if (stale()) return { kind: "solo", reason: "session ended" };
		if (aligned.kind !== "launch") return aligned;
		if (signal?.aborted) return { kind: "solo", reason: "cancelled" };
		// Another run may have started while the modal was open.
		if (isBusy()) return { kind: "busy" };
		let res: { started: ReturnType<typeof startRun>; planned?: PlannedRun };
		try {
			res = await planAndStartRun(trackDir ? { ...aligned.input, trackDir } : aligned.input, signal);
		} catch (err) {
			if (err instanceof LaunchBusyError) return { kind: "busy" };
			if (stale()) return { kind: "solo", reason: "session ended" };
			return { kind: "error", error: (err as Error)?.message ?? String(err) };
		}
		steerOnCompletion(res.started);
		return { kind: "launched", engine: res.started.engine, planned: res.planned };
	}

	function notifyOutcome(ctx: ExtensionContext, out: LaunchOutcome): void {
		if (disposed && out.kind === "solo") return; // never notify into a torn-down session
		switch (out.kind) {
			case "launched":
				ctx.ui.notify(sanitizeText(startedText(out.engine, out.planned)), "info");
				return;
			case "solo":
				ctx.ui.notify(`pi-factory: staying solo (${sanitizeLine(out.reason)}).`, "info");
				return;
			case "unavailable":
				ctx.ui.notify(`pi-factory: ${out.reason}. Use factory_run with an explicit mode instead.`, "warning");
				return;
			case "busy":
				ctx.ui.notify(busyText(), "warning");
				return;
			case "error":
				ctx.ui.notify(sanitizeText(`pi-factory failed to start: ${out.error}`), "error");
		}
	}

	pi.on("session_start", (_event, ctx) => {
		disposed = false;
		epoch++;
		if (sessionAbort.signal.aborted) sessionAbort = new AbortController();
		ctxRef = ctx;
		installed = false;
		installWidget();
		v2.onSessionStart(ctx);
	});

	pi.on("session_shutdown", () => {
		v2.onSessionShutdown();
		epoch++;
		sessionAbort.abort();
		engine?.abort();
		closeShowMe();
		killChildren();
		stopRefresh();
		// Remove the widget while ctxRef is still valid, then drop every reference to the old session.
		if (installed && ctxRef?.hasUI) {
			try {
				ctxRef.ui.setWidget(WIDGET_KEY, undefined);
			} catch {
				// ignore
			}
		}
		disposed = true;
		activeLaunchToken = undefined;
		ctxRef = undefined;
		tuiRef = undefined;
		installed = false;
		engine = undefined;
	});

	pi.registerShortcut("alt+w", {
		description: "pi-factory: cycle widget drawer → compact → hidden",
		handler: (ctx) => {
			ctxRef = ctx;
			view = view === "drawer" ? "compact" : view === "compact" ? "hidden" : "drawer";
			if (view === "drawer" || view === "compact") {
				// re-install so a hidden widget comes back
				if (!installed) installWidget();
				else requestRender();
			} else {
				installWidget();
			}
			if (!state && view !== "hidden") ctx.ui.notify("pi-factory: no run to show", "info");
		},
	});

	pi.registerShortcut("alt+i", {
		description: "pi-factory: open the D4:split overlay inspector",
		handler: async (ctx) => {
			ctxRef = ctx;
			await inspect(ctx);
		},
	});

	pi.registerShortcut("alt+m", {
		description: "pi-factory: open the V2 project board (/factory board)",
		handler: async (ctx) => {
			ctxRef = ctx;
			await v2.handleCommand("board", "", ctx);
		},
	});

	pi.registerShortcut(INSPECT_SHORTCUT, {
		description: "pi-factory: open the D4:split overlay inspector (CSI-u alias)",
		handler: async (ctx) => {
			ctxRef = ctx;
			await inspect(ctx);
		},
	});

	const COMMAND_COMPLETIONS = ["launch", "review", "build", "council", "lanes", "inspect", "resume", "runners", "prune", "status", "clear", "abort", ...SURFACE_MODES.map((m) => `surface ${m}`), ...V2_SUBCOMMANDS];

	pi.registerCommand("factory", {
		description: "pi-factory: launch | review [notes] | build [notes] | council [question] | lanes | inspect | resume [notes] | runners [status|sync|metrics|note] | prune [--dry-run] | workflow [list|preview|approve|run|status|cancel|resume|reconcile] | status | surface <mode> | clear | abort  (--track <dir> opts into repo tracker sync)",
		getArgumentCompletions: (prefix) => {
			const hits = COMMAND_COMPLETIONS.filter((o) => o.startsWith(prefix.trim()));
			return hits.length ? hits.map((v) => ({ value: v, label: v })) : null;
		},
		handler: async (args, ctx) => {
			ctxRef = ctx;
			const rawParsed = parseFactoryArgs(args);
			if (rawParsed.sub === "prune") {
				await handlePruneCommand(rawParsed.payload, ctx);
				return;
			}
			const tf = extractTrackFlag(args);
			const trackDir = tf.trackDir;
			const { sub, payload: rest } = parseFactoryArgs(tf.args);
			const arg = rest.split(/\s+/).filter(Boolean)[0];
			switch (sub) {
				case "inspect":
					await inspect(ctx);
					return;
				case "lanes": {
					if (isBusy()) {
						ctx.ui.notify(busyText(), "warning");
						return;
					}
					if (!rest.trim()) {
						ctx.ui.notify(
							'Usage: /factory lanes [--track <dir>] <task> — the agent splits the task into 2..8 lanes with disjoint Owns and calls factory_run with mode "parallel_lanes".',
							"info",
						);
						return;
					}
					// Lane splitting needs the agent: hand it the VERBATIM task plus the explicit tracker opt-in.
					const content = lanesLaunchMessage(rest, trackDir);
					pi.sendMessage({ customType: "pi-factory-lanes", content, display: true, details: { task: rest, trackDir } }, { triggerTurn: true, deliverAs: "steer" });
					ctx.ui.notify(`pi-factory: asked the agent to plan parallel_lanes${trackDir ? ` (trackDir ${sanitizeLine(trackDir)})` : ""}.`, "info");
					return;
				}
				case "": {
					// Bare /factory: never interrupt an active run; otherwise open the quick launcher.
					if (engine && state?.status === "running") {
						ctx.ui.notify(statusText(), "info");
						return;
					}
					notifyOutcome(ctx, await alignAndLaunch(ctx, {}, undefined, trackDir));
					return;
				}
				case "launch":
					notifyOutcome(ctx, await alignAndLaunch(ctx, rest.trim() ? { task: rest } : {}, undefined, trackDir));
					return;
				case "review":
				case "build":
				case "council": {
					const mode: FactoryMode = sub === "build" ? "build_review" : sub === "council" ? "council" : "review_only";
					if (isBusy()) {
						ctx.ui.notify(busyText(), "warning");
						return;
					}
					// Notes are passed VERBATIM; an empty build/council task is prompted for inside the launcher.
					notifyOutcome(ctx, await alignAndLaunch(ctx, { mode, task: rest.trim() ? rest : undefined }, undefined, trackDir));
					return;
				}
				case "runners": {
					const { sub: rSub, payload: rRest } = parseFactoryArgs(rest);
					const action = rSub.toLowerCase();
					if (!action || action === "status") {
						const force = /\B--(refresh|force)\b/.test(rRest);
						const out = await runRunnersStatus(force);
						ctx.ui.notify(sanitizeText(out.text), "info");
						return;
					}
					if (action === "sync") {
						const out = await runRunnersSync();
						ctx.ui.notify(sanitizeText(out.text), "info");
						return;
					}
					if (action === "metrics") {
						const roleTok = rRest.trim().split(/\s+/).filter(Boolean)[0]?.toLowerCase();
						if (roleTok && !VALID_SEAT_ROLES.has(roleTok as SeatRole)) {
							ctx.ui.notify(`Unknown role "${sanitizeLine(roleTok, 40)}" (valid: recon, builder, gate, reviewer, council)`, "warning");
							return;
						}
						const out = runRunnersMetrics(roleTok ? (roleTok as SeatRole) : undefined);
						ctx.ui.notify(sanitizeText(out.text), "info");
						return;
					}
					if (action === "note") {
						const parsed = parseRunnersNoteArgs(rRest);
						if (!parsed.ok) {
							ctx.ui.notify(parsed.error, "warning");
							return;
						}
						if (parsed.inspectOnly) {
							const cfg = loadRunnerUserConfigSync(options.runnersConfigPath);
							const existing = cfg.modelNotes?.[parsed.model];
							if (!existing) {
								ctx.ui.notify(`No note recorded for ${parsed.model}.`, "info");
							} else {
								const avoid = existing.avoidRoles?.length ? ` [avoid:${existing.avoidRoles.join(",")}]` : "";
								const note = existing.note ? ` ${sanitizeLine(existing.note, 200)}` : "";
								ctx.ui.notify(`${parsed.model}${avoid}${note}`, "info");
							}
							return;
						}
						try {
							if (parsed.clear) {
								saveModelNote(parsed.model, null, { configPath: options.runnersConfigPath });
								ctx.ui.notify(`Cleared note for ${parsed.model}.`, "info");
							} else {
								const cfg = loadRunnerUserConfigSync(options.runnersConfigPath);
								const prev = cfg.modelNotes?.[parsed.model];
								const nextNote = {
									avoidRoles: parsed.avoidRoles !== undefined ? parsed.avoidRoles : prev?.avoidRoles,
									note: parsed.note !== undefined ? parsed.note : prev?.note,
								};
								saveModelNote(parsed.model, nextNote, { configPath: options.runnersConfigPath });
								const avoidStr = nextNote.avoidRoles?.length ? ` [avoid:${nextNote.avoidRoles.join(",")}]` : "";
								const noteStr = nextNote.note ? ` ${sanitizeLine(nextNote.note, 120)}` : "";
								ctx.ui.notify(`Saved note for ${parsed.model}${avoidStr}${noteStr}`, "info");
							}
						} catch (err) {
							ctx.ui.notify(`Failed to save model note: ${sanitizeLine((err as Error)?.message ?? String(err))}`, "error");
						}
						return;
					}
					ctx.ui.notify("Usage: /factory runners [status | sync | metrics [role] | note <model> [--avoid <r1,r2>] [--clear] [text]]", "warning");
					return;
				}
				case "prune": {
					// Reached only when a global option like `--track <dir>` preceded `prune`, which prune does not accept.
					ctx.ui.notify("Usage: /factory prune [--dry-run]", "warning");
					return;
				}
				case "resume": {
					const msg = resumeRun(ctx, rest, undefined, trackDir);
					ctx.ui.notify(msg, /^pi-factory run/.test(msg) ? "info" : "warning");
					return;
				}
				case "status":
					ctx.ui.notify(statusText(), state?.status === "needs_you" ? "warning" : "info");
					return;
				case "surface": {
					if (!arg || !(SURFACE_MODES as readonly string[]).includes(arg)) {
						ctx.ui.notify(`Usage: /factory surface ${SURFACE_MODES.join("|")} (current: ${surface})`, "warning");
						return;
					}
					surface = arg as SurfaceMode;
					installWidget();
					requestRender();
					ctx.ui.notify(`pi-factory surface: ${surface}`, "info");
					return;
				}
				case "clear":
					ctx.ui.notify(clearWidget(), "info");
					return;
				case "abort":
					ctx.ui.notify(abortRun(), "info");
					return;
				default:
					if (v2.isV2Subcommand(sub)) {
						await v2.handleCommand(sub, rest, ctx);
						return;
					}
					ctx.ui.notify(`Usage: /factory [launch|review [notes]|build [notes]|council [question]|lanes|inspect|resume [notes]|runners|prune [--dry-run]|status|surface <mode>|clear|abort|${V2_SUBCOMMANDS.join("|")}] [--track <dir>]`, "warning");
			}
		},
	});

	pi.registerTool({
		name: "factory_run",
		label: "Factory Run",
		description:
			"Run a deterministic pi-factory pipeline: review_only (parallel read-only cross-family reviewers, digest-guarded), build_review (isolated scratch git worktree builder → mechanical gate → reviewers ⇄ bounded repair loop on P0/P1), or council (3-stage blind-ranked cross-family model council with clash-preserving synthesis and optional ShowMe HTML comparator). Pass the user's task VERBATIM. Background by default; a summary message arrives when it finishes.",
		promptSnippet: "factory_run: cross-family review / isolated build⇄review / blind-ranked model council",
		parameters: RunParams,
		async execute(_id, params, signal, _onUpdate, ctx) {
			ctxRef = ctx;
			if (isBusy()) {
				return {
					content: [{ type: "text", text: busyText() }],
					details: { error: "busy", runId: currentRunId() },
				};
			}
			const input: FactoryRunInput = {
				mode: params.mode === "build_review" ? "build_review" : params.mode === "council" ? "council" : params.mode === "parallel_lanes" ? "parallel_lanes" : "review_only",
				task: params.task,
				lanes: params.lanes,
				trackDir: params.trackDir,
				contextCard: params.contextCard,
				cwd: params.cwd || ctx.cwd,
				owns: params.owns,
				checkCommand: params.checkCommand,
				builderModel: params.builderModel,
				lenses: params.lenses,
				maxRepairs: params.maxRepairs,
				autoRecon: params.autoRecon,
				reviewBase: params.reviewBase,
				isolation: params.isolation === "inplace" ? "inplace" : params.isolation === "worktree" ? "worktree" : undefined,
				builderThinking:
					typeof params.builderThinking === "string" &&
					(["off", "minimal", "low", "medium", "high", "xhigh", "max"] as readonly string[]).includes(params.builderThinking)
						? (params.builderThinking as FactoryRunInput["builderThinking"])
						: undefined,
				resumeSessionFile: params.resumeSessionFile,
				resumeWorktreePath: params.resumeWorktreePath,
				councilSeats: params.councilSeats,
				unanchored: params.unanchored,
				challenger: params.challenger,
				showMe: params.showMe,
			};
			let plannedRes: { started: ReturnType<typeof startRun>; planned?: PlannedRun };
			try {
				plannedRes = await planAndStartRun(input, signal);
			} catch (err) {
				if (err instanceof LaunchBusyError) {
					return {
						content: [{ type: "text", text: busyText() }],
						details: { error: "busy", runId: currentRunId() },
					};
				}
				return {
					content: [{ type: "text", text: `pi-factory failed to start: ${(err as Error).message}` }],
					details: { error: (err as Error).message },
				};
			}
			const { started, planned } = plannedRes;
			const { engine: e, promise, finish } = started;
			if (params.background === false) {
				// Foreground: the tool call's AbortSignal aborts the run.
				const onAbort = () => e.abort();
				if (signal?.aborted) e.abort();
				signal?.addEventListener("abort", onAbort, { once: true });
				try {
					const res = await promise;
					return { content: [{ type: "text", text: res.summary }], details: res };
				} finally {
					signal?.removeEventListener("abort", onAbort);
					finish();
				}
			}
			steerOnCompletion(started);
			return {
				content: [{ type: "text", text: startedText(e, planned) }],
				details: {
					runId: e.state.runId,
					runDir: e.store.dir,
					background: true,
					lenses: e.packet.lenses,
					substitutions: planned?.substitutions ?? [],
					warnings: planned?.warnings ?? [],
				},
			};
		},
	});

	pi.registerTool({
		name: "factory_propose",
		label: "Factory Propose",
		description:
			"Propose a pi-factory recipe for the user's task after weighing the coordination tax (see the `factory` skill). recommendedRecipe 'solo' returns immediately without any UI. Otherwise opens a 1-key TUI pre-launch alignment card (Enter = launch the inferred plan; the user may customise lenses/watch-outs, switch mode, or stay solo) and starts a background run on confirmation. Pass the user's task VERBATIM.",
		promptSnippet: "factory_propose: recommend solo | review_only | build_review and let the user confirm with one key",
		parameters: ProposeParams,
		async execute(_id, params, signal, _onUpdate, ctx) {
			ctxRef = ctx;
			if (params.recommendedRecipe === "solo") {
				return {
					content: [{ type: "text", text: `pi-factory: staying solo — ${sanitizeLine(params.reason)} (coordination tax avoided: ${sanitizeLine(params.estimatedTax)}). Continue the task directly.` }],
					details: { decision: "solo", reason: params.reason },
				};
			}
			if (isBusy()) {
				return { content: [{ type: "text", text: busyText() }], details: { decision: "busy", error: "busy", runId: currentRunId() } };
			}
			const seed: LaunchSeed = {
				mode: params.recommendedRecipe === "build_review" ? "build_review" : params.recommendedRecipe === "council" ? "council" : "review_only",
				task: params.task,
				reason: params.reason,
				estimatedTax: params.estimatedTax,
				lenses: params.lenses,
				owns: params.owns,
				checkCommand: params.checkCommand,
				builderModel: params.builderModel,
				maxRepairs: params.maxRepairs,
			};
			const out = await alignAndLaunch(ctx, seed, signal);
			switch (out.kind) {
				case "launched": {
					const e = out.engine;
					return {
						content: [{ type: "text", text: startedText(e, out.planned) }],
						details: {
							decision: "launched",
							runId: e.state.runId,
							runDir: e.store.dir,
							mode: e.packet.mode,
							lenses: e.packet.lenses,
							substitutions: out.planned?.substitutions ?? [],
							warnings: out.planned?.warnings ?? [],
						},
					};
				}
				case "solo":
					return {
						content: [{ type: "text", text: `pi-factory: the user chose to stay solo (${sanitizeLine(out.reason)}). Continue the task directly without orchestration.` }],
						details: { decision: "solo", reason: out.reason },
					};
				case "unavailable":
					return {
						content: [{ type: "text", text: `pi-factory: ${out.reason}. Ask the user in chat, then call factory_run with an explicit mode if they agree.` }],
						details: { decision: "unavailable", kind: "unavailable", reason: out.reason },
					};
				case "busy":
					return { content: [{ type: "text", text: busyText() }], details: { decision: "busy", error: "busy", runId: currentRunId() } };
				default:
					return { content: [{ type: "text", text: `pi-factory failed to start: ${out.error}` }], details: { decision: "error", error: out.error } };
			}
		},
	});

	pi.registerTool({
		name: "factory_status",
		label: "Factory Status",
		description: "Inspect, abort, or clear the current pi-factory run.",
		parameters: StatusParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			ctxRef = ctx;
			const action = params.action === "abort" || params.action === "clear" ? params.action : "status";
			if (params.runId && state && params.runId !== state.runId) {
				return { content: [{ type: "text", text: `Unknown runId ${params.runId}; current run is ${state.runId}.` }], details: { runId: state.runId } };
			}
			let text: string;
			if (action === "abort") text = abortRun();
			else if (action === "clear") text = clearWidget();
			else text = statusText();
			return { content: [{ type: "text", text }], details: { action, state: state ?? null, result: lastResult ?? null } };
		},
	});

	pi.registerTool({
		name: "factory_runners",
		label: "Factory Runners",
		description:
			"Read-only inspection of pi-factory runner backends (pi, cli:agy, cli:claude, cli:codex): live auth readiness, quota windows, active cooldowns, cached/synced model catalog, and advisory per-model scorecards/notes. Human notes and avoidRoles are modified only via /factory runners note.",
		promptSnippet: "factory_runners: inspect runner health/quota/models, sync catalog, or view model metrics",
		parameters: RunnersParams,
		async execute(_id, params, signal, _onUpdate, ctx) {
			ctxRef = ctx;
			const action = params.action === "sync" || params.action === "metrics" ? params.action : "status";
			if (action === "sync") {
				const out = await runRunnersSync(signal);
				return { content: [{ type: "text", text: sanitizeText(out.text) }], details: out.details };
			}
			if (action === "metrics") {
				const role =
					typeof params.role === "string" && VALID_SEAT_ROLES.has(params.role as SeatRole)
						? (params.role as SeatRole)
						: undefined;
				const out = runRunnersMetrics(role);
				return { content: [{ type: "text", text: sanitizeText(out.text) }], details: out.details };
			}
			const out = await runRunnersStatus(params.forceRefresh, signal);
			return { content: [{ type: "text", text: sanitizeText(out.text) }], details: out.details };
		},
	});
}
