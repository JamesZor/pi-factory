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
	BRIEF_MAX_BYTES,
	openBoard,
	parseBoardArgs,
	ProjectBoardView,
	readBriefSafely,
	renderProjectBoard,
	ticketDetailLines,
	type BoardState,
	type BriefResult,
} from "../extensions/pi-factory/v2/ui/board.ts";
import { renderBoxSwimlanes, summarizeSwimlanes } from "../extensions/pi-factory/v2/ui/swimlanes.ts";
import type { ProjectSnapshot, TicketRecord } from "../extensions/pi-factory/v2/types.ts";

// ── helpers ────────────────────────────────────────────────────────────────────────────

const ANSI_THEME = {
	fg: (color: string, text: string) => `\x1b[3${color.length % 8}m${text}\x1b[39m`,
	bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
};
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const CONTROL_RE = /[\x00-\x1f\x7f-\x9f]/;

function tk(key: string, over: Partial<TicketRecord> = {}): TicketRecord {
	return {
		key, name: key.toLowerCase(), title: `Title of ${key}`, kind: "feature", status: "draft", blockedBy: [], owns: [],
		rev: 1, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", ...over,
	};
}

function snap(tickets: TicketRecord[], over: Partial<ProjectSnapshot> = {}): ProjectSnapshot {
	return {
		config: { version: 1, preset: "git-hybrid", createdAt: "2026-01-01T00:00:00.000Z" },
		tickets, sprints: [], findings: [], decisions: [], approvedSpecs: {}, errors: [], lamportClock: 0, ...over,
	};
}

const RICH = snap([
	tk("E1", { kind: "epic", title: "Epic one" }),
	tk("E1-01", { parentKey: "E1", kind: "chore", title: "Sub container one", sprint: "S1" }),
	tk("E1-01a", { parentKey: "E1-01", status: "done", title: "Nested leaf done", sprint: "S1" }),
	tk("E1-01b", { parentKey: "E1-01", status: "needs_you", blockedBy: ["E1-01a"], title: "Nested leaf hitl", sprint: "S1", activePaneId: "%14" }),
	tk("E1-05", { parentKey: "E1", status: "ready", blockedBy: ["E1-06"], title: "Dependent leaf", sprint: "S2", lastError: "boom" }),
	tk("E1-06", { parentKey: "E1", status: "done", title: "Dependency leaf", sprint: "S2" }),
	tk("E2", { kind: "epic", title: "Empty epic", sprint: "S9" }),
	tk("R-1", { kind: "research", status: "ready", title: "Standalone research" }),
	tk("B-1", { kind: "bug", status: "in_progress", title: "Standalone bug", activePaneId: "%3", sprint: "S1" }),
], { errors: [{ ticketKey: "E1-05", code: "missing_blocker", message: "bad" }] });

const WIDTHS = Array.from({ length: 111 }, (_, i) => 30 + i);

function git(cwd: string, ...args: string[]): void {
	execFileSync("git", args, { cwd, stdio: "ignore" });
}

function makeProject(t: TestContext): { cwd: string; manager: FlowManager } {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pf-v2-board-"));
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	git(cwd, "init", "-q", "-b", "main");
	git(cwd, "config", "user.name", "Board test");
	git(cwd, "config", "user.email", "test@example.com");
	git(cwd, "config", "commit.gpgsign", "false");
	fs.writeFileSync(path.join(cwd, "README.md"), "base\n");
	git(cwd, "add", "README.md");
	git(cwd, "commit", "-qm", "initial");
	const manager = new FlowManager(cwd);
	manager.initProject();
	return { cwd, manager };
}

function fakeCtx(cwd: string, opts: { hasUI: boolean; rows?: number; script?: (c: { handleInput(d: string): void; render(w: number): string[] }) => void }) {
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
					const raw = factory({ requestRender() {}, terminal: opts.rows === undefined ? undefined : { rows: opts.rows } }, ANSI_THEME, {}, () => resolve());
					raw.render(100);
					opts.script?.({ render: w => raw.render(w), handleInput: d => { raw.handleInput(d); raw.render(100); } });
				}),
		},
	} as unknown as ExtensionContext;
	return { ctx, notices, overlays: () => overlays };
}

function view(snapshot: ProjectSnapshot, opts: { maxLines?: number; readBrief?: (t: TicketRecord) => BriefResult; init?: { sprint?: string; ticketKey?: string } } = {}) {
	let closed = false;
	const v = new ProjectBoardView({
		getSnapshot: () => snapshot,
		readBrief: opts.readBrief ?? (() => ({ ok: false, reason: "no brief" })),
		getMaxLines: () => opts.maxLines,
	}, ANSI_THEME, () => { closed = true; }, opts.init);
	return { v, closed: () => closed };
}

