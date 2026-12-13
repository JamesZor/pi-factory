/**
 * V1:box-swimlanes — container swimlane canvas for `/factory board`.
 *
 * Top-level containers (epics, or any root ticket that has children) render as boxes; nested sub-containers
 * (`E1 -> E1-01 -> E1-01a`) render as indented header cards inside their parent so no ticket ever disappears.
 * Leaf cards flow in dependency order (`[✓ E1-01]──▶[● E1-05]`), wrap (never clip) long keys, and unparented leaves
 * land in a standalone Backlog box. Every dynamic string passes through `sanitizeLine`; every line is clipped with
 * `truncateToWidth`, so `visibleWidth(line) <= width` always holds.
 */
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { sanitizeLine } from "../../sanitize.ts";
import type { InspectorTheme } from "../../ui/overlay.ts";
import { rollupParentStatuses } from "../store/dag.ts";
import type { ProjectSnapshot, TicketRecord, TicketStatus } from "../types.ts";

/** Text projection used by headless fallbacks. */
export function summarizeSwimlanes(tickets: readonly TicketRecord[]): string[] {
	return tickets.map(ticket => `${ticket.key} [${ticket.status}] ${ticket.title}`);
}

export type BoardStatusFilter = "all" | "ready" | "active" | "done";

export interface SwimlaneOptions {
	width: number;
	selectedKey?: string;
	/** Sprint id; `"backlog"` matches tickets without a sprint; undefined/"all" disables the filter. */
	sprintFilter?: string;
	statusFilter?: BoardStatusFilter;
	theme?: InspectorTheme;
}

export interface SwimlaneInline {
	/** Ticket whose card the block is inserted after (after its LAST wrapped line, inside the enclosing box). */
	key: string;
	/** Produce the block for the width actually available at the insertion point. */
	lines(width: number): string[];
}

export interface SwimlaneLayout {
	lines: string[];
	/** Inclusive line range of every rendered card/header (excluding inline blocks). */
	cards: Map<string, { start: number; end: number }>;
	/** Selectable ticket keys in display order. */
	keys: string[];
	/** Inclusive line range of the inserted inline block, if any. */
	inline?: { start: number; end: number };
}

const PLAIN_THEME: InspectorTheme = { fg: (_color, text) => text, bold: text => text };
const GLYPH: Record<TicketStatus, string> = { draft: "○", ready: "◇", in_progress: "●", review: "◐", needs_you: "!", done: "✓" };
const S = (value: unknown, max = 200): string => sanitizeLine(typeof value === "string" ? value : value === undefined ? "" : String(value), max);

export function statusGlyph(status: TicketStatus): string {
	return GLYPH[status] ?? "?";
}

/** Word-wrap `text` to `width` columns, hard-breaking words that are longer than a line (keys are never clipped). */
export function wrapWords(text: string, width: number): string[] {
	const w = Math.max(1, Math.floor(width) || 1);
	const lines: string[] = [];
	let cur = "";
	for (const word of text.split(" ")) {
		if (!word) continue;
		let rest = word;
		while (visibleWidth(rest) > w || (cur && visibleWidth(cur) + 1 + visibleWidth(rest) > w && w - visibleWidth(cur) - 1 >= 4 && visibleWidth(rest) > w - 4)) {
			// Fill the current line's spare room first so a leading glyph never sits alone above a wrapped key.
			const room = cur ? w - visibleWidth(cur) - 1 : w;
			if (cur && room < 4) {
				lines.push(cur);
				cur = "";
			}
			const limit = cur ? room : w;
			let head = "";
			const chars = Array.from(rest);
			let i = 0;
			while (i < chars.length && (i === 0 || visibleWidth(head + chars[i]) <= limit)) head += chars[i++];
			lines.push(cur ? `${cur} ${head}` : head);
			cur = "";
			rest = chars.slice(i).join("");
		}
		if (!rest) continue;
		if (!cur) cur = rest;
		else if (visibleWidth(cur) + 1 + visibleWidth(rest) <= w) cur += ` ${rest}`;
		else {
			lines.push(cur);
			cur = rest;
		}
	}
	if (cur) lines.push(cur);
	return lines.length ? lines : [""];
}

const padTo = (text: string, width: number): string => text + " ".repeat(Math.max(0, width - visibleWidth(text)));

// Forest -------------------------------------------------------------------------------

interface Node {
	t: TicketRecord;
	/** Rolled-up status for containers; own status for leaves. */
	status: TicketStatus;
	kids: Node[];
	total: number;
	done: number;
	hitl: number;
	panes: number;
	errs: number;
	visible: boolean;
}

