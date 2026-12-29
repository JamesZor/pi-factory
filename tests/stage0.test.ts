/**
 * pi-factory Stage-0 tests: RPC runner (fake pi), digest guard, mechanical gate, engine loops, widget widths.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { visibleWidth } from "@earendil-works/pi-tui";

import {
	captureWorkingTreeDigest,
	matchesOwns,
	parsePorcelainZ,
	runMechanicalGate,
	snapshotTree,
	treeDiff,
	verifyWorkingTreeUnchanged,
} from "../extensions/pi-factory/context.ts";
import { FactoryEngine, parseReviewerVerdict, providerFamily, resolveLenses } from "../extensions/pi-factory/engine.ts";
import piFactory from "../extensions/pi-factory/index.ts";
import { ByteTail, JsonlSplitter, PiRpcRunner, buildSpawnCommand, isQuotaError } from "../extensions/pi-factory/runners/pi-rpc.ts";
import { RunStore, repoSlug } from "../extensions/pi-factory/store.ts";
import type { FactoryState, RunnerTelemetry, SeatState, SurfaceMode } from "../extensions/pi-factory/types.ts";
import { renderFactoryWidget, sortSeatsByUrgency } from "../extensions/pi-factory/ui/widget.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE_PI = path.join(HERE, "fixtures", "fake-pi.mjs");

// Hermetic: never inherit PI_FACTORY_CHILD from a pi-factory builder running this suite (the dedicated
// "PI_FACTORY_CHILD=1 → extension registers nothing" test sets it explicitly).
delete process.env.PI_FACTORY_CHILD;

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-factory-test-"));
process.env.PI_FACTORY_RUNS_DIR = path.join(TMP, "runs");
process.env.PI_FAKE_DIR = path.join(TMP, "sessions");
fs.mkdirSync(process.env.PI_FAKE_DIR, { recursive: true });

after(() => {
	fs.rmSync(TMP, { recursive: true, force: true });
});

function sh(cwd: string, cmd: string, args: string[]): string {
	return execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

let repoCounter = 0;
function makeRepo(files: Record<string, string> = { "README.md": "hello\n", "src/keep.txt": "keep\n" }): string {
	const dir = path.join(TMP, `repo-${++repoCounter}`);
	fs.mkdirSync(dir, { recursive: true });
	sh(dir, "git", ["init", "-q", "-b", "main"]);
	sh(dir, "git", ["config", "user.email", "t@example.com"]);
	sh(dir, "git", ["config", "user.name", "t"]);
	sh(dir, "git", ["config", "commit.gpgsign", "false"]);
	for (const [rel, content] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
		fs.writeFileSync(path.join(dir, rel), content);
	}
	sh(dir, "git", ["add", "-A"]);
	sh(dir, "git", ["commit", "-q", "-m", "init"]);
	return dir;
}

function runner(extra: { env?: NodeJS.ProcessEnv } = {}): PiRpcRunner {
	return new PiRpcRunner({ piBin: FAKE_PI, env: extra.env });
}

// --- PiRpcRunner ---------------------------------------------------------------------

describe("JsonlSplitter / ByteTail", () => {
	test("reassembles UTF-8 split across Buffer boundaries and keeps U+2028/U+2029 inside records", () => {
		const lines: string[] = [];
		const s = new JsonlSplitter((l) => lines.push(l));
		const rec1 = JSON.stringify({ a: "é€😀 日本", b: "x\u2028y\u2029z" });
		const rec2 = JSON.stringify({ c: "second" });
		const bytes = Buffer.from(`${rec1}\r\n${rec2}\n${JSON.stringify({ tail: 1 })}`, "utf8");
		for (let i = 0; i < bytes.length; i++) s.push(bytes.subarray(i, i + 1)); // 1-byte chunks
		assert.equal(lines.length, 2);
		assert.deepEqual(JSON.parse(lines[0]), { a: "é€😀 日本", b: "x\u2028y\u2029z" });
		assert.deepEqual(JSON.parse(lines[1]), { c: "second" });
		s.end();
		assert.equal(lines.length, 3);
		assert.deepEqual(JSON.parse(lines[2]), { tail: 1 });
	});

	test("ByteTail keeps only the last N bytes", () => {
		const t = new ByteTail(16);
		t.push(Buffer.from("0123456789"));
		t.push(Buffer.from("abcdefghij"));
		assert.equal(t.byteLength, 16);
		assert.equal(t.toString(), "456789abcdefghij");
	});

	test("spawn command: .js/.mjs via node, binaries directly", () => {
		assert.deepEqual(buildSpawnCommand("/x/cli.mjs", ["--model", "m"]), { command: process.execPath, argv: ["/x/cli.mjs", "--mode", "rpc", "--model", "m"] });
		assert.deepEqual(buildSpawnCommand("/usr/bin/pi", []), { command: "/usr/bin/pi", argv: ["--mode", "rpc"] });
	});

	test("quota classifier", () => {
		assert.ok(isQuotaError("HTTP 429 Too Many Requests"));
		assert.ok(isQuotaError("rate_limit_error"));
		assert.ok(isQuotaError("You have exceeded your quota"));
		assert.ok(isQuotaError("OAuth token expired, please re-authenticate"));
		assert.ok(!isQuotaError("TypeError: x is undefined"));
	});
});

describe("PiRpcRunner (fake pi RPC)", () => {
	test("happy path: get_state session, telemetry, tool events, final text, clean exit", async () => {
		const cwd = makeRepo();
		const tel: RunnerTelemetry[] = [];
		const stderrLogPath = path.join(TMP, "happy.stderr.log");
		const r = await runner().run({ cwd, prompt: "hello", model: "cpro/claude-opus-5-5", stderrLogPath, onTelemetry: (t) => tel.push(t) });
		assert.equal(r.status, "ok", r.error);
		assert.equal(r.text, "done");
		assert.ok(r.sessionFile && r.sessionFile.endsWith(".jsonl"));
		assert.ok(r.sessionId);
		assert.equal(r.exitCode, 0);
		assert.equal(r.signal, null);
		assert.ok(tel.some((t) => t.activity === "thinking"));
		assert.ok(tel.some((t) => t.toolName === "bash" && t.activity.startsWith("bash ls -la")), "tool_execution_start telemetry");
		assert.ok(tel.some((t) => t.activity === "calling bash"), "toolcall_start telemetry");
		assert.ok(tel.some((t) => t.activity === "bash done"), "tool_execution_end telemetry");
		const last = tel[tel.length - 1];
		assert.equal(last.turn, 2);
		assert.equal(last.totalTokens, 110 + 240);
		assert.ok(last.cost > 0);
		assert.equal(last.sessionFile, r.sessionFile);
	});

	test("UTF-8 split across chunks + U+2028 inside JSON string survive framing", async () => {
		const cwd = makeRepo();
		const r1 = await runner().run({ cwd, prompt: "#utf8split" });
		assert.equal(r1.status, "ok", r1.error);
		assert.equal(r1.text, "ünïcödé €€€ 😀😀 日本語テキスト done");
		const r2 = await runner().run({ cwd, prompt: "#u2028" });
		assert.equal(r2.status, "ok", r2.error);
		assert.equal(r2.text, "line\u2028sep\u2029para é€😀 end");
	});

	test("extension_ui_request select is auto-cancelled (no deadlock)", async () => {
		const cwd = makeRepo();
		const t0 = Date.now();
		const r = await runner().run({ cwd, prompt: "#ui" });
		assert.equal(r.status, "ok", r.error);
		assert.equal(r.text, "ui:cancelled");
		assert.ok(Date.now() - t0 < 2500);
	});

	test("429 quota pause preserves sessionFile (assistant error)", async () => {
		const cwd = makeRepo();
		const r = await runner().run({ cwd, prompt: "#429" });
		assert.equal(r.status, "quota_paused");
		assert.match(r.error ?? "", /429/);
		assert.ok(r.sessionFile);
	});

	test("auto_retry_end finalError quota → quota_paused", async () => {
		const cwd = makeRepo();
		const r = await runner().run({ cwd, prompt: "#retry429" });
		assert.equal(r.status, "quota_paused");
		assert.ok(r.sessionFile);
	});

	test("disposition handled skips agent_settled wait", async () => {
		const cwd = makeRepo();
		const r = await runner().run({ cwd, prompt: "#handled", idleTimeoutMs: 2000 });
		assert.equal(r.status, "ok", r.error);
		assert.equal(r.text, "", "handled prompts ran no assistant turn: no text");
	});

	test("child stderr goes to log + bounded 8KB tail, never to parent stderr", async () => {
		const cwd = makeRepo();
		const logPath = path.join(TMP, "stderr-test.log");
		const origWrite = process.stderr.write.bind(process.stderr);
		let leaked = "";
		(process.stderr as unknown as { write: (c: unknown) => boolean }).write = (c: unknown) => {
			leaked += String(c);
			return true;
		};
		let r;
		try {
			r = await runner().run({ cwd, prompt: "#stderr", stderrLogPath: logPath });
		} finally {
			(process.stderr as unknown as { write: typeof origWrite }).write = origWrite;
		}
		assert.equal(r.status, "ok");
		assert.ok(!leaked.includes("STDERR-END-MARKER"), "child stderr leaked to parent");
		assert.ok(fs.readFileSync(logPath, "utf8").includes("STDERR-END-MARKER"));
		assert.ok(Buffer.byteLength(r.stderrTail) <= 8 * 1024);
		assert.ok(r.stderrTail.includes("STDERR-END-MARKER"));
	});

	test("idle timeout kills a hung child", async () => {
		const cwd = makeRepo();
		const r = await runner().run({ cwd, prompt: "#hang", idleTimeoutMs: 300 });
		assert.equal(r.status, "timeout");
		assert.ok(r.sessionFile, "session preserved on timeout");
	});

	test("AbortSignal aborts", async () => {
		const cwd = makeRepo();
		const ac = new AbortController();
		setTimeout(() => ac.abort(), 200);
		const r = await runner().run({ cwd, prompt: "#hang", signal: ac.signal });
		assert.equal(r.status, "aborted");
	});

	test("clean shutdown escalates to SIGTERM when child ignores stdin EOF", async () => {
		const cwd = makeRepo();
		const t0 = Date.now();
		const r = await runner().run({ cwd, prompt: "#stubborn" });
		const dt = Date.now() - t0;
		assert.equal(r.status, "ok");
		assert.equal(r.signal, "SIGTERM");
		assert.ok(dt >= 1400 && dt < 4000, `shutdown took ${dt}ms`);
	});

	test("read-only reviewer args", async () => {
		const cwd = makeRepo();
		const log = path.join(TMP, "ro-log.jsonl");
		const r = await runner({ env: { PI_FAKE_LOG: log } }).run({ cwd, prompt: "review", readOnly: true, model: "openai-codex/gpt-6.2-sol" });
		assert.equal(r.status, "ok");
		const rec = JSON.parse(fs.readFileSync(log, "utf8").trim().split("\n").pop() as string);
		assert.deepEqual(rec.argv, ["--mode", "rpc", "--no-extensions", "--model", "openai-codex/gpt-6.2-sol", "--tools", "read,grep,find,ls,bash", "--exclude-tools", "edit,write"]);
	});
});

// --- digest guard + gate ----------------------------------------------------------------

describe("dirty-tree digest guard", () => {
	test("porcelain -z parser includes both rename sides", () => {
		const raw = "R  new.txt\0old.txt\0 M a b.txt\0?? u.txt\0";
		assert.deepEqual(parsePorcelainZ(raw), [
			{ xy: "R ", path: "new.txt" },
			{ xy: "R ", path: "old.txt" },
			{ xy: " M", path: "a b.txt" },
			{ xy: "??", path: "u.txt" },
		]);
	});

	test("UNBORN head", async () => {
		const dir = path.join(TMP, "unborn");
		fs.mkdirSync(dir);
		sh(dir, "git", ["init", "-q"]);
		fs.writeFileSync(path.join(dir, "x"), "1");
		const d = await captureWorkingTreeDigest(dir);
		assert.equal(d.head, "UNBORN");
		assert.ok(d.entries.x);
	});

	test("dirty tree left identically dirty → pass; mutations → fail", async () => {
		const dir = makeRepo({ "a.txt": "aaa\n", "b.txt": "bbb\n", "t1": "one", "t2": "two" });
		fs.symlinkSync("t1", path.join(dir, "link"));
		sh(dir, "git", ["add", "link"]);
		sh(dir, "git", ["commit", "-q", "-m", "link"]);
		// Make the tree dirty before the review starts.
		fs.writeFileSync(path.join(dir, "a.txt"), "aaa dirty\n");
		fs.writeFileSync(path.join(dir, "untracked-pre.txt"), "pre\n");
		fs.rmSync(path.join(dir, "link"));
		fs.symlinkSync("t2", path.join(dir, "link")); // already-dirty symlink

		const before = await captureWorkingTreeDigest(dir);
		assert.ok(before.entries["a.txt"] && before.entries["untracked-pre.txt"] && before.entries["link"]);

		// untouched → pass
		assert.deepEqual(await verifyWorkingTreeUnchanged(dir, before), { ok: true, changedPaths: [] });

		// dirty file modified by 1 byte → fail
		fs.writeFileSync(path.join(dir, "a.txt"), "aaa dirtY\n");
		let v = await verifyWorkingTreeUnchanged(dir, before);
		assert.equal(v.ok, false);
		assert.deepEqual(v.changedPaths, ["a.txt"]);
		fs.writeFileSync(path.join(dir, "a.txt"), "aaa dirty\n");
		assert.equal((await verifyWorkingTreeUnchanged(dir, before)).ok, true);

		// untracked file created → fail
		fs.writeFileSync(path.join(dir, "new.txt"), "x");
		v = await verifyWorkingTreeUnchanged(dir, before);
		assert.equal(v.ok, false);
		assert.deepEqual(v.changedPaths, ["new.txt"]);
		fs.rmSync(path.join(dir, "new.txt"));

		// symlink target swapped → fail
		fs.rmSync(path.join(dir, "link"));
		fs.symlinkSync("t1-other", path.join(dir, "link"));
		v = await verifyWorkingTreeUnchanged(dir, before);
		assert.equal(v.ok, false);
		assert.deepEqual(v.changedPaths, ["link"]);
		fs.rmSync(path.join(dir, "link"));
		fs.symlinkSync("t2", path.join(dir, "link"));

		// tracked clean file deleted → fail
		fs.rmSync(path.join(dir, "b.txt"));
		v = await verifyWorkingTreeUnchanged(dir, before);
		assert.equal(v.ok, false);
		assert.deepEqual(v.changedPaths, ["b.txt"]);
		fs.writeFileSync(path.join(dir, "b.txt"), "bbb\n");

		// dirty file reverted to HEAD content (leaves status) → still detected
		fs.writeFileSync(path.join(dir, "a.txt"), "aaa\n");
		v = await verifyWorkingTreeUnchanged(dir, before);
		assert.equal(v.ok, false);
		assert.deepEqual(v.changedPaths, ["a.txt"]);
	});
});

describe("mechanical gate", () => {
	test("owns matching", () => {
		assert.ok(matchesOwns("extensions/a/b.ts", "extensions/"));
		assert.ok(matchesOwns("tests/stage0.test.ts", "tests/stage0.test.ts"));
		assert.ok(matchesOwns("tests/fixtures/x.mjs", "tests/fixtures/*"));
		assert.ok(!matchesOwns("tests/fixtures/deep/x.mjs", "tests/fixtures/*"));
		assert.ok(matchesOwns("tests/fixtures/deep/x.mjs", "tests/fixtures/**"));
		assert.ok(matchesOwns("a/b/c.ts", "**/*.ts"));
		assert.ok(matchesOwns("anything", "*"));
		assert.ok(!matchesOwns("package.json", "extensions/"));
	});

	test("Owns: violation fails before running the check", async () => {
		const dir = makeRepo();
		const baselineDigest = await captureWorkingTreeDigest(dir);
		fs.mkdirSync(path.join(dir, "src"), { recursive: true });
		fs.writeFileSync(path.join(dir, "src/ok.ts"), "x");
		fs.writeFileSync(path.join(dir, "README.md"), "changed\n");
		const marker = path.join(TMP, "should-not-run");
		const g = await runMechanicalGate({ cwd: dir, owns: ["src/"], checkCommand: `touch ${marker}`, baselineDigest, logPath: path.join(TMP, "gate1.log") });
		assert.equal(g.ok, false);
		assert.equal(g.reason, "owns_violation");
		assert.deepEqual(g.violatingPaths, ["README.md"]);
		assert.ok(!fs.existsSync(marker));
	});

	test("unpiped check: exit code gates, stdin is /dev/null, ≤30-line shaped tail, full log", async () => {
		const dir = makeRepo();
		const baselineDigest = await captureWorkingTreeDigest(dir);
		const logPath = path.join(TMP, "gate2.log");
		// `cat` would hang if stdin were a pipe; `| true`-style masking must not hide exit 3.
		const cmd = "cat; for i in $(seq 1 100); do echo \"line $i\"; done; printf '\\033[31mred\\033[0m\\n' >&2; exit 3";
		const g = await runMechanicalGate({ cwd: dir, owns: [], checkCommand: cmd, baselineDigest, logPath, timeoutMs: 5000 });
		assert.equal(g.ok, false);
		assert.equal(g.reason, "check_failed");
		assert.equal(g.exitCode, 3);
		const tail = (g.tail ?? "").split("\n");
		assert.ok(tail.length <= 30, `tail has ${tail.length} lines`);
		assert.ok(!(g.tail ?? "").includes("\x1b["), "ANSI stripped");
		assert.ok((g.tail ?? "").includes("red"));
		const log = fs.readFileSync(logPath, "utf8");
		assert.ok(log.includes("line 1\n") && log.includes("line 100"));

		const ok = await runMechanicalGate({ cwd: dir, owns: [], checkCommand: "cat >/dev/null; true", baselineDigest, logPath: path.join(TMP, "gate3.log"), timeoutMs: 5000 });
		assert.equal(ok.ok, true);
		assert.equal(ok.exitCode, 0);
	});
});

