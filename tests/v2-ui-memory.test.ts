import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, isKeyRepeat, visibleWidth } from "@earendil-works/pi-tui";

import { FlowManager } from "../extensions/pi-factory/v2/flow/index.ts";
import { readCachedReadyCard, renderReadyCardLines } from "../extensions/pi-factory/v2/ui/ready-card.ts";
import {
	openLedger,
	parseMemoryArgs,
	renderTriLedger,
	settleDecisionAsHuman,
	syncMemoryProjections,
	TriLedgerView,
	type TriLedgerDeps,
	type TriLedgerTab,
} from "../extensions/pi-factory/v2/ui/ledger.ts";
import type { DecisionRecord, FindingRecord, ProjectSnapshot, ReadyCardProjection } from "../extensions/pi-factory/v2/types.ts";

// ── helpers ────────────────────────────────────────────────────────────────────────────

const CONTROL_RE = /[\x00-\x1f\x7f-\x9f]/;
const ANSI_THEME = {
	fg: (color: string, text: string) => `\x1b[3${color.length % 8}m${text}\x1b[39m`,
	bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
};
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

function card(over: Partial<ReadyCardProjection> = {}, counts: Partial<ReadyCardProjection["counts"]> = {}): ReadyCardProjection {
	return {
		version: 1,
		preset: "git-hybrid",
		updatedAt: "2026-01-01T00:00:00.000Z",
		counts: { ready: 3, inProgress: 2, needsYou: 1, done: 7, provisionalDecisions: 4, ...counts },
		activeSprint: "S2",
		headline: "1 ticket(s) need you",
		...over,
	};
}

function decision(over: Partial<DecisionRecord> = {}): DecisionRecord {
	return {
		id: "dec-1", date: "2026-02-01", title: "Use ledgers", text: "We adopt the tri-ledger.", status: "provisional",
		proposedBy: "agent:scout", createdAt: "2026-02-01T10:00:00.000Z", ...over,
	};
}

function finding(over: Partial<FindingRecord> = {}): FindingRecord {
	return {
		id: "fnd-1", date: "2026-02-02", claim: "The store folds in O(n).", commitSha: "0123456789abcdef0123456789abcdef01234567",
		verifiedBy: { kind: "file_line", ref: "extensions/pi-factory/v2/store/oplog.ts:42" }, ticketKey: "E1-02", createdAt: "2026-02-02T10:00:00.000Z", ...over,
	};
}

function snapshot(over: Partial<ProjectSnapshot> = {}): ProjectSnapshot {
	return {
		config: { version: 1, preset: "git-hybrid", createdAt: "2026-01-01T00:00:00.000Z" },
		tickets: [], sprints: [], findings: [], decisions: [], approvedSpecs: {}, errors: [], lamportClock: 0, ...over,
	};
}

const RICH = snapshot({
	decisions: [
		decision({ id: "p1", title: "Provisional alpha", proposedBy: "agent:scout", specTokens: "V5:ready-card | V7:tri-ledger", artifactSha256: "a".repeat(64), text: "Alpha body line one.\nAlpha body line two." }),
		decision({ id: "p2", title: "Provisional beta", date: "2026-01-15", createdAt: "2026-01-15T10:00:00.000Z" }),
		decision({ id: "s1", title: "Old ADR", status: "settled", settledBy: "human", date: "2026-01-02", userWords: "Ship it exactly like this", supersededById: "s2", settledAt: "2026-01-03T00:00:00.000Z" }),
		decision({ id: "s2", title: "New ADR", status: "settled", settledBy: "human", date: "2026-01-20", supersedesId: "s1", specTokens: "V1:box-swimlanes" }),
		decision({ id: "r1", title: "Rejected idea", status: "rejected", settledBy: "human", date: "2026-01-10" }),
	],
	findings: [finding(), finding({ id: "fnd-2", date: "2026-01-01", claim: "Tests pass", verifiedBy: { kind: "test", ref: "tests/x.test.ts", exitCode: 0 }, ticketKey: undefined })],
});

/** Send keys the way the host does: every input is followed by a render before the next input is handled. */
function pressAt(width: number, view: TriLedgerView, ...keys: string[]) {
	for (const key of keys) {
		view.handleInput(key);
		view.render(width);
	}
}
function press(view: TriLedgerView, ...keys: string[]) {
	pressAt(120, view, ...keys);
}
/** A burst: several inputs delivered before the host gets to re-render (one stdin chunk, autorepeat). */
function burst(view: TriLedgerView, ...keys: string[]) {
	for (const key of keys) view.handleInput(key);
}

function makeView(snap: ProjectSnapshot, extra: Partial<TriLedgerDeps> = {}, tab: TriLedgerTab = 1) {
	let closed = 0;
	const settled: Array<[string, string]> = [];
	const view = new TriLedgerView({
		getSnapshot: () => snap,
		onSettle: (id, outcome) => { settled.push([id, outcome]); },
		...extra,
	}, ANSI_THEME, () => { closed++; }, tab);
	view.render(120); // the host renders once when the overlay mounts, before any input
	return { view, settled, closed: () => closed };
}

const text = (lines: string[]) => lines.map(strip).join("\n");

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function makeProject(t: TestContext): { cwd: string; manager: FlowManager } {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pf-v2-memory-ui-"));
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	git(cwd, "init", "-q", "-b", "main");
	git(cwd, "config", "user.name", "Memory UI test");
	git(cwd, "config", "user.email", "test@example.com");
	git(cwd, "config", "commit.gpgsign", "false");
	fs.writeFileSync(path.join(cwd, "README.md"), "base\n");
	git(cwd, "add", "README.md");
	git(cwd, "commit", "-qm", "initial");
	const manager = new FlowManager(cwd);
	manager.initProject();
	return { cwd, manager };
}

function propose(manager: FlowManager, title: string, extra: Record<string, unknown> = {}): DecisionRecord {
	return manager.store.proposeDecision({ date: "2026-03-01", title, text: `${title} body`, proposedBy: "agent:test", ...extra });
}

function fakeCtx(cwd: string, opts: { hasUI: boolean; rows?: number; autoRender?: boolean; script?: (component: { handleInput(d: string): void; render(w: number): string[] }) => void; input?: Array<string | undefined>; confirm?: boolean }) {
	const notices: Array<{ text: string; level?: string }> = [];
	const inputs = [...(opts.input ?? [])];
	let overlays = 0;
	const ctx = {
		cwd,
		hasUI: opts.hasUI,
		ui: {
			notify: (message: string, level?: string) => { notices.push({ text: message, level }); },
			input: async () => inputs.shift(),
			confirm: async () => opts.confirm ?? true,
			custom: (factory: (...a: unknown[]) => { handleInput(d: string): void; render(w: number): string[] }, options: { overlay?: boolean }) =>
				new Promise<void>(resolve => {
					overlays++;
					assert.equal(options.overlay, true);
					const raw = factory({ requestRender() {}, terminal: opts.rows === undefined ? undefined : { rows: opts.rows } }, ANSI_THEME, {}, () => resolve());
					// The host renders once on mount and after every input (unless a test wants a burst).
					raw.render(100);
					const component = opts.autoRender === false ? raw : {
						render: (w: number) => raw.render(w),
						handleInput: (d: string) => { raw.handleInput(d); raw.render(100); },
					};
					const script = opts.script;
					script?.(component);
				}),
		},
	} as unknown as ExtensionContext;
	return { ctx, notices, overlays: () => overlays };
}

// ── V5:ready-card ──────────────────────────────────────────────────────────────────────