const isContainer = (n: Node): boolean => n.kids.length > 0 || n.t.kind === "epic";

function buildForest(snapshot: ProjectSnapshot): { roots: Node[]; stray: Node[] } {
	const tickets = snapshot.tickets;
	const rolled = new Map(rollupParentStatuses(tickets).map(t => [t.key, t.status] as const));
	const byKey = new Map<string, TicketRecord>();
	for (const t of tickets) if (!byKey.has(t.key)) byKey.set(t.key, t);
	const quarantined = new Set(snapshot.errors.map(e => e.ticketKey).filter((k): k is string => k !== undefined));
	const kidsOf = new Map<string, TicketRecord[]>();
	const rootTickets: TicketRecord[] = [];
	for (const t of tickets) {
		if (t.parentKey !== undefined && t.parentKey !== t.key && byKey.has(t.parentKey)) {
			const list = kidsOf.get(t.parentKey) ?? [];
			list.push(t);
			kidsOf.set(t.parentKey, list);
		} else rootTickets.push(t);
	}
	const seen = new Set<string>();
	const make = (t: TicketRecord): Node => {
		seen.add(t.key);
		const kids = (kidsOf.get(t.key) ?? []).filter(k => !seen.has(k.key)).map(make);
		const leaf = kids.length === 0;
		return {
			t,
			status: leaf ? t.status : rolled.get(t.key) ?? t.status,
			kids,
			total: leaf ? (t.kind === "epic" ? 0 : 1) : kids.reduce((a, k) => a + k.total, 0),
			done: leaf ? (t.kind !== "epic" && t.status === "done" ? 1 : 0) : kids.reduce((a, k) => a + k.done, 0),
			hitl: (leaf && t.status === "needs_you" ? 1 : 0) + kids.reduce((a, k) => a + k.hitl, 0),
			panes: (t.activePaneId ? 1 : 0) + kids.reduce((a, k) => a + k.panes, 0),
			errs: (quarantined.has(t.key) ? 1 : 0) + kids.reduce((a, k) => a + k.errs, 0),
			visible: true,
		};
	};
	const roots = rootTickets.map(make);
	// Parent cycles are unreachable from any root: surface them flat instead of dropping them.
	const stray: Node[] = [];
	for (const t of tickets) {
		if (seen.has(t.key)) continue;
		seen.add(t.key);
		// Flat leaf built directly: recursing would swallow the other cycle members into `seen`.
		stray.push({
			t, status: t.status, kids: [], total: t.kind === "epic" ? 0 : 1, done: t.kind !== "epic" && t.status === "done" ? 1 : 0,
			hitl: t.status === "needs_you" ? 1 : 0, panes: t.activePaneId ? 1 : 0, errs: quarantined.has(t.key) ? 1 : 0, visible: true,
		});
	}
	return { roots, stray };
}

function matches(n: Node, sprint: string | undefined, status: BoardStatusFilter): boolean {
	const sprintOk = sprint === undefined || sprint === "all" || (sprint === "backlog" ? !n.t.sprint || n.t.sprint === "backlog" : n.t.sprint === sprint);
	const statusOk = status === "all" ||
		(status === "ready" ? n.status === "ready" : status === "done" ? n.status === "done" : n.status === "in_progress" || n.status === "needs_you" || n.status === "review");
	return sprintOk && statusOk;
}

function markVisible(n: Node, sprint: string | undefined, status: BoardStatusFilter): boolean {
	let any = false;
	for (const k of n.kids) if (markVisible(k, sprint, status)) any = true;
	n.visible = any || matches(n, sprint, status);
	return n.visible;
}

/** Stable topological order of sibling leaves by `blockedBy`; cyclic remainders keep their input order. */
function orderLeaves(nodes: Node[]): Node[] {
	const keys = new Set(nodes.map(n => n.t.key));
	const placed = new Set<string>();
	const out: Node[] = [];
	for (let progress = true; progress && out.length < nodes.length;) {
		progress = false;
		for (const n of nodes) {
			if (placed.has(n.t.key)) continue;
			if (n.t.blockedBy.every(b => !keys.has(b) || placed.has(b) || b === n.t.key)) {
				placed.add(n.t.key);
				out.push(n);
				progress = true;
			}
		}
	}
	for (const n of nodes) if (!placed.has(n.t.key)) out.push(n);
	return out;
}

// Blocks -------------------------------------------------------------------------------

