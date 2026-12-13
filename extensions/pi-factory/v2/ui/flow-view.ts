/**
 * V4:flow-tabs + V3:inline-container — `/factory manager [<flowId>]` overlay.
 *
 * Header tabs list every persisted flow checkpoint (HITL flows are surfaced first and carry a `! HITL` badge, so a
 * paused ticket in a background flow is visible from any tab). The active flow's workflow DAG renders as a node
 * pipeline; `Enter`/`Space` on a `loop` node expands its SubGraphSpec inline in a double-line box (`╔══ … ══╗`),
 * with scoped per-node statuses (`over: once`) or the live per-ticket table (`over: tickets`).
 *
 * >= 86 columns: canvas on the left, node inspector on the right. < 86: stacked. Every dynamic string is sanitized
 * and every line clipped with `truncateToWidth`.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, isKeyRepeat, matchesKey, parseKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { sanitizeLine, sanitizeText } from "../../sanitize.ts";
import { withUiLock } from "../../ui/launcher.ts";
import { frameModalOverlay, OVERLAY_OPTIONS, SPLIT_MIN_WIDTH, type InspectorTheme } from "../../ui/overlay.ts";
import { DISJOINT_TICKET_LOOP_WORKFLOW, TICKET_LOOP_WORKFLOW } from "../flow/manager.ts";
import type { FlowManager } from "../flow/index.ts";
import { BUILTIN_SUBGRAPHS, BUILTIN_WORKFLOWS } from "../graph/presets.ts";
import type {
	ArtifactHandle, FlowCheckpoint, FlowStatus, GraphEdge, NodeRunState, NodeRunStatus, NodeSpec, SubGraphSpec, TicketRunState,
	WorkflowSpec,
} from "../types.ts";
import { statusGlyph, wrapWords } from "./swimlanes.ts";

const USAGE = "Usage: /factory manager [<flowId>]";
const PLAIN_THEME: InspectorTheme = { fg: (_color, text) => text, bold: text => text };
const DEFAULT_MAX_LINES = 24;
const MAX_TAB_INDEX = 9;

const S = (value: unknown, max = 400): string => sanitizeLine(typeof value === "string" ? value : value === undefined || value === null ? "" : String(value), max);
const padTo = (text: string, width: number): string => text + " ".repeat(Math.max(0, width - visibleWidth(text)));
const short = (sha: string | undefined): string => S(sha, 80).slice(0, 8);

const NODE_GLYPH: Record<NodeRunStatus, string> = { done: "✓", running: "●", needs_you: "!", failed: "✗", pending: "○", skipped: "⊘" };
const NODE_COLOR: Record<NodeRunStatus, string> = { done: "success", running: "accent", needs_you: "warning", failed: "error", pending: "dim", skipped: "dim" };
const FLOW_GLYPH: Record<FlowStatus, string> = { pending: "○", running: "●", needs_you: "!", paused: "‖", completed: "✓", failed: "✗", aborted: "⊘" };

const nodeStatus = (value: unknown): NodeRunStatus => (typeof value === "string" && value in NODE_GLYPH ? value as NodeRunStatus : "pending");
const flowGlyph = (status: FlowStatus): string => FLOW_GLYPH[status] ?? "?";

// Data ----------------------------------------------------------------------------------

export interface FlowManagerData {
	checkpoints: FlowCheckpoint[];
	/** Custom `.factory/workflows/*.json` specs from the store. */
	workflows: WorkflowSpec[];
	subgraphs: SubGraphSpec[];
}

export interface FlowViewState {
	flowId?: string;
	/** Selected node id per flow id. */
	selected: Record<string, string>;
	/** `${flowId}\n${loopNodeId}` keys of expanded loop nodes. */
	expanded: Set<string>;
	scroll: number;
	message?: string;
}

export interface FlowRenderOptions {
	theme?: InspectorTheme;
	maxLines?: number;
}

export function newFlowViewState(init: { flowId?: string } = {}): FlowViewState {
	return { flowId: init.flowId, selected: {}, expanded: new Set(), scroll: 0 };
}

const expandKey = (flowId: string, nodeId: string): string => `${flowId}\n${nodeId}`;

function isHitl(flow: FlowCheckpoint): boolean {
	return flow.status === "needs_you" || Object.values(flow.tickets ?? {}).some(t => t?.status === "needs_you");
}

function paneCount(flow: FlowCheckpoint): number {
	return Object.values(flow.tickets ?? {}).filter(t => typeof t?.activePaneId === "string" && t.activePaneId !== "").length;
}

function flowRank(flow: FlowCheckpoint): number {
	if (isHitl(flow)) return 0;
	if (flow.status === "running") return 1;
	if (flow.status === "pending" || flow.status === "paused") return 2;
	return 3;
}

