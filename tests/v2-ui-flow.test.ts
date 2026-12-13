import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";

import { FlowManager } from "../extensions/pi-factory/v2/flow/index.ts";
import {
	FlowManagerView,
	newFlowViewState,
	openFlowView,
	parseFlowArgs,
	renderFlowManagerView,
	sortFlows,
	type FlowManagerData,
} from "../extensions/pi-factory/v2/ui/flow-view.ts";
import type { FlowCheckpoint, NodeRunState, SubGraphSpec, TicketRunState, WorkflowSpec } from "../extensions/pi-factory/v2/types.ts";

const ANSI_THEME = {
	fg: (color: string, text: string) => `\x1b[3${color.length % 8}m${text}\x1b[39m`,
	bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
};
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const CONTROL_RE = /[\x00-\x1f\x7f-\x9f]/;
const WIDTHS = Array.from({ length: 109 }, (_, i) => 32 + i);
const TS = "2026-01-01T00:00:00.000Z";
const SHA = "a".repeat(64);

function ns(nodeId: string, status: NodeRunState["status"], extra: Partial<NodeRunState> = {}): NodeRunState {
	return { nodeId, status, ...extra };
}
function trs(ticketKey: string, status: TicketRunState["status"], extra: Partial<TicketRunState> = {}): TicketRunState {
	return { ticketKey, status, ...extra };
}
function flow(flowId: string, over: Partial<FlowCheckpoint> = {}): FlowCheckpoint {
	return {
		version: 1, flowId, workflowId: "sprint-build", workflowSha256: SHA, isolation: "branch_build", status: "running",
		targetBranch: "factory/v2-sprint", nodes: {}, tickets: {}, createdAt: TS, updatedAt: TS, ...over,
	};
}
function data(checkpoints: FlowCheckpoint[], over: Partial<FlowManagerData> = {}): FlowManagerData {
	return { checkpoints, workflows: [], subgraphs: [], ...over };
}

const BUILD = flow("build-1", {
	status: "running",
	nodes: {
		ticketize: ns("ticketize", "done", { outputs: { tickets: { kind: "TicketBatch", id: "batch-1", sha256: "deadbeef".repeat(8) } } }),
		approve: ns("approve", "done"),
		tickets: ns("tickets", "running"),
		state: ns("state", "pending"),
	},
	tickets: {
		"T-1": trs("T-1", "done", { baseHead: "1111111aaaa", publishedCommit: "2222222bbbb" }),
		"T-2": trs("T-2", "in_progress", { activePaneId: "%7", baseHead: "1111111aaaa", nodes: { build: ns("build", "running") } }),
		"T-3": trs("T-3", "needs_you", { activePaneId: "%9", baseHead: "1111111aaaa", lastError: "needs a human" }),
	},
	updatedAt: "2026-01-02T00:00:00.000Z",
});
const RESEARCH = flow("council-2", {
	workflowId: "research", isolation: "read_research", targetBranch: undefined, status: "completed",
	nodes: { recon: ns("recon", "done"), council: ns("council", "done"), finding: ns("finding", "done"), propose: ns("propose", "done") },
});
const HITL_BG = flow("bg-hitl", {
	workflowId: "research", isolation: "read_research", targetBranch: undefined, status: "running",
	tickets: { "H-1": trs("H-1", "needs_you") },
	updatedAt: "2026-01-03T00:00:00.000Z",
});

const ONCE_WF: WorkflowSpec = {
	version: 1, id: "once-wf", label: "Once", isolation: "branch_build", inputs: {}, outputs: {}, edges: [],
	nodes: [{ id: "loop1", kind: "loop", over: "once", subgraph: "mini" }, { id: "after", kind: "memory", op: "write", tier: "state" }],
};
const MINI_SG: SubGraphSpec = {
	version: 1, id: "mini", label: "Mini", inputs: {}, outputs: {},
	nodes: [{ id: "alpha", kind: "agent", impl: "recon" }, { id: "beta", kind: "gate", via: "cmd" }],
	edges: [["alpha.x", "beta.x"]],
};
const ONCE_FLOW = flow("once-flow", {
	workflowId: "once-wf",
	nodes: {
		loop1: ns("loop1", "running"), after: ns("after", "pending"),
		"loop1/alpha": ns("loop1/alpha", "done"), "loop1/beta": ns("loop1/beta", "needs_you"),
	},
});
const ONCE_DATA = data([ONCE_FLOW], { workflows: [ONCE_WF], subgraphs: [MINI_SG] });

