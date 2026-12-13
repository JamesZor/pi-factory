/**
 * V7:tri-ledger — Controlled Memory Overlay (`/factory memory`).
 *
 * Three ledgers over the project snapshot:
 *   [1] Provisional Inbox   — agent proposals awaiting a human (`y` settle · `x` reject · `e` edit)
 *   [2] Settled Decisions   — immutable ADRs, rejected history, supersession chain
 *   [3] Evidence Findings   — verified claims with commit + evidence
 *
 * >= 86 columns: master list + right detail pane. < 86 columns: stacked accordion (selected row expands).
 * Every dynamic string passes through `sanitizeLine`/`sanitizeText`; every line is clipped with `truncateToWidth`.
 *
 * Settlement is HUMAN-ONLY: it is reachable solely from raw key handling in the overlay or the explicit
 * `/factory memory settle|reject` slash commands, always with `settledBy: "human"`. Never expose it as an agent tool.
 */
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, isKeyRepeat, matchesKey, parseKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { sanitizeLine, sanitizeText } from "../../sanitize.ts";
import { frameModalOverlay, OVERLAY_OPTIONS, SPLIT_MIN_WIDTH, type InspectorTheme } from "../../ui/overlay.ts";
import { withUiLock } from "../../ui/launcher.ts";
import type { FlowManager } from "../flow/index.ts";
import { renderDecisionsMarkdown, renderFindingsMarkdown, renderStateMarkdown } from "../memory/render.ts";
import type { DecisionRecord, FindingRecord, LockHandle, ProjectSnapshot, SettleDecisionAction } from "../types.ts";

export type TriLedgerTab = 1 | 2 | 3;

export interface TriLedgerState {
	tab: TriLedgerTab;
	/** Index into the active tab's row list (clamped on render). */
	selected: number;
	/** First visible detail line (clamped on render). */
	scroll?: number;
	/** Transient status message shown above the footer. */
	message?: string;
}

const TAB_NAMES = ["Provisional Inbox", "Settled Decisions", "Evidence Findings"] as const;
const TAB_SHORT = ["Inbox", "Decisions", "Findings"] as const;
const PLAIN_THEME: InspectorTheme = { fg: (_color, text) => text, bold: text => text };

type LedgerRow = { kind: "decision"; decision: DecisionRecord } | { kind: "finding"; finding: FindingRecord };

const S = (value: unknown, max = 400): string => sanitizeLine(typeof value === "string" ? value : value === undefined ? "" : String(value), max);
const byNewest = (a: { date: string; createdAt: string; id: string }, b: { date: string; createdAt: string; id: string }): number =>
	b.date.localeCompare(a.date) || b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id);

/** Rows for one ledger tab, in stable display order. */
export function ledgerRows(snapshot: ProjectSnapshot, tab: TriLedgerTab): LedgerRow[] {
	if (tab === 3) return [...snapshot.findings].sort(byNewest).map(finding => ({ kind: "finding" as const, finding }));
	const wanted = (d: DecisionRecord) => (tab === 1 ? d.status === "provisional" : d.status !== "provisional");
	// Settled ADRs first, rejected history after; newest first within each group.
	const rank = (d: DecisionRecord) => (d.status === "rejected" ? 1 : 0);
	return snapshot.decisions.filter(wanted).sort((a, b) => rank(a) - rank(b) || byNewest(a, b))
		.map(decision => ({ kind: "decision" as const, decision }));
}

function idByIndex(snapshot: ProjectSnapshot): Map<string, DecisionRecord> {
	return new Map(snapshot.decisions.map(d => [d.id, d]));
}

function rowLabel(row: LedgerRow, tab: TriLedgerTab): string {
	if (row.kind === "finding") {
		const f = row.finding;
		return `${S(f.date).slice(0, 10)} ${S(f.commitSha).slice(0, 7)} [${S(f.verifiedBy.kind, 10)}] ${S(f.claim, 160)}`;
	}
	const d = row.decision;
	if (tab === 1) return `${S(d.date).slice(0, 10)} ${S(d.title, 160)}`;
	const badges = [
		d.status === "rejected" ? "[REJECTED]" : "",
		d.supersedesId ? "[supersedes]" : "",
		d.supersededById ? "[superseded]" : "",
	].filter(Boolean).join(" ");
	return `${d.status === "rejected" ? "✗" : "✓"} ${S(d.date).slice(0, 10)} ${S(d.title, 160)}${badges ? ` ${badges}` : ""}`;
}

function wrap(text: string, width: number): string[] {
	const w = Math.max(1, width);
	const out: string[] = [];
	for (const raw of sanitizeText(text).split("\n")) {
		const line = sanitizeLine(raw);
		if (!line) out.push("");
		else out.push(...wrapTextWithAnsi(line, w));
	}
	return out;
}