describe("V5:ready-card reader", () => {
	function writeCache(t: TestContext, contents: string | object): string {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pf-v2-rc-"));
		t.after(() => fs.rmSync(root, { recursive: true, force: true }));
		const runtime = path.join(root, ".factory", "runtime");
		fs.mkdirSync(runtime, { recursive: true });
		fs.writeFileSync(path.join(runtime, "ready-card.json"), typeof contents === "string" ? contents : JSON.stringify(contents));
		return root;
	}

	test("reads a valid cache in <10ms with no subprocess", t => {
		const root = writeCache(t, card());
		assert.deepEqual(readCachedReadyCard(root, "git-hybrid"), card());
		const start = performance.now();
		const read = readCachedReadyCard(root, "git-hybrid");
		const elapsed = performance.now() - start;
		assert.equal(read?.headline, "1 ticket(s) need you");
		assert.ok(elapsed < 10, `read took ${elapsed}ms`);
	});

	test("returns undefined for missing, wrong-preset and structurally invalid caches", t => {
		const empty = fs.mkdtempSync(path.join(os.tmpdir(), "pf-v2-rc-"));
		t.after(() => fs.rmSync(empty, { recursive: true, force: true }));
		assert.equal(readCachedReadyCard(empty, "git-hybrid"), undefined);
		assert.equal(readCachedReadyCard(path.join(empty, "nope"), "git-hybrid"), undefined);
		assert.equal(readCachedReadyCard(writeCache(t, card()), "sqlite-git"), undefined);
		assert.equal(readCachedReadyCard(writeCache(t, { ...card(), version: 2 }), "git-hybrid"), undefined);
		assert.equal(readCachedReadyCard(writeCache(t, { ...card(), headline: 5 }), "git-hybrid"), undefined);
		assert.equal(readCachedReadyCard(writeCache(t, { ...card(), activeSprint: 3 }), "git-hybrid"), undefined);
		const { counts: _omit, ...noCounts } = card();
		assert.equal(readCachedReadyCard(writeCache(t, noCounts), "git-hybrid"), undefined);
	});

	test("never throws on corrupt JSON, non-object JSON or unreadable bytes", t => {
		for (const bad of ["{", "", "{\"version\":1,", "not json", "null", "[]", "42", "\"str\"", "\u0000\u0001\u0002", "{\"version\":1,\"counts\":null}"]) {
			assert.doesNotThrow(() => readCachedReadyCard(writeCache(t, bad), "git-hybrid"), JSON.stringify(bad));
			assert.equal(readCachedReadyCard(writeCache(t, bad), "git-hybrid"), undefined, JSON.stringify(bad));
		}
	});

	test("rejects negative, fractional, non-numeric and unsafe counts", t => {
		for (const bad of [-1, 1.5, "3", null, Number.MAX_SAFE_INTEGER + 2]) {
			const root = writeCache(t, { ...card(), counts: { ...card().counts, needsYou: bad } });
			assert.equal(readCachedReadyCard(root, "git-hybrid"), undefined, `count ${String(bad)}`);
		}
		const missing = card();
		delete (missing.counts as Partial<typeof missing.counts>).done;
		assert.equal(readCachedReadyCard(writeCache(t, missing), "git-hybrid"), undefined);
	});

	test("refuses symlinked cache file, runtime directory and oversized files", t => {
		const root = writeCache(t, card());
		const real = path.join(root, ".factory", "runtime", "ready-card.json");
		const elsewhere = path.join(root, "elsewhere.json");
		fs.renameSync(real, elsewhere);
		fs.symlinkSync(elsewhere, real);
		assert.equal(readCachedReadyCard(root, "git-hybrid"), undefined);

		const root2 = writeCache(t, card());
		const runtime = path.join(root2, ".factory", "runtime");
		fs.renameSync(runtime, path.join(root2, "other-runtime"));
		fs.symlinkSync(path.join(root2, "other-runtime"), runtime);
		assert.equal(readCachedReadyCard(root2, "git-hybrid"), undefined);

		const root3 = writeCache(t, { ...card(), headline: "x".repeat(200_000) });
		assert.equal(readCachedReadyCard(root3, "git-hybrid"), undefined);
	});
});

describe("V5:ready-card renderer", () => {
	test("always renders exactly 3 lines with the locked layout", () => {
		const lines = renderReadyCardLines(card());
		assert.equal(lines.length, 3);
		assert.equal(lines[0], "Factory · git-hybrid · Sprint S2 · ! 1 HITL · 4 inbox");
		assert.equal(lines[1], "3 ready · 2 active · 1 need you · 7 done");
		assert.equal(lines[2], "1 ticket(s) need you · /factory board · /factory memory");
	});

	test("omits sprint and urgency badges when absent", () => {
		const quiet = renderReadyCardLines(card({ activeSprint: undefined }, { needsYou: 0, provisionalDecisions: 0 }));
		assert.equal(quiet.length, 3);
		assert.equal(quiet[0], "Factory · git-hybrid");
		const inboxOnly = renderReadyCardLines(card({}, { needsYou: 0 }));
		assert.ok(inboxOnly[0].endsWith("4 inbox") && !inboxOnly[0].includes("HITL"));
		const hitlOnly = renderReadyCardLines(card({}, { provisionalDecisions: 0 }));
		assert.ok(hitlOnly[0].endsWith("! 1 HITL") && !hitlOnly[0].includes("inbox"));
	});

	test("every line fits every width 0..120, themed or plain", () => {
		const long = card({ headline: "Next: E3-01 ".repeat(30), activeSprint: "sprint-".repeat(20) });
		for (const theme of [undefined, ANSI_THEME]) {
			for (let width = 0; width <= 120; width++) {
				for (const c of [card(), long]) {
					const lines = renderReadyCardLines(c, width, theme);
					assert.equal(lines.length, 3);
					for (const line of lines) assert.ok(visibleWidth(line) <= width, `width ${width}: ${JSON.stringify(line)}`);
				}
			}
		}
	});

	test("sanitizes ANSI and control characters from dynamic strings", () => {
		const evil = card({ headline: "\x1b[31mred\x1b[0m\x07\x1b]0;title\x07 head\nline\u202e", activeSprint: "S\x1b[2J9\r" });
		for (const lines of [renderReadyCardLines(evil), renderReadyCardLines(evil, 80)]) {
			for (const line of lines) assert.ok(!CONTROL_RE.test(line) && !line.includes("\u202e"), JSON.stringify(line));
			assert.ok(lines[2].startsWith("red head line"));
			assert.ok(lines[0].includes("Sprint S9"));
		}
	});

	test("theme adds accents but keeps the visible text identical to plain output", () => {
		const plain = renderReadyCardLines(card(), 100);
		const themed = renderReadyCardLines(card(), 100, ANSI_THEME);
		assert.ok(themed.some(line => line.includes("\x1b[")));
		assert.deepEqual(themed.map(strip), plain);
	});
});

// ── V7:tri-ledger (pure view) ──────────────────────────────────────────────────────────

describe("V7:tri-ledger rendering", () => {
	test("every tab fits every width 1..140, split and stacked, plain and themed", () => {
		for (const tab of [1, 2, 3] as const) {
			for (let width = 1; width <= 140; width += width < 100 ? 1 : 7) {
				for (const theme of [undefined, ANSI_THEME]) {
					const lines = renderTriLedger(RICH, { tab, selected: 0 }, width, theme);
					assert.ok(lines.length >= 3);
					for (const line of lines) assert.ok(visibleWidth(line) <= width, `tab ${tab} width ${width}: ${JSON.stringify(line)}`);
				}
			}
		}
	});

	test(">=86 columns renders master list + detail pane; <86 stacks as an accordion", () => {
		const wide = renderTriLedger(RICH, { tab: 1, selected: 0 }, 86);
		assert.ok(wide.some(l => l.includes("│")), "wide layout has a divider");
		assert.ok(wide.some(l => /▸ .*│/.test(l)), "selected list row and detail share a line");
		const narrow = renderTriLedger(RICH, { tab: 1, selected: 0 }, 85);
		assert.ok(!narrow.some(l => l.includes("│")), "narrow layout has no divider");
		const t = text(narrow);
		assert.ok(t.includes("▾ 2026-02-01 Provisional alpha"), "selected row is expanded");
		assert.ok(t.includes("▸ 2026-01-15 Provisional beta"), "other rows stay collapsed");
		assert.ok(t.indexOf("Alpha body line one.") > t.indexOf("Provisional alpha"));
	});

	test("tab 1 shows proposal metadata and the human-only keybindings", () => {
		const out = text(renderTriLedger(RICH, { tab: 1, selected: 0 }, 120));
		for (const needle of ["[1] Provisional Inbox (2)", "Provisional alpha", "2026-02-01", "Proposed by: agent:scout", "Spec tokens: V5:ready-card | V7:tri-ledger",
			"Artifact sha256:", "a".repeat(64), "Alpha body line one.", "Alpha body line two.", "y settle", "x reject", "PROVISIONAL"]) {
			assert.ok(out.includes(needle), `missing ${needle}\n${out}`);
		}
		assert.ok(!out.includes("Old ADR"), "settled decisions stay out of the inbox");
	});

	test("tab 2 shows settled ADRs, rejected history and the supersession chain", () => {
		const list = text(renderTriLedger(RICH, { tab: 2, selected: 0 }, 140));
		assert.match(list, /✓ 2026-01-20 New ADR \[supersedes\]/);
		assert.match(list, /✓ 2026-01-02 Old ADR \[superseded\]/);
		assert.match(list, /✗ 2026-01-10 Rejected idea \[REJECTED\]/);
		const settledFirst = list.indexOf("New ADR") < list.indexOf("Rejected idea") && list.indexOf("Old ADR") < list.indexOf("Rejected idea");
		assert.ok(settledFirst, "rejected history is listed after settled ADRs");
		assert.match(list, /Supersedes: s1 \(Old ADR\)/);
		assert.match(list, /Spec tokens: V1:box-swimlanes/);
		const old = text(renderTriLedger(RICH, { tab: 2, selected: 1 }, 140));
		assert.match(old, /Superseded by: s2 \(New ADR\)/);
		assert.match(old, /User words: “Ship it exactly like this”/);
		assert.match(old, /Settled by: human/);
		const rejected = text(renderTriLedger(RICH, { tab: 2, selected: 2 }, 140));
		assert.match(rejected, /REJECTED/);
		assert.match(rejected, /Rejected by: human/);
		assert.ok(!rejected.includes("y settle"), "settlement keys only appear on the inbox");
	});

	test("tab 3 shows findings evidence", () => {
		const out = text(renderTriLedger(RICH, { tab: 3, selected: 0 }, 140));
		assert.match(out, /▸ 2026-02-02 0123456 \[file_line\] The store/);
		assert.match(out, /Claim: The store folds in O\(n\)\./);
		assert.match(out, /Commit: 0123456/);
		assert.match(out, /Verified by: \[file_line\] extensions\/pi-factory\/v2\/store\/oplog\.ts:42/);
		assert.match(out, /Ticket: E1-02/);
		const second = text(renderTriLedger(RICH, { tab: 3, selected: 1 }, 140));
		assert.match(second, /Verified by: \[test\] tests\/x\.test\.ts/);
		assert.match(second, /Exit code: 0/);
	});

	test("empty ledgers render a clean placeholder", () => {
		for (const tab of [1, 2, 3] as const) {
			for (const width of [60, 120]) {
				const lines = renderTriLedger(snapshot(), { tab, selected: 5 }, width);
				assert.ok(lines.every(l => visibleWidth(l) <= width));
				assert.match(text(lines), /No (provisional|settled|evidence)/);
			}
		}
	});

	test("sanitizes ANSI, OSC and control characters from every dynamic field", () => {
		const evil = snapshot({
			decisions: [decision({ id: "e1", title: "\x1b[31mT\x1b[0m\x07itle\u202e", text: "bo\x1b]0;x\x07dy\x00\nnext", proposedBy: "a\x1b[2Jgent", specTokens: "V1\x9b31m" })],
			findings: [finding({ claim: "cl\x1b[1maim\r\n", verifiedBy: { kind: "cmd", ref: "ls \x1b[0m\x07" } })],
		});
		for (const tab of [1, 3] as const) {
			for (const width of [50, 120]) {
				for (const line of renderTriLedger(evil, { tab, selected: 0 }, width)) {
					assert.ok(!CONTROL_RE.test(strip(line)) && !line.includes("\u202e"), JSON.stringify(line));
				}
			}
		}
		assert.match(text(renderTriLedger(evil, { tab: 1, selected: 0 }, 120)), /T itle/);
	});

	test("clamps out-of-range selection and scroll", () => {
		const lines = renderTriLedger(RICH, { tab: 1, selected: 99, scroll: 999 }, 120);
		assert.ok(lines.every(l => visibleWidth(l) <= 120));
		assert.match(text(lines), /Provisional/);
	});
});

