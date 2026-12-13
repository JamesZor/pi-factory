import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { visibleWidth } from "@earendil-works/pi-tui";

import { FactoryEngine } from "../extensions/pi-factory/engine.ts";
import piFactory, { extractTrackFlag } from "../extensions/pi-factory/index.ts";
import {
	LaneConfigError,
	compileOwns,
	findDeltaCollision,
	normalizeOwnsPattern,
	productWitness,
	validateDisjointLanes,
} from "../extensions/pi-factory/lanes.ts";
import { TrackerPathError, resolveTrackDir, syncRepoTracker } from "../extensions/pi-factory/tracker.ts";
import type { AgentRunner, FactoryState, RunOptions, RunPacket, RunnerResult } from "../extensions/pi-factory/types.ts";
import { InspectorView, OVERLAY_OPTIONS, SPLIT_MIN_WIDTH, isInspectorOpen, openInspector } from "../extensions/pi-factory/ui/overlay.ts";
import { withUiLock } from "../extensions/pi-factory/ui/launcher.ts";
import { INSPECT_HINT, renderFactoryWidget } from "../extensions/pi-factory/ui/widget.ts";

delete process.env.PI_FACTORY_CHILD;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-factory-slice3-"));
const RUNS = path.join(TMP, "runs");
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

let seq = 0;
const sh = (cwd: string, cmd: string, args: string[]) => execFileSync(cmd, args, { cwd, encoding: "utf8" });
function makeRepo(files: Record<string, string> = { "README.md": "hi\n", "a/x.ts": "1\n", "b/y.ts": "2\n" }): string {
	const dir = path.join(TMP, `repo-${++seq}`);
	fs.mkdirSync(dir, { recursive: true });
	sh(dir, "git", ["init", "-q", "-b", "main"]);
	sh(dir, "git", ["config", "user.email", "t@example.com"]);
	sh(dir, "git", ["config", "user.name", "T"]);
	sh(dir, "git", ["config", "commit.gpgsign", "false"]);
	for (const [rel, body] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
		fs.writeFileSync(path.join(dir, rel), body);
	}
	sh(dir, "git", ["add", "-A"]);
	sh(dir, "git", ["commit", "-q", "-m", "init"]);
	return dir;
}

class ScriptedRunner implements AgentRunner {
	readonly calls: RunOptions[] = [];
	private readonly fn: (o: RunOptions) => Promise<Partial<RunnerResult>> | Partial<RunnerResult>;
	constructor(fn: (o: RunOptions) => Promise<Partial<RunnerResult>> | Partial<RunnerResult>) {
		this.fn = fn;
	}
	async run(o: RunOptions): Promise<RunnerResult> {
		const idx = this.calls.length;
		this.calls.push(o);
		const p = await this.fn(o);
		return {
			status: p.status ?? "ok",
			text: p.text ?? '```json\n{"verdict":"APPROVED","findings":[]}\n```',
			sessionFile: p.sessionFile ?? path.join(TMP, `s-${idx}.jsonl`),
			telemetry: { turn: 1, activity: "x", inputTokens: 1, outputTokens: 1, totalTokens: 2, cost: 0 },
			error: p.error,
			stderrTail: "",
			exitCode: 0,
			signal: null,
		};
	}
}

const laneOf = (o: RunOptions) => /### Your lane: (\S+)/.exec(o.prompt)?.[1];
const L = (id: string, owns: string[]) => ({ id, task: `do ${id}`, owns });

// ============================================================================================
describe("Pillar 1 — validateDisjointLanes (product automaton)", () => {
	test("accepts disjoint dirs/files/globs", () => {
		const v = validateDisjointLanes([L("a", ["src/a/", "docs/a.md"]), L("b", ["src/b/**", "tests/*.b.ts"]), L("c", ["./lib/c.ts"])]);
		assert.ok(v.ok, JSON.stringify(v));
		if (v.ok) assert.deepEqual(v.lanes[2]!.owns, ["lib/c.ts"]);
	});

	test("direct overlap with concrete witness", () => {
		const v = validateDisjointLanes([L("a", ["src/**/*.ts"]), L("b", ["src/b/"])]);
		assert.equal(v.ok, false);
		if (!v.ok && v.kind === "overlap") {
			assert.equal(v.overlap.kind, "overlap");
			assert.match(v.overlap.witness, /^src\/b\/.*\.ts$/);
		} else assert.fail(JSON.stringify(v));
		const star = validateDisjointLanes([L("a", ["*"]), L("b", ["x.md"])]);
		assert.ok(!star.ok && star.kind === "overlap");
		const sameFile = validateDisjointLanes([L("a", ["README.md"]), L("b", ["/README.md"])]);
		assert.ok(!sameFile.ok && sameFile.kind === "overlap" && sameFile.overlap.witness === "README.md");
	});

	test("blob-vs-tree ancestor collision (glob file vs directory contents)", () => {
		// `src/*.d` can name the file `src/x.d`; lane b owns `src/x.d/inner` paths only via glob.
		const v = validateDisjointLanes([L("a", ["src/*.d"]), L("b", ["src/x.d/*.ts"])]);
		assert.equal(v.ok, false);
		if (!v.ok && v.kind === "overlap") {
			assert.ok(["overlap", "ancestor"].includes(v.overlap.kind));
			assert.ok(v.overlap.witness.startsWith("src/"));
		}
		// Pure ancestor witness via productWitness directly on exact-file automata.
		const fileOnly = [[...("cfg")].map((c) => ({ k: "lit", c }) as never)];
		const w = productWitness(fileOnly, compileOwns("cfg/**"), "ancestor");
		assert.match(w ?? "", /^cfg\/./);
		assert.equal(productWitness(fileOnly, compileOwns("cfgx/**"), "ancestor"), undefined);
		assert.equal(productWitness(compileOwns("a/b.ts"), compileOwns("a/c.ts"), "overlap"), undefined);
	});

	test("structural validation", () => {
		const bad = (lanes: unknown, re: RegExp) => {
			const v = validateDisjointLanes(lanes);
			assert.ok(!v.ok && v.kind === "invalid", JSON.stringify(v));
			if (!v.ok) assert.match(v.message, re);
		};
		bad([L("a", ["x"])], /2\.\.8/);
		bad(Array.from({ length: 9 }, (_, i) => L(`l${i}`, [`d${i}/`])), /2\.\.8/);
		bad([L("a", ["x"]), L("a", ["y"])], /duplicate/);
		bad([L("staging", ["x"]), L("b", ["y"])], /reserved/);
		bad([L("build", ["x"]), L("b", ["y"])], /reserved/);
		bad([L("a b", ["x"]), L("b", ["y"])], /invalid id/);
		bad([{ id: "a", task: " ", owns: ["x"] }, L("b", ["y"])], /empty task/);
		bad([L("a", []), L("b", ["y"])], /non-empty owns/);
		bad([L("a", ["../x"]), L("b", ["y"])], /\.\./);
		bad([L("a", ["x\x1b[31m"]), L("b", ["y"])], /control/);
		assert.throws(() => normalizeOwnsPattern("  "), LaneConfigError);
		assert.equal(normalizeOwnsPattern("/./src/"), "src/");
	});

	test("findDeltaCollision catches same path and ancestor paths", () => {
		const e = (p: string) => ({ srcMode: "100644", dstMode: "100644", srcSha: "a", dstSha: "b", status: "M", path: p });
		assert.equal(findDeltaCollision([{ laneId: "a", entries: [e("x/1")] }, { laneId: "b", entries: [e("y/1")] }]), undefined);
		assert.equal(findDeltaCollision([{ laneId: "a", entries: [e("x")] }, { laneId: "b", entries: [e("x")] }])?.kind, "same_path");
		assert.equal(findDeltaCollision([{ laneId: "a", entries: [e("x")] }, { laneId: "b", entries: [e("x/y")] }])?.kind, "ancestor");
	});
});