function detailLines(snapshot: ProjectSnapshot, row: LedgerRow | undefined, tab: TriLedgerTab, width: number, t: InspectorTheme): string[] {
	if (!row) {
		const none = ["No provisional decisions awaiting settlement.", "No settled or rejected decisions yet.", "No evidence findings recorded yet."];
		return [t.fg("muted", none[tab - 1])];
	}
	const out: string[] = [];
	const field = (label: string, value: string | undefined) => {
		if (value) out.push(...wrap(`${label}: ${value}`, width));
	};
	if (row.kind === "finding") {
		const f = row.finding;
		out.push(...wrap(`Claim: ${f.claim}`, width).map(l => t.bold(l)));
		field("Date", S(f.date).slice(0, 10));
		field("Commit", S(f.commitSha).slice(0, 7));
		out.push(...wrap(`Verified by: [${S(f.verifiedBy.kind, 10)}] ${S(f.verifiedBy.ref, 300)}`, width));
		if (f.verifiedBy.exitCode !== undefined) field("Exit code", String(f.verifiedBy.exitCode));
		field("Output digest", S(f.verifiedBy.outputDigest, 80));
		field("Ticket", S(f.ticketKey, 80));
		field("Flow", S(f.flowId, 80));
		field("ID", S(f.id, 80));
		return out;
	}
	const d = row.decision;
	const byId = idByIndex(snapshot);
	out.push(...wrap(d.title, width).map(l => t.bold(l)));
	if (d.status === "provisional") out.push(t.fg("warning", "PROVISIONAL — awaiting human settlement"));
	else if (d.status === "rejected") out.push(t.fg("warning", "REJECTED — immutable history"));
	else out.push(t.fg("success", "SETTLED — immutable ADR"));
	field("Date", S(d.date).slice(0, 10));
	field("Proposed by", S(d.proposedBy, 120));
	if (d.settledBy) field(d.status === "rejected" ? "Rejected by" : "Settled by", `${S(d.settledBy, 20)}${d.settledAt ? ` · ${S(d.settledAt, 40)}` : ""}`);
	field("Spec tokens", S(d.specTokens, 300));
	field("Artifact sha256", S(d.artifactSha256, 80));
	const ref = (id: string) => {
		const other = byId.get(id);
		return `${S(id, 80)}${other ? ` (${S(other.title, 80)})` : ""}`;
	};
	if (d.supersedesId) field("Supersedes", ref(d.supersedesId));
	if (d.supersededById) field("Superseded by", ref(d.supersededById));
	field("Ticket", S(d.ticketKey, 80));
	field("Flow", S(d.flowId, 80));
	field("ID", S(d.id, 80));
	if (d.userWords) {
		out.push("");
		out.push(...wrap(`User words: “${d.userWords}”`, width));
	}
	out.push("");
	out.push(...wrap(d.text, width));
	return out;
}

function padTo(text: string, width: number): string {
	return text + " ".repeat(Math.max(0, width - visibleWidth(text)));
}

interface Laid {
	lines: string[];
	selected: number;
	scroll: number;
	/** Detail lines to move per PageUp/PageDown, sized to the real viewport. */
	page: number;
	/** Id of the selected row whose detail was actually placed on screen (undefined when nothing is shown). */
	shownId?: string;
}

/** Total lines used when the host reports no viewport (header + tabs + 16 body rows + message + footer). */
const DEFAULT_MAX_LINES = 20;

/** Footer hints in display order; `rank` decides what survives when the width is tight (lower = kept first). */
function footerHints(tab: TriLedgerTab, canEdit: boolean, width: number): string {
	const hints: Array<{ text: string; rank: number }> = [];
	if (tab === 1) {
		hints.push({ text: "y settle", rank: 0 }, { text: "x reject", rank: 1 });
		if (canEdit) hints.push({ text: "e edit", rank: 2 });
	}
	hints.push({ text: "j/k select", rank: 3 }, { text: "1-3/Tab tabs", rank: 5 }, { text: "PgUp/PgDn scroll", rank: 4 }, { text: "q close", rank: 0.5 });
	const keep = new Set(hints);
	const join = () => hints.filter(h => keep.has(h)).map(h => h.text).join(" · ");
	for (const h of [...hints].sort((a, b) => b.rank - a.rank)) {
		if (join().length <= width) break;
		keep.delete(h);
	}
	return join();
}