// --- store ---------------------------------------------------------------------------------

describe("run store", () => {
	test("dir modes, append-only events, atomic state", () => {
		const s = new RunStore("/tmp/some repo", "run-1");
		assert.ok(s.dir.startsWith(process.env.PI_FACTORY_RUNS_DIR as string));
		assert.ok(s.dir.includes(repoSlug("/tmp/some repo")));
		assert.equal(fs.statSync(s.dir).mode & 0o777, 0o700);
		s.appendEvent("a", { x: 1 });
		s.appendEvent("b");
		assert.deepEqual(
			s.readEvents().map((e) => e.type),
			["a", "b"],
		);
		const st = { runId: "run-1" } as unknown as FactoryState;
		s.writeState(st);
		assert.equal(s.readState()?.runId, "run-1");
		assert.equal(fs.statSync(s.path("state.json")).mode & 0o777, 0o600);
		assert.deepEqual(
			fs.readdirSync(s.dir).filter((f) => f.endsWith(".tmp")),
			[],
		);
	});
});

// --- engine ---------------------------------------------------------------------------------

describe("verdict parsing + routing", () => {
	test("providerFamily", () => {
		assert.equal(providerFamily("cpro/claude-opus-5-5"), "anthropic");
		assert.equal(providerFamily("openai-codex/gpt-6.2-sol"), "openai");
		assert.equal(providerFamily("google-ai-ultra/gemini-4-neon"), "google");
	});

	test("REQUEST_CHANGES with only P2/NIT downgrades to APPROVED_WITH_NOTES", () => {
		const v = parseReviewerVerdict("Looks mostly fine.\nVerdict: REQUEST_CHANGES\n- [NIT] rename x\n- [P2] `a.ts:3` — extract helper");
		assert.ok(v.ok);
		assert.equal(v.rawVerdict, "REQUEST_CHANGES");
		assert.equal(v.verdict, "APPROVED_WITH_NOTES");
		assert.equal(v.overridden, true);
		assert.equal(v.findings.length, 2);
		assert.equal(v.findings[1].file, "a.ts:3");
	});

	test("JSON verdict; P1 blocks even if APPROVED", () => {
		const v = parseReviewerVerdict('text\n```json\n{"verdict":"APPROVED","findings":[{"severity":"P1","title":"race"}]}\n```');
		assert.ok(v.ok);
		assert.equal(v.verdict, "REQUEST_CHANGES");
	});

	test("unparseable / ambiguous fails closed", () => {
		assert.equal(parseReviewerVerdict("I think it's fine").ok, false);
		assert.equal(parseReviewerVerdict("Verdict: APPROVED | APPROVED_WITH_NOTES | REQUEST_CHANGES").ok, false);
		assert.equal(parseReviewerVerdict('```json\n{"verdict":"APPROVED","findings":[{"severity":"P9","title":"?"}]}\n```').ok, false);
	});

	test("cross-family enforcement: openai builder swaps correctness lens off openai", () => {
		const l = resolveLenses("build_review", "openai-codex/gpt-6.2-sol", ["correctness", "security"]);
		assert.equal(l[0].model, "cpro/claude-opus-5-6");
		assert.equal(l[0].swappedFrom, "openai-codex/gpt-6.2-sol");
		assert.equal(l[1].model, "google-ai-ultra/gemini-4-neon");
		for (const x of l) assert.notEqual(providerFamily(x.model), "openai");
		const a = resolveLenses("build_review", "cpro/claude-opus-5-5", ["correctness=cpro/claude-sonnet-5-5"]);
		assert.notEqual(providerFamily(a[0].model), "anthropic");
	});
});