/** Deterministic order: HITL first, then running, then pending/paused, then finished; newest first; flowId last. */
export function sortFlows(flows: readonly FlowCheckpoint[]): FlowCheckpoint[] {
	return [...flows].sort((a, b) =>
		flowRank(a) - flowRank(b) || String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")) || String(a.flowId).localeCompare(String(b.flowId)));
}

const BUILTIN_HEADLESS = [TICKET_LOOP_WORKFLOW, DISJOINT_TICKET_LOOP_WORKFLOW];

function validSpec<T extends SubGraphSpec>(spec: T | undefined): T | undefined {
	return spec && Array.isArray(spec.nodes) ? spec : undefined;
}

export function resolveWorkflow(data: FlowManagerData, flow: FlowCheckpoint): WorkflowSpec | undefined {
	const found = data.workflows.find(w => w?.id === flow.workflowId) ?? BUILTIN_WORKFLOWS.get(flow.workflowId) ?? BUILTIN_HEADLESS.find(w => w.id === flow.workflowId);
	return validSpec(found);
}

export function resolveSubGraph(data: FlowManagerData, id: string): SubGraphSpec | undefined {
	return validSpec(data.subgraphs.find(s => s?.id === id) ?? BUILTIN_SUBGRAPHS.get(id));
}

const portNode = (port: string): string => (port.includes(".") ? port.slice(0, port.lastIndexOf(".")) : port);
const portName = (port: string): string => (port.includes(".") ? port.slice(port.lastIndexOf(".") + 1) : "");

/** Stable topological order (spec order breaks ties; cycles fall back to remaining spec order). */
export function topoNodes(nodes: readonly NodeSpec[], edges: readonly GraphEdge[] | undefined): NodeSpec[] {
	const ids = new Set(nodes.map(n => n.id));
	const deps = new Map<string, Set<string>>(nodes.map(n => [n.id, new Set<string>()]));
	for (const edge of Array.isArray(edges) ? edges : []) {
		if (!Array.isArray(edge)) continue;
		const from = portNode(String(edge[0])), to = portNode(String(edge[1]));
		if (from !== to && ids.has(from) && ids.has(to)) deps.get(to)!.add(from);
	}
	const out: NodeSpec[] = [];
	const done = new Set<string>();
	let rest = [...nodes];
	while (rest.length) {
		const next = rest.find(n => [...deps.get(n.id)!].every(d => done.has(d))) ?? rest[0];
		out.push(next);
		done.add(next.id);
		rest = rest.filter(n => n !== next);
	}
	return out;
}

// Display nodes -------------------------------------------------------------------------

interface DisplayNode {
	id: string;
	status: NodeRunStatus;
	spec?: NodeSpec;
}

function nodeDetail(spec: NodeSpec | undefined): string {
	if (!spec) return "";
	switch (spec.kind) {
		case "agent": return `agent:${S(spec.impl, 40)}`;
		case "gate": return `gate:${S(spec.via, 40)}`;
		case "loop": return `loop:${S(spec.over, 40)}`;
		case "memory": return `memory:${S(spec.op, 40)}`;
		default: return S((spec as { kind?: unknown }).kind, 40);
	}
}

function aggregate(statuses: NodeRunStatus[]): NodeRunStatus {
	if (!statuses.length) return "pending";
	for (const s of ["needs_you", "failed", "running"] as const) if (statuses.includes(s)) return s;
	if (statuses.every(s => s === "done" || s === "skipped")) return "done";
	return statuses.includes("done") ? "running" : "pending";
}

function flowNodes(spec: WorkflowSpec | undefined, flow: FlowCheckpoint): DisplayNode[] {
	const states = flow.nodes ?? {};
	if (spec) return topoNodes(spec.nodes, spec.edges).map(n => ({ id: n.id, spec: n, status: nodeStatus(states[n.id]?.status) }));
	return Object.keys(states).filter(k => !k.includes("/")).sort().map(id => ({ id, status: nodeStatus(states[id]?.status) }));
}

function ticketList(flow: FlowCheckpoint): TicketRunState[] {
	return Object.entries(flow.tickets ?? {})
		.map(([key, t]) => ({ ...t, ticketKey: t?.ticketKey ?? key }))
		.sort((a, b) => a.ticketKey.localeCompare(b.ticketKey, "en", { numeric: true }));
}

function subNodes(data: FlowManagerData, flow: FlowCheckpoint, loop: Extract<NodeSpec, { kind: "loop" }>): { nodes: DisplayNode[]; missing: boolean } {
	const sg = resolveSubGraph(data, loop.subgraph);
	const scoped = (id: string) => flow.nodes?.[`${loop.id}/${id}`]?.status;
	if (!sg) {
		const prefix = `${loop.id}/`;
		const ids = Object.keys(flow.nodes ?? {}).filter(k => k.startsWith(prefix)).sort();
		return { missing: true, nodes: ids.map(k => ({ id: k.slice(prefix.length), status: nodeStatus(flow.nodes[k]?.status) })) };
	}
	const tickets = loop.over === "tickets" ? ticketList(flow) : [];
	const nodes = topoNodes(sg.nodes, sg.edges).map(n => {
		const all: NodeRunStatus[] = [];
		if (scoped(n.id)) all.push(nodeStatus(scoped(n.id)));
		for (const t of tickets) if (t.nodes?.[n.id]) all.push(nodeStatus(t.nodes[n.id].status));
		return { id: n.id, spec: n, status: aggregate(all) };
	});
	return { missing: false, nodes };
}

// Rendering primitives ------------------------------------------------------------------

function nodeToken(n: DisplayNode, t: InspectorTheme, opts: { selected?: boolean; mark?: string } = {}): string {
	const detail = nodeDetail(n.spec);
	const body = `[${NODE_GLYPH[n.status]} ${S(n.id, 80)}${detail ? ` (${detail})` : ""}${opts.mark ? ` ${opts.mark}` : ""}]`;
	const colored = t.fg(NODE_COLOR[n.status], body);
	return opts.selected ? `${t.fg("accent", "»")}${t.bold(colored)}` : colored;
}

function pipeline(tokens: string[], width: number): string[] {
	const w = Math.max(1, width);
	const lines: string[] = [];
	let cur = "";
	for (const raw of tokens) {
		const token = visibleWidth(raw) > w ? truncateToWidth(raw, w, "…") : raw;
		if (!cur) { cur = token; continue; }
		if (visibleWidth(cur) + 5 + visibleWidth(token) <= w) cur += ` ──▶ ${token}`;
		else {
			if (visibleWidth(cur) + 4 <= w) cur += " ──▶";
			lines.push(cur);
			cur = token;
		}
	}
	if (cur) lines.push(cur);
	return lines;
}

/** Render a 2D 4-line box-and-wire DAG (`┌────┐──▶┌────┐`) when width >= 22. */
function renderBoxDag(
	nodes: DisplayNode[],
	width: number,
	t: InspectorTheme,
	opts: { selectedId?: string; isOpen?: (n: DisplayNode) => boolean } = {},
): string[] {
	if (!nodes.length || width < 22) return [];
	const boxW = Math.min(18, Math.max(14, Math.floor((width - 4) / Math.min(3, nodes.length)) - 3));
	const inner = Math.max(8, boxW - 4);
	const cards = nodes.map((n) => {
		const sel = n.id === opts.selectedId;
		const mark = n.spec?.kind === "loop" ? (opts.isOpen?.(n) ? " ▾" : " ▸") : "";
		const titleRaw = `${NODE_GLYPH[n.status]} ${S(n.id, 40)}${mark}`;
		const subRaw = nodeDetail(n.spec) || n.status;
		const top = `┏${"━".repeat(inner + 2)}┓`;
		const l1 = `┃ ${padTo(truncateToWidth(titleRaw, inner, "…"), inner)} ┃`;
		const l2 = `┃ ${padTo(truncateToWidth(subRaw, inner, "…"), inner)} ┃`;
		const bot = `┗${"━".repeat(inner + 2)}┛`;
		const color = sel ? "accent" : NODE_COLOR[n.status];
		return [
			sel ? t.bold(t.fg(color, top)) : t.fg(color, top),
			sel ? t.bold(t.fg(color, l1)) : t.fg(color, l1),
			t.fg("dim", l2),
			sel ? t.bold(t.fg(color, bot)) : t.fg(color, bot),
		];
	});
	const cardVisW = inner + 4;
	const out: string[] = [];
	let i = 0;
	let rowIdx = 0;
	while (i < cards.length) {
		const leadW = rowIdx > 0 && cardVisW + 4 <= width ? 4 : 0;
		const avail = width - leadW;
		const perRow = Math.max(1, Math.floor((avail + 3) / (cardVisW + 3)));
		const slice = cards.slice(i, i + perRow);
		for (let r = 0; r < 4; r++) {
			const lead = leadW ? (r === 1 ? t.fg("dim", "└─▶ ") : "    ") : "";
			const sep = r === 1 ? t.fg("dim", "──▶") : "   ";
			out.push(truncateToWidth(lead + slice.map((c) => c[r]).join(sep), width, "…"));
		}
		i += slice.length;
		rowIdx++;
	}
	return out;
}

function box(title: string, content: string[], width: number, t: InspectorTheme): string[] {
	const w = Math.max(10, width);
	const inner = w - 4;
	const head = truncateToWidth(title, Math.max(1, w - 8), "…");
	const fill = Math.max(2, w - 6 - visibleWidth(head));
	const lines = [t.fg("accent", `╔══ ${head} ${"═".repeat(fill)}╗`)];
	for (const line of content) lines.push(`${t.fg("accent", "║")} ${padTo(truncateToWidth(line, inner, "…"), inner)} ${t.fg("accent", "║")}`);
	lines.push(t.fg("accent", `╚${"═".repeat(w - 2)}╝`));
	return lines;
}

function counts(statuses: string[]): string {
	const tally = new Map<string, number>();
	for (const s of statuses) tally.set(s, (tally.get(s) ?? 0) + 1);
	return [...tally].map(([s, n]) => `${statusGlyph(s as never)}${n}`).join(" ");
}

function paneBadge(id: string | undefined): string {
	const p = S(id, 40);
	return p ? `[${p.startsWith("%") ? p : `%${p}`}]` : "";
}

function movedBase(tickets: TicketRunState[], t: TicketRunState): string | undefined {
	if (!t.baseHead || t.publishedCommit) return undefined;
	const sibling = tickets.find(o => o.ticketKey !== t.ticketKey && o.publishedCommit && o.publishedCommit !== t.baseHead);
	return sibling ? `⚠ base moved: ${S(sibling.ticketKey, 80)} published ${short(sibling.publishedCommit)} (base ${short(t.baseHead)})` : undefined;
}

function ticketRows(flow: FlowCheckpoint, width: number, t: InspectorTheme): string[] {
	const tickets = ticketList(flow);
	const out: string[] = [];
	if (!tickets.length) return [t.fg("dim", "No tickets in this flow.")];
	out.push(...wrapWords(`Tickets (${tickets.length}): ${counts(tickets.map(x => x.status))}`, width));
	const sub = (text: string, color?: string) => out.push(...wrapWords(text, Math.max(1, width - 2)).map(l => `  ${color ? t.fg(color, l) : l}`));
	for (const tk of tickets) {
		const head = `${statusGlyph(tk.status)} ${S(tk.ticketKey, 120)} ${S(tk.status, 20)}${tk.activePaneId ? ` ${paneBadge(tk.activePaneId)}` : ""}${tk.status === "needs_you" ? " ! HITL" : ""}`;
		const lines = wrapWords(head, width);
		out.push(...lines.map(l => (tk.status === "needs_you" ? t.fg("warning", l) : l)));
		if (tk.baseHead || tk.publishedCommit) sub(`${tk.baseHead ? `base ${short(tk.baseHead)}` : ""}${tk.baseHead && tk.publishedCommit ? " · " : ""}${tk.publishedCommit ? `published ${short(tk.publishedCommit)}` : ""}`);
		const moved = movedBase(tickets, tk);
		if (moved) sub(moved, "warning");
		if (tk.lastError) sub(`✗ ${S(tk.lastError, 300)}`, "error");
		const nodes = Object.entries(tk.nodes ?? {});
		if (nodes.length) sub(`nodes: ${nodes.map(([id, n]) => `${S(id, 40)}${NODE_GLYPH[nodeStatus(n?.status)]}`).join(" ")}`, "dim");
	}
	return out;
}

function subGraphBox(data: FlowManagerData, flow: FlowCheckpoint, loop: Extract<NodeSpec, { kind: "loop" }>, width: number, t: InspectorTheme): string[] {
	const inner = Math.max(1, width - 4);
	const { nodes, missing } = subNodes(data, flow, loop);
	const content: string[] = [];
	if (missing) content.push(t.fg("warning", `spec "${S(loop.subgraph, 80)}" not found — showing recorded nodes`));
	if (nodes.length) {
		content.push(...pipeline(nodes.map(n => nodeToken(n, t)), inner));
		if (inner >= 32) content.push(...renderBoxDag(nodes, inner, t));
	}
	else content.push(t.fg("dim", "(no sub-graph nodes recorded)"));
	if (loop.over === "tickets") {
		content.push("", ...ticketRows(flow, inner, t));
	}
	return box(`Sub-Graph: ${S(loop.subgraph, 80)} (${S(loop.over, 20)})${loop.over === "tickets" && loop.mode ? ` · ${S(loop.mode, 30)}` : ""}`, content, width, t);
}

function artifactLine(port: string, a: ArtifactHandle | undefined): string {
	return a ? `${S(port, 60)}: ${S(a.kind, 30)} ${S(a.id, 100)} sha ${short(a.sha256)}` : `${S(port, 60)}: (not produced yet)`;
}

function inspectorLines(data: FlowManagerData, flow: FlowCheckpoint, node: DisplayNode | undefined, spec: WorkflowSpec | undefined, width: number, t: InspectorTheme): string[] {
	const out: string[] = [];
	const add = (text: string, color?: string) => out.push(...wrapWords(text, width).map(l => (color ? t.fg(color, l) : l)));
	if (flow.lastError) add(`Flow error: ${S(flow.lastError, 400)}`, "error");
	if (!node) {
		add("No node selected.", "dim");
		return out;
	}
	const state: NodeRunState | undefined = flow.nodes?.[node.id];
	out.push(...wrapWords(`Node ${S(node.id, 120)}`, width).map(l => t.bold(l)));
	add(`Kind: ${nodeDetail(node.spec) || "unknown (workflow spec unavailable)"}`);
	add(`Status: ${NODE_GLYPH[node.status]} ${node.status}`);
	if (state?.startedAt) add(`Started: ${S(state.startedAt, 40)}`);
	if (state?.endedAt) add(`Ended: ${S(state.endedAt, 40)}`);
	if (state?.lastError) add(`Error: ${S(state.lastError, 400)}`, "error");
	if (node.spec?.kind === "loop") {
		add(`Sub-graph: ${S(node.spec.subgraph, 80)}${resolveSubGraph(data, node.spec.subgraph) ? "" : " (missing)"}`);
		if (node.spec.over === "tickets") {
			const tickets = ticketList(flow);
			add(`Tickets: ${tickets.length}${tickets.length ? ` (${counts(tickets.map(x => x.status))})` : ""}`);
		}
		add("Enter/Space toggles the inline sub-graph.", "dim");
	}
	out.push("", t.fg("dim", "— Inputs —"));
	const edges = (spec?.edges ?? []).filter(e => Array.isArray(e) && portNode(String(e[1])) === node.id);
	if (!edges.length) add("(none wired)", "dim");
	for (const [from, to] of edges) {
		const src = portNode(String(from));
		const art = flow.nodes?.[src]?.outputs?.[portName(String(from))];
		add(src.startsWith("$") ? `${S(portName(String(to)), 60)} ← flow input` : `${artifactLine(portName(String(to)), art)} ← ${S(String(from), 100)}`);
	}
	out.push("", t.fg("dim", "— Outputs —"));
	const outputs = Object.entries(state?.outputs ?? {});
	if (!outputs.length) add("(none yet)", "dim");
	for (const [port, art] of outputs) add(artifactLine(port, art));
	return out;
}

// Tabs ----------------------------------------------------------------------------------

function tabText(flow: FlowCheckpoint, index: number, active: boolean, maxW: number): string {
	const iso = flow.isolation === "branch_build" ? "build" : "research";
	const target = flow.isolation === "branch_build" && flow.targetBranch ? ` ⎇${S(flow.targetBranch, 60)}` : "";
	const panes = paneCount(flow);
	const tail = `${target} ${flowGlyph(flow.status)}${panes ? ` ▣${panes}` : ""}${isHitl(flow) ? " ! HITL" : ""}]`;
	const head = `[${index <= MAX_TAB_INDEX ? index : "·"} ${active ? "▸ " : ""}${iso}: `;
	const room = Math.max(3, maxW - visibleWidth(head) - visibleWidth(tail));
	return `${head}${truncateToWidth(S(flow.flowId, 120), room, "…")}${tail}`;
}

function tabStrip(flows: FlowCheckpoint[], activeIdx: number, width: number, t: InspectorTheme): string {
	const texts = flows.map((f, i) => tabText(f, i + 1, i === activeIdx, Math.max(12, width - 8)));
	const widths = texts.map(visibleWidth);
	const budget = Math.max(1, width - 8);
	let lo = activeIdx, hi = activeIdx, used = widths[activeIdx];
	for (let grow = true; grow;) {
		grow = false;
		if (hi + 1 < texts.length && used + 2 + widths[hi + 1] <= budget) { used += 2 + widths[++hi]; grow = true; }
		if (lo > 0 && used + 2 + widths[lo - 1] <= budget) { used += 2 + widths[--lo]; grow = true; }
	}
	const hidden = (from: number, to: number) => flows.slice(from, to).filter(isHitl).length > 0 ? "!" : "";
	const style = (i: number) => (i === activeIdx ? t.bold(t.fg("accent", texts[i])) : isHitl(flows[i]) ? t.fg("warning", texts[i]) : t.fg("dim", texts[i]));
	const parts: string[] = [];
	if (lo > 0) parts.push(t.fg("dim", `‹${lo}${hidden(0, lo)}`));
	for (let i = lo; i <= hi; i++) parts.push(style(i));
	if (hi < texts.length - 1) parts.push(t.fg("dim", `${texts.length - 1 - hi}${hidden(hi + 1, texts.length)}›`));
	return parts.join("  ");
}

// Layout --------------------------------------------------------------------------------

interface Laid {
	lines: string[];
	flowIds: string[];
	flowId?: string;
	nodeIds: string[];
	selected?: string;
	canExpand: boolean;
	scroll: number;
	page: number;
}

function footerHints(width: number): string {
	const hints = [
		{ text: "1-9/Tab flow", rank: 1 }, { text: "j/k node", rank: 1 }, { text: "Enter expand", rank: 2 },
		{ text: "[/] scroll", rank: 3 }, { text: "r reload", rank: 4 }, { text: "q close", rank: 0 },
	];
	const keep = new Set(hints);
	const joined = () => hints.filter(h => keep.has(h)).map(h => h.text).join(" · ");
	for (const h of [...hints].sort((a, b) => b.rank - a.rank)) {
		if (joined().length <= width) break;
		keep.delete(h);
	}
	return joined();
}

function blueprintNodes(spec: SubGraphSpec): DisplayNode[] {
	return topoNodes(spec.nodes, spec.edges).map((n) => ({ id: n.id, spec: n, status: "pending" as const }));
}

function emptyState(data: FlowManagerData, leftW: number, rightW: number, t: InspectorTheme): { main: string[]; side: string[] } {
	const main: string[] = [];
	const side: string[] = [];
	const row = (spec: WorkflowSpec) => main.push(...wrapWords(`• ${S(spec.id, 80)} · ${S(spec.label, 120)} · ${spec.isolation === "branch_build" ? "build" : "research"} · ${Array.isArray(spec.nodes) ? spec.nodes.length : 0} nodes`, leftW).map((l, i) => (i ? `  ${l}` : l)));
	main.push(t.fg("dim", "No flows have run yet. Showing factory workflow blueprints:"), "", "Available workflows:");
	for (const spec of BUILTIN_WORKFLOWS.values()) row(spec);
	main.push("Custom (.factory/workflows/*.json):");
	if (!data.workflows.length) main.push(t.fg("dim", "  none"));
	for (const spec of data.workflows) if (spec && typeof spec.id === "string") row(spec);

	const sprintWf = BUILTIN_WORKFLOWS.get("sprint-build");
	if (sprintWf && leftW >= 26) {
		main.push("", t.bold(t.fg("accent", `Blueprint: ${sprintWf.id} (branch_build)`)));
		const wfNodes = blueprintNodes(sprintWf);
		main.push(...renderBoxDag(wfNodes, leftW, t, { isOpen: (n) => n.spec?.kind === "loop" }));
		const ticketSg = BUILTIN_SUBGRAPHS.get("ticket-build");
		if (ticketSg && leftW >= 30) {
			main.push(...box(`Sub-Graph: ${ticketSg.id} (tickets · disjoint_parallel)`, renderBoxDag(blueprintNodes(ticketSg), Math.max(22, leftW - 4), t), leftW, t));
		}
	}

	const researchWf = BUILTIN_WORKFLOWS.get("research");
	if (researchWf && rightW >= 26) {
		side.push(t.bold(t.fg("accent", `Blueprint: ${researchWf.id} (read_research)`)));
		side.push(...renderBoxDag(blueprintNodes(researchWf), rightW, t));
	}
	for (const custom of data.workflows) {
		if (custom && typeof custom.id === "string" && Array.isArray(custom.nodes) && rightW >= 26) {
			side.push("", t.bold(t.fg("accent", `Custom: ${S(custom.id, 60)}`)));
			side.push(...renderBoxDag(blueprintNodes(custom), rightW, t));
		}
	}
	return { main, side };
}

function layout(data: FlowManagerData, state: FlowViewState, width: number, opts: FlowRenderOptions): Laid {
	const t = opts.theme ?? PLAIN_THEME;
	const w = Math.max(1, Math.floor(width) || 1);
	const H = opts.maxLines === undefined || !Number.isFinite(opts.maxLines) ? DEFAULT_MAX_LINES : Math.max(1, Math.floor(opts.maxLines));
	const flows = sortFlows(data.checkpoints);
	const activeIdx = Math.max(0, flows.findIndex(f => f.flowId === state.flowId));
	const flow = flows[activeIdx];

	let showHeader = H >= 6;
	let showMeta = H >= 8 && Boolean(flow);
	let showTabs = flows.length > 0;
	let showFooter = true;
	let showMessage = Boolean(state.message);
	const chrome = () => (showHeader ? 1 : 0) + (showMeta ? 1 : 0) + (showTabs ? 1 : 0) + (showFooter ? 1 : 0) + (showMessage ? 1 : 0);
	if (H - chrome() < 1) showMeta = false;
	if (H - chrome() < 1) showHeader = false;
	if (H - chrome() < 1) showMessage = false;
	if (H - chrome() < 1) showFooter = false;
	if (H - chrome() < 1) showTabs = false;
	const body = Math.max(1, H - chrome());

	const split = w >= SPLIT_MIN_WIDTH;
	const leftW = split ? Math.min(78, Math.max(44, Math.floor(w * 0.55))) : w;
	const rightW = split ? Math.max(1, w - leftW - 3) : w;

	let main: string[] = [];
	let side: string[] = [];
	let nodeIds: string[] = [];
	let selected: string | undefined;
	let canExpand = false;

	if (!flow) {
		const emp = emptyState(data, leftW, rightW, t);
		main = emp.main;
		side = split ? emp.side.map((l) => truncateToWidth(l, rightW, "…")) : emp.side;
	} else {
		const spec = resolveWorkflow(data, flow);
		const nodes = flowNodes(spec, flow);
		nodeIds = nodes.map(n => n.id);
		const want = state.selected[flow.flowId];
		selected = want !== undefined && nodeIds.includes(want) ? want : nodeIds[0];
		const selNode = nodes.find(n => n.id === selected);
		canExpand = selNode?.spec?.kind === "loop";
		const isOpen = (n: DisplayNode) => state.expanded.has(expandKey(flow.flowId, n.id));
		if (!nodes.length) main.push(t.fg("dim", "(no nodes recorded for this flow)"));
		else {
			main.push(...pipeline(nodes.map(n => nodeToken(n, t, {
				selected: n.id === selected,
				mark: n.spec?.kind === "loop" ? (isOpen(n) ? "▾" : "▸") : undefined,
			})), leftW));
			if (leftW >= 32 && H >= 14) {
				main.push(...renderBoxDag(nodes, leftW, t, { selectedId: selected, isOpen }));
			}
		}
		if (!spec) {
			main.push("", ...wrapWords(`workflow "${S(flow.workflowId, 80)}" spec not found — showing recorded nodes`, leftW).map(l => t.fg("warning", l)));
			if (ticketList(flow).length) main.push("", ...ticketRows(flow, leftW, t));
		}
		for (const n of nodes) {
			if (n.spec?.kind === "loop" && isOpen(n)) main.push("", ...subGraphBox(data, flow, n.spec, leftW, t));
		}
		side = inspectorLines(data, flow, selNode, spec, rightW, t);
	}

	// Windowing: one scroll offset drives both columns (stacked mode scrolls the concatenation).
	const sep = t.fg("dim", "── inspector ──");
	const stacked = split || !side.length ? main : [...main, "", sep, ...side];
	const total = split ? Math.max(main.length, side.length) : stacked.length;
	const overflow = total > body && body >= 2;
	const win = overflow ? body - 1 : body;
	const maxScroll = Math.max(0, total - win);
	const scroll = Math.min(Math.max(0, Math.floor(state.scroll) || 0), maxScroll);
	const shown = Math.min(win, total - scroll);
	const bodyLines: string[] = [];
	for (let i = 0; i < shown; i++) {
		if (split) bodyLines.push(`${padTo(truncateToWidth(main[scroll + i] ?? "", leftW, "…"), leftW)} ${t.fg("dim", "│")} ${side[scroll + i] ?? ""}`);
		else bodyLines.push(stacked[scroll + i]);
	}
	if (overflow) bodyLines.push(t.fg("dim", `↕ ${scroll + 1}-${scroll + shown} of ${total} · [ ] PgUp/PgDn`));

	const lines: string[] = [];
	if (showHeader) {
		const urgent = flows.filter(isHitl).map(f => S(f.flowId, 60));
		lines.push(`${t.fg("accent", "Π factory manager")} ${t.fg("dim", `· ${flows.length} flow${flows.length === 1 ? "" : "s"}`)}${urgent.length ? ` ${t.fg("warning", `· ! HITL ${urgent.join(", ")}`)}` : ""}`);
	}
	if (showTabs) lines.push(tabStrip(flows, activeIdx, w, t));
	if (showMeta && flow) {
		const wf = resolveWorkflow(data, flow);
		lines.push(t.fg("dim", `${flowGlyph(flow.status)} ${S(flow.status, 20)} · ${flow.isolation === "branch_build" ? `branch_build${flow.targetBranch ? ` → ${S(flow.targetBranch, 60)}` : ""}` : "read_research"} · workflow ${S(flow.workflowId, 60)}${wf ? "" : " (missing)"}${flow.sprint ? ` · sprint ${S(flow.sprint, 40)}` : ""} · panes ${paneCount(flow)}`));
	}
	lines.push(...bodyLines.slice(0, body));
	if (showMessage && state.message) lines.push(t.fg("warning", S(state.message, 300)));
	if (showFooter) lines.push(t.fg("dim", footerHints(w)));
	return {
		lines: lines.slice(0, H).map(l => truncateToWidth(l, w, "…")),
		flowIds: flows.map(f => f.flowId), flowId: flow?.flowId, nodeIds, selected, canExpand, scroll, page: Math.max(1, win - 1),
	};
}

/** Pure render of the flow manager for one data/state at `width` columns (never exceeds `maxLines` lines). */
export function renderFlowManagerView(data: FlowManagerData, state: FlowViewState, width: number, opts: FlowRenderOptions = {}): string[] {
	return layout(data, state, width, opts).lines;
}

// Interactive component -----------------------------------------------------------------

export interface FlowViewDeps {
	load(): FlowManagerData;
	getMaxLines?(): number | undefined;
}

const EMPTY_DATA: FlowManagerData = { checkpoints: [], workflows: [], subgraphs: [] };

export class FlowManagerView {
	readonly state: FlowViewState;
	private data?: FlowManagerData;
	private lastGood?: FlowManagerData;
	private loadError?: string;
	private cache?: { width: number; maxLines?: number; lines: string[] };
	private lastWidth = 80;
	private page = 8;
	private readonly deps: FlowViewDeps;
	private readonly theme: InspectorTheme;
	private readonly close: () => void;

	constructor(deps: FlowViewDeps, theme: InspectorTheme, close: () => void, init: { flowId?: string } = {}) {
		this.deps = deps;
		this.theme = theme;
		this.close = close;
		this.state = newFlowViewState(init);
	}

	invalidate(): void {
		this.cache = undefined;
	}

	refresh(): void {
		this.data = undefined;
		this.invalidate();
	}

	get error(): string | undefined {
		return this.loadError;
	}

	private load(): FlowManagerData {
		if (!this.data) {
			try {
				this.data = this.deps.load();
				this.lastGood = this.data;
				this.loadError = undefined;
			} catch (error) {
				this.loadError = S(error instanceof Error ? error.message : String(error), 200) || "unknown error";
				return this.lastGood ?? EMPTY_DATA;
			}
		}
		return this.data;
	}

	private viewport(): number | undefined {
		try {
			return this.deps.getMaxLines?.();
		} catch {
			return undefined;
		}
	}

	private lay(width: number): Laid {
		const loaded = this.load();
		const state = this.loadError ? { ...this.state, message: `Flow store unavailable: ${this.loadError} · r retry` } : this.state;
		const laid = layout(loaded, state, width, { theme: this.theme, maxLines: this.viewport() });
		this.state.flowId = laid.flowId;
		if (laid.flowId && laid.selected) this.state.selected[laid.flowId] = laid.selected;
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
			return [truncateToWidth(`Flow manager render failed: ${S(error instanceof Error ? error.message : String(error), 200)}`, Math.max(1, width), "…")];
		}
	}

	handleInput(data: string): void {
		try {
			this.handleKey(data);
		} catch (error) {
			this.state.message = `Flow manager error: ${S(error instanceof Error ? error.message : String(error), 200)}`;
		}
		this.invalidate();
	}

	private handleKey(data: string): void {
		if (isKeyRelease(data)) return;
		const repeat = isKeyRepeat(data);
		const parsed = parseKey(data);
		const is = (...ids: Parameters<typeof matchesKey>[1][]) => ids.some(id => parsed === id || matchesKey(data, id));
		const laid = this.lay(this.lastWidth);
		const selectFlow = (id: string | undefined) => {
			if (id === undefined) return;
			this.state.flowId = id;
			this.state.scroll = 0;
			this.state.message = undefined;
		};
		const moveFlow = (delta: number) => {
			if (!laid.flowIds.length) return;
			const at = Math.max(0, laid.flowIds.indexOf(laid.flowId ?? ""));
			selectFlow(laid.flowIds[(at + delta + laid.flowIds.length) % laid.flowIds.length]);
		};
		const moveNode = (delta: number) => {
			if (!laid.flowId || !laid.nodeIds.length) return;
			const at = Math.max(0, laid.nodeIds.indexOf(laid.selected ?? ""));
			this.state.selected[laid.flowId] = laid.nodeIds[(at + delta + laid.nodeIds.length) % laid.nodeIds.length];
			this.state.message = undefined;
		};
		if (/^[1-9]$/.test(data)) {
			const id = laid.flowIds[Number(data) - 1];
			if (id === undefined) this.state.message = `No flow ${data}`;
			else selectFlow(id);
		} else if (is("shift+tab")) moveFlow(-1);
		else if (is("tab")) moveFlow(1);
		else if (is("down", "j", "right", "l")) moveNode(1);
		else if (is("up", "k", "left", "h")) moveNode(-1);
		else if (is("pageDown") || data === "]") {
			this.state.scroll += this.page;
			this.lay(this.lastWidth);
		} else if (is("pageUp") || data === "[") {
			this.state.scroll = Math.max(0, this.state.scroll - this.page);
			this.lay(this.lastWidth);
		} else if (repeat) return;
		else if (is("enter", "space") || data === " ") {
			if (!laid.flowId || !laid.selected) return;
			if (!laid.canExpand) {
				this.state.message = "Only loop nodes expand an inline sub-graph";
				return;
			}
			const key = expandKey(laid.flowId, laid.selected);
			if (this.state.expanded.has(key)) this.state.expanded.delete(key);
			else this.state.expanded.add(key);
			this.state.message = undefined;
		} else if (is("escape", "q")) this.close();
		else if (is("r")) {
			this.refresh();
			this.state.message = undefined;
		}
	}
}