function layout(
	snapshot: ProjectSnapshot,
	state: TriLedgerState,
	width: number,
	theme: InspectorTheme,
	canEdit: boolean,
	maxLines?: number,
): Laid {
	const t = theme;
	const w = Math.max(1, Math.floor(width));
	const H = maxLines === undefined || !Number.isFinite(maxLines) ? DEFAULT_MAX_LINES : Math.max(1, Math.floor(maxLines));
	const rows = ledgerRows(snapshot, state.tab);
	const selected = rows.length === 0 ? 0 : Math.min(Math.max(0, Math.floor(state.selected) || 0), rows.length - 1);
	const row = rows[selected];
	const wide = w >= SPLIT_MIN_WIDTH;
	const counts = ([1, 2, 3] as const).map(tab => ledgerRows(snapshot, tab).length);

	// Reserve chrome from the REAL viewport; drop the least important chrome first on very short panes.
	let showHeader = H >= 6;
	let showMessage = Boolean(state.message);
	let showFooter = true;
	let showTabs = true;
	const chrome = () => (showHeader ? 1 : 0) + (showTabs ? 1 : 0) + (showFooter ? 1 : 0) + (showMessage ? 1 : 0);
	// Proposal content outranks all chrome: on a tiny pane the detail must stay on screen and pageable, so even the
	// tab bar goes before the content does. The status message (settlement outcome/errors) is the last chrome to go.
	if (H - chrome() < 1) showHeader = false;
	if (H - chrome() < 1) showFooter = false;
	if (H - chrome() < 1) showTabs = false;
	if (H - chrome() < 1) showMessage = false;
	const body = Math.max(1, H - chrome());

	const tabs = ([1, 2, 3] as const).map(n => {
		const label = `[${n}] ${(wide ? TAB_NAMES : TAB_SHORT)[n - 1]} (${counts[n - 1]})`;
		return n === state.tab ? t.fg("accent", t.bold(label)) : t.fg("dim", label);
	}).join("  ");

	const bodyLines: string[] = [];
	let scroll = 0;
	let page = 1;
	const clampScroll = (len: number, window: number) =>
		Math.min(Math.max(0, Math.floor(state.scroll ?? 0) || 0), Math.max(0, len - window));
	const indicator = (from: number, shown: number, total: number) => t.fg("dim", `↕ ${from + 1}-${from + shown} of ${total} · PgUp/PgDn`);

	if (wide) {
		const listW = Math.min(46, Math.max(30, Math.floor(w * 0.4)));
		const detailW = Math.max(1, w - listW - 3);
		const detail = detailLines(snapshot, row, state.tab, detailW, t);
		// When the detail overflows, one body row carries the position indicator so every line stays reachable.
		const overflow = detail.length > body;
		const dw = overflow ? Math.max(1, body - 1) : body;
		scroll = clampScroll(detail.length, dw);
		page = Math.max(1, dw - 1);
		const shown = Math.min(dw, detail.length - scroll);
		const start = rows.length <= body ? 0 : Math.max(0, Math.min(selected - Math.floor(body / 2), rows.length - body));
		const listRows = rows.slice(start, start + body);
		const height = Math.min(body, Math.max(1, listRows.length, shown + (overflow ? 1 : 0)));
		for (let i = 0; i < height; i++) {
			const idx = start + i;
			let left = "";
			if (listRows[i]) {
				const text = truncateToWidth(`${idx === selected ? "▸" : " "} ${rowLabel(listRows[i], state.tab)}`, listW, "…");
				left = idx === selected ? t.fg("accent", t.bold(text)) : text;
			} else if (rows.length === 0 && i === 0) left = t.fg("dim", "  (empty)");
			const right = i < dw ? detail[scroll + i] ?? "" : overflow && i === dw ? indicator(scroll, shown, detail.length) : "";
			bodyLines.push(`${padTo(left, listW)} ${t.fg("dim", "│")} ${right}`);
		}
	} else if (rows.length === 0) {
		const detail = detailLines(snapshot, row, state.tab, Math.max(1, w - 2), t);
		scroll = clampScroll(detail.length, body);
		page = Math.max(1, body - 1);
		bodyLines.push(...detail.slice(scroll, scroll + body).map(l => `  ${l}`));
	} else {
		const detail = detailLines(snapshot, row, state.tab, Math.max(1, w - 4), t);
		// Accordion: the selected row's header + a scrollable detail window; spare rows show neighbouring collapsed rows.
		const headerRow = body >= 3;
		const avail = body - (headerRow ? 1 : 0);
		const overflow = detail.length > avail;
		const dw = overflow && avail >= 2 ? avail - 1 : avail;
		scroll = clampScroll(detail.length, dw);
		page = Math.max(1, dw - 1);
		const shown = Math.min(dw, detail.length - scroll);
		const head = (r: LedgerRow, open: boolean) => {
			const text = truncateToWidth(`${open ? "▾" : "▸"} ${rowLabel(r, state.tab)}`, w, "…");
			return open ? t.fg("accent", t.bold(text)) : text;
		};
		const core: string[] = [];
		if (headerRow) core.push(head(row, true));
		core.push(...detail.slice(scroll, scroll + shown).map(l => `    ${l}`));
		if (overflow && core.length < body) core.push(`    ${indicator(scroll, shown, detail.length)}`);
		const extra = Math.max(0, body - core.length);
		const above = selected;
		const below = rows.length - selected - 1;
		let a = 0;
		let b = 0;
		while (a + b < extra) {
			if (b < below && (b <= a || a >= above)) b++;
			else if (a < above) a++;
			else break;
		}
		for (let i = selected - a; i < selected; i++) bodyLines.push(head(rows[i], false));
		bodyLines.push(...core);
		for (let i = selected + 1; i <= selected + b; i++) bodyLines.push(head(rows[i], false));
	}

	const lines: string[] = [];
	if (showHeader) lines.push(`${t.fg("accent", "Π factory memory")} ${t.fg("dim", "· controlled memory ledger")}`);
	if (showTabs) lines.push(tabs);
	lines.push(...bodyLines.slice(0, body));
	if (showMessage && state.message) lines.push(t.fg("warning", S(state.message, 300)));
	if (showFooter) lines.push(t.fg("dim", footerHints(state.tab, canEdit, w)));
	const clipped = lines.slice(0, H).map(l => truncateToWidth(l, w, "…"));
	let shownId: string | undefined;
	if (row) {
		const rawId = row.kind === "decision" ? row.decision.id : row.finding.id;
		const titleProbe = row.kind === "decision" ? S(row.decision.title, 18) : S(row.finding.claim, 18);
		const idProbe = S(rawId, 8);
		const visible = clipped.some(l => (idProbe.length > 0 && l.includes(idProbe)) || (titleProbe.length > 0 && l.includes(titleProbe)));
		if (visible) shownId = rawId;
	}
	return { lines: clipped, selected, scroll, page, shownId };
}