interface Mark { key: string; start: number; end: number }
interface Block { lines: string[]; marks: Mark[]; inline?: { start: number; end: number } }
const emptyBlock = (): Block => ({ lines: [], marks: [] });

function push(dst: Block, src: Block, map?: (line: string) => string): void {
	const off = dst.lines.length;
	for (const l of src.lines) dst.lines.push(map ? map(l) : l);
	for (const m of src.marks) dst.marks.push({ key: m.key, start: m.start + off, end: m.end + off });
	if (src.inline) dst.inline = { start: src.inline.start + off, end: src.inline.end + off };
}

interface Ctx {
	theme: InspectorTheme;
	selectedKey?: string;
	inline?: SwimlaneInline;
	inlineDone: boolean;
}

function paneLabel(id: string | undefined): string {
	const p = S(id, 24);
	return p.startsWith("%") ? p : `%${p}`;
}

function badgeList(n: Node): string[] {
	const leaf = n.kids.length === 0;
	const out: string[] = [];
	if (n.hitl) out.push(leaf ? "! HITL" : `! HITL×${n.hitl}`);
	if (n.panes) out.push(leaf && n.t.activePaneId ? paneLabel(n.t.activePaneId) : `%pane×${n.panes}`);
	if (n.errs) out.push(leaf ? "⚠ err" : `⚠ err×${n.errs}`);
	return out;
}

const style = (c: Ctx, sel: boolean, text: string): string => (sel ? c.theme.fg("accent", c.theme.bold(text)) : text);

/** Insert the inline accordion block after a card that was just emitted ending at the block's last line. */
function maybeInline(out: Block, keys: string[], width: number, c: Ctx): void {
	if (!c.inline || c.inlineDone || !keys.includes(c.inline.key)) return;
	c.inlineDone = true;
	const w = Math.max(1, width - 4);
	const start = out.lines.length;
	for (const l of c.inline.lines(w)) out.lines.push(`  ┆ ${truncateToWidth(l, w, "")}`);
	if (out.lines.length > start) out.inline = { start, end: out.lines.length - 1 };
}

function headerText(n: Node, top: boolean, sel: boolean): string {
	const label = top ? `${n.t.kind === "epic" ? "Epic" : n.t.kind[0].toUpperCase() + n.t.kind.slice(1)} ` : "";
	const parts = [`${sel ? "▸" : ""}${statusGlyph(n.status)} ${label}${S(n.t.key)}: ${S(n.t.title, 60)}`, `${n.done}/${n.total}`, ...badgeList(n)];
	return parts.join("  ");
}

function flowBlock(nodes: Node[], w: number, c: Ctx): Block {
	const out = emptyBlock();
	let row = "";
	let rowKeys: string[] = [];
	let prev: string | undefined;
	const emitted = new Set<string>();
	const titleCap = w < 64 ? 10 : w < 90 ? 18 : 28;
	const flush = () => {
		if (!row) return;
		const start = out.lines.length;
		out.lines.push(row);
		for (const key of rowKeys) {
			out.marks.push({ key, start, end: start });
			emitted.add(key);
		}
		maybeInline(out, rowKeys, w, c);
		row = "";
		rowKeys = [];
		prev = undefined;
	};
	for (const n of nodes) {
		const key = n.t.key;
		const sel = key === c.selectedKey;
		const badges = badgeList(n);
		const title = S(n.t.title, titleCap);
		const text = `${sel ? "▸" : ""}${statusGlyph(n.status)} ${S(key)}${title ? ` ${title}` : ""}${badges.length ? ` ${badges.join(" ")}` : ""}`;
		const natural = `[${text}]`;
		if (visibleWidth(natural) <= w) {
			const dependsOnPrev = prev !== undefined && n.t.blockedBy.includes(prev);
			const conn = dependsOnPrev ? "──▶" : "  ";
			if (row && visibleWidth(row) + visibleWidth(conn) + visibleWidth(natural) <= w) {
				row += conn + style(c, sel, natural);
			} else {
				flush();
				const dependsOnEarlierRow = n.t.blockedBy.some((b) => emitted.has(b));
				const lead = dependsOnEarlierRow && visibleWidth(natural) + 3 <= w ? c.theme.fg("dim", "└─▶") : "";
				row = lead + style(c, sel, natural);
			}
			rowKeys.push(key);
			prev = key;
		} else {
			flush();
			const start = out.lines.length;
			for (const l of wrapWords(text, w - 2)) out.lines.push(style(c, sel, `[${padTo(l, w - 2)}]`));
			out.marks.push({ key, start, end: out.lines.length - 1 });
			emitted.add(key);
			maybeInline(out, [key], w, c);
		}
	}
	flush();
	return out;
}