// Slash command -------------------------------------------------------------------------

export function parseFlowArgs(args: string): { flowId?: string } {
	const tokens = args.trim().split(/\s+/).filter(Boolean);
	let flowId: string | undefined;
	for (const tok of tokens) {
		if (tok.startsWith("-")) throw new Error(`Unknown flag ${S(tok, 60)}. ${USAGE}`);
		if (flowId !== undefined) throw new Error(USAGE);
		flowId = tok;
	}
	return { flowId };
}

function loadData(manager: FlowManager): FlowManagerData {
	const { store } = manager;
	return { checkpoints: store.listCheckpoints(), workflows: store.listWorkflowSpecs(), subgraphs: store.listSubGraphSpecs() };
}

function summary(data: FlowManagerData): string {
	const flows = sortFlows(data.checkpoints);
	if (!flows.length) {
		const names = [...BUILTIN_WORKFLOWS.keys(), ...data.workflows.map(w => w?.id)].map(id => S(id, 80)).filter(Boolean);
		return sanitizeText(`Factory manager: no flows.\nAvailable workflows: ${names.join(", ")}`);
	}
	const urgent = flows.filter(isHitl).length;
	const lines = [`Factory manager: ${flows.length} flow(s)${urgent ? `, ${urgent} need you (! HITL)` : ""}.`];
	flows.forEach((flow, i) => {
		const tab = tabText(flow, i + 1, false, 200);
		lines.push(`${S(flow.flowId, 120)} [${S(flow.status, 20)}] ${S(flow.targetRef, 200)}`.trim(), `  ${tab}`);
		const tickets = ticketList(flow);
		for (const tk of tickets.slice(0, 40)) {
			lines.push(`    ${statusGlyph(tk.status)} ${S(tk.ticketKey, 120)} [${S(tk.status, 20)}]${tk.activePaneId ? ` ${paneBadge(tk.activePaneId)}` : ""}${tk.publishedCommit ? ` published ${short(tk.publishedCommit)}` : ""}${tk.lastError ? ` ✗ ${S(tk.lastError, 160)}` : ""}`);
		}
		if (tickets.length > 40) lines.push(`    … ${tickets.length - 40} more`);
	});
	return sanitizeText(lines.join("\n"));
}

export async function openFlowView(manager: FlowManager, args: string, ctx: ExtensionContext): Promise<void> {
	const { flowId } = parseFlowArgs(args);
	const first = loadData(manager);
	if (flowId !== undefined && !first.checkpoints.some(f => f.flowId === flowId)) throw new Error(`Flow ${S(flowId, 80)} not found`);
	if (!ctx.hasUI || typeof ctx.ui.custom !== "function") {
		ctx.ui.notify(summary(first), "info");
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
			const view = new FlowManagerView({
				load: () => loadData(manager),
				getMaxLines: () => {
					const max = outerMaxRows();
					return max !== undefined && max >= 6 ? max - 2 : max;
				},
			}, theme, finish, { flowId });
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