/**
 * Pure render of the tri-ledger for one snapshot/state at `width` columns.
 * `maxLines` is the viewport height the host will actually show (Pi clips the overlay); the body and footer
 * hints are sized so the result never exceeds it.
 */
export function renderTriLedger(snapshot: ProjectSnapshot, state: TriLedgerState, width: number, theme?: InspectorTheme, maxLines?: number): string[] {
	return layout(snapshot, state, width, theme ?? PLAIN_THEME, false, maxLines).lines;
}

export interface TriLedgerDeps {
	getSnapshot(): ProjectSnapshot;
	/**
	 * Human settlement of a provisional decision. Return a status message once the decision is COMMITTED (even if a
	 * projection warning is included in the message); throw only when the settlement did not happen.
	 */
	onSettle(id: string, outcome: "settled" | "rejected"): string | void;
	/** When present, `e` hands the selected provisional decision to the caller (which prompts outside the raw key handler). */
	onEditDecision?(decision: DecisionRecord): void;
	/** Visible rows of the host viewport (after overlay clipping); omit for the default height. */
	getMaxLines?(): number | undefined;
}

const EMPTY_SNAPSHOT: ProjectSnapshot = {
	config: { version: 1, preset: "git-hybrid", createdAt: "" },
	tickets: [], sprints: [], findings: [], decisions: [], approvedSpecs: {}, errors: [], lamportClock: 0,
};

/** Interactive tri-ledger component: raw keys in, clipped lines out. Never throws into the host render loop. */
export class TriLedgerView {
	readonly state: TriLedgerState;
	private snapshot?: ProjectSnapshot;
	private lastGood?: ProjectSnapshot;
	private loadError?: string;
	private cache?: { width: number; maxLines?: number; lines: string[] };
	private lastWidth = 80;
	private page = 8;
	/**
	 * Settlement needs fresh human intent: after a committed settlement the selection silently points at the NEXT
	 * proposal, so y/x/e stay disarmed until the user navigates (and therefore sees) another proposal. This is
	 * what stops a held key (legacy autorepeat) from settling proposals nobody reviewed.
	 */
	private armed = true;
	/**
	 * What the user has actually been shown: the id of the selected proposal in the most recent completed render and
	 * the snapshot that render was computed from. A mutation is accepted only for exactly this (id, snapshot) pair,
	 * so no key can act on a proposal that was never on screen (after a refresh, a recovered read error, or a burst
	 * of input that arrives before the host re-renders).
	 */
	private shown?: { id: string; snapshot: ProjectSnapshot };
	private readonly deps: TriLedgerDeps;
	private readonly theme: InspectorTheme;
	private readonly close: () => void;

	constructor(deps: TriLedgerDeps, theme: InspectorTheme, close: () => void, tab: TriLedgerTab = 1) {
		this.deps = deps;
		this.theme = theme;
		this.close = close;
		this.state = { tab, selected: 0, scroll: 0 };
	}

	invalidate(): void {
		this.cache = undefined;
	}

	/** Drop the cached snapshot (after any mutation or external change). */
	refresh(): void {
		this.snapshot = undefined;
		this.shown = undefined;
		this.invalidate();
	}

	/** Last load error, if the store could not be read (actions are disabled while set). */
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

	private lay(width: number, commit = false): Laid {
		const snapshot = this.data();
		const state = this.loadError ? { ...this.state, message: `Memory store unavailable: ${this.loadError} · r retry` } : this.state;
		const laid = layout(snapshot, state, width, this.theme, Boolean(this.deps.onEditDecision), this.viewport());
		this.state.selected = laid.selected;
		this.state.scroll = laid.scroll;
		this.page = laid.page;
		// Only a real render (not a scroll-clamp dry run) counts as showing the proposal to the user.
		if (commit && !this.loadError && this.snapshot && laid.shownId !== undefined) this.shown = { id: laid.shownId, snapshot: this.snapshot };
		return laid;
	}