interface FakeLogRec {
	model: string;
	session: string | null;
	sessionFile: string;
	readOnly: boolean;
	role: string;
	round: number;
	lens?: string;
	prompt: string;
}

function scenarioEnv(name: string, scenario: unknown): { env: NodeJS.ProcessEnv; log: string; readLog: () => FakeLogRec[] } {
	const scen = path.join(TMP, `${name}.scenario.json`);
	const log = path.join(TMP, `${name}.log.jsonl`);
	fs.writeFileSync(scen, JSON.stringify(scenario));
	return {
		env: { PI_FAKE_SCENARIO: scen, PI_FAKE_LOG: log },
		log,
		readLog: () =>
			fs.existsSync(log)
				? fs
						.readFileSync(log, "utf8")
						.trim()
						.split("\n")
						.filter(Boolean)
						.map((l) => JSON.parse(l) as FakeLogRec)
				: [],
	};
}

describe("FactoryEngine (fake pi RPC)", () => {
	test("review_only: REQUEST_CHANGES with only NIT/P2 → APPROVED_WITH_NOTES, zero loops", async () => {
		const dir = makeRepo();
		fs.writeFileSync(path.join(dir, "README.md"), "dirty but reviewable\n");
		const s = scenarioEnv("review-only", {
			reviewers: {
				"1": {
					"openai-codex/gpt-6.2-sol": "Verdict: REQUEST_CHANGES\n- [NIT] typo in README\n- [P2] consider a test",
					"google-ai-ultra/gemini-4-neon": '```json\n{"verdict":"APPROVED","findings":[]}\n```',
				},
			},
		});
		const states: string[] = [];
		const e = new FactoryEngine(
			{ runner: runner({ env: s.env }), onState: (st) => states.push(st.status) },
			{ mode: "review_only", task: "Review the README change VERBATIM-TASK-MARKER", contextCard: "CARD-MARKER", cwd: dir, lenses: ["correctness", "security"] },
		);
		const res = await e.run();
		assert.equal(res.status, "verified", res.message);
		assert.equal(res.verdict, "APPROVED_WITH_NOTES");
		assert.equal(res.rounds, 1);
		assert.equal(res.notes.length, 2);
		const log = s.readLog();
		assert.equal(log.length, 2, "exactly one review wave, no loops");
		for (const rec of log) {
			assert.equal(rec.readOnly, true);
			assert.ok(rec.prompt.includes("VERBATIM-TASK-MARKER") && rec.prompt.includes("CARD-MARKER"), "verbatim prompt + card");
		}
		assert.ok(fs.existsSync(path.join(e.store.dir, "packet.json")));
		assert.equal(e.store.readState()?.status, "verified");
		assert.ok(e.store.readEvents().some((ev) => ev.type === "run_end"));
	});

	test("review_only: unparseable reviewer fails closed to needs_you/parse_error", async () => {
		const dir = makeRepo();
		const s = scenarioEnv("parse-err", { reviewers: { "1": { default: "Looks good to me!" } } });
		const res = await new FactoryEngine({ runner: runner({ env: s.env }) }, { mode: "review_only", task: "t", cwd: dir }).run();
		assert.equal(res.status, "needs_you");
		assert.equal(res.needsYouReason, "parse_error");
	});

	test("review_only: reviewer write trips DIRTY_MUTATION", async () => {
		const dir = makeRepo();
		const s = scenarioEnv("dirty-mut", { reviewerWrites: { "README.md": "reviewer wrote this\n" }, reviewers: { "1": { default: "Verdict: APPROVED" } } });
		const res = await new FactoryEngine({ runner: runner({ env: s.env }) }, { mode: "review_only", task: "t", cwd: dir }).run();
		assert.equal(res.status, "needs_you");
		assert.equal(res.needsYouReason, "DIRTY_MUTATION");
	});

	test("build_review: P1 → resume same builder session with invariant-class brief → gate → delta-only R2 → verified", async () => {
		const dir = makeRepo();
		const s = scenarioEnv("build-loop", {
			builder: { writes: { "src/feature.ts": "export const v = 1;\n" }, text: "built feature" },
			repair: { writes: { "src/feature.ts": "export const v = 2; // fixed\n" }, text: "fixed invariant" },
			reviewers: {
				"1": { default: "Verdict: REQUEST_CHANGES\n- [P1] `src/feature.ts:1` — off-by-one in v\n- [NIT] naming" },
				"2": { default: '```json\n{"verdict":"APPROVED","findings":[]}\n```' },
			},
		});
		const states: FactoryState[] = [];
		const e = new FactoryEngine(
			{ runner: runner({ env: s.env }), onState: (st) => states.push(structuredClone(st)) },
			{
				mode: "build_review",
				task: "Implement feature TASK-MARKER",
				contextCard: "CARD-MARKER",
				cwd: dir,
				owns: ["src/"],
				checkCommand: "test -f src/feature.ts",
				builderModel: "cpro/claude-opus-5-5",
			},
		);
		const res = await e.run();
		assert.equal(res.status, "verified", res.message);
		assert.equal(res.verdict, "APPROVED_WITH_NOTES"); // NIT from round 1 is carried as a note
		assert.equal(res.rounds, 2);
		assert.deepEqual(res.openFindings, []);

		const log = s.readLog();
		const builder = log.filter((r) => r.role === "builder");
		const repair = log.filter((r) => r.role === "repair");
		const reviewers = log.filter((r) => r.role === "reviewer");
		assert.equal(builder.length, 1);
		assert.equal(repair.length, 1);
		assert.equal(reviewers.length, 2);
		assert.equal(repair[0].session, builder[0].sessionFile, "repair resumes the SAME builder session");
		assert.equal(res.builderSessionFile, builder[0].sessionFile);
		assert.match(repair[0].prompt, /INVARIANT or BUG CLASS/);
		assert.match(repair[0].prompt, /EXAMPLES of a class/);
		assert.match(repair[0].prompt, /off-by-one in v/);
		assert.ok(repair[0].prompt.includes("TASK-MARKER") && repair[0].prompt.includes("CARD-MARKER"));
		assert.ok(builder[0].prompt.includes("TASK-MARKER") && builder[0].prompt.includes("CARD-MARKER"));

		// Round 2 is delta-only with the open P0/P1 ledger.
		const r2 = reviewers.find((r) => r.round === 2);
		assert.ok(r2, "round 2 review ran");
		assert.match(r2.prompt, /Delta-only re-review/);
		assert.match(r2.prompt, /Open P0\/P1 ledger[\s\S]*\[P1\][\s\S]*off-by-one/);
		assert.match(r2.prompt, /git diff [0-9a-f]{12} [0-9a-f]{12}/, "tree-snapshot delta");
		assert.match(r2.prompt, /-export const v = 1;/, "delta is against the exact round-1 reviewed tree");
		assert.match(r2.prompt, /fixed/);
		assert.equal(r2.readOnly, true);
		const r1 = reviewers.find((r) => r.round === 1);
		assert.ok(r1 && !/Delta-only/.test(r1.prompt));

		// Mechanical gate ran after build and after repair.
		assert.ok(fs.existsSync(path.join(e.store.dir, "check-r1.log")));
		assert.ok(fs.existsSync(path.join(e.store.dir, "check-r2.log")));
		assert.ok(states.some((st) => st.phase === "repair" && st.round === 2));
	});

	test("build_review: P1 persists past maxRepairs → needs_you", async () => {
		const dir = makeRepo();
		const s = scenarioEnv("stuck", {
			builder: { writes: { "src/x.ts": "1" } },
			repair: { writes: { "src/x.ts": "2" } },
			reviewers: { default: { default: "Verdict: REQUEST_CHANGES\n- [P0] still broken" } },
		});
		const res = await new FactoryEngine({ runner: runner({ env: s.env }) }, { mode: "build_review", task: "t", cwd: dir, owns: ["src/"], maxRepairs: 1 }).run();
		assert.equal(res.status, "needs_you");
		assert.equal(res.needsYouReason, "max_repairs");
		assert.equal(res.rounds, 2);
		assert.equal(s.readLog().filter((r) => r.role === "repair").length, 1);
	});

	test("build_review: Owns violation → needs_you before review", async () => {
		const dir = makeRepo();
		const s = scenarioEnv("owns", { builder: { writes: { "README.md": "oops\n" } } });
		const res = await new FactoryEngine({ runner: runner({ env: s.env }) }, { mode: "build_review", task: "t", cwd: dir, owns: ["src/"] }).run();
		assert.equal(res.status, "needs_you");
		assert.equal(res.needsYouReason, "owns_violation");
		assert.equal(s.readLog().filter((r) => r.role === "reviewer").length, 0);
	});

	test("build_review: builder 429 → needs_you quota_paused with session preserved", async () => {
		const dir = makeRepo();
		const s = scenarioEnv("quota", {});
		const res = await new FactoryEngine({ runner: runner({ env: s.env }) }, { mode: "build_review", task: "#429", cwd: dir }).run();
		assert.equal(res.status, "needs_you");
		assert.equal(res.needsYouReason, "quota_paused");
		assert.ok(res.builderSessionFile);
	});

	test("cross-family: openai-codex builder routes correctness reviewer to cpro", async () => {
		const dir = makeRepo();
		const s = scenarioEnv("xfam", { builder: { writes: { "src/y.ts": "y" } }, reviewers: { "1": { default: "Verdict: APPROVED" } } });
		const e = new FactoryEngine(
			{ runner: runner({ env: s.env }) },
			{ mode: "build_review", task: "t", cwd: dir, builderModel: "openai-codex/gpt-6.2-sol", lenses: ["correctness"] },
		);
		const res = await e.run();
		assert.equal(res.status, "verified", res.message);
		const rev = s.readLog().filter((r) => r.role === "reviewer");
		assert.equal(rev.length, 1);
		assert.equal(rev[0].model, "cpro/claude-opus-5-6");
		assert.equal(e.packet.lenses[0].swappedFrom, "openai-codex/gpt-6.2-sol");
	});
});

