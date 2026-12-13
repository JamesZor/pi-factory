/**
 * V2:split-accordion — project board overlay (`/factory board [--sprint <id>] [<ticketKey>]`).
 *
 * >= 86 columns: V1:box-swimlanes canvas on the left, selected ticket detail on the right.
 * <  86 columns: stacked swimlanes; the selected ticket's detail opens as an inline accordion block inserted AFTER
 * the complete (wrapped) card, inside its enclosing box.
 *
 * Every dynamic string passes through `sanitizeLine`/`sanitizeText`; every line is clipped with `truncateToWidth`.
 * Brief files are read with strict confinement to the repo root (no symlinks, regular files only, bounded size,
 * non-blocking open) so a hostile `briefPath` can never freeze the overlay.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, isKeyRepeat, matchesKey, parseKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { sanitizeLine, sanitizeText } from "../../sanitize.ts";
import { withUiLock } from "../../ui/launcher.ts";
import { frameModalOverlay, OVERLAY_OPTIONS, SPLIT_MIN_WIDTH, type InspectorTheme } from "../../ui/overlay.ts";
import type { FlowManager } from "../flow/index.ts";
import { eligibleReadyTickets } from "../store/dag.ts";
import type { ProjectSnapshot, TicketRecord } from "../types.ts";
import { layoutBoxSwimlanes, statusGlyph, summarizeSwimlanes, wrapWords, type BoardStatusFilter } from "./swimlanes.ts";

export const BRIEF_MAX_BYTES = 64 * 1024;
const USAGE = "Usage: /factory board [--sprint <id>] [<ticketKey>]";
const PLAIN_THEME: InspectorTheme = { fg: (_color, text) => text, bold: text => text };
const DEFAULT_MAX_LINES = 24;
const STATUS_CYCLE: readonly BoardStatusFilter[] = ["all", "ready", "active", "done"];

const S = (value: unknown, max = 400): string => sanitizeLine(typeof value === "string" ? value : value === undefined ? "" : String(value), max);
const padTo = (text: string, width: number): string => text + " ".repeat(Math.max(0, width - visibleWidth(text)));

// Safe brief reading -------------------------------------------------------------------

export type BriefResult = { ok: true; text: string } | { ok: false; reason: string };

/**
 * Read a ticket brief confined strictly inside `repoRoot`: every component below the root is lstat-checked
 * (no symlinks, ancestors are directories, target is a regular file), size is bounded, and the file is opened
 * O_NOFOLLOW|O_NONBLOCK and re-verified via fstat. NEVER uses readFileSync.
 */