	render(width: number): string[] {
		const maxLines = this.viewport();
		if (this.cache && this.cache.width === width && this.cache.maxLines === maxLines) return this.cache.lines;
		this.lastWidth = width;
		this.shown = undefined;
		try {
			const laid = this.lay(width, true);
			this.cache = { width, maxLines, lines: laid.lines };
			return laid.lines;
		} catch (error) {
			return [truncateToWidth(`Ledger render failed: ${S(error instanceof Error ? error.message : String(error), 200)}`, Math.max(1, width), "…")];
		}
	}

	private selectedDecision(): DecisionRecord | undefined {
		if (this.state.tab !== 1) return undefined;
		const row = ledgerRows(this.data(), 1)[this.state.selected];
		return row?.kind === "decision" ? row.decision : undefined;
	}

	private setTab(tab: TriLedgerTab): void {
		this.state.tab = tab;
		this.state.selected = 0;
		this.state.scroll = 0;
		this.state.message = undefined;
		this.armed = true;
	}

	handleInput(data: string): void {
		try {
			this.handleKey(data);
		} catch (error) {
			this.state.message = `Ledger error: ${S(error instanceof Error ? error.message : String(error), 200)}`;
		}
		this.invalidate();
	}

	private handleKey(data: string): void {
		// Key-up events carry no intent. Autorepeat (Kitty "repeat" events) may only drive navigation, never
		// close/settle/reject/edit: holding a key must not turn into a stream of decisions.
		if (isKeyRelease(data)) return;
		const repeat = isKeyRepeat(data);
		const parsed = parseKey(data);
		const is = (...ids: Parameters<typeof matchesKey>[1][]) => ids.some(id => parsed === id || matchesKey(data, id));
		const count = ledgerRows(this.data(), this.state.tab).length;
		const navigate = () => {
			this.state.scroll = 0;
			this.armed = true;
		};
		if (is("down", "j")) {
			this.state.selected = count ? (this.state.selected + 1) % count : 0;
			navigate();
		} else if (is("up", "k")) {
			this.state.selected = count ? (this.state.selected - 1 + count) % count : 0;
			navigate();
		} else if (is("pageDown", "pageUp")) {
			const delta = is("pageDown") ? this.page : -this.page;
			this.state.scroll = Math.max(0, (this.state.scroll ?? 0) + delta);
			// Clamp against the real window now, so a burst of PageDown never accumulates past the end.
			this.lay(this.lastWidth);
		} else if (repeat) return;
		else if (is("escape", "q")) this.close();
		else if (is("1")) this.setTab(1);
		else if (is("2")) this.setTab(2);
		else if (is("3")) this.setTab(3);
		else if (is("tab")) this.setTab((this.state.tab % 3 + 1) as TriLedgerTab);
		else if (is("r")) {
			this.refresh();
			this.state.message = undefined;
		} else if (is("y") || is("x")) {
			if (this.state.tab !== 1) return;
			const outcome = is("y") ? "settled" : "rejected";
			const decision = this.selectedDecision();
			const refusal = this.refusal(decision, "settling");
			if (refusal) this.state.message = refusal;
			else if (decision) {
				// Any attempt disarms, success or failure: either way the store may have changed underneath, and the
				// refreshed selection can point at a proposal the user has not looked at.
				this.armed = false;
				try {
					this.state.message = this.deps.onSettle(decision.id, outcome)
						?? `${outcome === "settled" ? "Settled" : "Rejected"} ${S(decision.title, 60)} (human).`;
				} catch (error) {
					this.state.message = `Settlement failed: ${S(error instanceof Error ? error.message : String(error), 240)}`;
				}
				this.refresh();
			}
		} else if (is("e")) {
			if (this.state.tab !== 1) return;
			const decision = this.selectedDecision();
			const refusal = this.refusal(decision, "editing");
			if (refusal) this.state.message = refusal;
			else if (!this.deps.onEditDecision) this.state.message = "Editing is unavailable in this view.";
			else if (decision) this.deps.onEditDecision(decision);
		}
	}

	/** Why a mutation of `decision` must not happen right now (undefined = allowed). */
	private refusal(decision: DecisionRecord | undefined, verb: string): string | undefined {
		if (this.loadError) return `Store unavailable — press r to retry before ${verb}.`;
		if (!decision) return `Nothing to ${verb === "editing" ? "edit" : "settle"}.`;
		// The snapshot this key would act on must be the one the last render drew, with this proposal on screen.
		if (!this.snapshot || this.shown?.snapshot !== this.snapshot || this.shown.id !== decision.id) {
			return `This proposal has not been displayed yet — wait for the screen to update, then retry before ${verb}.`;
		}
		if (!this.armed) return `Select the next proposal (j/k) to review it before ${verb} again.`;
		return undefined;
	}
}

// Human settlement ---------------------------------------------------------------------