const plain = (lines: string[]) => lines.map(strip);

// ── swimlanes ──────────────────────────────────────────────────────────────────────────

describe("summarizeSwimlanes (kept stub)", () => {
	test("projects key/status/title rows", () => {
		assert.deepEqual(summarizeSwimlanes([tk("A-1", { status: "ready" })]), ["A-1 [ready] Title of A-1"]);
	});
});

describe("renderBoxSwimlanes", () => {
	test("renders epics as boxes with rollup, counts and every ticket exactly once", () => {
		const lines = plain(renderBoxSwimlanes(RICH, { width: 110 }));
		const text = lines.join("\n");
		assert.match(text, /┌─ .*Epic E1: Epic one/);
		assert.match(text, /Epic E2: Empty epic/, "an empty epic keeps its header");
		assert.match(text, /Backlog \(2\)/);
		for (const t of RICH.tickets) assert.equal(text.split(t.key).length - 1 >= 1, true, `${t.key} appears`);
		// done/total leaf count: E1 has E1-01a(done), E1-01b, E1-05, E1-06(done) => 2/4
		assert.match(lines.find(l => l.includes("Epic E1:"))!, /2\/4/);
		// nested container header is grouped inside its parent box
		const e1 = lines.findIndex(l => l.includes("Epic E1:"));
		const sub = lines.findIndex(l => l.includes("E1-01: Sub container one"));
		const e2 = lines.findIndex(l => l.includes("Epic E2:"));
		assert.ok(e1 < sub && sub < e2);
		assert.match(lines[sub], /^│ +▾/);
		assert.match(lines[sub], /1\/2/);
		assert.ok(lines.findIndex(l => l.includes("E1-01a")) > sub, "nested leaves render under their sub-container");
	});

	test("nested E1 -> E1-01 -> E1-01a chain is never dropped", () => {
		const chain = snap([tk("E1", { kind: "epic" }), tk("E1-01", { parentKey: "E1", kind: "chore" }), tk("E1-01a", { parentKey: "E1-01" })]);
		const text = plain(renderBoxSwimlanes(chain, { width: 70 })).join("\n");
		for (const key of ["E1:", "E1-01:", "E1-01a"]) assert.ok(text.includes(key), key);
	});

	test("leaf cards follow dependency order with ──▶ connectors", () => {
		const dag = snap([
			tk("E1", { kind: "epic" }),
			tk("E1-05", { parentKey: "E1", status: "in_progress", blockedBy: ["E1-01"] }),
			tk("E1-01", { parentKey: "E1", status: "done" }),
		]);
		const line = plain(renderBoxSwimlanes(dag, { width: 120 })).find(l => l.includes("E1-01 ") && l.includes("E1-05"))!;
		assert.ok(line, "both cards on one row");
		assert.match(line, /\[✓ E1-01[^\]]*\]──▶\[● E1-05/);
	});

	test("rolled-up urgency badges appear on epic headers (HITL, pane, quarantine)", () => {
		const lines = plain(renderBoxSwimlanes(RICH, { width: 120 }));
		const header = lines.find(l => l.includes("Epic E1:"))!;
		assert.match(header, /! HITL×1/);
		assert.match(header, /%pane×1/);
		assert.match(header, /⚠ err×1/);
		const sub = lines.find(l => l.includes("E1-01: Sub container"))!;
		assert.match(sub, /! HITL×1/);
		assert.doesNotMatch(sub, /err/);
		const leaf = lines.find(l => l.includes("E1-01b"))!;
		assert.match(leaf, /! HITL/);
		assert.match(leaf, /%14/);
		assert.match(lines.find(l => l.includes("E1-05"))!, /⚠ err/);
		assert.match(lines.find(l => l.includes("B-1"))!, /%3/);
	});

	test("standalone unparented leaves land in the Backlog row below the epics", () => {
		const lines = plain(renderBoxSwimlanes(RICH, { width: 100 }));
		const backlog = lines.findIndex(l => l.includes("Backlog"));
		assert.ok(backlog > lines.findIndex(l => l.includes("Epic E2:")));
		const tail = lines.slice(backlog).join("\n");
		assert.ok(tail.includes("R-1") && tail.includes("B-1"));
		assert.ok(!tail.includes("E1-05"));
	});

	test("long keys wrap across lines instead of being clipped", () => {
		const key = "VERY-LONG-TICKET-KEY-ABCDEFGHIJKLMNOPQRSTUVWXYZ-0123456789";
		const lines = plain(renderBoxSwimlanes(snap([tk(key, { title: "tiny" })]), { width: 30 }));
		for (const l of lines) assert.ok(visibleWidth(l) <= 30);
		const joined = lines.map(l => l.replace(/[│┌┐└┘─\s\[\]▸]/g, "")).join("");
		assert.ok(joined.includes(key.replace(/-/g, "")) || joined.replace(/-/g, "").includes(key.replace(/-/g, "")), "all key characters present");
	});

	test("filters keep matching epics visible and hide the rest", () => {
		const sprint = plain(renderBoxSwimlanes(RICH, { width: 100, sprintFilter: "S2" })).join("\n");
		assert.ok(sprint.includes("E1-05") && sprint.includes("E1-06"));
		assert.ok(!sprint.includes("E1-01a") && !sprint.includes("R-1") && !sprint.includes("B-1"));
		assert.ok(sprint.includes("Epic E1:"), "ancestor epic stays");
		// E2 itself matches sprint S9 even with zero children
		const own = plain(renderBoxSwimlanes(RICH, { width: 100, sprintFilter: "S9" })).join("\n");
		assert.ok(own.includes("Epic E2:") && !own.includes("Epic E1:"));
		const backlogOnly = plain(renderBoxSwimlanes(RICH, { width: 100, sprintFilter: "backlog" })).join("\n");
		assert.ok(backlogOnly.includes("R-1") && !backlogOnly.includes("B-1"));
		const ready = plain(renderBoxSwimlanes(RICH, { width: 100, statusFilter: "ready" })).join("\n");
		assert.ok(ready.includes("E1-05") && ready.includes("R-1") && !ready.includes("E1-06") && !ready.includes("B-1"));
		const active = plain(renderBoxSwimlanes(RICH, { width: 100, statusFilter: "active" })).join("\n");
		assert.ok(active.includes("E1-01b") && active.includes("B-1") && !active.includes("R-1"));
		const done = plain(renderBoxSwimlanes(RICH, { width: 100, statusFilter: "done" })).join("\n");
		assert.ok(done.includes("E1-06") && !done.includes("B-1"));
		const none = renderBoxSwimlanes(RICH, { width: 100, sprintFilter: "nope" });
		assert.match(none.join("\n"), /no tickets match/);
		assert.match(renderBoxSwimlanes(snap([]), { width: 40 })[0], /no tickets/);
	});

	test("selected card is highlighted and every line fits widths 30..140", () => {
		const hostile = snap([
			...RICH.tickets,
			tk("X-1", { title: "\x1b[31mred\x1b]0;pwn\x07 \u202eevil\u0007", status: "needs_you", activePaneId: "%\x1b[2J9" }),
		]);
		for (const width of WIDTHS.concat(140)) {
			for (const selectedKey of [undefined, "E1", "E1-01", "E1-01b", "B-1", "X-1"]) {
				const lines = renderBoxSwimlanes(hostile, { width, selectedKey, theme: ANSI_THEME });
				for (const l of lines) {
					assert.ok(visibleWidth(l) <= width, `w${width}: ${JSON.stringify(strip(l))}`);
					assert.ok(!CONTROL_RE.test(strip(l)), "no control chars");
				}
			}
			const filtered = renderBoxSwimlanes(hostile, { width, sprintFilter: "S1", statusFilter: "active" });
			for (const l of filtered) assert.ok(visibleWidth(l) <= width);
		}
		assert.ok(renderBoxSwimlanes(RICH, { width: 100, selectedKey: "B-1", theme: ANSI_THEME }).some(l => l.includes("▸") && l.includes("B-1")));
	});

	test("cycles in parentKey do not drop tickets", () => {
		const cyc = snap([
			tk("CYC-1", { parentKey: "CYC-2", status: "needs_you" }),
			tk("CYC-2", { parentKey: "CYC-3" }),
			tk("CYC-3", { parentKey: "CYC-1", status: "done" }),
			tk("SELF-1", { parentKey: "SELF-1" }),
			tk("OK-1"),
		]);
		for (const width of [30, 60, 120]) {
			const text = plain(renderBoxSwimlanes(cyc, { width })).join("\n").replace(/[│\s]/g, "");
			for (const key of ["CYC-1", "CYC-2", "CYC-3", "SELF-1", "OK-1"]) assert.ok(text.includes(key.replace(/-/g, "")) || text.replace(/-/g, "").includes(key.replace(/-/g, "")), `${key} @${width}`);
		}
		const text = plain(renderBoxSwimlanes(cyc, { width: 120 })).join("\n");
		assert.match(text, /Backlog \(5\)/, "every cyclic/self/plain ticket is listed once");
		// selection keys cover every cycle member
		const { v } = view(cyc, { maxLines: 30 });
		const seen = new Set<string>();
		for (let i = 0; i < 8; i++) { v.render(120); seen.add(v.state.selectedKey!); v.handleInput("j"); }
		assert.deepEqual([...seen].sort(), ["CYC-1", "CYC-2", "CYC-3", "OK-1", "SELF-1"].sort());
	});
});

