import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { scrubProposalIdentity } from "../extensions/pi-factory/council.ts";
import { FactoryEngine, providerFamily, resolveLenses } from "../extensions/pi-factory/engine.ts";
import { ClaudeStreamParser, CodexStreamParser } from "../extensions/pi-factory/runners/cli-streams.ts";
import { ClaudeCliRunner, CodexCliRunner, buildCliInvocation, parseCliModel } from "../extensions/pi-factory/runners/external-cli.ts";
import { createDefaultRunnerRegistry } from "../extensions/pi-factory/runners/planner.ts";
import type { AgentRunner, RunOptions } from "../extensions/pi-factory/types.ts";

delete process.env.PI_FACTORY_CHILD;

const FAKE_CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-cli.mjs");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-factory-codex-"));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

let seq = 0;
function harness(countRuns = false) {
	const log = path.join(TMP, `log-${++seq}.jsonl`);
	const env: NodeJS.ProcessEnv = { FAKE_CLI_LOG: log };
	if (countRuns) env.FAKE_CODEX_COUNT = path.join(TMP, `count-${seq}`);
	const opts = { binaryPath: FAKE_CLI, env, killGraceMs: 100 };
	const calls = () =>
		fs
			.readFileSync(log, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as { argv: string[]; prompt: string; resume: string | null; depth: string | null });
	return { codex: new CodexCliRunner(opts), claude: new ClaudeCliRunner(opts), calls };
}
const flag = (args: string[], name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

describe("effort levels", () => {
	it("parses a :<level> suffix for claude and codex only, and leaves other colons alone", () => {
		assert.deepEqual(parseCliModel("cli:claude/opus:high"), { backend: "claude", model: "opus", effort: "high" });
		assert.deepEqual(parseCliModel("cli:codex/gpt-6.2-sol:xhigh"), { backend: "codex", model: "gpt-6.2-sol", effort: "xhigh" });
		assert.deepEqual(parseCliModel("cli:codex/vendor:custom"), { backend: "codex", model: "vendor:custom" });
		assert.deepEqual(parseCliModel("cli:agy/gemini:high"), { backend: "agy", model: "gemini:high" });
	});

	it("prefers the suffix over RunOptions.thinking, then falls back to the CLI default", async () => {
		const h = harness();
		for (const runner of [h.claude, h.codex]) {
			const m = `${runner.id}/m`;
			await runner.run({ cwd: TMP, prompt: "x", model: `${m}:high`, thinking: "medium" });
			await runner.run({ cwd: TMP, prompt: "x", model: m, thinking: "medium" });
			await runner.run({ cwd: TMP, prompt: "x", model: m });
		}
		const calls = h.calls();
		assert.deepEqual(calls.map((c) => flag(c.argv, "--effort")), ["high", "medium", undefined, "high", "medium", undefined]);
		assert.ok(calls.every((c) => flag(c.argv, "--model") === "m"));
	});

	it("maps off and minimal to low, because both CLIs reject or ignore them", () => {
		for (const backend of ["claude", "codex"] as const) {
			for (const [level, expected] of [["off", "low"], ["minimal", "low"], ["max", "max"]] as const) {
				assert.equal(flag(buildCliInvocation(backend, { prompt: "x", effort: level }).args, "--effort"), expected);
			}
		}
	});
});

describe("CodexCliRunner", () => {
	it("pipes a 200 KB prompt intact, never through argv, with the right sandbox", async () => {
		const h = harness();
		const prompt = `--evil ${"é".repeat(100_000)}`;
		const res = await h.codex.run({ cwd: TMP, prompt, model: "cli:codex/gpt-6.2-sol", readOnly: true });
		assert.equal(res.status, "ok", res.error);
		await h.codex.run({ cwd: TMP, prompt: "build", model: "cli:codex" });
		const [ro, rw] = h.calls();
		assert.equal(ro!.prompt, prompt);
		assert.ok(!ro!.argv.some((a) => a.includes("--evil")));
		assert.equal(flag(ro!.argv, "--sandbox"), "read-only");
		assert.equal(flag(ro!.argv, "-C"), TMP);
		assert.equal(flag(rw!.argv, "--sandbox"), "workspace-write");
		assert.ok(!rw!.argv.includes("--model"));
	});

	it("returns the final answer without commentary, ignores warning items, and streams progress", async () => {
		const h = harness();
		const seen: string[] = [];
		const res = await h.codex.run({ cwd: TMP, prompt: "review", model: "cli:codex/m", onTelemetry: (t) => seen.push(t.activity) });
		assert.equal(res.status, "ok", res.error);
		assert.equal(res.text, "ok:codex:m");
		assert.ok(seen.some((a) => a.includes("command_execution: git diff --stat")), seen.join(" | "));
		const old = await h.codex.run({ cwd: TMP, prompt: "#no-phase", model: "cli:codex/m" });
		assert.equal(old.text, "ok:codex:m", "messages without a phase label still count");
	});

	it("classifies quota, login, failure, unknown resume, missing terminal event and missing answer", async () => {
		const h = harness();
		const expected: Array<[string, string, RegExp]> = [
			["#quota", "quota_paused", /usage limit/],
			["#logged-out", "quota_paused", /codex login/],
			["#stderr-quota", "quota_paused", /429/],
			["#fail", "error", /model exploded/],
			["#bad-resume", "error", /no rollout found/],
			["#malformed", "error", /unreadable event/],
			["#no-terminal", "error", /without a terminal result event/],
			["#no-answer", "error", /without a final answer/],
		];
		for (const [prompt, status, message] of expected) {
			const res = await h.codex.run({ cwd: TMP, prompt, model: "cli:codex/m", sessionFile: "thread-1" });
			assert.equal(res.status, status, `${prompt}: ${res.error}`);
			assert.match(res.error ?? "", message);
			assert.equal(res.sessionFile, "thread-1", "the thread stays resumable");
		}
	});

	it("reports only new tokens on resume, and the whole thread once after a restart", async () => {
		const h = harness(true);
		const run = (runner: CodexCliRunner, sessionFile?: string) => runner.run({ cwd: TMP, prompt: "x", model: "cli:codex/m", sessionFile });
		const first = await run(h.codex);
		const second = await run(h.codex, first.sessionFile);
		const third = await run(h.codex, first.sessionFile);
		assert.deepEqual([first, second, third].map((r) => r.telemetry.totalTokens), [110, 110, 110]);
		const restarted = new CodexCliRunner({ binaryPath: FAKE_CLI, env: { FAKE_CODEX_COUNT: path.join(TMP, `count-${seq}`) } });
		assert.equal((await run(restarted, first.sessionFile)).telemetry.totalTokens, 440);
	});

	it("keeps answers over 4 MiB, and never returns an older message when the answer was too big", async () => {
		const h = harness();
		const big = await h.codex.run({ cwd: TMP, prompt: `#huge=${5 * 1024 * 1024}`, model: "cli:codex/m" });
		assert.equal(big.status, "ok", big.error);
		assert.equal(big.text.length, 5 * 1024 * 1024);
		const over = await h.codex.run({ cwd: TMP, prompt: `#huge=${33 * 1024 * 1024}`, model: "cli:codex/m" });
		assert.equal(over.status, "error");
		assert.notEqual(over.text, "stale");
	});

	it("rejects unknown effort levels, resolves the working directory, and marks workers as nested", async () => {
		assert.throws(() => buildCliInvocation("codex", { prompt: "x", effort: "--evil" as never }), /unknown effort level/);
		assert.equal(flag(buildCliInvocation("codex", { prompt: "x", cwd: "-rel" }).args, "-C"), path.resolve("-rel"));
		const h = harness();
		const prev = process.env.PI_FACTORY_DEPTH;
		delete process.env.PI_FACTORY_DEPTH;
		try {
			await h.codex.run({ cwd: TMP, prompt: "x", model: "cli:codex" });
		} finally {
			if (prev !== undefined) process.env.PI_FACTORY_DEPTH = prev;
		}
		assert.equal(h.calls()[0]!.depth, "1");
	});

	it("reads login state from stderr of `codex login status`", async () => {
		const probe = (name: string, body: string) => {
			const bin = path.join(TMP, `${name}.mjs`);
			fs.writeFileSync(bin, body);
			return new CodexCliRunner({ binaryPath: bin }).checkQuota({ timeoutMs: 5000 });
		};
		assert.equal((await probe("in", 'process.stderr.write("Logged in using ChatGPT\\n")')).authStatus, "ready");
		assert.equal((await probe("out", 'process.stderr.write("Not logged in\\n"); process.exit(1)')).authStatus, "not_ready");
		assert.equal((await probe("odd", "process.exit(3)")).authStatus, "unknown");
	});
});

describe("ClaudeCliRunner streaming", () => {
	it("shows tool progress, requires a result event, and does not mistake prose for a quota pause", async () => {
		const h = harness();
		const seen: string[] = [];
		const ok = await h.claude.run({ cwd: TMP, prompt: "review", model: "cli:claude/opus", onTelemetry: (t) => seen.push(t.activity) });
		assert.equal(ok.status, "ok", ok.error);
		assert.ok(seen.includes("tool #1 Bash: git diff"), seen.join(" | "));
		const cut = await h.claude.run({ cwd: TMP, prompt: "#no-terminal", model: "cli:claude/opus" });
		assert.equal(cut.status, "error");
		const prose = await h.claude.run({ cwd: TMP, prompt: "#prose-429", model: "cli:claude/opus" });
		assert.equal(prose.status, "error", prose.error);
		for (const prompt of ["#errors-429", "#api-429", "#error-event"]) {
			const res = await h.claude.run({ cwd: TMP, prompt, model: "cli:claude/opus" });
			assert.equal(res.status, "quota_paused", `${prompt}: ${res.error}`);
		}
	});

	it("keeps a quota message when a less useful error follows it", () => {
		const c = new ClaudeStreamParser();
		c.consume({ type: "error", message: "HTTP 429" });
		c.consume({ type: "result", subtype: "error_during_execution", is_error: true, error: "Task failed", errors: ["stopped"], result: "prose" });
		assert.equal(c.toParsedOutput().errorText, "Task failed; stopped; HTTP 429");
		const x = new CodexStreamParser();
		x.consume({ type: "error", message: "HTTP 429" });
		x.consume({ type: "turn.failed", error: {} });
		assert.equal(x.toParsedOutput().errorText, "HTTP 429");
	});

	it("does not count subagent messages as turns", () => {
		const p = new ClaudeStreamParser();
		p.consume({ type: "assistant", message: { id: "a", content: [] } });
		p.consume({ type: "assistant", parent_tool_use_id: "t1", message: { id: "b", content: [] } });
		assert.equal(p.toParsedOutput().turns, 1);
	});
});

describe("codex as an OpenAI seat", () => {
	it("is always OpenAI, so it cannot review an OpenAI builder", () => {
		for (const m of ["cli:codex", "cli:codex/some-future-name", "cli:codex/gpt-6.2-sol:high"]) assert.equal(providerFamily(m), "openai", m);
		assert.equal(providerFamily("cli:agy/openai-gpt-5"), "openai");
		assert.equal(resolveLenses("build_review", "cli:claude/opus", ["correctness=cli:codex"])[0]!.model, "cli:codex");
		assert.notEqual(resolveLenses("build_review", "openai-codex/gpt-6.2-sol", ["correctness=cli:codex"])[0]!.model, "cli:codex");
	});

	it("is registered with its own quota key and hidden in blind voting", () => {
		assert.equal(createDefaultRunnerRegistry().resolve("cli:codex/m").describe("cli:codex/m:high").providerKey, "cli:codex");
		assert.doesNotMatch(scrubProposalIdentity("I am Codex CLI (cli:codex/gpt-6.2-sol:high), not cli:claude/opus:max"), /codex|gpt|high|claude|opus|max/i);
	});

	it("builds in a worktree, resumes the same thread to repair a failed check, and counts tokens once", async () => {
		const repo = path.join(TMP, "repo");
		fs.mkdirSync(repo);
		const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);
		git("init", "-q", "-b", "main");
		fs.writeFileSync(path.join(repo, "a.txt"), "old\n");
		git("add", ".");
		git("commit", "-qm", "init");
		const h = harness(true);
		const reviewer: AgentRunner = {
			run: async (o: RunOptions) =>
				o.model?.startsWith("cli:codex")
					? h.codex.run(o)
					: h.claude.run({ ...o, prompt: "#verdict-ok" }),
		};
		const engine = new FactoryEngine(
			{ runner: reviewer, runsRoot: path.join(TMP, "runs") },
			{
				mode: "build_review",
				task: "#write:a.txt=new",
				contextCard: "card",
				cwd: repo,
				builderModel: "cli:codex/gpt-6.2-sol",
				lenses: ["correctness=cli:claude/opus"],
				owns: ["a.txt"],
				checkCommand: "grep -q repaired a.txt",
			},
		);
		const res = await engine.run();
		assert.equal(res.status, "verified", res.message);
		assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "new-repaired\n");
		const builds = h.calls().filter((c) => c.argv[0] === "exec");
		assert.equal(builds.length, 2);
		assert.ok(builds[1]!.resume, "the repair resumes the builder's thread");
		assert.equal(flag(builds[0]!.argv, "--effort"), "medium");
		assert.equal(engine.state.seats.find((s) => s.role === "builder")?.totalTokens, 220);
	});

	it("keeps parser baselines separate from the thread total", () => {
		const p = new CodexStreamParser({ inputTokens: 100, outputTokens: 10 });
		p.consume({ type: "turn.completed", usage: { input_tokens: 300, output_tokens: 25 } });
		assert.equal(p.toParsedOutput().totalTokens, 215);
		p.consume({ type: "turn.completed", usage: {} });
		assert.deepEqual(p.threadUsage(), { inputTokens: 300, outputTokens: 25 }, "empty usage does not reset the total");
	});
});