/** Outcome of a COMMITTED human settlement. Only the store commit can make `settleDecisionAsHuman` throw. */
export interface SettlementResult {
	decision: DecisionRecord;
	/** Non-empty when the decision is committed but a derived view (ready-card.json, *.md) could not be refreshed. */
	projectionErrors: string[];
}

const errText = (error: unknown): string => S(error instanceof Error ? error.message : String(error), 200) || "unknown error";

/**
 * Rebuild the disposable projections (`ready-card.json`, `.factory/memory/{DECISIONS,STATE,FINDINGS}.md`) from the
 * store. Every projection is independent: one failing (say STATE.md because of a corrupt checkpoint) never prevents
 * DECISIONS.md or the ready card from updating. NEVER throws (lease release and temp-file cleanup included);
 * returns one message per failed step.
 */
export function syncMemoryProjections(manager: FlowManager): string[] {
	const errors: string[] = [];
	try {
		try {
			manager.store.refreshReadyCard();
		} catch (error) {
			errors.push(`ready-card.json: ${errText(error)}`);
		}
		let lease: LockHandle;
		try {
			lease = manager.leases.acquire("store");
		} catch (error) {
			errors.push(`memory lease: ${errText(error)}`);
			return errors;
		}
		try {
			writeMemoryViews(manager, errors);
		} finally {
			try {
				lease.release();
			} catch (error) {
				errors.push(`memory lease release: ${errText(error)}`);
			}
		}
	} catch (error) {
		errors.push(`projection sync: ${errText(error)}`);
	}
	return errors;
}

function writeMemoryViews(manager: FlowManager, errors: string[]): void {
	let snapshot: ProjectSnapshot;
	try {
		snapshot = manager.store.loadSnapshot();
	} catch (error) {
		errors.push(`store snapshot: ${errText(error)}`);
		return;
	}
	const factory = join(manager.repoRoot, ".factory");
	const dir = join(factory, "memory");
	try {
		for (const path of [factory, dir]) {
			const stat = lstatSync(path, { throwIfNoEntry: false });
			if (stat && !stat.isDirectory()) throw new Error(`Unsafe memory directory: ${path}`);
		}
		mkdirSync(dir, { recursive: true });
	} catch (error) {
		errors.push(`memory directory: ${errText(error)}`);
		return;
	}
	// DECISIONS first: it is the projection a settlement must update and depends only on decisions.
	const views: Array<[string, () => string]> = [
		["DECISIONS", () => renderDecisionsMarkdown(snapshot.decisions)],
		["STATE", () => renderStateMarkdown(snapshot, manager.store.listCheckpoints())],
		["FINDINGS", () => renderFindingsMarkdown(snapshot.findings)],
	];
	for (const [name, render] of views) {
		const file = join(dir, `${name}.md`);
		const tmp = `${file}.${randomUUID()}.tmp`;
		try {
			writeFileSync(tmp, render(), { flag: "wx" });
			renameSync(tmp, file);
		} catch (error) {
			errors.push(`${name}.md: ${errText(error)}`);
		} finally {
			try { rmSync(tmp, { force: true }); } catch { /* best-effort temp cleanup must not mask the real outcome */ }
		}
	}
}

/**
 * Settle or reject a provisional decision as a human, then re-sync the projections.
 *
 * The durable store is the source of truth for the outcome, never the exception: the store appends the decision
 * op BEFORE it writes its ready-card cache, so `settleDecision` can throw after the decision is already committed
 * (and immutable). On a throw we re-read the store and
 *   - committed (provisional -> our outcome, by a human): return normally with the cause in `projectionErrors`;
 *   - definitely not committed: rethrow the store error (retrying is safe);
 *   - cannot tell (store unreadable afterwards, or no usable "before"): throw an "outcome unknown" error that
 *     tells the human to verify before retrying.
 * HUMAN-ONLY: call exclusively from explicit human input paths, never from an agent tool.
 */
export function settleDecisionAsHuman(
	manager: FlowManager,
	id: string,
	action: Omit<SettleDecisionAction, "settledBy">,
): SettlementResult {
	let before: DecisionRecord | undefined;
	let beforeReadable = true;
	try {
		before = manager.store.loadSnapshot().decisions.find(d => d.id === id);
	} catch {
		beforeReadable = false; // the settle call below reports the store problem itself
	}
	let decision: DecisionRecord;
	let commitError: string | undefined;
	try {
		decision = manager.store.settleDecision(id, { ...action, settledBy: "human" });
	} catch (error) {
		let after: DecisionRecord | undefined;
		try {
			after = manager.store.loadSnapshot().decisions.find(d => d.id === id);
		} catch (reread) {
			throw new Error(`Settlement outcome unknown: ${errText(error)}; the store could not be re-read (${errText(reread)}). Run /factory memory decisions to verify before retrying.`);
		}
		if (!after || after.status === "provisional") throw error; // not committed: the decision is untouched
		const alreadySettledErr = /not provisional|already (?:settled|rejected)|decision_not_provisional/i.test(errText(error));
		if (alreadySettledErr) throw error; // lost race to a concurrent settlement
		if (beforeReadable && before?.status === "provisional") {
			const expectedText = action.text !== undefined ? action.text.trim() : before.text;
			if (
				after.status !== action.outcome ||
				after.settledBy !== "human" ||
				after.text !== expectedText ||
				(after.supersedesId ?? undefined) !== (action.supersedesId ?? undefined)
			) {
				throw error; // someone else's settlement payload, not ours
			}
			decision = after;
			commitError = `settlement commit: ${errText(error)}`;
		} else if (!beforeReadable) {
			throw new Error(`Settlement outcome unknown: ${errText(error)}; the decision is now ${after.status} but its prior state was unreadable. Verify with /factory memory decisions before retrying.`);
		} else {
			throw error; // it was already settled before we started
		}
	}
	return { decision, projectionErrors: [...(commitError ? [commitError] : []), ...syncMemoryProjections(manager)] };
}