describe("V7:tri-ledger keyboard handling", () => {
	test("1/2/3 and Tab switch tabs; j/k and arrows move selection (both layouts)", () => {
		for (const width of [120, 60]) {
			const { view } = makeView(RICH);
			view.render(width);
			assert.equal(view.state.tab, 1);
			pressAt(width, view, "2");
			assert.equal(view.state.tab, 2);
			pressAt(width, view, "3");
			assert.equal(view.state.tab, 3);
			pressAt(width, view, "\t");
			assert.equal(view.state.tab, 1, "Tab wraps 3 -> 1");
			pressAt(width, view, "\t");
			assert.equal(view.state.tab, 2);
			pressAt(width, view, "1");
			assert.equal(view.state.selected, 0);
			pressAt(width, view, "j");
			assert.equal(view.state.selected, 1);
			assert.match(text(view.render(width)), /Provisional beta/);
			pressAt(width, view, "j");
			assert.equal(view.state.selected, 0, "selection wraps");
			pressAt(width, view, "k");
			assert.equal(view.state.selected, 1);
			pressAt(width, view, "\x1b[A");
			assert.equal(view.state.selected, 0);
			pressAt(width, view, "\x1b[B");
			assert.equal(view.state.selected, 1);
			pressAt(width, view, "2");
			assert.equal(view.state.selected, 0, "switching tabs resets selection");
		}
	});

	test("q and Escape close; unknown keys are ignored", () => {
		const a = makeView(RICH);
		press(a.view, "q");
		assert.equal(a.closed(), 1);
		const b = makeView(RICH);
		press(b.view, "\x1b");
		assert.equal(b.closed(), 1);
		const c = makeView(RICH);
		press(c.view, "z", "?", "Y");
		assert.equal(c.closed(), 0);
		assert.deepEqual(c.settled, []);
	});

	test("opens on the requested tab and renders cached output until invalidated", () => {
		const { view } = makeView(RICH, {}, 3);
		assert.match(text(view.render(120)), /\[3\] Evidence Findings/);
		assert.equal(view.render(120), view.render(120));
	});

	test("y/x call onSettle for the selected provisional decision, re-read the snapshot and report", () => {
		let current = RICH;
		const calls: Array<[string, string]> = [];
		const { view } = makeView(RICH, {
			getSnapshot: () => current,
			onSettle: (id, outcome) => {
				calls.push([id, outcome]);
				current = snapshot({ ...current, decisions: current.decisions.map(d => d.id === id ? { ...d, status: outcome, settledBy: "human" } : d) });
			},
		});
		view.render(120);
		press(view, "j", "y");
		assert.deepEqual(calls, [["p2", "settled"]]);
		assert.match(text(view.render(120)), /Settled Provisional beta \(human\)/);
		assert.match(text(view.render(120)), /\[1\] Provisional Inbox \(1\)/);
		press(view, "x");
		assert.equal(calls.length, 1, "no second settlement without reviewing the next proposal");
		assert.match(text(view.render(120)), /Select the next proposal/);
		press(view, "j", "x");
		assert.deepEqual(calls[1], ["p1", "rejected"]);
		assert.match(text(view.render(120)), /Rejected Provisional alpha \(human\)/);
		press(view, "y");
		assert.equal(calls.length, 2, "empty inbox: nothing to settle");
		assert.match(text(view.render(120)), /Nothing to settle/);
	});

	test("settlement keys do nothing outside the inbox", () => {
		const { view, settled } = makeView(RICH, {}, 2);
		press(view, "y", "x", "e");
		assert.deepEqual(settled, []);
		press(view, "3", "y");
		assert.deepEqual(settled, []);
	});

	test("settlement failures surface as a message, not an exception", () => {
		const { view } = makeView(RICH, { onSettle: () => { throw new Error("boom \x1b[31mred"); } });
		assert.doesNotThrow(() => press(view, "y"));
		const out = text(view.render(100));
		assert.match(out, /Settlement failed: boom red/);
		assert.ok(!view.render(100).join("").includes("\x1b[31mred"));
	});

	test("e hands the selected provisional decision to onEditDecision when available", () => {
		const edited: string[] = [];
		const { view } = makeView(RICH, { onEditDecision: d => { edited.push(d.id); } });
		assert.match(text(view.render(120)), /e edit/);
		press(view, "j", "e");
		assert.deepEqual(edited, ["p2"]);
		const plain = makeView(RICH);
		assert.ok(!text(plain.view.render(120)).includes("e edit"));
		press(plain.view, "e");
		assert.match(text(plain.view.render(120)), /Editing is unavailable/);
	});

	test("PageDown scrolls the detail pane and is clamped", () => {
		const long = snapshot({ decisions: [decision({ text: Array.from({ length: 60 }, (_, i) => `line-${i}`).join("\n") })] });
		const { view } = makeView(long);
		assert.ok(!text(view.render(120)).includes("line-30"));
		assert.match(text(view.render(120)), /↕ 1-\d+ of \d+/);
		press(view, "\x1b[6~", "\x1b[6~");
		assert.match(text(view.render(120)), /line-2\d/);
		for (let i = 0; i < 30; i++) press(view, "\x1b[6~");
		view.render(120);
		assert.ok((view.state.scroll ?? 0) < 60, "clamped to the last full window");
		assert.match(text(view.render(120)), /line-59/);
		for (let i = 0; i < 12; i++) press(view, "\x1b[5~");
		view.render(120);
		assert.equal(view.state.scroll, 0);
	});
});

// ── V7:tri-ledger (real store + slash command) ─────────────────────────────────────────