// ── board ──────────────────────────────────────────────────────────────────────────────

const stateFor = (over: Partial<BoardState> = {}): BoardState => ({ sprint: "all", status: "all", scroll: 0, ...over });
const briefOf = (text: string) => (): BriefResult => ({ ok: true, text });

describe("renderProjectBoard layout", () => {
	test(">= 86 columns: swimlanes left, detail right in one frame", () => {
		const lines = plain(renderProjectBoard(RICH, stateFor({ selectedKey: "E1-05" }), 120, { maxLines: 40, readBrief: briefOf("Brief body here") }));
		const row = lines.find(l => l.includes("Key: E1-05"))!;
		assert.ok(row, "detail pane present");
		assert.ok(row.indexOf(" │ ") > 20, "detail sits right of a separator");
		assert.ok(lines.some(l => l.includes("┌─") && l.includes("Epic E1")), "left canvas present");
		const text = lines.join("\n");
		assert.match(text, /Status: ◇ ready \(blocked: waiting on|Status: ◇ ready \(quarantined/);
		assert.match(text, /Brief body here/);
		assert.match(text, /Last error: boom/);
		assert.match(text, /Sprint: S2/);
		assert.match(text, /Parent: E1/);
		assert.match(text, /Blocked by \(1\):/);
		assert.match(text, /E1-06 \[done\]/);
	});

	test("< 86 columns: accordion block inserted after the complete wrapped card", () => {
		const longKey = "WRAPPED-TICKET-KEY-ABCDEFGHIJKLMNOPQRSTUVWXYZ-012345";
		const s = snap([
			tk("E1", { kind: "epic" }),
			tk(longKey, { parentKey: "E1", status: "ready", title: "needs wrapping" }),
			tk("E1-02", { parentKey: "E1", status: "ready" }),
		]);
		const width = 40;
		const lines = plain(renderProjectBoard(s, stateFor({ selectedKey: longKey }), width, { maxLines: 60, readBrief: briefOf("brief line") }));
		const head = lines.findIndex(l => l.includes("WRAPPED-TICKET"));
		const detail = lines.findIndex(l => l.includes("┆"));
		assert.ok(head >= 0 && detail > head);
		// Every card line (starting with `│ [`/`│ ▸[`) of the selected card precedes the first accordion line.
		const cardLines: number[] = [];
		lines.forEach((l, i) => { if (/^│ \[/.test(l) || /^│ ▸/.test(l)) cardLines.push(i); });
		assert.ok(cardLines.length >= 2, "card wraps over several lines");
		const owned = cardLines.filter(i => i >= head && i < detail);
		assert.ok(owned.length >= 2);
		assert.ok(owned.every((n, i) => i === 0 || n === owned[i - 1] + 1), "card lines contiguous");
		const afterBlock = lines.slice(detail).filter(l => !l.includes("┆"));
		assert.ok(afterBlock.some(l => l.includes("E1-02") || l.startsWith("└")), "remaining board follows the block");
		assert.ok(lines.slice(head, detail).every(l => !l.includes("┆")));
		const blockText = lines.filter(l => l.includes("┆")).join("");
		assert.ok(blockText.replace(/[\s┆│-]/g, "").includes(longKey.replace(/-/g, "")), "full key in the accordion");
		assert.match(lines.join("\n"), /brief line/);
		// box closes cleanly, no line mid-box is cut
		assert.ok(lines.some(l => l.startsWith("└")));
	});

	test("every line fits across widths 30..140 including at tiny heights", () => {
		for (const width of WIDTHS.concat(140)) {
			for (const maxLines of [1, 2, 3, 5, 8, 30]) {
				for (const selectedKey of ["E1", "E1-01b", "B-1"]) {
					const lines = renderProjectBoard(RICH, stateFor({ selectedKey, message: "hello" }), width, { maxLines, theme: ANSI_THEME, readBrief: briefOf("a\nb\nc") });
					assert.ok(lines.length <= maxLines, `w${width} h${maxLines}: ${lines.length}`);
					for (const l of lines) assert.ok(visibleWidth(l) <= width, `w${width}`);
				}
			}
		}
	});

	test("selection falls back to the first visible ticket when filtered out", () => {
		const lines = plain(renderProjectBoard(RICH, stateFor({ selectedKey: "B-1", sprint: "S2" }), 120, { maxLines: 40 }));
		assert.ok(lines.join("\n").includes("Key: E1"));
	});

	test("detail lists derived reverse edges, owns, pane/flow/commit and sprint backlog", () => {
		const s = snap([
			tk("D-1", { status: "done", owns: ["src/a.ts", "tests/*.ts"], publishedCommit: "abc1234", assignedFlowId: "flow-9", activePaneId: "%2" }),
			tk("D-2", { status: "in_progress", blockedBy: ["D-1", "GHOST"] }),
		]);
		const text = ticketDetailLines(s, s.tickets[0], 60, { fg: (_c, x) => x, bold: x => x }).join("\n");
		assert.match(text, /Sprint: backlog/);
		assert.match(text, /Blocks \(1\):\n• D-2 \[in_progress\]/);
		assert.match(text, /Owns \(2\):/);
		assert.match(text, /• src\/a\.ts/);
		assert.match(text, /Pane: %2/);
		assert.match(text, /Flow: flow-9/);
		assert.match(text, /Published commit: abc1234/);
		const d2 = ticketDetailLines(s, s.tickets[1], 60, { fg: (_c, x) => x, bold: x => x }).join("\n");
		assert.match(d2, /GHOST \[missing\]/);
		assert.match(d2, /D-1 \[done\]/);
	});

	test("full blockedBy keys wrap rather than truncate", () => {
		const longBlocker = "BLOCKER-WITH-A-VERY-LONG-KEY-0123456789-ABCDEFGHIJKLMNOP";
		const s = snap([tk(longBlocker, { status: "done" }), tk("T-1", { blockedBy: [longBlocker] })]);
		const lines = ticketDetailLines(s, s.tickets[1], 24, { fg: (_c, x) => x, bold: x => x });
		for (const l of lines) assert.ok(visibleWidth(l) <= 24);
		assert.ok(lines.join("").replace(/[\s•-]/g, "").includes(longBlocker.replace(/-/g, "")), "key intact when joined");
	});

	test("eligible-ready, container rollup and quarantined reasons", () => {
		const s = snap([
			tk("P", { kind: "epic", status: "draft" }),
			tk("C-1", { parentKey: "P", status: "ready" }),
			tk("C-2", { parentKey: "P", status: "ready", blockedBy: ["C-1"] }),
		], { errors: [{ ticketKey: "C-2", code: "x_code", message: "quarantine msg" }] });
		const th = { fg: (_c: string, x: string) => x, bold: (x: string) => x };
		assert.match(ticketDetailLines(s, s.tickets[0], 80, th).join("\n"), /container: status rolled up/);
		assert.match(ticketDetailLines(s, s.tickets[1], 80, th).join("\n"), /eligible/);
		assert.match(ticketDetailLines(s, s.tickets[2], 80, th).join("\n"), /quarantined: x_code quarantine msg/);
		const b = snap([tk("A", { status: "ready" }), tk("B", { status: "ready", blockedBy: ["A"] })]);
		assert.match(ticketDetailLines(b, b.tickets[1], 80, th).join("\n"), /blocked: waiting on A/);
	});
});

describe("ProjectBoardView scrolling and keys", () => {
	const longBrief = Array.from({ length: 60 }, (_, i) => `brief-line-${String(i).padStart(2, "0")}`).join("\n");

	for (const [label, width] of [["split", 120], ["accordion", 50]] as const) {
		for (const maxLines of [3, 4, 6, 10, 16]) {
			test(`${label} viewport ${maxLines}: every detail line is reachable via ] / PgDn`, () => {
				const { v } = view(RICH, { maxLines, readBrief: briefOf(longBrief), init: { ticketKey: "E1-05" } });
				const seen = new Set<string>();
				const collect = () => {
					const lines = v.render(width);
					assert.ok(lines.length <= maxLines);
					for (const l of lines) {
						assert.ok(visibleWidth(l) <= width);
						for (const m of strip(l).matchAll(/brief-line-\d\d/g)) seen.add(m[0]);
					}
				};
				collect();
				for (let i = 0; i < 400; i++) {
					v.handleInput(i % 2 ? "\x1b[6~" : "]");
					collect();
				}
				const missing = Array.from({ length: 60 }, (_, i) => `brief-line-${String(i).padStart(2, "0")}`).filter(l => !seen.has(l));
				assert.deepEqual(missing, []);
				// scroll back up reaches the top again
				for (let i = 0; i < 400; i++) v.handleInput(i % 2 ? "\x1b[5~" : "[");
				assert.equal(v.state.scroll, 0);
			});
		}
	}

	test("header fields of the detail are also reachable in a short viewport", () => {
		const { v } = view(RICH, { maxLines: 4, readBrief: briefOf("x"), init: { ticketKey: "E1-05" } });
		const seen: string[] = [];
		for (let i = 0; i < 120; i++) {
			seen.push(...plain(v.render(120)));
			v.handleInput("]");
		}
		const all = seen.join("\n");
		for (const needle of ["Key: E1-05", "Kind: feature", "Status:", "Sprint: S2", "Parent: E1", "Blocked by (1):", "E1-06 [done]", "Last error: boom"]) {
			assert.ok(all.includes(needle), needle);
		}
	});

	test("j/k and arrows move selection, resetting scroll; wraps around", () => {
		const { v } = view(RICH, { maxLines: 30, readBrief: briefOf(longBrief) });
		v.render(120);
		const first = v.state.selectedKey;
		assert.equal(first, "E1");
		v.handleInput("j");
		assert.equal(v.state.selectedKey, "E1-06", "next in display order (dependency leaves first)");
		v.handleInput("]");
		assert.ok(v.state.scroll > 0);
		v.handleInput("\x1b[B");
		assert.equal(v.state.scroll, 0);
		v.handleInput("k");
		v.handleInput("\x1b[A");
		v.render(120);
		assert.equal(v.state.selectedKey, "E1", "down,down,up,up returns to the first row");
		v.handleInput("k");
		v.render(120);
		assert.notEqual(v.state.selectedKey, "E1", "up from the first row wraps to the last");
	});

	test("s cycles sprint filter and f cycles status filter; r reloads", () => {
		let snapshot = RICH;
		let loads = 0;
		const v = new ProjectBoardView({ getSnapshot: () => { loads++; return snapshot; }, readBrief: () => ({ ok: false, reason: "n" }), getMaxLines: () => 40 }, ANSI_THEME, () => {});
		v.render(120);
		assert.equal(v.state.sprint, "all");
		v.handleInput("s");
		assert.equal(v.state.sprint, "backlog");
		v.handleInput("s");
		assert.equal(v.state.sprint, "S1");
		assert.ok(!plain(v.render(120)).join("\n").includes("R-1 "), "S1 hides backlog research");
		assert.match(plain(v.render(120)).join("\n"), /sprint: S1/);
		for (let i = 0; i < 3; i++) v.handleInput("s");
		assert.equal(v.state.sprint, "all", "cycle wraps");
		v.handleInput("f");
		assert.equal(v.state.status, "ready");
		assert.match(plain(v.render(120)).join("\n"), /status: ready/);
		v.handleInput("f"); v.handleInput("f"); v.handleInput("f");
		assert.equal(v.state.status, "all");
		const before = loads;
		snapshot = snap([tk("NEW-1", { status: "ready" })]);
		v.handleInput("r");
		assert.ok(plain(v.render(120)).join("\n").includes("NEW-1"));
		assert.ok(loads > before);
	});

	test("q and Escape close the board", () => {
		for (const key of ["q", "\x1b"]) {
			const { v, closed } = view(RICH);
			v.render(80);
			v.handleInput(key);
			assert.equal(closed(), true, JSON.stringify(key));
		}
	});

	test("store load errors keep the last good snapshot and show a retry hint", () => {
		let fail = false;
		const v = new ProjectBoardView({ getSnapshot: () => { if (fail) throw new Error("disk\x1b[31m gone"); return RICH; }, readBrief: () => ({ ok: false, reason: "n" }), getMaxLines: () => 20 }, ANSI_THEME, () => {});
		v.render(100);
		fail = true;
		v.handleInput("r");
		const text = plain(v.render(100)).join("\n");
		assert.match(text, /Board store unavailable: disk.* gone/);
		assert.ok(!text.includes("\x1b"));
	});

	test("empty project renders a placeholder", () => {
		const { v } = view(snap([]), { maxLines: 10 });
		const text = plain(v.render(100)).join("\n");
		assert.match(text, /no tickets/);
		assert.match(text, /No ticket selected/);
	});
});

// ── safe brief reading ─────────────────────────────────────────────────────────────────

describe("readBriefSafely", () => {
	function root(t: TestContext): string {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-v2-brief-"));
		t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
		return dir;
	}

	test("reads regular files inside the repo and rejects traversal / absolute escapes", t => {
		const dir = root(t);
		fs.mkdirSync(path.join(dir, ".factory/tickets"), { recursive: true });
		fs.writeFileSync(path.join(dir, ".factory/tickets/T-1.md"), "hello brief");
		assert.deepEqual(readBriefSafely(dir, ".factory/tickets/T-1.md"), { ok: true, text: "hello brief" });
		const outside = path.join(os.tmpdir(), `pf-outside-${process.pid}.md`);
		fs.writeFileSync(outside, "secret");
		t.after(() => fs.rmSync(outside, { force: true }));
		for (const p of ["../x.md", "../../etc/passwd", outside, "", undefined, ".", "a\0b"]) {
			const r = readBriefSafely(dir, p);
			assert.equal(r.ok, false, String(p));
		}
		assert.equal(readBriefSafely(dir, ".factory/tickets/missing.md").ok, false);
	});

	test("rejects symlinked targets, symlinked ancestors, directories and oversize files", t => {
		const dir = root(t);
		const out = fs.mkdtempSync(path.join(os.tmpdir(), "pf-v2-brief-out-"));
		t.after(() => fs.rmSync(out, { recursive: true, force: true }));
		fs.writeFileSync(path.join(out, "secret.md"), "secret");
		fs.mkdirSync(path.join(dir, "d"));
		fs.symlinkSync(path.join(out, "secret.md"), path.join(dir, "d/link.md"));
		fs.symlinkSync(out, path.join(dir, "linkdir"));
		fs.writeFileSync(path.join(dir, "d/real.md"), "real");
		fs.symlinkSync(path.join(dir, "d/real.md"), path.join(dir, "d/inner-link.md"));
		fs.writeFileSync(path.join(dir, "big.md"), Buffer.alloc(BRIEF_MAX_BYTES + 1, 97));
		fs.writeFileSync(path.join(dir, "edge.md"), Buffer.alloc(BRIEF_MAX_BYTES, 98));
		for (const p of ["d/link.md", "linkdir/secret.md", "d/inner-link.md", "d", "big.md"]) {
			const r = readBriefSafely(dir, p);
			assert.equal(r.ok, false, p);
		}
		const edge = readBriefSafely(dir, "edge.md");
		assert.ok(edge.ok && edge.text.length === BRIEF_MAX_BYTES);
	});

	test("FIFOs are rejected without blocking", t => {
		const dir = root(t);
		const fifo = path.join(dir, "pipe.md");
		try {
			execFileSync("mkfifo", [fifo]);
		} catch {
			t.skip("mkfifo unavailable");
			return;
		}
		const started = Date.now();
		const r = readBriefSafely(dir, "pipe.md");
		assert.equal(r.ok, false);
		assert.ok(Date.now() - started < 2000);
		assert.match((r as { reason: string }).reason, /not a regular file/);
	});

	test("the board shows a safe placeholder for a symlinked brief and never leaks its content", async t => {
		const { cwd, manager } = makeProject(t);
		const ticket = manager.store.upsertTicket({ key: "S-1", name: "sym", title: "Symlinked brief", kind: "feature", status: "ready" });
		const abs = path.join(cwd, ticket.briefPath!);
		const secret = path.join(os.tmpdir(), `pf-secret-${process.pid}.txt`);
		fs.writeFileSync(secret, "TOP-SECRET-CONTENT");
		t.after(() => fs.rmSync(secret, { force: true }));
		fs.rmSync(abs, { force: true });
		fs.symlinkSync(secret, abs);
		let screen = "";
		const { ctx } = fakeCtx(cwd, { hasUI: true, script: c => { screen = plain(c.render(120)).join("\n"); c.handleInput("q"); } });
		await openBoard(manager, "", ctx);
		assert.match(screen, /symlink/);
		assert.ok(!screen.includes("TOP-SECRET"));
		// FIFO in place of the brief must not freeze the overlay
		fs.rmSync(abs, { force: true });
		try { execFileSync("mkfifo", [abs]); } catch { return; }
		const { ctx: ctx2 } = fakeCtx(cwd, { hasUI: true, script: c => { screen = plain(c.render(120)).join("\n"); c.handleInput("q"); } });
		await openBoard(manager, "S-1", ctx2);
		assert.match(screen, /not a regular file/);
	});
});

// ── command ────────────────────────────────────────────────────────────────────────────

describe("openBoard command", () => {
	test("parseBoardArgs accepts sprint/ticket and rejects unknown flags", () => {
		assert.deepEqual(parseBoardArgs(""), { sprint: undefined, ticketKey: undefined });
		assert.deepEqual(parseBoardArgs("--sprint S1 E1-02"), { sprint: "S1", ticketKey: "E1-02" });
		assert.deepEqual(parseBoardArgs("E1-02 --sprint=S1"), { sprint: "S1", ticketKey: "E1-02" });
		assert.throws(() => parseBoardArgs("--bogus"), /Unknown flag --bogus.*Usage: \/factory board/);
		assert.throws(() => parseBoardArgs("--sprint"), /Usage/);
		assert.throws(() => parseBoardArgs("--sprint --x"), /Usage/);
		assert.throws(() => parseBoardArgs("-x"), /Unknown flag/);
		assert.throws(() => parseBoardArgs("A B"), /Usage/);
	});

	test("unknown flag is rejected before anything opens", async t => {
		const { cwd, manager } = makeProject(t);
		const { ctx, overlays, notices } = fakeCtx(cwd, { hasUI: true });
		await assert.rejects(openBoard(manager, "--nope", ctx), /Unknown flag --nope/);
		await assert.rejects(openBoard(manager, "ZZZ-404", ctx), /not found/);
		assert.equal(overlays(), 0);
		assert.equal(notices.length, 0);
	});

	test("!hasUI prints a sanitized summary through notify and opens no overlay", async t => {
		const { cwd, manager } = makeProject(t);
		manager.store.upsertTicket({ key: "E1", name: "epic", title: "Epic \x1b[31mred\x1b[0m", kind: "epic" });
		manager.store.upsertTicket({ key: "E1-01", name: "leaf", title: "Leaf\x07 one", kind: "feature", parentKey: "E1", status: "ready", sprint: "S1" });
		manager.store.upsertTicket({ key: "B-1", name: "bug", title: "Bug", kind: "bug" });
		const { ctx, notices, overlays } = fakeCtx(cwd, { hasUI: false });
		await openBoard(manager, "", ctx);
		await openBoard(manager, "--sprint S1 E1-01", ctx);
		assert.equal(overlays(), 0);
		assert.equal(notices.length, 2);
		assert.match(notices[0].text, /3 ticket\(s\)/);
		assert.match(notices[0].text, /E1-01 \[ready\] Leaf one/);
		assert.match(notices[1].text, /sprint S1/);
		assert.match(notices[1].text, /Key: E1-01/);
		assert.ok(!notices[1].text.includes("B-1"));
		for (const n of notices) assert.ok(!/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(n.text), "no control characters");
	});

	test("empty project fallback says no tickets", async t => {
		const { cwd, manager } = makeProject(t);
		const { ctx, notices } = fakeCtx(cwd, { hasUI: false });
		await openBoard(manager, "", ctx);
		assert.match(notices[0].text, /no tickets/);
	});

	test("hasUI opens the overlay with real store data, honours --sprint/ticket, and closes on q", async t => {
		const { cwd, manager } = makeProject(t);
		manager.store.upsertTicket({ key: "E1", name: "epic", title: "The epic", kind: "epic" });
		manager.store.upsertTicket({ key: "E1-01", name: "a", title: "Alpha", kind: "feature", parentKey: "E1", status: "ready", sprint: "S1" });
		manager.store.upsertTicket({ key: "E1-02", name: "b", title: "Beta", kind: "feature", parentKey: "E1", status: "ready", sprint: "S2", blockedBy: ["E1-01"] });
		const screens: string[] = [];
		const { ctx, overlays } = fakeCtx(cwd, {
			hasUI: true,
			rows: 40,
			script: c => {
				screens.push(plain(c.render(120)).join("\n"));
				c.handleInput("j");
				screens.push(plain(c.render(120)).join("\n"));
				c.handleInput("s");
				screens.push(plain(c.render(60)).join("\n"));
				c.handleInput("q");
			},
		});
		await openBoard(manager, "--sprint S1 E1-01", ctx);
		assert.equal(overlays(), 1);
		assert.match(screens[0], /Key: E1-01/);
		assert.match(screens[0], /Alpha/);
		assert.ok(!screens[0].includes("Beta"), "sprint filter applied");
		assert.match(screens[0], /\(brief not loaded\)|Brief/);
		assert.match(screens[0], /ready \(eligible/);
		assert.ok(screens[1].length > 0);
		assert.match(screens[2], /sprint:/);
	});
});