/** Warning suffix for a committed settlement whose projections are stale (empty when everything synced). */
function projectionWarning(errors: readonly string[]): string {
	return errors.length ? ` Committed, but ${errors.length} projection(s) are stale (${errors.join("; ")}) — fix the cause, then run /factory memory sync.` : "";
}

/** Exact id, else a unique prefix. Throws a clean error otherwise. */
export function resolveDecisionId(decisions: readonly DecisionRecord[], wanted: string): string {
	const exact = decisions.find(d => d.id === wanted);
	if (exact) return exact.id;
	const matches = wanted.length >= 4 ? decisions.filter(d => d.id.startsWith(wanted)) : [];
	if (matches.length === 1) return matches[0].id;
	if (matches.length > 1) throw new Error(`Decision id ${S(wanted, 80)} is ambiguous (${matches.length} matches)`);
	throw new Error(`Decision ${S(wanted, 80)} not found`);
}

// Slash command ------------------------------------------------------------------------

const USAGE = "Usage: /factory memory [inbox|decisions|findings] | settle <decisionId> [--supersedes <oldId>] | reject <decisionId> | sync";

type MemoryCommand =
	| { kind: "view"; tab: TriLedgerTab }
	| { kind: "settle"; id: string; supersedesId?: string }
	| { kind: "reject"; id: string }
	| { kind: "sync" };

export function parseMemoryArgs(args: string): MemoryCommand {
	const tokens = args.trim().split(/\s+/).filter(Boolean);
	const [head, ...rest] = tokens;
	if (head === undefined) return { kind: "view", tab: 1 };
	const lower = head.toLowerCase();
	if (rest.length === 0) {
		if (lower === "sync") return { kind: "sync" };
		if (lower === "inbox" || lower === "provisional") return { kind: "view", tab: 1 };
		if (lower === "decisions" || lower === "settled" || lower === "adrs") return { kind: "view", tab: 2 };
		if (lower === "findings" || lower === "evidence") return { kind: "view", tab: 3 };
	}
	if (lower === "reject" && rest.length === 1 && !rest[0].startsWith("-")) return { kind: "reject", id: rest[0] };
	if (lower === "settle" && rest.length >= 1 && !rest[0].startsWith("-")) {
		const [id, ...flags] = rest;
		if (flags.length === 0) return { kind: "settle", id };
		const inline = flags.length === 1 ? /^--supersedes=(.+)$/.exec(flags[0]) : null;
		if (inline) return { kind: "settle", id, supersedesId: inline[1] };
		if (flags.length === 2 && flags[0] === "--supersedes" && !flags[1].startsWith("-")) return { kind: "settle", id, supersedesId: flags[1] };
	}
	throw new Error(USAGE);
}

function summarize(snapshot: ProjectSnapshot, tab: TriLedgerTab): string {
	const provisional = snapshot.decisions.filter(d => d.status === "provisional").length;
	const head = `Factory memory: ${snapshot.findings.length} findings · ${snapshot.decisions.length} decisions (${provisional} provisional).`;
	const rows = ledgerRows(snapshot, tab);
	const lines = [head, `${TAB_NAMES[tab - 1]} (${rows.length}):`];
	for (const row of rows.slice(0, 8)) {
		if (row.kind === "decision") {
			const d = row.decision;
			lines.push(`  - ${S(d.id, 40)} ${rowLabel(row, tab)} — by ${S(d.proposedBy, 60)}`);
		} else lines.push(`  - ${S(row.finding.id, 40)} ${rowLabel(row, tab)}`);
	}
	if (rows.length > 8) lines.push(`  … ${rows.length - 8} more`);
	if (tab === 1 && provisional) lines.push("Settle with /factory memory settle <id> or reject <id>.");
	return lines.join("\n");
}

type EditOutcome = "done" | "cancelled";