// --- widget -----------------------------------------------------------------------------------

const ansiTheme = {
	fg: (c: string, t: string) => `\x1b[38;5;${(c.length * 7) % 255}m${t}\x1b[39m`,
	bg: (_c: string, t: string) => `\x1b[48;5;236m${t}\x1b[49m`,
	bold: (t: string) => `\x1b[1m${t}\x1b[22m`,
};
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

function seat(p: Partial<SeatState> & Pick<SeatState, "id" | "role" | "model" | "status">): SeatState {
	return {
		label: p.role,
		family: providerFamily(p.model),
		round: 2,
		turn: 4,
		activity: "read src/engine.ts with a fairly long activity description that must be clipped",
		totalTokens: 48_200,
		cost: 0.12,
		epistemic: "Audit · running",
		startedAt: 1_000,
		...p,
	};
}

function widgetState(status: FactoryState["status"]): FactoryState {
	return {
		runId: "20261212-201110-abc123",
		repoSlug: "pi-factory-1234",
		mode: "build_review",
		cwd: "/tmp/x",
		status,
		phase: "review",
		round: 2,
		maxRepairs: 2,
		startedAt: 1_000,
		seats: [
			seat({ id: "builder", role: "builder", model: "cpro/claude-opus-5-5", status: "done", epistemic: "Code · reported", endedAt: 50_000 }),
			seat({ id: "gate", role: "gate", model: "mechanical", status: "done", epistemic: "Check · verified", endedAt: 52_000 }),
			seat({ id: "reviewer-0", role: "reviewer", label: "correctness", model: "openai-codex/gpt-6.2-sol", status: "done", epistemic: "Audit · clean", verdict: "APPROVED" }),
			seat({ id: "reviewer-1", role: "reviewer", label: "security", model: "google-ai-ultra/gemini-4-neon", status: "working" }),
			seat({ id: "reviewer-2", role: "reviewer", label: "test-honesty", model: "cpro/claude-sonnet-5-5", status: "needs_you", epistemic: "Audit · parse error" }),
		],
		openFindings: [{ severity: "P1", title: "race" }],
		notes: [],
		prevReviewedSha: "a81c4f0123456789",
		needsYouReason: status === "needs_you" ? "parse_error" : undefined,
		message: status === "needs_you" ? "reviewer test-honesty produced no parseable verdict — failing closed" : undefined,
	};
}

