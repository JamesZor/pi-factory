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

import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { Type } from "typebox";

import { FactoryEngine, type FactoryRunInput, summarizeState } from "./engine.ts";
import { CompositeRunner } from "./runners/external-cli.ts";
import { signalGroup } from "./runners/pi-rpc.ts";
import { SURFACE_MODES, type AgentRunner, type FactoryMode, type FactoryResult, type FactoryState, type LaunchSeed, type SurfaceMode, type WidgetView } from "./types.ts";
import { RunStore } from "./store.ts";
import { sanitizeLine, sanitizeText } from "./sanitize.ts";
import type { ShowMeServer } from "./ui/html-server.ts";
import { type AlignResult, type LauncherContext, alignAndBuildRunInput } from "./ui/launcher.ts";
import { type WidgetTheme, renderFactoryWidget } from "./ui/widget.ts";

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

export interface PiFactoryOptions {
	/** Override the agent runner (tests). */
	runner?: AgentRunner;
	runsRoot?: string;
}

const RunParams = Type.Object({
	mode: StringEnum(["review_only", "build_review", "council"] as const, {
		description: "review_only: read-only cross-family review. build_review: isolated build → gate → review ⇄ repair. council: 3-stage blind-ranked cross-family design council.",
	}),
	task: Type.String({ description: "The user's instruction or council design question, VERBATIM (never paraphrased)." }),
	contextCard: Type.Optional(Type.String({ description: "≤40-line decisions/context card passed verbatim to every seat." })),
	cwd: Type.Optional(Type.String({ description: "Repository directory (defaults to the session cwd)." })),
	owns: Type.Optional(Type.Array(Type.String(), { description: "Owns: path patterns the builder may change (dir/ prefix, exact file, or * / ** glob)." })),
	checkCommand: Type.Optional(Type.String({ description: "Mechanical check command; must exit 0 (run via sh -c, stdin /dev/null)." })),
	builderModel: Type.Optional(Type.String({ description: "provider/model for the builder (default cpro/claude-opus-5-5, or cli:claude / cli:agy)." })),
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

export default function piFactory(pi: ExtensionAPI, options: PiFactoryOptions = {}): void {
	// Headless children spawned by pi-factory must never register pi-factory again (no recursion).
	if (process.env.PI_FACTORY_CHILD === "1") return;
	let disposed = false;
	/** Bumped on every session_start/session_shutdown: async work started in one session never acts in another. */
	let epoch = 0;
	/** Aborted on session_shutdown: cancels in-flight recon/modals of launcher alignments. */
	let sessionAbort = new AbortController();
	let ctxRef: ExtensionContext | undefined;
	let state: FactoryState | undefined;
	let lastResult: FactoryResult | undefined;
	let engine: FactoryEngine | undefined;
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
	const runner: AgentRunner =
		options.runner ??
		new CompositeRunner({
			cliOptions: { onSpawn: onChildSpawn },
			piOptions: { onSpawn: onChildSpawn },
		});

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
	}

	function clearWidget(): string {
		if (engine && state?.status === "running") return "A run is active; use /factory abort first.";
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
		// Invariant: no engine (and so no child process) is ever created for a disposed session.
		if (disposed) throw new Error("session has ended; refusing to start a run");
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

	function startedText(e: FactoryEngine): string {
		if (e.packet.mode === "council") {
			const seats = (e.packet.councilSeats ?? []).map((s) => `${s.name}=${s.model}`).join(", ");
			return `pi-factory run ${e.state.runId} started in the background (council; seats ${seats}). A summary message will arrive on completion; do not poll. Run dir: ${e.store.dir}`;
		}
		const lenses = e.packet.lenses.map((l) => `${l.name}=${l.model}${l.swappedFrom ? ` (swapped from ${l.swappedFrom})` : ""}`).join(", ");
		return `pi-factory run ${e.state.runId} started in the background (${e.packet.mode}; builder ${e.packet.mode === "build_review" ? e.packet.builderModel : "n/a"}; lenses ${lenses}). A summary message will arrive on completion; do not poll. Run dir: ${e.store.dir}`;
	}

	function currentRunId(): string | undefined {
		return engine?.state.runId;
	}

	function busyText(): string {
		return `A pi-factory run (${engine?.state.runId ?? "?"}) is already active. Use /factory status or factory_status to inspect or abort it.`;
	}

	type LaunchOutcome =
		| { kind: "launched"; engine: FactoryEngine }
		| { kind: "solo"; reason: string }
		| { kind: "unavailable"; reason: string }
		| { kind: "busy" }
		| { kind: "error"; error: string };

	/**
	 * D5:hybrid alignment → background run (shared by /factory and factory_propose).
	 * Session-lifetime invariant: alignment is cancelled by session_shutdown (combined AbortSignal), and a
	 * run is started only if the SAME session that began the alignment is still live afterwards.
	 */
	async function alignAndLaunch(ctx: ExtensionContext, seed: LaunchSeed, signal?: AbortSignal): Promise<LaunchOutcome> {
		if (disposed) return { kind: "solo", reason: "session ended" };
		if (engine) return { kind: "busy" };
		const myEpoch = epoch;
		const combined = signal ? AbortSignal.any([signal, sessionAbort.signal]) : sessionAbort.signal;
		const stale = () => disposed || epoch !== myEpoch || sessionAbort.signal.aborted;
		let aligned: AlignResult;
		try {
			aligned = await alignAndBuildRunInput(ctx as unknown as LauncherContext, { seed, signal: combined });
		} catch (err) {
			if (stale()) return { kind: "solo", reason: "session ended" };
			return { kind: "error", error: (err as Error)?.message ?? String(err) };
		}
		if (stale()) return { kind: "solo", reason: "session ended" };
		if (aligned.kind !== "launch") return aligned;
		if (signal?.aborted) return { kind: "solo", reason: "cancelled" };
		// Another run may have started while the modal was open.
		if (engine) return { kind: "busy" };
		let started: ReturnType<typeof startRun>;
		try {
			started = startRun(aligned.input);
		} catch (err) {
			return { kind: "error", error: (err as Error)?.message ?? String(err) };
		}
		steerOnCompletion(started);
		return { kind: "launched", engine: started.engine };
	}

	function notifyOutcome(ctx: ExtensionContext, out: LaunchOutcome): void {
		if (disposed && out.kind === "solo") return; // never notify into a torn-down session
		switch (out.kind) {
			case "launched":
				ctx.ui.notify(sanitizeText(startedText(out.engine)), "info");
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
	});

	pi.on("session_shutdown", () => {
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

	const COMMAND_COMPLETIONS = ["launch", "review", "build", "council", "resume", "status", "clear", "abort", ...SURFACE_MODES.map((m) => `surface ${m}`)];

	pi.registerCommand("factory", {
		description: "pi-factory: launch | review [notes] | build [notes] | council [question] | resume [notes] | status | surface <mode> | clear | abort",
		getArgumentCompletions: (prefix) => {
			const hits = COMMAND_COMPLETIONS.filter((o) => o.startsWith(prefix.trim()));
			return hits.length ? hits.map((v) => ({ value: v, label: v })) : null;
		},
		handler: async (args, ctx) => {
			ctxRef = ctx;
			const { sub, payload: rest } = parseFactoryArgs(args);
			const arg = rest.split(/\s+/).filter(Boolean)[0];
			switch (sub) {
				case "": {
					// Bare /factory: never interrupt an active run; otherwise open the quick launcher.
					if (engine && state?.status === "running") {
						ctx.ui.notify(statusText(), "info");
						return;
					}
					notifyOutcome(ctx, await alignAndLaunch(ctx, {}));
					return;
				}
				case "launch":
					notifyOutcome(ctx, await alignAndLaunch(ctx, rest.trim() ? { task: rest } : {}));
					return;
				case "review":
				case "build":
				case "council": {
					const mode: FactoryMode = sub === "build" ? "build_review" : sub === "council" ? "council" : "review_only";
					if (engine) {
						ctx.ui.notify(busyText(), "warning");
						return;
					}
					// Notes are passed VERBATIM; an empty build/council task is prompted for inside the launcher.
					notifyOutcome(ctx, await alignAndLaunch(ctx, { mode, task: rest.trim() ? rest : undefined }));
					return;
				}
				case "resume": {
					if (engine) {
						ctx.ui.notify(busyText(), "warning");
						return;
					}
					if (!state || state.mode !== "build_review" || !state.builderSessionFile) {
						ctx.ui.notify("pi-factory: no paused build_review session to resume in this session.", "warning");
						return;
					}
					const prevPacket = state.runDir ? new RunStore(state.cwd, state.runId, options.runsRoot).readPacket() : undefined;
					const resumeTask = rest.trim()
						? `${prevPacket?.verbatimPrompt ? `${prevPacket.verbatimPrompt}\n\n` : ""}Resume instruction (verbatim): ${rest}`
						: (prevPacket?.verbatimPrompt ?? "Continue from your current progress, finish any remaining edits, run the check command, and wrap up cleanly.");
					try {
						const started = startRun({
							mode: "build_review",
							task: resumeTask,
							contextCard: prevPacket?.contextCard,
							cwd: state.cwd,
							owns: prevPacket?.owns,
							checkCommand: prevPacket?.checkCommand,
							builderModel: prevPacket?.builderModel,
							lenses: prevPacket?.lenses,
							maxRepairs: prevPacket?.maxRepairs,
							autoRecon: false,
							isolation: state.worktreePath ? "worktree" : prevPacket?.isolation,
							resumeSessionFile: state.builderSessionFile,
							resumeWorktreePath: state.worktreePath,
						});
						steerOnCompletion(started);
						ctx.ui.notify(sanitizeText(startedText(started.engine)), "info");
					} catch (err) {
						ctx.ui.notify(`pi-factory failed to resume: ${sanitizeLine((err as Error)?.message ?? String(err))}`, "error");
					}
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
					ctx.ui.notify("Usage: /factory [launch|review [notes]|build [notes]|council [question]|resume [notes]|status|surface <mode>|clear|abort]", "warning");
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
			if (engine) {
				return {
					content: [{ type: "text", text: `A pi-factory run (${engine.state.runId}) is already active. Use factory_status to inspect or abort it.` }],
					details: { error: "busy", runId: engine.state.runId },
				};
			}
			const input: FactoryRunInput = {
				mode: params.mode === "build_review" ? "build_review" : params.mode === "council" ? "council" : "review_only",
				task: params.task,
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
			let started: ReturnType<typeof startRun>;
			try {
				started = startRun(input);
			} catch (err) {
				return {
					content: [{ type: "text", text: `pi-factory failed to start: ${(err as Error).message}` }],
					details: { error: (err as Error).message },
				};
			}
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
				content: [{ type: "text", text: startedText(e) }],
				details: { runId: e.state.runId, runDir: e.store.dir, background: true, lenses: e.packet.lenses },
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
			if (engine) {
				return { content: [{ type: "text", text: busyText() }], details: { decision: "busy", error: "busy", runId: engine.state.runId } };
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
						content: [{ type: "text", text: startedText(e) }],
						details: { decision: "launched", runId: e.state.runId, runDir: e.store.dir, mode: e.packet.mode, lenses: e.packet.lenses },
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
}