function git(cwd: string, ...args: string[]): void {
	execFileSync("git", args, { cwd, stdio: "ignore" });
}
function makeProject(t: TestContext): { cwd: string; manager: FlowManager } {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pf-v2-flow-"));
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	git(cwd, "init", "-q", "-b", "main");
	git(cwd, "config", "user.name", "Flow test");
	git(cwd, "config", "user.email", "test@example.com");
	git(cwd, "config", "commit.gpgsign", "false");
	fs.writeFileSync(path.join(cwd, "README.md"), "base\n");
	git(cwd, "add", "README.md");
	git(cwd, "commit", "-qm", "initial");
	const manager = new FlowManager(cwd);
	manager.initProject();
	return { cwd, manager };
}

function view(d: FlowManagerData, opts: { maxLines?: number; flowId?: string } = {}) {
	let closed = false;
	const v = new FlowManagerView({ load: () => d, getMaxLines: () => opts.maxLines }, ANSI_THEME, () => { closed = true; }, { flowId: opts.flowId });
	return { v, closed: () => closed };
}
const screen = (v: FlowManagerView, w = 120) => v.render(w).map(strip).join("\n");

function fakeCtx(cwd: string, opts: { hasUI: boolean; script?: (c: { handleInput(d: string): void; render(w: number): string[] }) => void }) {
	const notices: Array<{ text: string; level?: string }> = [];
	let overlays = 0;
	const ctx = {
		cwd,
		hasUI: opts.hasUI,
		ui: {
			notify: (message: string, level?: string) => { notices.push({ text: message, level }); },
			custom: (factory: (...a: unknown[]) => { handleInput(d: string): void; render(w: number): string[] }, options: { overlay?: boolean; overlayOptions?: unknown }) =>
				new Promise<void>(resolve => {
					overlays++;
					assert.equal(options.overlay, true);
					assert.ok(options.overlayOptions);
					const raw = factory({ requestRender() {} }, ANSI_THEME, {}, () => resolve());
					raw.render(100);
					opts.script?.({ render: w => raw.render(w), handleInput: d => { raw.handleInput(d); raw.render(100); } });
				}),
		},
	} as unknown as ExtensionContext;
	return { ctx, notices, overlays: () => overlays };
}

// ── V4:flow-tabs ───────────────────────────────────────────────────────────────────────