describe("V7:tri-ledger human settlement", () => {
	test("y in the overlay promotes provisional -> settled, syncing DECISIONS.md and ready-card.json", async t => {
		const { cwd, manager } = makeProject(t);
		const first = propose(manager, "Adopt ledgers");
		const { ctx, notices } = fakeCtx(cwd, { hasUI: true, script: c => { c.handleInput("y"); c.handleInput("q"); } });
		assert.equal(manager.store.readReadyCard()?.counts.provisionalDecisions, 1);
		await openLedger(manager, "", ctx);
		const after = manager.store.loadSnapshot().decisions.find(d => d.id === first.id)!;
		assert.equal(after.status, "settled");
		assert.equal(after.settledBy, "human");
		const md = fs.readFileSync(path.join(cwd, ".factory", "memory", "DECISIONS.md"), "utf8");
		assert.match(md, /## Settled Decisions[\s\S]*Adopt ledgers[\s\S]*## Provisional Inbox\s+_None\._/);
		assert.equal(readCachedReadyCard(cwd, "git-hybrid")?.counts.provisionalDecisions, 0);
		assert.deepEqual(notices, []);
	});

	test("x in the overlay rejects and records the rejection in DECISIONS.md", async t => {
		const { cwd, manager } = makeProject(t);
		const d = propose(manager, "Bad idea");
		const { ctx } = fakeCtx(cwd, { hasUI: true, script: c => { c.handleInput("x"); c.handleInput("q"); } });
		await openLedger(manager, "inbox", ctx);
		assert.equal(manager.store.loadSnapshot().decisions.find(x => x.id === d.id)?.status, "rejected");
		const md = fs.readFileSync(path.join(cwd, ".factory", "memory", "DECISIONS.md"), "utf8");
		assert.match(md, /## Rejected History[\s\S]*Bad idea/);
		assert.equal(readCachedReadyCard(cwd, "git-hybrid")?.counts.provisionalDecisions, 0);
	});

	test("overlay opens on the requested tab for inbox/decisions/findings", async t => {
		const { cwd, manager } = makeProject(t);
		propose(manager, "Inbox item");
		const seen: Record<string, string> = {};
		for (const [arg, name] of [["", "inbox"], ["inbox", "inbox2"], ["decisions", "decisions"], ["findings", "findings"]] as const) {
			const { ctx, overlays } = fakeCtx(cwd, { hasUI: true, script: c => { seen[name] = text(c.render(100)); c.handleInput("q"); } });
			await openLedger(manager, arg, ctx);
			assert.equal(overlays(), 1);
		}
		assert.match(seen.inbox, /\[1\] Provisional Inbox/);
		assert.match(seen.inbox2, /Inbox item/);
		assert.match(seen.decisions, /No settled or rejected decisions yet/);
		assert.match(seen.findings, /No evidence findings recorded yet/);
		assert.match(seen.decisions, /\[2\] Settled Decisions \(0\)/);
	});

	test("e re-prompts outside the key handler, then settles with edited text and supersedes", async t => {
		const { cwd, manager } = makeProject(t);
		const old = propose(manager, "Old rule");
		manager.store.settleDecision(old.id, { outcome: "settled", settledBy: "human" });
		const next = propose(manager, "New rule");
		let round = 0;
		const { ctx, notices, overlays } = fakeCtx(cwd, {
			hasUI: true,
			input: ["Edited body", old.id],
			script: c => {
				round++;
				if (round === 1) c.handleInput("e");
				else c.handleInput("q");
			},
		});
		await openLedger(manager, "", ctx);
		assert.equal(overlays(), 2, "overlay reopens after the edit prompts");
		const snap = manager.store.loadSnapshot();
		const settled = snap.decisions.find(d => d.id === next.id)!;
		assert.equal(settled.status, "settled");
		assert.equal(settled.text, "Edited body");
		assert.equal(settled.supersedesId, old.id);
		assert.equal(snap.decisions.find(d => d.id === old.id)?.supersededById, next.id);
		assert.ok(notices.some(n => /settled by human/.test(n.text)));
		assert.match(fs.readFileSync(path.join(cwd, ".factory", "memory", "DECISIONS.md"), "utf8"), /Edited body/);
	});

	test("cancelling the edit prompts leaves the decision provisional", async t => {
		const { cwd, manager } = makeProject(t);
		const d = propose(manager, "Keep me");
		let round = 0;
		const { ctx } = fakeCtx(cwd, { hasUI: true, input: [undefined], script: c => { c.handleInput(round++ === 0 ? "e" : "q"); } });
		await openLedger(manager, "", ctx);
		assert.equal(manager.store.loadSnapshot().decisions.find(x => x.id === d.id)?.status, "provisional");
	});

	test("/factory memory settle <id> settles from the slash command (also without UI)", async t => {
		const { cwd, manager } = makeProject(t);
		const d = propose(manager, "Slash settle", { specTokens: "V7:tri-ledger" });
		const { ctx, notices, overlays } = fakeCtx(cwd, { hasUI: false });
		await openLedger(manager, `settle ${d.id}`, ctx);
		assert.equal(overlays(), 0);
		const after = manager.store.loadSnapshot().decisions.find(x => x.id === d.id)!;
		assert.equal(after.status, "settled");
		assert.equal(after.settledBy, "human");
		assert.match(notices[0].text, /settled by human/);
		assert.match(fs.readFileSync(path.join(cwd, ".factory", "memory", "DECISIONS.md"), "utf8"), /## Settled Decisions[\s\S]*Slash settle/);
		assert.equal(readCachedReadyCard(cwd, "git-hybrid")?.counts.provisionalDecisions, 0);
	});

	test("settle --supersedes links the chain; reject <id> rejects; unique id prefixes work", async t => {
		const { cwd, manager } = makeProject(t);
		const old = propose(manager, "Old");
		manager.store.settleDecision(old.id, { outcome: "settled", settledBy: "human" });
		const newer = propose(manager, "Newer");
		const bad = propose(manager, "Bad");
		const { ctx, notices } = fakeCtx(cwd, { hasUI: false });
		await openLedger(manager, `settle ${newer.id} --supersedes ${old.id}`, ctx);
		await openLedger(manager, `reject ${bad.id.slice(0, 12)}`, ctx);
		const snap = manager.store.loadSnapshot();
		assert.equal(snap.decisions.find(d => d.id === newer.id)?.supersedesId, old.id);
		assert.equal(snap.decisions.find(d => d.id === old.id)?.supersededById, newer.id);
		assert.equal(snap.decisions.find(d => d.id === bad.id)?.status, "rejected");
		assert.match(notices[0].text, /supersedes/);
		assert.match(notices[1].text, /rejected by human/);
		const md = fs.readFileSync(path.join(cwd, ".factory", "memory", "DECISIONS.md"), "utf8");
		assert.match(md, /## Rejected History[\s\S]*Bad/);

		const inline = propose(manager, "Inline");
		await openLedger(manager, `settle ${inline.id} --supersedes=${newer.id}`, ctx);
		assert.equal(manager.store.loadSnapshot().decisions.find(d => d.id === inline.id)?.supersedesId, newer.id);
	});

	test("slash commands reject bad input without mutating state", async t => {
		const { cwd, manager } = makeProject(t);
		const d = propose(manager, "Stay put");
		const { ctx } = fakeCtx(cwd, { hasUI: false });
		await assert.rejects(openLedger(manager, "settle", ctx), /Usage: \/factory memory/);
		await assert.rejects(openLedger(manager, "reject", ctx), /Usage/);
		await assert.rejects(openLedger(manager, "frobnicate", ctx), /Usage/);
		await assert.rejects(openLedger(manager, `settle ${d.id} --supersedes`, ctx), /Usage/);
		await assert.rejects(openLedger(manager, `settle ${d.id} extra`, ctx), /Usage/);
		await assert.rejects(openLedger(manager, "settle nope-not-there", ctx), /not found/);
		await assert.rejects(openLedger(manager, `settle ${d.id} --supersedes ${d.id}`, ctx), /supersession/i);
		assert.equal(manager.store.loadSnapshot().decisions.find(x => x.id === d.id)?.status, "provisional");
		await openLedger(manager, `reject ${d.id}`, ctx);
		await assert.rejects(openLedger(manager, `settle ${d.id}`, ctx), /already|provisional/i, "settled/rejected decisions are immutable");
		assert.equal(manager.store.loadSnapshot().decisions.find(x => x.id === d.id)?.status, "rejected");
	});

	test("!hasUI prints a sanitized summary through notify instead of opening an overlay", async t => {
		const { cwd, manager } = makeProject(t);
		propose(manager, "Hostile \x1b[31mtitle\x07", { proposedBy: "agent:\x1b]0;pwn\x07x" });
		manager.store.recordFinding({ date: "2026-03-02", claim: "Finding \x1b[1mclaim", commitSha: "abcdef0123456789", verifiedBy: { kind: "cmd", ref: "true", exitCode: 0 } });
		for (const [arg, expect] of [["", /Provisional Inbox \(1\)[\s\S]*Hostile title/], ["decisions", /Settled Decisions \(0\)/], ["findings", /Evidence Findings \(1\)[\s\S]*Finding claim/]] as const) {
			const { ctx, notices, overlays } = fakeCtx(cwd, { hasUI: false });
			await openLedger(manager, arg, ctx);
			assert.equal(overlays(), 0);
			assert.equal(notices.length, 1);
			assert.match(notices[0].text, /Factory memory: 1 findings · 1 decisions \(1 provisional\)\./);
			assert.match(notices[0].text, expect);
			assert.ok(!/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(notices[0].text), JSON.stringify(notices[0].text));
		}
	});

	test("a UI host without ctx.ui.custom falls back to the notify summary", async t => {
		const { cwd, manager } = makeProject(t);
		const notices: string[] = [];
		const ctx = { cwd, hasUI: true, ui: { notify: (message: string) => { notices.push(message); } } } as unknown as ExtensionContext;
		await openLedger(manager, "", ctx);
		assert.equal(notices.length, 1);
		assert.match(notices[0], /Factory memory: 0 findings · 0 decisions \(0 provisional\)\./);
	});

	test("findings tab renders real store evidence", async t => {
		const { cwd, manager } = makeProject(t);
		manager.store.recordFinding({ date: "2026-03-02", claim: "Evidence exists", commitSha: "fedcba9876543210", verifiedBy: { kind: "test", ref: "tests/a.test.ts", exitCode: 0 }, ticketKey: "E3-01" });
		let screen = "";
		const { ctx } = fakeCtx(cwd, { hasUI: true, script: c => { screen = text(c.render(120)); c.handleInput("q"); } });
		await openLedger(manager, "findings", ctx);
		assert.match(screen, /fedcba9 \[test\] Evidence exists/);
		assert.match(screen, /Ticket: E3-01/);
	});
});

describe("parseMemoryArgs", () => {
	test("maps sub-arguments to commands", () => {
		assert.deepEqual(parseMemoryArgs(""), { kind: "view", tab: 1 });
		assert.deepEqual(parseMemoryArgs("  inbox "), { kind: "view", tab: 1 });
		assert.deepEqual(parseMemoryArgs("decisions"), { kind: "view", tab: 2 });
		assert.deepEqual(parseMemoryArgs("findings"), { kind: "view", tab: 3 });
		assert.deepEqual(parseMemoryArgs("settle abc"), { kind: "settle", id: "abc" });
		assert.deepEqual(parseMemoryArgs("settle abc --supersedes old"), { kind: "settle", id: "abc", supersedesId: "old" });
		assert.deepEqual(parseMemoryArgs("reject abc"), { kind: "reject", id: "abc" });
		assert.throws(() => parseMemoryArgs("reject abc --supersedes x"), /Usage/);
		assert.throws(() => parseMemoryArgs("inbox extra"), /Usage/);
	});
});

// ── repair round 2: bug classes ───────────────────────────────────────────────────────

const KITTY = { yPress: "\x1b[121u", yRepeat: "\x1b[121;1:2u", yRelease: "\x1b[121;1:3u", xRepeat: "\x1b[120;1:2u", qRepeat: "\x1b[113;1:2u", jRepeat: "\x1b[106;1:2u" };

function proposals(n: number): ProjectSnapshot {
	return snapshot({
		decisions: Array.from({ length: n }, (_, i) => decision({ id: `p${i}`, title: `Proposal ${i}`, date: `2026-02-${String(20 - i).padStart(2, "0")}`, createdAt: `2026-02-${String(20 - i).padStart(2, "0")}T00:00:00.000Z` })),
	});
}

/** A view over a mutable snapshot whose onSettle really removes the proposal from the inbox. */
function liveView(n: number) {
	let current = proposals(n);
	const calls: Array<[string, string]> = [];
	const made = makeView(current, {
		getSnapshot: () => current,
		onSettle: (id, outcome) => {
			calls.push([id, outcome]);
			current = snapshot({ decisions: current.decisions.map(d => d.id === id ? { ...d, status: outcome, settledBy: "human" as const } : d) });
		},
	});
	return { ...made, calls };
}

describe("repair: a held key must never settle proposals nobody reviewed", () => {
	test("the Kitty event fixtures are real repeat/release events", () => {
		assert.equal(isKeyRepeat(KITTY.yRepeat), true);
		assert.equal(isKeyRelease(KITTY.yRelease), true);
		assert.equal(isKeyRepeat(KITTY.yPress), false);
	});

	test("one press then Kitty repeat/release events settles exactly one proposal", () => {
		const { view, calls } = liveView(3);
		view.render(120);
		press(view, KITTY.yPress, KITTY.yRepeat, KITTY.yRepeat, KITTY.yRelease);
		assert.deepEqual(calls, [["p0", "settled"]]);
	});

	test("repeat events alone never settle, reject, edit or close", () => {
		const edited: string[] = [];
		const { view, calls, closed } = liveView(3);
		const withEdit = makeView(proposals(3), { onEditDecision: d => { edited.push(d.id); } });
		press(view, KITTY.yRepeat, KITTY.xRepeat, KITTY.qRepeat, KITTY.yRelease);
		press(withEdit.view, "\x1b[101;1:2u");
		assert.deepEqual(calls, []);
		assert.deepEqual(edited, []);
		assert.equal(closed(), 0);
		assert.deepEqual(withEdit.settled, []);
	});

	test("repeat events may still drive navigation", () => {
		const { view } = liveView(3);
		view.render(120);
		press(view, KITTY.jRepeat, KITTY.jRepeat);
		assert.equal(view.state.selected, 2);
	});

	test("legacy autorepeat (a stream of plain y) settles one proposal, then waits for fresh review", () => {
		const { view, calls } = liveView(4);
		view.render(120);
		press(view, "y", "y", "y", "y", "x", "x");
		assert.deepEqual(calls, [["p0", "settled"]]);
		assert.match(text(view.render(120)), /Select the next proposal/);
		press(view, "j", "x");
		assert.deepEqual(calls.at(-1), ["p2", "rejected"], "a deliberate navigation re-arms settlement for the proposal now shown");
		press(view, "x", "x");
		assert.equal(calls.length, 2);
	});

	test("tab switches re-arm; a failed settlement does not disarm; edit is gated the same way", () => {
		const edited: string[] = [];
		let current = proposals(3);
		let fail = true;
		const calls: string[] = [];
		const { view } = makeView(current, {
			getSnapshot: () => current,
			onEditDecision: d => { edited.push(d.id); },
			onSettle: id => {
				if (fail) throw new Error("store busy");
				calls.push(id);
				current = snapshot({ decisions: current.decisions.map(d => d.id === id ? { ...d, status: "settled" as const } : d) });
			},
		});
		press(view, "y");
		assert.match(text(view.render(120)), /Settlement failed: store busy/);
		fail = false;
		press(view, "y");
		assert.deepEqual(calls, [], "a failed attempt disarms: the outcome may be unknown, so no blind retry");
		assert.match(text(view.render(120)), /Select the next proposal/);
		press(view, "j", "k", "y");
		assert.deepEqual(calls, ["p0"], "navigating back re-arms a deliberate retry of the same proposal");
		press(view, "e");
		assert.deepEqual(edited, [], "no edit of the next, unreviewed proposal");
		press(view, "2", "1", "e");
		assert.deepEqual(edited, ["p1"]);
	});

	test("overlay: holding y with three proposals settles only the first (legacy and Kitty streams)", async t => {
		for (const stream of [["y", "y", "y", "q"], [KITTY.yPress, KITTY.yRepeat, KITTY.yRepeat, KITTY.yRelease, "q"]]) {
			const { cwd, manager } = makeProject(t);
			propose(manager, "One");
			propose(manager, "Two");
			propose(manager, "Three");
			const { ctx } = fakeCtx(cwd, { hasUI: true, script: c => { for (const key of stream) c.handleInput(key); } });
			await openLedger(manager, "", ctx);
			const decisions = manager.store.loadSnapshot().decisions;
			assert.equal(decisions.filter(d => d.status === "settled").length, 1, JSON.stringify(stream));
			assert.equal(decisions.filter(d => d.status === "provisional").length, 2, JSON.stringify(stream));
		}
	});
});

describe("repair: a committed settlement is never reported as failed", () => {
	function corruptCheckpoint(cwd: string, manager: FlowManager): () => void {
		const dir = path.join(cwd, ".factory", "checkpoints");
		fs.mkdirSync(dir, { recursive: true });
		const file = path.join(dir, "corrupt.json");
		fs.writeFileSync(file, "{ not json");
		assert.throws(() => manager.store.listCheckpoints(), "precondition: STATE.md rendering must fail");
		return () => fs.rmSync(file, { force: true });
	}

	test("slash settle with a failing STATE projection still updates DECISIONS.md + ready card and warns", async t => {
		const { cwd, manager } = makeProject(t);
		const d = propose(manager, "Settle despite corrupt checkpoint");
		const repair = corruptCheckpoint(cwd, manager);
		const { ctx, notices } = fakeCtx(cwd, { hasUI: false });
		await openLedger(manager, `settle ${d.id}`, ctx);
		assert.equal(manager.store.loadSnapshot().decisions.find(x => x.id === d.id)?.status, "settled");
		assert.match(fs.readFileSync(path.join(cwd, ".factory", "memory", "DECISIONS.md"), "utf8"), /## Settled Decisions[\s\S]*Settle despite corrupt checkpoint/);
		assert.equal(readCachedReadyCard(cwd, "git-hybrid")?.counts.provisionalDecisions, 0);
		assert.equal(notices.length, 1);
		assert.equal(notices[0].level, "warning");
		assert.match(notices[0].text, /settled by human/);
		assert.match(notices[0].text, /Committed, but 1 projection\(s\) are stale \(STATE\.md:/);
		assert.match(notices[0].text, /\/factory memory sync/);
		// Retrying is impossible (immutable), so the documented repair path is `sync`.
		await assert.rejects(openLedger(manager, `settle ${d.id}`, ctx), /already|provisional/i);
		await openLedger(manager, "sync", ctx);
		assert.equal(notices.at(-1)?.level, "warning");
		assert.match(notices.at(-1)!.text, /STATE\.md/);
		repair();
		await openLedger(manager, "sync", ctx);
		assert.deepEqual(notices.at(-1), { text: "Memory projections refreshed.", level: "info" });
		assert.match(fs.readFileSync(path.join(cwd, ".factory", "memory", "STATE.md"), "utf8"), /./);
	});

	test("reject, overlay y and the edit flow also report committed-with-warning, not failure", async t => {
		const { cwd, manager } = makeProject(t);
		const a = propose(manager, "Reject me");
		const b = propose(manager, "Overlay settle");
		const c = propose(manager, "Edit settle");
		corruptCheckpoint(cwd, manager);
		const slash = fakeCtx(cwd, { hasUI: false });
		await openLedger(manager, `reject ${a.id}`, slash.ctx);
		assert.equal(slash.notices[0].level, "warning");
		assert.match(slash.notices[0].text, /rejected by human\. Committed, but/);
		assert.match(fs.readFileSync(path.join(cwd, ".factory", "memory", "DECISIONS.md"), "utf8"), /## Rejected History[\s\S]*Reject me/);

		let screen = "";
		const ui = fakeCtx(cwd, { hasUI: true, script: comp => {
			comp.handleInput("y");
			screen = text(comp.render(120));
			comp.handleInput("q");
		} });
		await openLedger(manager, "", ui.ctx);
		assert.match(screen, /Settled .* \(human\)\. Projection stale \(1\) — run \/factory memory sync\./);
		assert.doesNotMatch(screen, /Settlement failed/);
		assert.equal(manager.store.loadSnapshot().decisions.filter(d => d.status === "settled").length, 1);

		const remaining = manager.store.loadSnapshot().decisions.find(d => d.status === "provisional")!;
		let round = 0;
		const edit = fakeCtx(cwd, { hasUI: true, input: ["", ""], script: comp => { comp.handleInput(round++ === 0 ? "e" : "q"); } });
		await openLedger(manager, "", edit.ctx);
		assert.equal(manager.store.loadSnapshot().decisions.find(d => d.id === remaining.id)?.status, "settled");
		assert.equal(edit.notices.length, 1);
		assert.equal(edit.notices[0].level, "warning");
		assert.match(edit.notices[0].text, /settled by human\. Committed, but/);
		assert.ok(b.id && c.id);
	});

	test("a settlement that is NOT committed still throws and changes nothing", t => {
		const { cwd, manager } = makeProject(t);
		const d = propose(manager, "Untouched");
		assert.throws(() => settleDecisionAsHuman(manager, "no-such-id", { outcome: "settled" }));
		assert.throws(() => settleDecisionAsHuman(manager, d.id, { outcome: "settled", supersedesId: "ghost" }));
		assert.equal(manager.store.loadSnapshot().decisions.find(x => x.id === d.id)?.status, "provisional");
		assert.ok(fs.existsSync(path.join(cwd, ".factory")));
		const ok = settleDecisionAsHuman(manager, d.id, { outcome: "settled" });
		assert.deepEqual(ok.projectionErrors, []);
		assert.equal(ok.decision.settledBy, "human");
	});

	test("syncMemoryProjections never throws and isolates failures per projection", t => {
		const { cwd, manager } = makeProject(t);
		propose(manager, "Visible");
		corruptCheckpoint(cwd, manager);
		const errors = syncMemoryProjections(manager);
		assert.equal(errors.length, 1);
		assert.match(errors[0], /^STATE\.md:/);
		assert.match(fs.readFileSync(path.join(cwd, ".factory", "memory", "DECISIONS.md"), "utf8"), /Visible/);
		assert.ok(fs.existsSync(path.join(cwd, ".factory", "memory", "FINDINGS.md")));
		fs.rmSync(path.join(cwd, ".factory", "memory"), { recursive: true, force: true });
		fs.writeFileSync(path.join(cwd, ".factory", "memory"), "not a directory");
		const unsafe = syncMemoryProjections(manager);
		assert.match(unsafe.join("\n"), /memory directory: Unsafe memory directory/);
	});
});

describe("repair: store read errors never escape into the host render loop", () => {
	function breakStore(cwd: string): void {
		fs.rmSync(path.join(cwd, ".factory", "ops.jsonl"));
	}

	test("view: a throwing getSnapshot renders an error banner, disables actions and recovers on r", () => {
		let broken = true;
		const settled: string[] = [];
		const view = new TriLedgerView({
			getSnapshot: () => { if (broken) throw new Error("Missing op-log \x1b[31m/x/ops.jsonl"); return proposals(2); },
			onSettle: id => { settled.push(id); },
			onEditDecision: () => { settled.push("edit"); },
		}, ANSI_THEME, () => {}, 1);
		let lines: string[] = [];
		assert.doesNotThrow(() => { lines = view.render(100); });
		assert.match(text(lines), /Memory store unavailable: Missing op-log/);
		assert.ok(lines.every(l => visibleWidth(l) <= 100 && !CONTROL_RE.test(strip(l))));
		assert.doesNotThrow(() => press(view, "y", "x", "e", "j", "\t", "\x1b[6~"));
		assert.deepEqual(settled, [], "no decision is touched while the store is unreadable");
		assert.ok(view.error);
		broken = false;
		press(view, "r");
		assert.doesNotMatch(text(view.render(100)), /unavailable/);
		assert.equal(view.error, undefined);
		press(view, "1", "y");
		assert.deepEqual(settled, ["p0"]);
	});

	test("view: a failed refresh after a settlement keeps the last good snapshot and never throws", () => {
		let fail = false;
		const view = new TriLedgerView({
			getSnapshot: () => { if (fail) throw new Error("disk gone"); return proposals(2); },
			onSettle: () => { fail = true; },
		}, ANSI_THEME, () => {}, 1);
		view.render(100);
		assert.doesNotThrow(() => press(view, "y"));
		const out = text(view.render(100));
		assert.match(out, /unavailable: disk gone/);
		assert.match(out, /Proposal 0/);
	});

	test("view: render/handleInput survive a throwing viewport or theme", () => {
		const view = new TriLedgerView({
			getSnapshot: () => proposals(1),
			onSettle: () => {},
			getMaxLines: () => { throw new Error("no terminal"); },
		}, { fg: () => { throw new Error("theme boom"); }, bold: s => s }, () => {}, 1);
		assert.doesNotThrow(() => view.render(80));
		assert.match(view.render(80).join("\n"), /Ledger render failed: theme boom/);
		assert.doesNotThrow(() => press(view, "j", "y"));
	});

	test("overlay: a broken store fails inside the command (before any overlay), for every entry point", async t => {
		const { cwd, manager } = makeProject(t);
		propose(manager, "Doomed");
		breakStore(cwd);
		for (const arg of ["", "decisions", "findings"]) {
			const { ctx, overlays } = fakeCtx(cwd, { hasUI: true, script: c => c.handleInput("q") });
			await assert.rejects(openLedger(manager, arg, ctx), /op-log|ops\.jsonl|ENOENT|Missing/i, arg);
			assert.equal(overlays(), 0);
		}
		await assert.rejects(openLedger(manager, "", fakeCtx(cwd, { hasUI: false }).ctx));
	});

	test("overlay: a store that breaks after the overlay opened never throws from render or input", async t => {
		const { cwd, manager } = makeProject(t);
		propose(manager, "Soon broken");
		let first = "";
		let after = "";
		const { ctx } = fakeCtx(cwd, { hasUI: true, script: c => {
			assert.doesNotThrow(() => { first = text(c.render(100)); });
			breakStore(cwd);
			assert.doesNotThrow(() => c.handleInput("r"));
			assert.doesNotThrow(() => c.handleInput("y"));
			assert.doesNotThrow(() => { after = text(c.render(100)); });
			c.handleInput("q");
		} });
		await openLedger(manager, "", ctx);
		assert.match(first, /Soon broken/);
		assert.match(after, /Memory store unavailable/);
		assert.equal(manager.store.readReadyCard()?.counts.provisionalDecisions, 1);
	});
});

describe("repair: the ledger fits the viewport Pi actually shows", () => {
	const BODY = Array.from({ length: 27 }, (_, i) => `body-${i}`).join("\n");
	const LONG = snapshot({
		decisions: [
			decision({ id: "long", title: "Long proposal", text: BODY, specTokens: "V1:box-swimlanes", artifactSha256: "b".repeat(64) }),
			decision({ id: "other1", title: "Neighbour above?" }),
			decision({ id: "other2", title: "Neighbour below", date: "2025-01-01" }),
		],
		findings: [finding({ claim: BODY })],
	});

	test("never emits more lines than maxLines, at any height, width, tab or theme", () => {
		for (let height = 1; height <= 40; height++) {
			for (const width of [1, 20, 40, 66, 85, 86, 120]) {
				for (const tab of [1, 2, 3] as const) {
					for (const theme of [undefined, ANSI_THEME]) {
						for (const selected of [0, 1, 2]) {
							const lines = renderTriLedger(LONG, { tab, selected, message: "A status message" }, width, theme, height);
							assert.ok(lines.length >= 1 && lines.length <= height, `h${height} w${width} t${tab}: ${lines.length} lines`);
							for (const line of lines) assert.ok(visibleWidth(line) <= width, `h${height} w${width}: ${JSON.stringify(line)}`);
						}
					}
				}
			}
		}
	});

	test("short viewports keep the action hints (y/x/q) visible, including narrow panes", () => {
		for (const [width, height] of [[66, 10], [66, 6], [40, 8], [120, 8], [86, 7]] as const) {
			const lines = renderTriLedger(LONG, { tab: 1, selected: 0 }, width, undefined, height);
			const footer = lines.at(-1)!;
			assert.match(footer, /y settle/, `${width}x${height}: ${footer}`);
			assert.match(footer, /q close|x reject/, `${width}x${height}: ${footer}`);
			assert.ok(lines.length <= height);
		}
		assert.match(renderTriLedger(LONG, { tab: 1, selected: 0 }, 66, undefined, 10).at(-1)!, /q close/);
	});

	function pagedLines(width: number, height: number, tab: TriLedgerTab, wanted: RegExp): { seen: Set<string>; pages: number } {
		const { view } = makeView(LONG, { getMaxLines: () => height }, tab);
		const seen = new Set<string>();
		const grab = () => {
			const lines = view.render(width);
			assert.ok(lines.length <= height, `${lines.length} > ${height}`);
			for (const line of lines.map(strip)) for (const m of line.matchAll(wanted)) seen.add(m[0]);
		};
		grab();
		let pages = 1;
		for (let i = 0; i < 400; i++) {
			const before = view.state.scroll;
			pressAt(width, view, "\x1b[6~");
			grab();
			if (view.state.scroll === before) break;
			pages++;
		}
		const bottom = view.state.scroll ?? 0;
		for (let i = 0; i < 400; i++) {
			const before = view.state.scroll;
			pressAt(width, view, "\x1b[5~");
			grab();
			if (view.state.scroll === before) break;
		}
		assert.equal(view.state.scroll, 0, "PageUp returns to the top");
		assert.ok(bottom > 0, "long body is scrollable");
		return { seen, pages };
	}

	test("every body line is reachable by paging, in short narrow and wide panes (the 66x10 probe)", () => {
		for (const [width, height] of [[66, 8], [66, 10], [66, 14], [40, 9], [85, 12], [86, 8], [120, 10], [120, 20], [100, 5]] as const) {
			const { seen } = pagedLines(width, height, 1, /body-\d+/g);
			for (let i = 0; i < 27; i++) assert.ok(seen.has(`body-${i}`), `${width}x${height}: body-${i} was never visible`);
		}
	});

	test("the same holds for the findings detail and the artifact hash", () => {
		const { seen } = pagedLines(66, 9, 3, /body-\d+/g);
		for (let i = 0; i < 27; i++) assert.ok(seen.has(`body-${i}`), `finding body-${i}`);
		const hash = pagedLines(66, 8, 1, /(?<![a-z])b+(?![a-z])/g).seen;
		assert.ok([...hash].join("").length >= 64, "wrapped artifact hash is reachable in full");
	});

	test("the page step never exceeds the visible detail window, and short viewports are not clipped silently", () => {
		const lines = renderTriLedger(LONG, { tab: 1, selected: 0 }, 66, undefined, 10);
		assert.ok(lines.some(l => /↕ \d+-\d+ of \d+/.test(l)), "overflow is signalled");
		const wide = renderTriLedger(LONG, { tab: 1, selected: 0 }, 120, undefined, 10);
		assert.ok(wide.some(l => /↕ \d+-\d+ of \d+/.test(l)));
	});

	test("openLedger sizes the view from the terminal rows (85% overlay cap)", async t => {
		const { cwd, manager } = makeProject(t);
		propose(manager, "Tall", { });
		const long = manager.store.proposeDecision({ date: "2026-03-01", title: "Long", text: BODY, proposedBy: "agent:x" });
		assert.ok(long.id);
		const heights: number[] = [];
		const { ctx } = fakeCtx(cwd, { hasUI: true, rows: 12, script: c => { heights.push(c.render(66).length); c.handleInput("q"); } });
		await openLedger(manager, "", ctx);
		assert.ok(heights[0] <= Math.min(Math.floor(12 * 0.85), 10), `rendered ${heights[0]} lines in a 12-row terminal`);
		const tall = fakeCtx(cwd, { hasUI: true, rows: 60, script: c => { heights.push(c.render(66).length); c.handleInput("q"); } });
		await openLedger(manager, "", tall.ctx);
		assert.ok(heights[1] > heights[0]);
	});
});

// ── repair round 3: outcome reconciliation, reviewability, recovery ───────────────────

/** Make the ready-card cache unwritable so the store throws AFTER it appended the decision op. */
function breakReadyCardCache(cwd: string): void {
	const runtime = path.join(cwd, ".factory", "runtime");
	fs.rmSync(runtime, { recursive: true, force: true });
	fs.writeFileSync(runtime, "not a directory");
}

/** A manager whose store runs `real` calls but lets a test intercept settleDecision / loadSnapshot. */
function interceptStore(manager: FlowManager, hooks: { settle?: (real: () => DecisionRecord) => DecisionRecord; load?: (real: () => ProjectSnapshot) => ProjectSnapshot }): FlowManager {
	const real = manager.store;
	const store = new Proxy(real, {
		get(target, prop) {
			const value = Reflect.get(target, prop, target);
			if (prop === "settleDecision" && hooks.settle) {
				return (...args: Parameters<typeof real.settleDecision>) => hooks.settle!(() => real.settleDecision(...args));
			}
			if (prop === "loadSnapshot" && hooks.load) return () => hooks.load!(() => real.loadSnapshot());
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	return Object.create(manager, { store: { value: store } }) as FlowManager;
}

describe("repair 3: the durable store decides the outcome, not the exception", () => {
	test("premise: an unwritable ready-card cache makes settleDecision throw AFTER committing", t => {
		const { cwd, manager } = makeProject(t);
		const d = propose(manager, "Premise");
		breakReadyCardCache(cwd);
		assert.throws(() => manager.store.settleDecision(d.id, { outcome: "settled", settledBy: "human" }));
		assert.equal(manager.store.loadSnapshot().decisions.find(x => x.id === d.id)?.status, "settled");
	});

	test("settleDecisionAsHuman reports a committed settlement even when the store throws afterwards", t => {
		const { cwd, manager } = makeProject(t);
		const d = propose(manager, "Committed then threw");
		const reject = propose(manager, "Rejected then threw");
		breakReadyCardCache(cwd);
		const result = settleDecisionAsHuman(manager, d.id, { outcome: "settled" });
		assert.equal(result.decision.status, "settled");
		assert.equal(result.decision.settledBy, "human");
		assert.match(result.projectionErrors[0], /^settlement commit:/);
		assert.ok(result.projectionErrors.some(e => /^ready-card\.json:/.test(e)));
		assert.match(fs.readFileSync(path.join(cwd, ".factory", "memory", "DECISIONS.md"), "utf8"), /## Settled Decisions[\s\S]*Committed then threw/);
		const rejected = settleDecisionAsHuman(manager, reject.id, { outcome: "rejected" });
		assert.equal(rejected.decision.status, "rejected");
	});

	test("slash commands report committed-with-warning (never failure) when the ready-card write fails", async t => {
		const { cwd, manager } = makeProject(t);
		const a = propose(manager, "Slash settle");
		const b = propose(manager, "Slash reject");
		breakReadyCardCache(cwd);
		const { ctx, notices } = fakeCtx(cwd, { hasUI: false });
		await openLedger(manager, `settle ${a.id}`, ctx);
		await openLedger(manager, `reject ${b.id}`, ctx);
		assert.deepEqual(notices.map(n => n.level), ["warning", "warning"]);
		assert.match(notices[0].text, /settled by human\. Committed, but \d projection\(s\) are stale \(settlement commit:/);
		assert.match(notices[1].text, /rejected by human\. Committed, but/);
		const decisions = manager.store.loadSnapshot().decisions;
		assert.equal(decisions.find(d => d.id === a.id)?.status, "settled");
		assert.equal(decisions.find(d => d.id === b.id)?.status, "rejected");
	});

	test("overlay: a held y with a failing ready-card write settles exactly one proposal (autorender and burst)", async t => {
		for (const autoRender of [true, false]) {
			for (const stream of [["y", "y", "y", "y", "q"], [KITTY.yPress, KITTY.yRepeat, "y", KITTY.yRelease, "y", "q"]]) {
				const { cwd, manager } = makeProject(t);
				propose(manager, "One");
				propose(manager, "Two");
				propose(manager, "Three");
				breakReadyCardCache(cwd);
				let screen = "";
				const { ctx } = fakeCtx(cwd, { hasUI: true, autoRender, script: c => {
					for (const key of stream) {
						c.handleInput(key);
						if (key === "y") screen = text(c.render(100));
					}
				} });
				await openLedger(manager, "", ctx);
				const decisions = manager.store.loadSnapshot().decisions;
				const label = `${autoRender} ${JSON.stringify(stream)}`;
				assert.equal(decisions.filter(d => d.status === "settled").length, 1, label);
				assert.equal(decisions.filter(d => d.status === "provisional").length, 2, label);
				assert.doesNotMatch(screen, /Settlement failed/, label);
			}
		}
	});

	test("a store error that did not commit rethrows, an already-settled decision is never reported as ours", t => {
		const { manager } = makeProject(t);
		const d = propose(manager, "Not committed");
		const untouched = interceptStore(manager, { settle: () => { throw new Error("lease busy"); } });
		assert.throws(() => settleDecisionAsHuman(untouched, d.id, { outcome: "settled" }), /lease busy/);
		assert.equal(manager.store.loadSnapshot().decisions.find(x => x.id === d.id)?.status, "provisional");

		manager.store.settleDecision(d.id, { outcome: "settled", settledBy: "human" });
		assert.throws(() => settleDecisionAsHuman(manager, d.id, { outcome: "settled" }), /already|provisional/i);
		const alreadyThenThrow = interceptStore(manager, { settle: () => { throw new Error("late failure"); } });
		assert.throws(() => settleDecisionAsHuman(alreadyThenThrow, d.id, { outcome: "settled" }), /late failure/);
	});

	test("a different outcome landing underneath us is not claimed as ours", t => {
		const { manager } = makeProject(t);
		const d = propose(manager, "Raced");
		const raced = interceptStore(manager, { settle: () => {
			manager.store.settleDecision(d.id, { outcome: "rejected", settledBy: "human" });
			throw new Error("conflict");
		} });
		assert.throws(() => settleDecisionAsHuman(raced, d.id, { outcome: "settled" }), /conflict/);
	});

	test("an unreadable store after a throw yields 'outcome unknown', which the view surfaces and treats as an attempt", t => {
		const { manager } = makeProject(t);
		const d = propose(manager, "Unknown outcome");
		let settleCalled = false;
		const flaky = interceptStore(manager, {
			settle: real => { settleCalled = true; real(); throw new Error("post-commit boom"); },
			load: real => { if (settleCalled) throw new Error("disk vanished"); return real(); },
		});
		assert.throws(() => settleDecisionAsHuman(flaky, d.id, { outcome: "settled" }), /Settlement outcome unknown: post-commit boom.*disk vanished.*verify before retrying/is);
		assert.equal(manager.store.loadSnapshot().decisions.find(x => x.id === d.id)?.status, "settled", "the warning is honest: it really was committed");
	});

	test("syncMemoryProjections swallows lease-release and every other step failure", t => {
		const { manager } = makeProject(t);
		propose(manager, "Lease");
		const lease = manager.leases.acquire("probe-never-held");
		lease.release();
		const throwingRelease = Object.create(manager, {
			leases: { value: { locksDir: manager.leases.locksDir, tryAcquire: () => undefined, acquire: (name: string) => {
				const real = manager.leases.acquire(name);
				return { ...real, release: () => { real.release(); throw new Error("release boom"); } };
			} } },
		}) as FlowManager;
		let errors: string[] = [];
		assert.doesNotThrow(() => { errors = syncMemoryProjections(throwingRelease); });
		assert.deepEqual(errors.map(e => e.replace(/:.*/, "")), ["memory lease release"]);
		assert.match(errors[0], /release boom/);
		const noLease = Object.create(manager, { leases: { value: { locksDir: "", tryAcquire: () => undefined, acquire: () => { throw new Error("no lease"); } } } }) as FlowManager;
		assert.doesNotThrow(() => { errors = syncMemoryProjections(noLease); });
		assert.match(errors.join("\n"), /memory lease: no lease/);
		const noStore = interceptStore(manager, { load: () => { throw new Error("gone"); } });
		assert.doesNotThrow(() => { errors = syncMemoryProjections(noStore); });
		assert.match(errors.join("\n"), /store snapshot: gone/);
	});
});

describe("repair 3: a mutation needs the proposal to have been displayed", () => {
	test("a burst of input that outruns the host render cannot settle anything unseen", () => {
		const { view, calls } = liveView(4);
		view.render(120);
		burst(view, "y", "y", "y");
		assert.deepEqual(calls, [["p0", "settled"]], "only the proposal that was on screen");
		burst(view, "j", "y");
		assert.equal(calls.length, 1, "j moved the selection but the new proposal has not been rendered yet");
		assert.match(text(view.render(120)), /Waiting|not been displayed|Select the next/);
		press(view, "j", "y");
		assert.equal(calls.length, 2, "after a render shows it (and a deliberate navigation), it can be settled");
	});

	test("recovery from a read error followed immediately by y/x/e never acts on an unseen proposal", () => {
		for (const key of ["y", "x", "e"]) {
			let broken = false;
			const acted: string[] = [];
			const view = new TriLedgerView({
				getSnapshot: () => { if (broken) throw new Error("transient"); return proposals(2); },
				onSettle: (id, outcome) => { acted.push(`${outcome}:${id}`); },
				onEditDecision: d => { acted.push(`edit:${d.id}`); },
			}, ANSI_THEME, () => {}, 1);
			view.render(100);
			broken = true;
			press(view, "r");
			assert.match(text(view.render(100)), /Memory store unavailable: transient/);
			broken = false;
			view.handleInput(key); // read now succeeds, but nothing has rendered the recovered selection
			assert.deepEqual(acted, [], `key ${key} must not act on an unrendered proposal`);
			assert.match(text(view.render(100)), /Proposal 0/);
			view.handleInput(key);
			assert.equal(acted.length, 1, `key ${key} works once the proposal has been rendered`);
		}
	});

	test("r followed immediately by y is refused until the reloaded proposal renders", () => {
		const { view, calls } = liveView(2);
		view.render(100);
		burst(view, "r", "y");
		assert.deepEqual(calls, []);
		view.render(100);
		burst(view, "y");
		assert.deepEqual(calls, [["p0", "settled"]]);
	});

	test("an overlay burst right after the store recovers acts on nothing unseen", async t => {
		const { cwd, manager } = makeProject(t);
		propose(manager, "Only");
		const ops = path.join(cwd, ".factory", "ops.jsonl");
		const saved = fs.readFileSync(ops);
		const { ctx } = fakeCtx(cwd, { hasUI: true, autoRender: false, script: c => {
			c.render(100);
			fs.rmSync(ops);
			c.handleInput("r");
			assert.match(text(c.render(100)), /Memory store unavailable/);
			fs.writeFileSync(ops, saved);
			c.handleInput("y");
			assert.equal(manager.store.loadSnapshot().decisions[0].status, "provisional");
			c.render(100);
			c.handleInput("y");
			c.handleInput("q");
		} });
		await openLedger(manager, "", ctx);
		assert.equal(manager.store.loadSnapshot().decisions[0].status, "settled");
	});

	test("tiny panes keep the selected proposal on screen and pageable at every height from 1 row", () => {
		for (const width of [30, 40, 85, 86, 120]) {
			for (let height = 1; height <= 5; height++) {
				const lines = renderTriLedger(proposals(3), { tab: 1, selected: 0 }, width, undefined, height);
				assert.ok(lines.length <= height);
				assert.match(lines.join("\n"), /Proposal 0/, `${width}x${height}: detail hidden: ${JSON.stringify(lines)}`);
			}
		}
	});

	test("a mutation is accepted only when the proposal's detail was in the last render (height sweep)", () => {
		for (const width of [40, 120]) {
			for (let height = 1; height <= 12; height++) {
				const calls: string[] = [];
				const view = new TriLedgerView({
					getSnapshot: () => proposals(3),
					onSettle: id => { calls.push(id); },
					getMaxLines: () => height,
				}, ANSI_THEME, () => {}, 1);
				const screen = text(view.render(width));
				view.handleInput("y");
				assert.ok(screen.includes("Proposal 0"), `${width}x${height}: proposal not on screen`);
				assert.deepEqual(calls, ["p0"], `${width}x${height}: a displayed proposal is settleable`);
			}
		}
	});

	test("every body line of a long proposal is reachable even in 1-4 row panes", () => {
		const body = Array.from({ length: 27 }, (_, i) => `body-${i}`).join("\n");
		const snap = snapshot({ decisions: [decision({ id: "long", title: "Long proposal", text: body })] });
		for (const width of [40, 66, 120]) {
			for (const height of [1, 2, 3, 4]) {
				const view = new TriLedgerView({ getSnapshot: () => snap, onSettle: () => {}, getMaxLines: () => height }, ANSI_THEME, () => {}, 1);
				const seen = new Set<string>();
				const grab = () => { const lines = view.render(width); assert.ok(lines.length <= height); for (const l of lines.map(strip)) for (const m of l.matchAll(/body-\d+/g)) seen.add(m[0]); };
				grab();
				for (let i = 0; i < 300; i++) {
					const before = view.state.scroll;
					pressAt(width, view, "\x1b[6~");
					grab();
					if (view.state.scroll === before) break;
				}
				for (let i = 0; i < 27; i++) assert.ok(seen.has(`body-${i}`), `${width}x${height}: body-${i} unreachable`);
			}
		}
	});
});