describe("renderFactoryWidget", () => {
	const widths = [40, 60, 72, 96, 116, 160];
	const surfaces: SurfaceMode[] = ["topbar", "topbar-rail", "rail", "clean", "shaded", "framed"];

	test("width fuzz: every line fits for all surfaces, views and widths 40..200", () => {
		for (const status of ["running", "needs_you", "verified"] as const) {
			const st = widgetState(status);
			for (const surface of surfaces) {
				for (const view of ["drawer", "compact"] as const) {
					for (let w = 40; w <= 200; w += widths.includes(w) ? 1 : 7) {
						const lines = renderFactoryWidget(st, w, ansiTheme, { surface, view, now: 100_000 });
						for (const l of lines) assert.ok(visibleWidth(l) <= w, `${status}/${surface}/${view}/${w}: ${visibleWidth(l)} > ${w}: ${JSON.stringify(strip(l))}`);
						assert.equal(lines[lines.length - 1], "", "G1:spacer trailing blank row");
					}
					for (const w of widths) {
						const lines = renderFactoryWidget(st, w, ansiTheme, { surface, view, now: 100_000 });
						for (const l of lines) assert.ok(visibleWidth(l) <= w);
						if (surface === "topbar" || surface === "topbar-rail") assert.equal(strip(lines[0]), "─".repeat(w), "D2 topbar rule");
						if (surface === "framed") assert.ok(strip(lines[0]).startsWith("╭"));
					}
				}
			}
		}
	});

	test("topbar colour follows status", () => {
		const colors: string[] = [];
		const spy = { ...ansiTheme, fg: (c: string, t: string) => (colors.push(`${c}:${t.slice(0, 1)}`), t) };
		renderFactoryWidget(widgetState("running"), 100, spy, { now: 100_000 });
		assert.equal(colors[0], "borderMuted:─");
		colors.length = 0;
		renderFactoryWidget(widgetState("needs_you"), 100, spy, { now: 100_000 });
		assert.equal(colors[0], "warning:─");
		colors.length = 0;
		renderFactoryWidget(widgetState("verified"), 100, spy, { now: 100_000 });
		assert.equal(colors[0], "success:─");
	});

	test("drawer (≥76): box-dag schematic, repair loop line, urgency-sorted rows", () => {
		const lines = renderFactoryWidget(widgetState("needs_you"), 116, ansiTheme, { view: "drawer", now: 100_000 }).map(strip);
		const text = lines.join("\n");
		assert.ok(lines.some((l) => /\[✓ Build\+Check\] ─[┬┼]─▶ \[/.test(l)), `fork-join upstream:\n${text}`);
		assert.ok(lines.some((l) => l.includes("╭─▶") || l.includes("┬─▶")));
		assert.ok(lines.some((l) => l.includes("╰─▶")));
		assert.ok(lines.some((l) => l.includes("[! NEEDS YOU]")));
		assert.ok(lines.some((l) => l.includes("↺ repair loop R2/3")));
		assert.ok(lines.some((l) => l.includes("▲ NEEDS YOU · parse_error")));
		const rowIdx = (needle: string) => lines.findIndex((l) => l.includes(needle) && l.includes("["));
		const iNeeds = rowIdx("test-honesty [sonnet-5-5 T4]");
		const iWork = rowIdx("security [gemini-4-neon T4]");
		const iDone = rowIdx("correctness [gpt-6.2-sol T4]");
		assert.ok(iNeeds > 0 && iWork > 0 && iDone > 0, text);
		assert.ok(iNeeds < iWork && iWork < iDone, "needs_you → working → done");
		assert.ok(text.includes("Audit · parse error") && text.includes("Check · verified") && text.includes("Code · reported"));
		assert.ok(text.includes("48k"));
	});

	test("compact (and <76 fallback): one-line bracketed fork chain", () => {
		for (const [w, view] of [
			[116, "compact"],
			[72, "drawer"],
		] as const) {
			const lines = renderFactoryWidget(widgetState("running"), w, ansiTheme, { view, now: 100_000 }).map(strip);
			assert.equal(lines.length, 3, `rule + 1 strip + spacer at ${w}: ${lines.join("\n")}`);
			assert.match(lines[1], /\[✓ Build\+Check\]⇄┬▶\[/);
			if (w >= 96) assert.match(lines[1], /\]┴↺2▶\[○ Verdict\]/);
		}
	});

	test("urgency sort helper", () => {
		const st = widgetState("running");
		assert.deepEqual(
			sortSeatsByUrgency(st.seats).map((s) => s.status),
			["needs_you", "working", "done", "done", "done"],
		);
	});

	test("no state → no lines", () => {
		assert.deepEqual(renderFactoryWidget(undefined, 100, ansiTheme), []);
	});
});

// --- extension entry ------------------------------------------------------------------------

describe("extension entry (index.ts)", () => {
	type Tool = { name: string; execute: (...a: unknown[]) => Promise<{ content: Array<{ text: string }>; details: unknown }> };
	let tools: Map<string, Tool>;
	let commands: Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>;
	let shortcuts: Map<string, { handler: (ctx: unknown) => void }>;
	let handlers: Map<string, Array<(e: unknown, ctx: unknown) => unknown>>;
	let sent: Array<{ msg: { content: string; customType: string }; opts: unknown }>;
	let widgets: Array<{ key: string; content: unknown; opts: unknown }>;
	let notes: string[];
	let ctx: Record<string, unknown>;

	before(() => {
		tools = new Map();
		commands = new Map();
		shortcuts = new Map();
		handlers = new Map();
		sent = [];
		widgets = [];
		notes = [];
		const pi = {
			registerTool: (t: Tool) => tools.set(t.name, t),
			registerCommand: (n: string, o: { handler: (args: string, ctx: unknown) => Promise<void> }) => commands.set(n, o),
			registerShortcut: (k: string, o: { handler: (ctx: unknown) => void }) => shortcuts.set(k, o),
			on: (ev: string, h: (e: unknown, ctx: unknown) => unknown) => handlers.set(ev, [...(handlers.get(ev) ?? []), h]),
			sendMessage: (msg: { content: string; customType: string }, opts: unknown) => sent.push({ msg, opts }),
		};
		ctx = {
			hasUI: true,
			cwd: TMP,
			ui: {
				setWidget: (key: string, content: unknown, opts: unknown) => widgets.push({ key, content, opts }),
				notify: (m: string) => notes.push(m),
			},
		};
		const s = scenarioEnv("index", { reviewers: { "1": { default: "Verdict: APPROVED" } } });
		piFactory(pi as never, { runner: new PiRpcRunner({ piBin: FAKE_PI, env: s.env }) });
		for (const h of handlers.get("session_start") ?? []) h({ type: "session_start" }, ctx);
	});

	test("registers tools, command, alt+w shortcut, shutdown hook", () => {
		assert.ok(tools.has("factory_run") && tools.has("factory_status"));
		assert.ok(commands.has("factory"));
		assert.ok(shortcuts.has("alt+w"));
		assert.ok(!shortcuts.has("alt+f"), "alt+f is Pi's cursorWordRight");
		assert.ok(handlers.has("session_shutdown"));
	});

	test("factory_run background → receipt, widget, steer message on completion; /factory surface + clear", async () => {
		const dir = makeRepo();
		const run = tools.get("factory_run") as Tool;
		const r = await run.execute("id", { mode: "review_only", task: "review it", cwd: dir }, undefined, undefined, ctx);
		assert.match(r.content[0].text, /started in the background/);
		const w = widgets.find((x) => x.key === "pi-factory" && typeof x.content === "function");
		assert.ok(w, "widget installed");
		assert.deepEqual(w.opts, { placement: "aboveEditor" });
		const t0 = Date.now();
		while (sent.length === 0 && Date.now() - t0 < 10_000) await new Promise((res) => setTimeout(res, 50));
		assert.equal(sent.length, 1);
		assert.equal(sent[0].msg.customType, "pi-factory");
		assert.match(sent[0].msg.content, /VERIFIED · APPROVED/);
		assert.deepEqual(sent[0].opts, { triggerTurn: true, deliverAs: "steer" });

		// render via the installed factory (D6 sticky: completed run still renders)
		const comp = (w.content as (tui: unknown, theme: unknown) => { render: (w: number) => string[] })({ requestRender: () => {} }, ansiTheme);
		const lines = comp.render(100);
		assert.equal(strip(lines[0]), "─".repeat(100));
		assert.equal(lines[lines.length - 1], "");

		await commands.get("factory")?.handler("surface framed", ctx);
		assert.match(notes[notes.length - 1], /surface: framed/);
		assert.ok(strip(comp.render(100)[0]).startsWith("╭"));
		await commands.get("factory")?.handler("status", ctx);
		assert.match(notes[notes.length - 1], /VERIFIED/);

		const status = await (tools.get("factory_status") as Tool).execute("id", { action: "clear" }, undefined, undefined, ctx);
		assert.match(status.content[0].text, /cleared/);
		assert.deepEqual(comp.render(100), []);
		assert.ok(widgets.some((x) => x.key === "pi-factory" && x.content === undefined));
	});

	test("factory_run background:false awaits and returns summary", async () => {
		const dir = makeRepo();
		const r = await (tools.get("factory_run") as Tool).execute("id", { mode: "review_only", task: "t", cwd: dir, background: false }, undefined, undefined, ctx);
		assert.match(r.content[0].text, /VERIFIED/);
		assert.equal((r.details as { status: string }).status, "verified");
	});

	test("alt+w cycles drawer → compact → hidden → drawer", () => {
		const sc = shortcuts.get("alt+w") as { handler: (ctx: unknown) => void };
		const before = widgets.length;
		sc.handler(ctx); // compact
		sc.handler(ctx); // hidden → removes widget
		assert.ok(widgets.slice(before).some((x) => x.content === undefined));
		sc.handler(ctx); // drawer → reinstalls
		assert.ok(widgets.slice(before).some((x) => typeof x.content === "function"));
		for (const h of handlers.get("session_shutdown") ?? []) h({ type: "session_shutdown", reason: "quit" }, ctx);
	});
});

// =====================================================================================
// Repair round 1 — discriminating regressions for each invariant class
// =====================================================================================

describe("R1-1 RPC terminal outcome is attempt-scoped", () => {
	test("fire-and-forget notify receives zero stdin replies", async () => {
		const r = await runner().run({ cwd: makeRepo(), prompt: "#notify" });
		assert.equal(r.status, "ok", r.error);
		assert.equal(r.text, "notify-replies:0");
	});

	test("429 → willRetry → successful retry settles ok", async () => {
		const r = await runner().run({ cwd: makeRepo(), prompt: "#retryok" });
		assert.equal(r.status, "ok", r.error);
		assert.equal(r.text, "recovered after retry");
	});

	test("tool-turn 'Verdict: APPROVED' text followed by a failing terminal turn → error with no text", async () => {
		const r = await runner().run({ cwd: makeRepo(), prompt: "#toolverdict" });
		assert.equal(r.status, "error");
		assert.equal(r.text, "");
		assert.match(r.error ?? "", /overloaded/);
	});

	test("resumed --session whose new turn fails never returns stale earlier text", async () => {
		const sessionFile = path.join(TMP, "resumed-session.jsonl");
		const r = await runner().run({ cwd: makeRepo(), prompt: "#resumederror", sessionFile });
		assert.equal(r.status, "error");
		assert.equal(r.text, "");
		assert.equal(r.sessionFile, sessionFile);
	});

	test("agent_settled.aborted → aborted", async () => {
		const r = await runner().run({ cwd: makeRepo(), prompt: "#settledaborted" });
		assert.equal(r.status, "aborted");
	});

	test("unmatched / id-less error responses are ignored", async () => {
		const r = await runner().run({ cwd: makeRepo(), prompt: "#stray" });
		assert.equal(r.status, "ok", r.error);
		assert.equal(r.text, "done");
	});

	test("get_state failure is handled explicitly", async () => {
		const r = await runner({ env: { PI_FAKE_GETSTATE_FAIL: "1" } }).run({ cwd: makeRepo(), prompt: "hello" });
		assert.equal(r.status, "error");
		assert.match(r.error ?? "", /get_state failed/);
	});
});

describe("R1-2 child isolation + process-group cleanup", () => {
	test("all headless children get --no-extensions and PI_FACTORY_CHILD=1 (builders too)", async () => {
		const log = path.join(TMP, "iso-log.jsonl");
		await runner({ env: { PI_FAKE_LOG: log } }).run({ cwd: makeRepo(), prompt: "build", model: "cpro/claude-opus-5-5" });
		const rec = JSON.parse(fs.readFileSync(log, "utf8").trim().split("\n").pop() as string);
		assert.ok(rec.argv.includes("--no-extensions"));
		assert.equal(rec.readOnly, false);
		assert.equal(rec.childEnv, "1");
	});

	test("pre-aborted signal never spawns", async () => {
		const log = path.join(TMP, "preabort-log.jsonl");
		const ac = new AbortController();
		ac.abort();
		const r = await runner({ env: { PI_FAKE_LOG: log } }).run({ cwd: makeRepo(), prompt: "x", signal: ac.signal });
		assert.equal(r.status, "aborted");
		assert.ok(!fs.existsSync(log));
	});

	test("timeout kills the whole process group (grandchild reaped)", async () => {
		const pidFile = path.join(TMP, "grandchild.pid");
		const r = await runner({ env: { PI_FAKE_PIDFILE: pidFile } }).run({ cwd: makeRepo(), prompt: "#grandchild", idleTimeoutMs: 300 });
		assert.equal(r.status, "timeout");
		const pid = Number(fs.readFileSync(pidFile, "utf8"));
		assert.ok(pid > 0);
		await new Promise((res) => setTimeout(res, 200));
		assert.throws(() => process.kill(pid, 0), "grandchild must be dead");
	});

	test("gate honours a pre-aborted signal (check never runs)", async () => {
		const dir = makeRepo();
		const baselineDigest = await captureWorkingTreeDigest(dir);
		const marker = path.join(TMP, "gate-preabort-marker");
		const ac = new AbortController();
		ac.abort();
		const g = await runMechanicalGate({ cwd: dir, owns: [], checkCommand: `touch ${marker}`, baselineDigest, logPath: path.join(TMP, "gate-pa.log"), signal: ac.signal });
		assert.equal(g.ok, false);
		assert.ok(!fs.existsSync(marker));
	});

	test("gate abort escalates to SIGKILL for TERM-ignoring checks", async () => {
		const dir = makeRepo();
		const baselineDigest = await captureWorkingTreeDigest(dir);
		const ac = new AbortController();
		setTimeout(() => ac.abort(), 150);
		const t0 = Date.now();
		const g = await runMechanicalGate({ cwd: dir, owns: [], checkCommand: "trap '' TERM; while :; do sleep 0.05; done", baselineDigest, logPath: path.join(TMP, "gate-kill.log"), signal: ac.signal, timeoutMs: 20_000 });
		assert.equal(g.ok, false);
		assert.ok(Date.now() - t0 < 4000, "SIGKILL escalation");
	});

	test("PI_FACTORY_CHILD=1 → extension registers nothing", () => {
		const prev = process.env.PI_FACTORY_CHILD;
		process.env.PI_FACTORY_CHILD = "1";
		const calls: string[] = [];
		const pi = new Proxy({}, { get: (_t, k) => () => calls.push(String(k)) });
		try {
			piFactory(pi as never);
		} finally {
			if (prev === undefined) delete process.env.PI_FACTORY_CHILD;
			else process.env.PI_FACTORY_CHILD = prev;
		}
		assert.deepEqual(calls, []);
	});
});

describe("R1-3 digest guard: index, nested repos, HEAD→UNBORN, subdir cwd; tree-snapshot delta; store", () => {
	test("MM index mutation with unchanged worktree bytes is detected", async () => {
		const dir = makeRepo({ "a.txt": "v1\n" });
		fs.writeFileSync(path.join(dir, "a.txt"), "v2\n");
		sh(dir, "git", ["add", "a.txt"]);
		fs.writeFileSync(path.join(dir, "a.txt"), "v3\n"); // MM
		const before = await captureWorkingTreeDigest(dir);
		assert.equal((before.entries["a.txt"] as { xy: string }).xy, "MM");
		const v4 = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: dir, input: "v4\n", encoding: "utf8" }).trim();
		sh(dir, "git", ["update-index", "--cacheinfo", `100644,${v4},a.txt`]);
		assert.equal(fs.readFileSync(path.join(dir, "a.txt"), "utf8"), "v3\n");
		const v = await verifyWorkingTreeUnchanged(dir, before);
		assert.equal(v.ok, false);
		assert.deepEqual(v.changedPaths, ["a.txt"]);
	});

	test("nested git repository mutation is detected", async () => {
		const dir = makeRepo();
		const sub = path.join(dir, "vendor/sub");
		fs.mkdirSync(sub, { recursive: true });
		sh(sub, "git", ["init", "-q"]);
		sh(sub, "git", ["config", "user.email", "t@example.com"]);
		sh(sub, "git", ["config", "user.name", "t"]);
		fs.writeFileSync(path.join(sub, "lib.txt"), "lib\n");
		sh(sub, "git", ["add", "-A"]);
		sh(sub, "git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "x"]);
		const before = await captureWorkingTreeDigest(dir);
		assert.equal(before.entries["vendor/sub"]?.kind, "repo");
		assert.equal((await verifyWorkingTreeUnchanged(dir, before)).ok, true);
		fs.writeFileSync(path.join(sub, "lib.txt"), "lib changed\n");
		const v = await verifyWorkingTreeUnchanged(dir, before);
		assert.equal(v.ok, false);
		assert.deepEqual(v.changedPaths, ["vendor/sub"]);
	});

	test("HEAD → UNBORN is detected and lists the lost tree", async () => {
		const dir = makeRepo({ "a.txt": "a\n" });
		const before = await captureWorkingTreeDigest(dir);
		sh(dir, "git", ["update-ref", "-d", "HEAD"]);
		const v = await verifyWorkingTreeUnchanged(dir, before);
		assert.equal(v.ok, false);
		assert.ok(v.changedPaths.includes("HEAD") && v.changedPaths.includes("a.txt"));
	});

	test("subdir cwd still guards the whole repository", async () => {
		const dir = makeRepo();
		const before = await captureWorkingTreeDigest(path.join(dir, "src"));
		assert.equal(before.root, fs.realpathSync(dir));
		fs.writeFileSync(path.join(dir, "README.md"), "root changed\n");
		const v = await verifyWorkingTreeUnchanged(path.join(dir, "src"), before);
		assert.deepEqual(v.changedPaths, ["README.md"]);
	});

	test("temp-index tree snapshot: exact delta for dirty revert + untracked deletion, .git/index untouched", async () => {
		const dir = makeRepo({ "a.txt": "head\n", "b.txt": "b\n" });
		fs.writeFileSync(path.join(dir, "a.txt"), "dirty\n");
		fs.writeFileSync(path.join(dir, "u.txt"), "untracked\n");
		const idx = path.join(dir, ".git/index");
		const idxBefore = fs.readFileSync(idx);
		const before = await captureWorkingTreeDigest(dir);
		const tmp = path.join(TMP, "snap-tmp");
		const t1 = await snapshotTree(dir, tmp);
		assert.deepEqual(fs.readFileSync(idx), idxBefore, ".git/index unchanged");
		assert.equal((await verifyWorkingTreeUnchanged(dir, before)).ok, true, "snapshot is invisible to the digest guard");
		fs.writeFileSync(path.join(dir, "a.txt"), "head\n"); // revert dirty file to HEAD
		fs.rmSync(path.join(dir, "u.txt")); // delete untracked file
		const t2 = await snapshotTree(dir, tmp);
		const d = await treeDiff(dir, t1, t2);
		assert.deepEqual(d.paths.sort(), ["a.txt", "u.txt"]);
		assert.match(d.diff, /-dirty\n\+head/);
		assert.match(d.diff, /-untracked/);
		assert.deepEqual(fs.readdirSync(tmp), [], "temp index cleaned up");
	});

	test("RunStore rejects path traversal", () => {
		assert.throws(() => new RunStore("/tmp/x", "../escape"));
		assert.throws(() => new RunStore("/tmp/x", ".."));
		assert.throws(() => new RunStore("/tmp/x", "a/b"));
		const s = new RunStore("/tmp/x", "ok-run.1");
		assert.throws(() => s.path("../../etc/passwd"));
		assert.throws(() => s.path("/etc/passwd"));
		assert.ok(s.path("tmp/x.log").startsWith(s.dir + path.sep));
	});
});