describe("V4:flow-tabs multi-flow header", () => {
	const multi = data([BUILD, RESEARCH, HITL_BG]);

	test("sorting surfaces HITL, then running, then finished, deterministically", () => {
		assert.deepEqual(sortFlows(multi.checkpoints).map(f => f.flowId), ["bg-hitl", "build-1", "council-2"]);
		assert.deepEqual(sortFlows([...multi.checkpoints].reverse()).map(f => f.flowId), ["bg-hitl", "build-1", "council-2"]);
	});

	test("renders tabs with index, id, isolation, branch, status glyph, pane count and HITL badge", () => {
		const lines = renderFlowManagerView(multi, newFlowViewState({ flowId: "build-1" }), 140).map(strip);
		const tabs = lines.find(l => l.includes("[2 ▸ build: build-1"))!;
		assert.ok(tabs, lines.join("\n"));
		assert.match(tabs, /\[1 research: bg-hitl[^\]]*! HITL\]/);
		assert.match(tabs, /⎇factory\/v2-sprint/);
		assert.match(tabs, /▣2/);
		assert.match(tabs, /\[3 research: council-2 ✓\]/);
		assert.ok(!/\[2 ▸ build:[^\]]*HITL/.test(tabs) === false, "build-1 has a needs_you ticket so it also carries the badge");
	});

	test("cross-flow HITL badge is visible while viewing a different flow", () => {
		const text = strip(renderFlowManagerView(multi, newFlowViewState({ flowId: "council-2" }), 140).join("\n"));
		assert.match(text, /! HITL bg-hitl/);
		assert.match(text, /bg-hitl[^\]]*! HITL\]/);
	});

	test("flow status needs_you alone also raises the badge", () => {
		const d = data([flow("solo", { status: "needs_you" }), RESEARCH]);
		assert.match(strip(renderFlowManagerView(d, newFlowViewState(), 120).join("\n")), /solo[^\]]*! HITL\]/);
	});

	test("1..9 and Tab / Shift+Tab switch the active flow", () => {
		const { v } = view(multi);
		assert.match(screen(v, 140), /\[1 ▸ research: bg-hitl/);
		v.handleInput("2");
		assert.match(screen(v, 140), /\[2 ▸ build: build-1/);
		v.handleInput("3");
		assert.match(screen(v, 140), /\[3 ▸ research: council-2/);
		v.handleInput("\t");
		assert.match(screen(v, 140), /\[1 ▸ research: bg-hitl/);
		v.handleInput("\x1b[Z");
		assert.match(screen(v, 140), /\[3 ▸ research: council-2/);
		v.handleInput("9");
		assert.match(screen(v, 140), /No flow 9/);
		assert.match(screen(v, 140), /\[3 ▸ research: council-2/);
	});

	test("empty state lists builtin and custom workflows", () => {
		const custom: WorkflowSpec = { ...ONCE_WF, id: "my-custom", label: "My custom" };
		const text = strip(renderFlowManagerView(data([], { workflows: [custom] }), newFlowViewState(), 100).join("\n"));
		assert.match(text, /No flows have run yet/);
		assert.match(text, /sprint-build/);
		assert.match(text, /research/);
		assert.match(text, /my-custom/);
		const bare = strip(renderFlowManagerView(data([]), newFlowViewState(), 100).join("\n"));
		assert.match(bare, /none/);
	});

	test("pre-selects the requested flow and 10+ flows keep the active tab visible", () => {
		const many = data(Array.from({ length: 12 }, (_, i) => flow(`f${String(i).padStart(2, "0")}`, { status: "completed", updatedAt: `2026-02-${String(i + 1).padStart(2, "0")}T00:00:00.000Z` })));
		const { v } = view(many, { flowId: "f00" });
		const text = screen(v, 90);
		assert.match(text, /▸ build: f00/);
		assert.match(text.split("\n").find(l => l.includes("▸")) ?? "", /‹/);
	});
});

// ── workflow canvas ────────────────────────────────────────────────────────────────────

describe("workflow DAG canvas", () => {
	test("renders topological pipeline with live node statuses", () => {
		const text = strip(renderFlowManagerView(data([BUILD]), newFlowViewState(), 200, { maxLines: 40 }).join("\n"));
		const flat = text.replace(/\s*│[^\n]*/g, "").replace(/\s+/g, " ");
		assert.match(flat, /»\[✓ ticketize \(agent:ticketizer\)\] ──▶ \[✓ approve \(gate:human\)\] ──▶ \[● tickets \(loop:tickets\) ▸\] ──▶ \[○ state \(memory:write\)\]/);
	});

	test("j/k and arrows select nodes; inspector shows artifact kind, id and short sha", () => {
		const { v } = view(data([BUILD]), { maxLines: 40 });
		assert.match(screen(v), /Node ticketize/);
		assert.match(screen(v), /tickets: TicketBatch batch-1 sha deadbeef\b/);
		v.handleInput("j");
		assert.match(screen(v), /Node approve/);
		assert.match(screen(v), /tickets: TicketBatch batch-1 sha deadbeef ←[\s\S]*│ ticketize\.tickets/);
		v.handleInput("j"); v.handleInput("j");
		assert.match(screen(v), /Node state/);
		assert.match(screen(v), /verdict: \(not produced yet\)/);
		v.handleInput("k"); v.handleInput("k"); v.handleInput("k");
		v.handleInput("k");
		assert.match(screen(v), /Node state/, "wraps");
		v.handleInput("\x1b[C");
		assert.match(screen(v), /Node ticketize/);
	});

	test("falls back to checkpoint nodes when the workflow spec is missing", () => {
		const orphan = flow("orphan", { workflowId: "deleted-wf", nodes: { a: ns("a", "done"), b: ns("b", "failed"), "b/child": ns("b/child", "done") }, tickets: { "X-1": trs("X-1", "in_progress", { activePaneId: "%2" }) } });
		const { v } = view(data([orphan]), { maxLines: 40 });
		const text = screen(v);
		assert.match(text, /spec not found/);
		assert.match(text, /\[✓ a\] ──▶ \[✗ b\]/);
		assert.ok(!text.includes("b/child]"));
		assert.match(text, /X-1/);
		assert.match(text, /\(missing\)/);
	});

	test("malformed checkpoints never crash the view", () => {
		const bad = { ...flow("bad"), nodes: undefined, tickets: undefined } as unknown as FlowCheckpoint;
		const { v } = view(data([bad]));
		assert.doesNotThrow(() => v.render(100));
		assert.match(screen(v), /bad/);
	});
});

// ── V3:inline-container ────────────────────────────────────────────────────────────────

describe("V3:inline-container sub-graph expansion", () => {
	test("Enter / Space toggles a double-bordered scoped sub-graph for loop over once", () => {
		const { v } = view(ONCE_DATA, { maxLines: 40 });
		assert.ok(!screen(v).includes("╔"));
		assert.match(screen(v), /Node loop1/);
		v.handleInput("\r");
		const lines = v.render(120).map(strip);
		const top = lines.findIndex(l => l.includes("╔══ Sub-Graph: mini (once)"));
		const bottom = lines.findIndex(l => l.includes("╚═"));
		assert.ok(top >= 0 && bottom > top, lines.join("\n"));
		const inside = lines.slice(top, bottom + 1).join("\n");
		assert.match(inside, /\[✓ alpha \(agent:recon\)\] ──▶ \[! beta \(gate:cmd\)\]/);
		assert.match(inside, /║/);
		assert.ok(!inside.includes("Tickets ("), "once loops have no ticket table");
		// the box is below the pipeline canvas
		assert.ok(lines.findIndex(l => l.includes("loop1 (loop:once)")) < top);
		v.handleInput(" ");
		assert.ok(!screen(v).includes("╔"));
	});

	test("Enter on a non-loop node does not expand", () => {
		const { v } = view(ONCE_DATA, { maxLines: 40 });
		v.handleInput("j");
		v.handleInput("\r");
		assert.ok(!screen(v).includes("╔"));
		assert.match(screen(v), /Only loop nodes/);
	});

	test("loop over tickets shows template nodes and the live per-ticket table", () => {
		const { v } = view(data([BUILD]), { maxLines: 60 });
		v.handleInput("j");
		v.handleInput("j");
		assert.match(screen(v), /Node tickets/);
		v.handleInput("\r");
		const text = screen(v, 140);
		assert.match(text, /╔══ Sub-Graph: ticket-build \(tickets\)/);
		assert.match(text, /\[○ build \(agent:build_review\)\]|\[● build \(agent:build_review\)\]/);
		assert.match(text, /! T-3 needs_you \[%9\] ! HITL/);
		assert.match(text, /● T-2 in_progress \[%7\]/);
		assert.match(text, /published 2222222b/);
		assert.match(text, /✗ needs a human/);
		assert.match(text, /base moved: T-1 published 2222222b \(base 1111111a\)/);
		assert.match(text, /╚═+╝/);
	});

	test("missing sub-graph spec falls back to recorded scoped nodes", () => {
		const f = flow("nosg", { workflowId: "once-wf", nodes: { loop1: ns("loop1", "running"), "loop1/zeta": ns("loop1/zeta", "failed") } });
		const { v } = view(data([f], { workflows: [ONCE_WF] }), { maxLines: 40 });
		v.handleInput("\r");
		const text = screen(v);
		assert.match(text, /╔══ Sub-Graph: mini \(once\)/);
		assert.match(text, /spec "mini" not found/);
		assert.match(text, /\[✗ zeta\]/);
	});

	test("expansion state is kept per flow and survives reload", () => {
		const { v } = view(data([ONCE_FLOW, BUILD], { workflows: [ONCE_WF], subgraphs: [MINI_SG] }), { maxLines: 40, flowId: "once-flow" });
		v.handleInput("\r");
		assert.ok(screen(v).includes("╔"));
		v.handleInput("r");
		assert.ok(screen(v).includes("╔"));
		v.handleInput("1");
		assert.ok(!screen(v).includes("╔══ Sub-Graph: mini"));
		v.handleInput("2");
		assert.ok(screen(v).includes("╔══ Sub-Graph: mini"), "expansion restored when returning to the flow");
	});
});

// ── responsive ─────────────────────────────────────────────────────────────────────────

describe("responsive layout and viewport safety", () => {
	test(">= 86 splits canvas and inspector; < 86 stacks", () => {
		const d = data([BUILD]);
		const wide = renderFlowManagerView(d, newFlowViewState(), 120, { maxLines: 30 }).map(strip);
		assert.ok(wide.some(l => l.includes("│") && l.includes("Node ticketize")), wide.join("\n"));
		const edge = renderFlowManagerView(d, newFlowViewState(), 86, { maxLines: 30 }).map(strip);
		assert.ok(edge.some(l => l.includes("│") && l.includes("Node ticketize")));
		const narrow = renderFlowManagerView(d, newFlowViewState(), 85, { maxLines: 40 }).map(strip);
		assert.ok(!narrow.some(l => l.includes("│")), narrow.join("\n"));
		assert.ok(narrow.some(l => l === "── inspector ──"));
		assert.ok(narrow.findIndex(l => l.includes("Node ticketize")) > narrow.findIndex(l => l.includes("[✓ ticketize")));
	});

	test("every line fits for widths 32..140, with ANSI theme, expansion and hostile strings", () => {
		const hostile = flow("evil\x1b[31m-id\x07", {
			workflowId: "research", isolation: "read_research", status: "needs_you", lastError: "\x1b]0;pwn\x07bad\nerror",
			nodes: { recon: ns("recon", "failed", { lastError: "x\x1b[2Jy" }) },
			tickets: { "ti\x1bck": trs("ti\x1bck", "needs_you", { activePaneId: "%1\x07", lastError: "e\x1b[31m".repeat(50) }) },
		});
		const d = { ...data([BUILD, RESEARCH, HITL_BG, hostile, ONCE_FLOW], { workflows: [ONCE_WF], subgraphs: [MINI_SG] }) };
		for (const maxLines of [undefined, 3, 6, 12]) {
			for (const id of ["build-1", "once-flow", hostile.flowId]) {
				const { v } = view(d, { maxLines, flowId: id });
				v.handleInput("j"); v.handleInput("j"); v.handleInput("\r"); v.handleInput("k"); v.handleInput("\r");
				for (const w of WIDTHS) {
					const lines = v.render(w);
					if (maxLines !== undefined) assert.ok(lines.length <= maxLines, `${lines.length} > ${maxLines} @${w}`);
					for (const line of lines) {
						assert.ok(visibleWidth(line) <= w, `w=${w} vis=${visibleWidth(line)}: ${strip(line)}`);
						assert.ok(!CONTROL_RE.test(strip(line)), `control char @${w}: ${JSON.stringify(strip(line))}`);
					}
				}
			}
		}
		const empty = view(data([]));
		for (const w of WIDTHS) for (const line of empty.v.render(w)) assert.ok(visibleWidth(line) <= w);
	});

	test("hostile dynamic strings are sanitized", () => {
		const hostile = flow("evil\x1b[31m-id", { tickets: { "k\x07ey": trs("k\x07ey", "needs_you", { lastError: "\x1b]0;pwn\x07oops" }) } });
		const { v } = view(data([hostile]), { maxLines: 40 });
		v.handleInput("j"); v.handleInput("j"); v.handleInput("\r");
		const all = v.render(140).join("\n");
		assert.ok(!all.includes("\x07") && !all.includes("]0;"));
		assert.ok(!/\x1b\[31m-id/.test(all));
	});

	test("[ / ] and PgUp/PgDn make every ticket row reachable in a short viewport", () => {
		const tickets: Record<string, TicketRunState> = {};
		for (let i = 1; i <= 30; i++) tickets[`K-${String(i).padStart(2, "0")}`] = trs(`K-${String(i).padStart(2, "0")}`, i === 30 ? "needs_you" : "in_progress", i === 30 ? { lastError: "last row error" } : {});
		const big = flow("big", { nodes: { tickets: ns("tickets", "running") }, tickets });
		for (const w of [120, 70]) {
			const { v } = view(data([big]), { maxLines: 10 });
			v.handleInput("j"); v.handleInput("j"); v.handleInput("\r");
			const seen = new Set<string>();
			let everything = "";
			for (let i = 0; i < 80; i++) {
				const lines = v.render(w);
				everything += strip(lines.join("\n"));
				assert.ok(lines.length <= 10);
				for (const l of lines) for (const m of strip(l).matchAll(/K-\d\d/g)) seen.add(m[0]);
				v.handleInput("]");
			}
			for (let i = 1; i <= 30; i++) assert.ok(seen.has(`K-${String(i).padStart(2, "0")}`), `K-${i} reachable @${w}`);
			assert.match(everything, /last row error/);
			for (let i = 0; i < 80; i++) v.handleInput("\x1b[5~");
			assert.match(screen(v, w), /↕ 1-/);
		}
	});

	test("r reloads from the store and q / Escape close", () => {
		let current = data([flow("one")]);
		let closed = 0;
		const v = new FlowManagerView({ load: () => current }, ANSI_THEME, () => { closed++; });
		assert.match(screen(v), /one/);
		current = data([flow("one"), flow("two")]);
		assert.ok(!screen(v).includes("two"));
		v.handleInput("r");
		assert.match(screen(v), /two/);
		v.handleInput("q");
		v.handleInput("\x1b");
		assert.equal(closed, 2);
	});

	test("a throwing store keeps the last good data and reports the error", () => {
		let fail = false;
		const v = new FlowManagerView({ load: () => { if (fail) throw new Error("disk\x1b[31m gone"); return data([flow("keep")]); } }, ANSI_THEME, () => {});
		assert.match(screen(v), /keep/);
		fail = true;
		v.handleInput("r");
		const text = screen(v);
		assert.match(text, /keep/);
		assert.match(text, /Flow store unavailable: disk/);
		assert.ok(!text.includes("\x1b[31m gone"));
	});
});

// ── command ────────────────────────────────────────────────────────────────────────────

describe("openFlowView command", () => {
	test("parseFlowArgs rejects unknown flags and extra positionals", () => {
		assert.deepEqual(parseFlowArgs("  abc "), { flowId: "abc" });
		assert.deepEqual(parseFlowArgs(""), { flowId: undefined });
		assert.throws(() => parseFlowArgs("--nope"), /Unknown flag --nope/);
		assert.throws(() => parseFlowArgs("-x"), /Unknown flag -x/);
		assert.throws(() => parseFlowArgs("a b"), /Usage/);
	});

	test("rejects unknown flags and unknown flow ids", async t => {
		const { cwd, manager } = makeProject(t);
		const { ctx, overlays } = fakeCtx(cwd, { hasUI: true });
		await assert.rejects(openFlowView(manager, "--nope", ctx), /Unknown flag --nope/);
		await assert.rejects(openFlowView(manager, "ghost", ctx), /not found/);
		assert.equal(overlays(), 0);
	});

	test("!hasUI prints a clean sanitized multi-flow + ticket summary", async t => {
		const { cwd, manager } = makeProject(t);
		const { ctx, notices, overlays } = fakeCtx(cwd, { hasUI: false });
		await openFlowView(manager, "", ctx);
		assert.match(notices[0].text, /no flows/);
		assert.match(notices[0].text, /sprint-build/);
		manager.store.saveCheckpoint(BUILD);
		manager.store.saveCheckpoint(flow("other", { workflowId: "research", isolation: "read_research", tickets: { Z1: trs("Z1", "done", { lastError: "bad\x1b[2J\x07 thing" }) } }));
		await openFlowView(manager, "", ctx);
		const text = notices[1].text;
		assert.match(text, /2 flow\(s\), 1 need you/);
		assert.match(text, /build-1/);
		assert.match(text, /! T-3 \[needs_you\] \[%9\]/);
		assert.ok(!CONTROL_RE.test(text.replace(/\n/g, "")) && !text.includes("\x1b"));
		assert.equal(overlays(), 0);
	});

	test("hasUI opens the overlay with real store data, honours <flowId>, and closes on q", async t => {
		const { cwd, manager } = makeProject(t);
		manager.store.saveCheckpoint(BUILD);
		manager.store.saveCheckpoint(RESEARCH);
		let seen = "";
		const { ctx, overlays } = fakeCtx(cwd, { hasUI: true, script: c => { seen = c.render(120).map(strip).join("\n"); c.handleInput("q"); } });
		await openFlowView(manager, "council-2", ctx);
		assert.equal(overlays(), 1);
		assert.match(seen, /\[2 ▸ research: council-2/);
		assert.match(seen, /\[✓ recon \(agent:recon\)\]/);
	});
});