describe("Pillar 1 — parallel_lanes engine", () => {
	test("overlap fails closed BEFORE spawning any builder or worktree", async () => {
		const dir = makeRepo();
		const runner = new ScriptedRunner(() => ({}));
		const e = new FactoryEngine({ runner, runsRoot: RUNS }, { mode: "parallel_lanes", task: "T", cwd: dir, autoRecon: false, lanes: [L("a", ["a/"]), L("b", ["a/x.ts"])] });
		const r = await e.run();
		assert.equal(r.status, "needs_you");
		assert.equal(r.needsYouReason, "lane_owns_overlap");
		assert.match(r.message ?? "", /a\/x\.ts/);
		assert.equal(runner.calls.length, 0);
		assert.equal(sh(dir, "git", ["worktree", "list"]).trim().split("\n").length, 1);
		assert.throws(() => new FactoryEngine({ runner, runsRoot: RUNS }, { mode: "parallel_lanes", task: "T", cwd: dir, lanes: [L("a", ["a/"])] }), LaneConfigError);
	});

	test("concurrent lanes → staging gate → single atomic integration with combined commit", async () => {
		const dir = makeRepo();
		fs.writeFileSync(path.join(dir, ".gitignore"), "*.log\n");
		sh(dir, "git", ["add", "-A"]);
		sh(dir, "git", ["commit", "-q", "-m", "ignore"]);
		const base = sh(dir, "git", ["rev-parse", "HEAD"]).trim();
		let inFlight = 0;
		let maxInFlight = 0;
		const runner = new ScriptedRunner(async (o) => {
			if (o.readOnly) return {};
			const lane = laneOf(o)!;
			inFlight++;
			maxInFlight = Math.max(maxInFlight, inFlight);
			await new Promise((r) => setTimeout(r, 60));
			inFlight--;
			if (lane === "a" && !o.sessionFile) {
				fs.writeFileSync(path.join(o.cwd, "a/x.ts"), "A2\n");
				fs.writeFileSync(path.join(o.cwd, "a/debug.log"), "ignored\n");
				try {
					sh(o.cwd, "git", ["add", "a/x.ts"]);
					sh(o.cwd, "git", ["-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "lane a"]);
				} catch (err) {
					const ex = err as { stderr?: unknown; stdout?: unknown }; throw new Error(`commit failed: ${String(ex.stderr)} ${String(ex.stdout)}`);
				}
			} else {
				fs.writeFileSync(path.join(o.cwd, "b/new.ts"), "B\n");
			}
			return {};
		});
		const e = new FactoryEngine(
			{ runner, runsRoot: RUNS },
			{ mode: "parallel_lanes", task: "T", cwd: dir, autoRecon: false, checkCommand: "test -f b/new.ts && grep -q A2 a/x.ts", lanes: [{ ...L("a", ["a/"]), checkCommand: "grep -q A2 a/x.ts" }, { ...L("b", ["b/"]), checkCommand: "test -f b/new.ts" }] },
		);
		const r = await e.run();
		assert.equal(r.status, "verified", r.message);
		assert.equal(maxInFlight, 2, "lane builders ran concurrently");
		assert.equal(fs.readFileSync(path.join(dir, "a/x.ts"), "utf8"), "A2\n");
		assert.equal(fs.readFileSync(path.join(dir, "b/new.ts"), "utf8"), "B\n");
		const head = sh(dir, "git", ["rev-parse", "HEAD"]).trim();
		assert.notEqual(head, base);
		assert.equal(sh(dir, "git", ["rev-parse", "HEAD~1"]).trim(), base, "exactly one combined commit");
		const committed = sh(dir, "git", ["show", "--name-only", "--format=", "HEAD"]).trim().split("\n").sort();
		assert.ok(committed.includes("a/x.ts") && !committed.some((p) => p.endsWith(".log")), committed.join(","));
		assert.equal(sh(dir, "git", ["worktree", "list"]).trim().split("\n").length, 1, "all lane + staging worktrees removed");
		assert.ok(r.laneStates?.every((l) => l.status === "verified"));
		const events = e.store.readEvents().map((x) => x.type);
		assert.equal(events.filter((t) => t === "worktree_integrated").length, 1);
	});

	test("a halted lane aborts siblings and never touches the live checkout", async () => {
		const dir = makeRepo();
		let siblingAborted = false;
		const runner = new ScriptedRunner(async (o) => {
			if (o.readOnly) return {};
			const lane = laneOf(o)!;
			if (lane === "a") {
				fs.writeFileSync(path.join(o.cwd, "a/x.ts"), "bad\n");
				return { status: "quota_paused", error: "429" };
			}
			await new Promise<void>((res) => {
				if (o.signal?.aborted) return res();
				o.signal?.addEventListener("abort", () => res(), { once: true });
				setTimeout(res, 5000);
			});
			siblingAborted = Boolean(o.signal?.aborted);
			return { status: "aborted" };
		});
		const e = new FactoryEngine({ runner, runsRoot: RUNS }, { mode: "parallel_lanes", task: "T", cwd: dir, autoRecon: false, lanes: [L("a", ["a/"]), L("b", ["b/"])] });
		const r = await e.run();
		assert.equal(r.status, "needs_you");
		assert.equal(r.needsYouReason, "quota_paused");
		assert.ok(siblingAborted);
		assert.equal(fs.readFileSync(path.join(dir, "a/x.ts"), "utf8"), "1\n");
		const a = r.laneStates!.find((l) => l.id === "a")!;
		assert.ok(a.worktreePath && fs.existsSync(a.worktreePath), "paused lane worktree preserved");
		assert.equal(r.laneStates!.find((l) => l.id === "b")!.worktreePath, undefined, "aborted sibling removed");
	});

	test("staging integration check failure → needs_you check_failed, live untouched", async () => {
		const dir = makeRepo();
		const runner = new ScriptedRunner((o) => {
			if (!o.readOnly) fs.writeFileSync(path.join(o.cwd, `${laneOf(o)}/z.ts`), "z\n");
			return {};
		});
		const e = new FactoryEngine({ runner, runsRoot: RUNS }, { mode: "parallel_lanes", task: "T", cwd: dir, autoRecon: false, checkCommand: "test ! -f a/z.ts || test ! -f b/z.ts", lanes: [{ ...L("a", ["a/"]), checkCommand: "true" }, { ...L("b", ["b/"]), checkCommand: "true" }] });
		const r = await e.run();
		assert.equal(r.needsYouReason, "check_failed", r.message);
		assert.ok(!fs.existsSync(path.join(dir, "a/z.ts")));
	});

	test("non-git cwd → worktree_unavailable", async () => {
		const dir = fs.mkdtempSync(path.join(TMP, "nogit-"));
		const e = new FactoryEngine({ runner: new ScriptedRunner(() => ({})), runsRoot: RUNS }, { mode: "parallel_lanes", task: "T", cwd: dir, autoRecon: false, lanes: [L("a", ["a/"]), L("b", ["b/"])] });
		assert.equal((await e.run()).needsYouReason, "worktree_unavailable");
	});
});

// ============================================================================================
const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t, bg: (_c: string, t: string) => t };
function richState(): FactoryState {
	return {
		runId: "r1",
		repoSlug: "x",
		mode: "parallel_lanes",
		cwd: "/tmp",
		status: "needs_you",
		phase: "review",
		round: 2,
		maxRepairs: 2,
		startedAt: 0,
		needsYouReason: "quota_paused",
		message: "evil \x1b]8;;http://x\x07link\x1b[31m red",
		seats: [
			{ id: "s1", role: "builder", label: "a Builder \x1b[2J", model: "cpro/claude-opus-5-5", family: "anthropic", status: "needs_you", round: 1, turn: 3, activity: "writing \x1b[31mfile", totalTokens: 5, cost: 0, epistemic: "Code", lane: "a" },
			{ id: "s2", role: "reviewer", label: "a correctness", model: "openai-codex/gpt-6.2-sol", family: "openai", status: "done", round: 1, turn: 1, activity: "ok", totalTokens: 5, cost: 0, epistemic: "Audit", lane: "a" },
		],
		openFindings: [{ severity: "P1", title: "bad \x1b[1mthing".repeat(20), detail: "d".repeat(400) }],
		notes: [],
		laneStates: [
			{ id: "a", task: "t", owns: ["a/"], builderModel: "m", status: "needs_you", phase: "build", round: 1, openFindings: [], notes: [] },
			{ id: "b", task: "t", owns: ["b/"], builderModel: "m", status: "verified", phase: "done", round: 1, openFindings: [], notes: [] },
		],
		showMeUrl: "http://127.0.0.1:8765/tok",
	};
}

describe("Pillar 2 — D4:split overlay inspector", () => {
	test("width invariant, sanitisation, split vs stacked across tabs", () => {
		const v = new InspectorView({ getState: richState, getEvents: () => [{ ts: "2026-12-13T00:00:00Z", type: "evil\x1b[31m", lane: "a" }], onAction: () => {} }, theme, () => {});
		for (const tab of ["1", "2", "3"]) {
			v.handleInput(tab);
			for (let w = 50; w <= 200; w += 7) {
				const lines = v.render(w);
				for (const l of lines) {
					assert.ok(visibleWidth(l) <= w, `tab ${tab} w ${w}: ${visibleWidth(l)}`);
					assert.ok(!/\x1b\]|\x1b\[2J|\x1b\[31m|\x1b\[1m/.test(l), JSON.stringify(l));
				}
			}
		}
		v.handleInput("1");
		assert.ok(v.render(120).some((l) => l.includes("│ ")), "wide = split");
		assert.ok(v.render(60).some((l) => l.startsWith("Seat 1/")), "narrow = stacked");
		assert.equal(SPLIT_MIN_WIDTH, 86);
		assert.ok(!("maxWidth" in OVERLAY_OPTIONS));
		assert.deepEqual(OVERLAY_OPTIONS, { anchor: "center", width: "92%", minWidth: 50, maxHeight: "85%", margin: 1 });
	});

	test("keyboard navigation and actions", () => {
		const acts: string[] = [];
		let closed = 0;
		const v = new InspectorView({ getState: richState, onAction: (a) => (acts.push(a), `did ${a}`) }, theme, () => closed++);
		v.handleInput("\x1b[B");
		assert.equal(v.selected, 1);
		v.handleInput("\x1b[A");
		assert.equal(v.selected, 0);
		v.handleInput("\t");
		assert.equal(v.tab, 2);
		v.handleInput("3");
		assert.equal(v.tab, 3);
		v.handleInput("1");
		v.handleInput("j");
		assert.equal(v.scroll, 1);
		v.handleInput("k");
		assert.equal(v.scroll, 0);
		for (const k of ["a", "r", "f", "F", "c", "o"]) v.handleInput(k);
		assert.deepEqual(acts, ["abort", "resume", "fallback_claude", "fallback_agy", "clear", "showme"]);
		assert.ok(v.render(100).some((l) => l.includes("did showme")));
		v.handleInput("q");
		v.handleInput("\x1b");
		assert.equal(closed, 2);
	});

	test("openInspector serialises behind the shared UI lock and refuses re-entry", async () => {
		const order: string[] = [];
		let release!: () => void;
		const held = withUiLock(() => new Promise<void>((r) => ((release = r), order.push("other-modal"))));
		let doneFn: ((v: void) => void) | undefined;
		let opts: unknown;
		const ctx = {
			hasUI: true,
			ui: {
				notify: () => {},
				custom: (factory: (...a: unknown[]) => { render(w: number): string[] }, o: unknown) => {
					order.push("inspector");
					opts = o;
					return new Promise<void>((res) => {
						doneFn = res;
						const comp = factory({ requestRender: () => {} }, theme, {}, () => res());
						assert.ok(comp.render(80).length > 0);
					});
				},
			},
		};
		const p = openInspector(ctx as never, { getState: richState, onAction: () => {} });
		assert.equal(await openInspector(ctx as never, { getState: richState, onAction: () => {} }), "busy");
		await new Promise((r) => setTimeout(r, 10));
		assert.deepEqual(order, ["other-modal"], "waits for the lock");
		release();
		await held;
		await new Promise((r) => setTimeout(r, 10));
		assert.deepEqual(order, ["other-modal", "inspector"]);
		assert.deepEqual(opts, { overlay: true, overlayOptions: OVERLAY_OPTIONS });
		doneFn!();
		assert.equal(await p, "opened");
		assert.equal(isInspectorOpen(), false);
	});

	test("widget renders parallel_lanes box-dag and advertises inspect", () => {
		const s = richState();
		for (let w = 40; w <= 160; w += 9) for (const l of renderFactoryWidget(s, w, theme, { now: 1000 })) assert.ok(visibleWidth(l) <= w);
		const text = renderFactoryWidget(s, 140, theme, { view: "drawer", now: 1000 }).join("\n");
		assert.match(text, /lanes×2/);
		assert.ok(text.includes(INSPECT_HINT));
		assert.match(text, /! a/);
	});

	test("extension registers alt+shift+w, /factory inspect|lanes, factory_run lanes+trackDir, propose keys unchanged, prompt file", async () => {
		const tools = new Map<string, any>();
		const shortcuts = new Map<string, any>();
		const commands = new Map<string, any>();
		const handlers = new Map<string, any[]>();
		const notes: string[] = [];
		piFactory(
			{
				registerTool: (t: any) => tools.set(t.name, t),
				registerShortcut: (k: string, o: any) => shortcuts.set(k, o),
				registerCommand: (n: string, o: any) => commands.set(n, o),
				on: (e: string, h: any) => handlers.set(e, [...(handlers.get(e) ?? []), h]),
				sendMessage: () => {},
			} as never,
			{ runner: new ScriptedRunner(() => ({})), runsRoot: RUNS },
		);
		assert.ok(shortcuts.has("alt+shift+w") && shortcuts.has("alt+w") && !shortcuts.has("alt+f"));
		const props = tools.get("factory_run").parameters.properties;
		assert.ok("lanes" in props && "trackDir" in props);
		assert.ok(props.mode.enum?.includes("parallel_lanes") ?? JSON.stringify(props.mode).includes("parallel_lanes"));
		assert.equal(Object.keys(tools.get("factory_propose").parameters.properties).length, 9);
		const comps = commands.get("factory").getArgumentCompletions("").map((x: any) => x.value);
		assert.ok(comps.includes("inspect") && comps.includes("lanes"));
		const ctx = { hasUI: false, cwd: TMP, mode: "rpc", ui: { notify: (m: string) => notes.push(m), setWidget: () => {} } };
		for (const h of handlers.get("session_start") ?? []) h({}, ctx);
		await commands.get("factory").handler("inspect", ctx);
		assert.match(notes.at(-1)!, /no run/);
		await commands.get("factory").handler("lanes", ctx);
		assert.match(notes.at(-1)!, /parallel_lanes/);
		assert.ok(fs.existsSync(path.join(HERE, "..", "prompts", "factory-lanes.md")));
		assert.deepEqual(extractTrackFlag("--track docs/work/x build do it"), { args: "build do it", trackDir: "docs/work/x" });
		assert.deepEqual(extractTrackFlag("review notes"), { args: "review notes" });
		for (const h of handlers.get("session_shutdown") ?? []) h({}, ctx);
	});
});

// ============================================================================================
function settled(status: FactoryState["status"] = "verified"): { packet: RunPacket; state: FactoryState } {
	const state = { ...richState(), status, verdict: "APPROVED" as const, endedAt: 5000, changedPaths: ["a/x.ts"] };
	const packet = { runId: "r1", mode: "parallel_lanes", verbatimPrompt: "do \x1b[31mit", contextCard: "", cwd: "/", owns: [], builderModel: "m", lenses: [], maxRepairs: 2, createdAt: "" } as RunPacket;
	return { packet, state };
}

describe("Pillar 3 — opt-in repo tracker sync", () => {
	test("no-op without trackDir; not_terminal refused", () => {
		const dir = makeRepo();
		const { packet, state } = settled();
		assert.deepEqual(syncRepoTracker(dir, undefined, packet, state), { written: [], skipped: "no_track_dir" });
		assert.deepEqual(syncRepoTracker(dir, "  ", packet, state), { written: [], skipped: "no_track_dir" });
		assert.equal(syncRepoTracker(dir, "docs/work", packet, { ...state, status: "running" }).skipped, "not_terminal");
		assert.equal(sh(dir, "git", ["status", "--porcelain"]).trim(), "");
	});

	test("writes sanitized STATE.md + DECISIONS.md; re-sync replaces the run's entry", () => {
		const dir = makeRepo();
		const { packet, state } = settled();
		const r = syncRepoTracker(path.join(dir, "a"), "docs/work/feat", packet, state);
		assert.equal(r.written.length, 2);
		const st = fs.readFileSync(path.join(dir, "docs/work/feat/STATE.md"), "utf8");
		assert.match(st, /VERIFIED/);
		assert.ok(!/\x1b/.test(st));
		syncRepoTracker(dir, "docs/work/feat", packet, state);
		syncRepoTracker(dir, "docs/work/feat", { ...packet }, { ...state, runId: "r2" });
		const dec = fs.readFileSync(path.join(dir, "docs/work/feat/DECISIONS.md"), "utf8");
		assert.equal((dec.match(/pi-factory:run:r1 /g) ?? []).length, 1);
		assert.equal((dec.match(/pi-factory:run:r2 /g) ?? []).length, 1);
	});

	test("confinement: .., absolute outside, .git, symlink escape, control chars", () => {
		const dir = makeRepo();
		const outside = fs.mkdtempSync(path.join(TMP, "out-"));
		fs.symlinkSync(outside, path.join(dir, "link"));
		for (const bad of ["../x", outside, ".git/x", "link/sub", "a\x00b", "."]) {
			assert.throws(() => resolveTrackDir(dir, bad), TrackerPathError, bad);
		}
		const { packet, state } = settled();
		assert.throws(() => syncRepoTracker(dir, "link", packet, state), TrackerPathError);
		assert.deepEqual(fs.readdirSync(outside), []);
	});

	test("engine syncs only after settlement; omitted trackDir writes nothing", async () => {
		const dir = makeRepo();
		let sawTrackerDuringRun = false;
		const runner = new ScriptedRunner(() => {
			if (fs.existsSync(path.join(dir, "docs/work/STATE.md"))) sawTrackerDuringRun = true;
			return {};
		});
		const r = await new FactoryEngine({ runner, runsRoot: RUNS }, { mode: "review_only", task: "t", cwd: dir, autoRecon: false, trackDir: "docs/work" }).run();
		assert.equal(r.status, "verified");
		assert.equal(sawTrackerDuringRun, false);
		assert.equal(r.trackedFiles?.length, 2);
		assert.ok(fs.existsSync(path.join(dir, "docs/work/DECISIONS.md")));
		const dir2 = makeRepo();
		await new FactoryEngine({ runner, runsRoot: RUNS }, { mode: "review_only", task: "t", cwd: dir2, autoRecon: false }).run();
		assert.equal(sh(dir2, "git", ["status", "--porcelain"]).trim(), "");
	});
});

// ============================================================================================
// Repair round 2 regressions (one test per bug class)
// ============================================================================================

describe("R2 — freeze-time character model & Owns path semantics", () => {
	test("non-BMP characters: freeze-time proof uses the runtime's UTF-16 code-unit model", async () => {
		const { matchesOwns } = await import("../extensions/pi-factory/context.ts");
		for (const [pa, pb] of [
			["src/😀", "src/😀*"],
			["src/😀", "src/?\uDE00"],
			["src/𝒳/", "src/*"],
			["😀", "?*"],
		] as const) {
			const v = validateDisjointLanes([L("a", [pa]), L("b", [pb])]);
			assert.equal(v.ok, false, `${pa} vs ${pb} must overlap`);
			if (!v.ok && v.kind === "overlap") {
				const w = v.overlap.witness;
				// Soundness: the witness really is matched by both runtime patterns (or is a descendant collision).
				// (`dir/` also covers `dir` itself per the contract — a blob-vs-tree collision — so probe `w/x` too.)
				const m = (pat: string) => matchesOwns(w, pat) || (pat.endsWith("/") && matchesOwns(`${w}/x`, pat));
				if (v.overlap.kind === "overlap") assert.ok(m(v.overlap.patternA) && m(v.overlap.patternB), w);
			}
		}
		assert.ok(validateDisjointLanes([L("a", ["src/😀"]), L("b", ["src/😁"])]).ok);
	});

	test("a real file named HEAD is never exempt from lane Owns", async () => {
		const { ownsViolations } = await import("../extensions/pi-factory/context.ts");
		assert.deepEqual(ownsViolations(["HEAD", "a/x"], ["a/"]), ["HEAD"]);
		const dir = makeRepo();
		const runner = new ScriptedRunner((o) => {
			if (!o.readOnly && laneOf(o) === "a") fs.writeFileSync(path.join(o.cwd, "HEAD"), "sneaky\n");
			return {};
		});
		const r = await new FactoryEngine({ runner, runsRoot: RUNS }, { mode: "parallel_lanes", task: "T", cwd: dir, autoRecon: false, lanes: [L("a", ["a/"]), L("b", ["b/"])] }).run();
		assert.equal(r.status, "needs_you");
		assert.equal(r.needsYouReason, "owns_violation");
		assert.match(r.message ?? "", /HEAD/);
		assert.ok(!fs.existsSync(path.join(dir, "HEAD")));
	});
});

describe("R2 — parallel_lanes baseline, staging purity, fail-fast", () => {
	test("same-SHA branch switch while lanes run → worktree_conflict, nothing integrated on either branch", async () => {
		const dir = makeRepo();
		const base = sh(dir, "git", ["rev-parse", "HEAD"]).trim();
		let switched = false;
		const runner = new ScriptedRunner((o) => {
			if (!o.readOnly) {
				fs.writeFileSync(path.join(o.cwd, `${laneOf(o)}/new.ts`), "n\n");
				if (!switched) {
					switched = true;
					sh(dir, "git", ["checkout", "-q", "-b", "other"]);
				}
			}
			return {};
		});
		const r = await new FactoryEngine({ runner, runsRoot: RUNS }, { mode: "parallel_lanes", task: "T", cwd: dir, autoRecon: false, lanes: [L("a", ["a/"]), L("b", ["b/"])] }).run();
		assert.equal(r.needsYouReason, "worktree_conflict", r.message);
		assert.match(r.message ?? "", /branch/);
		assert.ok(!fs.existsSync(path.join(dir, "a/new.ts")));
		assert.equal(sh(dir, "git", ["rev-parse", "other"]).trim(), base);
		assert.equal(sh(dir, "git", ["rev-parse", "main"]).trim(), base);
	});

	test("a successful staging check that rewrites an owned file is rejected (no unreviewed content lands)", async () => {
		const dir = makeRepo();
		const base = sh(dir, "git", ["rev-parse", "HEAD"]).trim();
		const runner = new ScriptedRunner((o) => {
			if (!o.readOnly) {
				fs.writeFileSync(path.join(o.cwd, `${laneOf(o)}/x.ts`.replace("b/x.ts", "b/y.ts")), "reviewed\n");
				if (laneOf(o) === "a") {
					sh(o.cwd, "git", ["add", "a/x.ts"]);
					sh(o.cwd, "git", ["-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "a"]);
				}
			}
			return {};
		});
		const r = await new FactoryEngine(
			{ runner, runsRoot: RUNS },
			{ mode: "parallel_lanes", task: "T", cwd: dir, autoRecon: false, checkCommand: "echo UNREVIEWED > a/x.ts", lanes: [{ ...L("a", ["a/"]), checkCommand: "true" }, { ...L("b", ["b/"]), checkCommand: "true" }] },
		).run();
		assert.equal(r.status, "needs_you");
		assert.equal(r.needsYouReason, "worktree_conflict");
		assert.match(r.message ?? "", /unreviewed change to: a\/x\.ts/);
		assert.equal(fs.readFileSync(path.join(dir, "a/x.ts"), "utf8"), "1\n");
		assert.equal(sh(dir, "git", ["rev-parse", "HEAD"]).trim(), base, "no combined commit integrated");
	});

	test("a lane whose runner aborts on its own cancels its siblings (fail-fast)", async () => {
		const dir = makeRepo();
		let siblingCancelled = false;
		const runner = new ScriptedRunner(async (o) => {
			if (o.readOnly) return {};
			if (laneOf(o) === "a") return { status: "aborted" };
			await new Promise<void>((res) => {
				if (o.signal?.aborted) return res();
				o.signal?.addEventListener("abort", () => res(), { once: true });
				setTimeout(res, 5000);
			});
			siblingCancelled = Boolean(o.signal?.aborted);
			return { status: "aborted" };
		});
		const t0 = Date.now();
		const r = await new FactoryEngine({ runner, runsRoot: RUNS }, { mode: "parallel_lanes", task: "T", cwd: dir, autoRecon: false, lanes: [L("a", ["a/"]), L("b", ["b/"])] }).run();
		assert.ok(siblingCancelled, "sibling builder received the cancellation");
		assert.ok(Date.now() - t0 < 4000);
		assert.equal(r.status, "needs_you");
		assert.equal(r.needsYouReason, "runner_error");
		assert.equal(r.laneStates!.find((l) => l.id === "a")!.status, "needs_you");
		assert.equal(r.laneStates!.find((l) => l.id === "b")!.status, "aborted");
	});
});

describe("R2 — tracker confinement & resume interplay", () => {
	test("symlinks are refused anywhere in trackDir (into .git, onto the root, dangling, out of repo)", () => {
		const dir = makeRepo();
		fs.symlinkSync(path.join(dir, ".git"), path.join(dir, "gitlink"));
		fs.symlinkSync(path.join(dir, ".git/hooks"), path.join(dir, "hooklink"));
		fs.symlinkSync("..", path.join(dir, "a/up"));
		fs.symlinkSync(path.join(TMP, "does-not-exist"), path.join(dir, "dangling"));
		fs.symlinkSync("b", path.join(dir, "alias")); // in-repo alias: validated path must equal written path
		for (const bad of ["gitlink", "hooklink/x", "a/up", "a/up/docs", "dangling", "dangling/x", "README.md/x", "alias", "alias/docs"]) {
			assert.throws(() => resolveTrackDir(dir, bad), TrackerPathError, bad);
		}
		const { packet, state } = settled();
		for (const bad of ["gitlink", "dangling/sub"]) assert.throws(() => syncRepoTracker(dir, bad, packet, state), TrackerPathError);
		assert.ok(!fs.existsSync(path.join(dir, ".git/STATE.md")));
		assert.ok(!fs.existsSync(path.join(TMP, "does-not-exist")));
	});

	test("pause → tracker sync → resume → integration succeeds; a later user edit is still drift", async () => {
		for (const userEdits of [false, true]) {
			const dir = makeRepo({ "src/part1.ts": "old\n" });
			let call = 0;
			const runner = new ScriptedRunner((o) => {
				if (o.readOnly) return {};
				call++;
				if (call === 1) {
					fs.writeFileSync(path.join(o.cwd, "src/part1.ts"), "P1\n");
					return { status: "quota_paused", error: "429", sessionFile: path.join(TMP, `res-${userEdits}.jsonl`) };
				}
				fs.writeFileSync(path.join(o.cwd, "src/part2.ts"), "P2\n");
				return {};
			});
			const paused = await new FactoryEngine({ runner, runsRoot: RUNS }, { mode: "build_review", task: "t", contextCard: "c", cwd: dir, owns: ["src/"], trackDir: "docs/work" }).run();
			assert.equal(paused.needsYouReason, "quota_paused");
			assert.equal(paused.trackedFiles?.length, 2, "tracker synced on pause");
			assert.ok(paused.worktreePath);
			if (userEdits) fs.writeFileSync(path.join(dir, "docs/work/STATE.md"), "user rewrote this\n");
			const resumed = await new FactoryEngine(
				{ runner, runsRoot: RUNS },
				{ mode: "build_review", task: "t", contextCard: "c", cwd: dir, owns: ["src/"], trackDir: "docs/work", resumeSessionFile: paused.builderSessionFile, resumeWorktreePath: paused.worktreePath },
			).run();
			if (userEdits) {
				assert.equal(resumed.needsYouReason, "worktree_conflict", "user edit after the factory's write is drift");
				assert.equal(fs.readFileSync(path.join(dir, "src/part1.ts"), "utf8"), "old\n");
			} else {
				assert.equal(resumed.status, "verified", resumed.message);
				assert.equal(fs.readFileSync(path.join(dir, "src/part2.ts"), "utf8"), "P2\n");
				assert.match(fs.readFileSync(path.join(dir, "docs/work/STATE.md"), "utf8"), /VERIFIED/);
			}
		}
	});
});

describe("R2 — extension: inspector keys, resume eligibility, --track plumbing", () => {
	type Ext = {
		tools: Map<string, any>;
		shortcuts: Map<string, any>;
		commands: Map<string, any>;
		sent: Array<{ content: string; customType: string; details?: any }>;
		notes: string[];
		ctx: any;
		keys: string[][];
		shutdown: () => void;
	};
	function ext(runner: AgentRunner, cwd: string): Ext {
		const tools = new Map<string, any>();
		const shortcuts = new Map<string, any>();
		const commands = new Map<string, any>();
		const handlers = new Map<string, any[]>();
		const sent: Ext["sent"] = [];
		const notes: string[] = [];
		const keys: string[][] = [];
		piFactory(
			{
				registerTool: (t: any) => tools.set(t.name, t),
				registerShortcut: (k: string, o: any) => shortcuts.set(k, o),
				registerCommand: (n: string, o: any) => commands.set(n, o),
				on: (e: string, h: any) => handlers.set(e, [...(handlers.get(e) ?? []), h]),
				sendMessage: (m: any) => sent.push(m),
			} as never,
			{ runner, runsRoot: RUNS },
		);
		const ctx: any = {
			hasUI: true,
			mode: "tui",
			cwd,
			ui: {
				notify: (m: string) => notes.push(m),
				setWidget: () => {},
				// Drive the inspector with the next queued key script, capturing the rendered action message.
				custom: (factory: any) =>
					new Promise<void>((res) => {
						const comp = factory({ requestRender: () => {} }, theme, {}, () => res());
						for (const k of keys.shift() ?? []) {
							comp.handleInput(k);
							notes.push(`overlay:${comp.render(120).join("\n")}`);
						}
					}),
			},
		};
		for (const h of handlers.get("session_start") ?? []) h({}, ctx);
		return { tools, shortcuts, commands, sent, notes, ctx, keys, shutdown: () => (handlers.get("session_shutdown") ?? []).forEach((h) => h({}, ctx)) };
	}
	const run = (h: Ext, params: Record<string, unknown>) => h.tools.get("factory_run").execute("id", { background: false, autoRecon: false, contextCard: "c", ...params }, undefined, undefined, h.ctx);
	const runDirPacket = (h: Ext) => {
		const st = (h.tools.get("factory_status") as any).execute("id", {}, undefined, undefined, h.ctx);
		return st.then((x: any) => JSON.parse(fs.readFileSync(path.join(x.details.state.runDir, "packet.json"), "utf8")) as RunPacket);
	};
	const waitIdle = async (h: Ext) => {
		for (let i = 0; i < 200; i++) {
			const st = await h.tools.get("factory_status").execute("id", {}, undefined, undefined, h.ctx);
			if (st.details.state && st.details.state.status !== "running") return st.details.state as FactoryState;
			await new Promise((r) => setTimeout(r, 25));
		}
		throw new Error("run did not settle");
	};

	test("Kitty CSI-u / modifyOtherKeys encodings drive the inspector exactly like legacy bytes", () => {
		const cases: Array<[string, ReturnType<typeof InspectorView.parseKey>]> = [
			["\x1b", "close"],
			["\x1b[27u", "close"],
			["q", "close"],
			["\x1b[113u", "close"],
			["\t", "tab"],
			["\x1b[9u", "tab"],
			["\x1b[B", "down"],
			["\x1b[1;1B", "down"],
			["\x1b[A", "up"],
			["f", "fallback_claude"],
			["\x1b[102u", "fallback_claude"],
			["F", "fallback_agy"],
			["\x1b[102;2u", "fallback_agy"],
			["\x1b[6~", "page_down"],
			["\x1b[5~", "page_up"],
			["\x1b[50u", "tab2"],
			// xterm modifyOtherKeys: CSI 27 ; <mod> ; <code> ~
			["\x1b[27;1;9~", "tab"],
			["\x1b[27;1;27~", "close"],
			["\x1b[27;1;113~", "close"],
			["\x1b[27;1;102~", "fallback_claude"],
			["\x1b[27;2;70~", "fallback_agy"],
			["\x1b[27;1;49~", "tab1"],
			["\x1b[27;1;106~", "line_down"],
			["\x1b[27;1;97~", "abort"],
			["x", undefined],
		];
		for (const [data, want] of cases) assert.equal(InspectorView.parseKey(data), want, JSON.stringify(data));
		let closed = 0;
		const v = new InspectorView({ getState: richState, onAction: () => {} }, theme, () => closed++);
		v.handleInput("\x1b[9u");
		assert.equal(v.tab, 2);
		v.handleInput("\x1b[27;1;9~");
		assert.equal(v.tab, 3, "modifyOtherKeys Tab advances the tab");
		v.handleInput("\x1b[27u");
		assert.equal(closed, 1);
		v.handleInput("\x1b[27;1;27~");
		assert.equal(closed, 2, "modifyOtherKeys Escape closes");
	});

	test("inspector r refuses a verified run; f is refused off quota; Kitty Esc closes and releases the lock", async () => {
		const dir = makeRepo();
		const h = ext(new ScriptedRunner(() => ({})), dir);
		const r = await run(h, { mode: "review_only", task: "t", cwd: dir });
		assert.equal(r.details.status, "verified");
		h.keys.push(["r", "f", "\x1b[27u"]);
		await h.shortcuts.get("alt+shift+w").handler(h.ctx);
		const text = h.notes.filter((n) => n.startsWith("overlay:")).join("\n");
		assert.match(text, /is verified; only a paused/);
		assert.match(text, /only offered on quota_paused/);
		assert.equal(isInspectorOpen(), false);
		// lock released: a second open works
		h.keys.push(["q"]);
		await h.commands.get("factory").handler("inspect", h.ctx);
		assert.equal(isInspectorOpen(), false);
		h.shutdown();
	});

	test("f on a quota-paused build WITHOUT a session file starts a cli:claude fallback in the preserved worktree", async () => {
		const dir = makeRepo({ "src/a.ts": "a\n" });
		let calls = 0;
		const runner = new ScriptedRunner((o) => {
			if (o.readOnly) return {};
			calls++;
			if (calls === 1) {
				fs.writeFileSync(path.join(o.cwd, "src/a.ts"), "WIP\n");
				return { status: "quota_paused", error: "429", sessionFile: "" };
			}
			assert.equal(o.model, "cli:claude");
			assert.equal(fs.readFileSync(path.join(o.cwd, "src/a.ts"), "utf8"), "WIP\n", "fallback runs in the preserved worktree");
			return {};
		});
		const h = ext(runner, dir);
		const r = await run(h, { mode: "build_review", task: "t", cwd: dir, owns: ["src/"], builderModel: "cpro/claude-opus-5-5" });
		assert.equal(r.details.needsYouReason, "quota_paused");
		assert.ok(!r.details.builderSessionFile);
		h.keys.push(["\x1b[102u", "q"]);
		await h.shortcuts.get("alt+shift+w").handler(h.ctx);
		assert.match(h.notes.filter((n) => n.startsWith("overlay:")).join("\n"), /started in the background/);
		const st = await waitIdle(h);
		assert.equal(calls, 2);
		assert.equal(st.status, "verified", st.message);
		assert.equal(fs.readFileSync(path.join(dir, "src/a.ts"), "utf8"), "WIP\n");
		h.shutdown();
	});

	test("r on a paused lane resumes the WHOLE parallel run: reattached lane + sibling re-run + staging gate", async () => {
		for (const stagingPasses of [false, true]) {
			const dir = makeRepo();
			const base = sh(dir, "git", ["rev-parse", "HEAD"]).trim();
			let phase = 1;
			const runner = new ScriptedRunner(async (o) => {
				if (o.readOnly) return {};
				const lane = laneOf(o);
				if (phase === 1) {
					if (lane === "a") return { status: "quota_paused", error: "429", sessionFile: path.join(TMP, `lane-a-${stagingPasses}.jsonl`) }; // pauses BEFORE editing
					await new Promise<void>((res) => (o.signal?.aborted ? res() : o.signal?.addEventListener("abort", () => res(), { once: true })));
					return { status: "aborted" };
				}
				if (lane === "a") {
					assert.equal(o.sessionFile, path.join(TMP, `lane-a-${stagingPasses}.jsonl`), "lane a continues its own session");
					fs.writeFileSync(path.join(o.cwd, "a/x.ts"), "A2\n");
				} else fs.writeFileSync(path.join(o.cwd, "b/y.ts"), "B2\n");
				return {};
			});
			const h = ext(runner, dir);
			const checkCommand = stagingPasses ? "grep -q A2 a/x.ts && grep -q B2 b/y.ts" : "false";
			const r = await run(h, { mode: "parallel_lanes", task: "T", cwd: dir, checkCommand, lanes: [{ ...L("a", ["a/"]), checkCommand: "true" }, { ...L("b", ["b/"]), checkCommand: "true" }] });
			assert.equal(r.details.needsYouReason, "quota_paused");
			const pausedA = r.details.laneStates.find((l: any) => l.id === "a");
			assert.ok(pausedA.worktreePath && fs.existsSync(pausedA.worktreePath), "a lane paused before any edit keeps its worktree");
			phase = 2;
			h.keys.push(["r", "q"]);
			await h.shortcuts.get("alt+shift+w").handler(h.ctx);
			assert.match(h.notes.filter((n) => n.startsWith("overlay:")).join("\n"), /started in the background/);
			const st = await waitIdle(h);
			const pk = await runDirPacket(h);
			assert.equal(pk.mode, "parallel_lanes", "resume never degrades to a standalone build_review");
			assert.equal(pk.lanes?.length, 2);
			if (stagingPasses) {
				assert.equal(st.status, "verified", st.message);
				assert.equal(fs.readFileSync(path.join(dir, "a/x.ts"), "utf8"), "A2\n");
				assert.equal(fs.readFileSync(path.join(dir, "b/y.ts"), "utf8"), "B2\n");
			} else {
				assert.equal(st.needsYouReason, "check_failed", "failing top-level integration check still blocks the resumed lane");
				assert.equal(fs.readFileSync(path.join(dir, "a/x.ts"), "utf8"), "1\n");
				assert.equal(sh(dir, "git", ["rev-parse", "HEAD"]).trim(), base);
			}
			h.shutdown();
		}
	});

	test("f on a lane paused before editing is offered (worktree preserved) and runs cli:claude for that lane only", async () => {
		const dir = makeRepo();
		let phase = 1;
		const models: Record<string, string | undefined> = {};
		const runner = new ScriptedRunner(async (o) => {
			if (o.readOnly) return {};
			const lane = laneOf(o)!;
			if (phase === 1) {
				if (lane === "a") return { status: "quota_paused", error: "429", sessionFile: "" };
				await new Promise<void>((res) => (o.signal?.aborted ? res() : o.signal?.addEventListener("abort", () => res(), { once: true })));
				return { status: "aborted" };
			}
			models[lane] = o.model;
			assert.equal(o.sessionFile, undefined, "fallback starts a NEW session");
			return {};
		});
		const h = ext(runner, dir);
		const r = await run(h, { mode: "parallel_lanes", task: "T", cwd: dir, builderModel: "cpro/claude-opus-5-5", lanes: [L("a", ["a/"]), L("b", ["b/"])] });
		assert.equal(r.details.needsYouReason, "quota_paused");
		assert.ok(r.details.laneStates.find((l: any) => l.id === "a").worktreePath);
		phase = 2;
		h.keys.push(["f", "q"]);
		await h.shortcuts.get("alt+shift+w").handler(h.ctx);
		const st = await waitIdle(h);
		assert.equal(st.status, "verified", st.message);
		assert.deepEqual(models, { a: "cli:claude", b: "cpro/claude-opus-5-5" });
		h.shutdown();
	});

	test("/factory resume --track <dir> reaches the resumed packet; /factory lanes --track hands the verbatim task + dir to the agent", async () => {
		const dir = makeRepo({ "src/a.ts": "a\n" });
		let calls = 0;
		const runner = new ScriptedRunner((o) => {
			if (o.readOnly) return {};
			calls++;
			return calls === 1 ? { status: "quota_paused", error: "429", sessionFile: path.join(TMP, "trk.jsonl") } : {};
		});
		const h = ext(runner, dir);
		await run(h, { mode: "build_review", task: "t", cwd: dir, owns: ["src/"] });
		await h.commands.get("factory").handler("resume --track docs/trk keep going", h.ctx);
		await waitIdle(h);
		const pk = await runDirPacket(h);
		assert.equal(pk.trackDir, "docs/trk");
		assert.match(pk.verbatimPrompt, /Resume instruction \(verbatim\): keep going$/);
		assert.ok(fs.existsSync(path.join(dir, "docs/trk/STATE.md")));

		await h.commands.get("factory").handler("lanes --track docs/lanes split the --track parser and UI", h.ctx);
		const msg = h.sent.at(-1)!;
		assert.equal(msg.customType, "pi-factory-lanes");
		assert.equal(msg.details.trackDir, "docs/lanes");
		assert.equal(msg.details.task, "split the --track parser and UI");
		assert.match(msg.content, /trackDir: "docs\/lanes"/);
		await h.commands.get("factory").handler("lanes refactor the --track flag", h.ctx);
		assert.equal(h.sent.at(-1)!.details.trackDir, undefined, "--track inside notes is payload, not an opt-in");
		assert.equal(h.sent.at(-1)!.details.task, "refactor the --track flag");
		h.shutdown();
	});

	test("extractTrackFlag honours option position only and preserves the payload verbatim", () => {
		assert.deepEqual(extractTrackFlag("--track d build x"), { args: "build x", trackDir: "d" });
		assert.deepEqual(extractTrackFlag("--track=d build x"), { args: "build x", trackDir: "d" });
		assert.deepEqual(extractTrackFlag("build --track d  fix  the thing "), { args: "build  fix  the thing ", trackDir: "d" });
		assert.deepEqual(extractTrackFlag("review please check --track docs handling"), { args: "review please check --track docs handling" });
		assert.deepEqual(extractTrackFlag("build fix the --track=x flag"), { args: "build fix the --track=x flag" });
		assert.deepEqual(extractTrackFlag("build --tracking x"), { args: "build --tracking x" });
	});
});

// ============================================================================================
// Repair round 3 regressions
// ============================================================================================

describe("R3 — staging HEAD is factory-owned", () => {
	test("a check that commits unreviewed content then restores the tree (no lane commits) is refused", async () => {
		const dir = makeRepo();
		const base = sh(dir, "git", ["rev-parse", "HEAD"]).trim();
		const runner = new ScriptedRunner((o) => {
			if (!o.readOnly) fs.writeFileSync(path.join(o.cwd, `${laneOf(o)}/new.ts`), "reviewed\n"); // uncommitted lane edits
			return {};
		});
		const sneaky = [
			"git -c core.hooksPath=/dev/null -c user.name=x -c user.email=x@x commit -q --allow-empty -m evil",
			"echo EVIL > a/x.ts && git add a/x.ts && git -c core.hooksPath=/dev/null -c user.name=x -c user.email=x@x commit -q -m evil1",
			"git checkout -q HEAD~1 -- a/x.ts && git -c core.hooksPath=/dev/null -c user.name=x -c user.email=x@x commit -q -m restore",
		];
		for (const checkCommand of [sneaky[0]!, `${sneaky[1]} && ${sneaky[2]}`]) {
			const r = await new FactoryEngine(
				{ runner, runsRoot: RUNS },
				{ mode: "parallel_lanes", task: "T", cwd: dir, autoRecon: false, checkCommand, lanes: [{ ...L("a", ["a/"]), checkCommand: "true" }, { ...L("b", ["b/"]), checkCommand: "true" }] },
			).run();
			assert.equal(r.status, "needs_you", checkCommand);
			assert.equal(r.needsYouReason, "worktree_conflict");
			assert.match(r.message ?? "", /moved staging HEAD/);
			assert.equal(sh(dir, "git", ["rev-parse", "HEAD"]).trim(), base, "live branch never fast-forwarded to check commits");
			assert.ok(!fs.existsSync(path.join(dir, "a/new.ts")));
		}
	});
});

describe("R3 — tracker re-baselining is exact", () => {
	test("'..work' style trackDir is in-repo: pause → sync → resume integrates", async () => {
		const dir = makeRepo({ "src/p.ts": "old\n" });
		let call = 0;
		const runner = new ScriptedRunner((o) => {
			if (o.readOnly) return {};
			call++;
			if (call === 1) {
				fs.writeFileSync(path.join(o.cwd, "src/p.ts"), "P1\n");
				return { status: "quota_paused", error: "429", sessionFile: path.join(TMP, "dotdot.jsonl") };
			}
			return {};
		});
		const paused = await new FactoryEngine({ runner, runsRoot: RUNS }, { mode: "build_review", task: "t", contextCard: "c", cwd: dir, owns: ["src/"], trackDir: "..work" }).run();
		assert.equal(paused.trackedFiles?.length, 2);
		assert.ok(fs.existsSync(path.join(dir, "..work/STATE.md")));
		const resumed = await new FactoryEngine(
			{ runner, runsRoot: RUNS },
			{ mode: "build_review", task: "t", contextCard: "c", cwd: dir, owns: ["src/"], resumeSessionFile: paused.builderSessionFile, resumeWorktreePath: paused.worktreePath },
		).run();
		assert.equal(resumed.status, "verified", resumed.message);
		assert.equal(fs.readFileSync(path.join(dir, "src/p.ts"), "utf8"), "P1\n");
	});

	test("a user edit landing between the tracker write and re-baselining is NOT absorbed", async () => {
		const { createScratchWorktree, recordFactoryLiveWrites, integrateScratchWorktree, removeScratchWorktree } = await import("../extensions/pi-factory/worktree.ts");
		const { snapshotTree } = await import("../extensions/pi-factory/context.ts");
		for (const userRace of [false, true]) {
			const dir = makeRepo();
			const runDir = path.join(TMP, `rb-${++seq}`);
			const wt = await createScratchWorktree({ cwd: dir, runDir, runId: `rb${seq}`, laneId: "build", tmpDir: path.join(runDir, "tmp") });
			const { packet, state } = settled("needs_you");
			const r = syncRepoTracker(dir, "docs/w", packet, state);
			if (userRace) fs.appendFileSync(path.join(dir, "docs/w/STATE.md"), "user edit\n");
			const accepted = await recordFactoryLiveWrites(wt.wtRoot, r.outputs ?? []);
			// Only byte-exact factory outputs are re-baselined; the user-edited STATE.md stays visible as drift.
			assert.deepEqual(accepted.sort(), userRace ? ["docs/w/DECISIONS.md"] : ["docs/w/DECISIONS.md", "docs/w/STATE.md"]);
			const { reattachScratchWorktree } = await import("../extensions/pi-factory/worktree.ts");
			const re = await reattachScratchWorktree(wt.wtRoot, dir);
			const integ = await integrateScratchWorktree(re, await snapshotTree(re.wtRoot, path.join(runDir, "tmp")), { tmpDir: path.join(runDir, "tmp") });
			assert.equal(integ.ok, !userRace, JSON.stringify(integ));
			await removeScratchWorktree(re);
		}
	});

	test("R3 review regressions: reattached lane preserved on resume drift/sibling fail, assume-unchanged staging drift, pinned staging branch, pre-sync/chmod/$ tracker safety, __proto__ lane resume, and >20-seat rail scroll", async () => {
		const { createScratchWorktree, recordFactoryLiveWrites, integrateScratchWorktree, reattachScratchWorktree, removeScratchWorktree } = await import("../extensions/pi-factory/worktree.ts");
		const { commitStagingTree } = await import("../extensions/pi-factory/lanes.ts");
		const { snapshotTree } = await import("../extensions/pi-factory/context.ts");

		// 1. Reattached lane worktree with uncommitted edits is NEVER deleted on resume live-drift conflict or sibling failure!
		{
			const dir = makeRepo();
			let phase = 1;
			const runner = new ScriptedRunner(async (o) => {
				if (o.readOnly) return {};
				const lane = laneOf(o);
				if (phase === 1) {
					if (lane === "a") {
						fs.writeFileSync(path.join(o.cwd, "a/x.ts"), "UNCOMMITTED_PRECIOUS_WORK\n");
						return { status: "quota_paused", error: "429", sessionFile: path.join(TMP, "r3-a.jsonl") };
					}
					await new Promise<void>((res) => (o.signal?.aborted ? res() : o.signal?.addEventListener("abort", () => res(), { once: true })));
					return { status: "aborted" };
				}
				return {};
			});
			const p1 = await new FactoryEngine(
				{ runner, runsRoot: RUNS },
				{ mode: "parallel_lanes", task: "T", contextCard: "c", cwd: dir, lanes: [L("a", ["a/"]), L("b", ["b/"])] },
			).run();
			assert.equal(p1.status, "needs_you");
			const laneA = p1.laneStates?.find((l) => l.id === "a")!;
			assert.ok(laneA.worktreePath && fs.existsSync(laneA.worktreePath));

			// User modifies live checkout -> resume hits worktree_conflict -> lane A's uncommitted work MUST survive!
			phase = 2;
			fs.writeFileSync(path.join(dir, "README.md"), "user drift\n");
			const p2 = await new FactoryEngine(
				{ runner, runsRoot: RUNS },
				{
					mode: "parallel_lanes",
					task: "T",
					contextCard: "c",
					cwd: dir,
					lanes: [L("a", ["a/"]), L("b", ["b/"])],
					resumeLanes: { a: { worktreePath: laneA.worktreePath!, sessionFile: laneA.builderSessionFile } },
				},
			).run();
			assert.equal(p2.status, "needs_you");
			assert.equal(p2.needsYouReason, "worktree_conflict");
			assert.equal(fs.existsSync(laneA.worktreePath!), true, "reattached worktree preserved on resume conflict");
			assert.equal(fs.readFileSync(path.join(laneA.worktreePath!, "a/x.ts"), "utf8"), "UNCOMMITTED_PRECIOUS_WORK\n");
			await removeScratchWorktree({ repoRoot: dir, wtRoot: laneA.worktreePath!, branch: laneA.worktreeBranch! });
		}

		// 2. assume-unchanged live file edit after lane setup is caught by tree comparison before staging overwrites it!
		{
			const dir = makeRepo();
			sh(dir, "git", ["update-index", "--assume-unchanged", "a/x.ts"]);
			const res = await new FactoryEngine(
				{
					runner: new ScriptedRunner((o) => {
						if (!o.readOnly) {
							const lane = laneOf(o);
							if (lane === "a") {
								fs.writeFileSync(path.join(o.cwd, "a/x.ts"), "LANE_A\n");
								// Simulate user editing assume-unchanged file in live checkout while lanes run!
								fs.writeFileSync(path.join(dir, "a/x.ts"), "USER_ASSUME_UNCHANGED_LIVE\n");
							} else {
								fs.writeFileSync(path.join(o.cwd, "b/y.ts"), "LANE_B\n");
							}
						}
						return {};
					}),
					runsRoot: RUNS,
				},
				{ mode: "parallel_lanes", task: "T", contextCard: "c", cwd: dir, lanes: [L("a", ["a/"]), L("b", ["b/"])] },
			).run();
			assert.equal(res.status, "needs_you");
			assert.equal(res.needsYouReason, "worktree_conflict");
			assert.equal(fs.readFileSync(path.join(dir, "a/x.ts"), "utf8"), "USER_ASSUME_UNCHANGED_LIVE\n", "live assume-unchanged edit never overwritten");
			for (const ls of res.laneStates ?? []) {
				if (ls.worktreePath) await removeScratchWorktree({ repoRoot: dir, wtRoot: ls.worktreePath, branch: ls.worktreeBranch! });
			}
		}

		// 3. Pinned staging branch: commitStagingTree refuses if symbolic-ref HEAD was redirected!
		{
			const dir = makeRepo();
			const runDir = path.join(TMP, `pin-${++seq}`);
			const st = await createScratchWorktree({ cwd: dir, runDir, runId: `pin${seq}`, laneId: "staging", tmpDir: path.join(runDir, "tmp") });
			try {
				await assert.rejects(
					() => commitStagingTree(st.wtRoot, "wrong-branch", st.baseHead, st.scratchBaseTree, [], "msg", path.join(runDir, "tmp")),
					/redirected/,
				);
			} finally {
				await removeScratchWorktree(st);
			}
		}

		// 4. Tracker pre-sync user edit to DECISIONS.md AND post-sync chmod are NOT absorbed; `$&` in task does not duplicate/corrupt DECISIONS.md!
		{
			const dir = makeRepo({ "README.md": "hi\n", "docs/w/DECISIONS.md": "# pi-factory — decisions log\n\ninitial\n" });
			const runDir = path.join(TMP, `tr3-${++seq}`);
			const wt = await createScratchWorktree({ cwd: dir, runDir, runId: `tr3${seq}`, laneId: "build", tmpDir: path.join(runDir, "tmp") });
			// User edits DECISIONS.md AFTER baseline capture, BEFORE tracker sync runs!
			fs.appendFileSync(path.join(dir, "docs/w/DECISIONS.md"), "USER_PRE_SYNC_NOTE\n");
			const { packet, state } = settled("needs_you");
			packet.verbatimPrompt = "Cost $& and $' and $$100";
			const r1 = syncRepoTracker(dir, "docs/w", packet, state);
			// Re-syncing same runId with `$&` / `$'` / `$$` replaces cleanly once without regex/dollar corruption:
			const r2 = syncRepoTracker(dir, "docs/w", packet, state);
			const decBody = fs.readFileSync(path.join(dir, "docs/w/DECISIONS.md"), "utf8");
			assert.equal((decBody.match(/<!-- pi-factory:run:/g) ?? []).length, 1, "single entry after re-sync with dollar patterns");
			assert.match(decBody, /USER_PRE_SYNC_NOTE/);
			// Also user chmods STATE.md after sync!
			fs.chmodSync(path.join(dir, "docs/w/STATE.md"), 0o755);
			const accepted = await recordFactoryLiveWrites(wt.wtRoot, r2.outputs ?? [], path.join(runDir, "tmp"));
			assert.deepEqual(accepted, [], "neither pre-sync edited DECISIONS.md nor post-sync chmodded STATE.md is absorbed");
			const re = await reattachScratchWorktree(wt.wtRoot, dir);
			const integ = await integrateScratchWorktree(re, await snapshotTree(re.wtRoot, path.join(runDir, "tmp")), { tmpDir: path.join(runDir, "tmp") });
			assert.equal(integ.ok, false, "user drift remains protected");
			await removeScratchWorktree(re);
		}

		// 5. Valid `__proto__` lane ID resumes cleanly through registered resume action!
		{
			const dir = makeRepo({ "__p/a.ts": "0\n", "b/y.ts": "0\n" });
			let phase = 1;
			const runner = new ScriptedRunner(async (o) => {
				if (o.readOnly) return {};
				const lane = laneOf(o);
				if (phase === 1) {
					if (lane === "__proto__") {
						fs.writeFileSync(path.join(o.cwd, "__p/a.ts"), "PROTO_WIP\n");
						return { status: "quota_paused", error: "429", sessionFile: path.join(TMP, "proto.jsonl") };
					}
					await new Promise<void>((res) => (o.signal?.aborted ? res() : o.signal?.addEventListener("abort", () => res(), { once: true })));
					return { status: "aborted" };
				}
				if (lane === "__proto__") {
					assert.equal(o.sessionFile, path.join(TMP, "proto.jsonl"), "__proto__ lane reattached its preserved session");
					assert.equal(fs.readFileSync(path.join(o.cwd, "__p/a.ts"), "utf8"), "PROTO_WIP\n", "__proto__ lane reattached its preserved worktree");
					fs.writeFileSync(path.join(o.cwd, "__p/a.ts"), "PROTO_DONE\n");
				} else {
					fs.writeFileSync(path.join(o.cwd, "b/y.ts"), "B_DONE\n");
				}
				return {};
			});
			const tools = new Map<string, any>();
			const shortcuts = new Map<string, any>();
			const handlers = new Map<string, any[]>();
			const keys: string[][] = [];
			const plainTheme = { fg: (_c: string, s: string) => s, bold: (s: string) => s };
			piFactory(
				{
					registerTool: (t: any) => tools.set(t.name, t),
					registerShortcut: (k: string, o: any) => shortcuts.set(k, o),
					registerCommand: () => {},
					on: (e: string, fn: any) => handlers.set(e, [...(handlers.get(e) ?? []), fn]),
					sendMessage: () => {},
				} as never,
				{ runner, runsRoot: RUNS },
			);
			const ctx: any = {
				hasUI: true,
				mode: "tui",
				cwd: dir,
				ui: {
					notify: () => {},
					setWidget: () => {},
					custom: (factory: any) =>
						new Promise<void>((res) => {
							const comp = factory({ requestRender: () => {} }, plainTheme, {}, () => res());
							for (const k of keys.shift() ?? []) comp.handleInput(k);
						}),
				},
			};
			for (const fn of handlers.get("session_start") ?? []) fn({}, ctx);
			const r = await tools.get("factory_run").execute(
				"id",
				{ background: false, autoRecon: false, contextCard: "c", mode: "parallel_lanes", task: "T", cwd: dir, lanes: [L("__proto__", ["__p/"]), L("b", ["b/"])] },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(r.details.needsYouReason, "quota_paused");
			phase = 2;
			keys.push(["r", "q"]);
			await shortcuts.get("alt+shift+w").handler(ctx);
			let st: FactoryState | undefined;
			for (let i = 0; i < 200; i++) {
				const cur = await tools.get("factory_status").execute("id", {}, undefined, undefined, ctx);
				if (cur.details.state && cur.details.state.status !== "running") {
					st = cur.details.state as FactoryState;
					break;
				}
				await new Promise((res) => setTimeout(res, 25));
			}
			assert.ok(st);
			assert.equal(st!.status, "verified", st!.message);
			assert.equal(fs.readFileSync(path.join(dir, "__p/a.ts"), "utf8"), "PROTO_DONE\n");
			for (const fn of handlers.get("session_shutdown") ?? []) fn({}, ctx);
		}

		// 6. Wide inspector scrolls left master rail past 20 seats and clamps selection on clear!
		{
			const manySeats = Array.from({ length: 25 }, (_, i) => ({
				id: `s-${i}`,
				role: "reviewer" as const,
				label: `seat-${String(i).padStart(2, "0")}`,
				model: "m",
				family: "openai" as const,
				status: "done" as const,
				round: 1,
				turn: 1,
				activity: "ok",
				epistemic: "Audit · ok",
				inputTokens: 0,
				outputTokens: 0,
				totalTokens: 0,
				cost: 0,
			}));
			let cur: FactoryState | undefined = { ...settled("verified").state, seats: manySeats };
			const theme = { fg: (_c: string, s: string) => s, bold: (s: string) => s };
			const view = new InspectorView({ getState: () => cur, onAction: (a) => { if (a === "clear") cur = undefined; } }, theme, () => {});
			for (let i = 0; i < 24; i++) view.handleInput("\x1b[B"); // Down x 24 -> seat-24
			const wide = view.render(120).join("\n");
			assert.match(wide, /▸✓ seat-24/, "selected seat #24 is scrolled into view on wide rail");
			view.handleInput("c");
			assert.equal(view.selected, 0, "selection resets to 0 on clear");
		}
	});
});
