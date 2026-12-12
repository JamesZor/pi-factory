/**
 * pi-factory — Stage-0 extension entry.
 *
 * Registers:
 *  - "pi-factory" aboveEditor widget (D1:box-dag | D2:topbar | D3:urgency | D6:sticky | G1:spacer),
 *  - alt+w: drawer → compact → hidden (auto-pops drawer on needs_you; alt+f is Pi's cursorWordRight),
 *  - /factory [status|surface <mode>|clear|abort],
 *  - factory_run tool (background by default; completion is steered back via pi.sendMessage),
 *  - factory_status tool (status | abort | clear).
 * Cleans up child processes and the widget refresh interval on session_shutdown.
 */

import type { ChildProcess } from "node:child_process";

import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { Type } from "typebox";

import { FactoryEngine, type FactoryRunInput, summarizeState } from "./engine.ts";
import { PiRpcRunner, signalGroup } from "./runners/pi-rpc.ts";
import { SURFACE_MODES, type AgentRunner, type FactoryResult, type FactoryState, type SurfaceMode, type WidgetView } from "./types.ts";
import { type WidgetTheme, renderFactoryWidget } from "./ui/widget.ts";

export const WIDGET_KEY = "pi-factory";
const REFRESH_MS = 1000;

export interface PiFactoryOptions {
	/** Override the agent runner (tests). */
	runner?: AgentRunner;
	runsRoot?: string;
}

const RunParams = Type.Object({
	mode: StringEnum(["review_only", "build_review"] as const, { description: "review_only: read-only cross-family review. build_review: build → gate → review ⇄ repair." }),
	task: Type.String({ description: "The user's instruction, VERBATIM (never paraphrased)." }),
	contextCard: Type.Optional(Type.String({ description: "≤40-line decisions/context card passed verbatim to every seat." })),
	cwd: Type.Optional(Type.String({ description: "Repository directory (defaults to the session cwd)." })),
	owns: Type.Optional(Type.Array(Type.String(), { description: "Owns: path patterns the builder may change (dir/ prefix, exact file, or * / ** glob)." })),
	checkCommand: Type.Optional(Type.String({ description: "Mechanical check command; must exit 0 (run via sh -c, stdin /dev/null)." })),
	builderModel: Type.Optional(Type.String({ description: "provider/model for the builder (default cpro/claude-opus-5-5)." })),
	lenses: Type.Optional(
		Type.Array(Type.String(), { description: 'Reviewer lenses: "correctness", "security", or "name=provider/model". Default: correctness.' }),
	),
	maxRepairs: Type.Optional(Type.Number({ description: "Max repair rounds before NEEDS YOU (default 2)." })),
	background: Type.Optional(Type.Boolean({ description: "Run in the background (default true); a summary message arrives on completion." })),
});

const StatusParams = Type.Object({
	action: Type.Optional(StringEnum(["status", "abort", "clear"] as const)),
	runId: Type.Optional(Type.String()),
});

export default function piFactory(pi: ExtensionAPI, options: PiFactoryOptions = {}): void {
	// Headless children spawned by pi-factory must never register pi-factory again (no recursion).
	if (process.env.PI_FACTORY_CHILD === "1") return;
	let disposed = false;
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
	const children = new Set<ChildProcess>();

	const runner: AgentRunner =
		options.runner ??
		new PiRpcRunner({
			onSpawn: (child) => {
				children.add(child);
				child.once("exit", () => children.delete(child));
			},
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
		return summarizeState(state);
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
		const holder: { e?: FactoryEngine } = {};
		const isCurrent = () => !disposed && holder.e !== undefined && engine === holder.e;
		const e = new FactoryEngine(
			{
				runner,
				onState: (s) => {
					if (isCurrent()) onState(s);
				},
				runsRoot: options.runsRoot,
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

	pi.on("session_start", (_event, ctx) => {
		disposed = false;
		ctxRef = ctx;
		installed = false;
		installWidget();
	});

	pi.on("session_shutdown", () => {
		engine?.abort();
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

	pi.registerCommand("factory", {
		description: "pi-factory: status | surface <mode> | clear | abort",
		getArgumentCompletions: (prefix) => {
			const opts = ["status", "clear", "abort", ...SURFACE_MODES.map((m) => `surface ${m}`)];
			const hits = opts.filter((o) => o.startsWith(prefix.trim()));
			return hits.length ? hits.map((v) => ({ value: v, label: v })) : null;
		},
		handler: async (args, ctx) => {
			ctxRef = ctx;
			const [sub = "status", arg] = args.trim().split(/\s+/).filter(Boolean);
			switch (sub) {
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
					ctx.ui.notify("Usage: /factory [status|surface <mode>|clear|abort]", "warning");
			}
		},
	});

	pi.registerTool({
		name: "factory_run",
		label: "Factory Run",
		description:
			"Run a deterministic pi-factory pipeline: review_only (parallel read-only cross-family reviewers, digest-guarded) or build_review (builder → mechanical gate → reviewers ⇄ bounded repair loop on P0/P1). Pass the user's task VERBATIM. Background by default; a summary message arrives when it finishes.",
		promptSnippet: "factory_run: cross-family review / build⇄review loops with a live TUI widget",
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
				mode: params.mode === "build_review" ? "build_review" : "review_only",
				task: params.task,
				contextCard: params.contextCard,
				cwd: params.cwd || ctx.cwd,
				owns: params.owns,
				checkCommand: params.checkCommand,
				builderModel: params.builderModel,
				lenses: params.lenses,
				maxRepairs: params.maxRepairs,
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
			const { engine: e, promise, isCurrent, finish } = started;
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
			promise.then(
				(res) => {
					try {
						if (isCurrent()) pi.sendMessage({ customType: "pi-factory", content: res.summary, display: true, details: res }, { triggerTurn: true, deliverAs: "steer" });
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
								{ customType: "pi-factory", content: `pi-factory run ${e.state.runId} crashed: ${(err as Error)?.message ?? String(err)}`, display: true, details: { runId: e.state.runId } },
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
			const lenses = e.packet.lenses.map((l) => `${l.name}=${l.model}${l.swappedFrom ? ` (swapped from ${l.swappedFrom})` : ""}`).join(", ");
			return {
				content: [
					{
						type: "text",
						text: `pi-factory run ${e.state.runId} started in the background (${e.packet.mode}; builder ${e.packet.mode === "build_review" ? e.packet.builderModel : "n/a"}; lenses ${lenses}). A summary message will arrive on completion; do not poll. Run dir: ${e.store.dir}`,
					},
				],
				details: { runId: e.state.runId, runDir: e.store.dir, background: true, lenses: e.packet.lenses },
			};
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
