/**
 * pi-factory — Slice 3 D4:split Overlay Inspector (Alt+Shift+W / `/factory inspect`).
 *
 * >= 86 columns: left seat/lane master rail + right live detail pane. < 86 columns: stacked single column.
 * Every dynamic string passes through `sanitizeLine`; every output line is clipped with `truncateToWidth`.
 * Rendered lines are cached by (width, renderVersion); `invalidate()` bumps the version.
 */

import { type KeyId, matchesKey, parseKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import { sanitizeLine } from "../sanitize.ts";
import type { FactoryState, SeatState } from "../types.ts";
import { withUiLock } from "./launcher.ts";
import { formatElapsed, formatTokens, sortSeatsByUrgency } from "./widget.ts";

export const INSPECT_SHORTCUT = "alt+shift+w";
export const SPLIT_MIN_WIDTH = 86;
export const OVERLAY_OPTIONS = { anchor: "center", width: "92%", minWidth: 50, maxHeight: "85%", margin: 1 } as const;
export type InspectorTab = 1 | 2 | 3;
export type InspectorAction = "abort" | "resume" | "fallback_claude" | "fallback_agy" | "clear" | "showme";

export interface InspectorTheme {
	fg(color: string, text: string): string;
	bold(text: string): string;
	bg?(color: string, text: string): string;
}

/**
 * Wrap modal overlay content in an opaque `borderAccent` rounded frame (`╭──╮`, `│  │`, `╰──╯`)
 * with full-width right padding and `customMessageBg` surface tint so overlays never blend into
 * the underlying Pi chat pane. Falls back to raw inner lines on ultra-tiny (<12c or <6-row) viewports.
 */
export function frameModalOverlay(
	renderInner: (innerWidth: number) => readonly string[],
	width: number,
	theme: InspectorTheme,
	maxOuterRows?: number,
): string[] {
	if (width < 12 || (maxOuterRows !== undefined && maxOuterRows < 6)) {
		return [...renderInner(Math.max(1, width))];
	}
	const innerW = width - 4;
	const innerLines = renderInner(innerW);
	const border = (s: string) => theme.fg("borderAccent", s);
	let bgOpen = "";
	let bgClose = "";
	if (typeof theme.bg === "function") {
		const probe = theme.bg("customMessageBg", "X");
		const idx = probe.indexOf("X");
		if (idx >= 0) {
			bgOpen = probe.slice(0, idx);
			bgClose = probe.slice(idx + 1);
		}
	}
	const fillSurface = (s: string): string => {
		if (!bgOpen) return s;
		return `${bgOpen}${s.replace(/\x1b\[0m/g, `\x1b[0m${bgOpen}`)}${bgClose}`;
	};

	const horiz = "─".repeat(innerW + 2);
	const out: string[] = [border(`╭${horiz}╮`)];
	for (const raw of innerLines) {
		const padded = truncateToWidth(raw, innerW, "…", true);
		const padExtra = " ".repeat(Math.max(0, innerW - visibleWidth(padded)));
		out.push(`${border("│")}${fillSurface(` ${padded}${padExtra} `)}${border("│")}`);
	}
	out.push(border(`╰${horiz}╯`));
	return out;
}

export interface InspectorDeps {
	getState: () => FactoryState | undefined;
	getEvents?: () => Array<Record<string, unknown>>;
	onAction: (a: InspectorAction) => string | void;
	subscribe?: (fn: () => void) => () => void;
	signal?: AbortSignal;
}

const S = (s: unknown, max = 400) => sanitizeLine(typeof s === "string" ? s : s === undefined ? "" : JSON.stringify(s), max);

function seatLine(s: SeatState): string {
	const icon = s.status === "needs_you" ? "!" : s.status === "failed" ? "✗" : s.status === "working" ? "●" : s.status === "pending" ? "○" : "✓";
	return `${icon} ${S(s.label, 40)}`;
}

export class InspectorView {
	selected = 0;
	tab: InspectorTab = 1;
	scroll = 0;
	message = "";
	private version = 0;
	private cache?: { width: number; version: number; lines: string[] };
	private readonly deps: InspectorDeps;
	private readonly theme: InspectorTheme;
	private readonly close: () => void;

	constructor(deps: InspectorDeps, theme: InspectorTheme, close: () => void) {
		this.deps = deps;
		this.theme = theme;
		this.close = close;
	}

	invalidate(): void {
		this.version++;
		this.cache = undefined;
	}

	private seats(): SeatState[] {
		const s = this.deps.getState();
		return s ? sortSeatsByUrgency(s.seats) : [];
	}

	detailLines(): string[] {
		const st = this.deps.getState();
		if (!st) return ["No pi-factory run in this session."];
		const seats = this.seats();
		if (this.selected >= seats.length) this.selected = Math.max(0, seats.length - 1);
		const seat = seats[this.selected];
		const out: string[] = [];
		if (this.tab === 1) {
			out.push(`Run ${S(st.runId, 80)} · ${st.mode} · ${st.status.toUpperCase()}${st.verdict ? ` · ${st.verdict}` : ""} · R${st.round}/${st.maxRepairs + 1}`);
			if (st.message) out.push(`Message: ${S(st.message.split("\n")[0])}`);
			if (seat) {
				out.push(`Seat: ${S(seat.label, 60)} [${S(seat.model, 60)}] ${seat.status} · T${seat.turn} · ${formatTokens(seat.totalTokens)} tok`);
				out.push(`Activity: ${S(seat.activity)}${seat.toolName ? ` (${S(seat.toolName, 40)})` : ""}`);
				out.push(`Epistemic: ${S(seat.epistemic, 80)}${seat.startedAt ? ` · ${formatElapsed((seat.endedAt ?? Date.now()) - seat.startedAt)}` : ""}`);
			}
			for (const l of st.laneStates ?? []) out.push(`Lane ${S(l.id, 40)}: ${l.status} · ${l.phase} · R${l.round} · owns ${S(l.owns.join(","), 120)}`);
			out.push("— Journal —");
			const evs = (this.deps.getEvents?.() ?? []).slice(-60);
			for (const e of evs) out.push(`${S(String(e.ts ?? "").slice(11, 19), 8)} ${S(e.type, 40)}${e.lane ? ` [${S(e.lane, 30)}]` : ""}`);
		} else if (this.tab === 2) {
			out.push(`Open P0/P1 (${st.openFindings.length})`);
			for (const f of st.openFindings) out.push(`[${f.severity}] ${f.file ? `${S(f.file, 120)} — ` : ""}${S(f.title)}${f.detail ? ` · ${S(f.detail)}` : ""}`);
			out.push(`Notes (${st.notes.length})`);
			for (const f of st.notes) out.push(`[${f.severity}] ${S(f.title)}${f.detail ? ` · ${S(f.detail)}` : ""}`);
			if (st.council) {
				out.push(`Clashes (${st.council.clashes.length})`);
				for (const c of st.council.clashes) out.push(`[CLASH] ${S(c.topic)} — ${c.positions.map((p) => S(p, 120)).join(" | ")}`);
			}
		} else {
			out.push("a  abort active run");
			out.push("r  resume paused / needs_you build");
			out.push("f  resume with cli:claude (shift F: cli:agy) on quota_paused");
			out.push("c  clear finished run");
			out.push(`o  ShowMe URL${st.showMeUrl ? `: ${S(st.showMeUrl, 200)}` : " (none)"}`);
			if (st.worktreePath) out.push(`Preserved worktree: ${S(st.worktreePath, 200)}`);
		}
		return out;
	}

	render(width: number): string[] {
		if (this.cache && this.cache.width === width && this.cache.version === this.version) return this.cache.lines;
		const st = this.deps.getState();
		const t = this.theme;
		const tabs = ([1, 2, 3] as const).map((n) => (n === this.tab ? t.bold(`[${n} ${["Telemetry", "Findings", "Actions"][n - 1]}]`) : ` ${n} ${["Telemetry", "Findings", "Actions"][n - 1]} `)).join("");
		const header = `${t.fg("accent", "Π factory inspect")} ${st ? S(`${st.mode} ${st.runId} ${st.status}`, 120) : "(no run)"}`;
		const footer = t.fg("dim", "↑/↓ seat · Tab/1-3 tab · j/k PgUp/PgDn scroll · a r f c o · q/Esc close");
		const seats = this.seats();
		if (this.selected >= seats.length) this.selected = Math.max(0, seats.length - 1);
		const detail = this.detailLines();
		const rule = t.fg("borderMuted", "─".repeat(Math.max(1, width)));
		const lines: string[] = [header, tabs, rule];
		const body = 18;
		const view = detail.slice(this.scroll, this.scroll + body);
		if (width >= SPLIT_MIN_WIDTH) {
			const railW = Math.min(30, Math.floor(width * 0.3));
			const railStart = seats.length <= body ? 0 : Math.max(0, Math.min(this.selected - Math.floor(body / 2), seats.length - body));
			const railSlice = seats.slice(railStart, railStart + body);
			const rows = Math.max(railSlice.length, view.length, 6);
			for (let i = 0; i < Math.min(rows, body); i++) {
				const idx = railStart + i;
				const s = railSlice[i];
				let left = s ? `${idx === this.selected ? "▸" : " "}${seatLine(s)}` : "";
				left = truncateToWidth(left, railW - 1, "");
				const pad = " ".repeat(Math.max(0, railW - 1 - visibleWidth(left)));
				lines.push(`${left}${pad}${t.fg("borderMuted", "│")} ${view[i] ?? ""}`);
			}
		} else {
			const s = seats[this.selected];
			lines.push(`Seat ${seats.length ? this.selected + 1 : 0}/${seats.length}: ${s ? seatLine(s) : "—"}`);
			lines.push(...view);
		}
		if (this.message) lines.push(t.fg("warning", S(this.message, 300)));
		lines.push(rule, footer);
		const out = lines.map((l) => truncateToWidth(l, width));
		this.cache = { width, version: this.version, lines: out };
		return out;
	}

	/** Map raw terminal input (legacy, xterm modifyOtherKeys, or Kitty CSI-u) to an inspector command via Pi's key parser. */
	static parseKey(data: string): InspectorKey | undefined {
		// Pi's parser decodes every supported protocol (legacy, Kitty CSI-u, xterm modifyOtherKeys `CSI 27;m;k~`);
		// `matchesKey` alone misses some modifyOtherKeys forms. A lone uppercase letter is its shift+lower form.
		let parsed = parseKey(data);
		if (parsed && /^[A-Z]$/.test(parsed)) parsed = `shift+${parsed.toLowerCase()}`;
		for (const [cmd, ids] of KEYMAP) if (ids.some((id) => parsed === id || matchesKey(data, id))) return cmd;
		return undefined;
	}

	handleInput(data: string): void {
		const n = this.seats().length;
		const act = (a: InspectorAction) => {
			const r = this.deps.onAction(a);
			this.message = typeof r === "string" ? r : "";
		};
		const cmd = InspectorView.parseKey(data);
		switch (cmd) {
			case "close":
				this.close();
				return;
			case "up":
				this.selected = n ? (this.selected - 1 + n) % n : 0;
				this.scroll = 0;
				break;
			case "down":
				this.selected = n ? (this.selected + 1) % n : 0;
				this.scroll = 0;
				break;
			case "tab":
				this.tab = ((this.tab % 3) + 1) as InspectorTab;
				this.scroll = 0;
				break;
			case "tab1":
			case "tab2":
			case "tab3":
				this.tab = Number(cmd.slice(3)) as InspectorTab;
				this.scroll = 0;
				break;
			case "line_down":
			case "page_down":
				this.scroll = Math.min(Math.max(0, this.detailLines().length - 1), this.scroll + (cmd === "line_down" ? 1 : 10));
				break;
			case "line_up":
			case "page_up":
				this.scroll = Math.max(0, this.scroll - (cmd === "line_up" ? 1 : 10));
				break;
			case "abort":
				act("abort");
				break;
			case "resume":
				act("resume");
				break;
			case "fallback_claude":
				act("fallback_claude");
				break;
			case "fallback_agy":
				act("fallback_agy");
				break;
			case "clear":
				act("clear");
				this.selected = 0;
				this.scroll = 0;
				break;
			case "showme":
				act("showme");
				break;
			default:
				return;
		}
		this.invalidate();
	}
}

export type InspectorKey =
	| "close"
	| "up"
	| "down"
	| "tab"
	| "tab1"
	| "tab2"
	| "tab3"
	| "line_down"
	| "line_up"
	| "page_down"
	| "page_up"
	| "abort"
	| "resume"
	| "fallback_claude"
	| "fallback_agy"
	| "clear"
	| "showme";

/** Order matters: shift+f must win over f. */
const KEYMAP: ReadonlyArray<readonly [InspectorKey, readonly KeyId[]]> = [
	["close", ["escape", "q"]],
	["up", ["up"]],
	["down", ["down"]],
	["tab", ["tab"]],
	["tab1", ["1"]],
	["tab2", ["2"]],
	["tab3", ["3"]],
	["page_down", ["pageDown"]],
	["page_up", ["pageUp"]],
	["line_down", ["j"]],
	["line_up", ["k"]],
	["abort", ["a"]],
	["resume", ["r"]],
	["fallback_agy", ["shift+f"]],
	["fallback_claude", ["f"]],
	["clear", ["c"]],
	["showme", ["o"]],
];

export interface InspectorUiContext {
	hasUI: boolean;
	ui: {
		custom<T>(
			factory: (tui: { requestRender(): void }, theme: InspectorTheme, keybindings: unknown, done: (r: T) => void) => unknown,
			options?: { overlay?: boolean; overlayOptions?: typeof OVERLAY_OPTIONS },
		): Promise<T>;
		notify(msg: string, level?: string): void;
	};
}

let inspectorOpen = false;

export function isInspectorOpen(): boolean {
	return inspectorOpen;
}

/** Open the inspector under the shared FIFO UI lock; re-entrant calls while open are ignored. */
export async function openInspector(ctx: InspectorUiContext, deps: InspectorDeps): Promise<"opened" | "busy" | "no_ui"> {
	if (!ctx.hasUI) return "no_ui";
	if (deps.signal?.aborted) return "no_ui";
	if (inspectorOpen) return "busy";
	inspectorOpen = true;
	try {
		await withUiLock(async () => {
			if (deps.signal?.aborted) return;
			let unsub: (() => void) | undefined;
			let onAbort: (() => void) | undefined;
			try {
				await ctx.ui.custom<void>(
					(tui, theme, _kb, done) => {
						let closed = false;
						const finish = () => {
							if (closed) return;
							closed = true;
							done(undefined);
						};
						onAbort = finish;
						deps.signal?.addEventListener("abort", finish, { once: true });
						const view = new InspectorView(deps, theme, finish);
						unsub = deps.subscribe?.(() => {
							view.invalidate();
							tui.requestRender();
						});
						return {
							render: (w: number) => frameModalOverlay((iw) => view.render(iw), w, theme),
							invalidate: () => view.invalidate(),
							handleInput: (d: string) => {
								view.handleInput(d);
								tui.requestRender();
							},
							dispose: () => {
								if (onAbort) deps.signal?.removeEventListener("abort", onAbort);
								unsub?.();
							},
						};
					},
					{ overlay: true, overlayOptions: OVERLAY_OPTIONS },
				);
			} finally {
				if (onAbort) deps.signal?.removeEventListener("abort", onAbort);
				unsub?.();
			}
		}, { signal: deps.signal });
	} catch {
		if (!deps.signal?.aborted) throw new Error("failed to open inspector");
	} finally {
		inspectorOpen = false;
	}
	return "opened";
}
