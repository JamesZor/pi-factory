/**
 * pi-factory — pure live widget renderer.
 *
 * Locked workbench spec: D1:box-dag | D2:topbar | D3:urgency | D6:sticky | G1:spacer
 *  - D2 topbar: first line is "─".repeat(width) (borderMuted; warning on needs_you, success on verified).
 *    Runtime surfaces: topbar | topbar-rail | rail | clean | shaded | framed.
 *  - D1 box-dag: drawer (width ≥ 76) renders a 2D fork-join schematic above urgency-sorted seat rows;
 *    compact (or narrow) renders a 1-line bracketed fork chain.
 *  - D3 urgency: needs_you → working → pending → done.
 *  - D6 sticky: completed runs keep rendering until cleared (handled by the caller keeping state).
 *  - G1 spacer: trailing "" row.
 * Every returned line satisfies visibleWidth(line) <= width.
 */

import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import { sanitizeLine } from "../sanitize.ts";
import type { FactoryState, LaneState, SeatState, SeatStatus, SurfaceMode } from "../types.ts";

/** Hint advertised in the drawer header for the D4:split Overlay Inspector. */
export const INSPECT_HINT = "alt+shift+w inspect";

/** Minimal slice of pi's Theme (keeps the renderer testable with a fake theme). */
export interface WidgetTheme {
	fg(color: string, text: string): string;
	bg(color: string, text: string): string;
	bold(text: string): string;
}

export interface WidgetRenderOptions {
	view?: "drawer" | "compact";
	surface?: SurfaceMode;
	now?: number;
}