function bodyBlock(node: Node, w: number, c: Ctx): Block {
	const out = emptyBlock();
	const kids = node.kids.filter(k => k.visible);
	push(out, flowBlock(orderLeaves(kids.filter(k => !isContainer(k))), w, c));
	for (const sub of kids.filter(isContainer)) {
		const sel = sub.t.key === c.selectedKey;
		const lines = wrapWords(headerText(sub, false, sel), w - 2);
		const start = out.lines.length;
		lines.forEach((l, i) => out.lines.push(style(c, sel, `${i === 0 ? "▾ " : "  "}${l}`)));
		out.marks.push({ key: sub.t.key, start, end: out.lines.length - 1 });
		maybeInline(out, [sub.t.key], w, c);
		const ind = w >= 24 ? 2 : 0;
		push(out, bodyBlock(sub, w - ind, c), l => " ".repeat(ind) + l);
	}
	return out;
}

function boxBlock(headerLines: string[], headerKey: string | undefined, body: Block, width: number, c: Ctx): Block {
	const out = emptyBlock();
	headerLines.forEach((l, i) => {
		if (i === 0) out.lines.push(`┌─ ${l} ${"─".repeat(Math.max(0, width - 5 - visibleWidth(l)))}┐`);
		else out.lines.push(`│  ${padTo(l, width - 5)} │`);
	});
	if (headerKey !== undefined) out.marks.push({ key: headerKey, start: 0, end: headerLines.length - 1 });
	const inner = emptyBlock();
	if (headerKey !== undefined) maybeInline(inner, [headerKey], width - 4, c);
	push(inner, body);
	push(out, inner, l => `│ ${padTo(l, width - 4)} │`);
	out.lines.push(`└${"─".repeat(Math.max(0, width - 2))}┘`);
	return out;
}

/** Full layout with line metadata, so callers can insert accordion blocks and scroll to cards. */
export function layoutBoxSwimlanes(snapshot: ProjectSnapshot, opts: SwimlaneOptions & { inline?: SwimlaneInline }): SwimlaneLayout {
	const width = Math.max(1, Math.floor(opts.width) || 1);
	const theme = opts.theme ?? PLAIN_THEME;
	const status = opts.statusFilter ?? "all";
	const { roots, stray } = buildForest(snapshot);
	for (const n of [...roots, ...stray]) markVisible(n, opts.sprintFilter, status);
	const c: Ctx = { theme, selectedKey: opts.selectedKey, inline: opts.inline, inlineDone: false };

	const total = Block_count(roots, stray);
	const all = emptyBlock();
	for (const lane of roots.filter(n => n.visible && isContainer(n))) {
		const sel = lane.t.key === c.selectedKey;
		const header = wrapWords(headerText(lane, true, sel), width - 5).map(l => style(c, sel, l));
		push(all, boxBlock(header, lane.t.key, bodyBlock(lane, width - 4, c), width, c));
	}
	const loose = [...roots.filter(n => n.visible && !isContainer(n)), ...stray.filter(n => n.visible)];
	if (loose.length) {
		const header = wrapWords(`Backlog (${loose.length})`, width - 5);
		push(all, boxBlock(header, undefined, flowBlock(orderLeaves(loose), width - 4, c), width, c));
	}
	let lines = all.lines;
	if (!lines.length) lines = [total === 0 ? "(no tickets)" : "(no tickets match the current filter)"];
	const cards = new Map<string, { start: number; end: number }>();
	const keys: string[] = [];
	for (const m of all.marks) {
		if (cards.has(m.key)) continue;
		cards.set(m.key, { start: m.start, end: m.end });
		keys.push(m.key);
	}
	return { lines: lines.map(l => truncateToWidth(l, width, "")), cards, keys, inline: all.inline };
}

function Block_count(roots: Node[], stray: Node[]): number {
	const count = (n: Node): number => 1 + n.kids.reduce((a, k) => a + count(k), 0);
	return [...roots, ...stray].reduce((a, n) => a + count(n), 0);
}

/** Render the V1 box-swimlane canvas. Every returned line satisfies `visibleWidth(line) <= opts.width`. */
export function renderBoxSwimlanes(snapshot: ProjectSnapshot, opts: SwimlaneOptions): string[] {
	return layoutBoxSwimlanes(snapshot, opts).lines;
}