async function editDecisionInteractively(manager: FlowManager, decision: DecisionRecord, ctx: ExtensionContext): Promise<EditOutcome> {
	const text = await ctx.ui.input(`Edit decision text — Enter keeps current (${S(decision.title, 60)})`, S(decision.text, 200));
	if (text === undefined) return "cancelled";
	const supersedes = await ctx.ui.input("Supersedes settled decision id (blank for none)", "");
	if (supersedes === undefined) return "cancelled";
	const ok = await ctx.ui.confirm("Settle as human?", `Settle "${S(decision.title, 80)}" with settledBy=human.`);
	if (!ok) return "cancelled";
	try {
		const { decisions } = manager.store.loadSnapshot();
		const supersedesId = supersedes.trim() ? resolveDecisionId(decisions, supersedes.trim()) : undefined;
		const { projectionErrors } = settleDecisionAsHuman(manager, decision.id, {
			outcome: "settled",
			...(text.trim() ? { text: text.trim() } : {}),
			...(supersedesId ? { supersedesId } : {}),
		});
		ctx.ui.notify(`Decision ${S(decision.title, 60)} settled by human.${projectionWarning(projectionErrors)}`, projectionErrors.length ? "warning" : "info");
		return "done";
	} catch (error) {
		ctx.ui.notify(`pi-factory: ${S(error instanceof Error ? error.message : String(error), 300)}`, "error");
		return "cancelled";
	}
}

export async function openLedger(manager: FlowManager, args: string, ctx: ExtensionContext): Promise<void> {
	const cmd = parseMemoryArgs(args);

	if (cmd.kind === "sync") {
		const errors = syncMemoryProjections(manager);
		ctx.ui.notify(errors.length ? `Memory projections not fully refreshed: ${errors.join("; ")}` : "Memory projections refreshed.", errors.length ? "warning" : "info");
		return;
	}

	if (cmd.kind !== "view") {
		const { decisions } = manager.store.loadSnapshot();
		const id = resolveDecisionId(decisions, cmd.id);
		const supersedesId = cmd.kind === "settle" && cmd.supersedesId ? resolveDecisionId(decisions, cmd.supersedesId) : undefined;
		const { decision, projectionErrors } = settleDecisionAsHuman(manager, id, cmd.kind === "settle"
			? { outcome: "settled", ...(supersedesId ? { supersedesId } : {}) }
			: { outcome: "rejected" });
		ctx.ui.notify(
			`Decision ${S(decision.id, 60)} ${cmd.kind === "settle" ? "settled" : "rejected"} by human${supersedesId ? ` (supersedes ${S(supersedesId, 60)})` : ""}.${projectionWarning(projectionErrors)}`,
			projectionErrors.length ? "warning" : "info",
		);
		return;
	}

	// Headless sessions and minimal hosts without overlay support get the plain summary.
	if (!ctx.hasUI || typeof ctx.ui.custom !== "function") {
		ctx.ui.notify(summarize(manager.store.loadSnapshot(), cmd.tab), "info");
		return;
	}

	let tab: TriLedgerTab = cmd.tab;
	for (;;) {
		// Fail here, inside the command's error handler, rather than inside Pi's deferred render callback.
		manager.store.loadSnapshot();
		let edit: DecisionRecord | undefined;
		await withUiLock(async () => {
			await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
				let closed = false;
				const finish = () => {
					if (closed) return;
					closed = true;
					done(undefined);
				};
				const outerMaxRows = () => {
				// Pi clips the overlay to OVERLAY_OPTIONS.maxHeight (85% of the terminal, inside the margin).
				const rows = (tui as { terminal?: { rows?: number } }).terminal?.rows;
				return typeof rows === "number" && rows > 0 ? Math.max(1, Math.min(Math.floor(rows * 0.85), rows - 2)) : undefined;
			};
			const view = new TriLedgerView({
					getSnapshot: () => manager.store.loadSnapshot(),
					onSettle: (id, outcome) => {
						const { decision, projectionErrors } = settleDecisionAsHuman(manager, id, { outcome });
						const warn = projectionErrors.length ? ` Projection stale (${projectionErrors.length}) — run /factory memory sync.` : "";
						return `${outcome === "settled" ? "Settled" : "Rejected"} ${S(decision.title, 60)} (human).${warn}`;
					},
					getMaxLines: () => {
						const max = outerMaxRows();
						return max !== undefined && max >= 6 ? max - 2 : max;
					},
					onEditDecision: decision => {
						edit = decision;
						tab = 1;
						finish();
					},
				}, theme, finish, tab);
				return {
					render: (w: number) => frameModalOverlay((iw) => view.render(iw), w, theme, outerMaxRows()),
					invalidate: () => view.invalidate(),
					handleInput: (data: string) => {
						view.handleInput(data);
						tab = view.state.tab;
						tui.requestRender();
					},
				};
			}, { overlay: true, overlayOptions: OVERLAY_OPTIONS });
		});
		if (!edit) return;
		const target = edit;
		// Prompts run after the overlay has closed, never inside the raw key handler.
		await withUiLock(() => editDecisionInteractively(manager, target, ctx));
	}
}