export const DRAWER_MIN_WIDTH = 76;
/** SGR reset that clears attributes and foreground but keeps the background (shaded surface). */
export const NON_BG_SGR_RESET = "\x1b[22;23;24;27;29;39m";
const SGR_RE = /\x1b\[[0-9;]*m/g;
const FULL_RESET_RE = /\x1b\[0?m/g;

interface Seg {
	t: string;
	c?: string;
	b?: boolean;
}
interface Row {
	left: Seg[];
	right?: Seg[];
}

// --- formatting helpers ------------------------------------------------------------

export function formatTokens(n: number): string {
	if (!Number.isFinite(n) || n <= 0) return "0";
	if (n < 1000) return String(Math.round(n));
	if (n < 10_000) return `${(n / 1000).toFixed(1)}k`;
	if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
	return `${(n / 1_000_000).toFixed(1)}M`;
}

export function formatElapsed(ms: number): string {
	const s = Math.max(0, Math.floor(ms / 1000));
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m${String(s % 60).padStart(2, "0")}s`;
	return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

function sanitize(s: string | undefined): string {
	return sanitizeLine(s);
}

function shortModel(model: string): string {
	if (model === "mechanical") return "check";
	if (model.startsWith("lane:")) return sanitizeLine(model.slice(5));
	if (model.startsWith("cli:")) {
		const rest = model.slice(4);
		const slash = rest.indexOf("/");
		const label = slash >= 0 && rest.slice(slash + 1) ? rest.slice(slash + 1).replace(/^claude-/, "").replace(/:.*$/, "") : rest;
		return sanitizeLine(`cli:${label}`);
	}
	const id = model.includes("/") ? model.slice(model.indexOf("/") + 1) : model;
	return sanitizeLine(id.replace(/^claude-/, "").replace(/:.*$/, ""));
}

export function seatUrgency(s: SeatState): number {
	switch (s.status) {
		case "needs_you":
		case "failed":
			return 0;
		case "working":
			return 1;
		case "pending":
			return 2;
		default:
			return 3;
	}
}

/** D3:urgency ordering (stable). */
export function sortSeatsByUrgency(seats: readonly SeatState[]): SeatState[] {
	return seats
		.map((s, i) => ({ s, i }))
		.sort((a, b) => seatUrgency(a.s) - seatUrgency(b.s) || a.i - b.i)
		.map((x) => x.s);
}

function seatIcon(s: SeatState): Seg {
	switch (s.status) {
		case "needs_you":
			return { t: "!", c: "warning", b: true };
		case "failed":
			return { t: "✗", c: "error", b: true };
		case "working":
			return { t: "●", c: "accent" };
		case "pending":
			return { t: "○", c: "dim" };
		default:
			return { t: "✓", c: "success" };
	}
}

function seatColor(s: SeatState): string {
	if (s.status === "needs_you" || s.status === "failed") return "warning";
	if (s.status === "working") return "text";
	if (s.status === "pending") return "dim";
	return "muted";
}

function seatElapsed(s: SeatState, now: number): string {
	if (!s.startedAt) return "–";
	return formatElapsed((s.endedAt ?? now) - s.startedAt);
}

// --- segment composition -------------------------------------------------------------

function segWidth(segs: Seg[]): number {
	return segs.reduce((n, s) => n + visibleWidth(s.t), 0);
}

function paint(theme: WidgetTheme, segs: Seg[]): string {
	return segs
		.map((s) => {
			if (!s.t) return "";
			let t = s.c ? theme.fg(s.c, s.t) : s.t;
			if (s.b) t = theme.bold(t);
			return t;
		})
		.join("");
}

/** Clip a segment list to `max` visible columns (plain-text clipping, then painted). */
function clipSegs(segs: Seg[], max: number): Seg[] {
	const out: Seg[] = [];
	let used = 0;
	for (const s of segs) {
		if (used >= max) break;
		const w = visibleWidth(s.t);
		if (used + w <= max) {
			out.push(s);
			used += w;
		} else {
			const room = max - used;
			const raw = room >= 2 ? truncateToWidth(s.t, room, "…") : truncateToWidth(s.t, room, "");
			const t = raw.replace(SGR_RE, ""); // segments are plain text; never carry truncate's resets
			out.push({ ...s, t });
			used += visibleWidth(t);
			break;
		}
	}
	return out;
}

/**
 * left … right, padded to exactly `width`. When both do not fit, the left side is clipped first
 * (keeping ≥ MIN_LEFT columns); the right side is dropped only when even that does not fit.
 */
const MIN_LEFT = 24;
function composeRow(row: Row, width: number): Seg[] {
	if (width <= 0) return [];
	const right = row.right ?? [];
	const lw = segWidth(row.left);
	const rw = segWidth(right);
	if (rw > 0 && lw + 2 + rw <= width) {
		return [...row.left, { t: " ".repeat(width - lw - rw) }, ...right];
	}
	if (rw > 0 && Math.min(lw, MIN_LEFT) + 2 + rw <= width) {
		const left = clipSegs(row.left, width - 2 - rw);
		return [...left, { t: " ".repeat(width - segWidth(left) - rw) }, ...right];
	}
	const left = clipSegs(row.left, width);
	const pad = width - segWidth(left);
	return pad > 0 ? [...left, { t: " ".repeat(pad) }] : left;
}

// --- model → rows ----------------------------------------------------------------------

function laneSeatStatus(l: LaneState): SeatStatus {
	switch (l.status) {
		case "running":
			return "working";
		case "verified":
			return "done";
		case "needs_you":
			return "needs_you";
		case "pending":
			return "pending";
		default:
			return "failed";
	}
}

/** parallel_lanes: one synthetic fork row per lane (model `lane:<id>` renders as the lane id). */
export function laneForkSeats(state: FactoryState): SeatState[] {
	return (state.laneStates ?? []).map((l) => {
		const b = state.seats.find((s) => s.lane === l.id && s.role === "builder");
		return {
			id: `lane-${l.id}`,
			role: "builder",
			label: l.id,
			model: `lane:${l.id}`,
			family: "unknown",
			status: laneSeatStatus(l),
			round: l.round,
			turn: b?.turn ?? 0,
			activity: l.phase,
			totalTokens: 0,
			cost: 0,
			epistemic: "",
			verdict: l.verdict,
			lane: l.id,
		};
	});
}

function upstreamLabel(state: FactoryState): { label: string; color: string } {
	const r = state.seats.find((s) => s.role === "recon");
	if (r && (r.status === "working" || r.status === "pending")) return { label: "● JIT Recon", color: "accent" };
	if (r && (r.status === "needs_you" || r.status === "failed")) return { label: "! JIT Recon", color: "warning" };
	if (state.mode === "parallel_lanes") {
		const lanes = state.laneStates ?? [];
		if (state.needsYouReason === "lane_owns_overlap" && lanes.every((l) => l.status === "pending")) return { label: "! Owns", color: "warning" };
		const done = lanes.filter((l) => l.status === "verified").length;
		return done === lanes.length && lanes.length > 0 ? { label: "✓ Disjoint", color: "success" } : { label: `● Disjoint ${done}/${lanes.length}`, color: "accent" };
	}
	if (state.mode === "council") {
		if (state.phase === "propose") return { label: "● Propose", color: "accent" };
		if (state.phase === "critique") return { label: "● Blind Rank", color: "accent" };
		if (state.phase === "synthesize") return { label: "● Synthesize", color: "accent" };
		return { label: "✓ Anon Rank", color: "success" };
	}
	if (state.mode === "review_only") return r ? { label: "✓ JIT Recon", color: "success" } : { label: "✓ Scope", color: "success" };
	const b = state.seats.find((s) => s.role === "builder");
	const g = state.seats.find((s) => s.role === "gate");
	if (b && (b.status === "working" || b.status === "pending")) return { label: `● Build${b.turn ? `·T${b.turn}` : ""}`, color: "accent" };
	if (b && (b.status === "needs_you" || b.status === "failed")) return { label: "! Build", color: "warning" };
	if (g && g.status === "working") return { label: "● Check", color: "accent" };
	if (g && (g.status === "needs_you" || g.status === "failed")) return { label: "! Check", color: "warning" };
	if (g && g.status === "done") return { label: "✓ Build+Check", color: "success" };
	return { label: "✓ Build", color: "success" };
}

function downstreamLabel(state: FactoryState): { label: string; color: string } {
	if (state.mode === "council" && state.needsYouReason === "council_clashes") return { label: "! Clashes", color: "warning" };
	if (state.mode === "parallel_lanes") {
		const st = state.seats.find((s) => s.lane === "staging");
		if (state.status === "verified") return { label: "✓ Integrated", color: "success" };
		if (state.status === "aborted") return { label: "✗ Aborted", color: "error" };
		if (state.status === "needs_you" || state.status === "failed") return { label: st?.status === "needs_you" ? "! Staging" : "! NEEDS YOU", color: "warning" };
		return st?.status === "working" ? { label: "● Staging", color: "accent" } : { label: "○ Staging", color: "dim" };
	}
	if (state.status === "needs_you" || state.status === "failed") return { label: "! NEEDS YOU", color: "warning" };
	if (state.status === "aborted") return { label: "✗ Aborted", color: "error" };
	if (state.status === "verified") {
		if (state.mode === "council") return { label: "✓ Consensus", color: "success" };
		return { label: `✓ ${state.verdict === "APPROVED_WITH_NOTES" ? "Approved+notes" : "Approved"}`, color: "success" };
	}
	return { label: state.mode === "council" ? "○ Synthesis" : "○ Verdict", color: "dim" };
}

function seatShortStat(s: SeatState): string {
	if (s.status === "working") return s.turn ? `T${s.turn}` : "…";
	if (s.status === "pending") return "queued";
	if (s.status === "needs_you" || s.status === "failed") return "!";
	if (s.verdict === "REQUEST_CHANGES") return "P0/P1";
	if (s.verdict === "APPROVED_WITH_NOTES") return "notes";
	return "ok";
}

function reviewerSeats(state: FactoryState): SeatState[] {
	if (state.mode === "parallel_lanes" && state.laneStates?.length) return laneForkSeats(state);
	const r = state.seats.filter((s) => s.role === "reviewer" || s.role === "council");
	return r.length ? r : state.seats;
}

function widgetModeLabel(state: FactoryState): string {
	if (state.mode === "council") return "council";
	if (state.mode === "review_only") return "review";
	if (state.mode === "parallel_lanes") return `lanes×${state.laneStates?.length ?? 0}[wt]`;
	return state.isolation === "worktree" ? "build⇄review[wt]" : "build⇄review";
}

function headerRow(state: FactoryState, now: number, view: "drawer" | "compact", withTitle: boolean): Row {
	const urgent = state.status === "needs_you" || state.status === "failed";
	const right: Seg[] = [
		{ t: `R${state.round}/${state.maxRepairs + 1}`, c: urgent ? "warning" : "muted", b: urgent },
		{ t: ` · ${formatElapsed((state.endedAt ?? now) - state.startedAt)} · Alt+W${view === "drawer" ? "▴" : "▾"}`, c: "dim" },
	];
	if (view === "drawer") right.push({ t: ` · ${INSPECT_HINT}`, c: "dim" });
	const left: Seg[] = [{ t: "Π ", c: urgent ? "warning" : state.status === "verified" ? "success" : "accent", b: true }];
	if (withTitle) {
		left.push({ t: widgetModeLabel(state), c: "text", b: true }, { t: ` ${state.runId}`, c: "dim" });
	}
	return { left, right };
}

type SeatDetail = "stat" | "name" | "icon" | "count" | "min";

function compactDagVariant(state: FactoryState, detail: SeatDetail): Seg[] {
	const up = upstreamLabel(state);
	const down = downstreamLabel(state);
	const loop = state.round >= 2;
	const upText = detail === "min" ? `[${up.label.split(" ")[0]}]` : `[${up.label}]`;
	const segs: Seg[] = [{ t: upText, c: up.color }, { t: loop ? "⇄┬▶[" : "─┬▶[", c: "accent" }];
	const seats = reviewerSeats(state);
	if (detail === "min") {
		const urgent = seats.some((s) => s.status === "needs_you" || s.status === "failed");
		segs.push({ t: `${seats.length}${urgent ? "!" : ""}`, c: urgent ? "warning" : "muted", b: urgent });
	} else if (detail === "count") {
		const working = seats.filter((s) => s.status === "working").length;
		const urgent = seats.filter((s) => s.status === "needs_you" || s.status === "failed").length;
		segs.push({ t: `${seats.length} seats${urgent ? ` ${urgent}!` : working ? ` ${working}●` : ""}`, c: urgent ? "warning" : "muted", b: urgent > 0 });
	} else {
		seats.forEach((s, i) => {
			if (i > 0 && detail !== "icon") segs.push({ t: "│", c: "dim" });
			const ic = seatIcon(s);
			segs.push({ t: ic.t, c: ic.c, b: ic.b });
			if (detail === "icon") return;
			const name = shortModel(s.model);
			segs.push({ t: detail === "stat" ? `${name}:${seatShortStat(s)}` : name, c: seatColor(s), b: s.status === "working" || s.status === "needs_you" });
		});
	}
	segs.push({ t: loop ? `]┴↺${state.round}▶` : "]┴▶", c: loop ? "warning" : "accent" });
	segs.push({ t: `[${down.label}]`, c: down.color, b: down.color === "warning" });
	return segs;
}

/**
 * Compact fork chain sized to `budget` columns: seat detail degrades (stat → name → icon → count) so the
 * `]┴▶[downstream]` tail is always kept rather than clipped away.
 */
function compactDagSegs(state: FactoryState, width: number, budget: number): Seg[] {
	const order: SeatDetail[] = width >= 96 ? ["stat", "name", "icon", "count", "min"] : ["name", "icon", "count", "min"];
	for (const d of order) {
		const v = compactDagVariant(state, d);
		if (segWidth(v) <= budget) return v;
	}
	return compactDagVariant(state, "min");
}

function boxDagRows(state: FactoryState, innerW: number): Row[] {
	const seats = reviewerSeats(state);
	const n = seats.length;
	const mid = Math.floor((n - 1) / 2);
	const up = upstreamLabel(state);
	const down = downstreamLabel(state);
	const upBox = `[${up.label}]`;
	const upW = visibleWidth(upBox);
	const labels = seats.map((s) => `${seatIcon(s).t} ${shortModel(s.model)} · ${seatShortStat(s)}`);
	const natural = Math.max(...labels.map((l) => visibleWidth(l)));
	const labelW = Math.max(10, Math.min(natural, 28, innerW - upW - 2 - 5 - 2 - 6 - visibleWidth(down.label) - 2));
	const rows: Row[] = [];
	seats.forEach((s, i) => {
		const isMid = i === mid;
		let fork = "──▶ ";
		let join = " ──▶ ";
		if (n > 1) {
			if (i === 0) fork = isMid ? "─┬─▶ " : " ╭─▶ ";
			else if (i === n - 1) fork = " ╰─▶ ";
			else fork = isMid ? "─┼─▶ " : " ├─▶ ";
			if (i === 0) join = isMid ? " ─┬─▶ " : " ─╮   ";
			else if (i === n - 1) join = " ─╯   ";
			else join = isMid ? " ─┼─▶ " : " ─┤   ";
		}
		const ic = seatIcon(s);
		const label = truncateToWidth(labels[i], labelW, "…", true);
		const left: Seg[] = [
			isMid ? { t: ` ${upBox} `, c: up.color, b: true } : { t: " ".repeat(upW + 2) },
			{ t: fork, c: "accent" },
			{ t: "[", c: "borderAccent" },
			{ t: label, c: seatColor(s), b: s.status === "working" || s.status === "needs_you" },
			{ t: "]", c: "borderAccent" },
			{ t: join, c: "accent" },
		];
		if (isMid) left.push({ t: `[${down.label}]`, c: down.color, b: true });
		rows.push({ left });
	});
	if (state.round >= 2) {
		const open = state.openFindings.length;
		const builder = state.seats.find((s) => s.role === "builder");
		const delta = state.prevReviewedSha ? `delta ${state.prevReviewedSha.slice(0, 7)}..HEAD · ` : "";
		const caption = `↺ repair loop R${state.round}/${state.maxRepairs + 1} (${delta}${open} open P0/P1 → Builder ${builder ? shortModel(builder.model) : "?"})`;
		rows.push({ left: [{ t: "   ╰── ", c: "warning" }, { t: caption, c: "warning", b: true }, { t: " ──╯", c: "warning" }] });
	}
	rows.push({ left: [{ t: ` ${"┄".repeat(Math.max(4, innerW - 2))}`, c: "dim" }] });
	return rows;
}

function seatRow(s: SeatState, now: number): Row {
	const ic = seatIcon(s);
	const urgent = s.status === "needs_you" || s.status === "failed";
	const ep = sanitize(s.epistemic);
	const epColor = urgent ? "warning" : /verified|clean|reported/.test(ep) ? "success" : "accent";
	const turn = s.role === "gate" || s.role === "recon" ? "" : ` T${s.turn}`;
	return {
		left: [
			{ t: `${ic.t} `, c: ic.c, b: ic.b },
			{ t: s.role === "builder" ? "Builder" : s.role === "gate" ? "Check" : s.role === "recon" ? "JIT Recon" : sanitize(s.label), c: urgent ? "warning" : "text", b: urgent },
			{ t: ` [${shortModel(s.model)}${turn}] `, c: "dim" },
			{ t: sanitize(s.activity), c: s.status === "working" ? "text" : "muted" },
		],
		right: [
			{ t: ep, c: epColor, b: urgent },
			{ t: ` · ${formatTokens(s.totalTokens)} · ${seatElapsed(s, now)}`, c: "dim" },
		],
	};
}

function bannerRow(state: FactoryState): Row | undefined {
	if (state.status !== "needs_you" && state.status !== "failed") return undefined;
	const msg = sanitize((state.message ?? "").split("\n")[0]);
	return {
		left: [
			{ t: "▲ ", c: "error", b: true },
			{ t: `NEEDS YOU${state.needsYouReason ? ` · ${state.needsYouReason}` : ""}${msg ? ` — ${msg}` : ""}`, c: "warning", b: true },
		],
		right: [{ t: "/factory status", c: "accent" }],
	};
}

// --- surface chrome --------------------------------------------------------------------

function ruleColor(state: FactoryState): string {
	if (state.status === "needs_you" || state.status === "failed") return "warning";
	if (state.status === "verified") return "success";
	return "borderMuted";
}

function railColor(state: FactoryState): string {
	if (state.status === "needs_you" || state.status === "failed") return "warning";
	if (state.status === "verified") return "success";
	return "accent";
}

function fit(line: string, width: number): string {
	return visibleWidth(line) <= width ? line : truncateToWidth(line, width, "");
}

export function renderFactoryWidget(state: FactoryState | undefined, width: number, theme: WidgetTheme, opts: WidgetRenderOptions = {}): string[] {
	if (!state || width <= 0) return [];
	const now = opts.now ?? Date.now();
	const surface: SurfaceMode = opts.surface ?? "topbar";
	const view: "drawer" | "compact" = opts.view === "compact" || width < DRAWER_MIN_WIDTH ? "compact" : "drawer";
	const framed = surface === "framed";
	const rail = surface === "rail" || surface === "topbar-rail";
	const prefix: Seg[] = framed ? [] : rail ? [{ t: "▍ ", c: railColor(state) }] : [{ t: " " }];
	const innerW = Math.max(1, framed ? width - 4 : width - segWidth(prefix) - 1);

	const rows: Row[] = [];
	if (view === "compact") {
		const h = headerRow(state, now, view, false);
		const lw = segWidth(h.left);
		const rw = segWidth(h.right ?? []);
		const minChain = segWidth(compactDagVariant(state, "min"));
		// Keep the right-hand status only if the smallest chain still fits beside it.
		const keepRight = lw + minChain + 2 + rw <= innerW;
		const budget = innerW - lw - (keepRight ? 2 + rw : 0);
		rows.push({ left: [...h.left, ...compactDagSegs(state, width, budget)], right: keepRight ? h.right : [] });
		const banner = bannerRow(state);
		if (banner) rows.push(banner);
	} else {
		if (!framed) rows.push(headerRow(state, now, view, true));
		rows.push(...boxDagRows(state, innerW));
		const banner = bannerRow(state);
		if (banner) rows.push(banner);
		for (const s of sortSeatsByUrgency(state.seats)) rows.push(seatRow(s, now));
	}

	const out: string[] = [];
	if (surface === "topbar" || surface === "topbar-rail") out.push(theme.fg(ruleColor(state), "─".repeat(width)));

	if (framed) {
		const rc = railColor(state);
		const title = ` Π factory · ${widgetModeLabel(state)} `;
		const info = ` R${state.round}/${state.maxRepairs + 1} · ${formatElapsed((state.endedAt ?? now) - state.startedAt)} `;
		const fill = width - 2 - visibleWidth(title) - visibleWidth(info);
		if (fill >= 1) out.push(paint(theme, [{ t: "╭", c: rc }, { t: title, c: "text", b: true }, { t: "─".repeat(fill), c: "borderMuted" }, { t: info, c: "muted" }, { t: "╮", c: rc }]));
		else out.push(paint(theme, [{ t: `╭${"─".repeat(Math.max(0, width - 2))}╮`, c: rc }]));
		for (const r of rows) {
			out.push(paint(theme, [{ t: "│ ", c: rc }, ...composeRow(r, innerW), { t: " │", c: rc }]));
		}
		out.push(paint(theme, [{ t: `╰${"─".repeat(Math.max(0, width - 2))}╯`, c: rc }]));
	} else {
		for (const r of rows) {
			const body = fit(paint(theme, [...prefix, ...composeRow(r, innerW), { t: " " }]), width);
			// Shaded: full resets (e.g. from truncation) would tear the strip, so rewrite them to a non-bg reset.
			out.push(surface === "shaded" ? theme.bg("toolPendingBg", body.replace(FULL_RESET_RE, NON_BG_SGR_RESET)) : body);
		}
	}

	out.push(""); // G1:spacer
	return out.map((l) => fit(l, width));
}