export function readBriefSafely(repoRoot: string, briefPath: string | undefined): BriefResult {
	if (!briefPath) return { ok: false, reason: "no brief path" };
	if (briefPath.includes("\0")) return { ok: false, reason: "unsafe brief path" };
	const root = resolve(repoRoot);
	const target = resolve(root, briefPath);
	const rel = relative(root, target);
	if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return { ok: false, reason: "brief path escapes the repository" };
	const parts = rel.split(sep);
	let cur = root;
	let stat: ReturnType<typeof lstatSync> | undefined;
	try {
		for (let i = 0; i < parts.length; i++) {
			cur = join(cur, parts[i]);
			stat = lstatSync(cur);
			if (stat.isSymbolicLink()) return { ok: false, reason: "brief path contains a symlink" };
			if (i < parts.length - 1 && !stat.isDirectory()) return { ok: false, reason: "brief path ancestor is not a directory" };
		}
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		return { ok: false, reason: code === "ENOENT" ? "brief file not found" : "brief file unreadable" };
	}
	if (!stat || !stat.isFile()) return { ok: false, reason: "brief is not a regular file" };
	if (stat.size > BRIEF_MAX_BYTES) return { ok: false, reason: `brief too large (${stat.size} bytes > ${BRIEF_MAX_BYTES})` };
	let fd: number | undefined;
	try {
		fd = openSync(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		const fst = fstatSync(fd);
		if (!fst.isFile() || fst.ino !== stat.ino || fst.dev !== stat.dev) return { ok: false, reason: "brief changed while opening" };
		if (fst.size > BRIEF_MAX_BYTES) return { ok: false, reason: "brief too large" };
		const buffer = Buffer.alloc(Math.min(fst.size, BRIEF_MAX_BYTES));
		let got = 0;
		while (got < buffer.length) {
			const n = readSync(fd, buffer, got, buffer.length - got, got);
			if (n <= 0) break;
			got += n;
		}
		return { ok: true, text: buffer.subarray(0, got).toString("utf8") };
	} catch {
		return { ok: false, reason: "brief file unreadable" };
	} finally {
		if (fd !== undefined) {
			try { closeSync(fd); } catch { /* nothing useful to do */ }
		}
	}
}

// Detail -------------------------------------------------------------------------------

function whyStatus(snapshot: ProjectSnapshot, t: TicketRecord, eligible: Set<string>): string {
	const errs = snapshot.errors.filter(e => e.ticketKey === t.key);
	if (errs.length) return `quarantined: ${errs.map(e => `${S(e.code, 40)} ${S(e.message, 120)}`).join("; ")}`;
	if (snapshot.tickets.some(c => c.parentKey === t.key)) return "container: status rolled up from children";
	if (t.status === "ready") {
		if (eligible.has(t.key)) return "eligible: ready, all blockers done";
		const byKey = new Map(snapshot.tickets.map(x => [x.key, x]));
		const open = t.blockedBy.filter(k => byKey.get(k)?.status !== "done");
		return open.length ? `blocked: waiting on ${open.map(k => S(k, 80)).join(", ")}` : "blocked: an ancestor container is not unblocked";
	}
	if (t.status === "needs_you") return "waiting for a human (HITL)";
	if (t.status === "done") return "complete";
	return "";
}

/** Detail lines for one ticket (full keys wrap, never truncate). `brief` is appended as a scrollable preview. */
export function ticketDetailLines(snapshot: ProjectSnapshot, ticket: TicketRecord, width: number, theme: InspectorTheme, brief?: BriefResult): string[] {
	const w = Math.max(1, Math.floor(width) || 1);
	const t = theme;
	const out: string[] = [];
	const eligible = new Set(eligibleReadyTickets(snapshot).map(x => x.key));
	const byKey = new Map(snapshot.tickets.map(x => [x.key, x]));
	const field = (label: string, value: string | undefined) => {
		if (value) out.push(...wrapWords(`${label}: ${value}`, w));
	};
	const list = (label: string, items: string[]) => {
		if (!items.length) return field(label, "none");
		out.push(...wrapWords(`${label} (${items.length}):`, w));
		for (const item of items) out.push(...wrapWords(item, Math.max(1, w - 2)).map((l, i) => `${i === 0 ? "• " : "  "}${l}`));
	};
	out.push(...wrapWords(`${S(ticket.key)} — ${S(ticket.title, 300)}`, w).map(l => t.bold(l)));
	field("Key", S(ticket.key));
	field("Title", S(ticket.title, 300));
	field("Kind", S(ticket.kind, 20));
	const reason = whyStatus(snapshot, ticket, eligible);
	field("Status", `${statusGlyph(ticket.status)} ${S(ticket.status, 20)}${reason ? ` (${reason})` : ""}`);
	field("Sprint", ticket.sprint ? S(ticket.sprint, 80) : "backlog");
	const kids = snapshot.tickets.filter(c => c.parentKey === ticket.key).length;
	field("Parent", ticket.parentKey ? S(ticket.parentKey, 120) : "none");
	field("Children", String(kids));
	list("Blocked by", ticket.blockedBy.map(k => `${S(k, 120)} [${byKey.get(k) ? S(byKey.get(k)!.status, 20) : "missing"}]`));
	list("Blocks", snapshot.tickets.filter(x => x.blockedBy.includes(ticket.key)).map(x => `${S(x.key, 120)} [${S(x.status, 20)}]`));
	list("Owns", ticket.owns.map(o => S(o, 200)));
	field("Pane", S(ticket.activePaneId, 80));
	field("Flow", S(ticket.assignedFlowId, 120));
	field("Published commit", S(ticket.publishedCommit, 80));
	if (ticket.lastError) out.push(...wrapWords(`Last error: ${S(ticket.lastError, 600)}`, w).map(l => t.fg("warning", l)));
	out.push("");
	out.push(t.fg("dim", "— Brief —"));
	if (!brief) out.push(t.fg("dim", "(brief not loaded)"));
	else if (!brief.ok) out.push(t.fg("warning", `(${S(brief.reason, 120)})`));
	else {
		const text = sanitizeText(brief.text).split("\n");
		if (!text.some(l => l.trim())) out.push(t.fg("dim", "(empty brief)"));
		for (const raw of text) {
			const line = sanitizeLine(raw);
			if (!line) out.push("");
			else out.push(...wrapWords(line, w));
		}
	}
	return out;
}

// Layout -------------------------------------------------------------------------------

export interface BoardState {
	selectedKey?: string;
	/** "all", "backlog", or a sprint id. */
	sprint: string;
	status: BoardStatusFilter;
	/** First visible detail line (clamped on render). */
	scroll: number;
	message?: string;
}

export interface BoardRenderOptions {
	theme?: InspectorTheme;
	maxLines?: number;
	readBrief?: (ticket: TicketRecord) => BriefResult | undefined;
}

interface Laid {
	lines: string[];
	selectedKey?: string;
	scroll: number;
	page: number;
	keys: string[];
}

function footerHints(width: number): string {
	const hints = [
		{ text: "j/k select", rank: 1 }, { text: "s sprint", rank: 3 }, { text: "f status", rank: 3 },
		{ text: "[/] PgUp/PgDn scroll", rank: 2 }, { text: "r reload", rank: 4 }, { text: "q close", rank: 0 },
	];
	const keep = new Set(hints);
	const joined = () => hints.filter(h => keep.has(h)).map(h => h.text).join(" · ");
	for (const h of [...hints].sort((a, b) => b.rank - a.rank)) {
		if (joined().length <= width) break;
		keep.delete(h);
	}
	return joined();
}

function layout(snapshot: ProjectSnapshot, state: BoardState, width: number, opts: BoardRenderOptions): Laid {
	const t = opts.theme ?? PLAIN_THEME;
	const w = Math.max(1, Math.floor(width) || 1);
	const H = opts.maxLines === undefined || !Number.isFinite(opts.maxLines) ? DEFAULT_MAX_LINES : Math.max(1, Math.floor(opts.maxLines));
	const filters = { sprintFilter: state.sprint, statusFilter: state.status };
	const keys = layoutBoxSwimlanes(snapshot, { width: 80, ...filters }).keys;
	const selectedKey = state.selectedKey !== undefined && keys.includes(state.selectedKey) ? state.selectedKey : keys[0];
	const ticket = selectedKey === undefined ? undefined : snapshot.tickets.find(x => x.key === selectedKey);

	let showHeader = H >= 6;
	let showFilters = H >= 8;
	let showFooter = true;
	let showMessage = Boolean(state.message);
	const chrome = () => (showHeader ? 1 : 0) + (showFilters ? 1 : 0) + (showFooter ? 1 : 0) + (showMessage ? 1 : 0);
	if (H - chrome() < 1) showFilters = false;
	if (H - chrome() < 1) showHeader = false;
	if (H - chrome() < 1) showFooter = false;
	if (H - chrome() < 1) showMessage = false;
	const body = Math.max(1, H - chrome());

	const brief = ticket ? opts.readBrief?.(ticket) : undefined;
	const clampScroll = (len: number, window: number) => Math.min(Math.max(0, Math.floor(state.scroll) || 0), Math.max(0, len - window));
	const indicator = (from: number, shown: number, total: number) => t.fg("dim", `↕ ${from + 1}-${from + shown} of ${total} · [ ] PgUp/PgDn`);
	const bodyLines: string[] = [];
	let scroll = 0;
	let page = 1;

	if (w >= SPLIT_MIN_WIDTH) {
		const leftW = Math.min(64, Math.max(40, Math.floor(w * 0.5)));
		const rightW = Math.max(1, w - leftW - 3);
		const left = layoutBoxSwimlanes(snapshot, { width: leftW, selectedKey, theme: t, ...filters });
		const detail = ticket ? ticketDetailLines(snapshot, ticket, rightW, t, brief) : [t.fg("dim", "No ticket selected.")];
		const overflow = detail.length > body;
		const dw = overflow ? Math.max(1, body - 1) : body;
		scroll = clampScroll(detail.length, dw);
		page = Math.max(1, dw - 1);
		const shown = Math.min(dw, detail.length - scroll);
		const card = selectedKey === undefined ? undefined : left.cards.get(selectedKey);
		let start = 0;
		if (left.lines.length > body) {
			start = card ? Math.max(0, Math.min(card.start - Math.floor((body - (card.end - card.start + 1)) / 2), left.lines.length - body)) : 0;
			if (card && start + body <= card.start) start = card.start;
		}
		const leftWin = left.lines.slice(start, start + body);
		const height = Math.min(body, Math.max(leftWin.length, shown + (overflow ? 1 : 0)));
		for (let i = 0; i < height; i++) {
			const right = i < dw ? detail[scroll + i] ?? "" : overflow && i === dw ? indicator(scroll, shown, detail.length) : "";
			bodyLines.push(`${padTo(leftWin[i] ?? "", leftW)} ${t.fg("dim", "│")} ${right}`);
		}
	} else {
		const make = (inline?: (width: number) => string[]) => layoutBoxSwimlanes(snapshot, {
			width: w, selectedKey, theme: t, ...filters,
			inline: selectedKey !== undefined && inline ? { key: selectedKey, lines: inline } : undefined,
		});
		let at = Math.max(1, w - 4);
		const probe = make(width => { at = width; return []; });
		const card = selectedKey === undefined ? undefined : probe.cards.get(selectedKey);
		if (!ticket || !card) {
			bodyLines.push(...probe.lines.slice(0, body));
		} else {
			const detail = ticketDetailLines(snapshot, ticket, at, t, brief);
			const cardH = card.end - card.start + 1;
			// Fit everything when it can; otherwise window the detail and leave room for the card + indicator.
			const fitsAll = probe.lines.length + detail.length <= body;
			const overflow = !fitsAll && detail.length > Math.max(1, body - cardH);
			const dw = overflow ? Math.max(1, body - cardH - 1) : detail.length;
			scroll = clampScroll(detail.length, dw);
			page = Math.max(1, dw - 1);
			const shown = Math.min(dw, detail.length - scroll);
			const block = detail.slice(scroll, scroll + shown);
			if (overflow) block.push(indicator(scroll, shown, detail.length));
			const laid = make(() => block);
			const inl = laid.inline;
			let start = 0;
			if (laid.lines.length > body) {
				const blockEnd = inl ? inl.end : card.end;
				const lo = Math.max(0, blockEnd + 1 - body);
				const hi = Math.max(lo, Math.min(card.start, laid.lines.length - body));
				start = Math.min(hi, Math.max(lo, card.start - Math.floor(Math.max(0, body - cardH - block.length) / 2)));
			}
			bodyLines.push(...laid.lines.slice(start, start + body));
		}
	}

	const lines: string[] = [];
	const total = snapshot.tickets.length;
	if (showHeader) lines.push(`${t.fg("accent", "Π factory board")} ${t.fg("dim", `· ${total} ticket${total === 1 ? "" : "s"} · ${S(snapshot.config.preset, 20)}`)}`);
	if (showFilters) lines.push(t.fg("dim", `sprint: ${S(state.sprint, 60)} · status: ${state.status} · ${keys.length} shown${snapshot.errors.length ? ` · ⚠ ${snapshot.errors.length} quarantined` : ""}`));
	lines.push(...bodyLines.slice(0, body));
	if (showMessage && state.message) lines.push(t.fg("warning", S(state.message, 300)));
	if (showFooter) lines.push(t.fg("dim", footerHints(w)));
	return { lines: lines.slice(0, H).map(l => truncateToWidth(l, w, "…")), selectedKey, scroll, page, keys };
}

/** Pure render of the board for one snapshot/state at `width` columns (never exceeds `maxLines` lines when given). */
export function renderProjectBoard(snapshot: ProjectSnapshot, state: BoardState, width: number, opts: BoardRenderOptions = {}): string[] {
	return layout(snapshot, state, width, opts).lines;
}

// Interactive component ----------------------------------------------------------------

export interface BoardDeps {
	getSnapshot(): ProjectSnapshot;
	readBrief(ticket: TicketRecord): BriefResult;
	getMaxLines?(): number | undefined;
}

const EMPTY_SNAPSHOT: ProjectSnapshot = {
	config: { version: 1, preset: "git-hybrid", createdAt: "" },
	tickets: [], sprints: [], findings: [], decisions: [], approvedSpecs: {}, errors: [], lamportClock: 0,
};

export class ProjectBoardView {
	readonly state: BoardState;
	private snapshot?: ProjectSnapshot;
	private lastGood?: ProjectSnapshot;
	private loadError?: string;
	private briefs = new Map<string, BriefResult>();
	private cache?: { width: number; maxLines?: number; lines: string[] };
	private lastWidth = 80;
	private page = 8;
	private readonly deps: BoardDeps;
	private readonly theme: InspectorTheme;
	private readonly close: () => void;

	constructor(deps: BoardDeps, theme: InspectorTheme, close: () => void, init: { sprint?: string; ticketKey?: string } = {}) {
		this.deps = deps;
		this.theme = theme;
		this.close = close;
		this.state = { selectedKey: init.ticketKey, sprint: init.sprint ?? "all", status: "all", scroll: 0 };
	}

	invalidate(): void {
		this.cache = undefined;
	}

	refresh(): void {
		this.snapshot = undefined;
		this.briefs.clear();
		this.invalidate();
	}

	get error(): string | undefined {
		return this.loadError;
	}

	private data(): ProjectSnapshot {
		if (!this.snapshot) {
			try {
				this.snapshot = this.deps.getSnapshot();
				this.lastGood = this.snapshot;
				this.loadError = undefined;
			} catch (error) {
				this.loadError = S(error instanceof Error ? error.message : String(error), 200) || "unknown error";
				return this.lastGood ?? EMPTY_SNAPSHOT;
			}
		}
		return this.snapshot;
	}

	private viewport(): number | undefined {
		try {
			return this.deps.getMaxLines?.();
		} catch {
			return undefined;
		}
	}

	private readBrief = (ticket: TicketRecord): BriefResult => {
		const hit = this.briefs.get(ticket.key);
		if (hit) return hit;
		let result: BriefResult;
		try {
			result = this.deps.readBrief(ticket);
		} catch {
			result = { ok: false, reason: "brief file unreadable" };
		}
		this.briefs.set(ticket.key, result);
		return result;
	};

	private lay(width: number): Laid {
		const snapshot = this.data();
		const state = this.loadError ? { ...this.state, message: `Board store unavailable: ${this.loadError} · r retry` } : this.state;
		const laid = layout(snapshot, state, width, { theme: this.theme, maxLines: this.viewport(), readBrief: this.readBrief });
		this.state.selectedKey = laid.selectedKey;
		this.state.scroll = laid.scroll;
		this.page = laid.page;
		return laid;
	}

	render(width: number): string[] {
		const maxLines = this.viewport();
		if (this.cache && this.cache.width === width && this.cache.maxLines === maxLines) return this.cache.lines;
		this.lastWidth = width;
		try {
			const laid = this.lay(width);
			this.cache = { width, maxLines, lines: laid.lines };
			return laid.lines;
		} catch (error) {
			return [truncateToWidth(`Board render failed: ${S(error instanceof Error ? error.message : String(error), 200)}`, Math.max(1, width), "…")];
		}
	}

	private sprintOptions(): string[] {
		const snap = this.data();
		const ids = new Set<string>(snap.sprints.map(s => s.id));
		for (const t of snap.tickets) if (t.sprint && t.sprint !== "backlog") ids.add(t.sprint);
		if (this.state.sprint !== "all" && this.state.sprint !== "backlog") ids.add(this.state.sprint);
		return ["all", "backlog", ...[...ids].sort()];
	}

	handleInput(data: string): void {
		try {
			this.handleKey(data);
		} catch (error) {
			this.state.message = `Board error: ${S(error instanceof Error ? error.message : String(error), 200)}`;
		}
		this.invalidate();
	}

	private handleKey(data: string): void {
		if (isKeyRelease(data)) return;
		const repeat = isKeyRepeat(data);
		const parsed = parseKey(data);
		const is = (...ids: Parameters<typeof matchesKey>[1][]) => ids.some(id => parsed === id || matchesKey(data, id));
		const keys = layout(this.data(), this.state, 80, {}).keys;
		const move = (delta: number) => {
			if (!keys.length) return;
			const at = Math.max(0, keys.indexOf(this.state.selectedKey ?? keys[0]));
			this.state.selectedKey = keys[(at + delta + keys.length) % keys.length];
			this.state.scroll = 0;
			this.state.message = undefined;
		};
		if (is("down", "j")) move(1);
		else if (is("up", "k")) move(-1);
		else if (is("pageDown") || data === "]" || is("]")) {
			this.state.scroll += this.page;
			this.lay(this.lastWidth);
		} else if (is("pageUp") || data === "[" || is("[")) {
			this.state.scroll = Math.max(0, this.state.scroll - this.page);
			this.lay(this.lastWidth);
		} else if (repeat) return;
		else if (is("escape", "q")) this.close();
		else if (is("s")) {
			const opts = this.sprintOptions();
			this.state.sprint = opts[(Math.max(0, opts.indexOf(this.state.sprint)) + 1) % opts.length];
			this.state.scroll = 0;
		} else if (is("f")) {
			this.state.status = STATUS_CYCLE[(STATUS_CYCLE.indexOf(this.state.status) + 1) % STATUS_CYCLE.length];
			this.state.scroll = 0;
		} else if (is("r")) {
			this.refresh();
			this.state.message = undefined;
		}
	}
}

// Slash command ------------------------------------------------------------------------

export function parseBoardArgs(args: string): { sprint?: string; ticketKey?: string } {
	const tokens = args.trim().split(/\s+/).filter(Boolean);
	let sprint: string | undefined;
	let ticketKey: string | undefined;
	for (let i = 0; i < tokens.length; i++) {
		const tok = tokens[i];
		if (tok.startsWith("--")) {
			const inline = /^--sprint=(.+)$/.exec(tok);
			if (inline) sprint = inline[1];
			else if (tok === "--sprint" && tokens[i + 1] !== undefined && !tokens[i + 1].startsWith("-")) sprint = tokens[++i];
			else throw new Error(tok === "--sprint" || tok.startsWith("--sprint=") ? USAGE : `Unknown flag ${S(tok, 60)}. ${USAGE}`);
		} else if (tok.startsWith("-")) throw new Error(`Unknown flag ${S(tok, 60)}. ${USAGE}`);
		else if (ticketKey === undefined) ticketKey = tok;
		else throw new Error(USAGE);
	}
	return { sprint, ticketKey };
}

function summary(snapshot: ProjectSnapshot, sprint: string | undefined, ticketKey: string | undefined): string {
	const tickets = snapshot.tickets.filter(t => sprint === undefined || sprint === "all" || (sprint === "backlog" ? !t.sprint : t.sprint === sprint));
	const done = tickets.filter(t => t.status === "done").length;
	const lines = [`Factory board${sprint ? ` (sprint ${S(sprint, 60)})` : ""}: ${tickets.length} ticket(s), ${done} done${snapshot.errors.length ? `, ${snapshot.errors.length} quarantined` : ""}.`];
	if (!tickets.length) lines.push("Factory board: no tickets.");
	lines.push(...summarizeSwimlanes(tickets).slice(0, 40).map(l => `  ${S(l, 200)}`));
	if (tickets.length > 40) lines.push(`  … ${tickets.length - 40} more`);
	const picked = ticketKey ? snapshot.tickets.find(t => t.key === ticketKey) : undefined;
	if (picked) lines.push("", ...ticketDetailLines(snapshot, picked, 100, PLAIN_THEME));
	return sanitizeText(lines.join("\n"));
}

export async function openBoard(manager: FlowManager, args: string, ctx: ExtensionContext): Promise<void> {
	const { sprint, ticketKey } = parseBoardArgs(args);
	const first = manager.store.loadSnapshot();
	if (ticketKey !== undefined && !first.tickets.some(t => t.key === ticketKey)) throw new Error(`Ticket ${S(ticketKey, 80)} not found`);
	if (!ctx.hasUI || typeof ctx.ui.custom !== "function") {
		ctx.ui.notify(summary(first, sprint, ticketKey), "info");
		return;
	}
	await withUiLock(async () => {
		await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
			let closed = false;
			const finish = () => {
				if (closed) return;
				closed = true;
				done(undefined);
			};
			const outerMaxRows = () => {
				const rows = (tui as { terminal?: { rows?: number } }).terminal?.rows;
				return typeof rows === "number" && rows > 0 ? Math.max(1, Math.min(Math.floor(rows * 0.85), rows - 2)) : undefined;
			};
			const view = new ProjectBoardView({
				getSnapshot: () => manager.store.loadSnapshot(),
				readBrief: ticket => readBriefSafely(manager.repoRoot, ticket.briefPath),
				getMaxLines: () => {
					const max = outerMaxRows();
					return max !== undefined && max >= 6 ? max - 2 : max;
				},
			}, theme, finish, { sprint, ticketKey });
			return {
				render: (w: number) => frameModalOverlay((iw) => view.render(iw), w, theme, outerMaxRows()),
				invalidate: () => view.invalidate(),
				handleInput: (data: string) => {
					view.handleInput(data);
					tui.requestRender();
				},
			};
		}, { overlay: true, overlayOptions: OVERLAY_OPTIONS });
	});
}