describe("R1-4 fail-closed verdict schema + family independence", () => {
	test("'Verdict: NOT APPROVED' fails closed", () => {
		assert.equal(parseReviewerVerdict("Verdict: NOT APPROVED").ok, false);
		assert.equal(parseReviewerVerdict("Verdict: APPROVED, mostly").ok, false);
		assert.equal(parseReviewerVerdict("**Verdict:** `APPROVED`").ok, true);
	});

	test("non-array findings fails closed", () => {
		assert.equal(parseReviewerVerdict('```json\n{"verdict":"APPROVED","findings":{"severity":"P0"}}\n```').ok, false);
		assert.equal(parseReviewerVerdict('```json\n{"verdict":"APPROVED","findings":"none"}\n```').ok, false);
	});

	test("unknown families are not treated as independent", () => {
		const k = resolveLenses("build_review", "cpro/claude-opus-5-5", ["correctness=localai/mystery-2"]);
		assert.notEqual(providerFamily(k[0].model), "unknown");
	});

	test("explicit APPROVED_WITH_NOTES with empty findings is preserved", async () => {
		const dir = makeRepo();
		const s = scenarioEnv("awn-empty", { reviewers: { "1": { default: '```json\n{"verdict":"APPROVED_WITH_NOTES","findings":[]}\n```' } } });
		const res = await new FactoryEngine({ runner: runner({ env: s.env }) }, { mode: "review_only", task: "t", cwd: dir }).run();
		assert.equal(res.status, "verified");
		assert.equal(res.verdict, "APPROVED_WITH_NOTES");
	});
});

describe("R1-5 session lifecycle, foreground abort, widget ANSI/compact", () => {
	function harness(env: NodeJS.ProcessEnv) {
		const tools = new Map<string, { execute: (...a: unknown[]) => Promise<{ content: Array<{ text: string }>; details: unknown }> }>();
		const handlers = new Map<string, Array<(e: unknown, ctx: unknown) => unknown>>();
		const sent: unknown[] = [];
		const widgets: Array<{ key: string; content: unknown }> = [];
		const pi = {
			registerTool: (t: { name: string }) => tools.set(t.name, t as never),
			registerCommand: () => {},
			registerShortcut: () => {},
			on: (ev: string, h: (e: unknown, ctx: unknown) => unknown) => handlers.set(ev, [...(handlers.get(ev) ?? []), h]),
			sendMessage: (m: unknown) => sent.push(m),
		};
		const ctx = { hasUI: true, cwd: TMP, ui: { setWidget: (key: string, content: unknown) => widgets.push({ key, content }), notify: () => {} } };
		piFactory(pi as never, { runner: new PiRpcRunner({ piBin: FAKE_PI, env }) });
		for (const h of handlers.get("session_start") ?? []) h({ type: "session_start" }, ctx);
		const fire = (ev: string, e: unknown) => {
			for (const h of handlers.get(ev) ?? []) h(e, ctx);
		};
		return { tools, sent, widgets, ctx, fire };
	}

	test("foreground factory_run honours the tool AbortSignal", async () => {
		const h = harness(scenarioEnv("fg-abort", { reviewers: { default: { default: "Verdict: APPROVED" } } }).env);
		const ac = new AbortController();
		setTimeout(() => ac.abort(), 300);
		const t0 = Date.now();
		const r = await h.tools.get("factory_run")?.execute("id", { mode: "review_only", task: "#hang", cwd: makeRepo(), background: false }, ac.signal, undefined, h.ctx);
		assert.equal((r?.details as { status: string }).status, "aborted");
		assert.ok(Date.now() - t0 < 5000);
		// engine released: a new run can start
		const r2 = await h.tools.get("factory_run")?.execute("id", { mode: "review_only", task: "t", cwd: makeRepo(), background: false }, undefined, undefined, h.ctx);
		assert.equal((r2?.details as { status: string }).status, "verified");
	});

	test("session_shutdown removes the widget and suppresses stale completion messages", async () => {
		const h = harness({});
		const r = await h.tools.get("factory_run")?.execute("id", { mode: "review_only", task: "#hang", cwd: makeRepo() }, undefined, undefined, h.ctx);
		assert.match(r?.content[0].text ?? "", /background/);
		assert.ok(h.widgets.some((w) => typeof w.content === "function"));
		h.fire("session_shutdown", { type: "session_shutdown", reason: "reload" });
		assert.equal(h.widgets[h.widgets.length - 1].content, undefined, "widget cleared on shutdown");
		await new Promise((res) => setTimeout(res, 2500));
		assert.deepEqual(h.sent, [], "no sendMessage into a disposed session");
	});

	test("shaded surface never emits a full SGR reset (background preserved)", () => {
		const resetTheme = {
			fg: (_c: string, t: string) => `\x1b[33m${t}\x1b[0m`,
			bg: (_c: string, t: string) => `\x1b[48;5;236m${t}\x1b[49m`,
			bold: (t: string) => `\x1b[1m${t}\x1b[0m`,
		};
		for (const w of [40, 72, 116]) {
			for (const view of ["drawer", "compact"] as const) {
				const lines = renderFactoryWidget(widgetState("needs_you"), w, resetTheme, { surface: "shaded", view, now: 100_000 });
				for (const l of lines.slice(0, -1)) {
					assert.ok(!/\x1b\[0?m/.test(l), `full reset in shaded line: ${JSON.stringify(l)}`);
					assert.ok(l.includes("\x1b[22;23;24;27;29;39m"));
					assert.ok(visibleWidth(l) <= w);
				}
			}
		}
	});

	test("compact fork chain keeps ]┴▶[downstream] at 72c and 40c", () => {
		for (const w of [72, 60, 40]) {
			const lines = renderFactoryWidget(widgetState("running"), w, ansiTheme, { view: "compact", now: 100_000 }).map(strip);
			assert.match(lines[1], /┴↺2▶\[○ Verdict\]/, `downstream kept at ${w}: ${lines[1]}`);
			assert.ok(visibleWidth(lines[1]) <= w);
		}
		const hint = renderFactoryWidget(widgetState("running"), 116, ansiTheme, { view: "compact", now: 100_000 }).map(strip)[1];
		assert.match(hint, /Alt\+W▾/);
	});
});

// =====================================================================================
// Repair round 2 — final edge-case tightening
// =====================================================================================

describe("R2 edge cases", () => {
	test("(a) assume-unchanged / skip-worktree modified files still appear in snapshotTree/treeDiff", async () => {
		const dir = makeRepo({ "a.txt": "orig\n", "b.txt": "b\n" });
		const tmp = path.join(TMP, "snap-au");
		const t1 = await snapshotTree(dir, tmp);
		sh(dir, "git", ["update-index", "--assume-unchanged", "a.txt"]);
		sh(dir, "git", ["update-index", "--skip-worktree", "b.txt"]);
		fs.writeFileSync(path.join(dir, "a.txt"), "hidden edit\n");
		fs.writeFileSync(path.join(dir, "b.txt"), "hidden too\n");
		assert.equal(sh(dir, "git", ["status", "--porcelain"]).trim(), "", "git status is blind to these edits");
		const t2 = await snapshotTree(dir, tmp);
		const d = await treeDiff(dir, t1, t2);
		assert.deepEqual(d.paths.sort(), ["a.txt", "b.txt"]);
		assert.match(d.diff, /\+hidden edit/);
	});

	test("(a') tracked-but-ignored files are not reported as deleted; treeDiff fails closed on bad trees", async () => {
		const dir = makeRepo({ "keep.log": "tracked log\n", "x.txt": "x\n" });
		fs.writeFileSync(path.join(dir, ".gitignore"), "*.log\n");
		const tmp = path.join(TMP, "snap-ign");
		const t1 = await snapshotTree(dir, tmp);
		fs.writeFileSync(path.join(dir, "keep.log"), "tracked log edited\n");
		const t2 = await snapshotTree(dir, tmp);
		const d = await treeDiff(dir, t1, t2);
		assert.deepEqual(d.paths, ["keep.log"]);
		assert.match(d.diff, /\+tracked log edited/);
		await assert.rejects(treeDiff(dir, t1, "0000000000000000000000000000000000000bad"));
	});

	test("(b) resumed session: handled → ''; length → error; textless → '' (never prior prompt text)", async () => {
		const cwd = makeRepo();
		const sessionFile = path.join(TMP, "resumed-r2.jsonl");
		const h = await runner().run({ cwd, prompt: "#handled", sessionFile });
		assert.equal(h.status, "ok");
		assert.equal(h.text, "");
		const l = await runner().run({ cwd, prompt: "#length", sessionFile });
		assert.equal(l.status, "error");
		assert.equal(l.text, "");
		assert.match(l.error ?? "", /length/);
		const t = await runner().run({ cwd, prompt: "#textless", sessionFile });
		assert.equal(t.status, "ok");
		assert.equal(t.text, "", "textless terminal turn must not inherit stale 'Verdict: APPROVED'");
		assert.equal(parseReviewerVerdict(t.text).ok, false, "and therefore fails closed in the engine");
	});

	test("(b') responses must match id AND command; failed get_last_assistant_text is classified", async () => {
		const cwd = makeRepo();
		const w = await runner().run({ cwd, prompt: "#wrongcmd" });
		assert.equal(w.status, "ok", w.error);
		assert.equal(w.text, "done");
		const f = await runner({ env: { PI_FAKE_LAST_FAIL: "1" } }).run({ cwd, prompt: "hello" });
		assert.equal(f.status, "quota_paused");
		assert.equal(f.text, "");
	});

	test("(c) findings:null and malformed fenced json after an earlier 'Verdict: APPROVED' fail closed", () => {
		assert.equal(parseReviewerVerdict('```json\n{"verdict":"APPROVED","findings":null}\n```').ok, false);
		const malformed = 'Quoting the old review:\nVerdict: APPROVED\n\nMy review:\n```json\n{"verdict":"REQUEST_CHANGES","findings":[{"severity":"P1","title":"race"},]}\n```';
		const v = parseReviewerVerdict(malformed);
		assert.equal(v.ok, false);
		const unterminated = 'Verdict: APPROVED\n```json\n{"verdict":"REQUEST_CHANGES","findings":[{"severity":"P1"';
		assert.equal(parseReviewerVerdict(unterminated).ok, false);
		const schema = 'Verdict: APPROVED\n```json\n{"verdict":"MAYBE","findings":[]}\n```';
		assert.equal(parseReviewerVerdict(schema).ok, false);
		// unrelated code blocks do not count as verdict candidates
		const ok = parseReviewerVerdict("```ts\nconst x = 1;\n```\nVerdict: APPROVED");
		assert.ok(ok.ok);
	});

	test("(d) unknown builder family in build_review fails closed", async () => {
		assert.throws(() => resolveLenses("build_review", "router/production", ["correctness"]), /unknown/);
		assert.doesNotThrow(() => resolveLenses("review_only", "router/production", ["correctness"]));
		assert.throws(() => new FactoryEngine({ runner: runner() }, { mode: "build_review", task: "t", cwd: makeRepo(), builderModel: "router/production" }), /unknown/);
		// factory_run surfaces it as a start failure, without spawning anything
		const tools = new Map<string, { execute: (...a: unknown[]) => Promise<{ content: Array<{ text: string }> }> }>();
		const pi = { registerTool: (t: { name: string }) => tools.set(t.name, t as never), registerCommand: () => {}, registerShortcut: () => {}, on: () => {}, sendMessage: () => {} };
		piFactory(pi as never, { runner: runner() });
		const r = await tools.get("factory_run")?.execute("id", { mode: "build_review", task: "t", cwd: makeRepo(), builderModel: "router/production" }, undefined, undefined, { hasUI: false, cwd: TMP, ui: {} });
		assert.match(r?.content[0].text ?? "", /failed to start[\s\S]*unknown/);
	});

	test("(e) build_review: committed repair fix appears in the round-2 delta patch", async () => {
		const dir = makeRepo();
		const s = scenarioEnv("commit-repair", {
			builder: { writes: { "src/f.ts": "export const bug = true;\n" } },
			repair: { writes: { "src/f.ts": "export const bug = false; // COMMITTED-FIX\n" }, commit: "fix: invariant" },
			reviewers: {
				"1": { default: "Verdict: REQUEST_CHANGES\n- [P1] `src/f.ts:1` — bug flag" },
				"2": { default: "Verdict: APPROVED" },
			},
		});
		const headBefore = sh(dir, "git", ["rev-parse", "HEAD"]).trim();
		const res = await new FactoryEngine({ runner: runner({ env: s.env }) }, { mode: "build_review", task: "t", cwd: dir, owns: ["src/"] }).run();
		assert.equal(res.status, "verified", res.message);
		assert.notEqual(sh(dir, "git", ["rev-parse", "HEAD"]).trim(), headBefore, "repair committed");
		const r2 = s.readLog().find((r) => r.role === "reviewer" && r.round === 2);
		assert.ok(r2);
		assert.match(r2.prompt, /-export const bug = true;/);
		assert.match(r2.prompt, /\+export const bug = false; \/\/ COMMITTED-FIX/);
		assert.match(r2.prompt, /Paths changed since the round 1 reviewed snapshot: src\/f\.ts/);
	});

	test("(f) setStatus / setWidget / setTitle fire-and-forget UI events get zero stdin replies", async () => {
		const r = await runner().run({ cwd: makeRepo(), prompt: "#uievents" });
		assert.equal(r.status, "ok", r.error);
		assert.equal(r.text, "ui-replies:0");
	});

	test("(g) sparse checkouts are rejected before review/snapshot; uppercase unterminated ```JSON and inline ``` inside JSON strings work; trailing textless turn keeps same-prompt text", async () => {
		// 1. Sparse checkout rejected cleanly
		const sparseRepo = makeRepo();
		sh(sparseRepo, "git", ["config", "core.sparseCheckout", "true"]);
		await assert.rejects(() => snapshotTree(sparseRepo, path.join(os.tmpdir(), "pf-sparse-test")), /sparse checkouts are not supported/);

		// 2. Unterminated uppercase ```JSON (including CommonMark ``` JSON with leading space) fails closed even after Verdict: APPROVED
		const unterm = parseReviewerVerdict("Verdict: APPROVED\n```JSON\n{\"verdict\":\"REQUEST_CHANGES\",\"findings\":[{\"severity\":\"P1\",\"title\":\"x\"}]");
		assert.equal(unterm.ok, false);
		const spaced = parseReviewerVerdict("Verdict: APPROVED\n``` JSON\n{\"verdict\":\"REQUEST_CHANGES\",\"findings\":[{\"severity\":\"P1\",\"title\":\"x\"}]}\n```");
		assert.equal(spaced.ok, true);
		if (spaced.ok) assert.equal(spaced.verdict, "REQUEST_CHANGES");

		// 3. Inline ``` inside a valid JSON string does NOT break fence parsing
		const inlineTicks = parseReviewerVerdict("```json\n{\"verdict\":\"APPROVED_WITH_NOTES\",\"findings\":[{\"severity\":\"NIT\",\"title\":\"use ``` fences carefully\"}]}\n```");
		assert.equal(inlineTicks.ok, true);
		if (inlineTicks.ok) {
			assert.equal(inlineTicks.verdict, "APPROVED_WITH_NOTES");
			assert.equal(inlineTicks.findings[0].title, "use ``` fences carefully");
		}

		// 4. Trailing textless successful turn preserves earlier text from the SAME prompt
		const r = await runner().run({ cwd: makeRepo(), prompt: "#trailingtool" });
		assert.equal(r.status, "ok", r.error);
		assert.equal(r.text, "earlier turn verdict text");
	});
});
