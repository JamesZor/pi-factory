import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import {
	AGY_PRINT_ARG_MAX_BYTES,
	AgyRunner,
	CLI_BACKENDS,
	CLI_MODEL_PREFIX,
	ClaudeCliRunner,
	CompositeRunner,
	ExternalCliRunner,
	buildCliArgs,
	buildCliInvocation,
	parseAgyModelsOutput,
	parseCliModel,
	parseCliOutput,
} from "../extensions/pi-factory/runners/external-cli.ts";
import type { RunnerTelemetry } from "../extensions/pi-factory/types.ts";
import { RunnerRegistry, RunnerRegistryError } from "../extensions/pi-factory/runners/registry.ts";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-factory-cli-probes-"));
after(() => {
	fs.rmSync(tmpDir, { recursive: true, force: true });
});

function writeFixture(name: string, body: string): string {
	const file = path.join(tmpDir, name);
	fs.writeFileSync(file, body, { mode: 0o755 });
	return file;
}

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function waitUntilDead(pid: number, maxMs = 2000): Promise<boolean> {
	const deadline = Date.now() + maxMs;
	while (Date.now() < deadline) {
		if (!isPidAlive(pid)) return true;
		await new Promise((r) => setTimeout(r, 25));
	}
	return !isPidAlive(pid);
}

/**
 * Shared fake CLI `.mjs` fixture supporting `agy models`, `agy usage --json`,
 * `claude auth status`, and headless execution (`-p` / `--print=`).
 */
const fakeProbeCli = writeFixture(
	"fake-probe-cli.mjs",
	`#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";

const argv = process.argv.slice(2);
const mode = process.env.FAKE_PROBE_MODE ?? "ok";

// Verify stdio: ["ignore", "pipe", "pipe"] — stdin must hit EOF immediately.
const stdinChunks = [];
for await (const chunk of process.stdin) stdinChunks.push(chunk);
const stdinBytes = Buffer.concat(stdinChunks).length;

if (process.env.FAKE_PROBE_LOG) {
	fs.appendFileSync(
		process.env.FAKE_PROBE_LOG,
		JSON.stringify({
			argv,
			stdinBytes,
			childEnv: process.env.PI_FACTORY_CHILD ?? null,
		}) + "\\n",
	);
}

if (mode === "hang-with-grandchild") {
	const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
	if (process.env.FAKE_PROBE_PIDFILE) {
		fs.writeFileSync(process.env.FAKE_PROBE_PIDFILE, String(gc.pid));
	}
	await new Promise((r) => setTimeout(r, 60_000));
	process.exit(0);
}

if (mode === "pipe-grandchild-exit0") {
	const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
	if (process.env.FAKE_PROBE_PIDFILE) {
		fs.writeFileSync(process.env.FAKE_PROBE_PIDFILE, String(gc.pid));
	}
	gc.unref();
	process.stdout.write("gemini-4-neon\\tGemini 4 Neon\\n");
	process.exit(0);
}

if (argv[0] === "models") {
	if (mode === "exit-1") {
		process.stderr.write("failed to fetch models: Bearer supersecretTOKEN123456\\n");
		process.exit(1);
	}
	process.stdout.write([
		"Fetching available models...",
		"Available models:",
		"MODEL\\tDISPLAY NAME",
		"---",
		"gemini-4-neon\\tGemini 4 Neon",
		"gemini-2.5-flash\\tGemini 2.5 Flash",
		"claude-sonnet-4-5\\tClaude Sonnet 4.5",
		"gpt-oss-120b   GPT-OSS 120B (Medium)",
		"o3-mini",
		"gemini-4-neon\\tGemini 4 Neon (Duplicate)",
		"",
	].join("\\n"));
	process.exit(0);
}

if (argv[0] === "usage" && argv[1] === "--json") {
	if (mode === "malformed-json") {
		process.stdout.write("{not valid json");
		process.exit(0);
	}
	if (mode === "missing-groups") {
		process.stdout.write(JSON.stringify({ command: { data: {} } }));
		process.exit(0);
	}
	if (mode === "invalid-buckets") {
		process.stdout.write(JSON.stringify({ command: { data: { groups: [{ name: "Gemini Models", buckets: "invalid" }] } } }));
		process.exit(0);
	}
	if (mode === "secret-error") {
		process.stderr.write("Auth error: Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.sig1234567890 sk-ant-secretkey99999\\n");
		process.exit(1);
	}
	if (mode === "tiny-positive") {
		process.stdout.write(JSON.stringify({
			command: {
				data: {
					groups: [
						{
							name: "Gemini Models",
							buckets: [
								{
									id: "gemini-5h",
									name: "5-hour rolling",
									window: "5h",
									remaining_fraction: 0.004,
									reset_time: "2026-12-14T18:00:00Z",
								},
								{
									id: "gemini-weekly",
									name: "Weekly",
									window: "7d",
									remaining_fraction: 0.00001,
									reset_time: "2026-12-20T00:00:00Z",
								},
							],
						},
						{
							name: "Claude and GPT models",
							buckets: [
								{
									id: "claude-gpt-5h",
									name: "5-hour rolling",
									window: "5h",
									remaining_fraction: 0,
									reset_time: "2026-12-14T17:00:00Z",
								},
							],
						},
					],
				},
			},
		}));
		process.exit(0);
	}
	if (mode === "conflicting-descriptions") {
		process.stdout.write(JSON.stringify({
			command: {
				data: {
					groups: [
						{
							name: "Claude and GPT models",
							description: "Separate from Gemini Models",
							buckets: [
								{
									id: "claude-gpt-5h",
									name: "5-hour",
									window: "5h",
									remaining_fraction: 0,
									reset_time: "2026-12-14T17:30:00Z",
								},
							],
						},
						{
							name: "Shared Pool",
							description: "Not for Claude or GPT models",
							buckets: [
								{
									id: "explicit-gemini",
									name: "5-hour",
									window: "5h",
									remaining_fraction: 0.9,
									models: ["gemini-4-neon"],
								},
							],
						},
						{
							name: "General Pool",
							description: "Google Gemini models quota",
							buckets: [
								{
									id: "fallback-desc",
									name: "5-hour",
									window: "5h",
									remaining_fraction: 0.7,
								},
							],
						},
						{
							name: "Gemini and Claude Models",
							models: ["gemini-4-neon", "claude-sonnet-4-5"],
							buckets: [
								{
									id: "claude-only-bucket",
									name: "5-hour",
									window: "5h",
									remaining_fraction: 0,
									models: ["claude-sonnet-4-5"],
								},
							],
						},
						{
							name: "Gemini and Claude Models",
							models: ["gemini-4-neon", "claude-sonnet-4-5"],
							buckets: [
								{
									id: "claude-5h",
									name: "Claude 5-hour",
									window: "5h",
									remaining_fraction: 0,
								},
								{
									id: "claude_5h",
									name: "5-hour",
									window: "5h",
									remaining_fraction: 0,
								},
							],
						},
					],
				},
			},
		}));
		process.exit(0);
	}
	// Default healthy + mixed-bucket payload
	process.stdout.write(JSON.stringify({
		command: {
			data: {
				groups: [
					{
						name: "Gemini Models",
						description: "Google Gemini quota pool",
						buckets: [
							{
								id: "gemini-5h",
								name: "5-hour",
								window: "5h",
								remaining_fraction: 0.85,
								reset_time: "2026-12-14T18:00:00Z",
							},
						],
					},
					{
						name: "Claude and GPT models",
						description: "Shared Anthropic Claude and OpenAI GPT pool",
						buckets: [
							{
								id: "claude-gpt-5h",
								name: "5-hour",
								window: "5h",
								remaining_fraction: 0,
								reset_time: "2026-12-14T17:30:00Z",
							},
							{
								id: "claude-gpt-weekly",
								name: "Weekly",
								window: "7d",
								remaining_fraction: 0.15,
								reset_time: "2026-12-21T00:00:00Z",
							},
						],
					},
				],
			},
		},
	}));
	process.exit(0);
}

if (argv[0] === "auth" && argv[1] === "status") {
	if (mode === "claude-json-ready") {
		process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }) + "\\n");
		process.exit(0);
	}
	if (mode === "claude-json-not-ready") {
		process.stdout.write(JSON.stringify({ loggedIn: false, message: "Not logged in" }) + "\\n");
		process.exit(1);
	}
	if (mode === "claude-text-ready") {
		process.stdout.write("Logged in as alice@example.com (claude.ai)\\n");
		process.exit(0);
	}
	if (mode === "claude-text-not-ready") {
		process.stderr.write("Not logged in. Please run 'claude login'.\\n");
		process.exit(1);
	}
	if (mode === "claude-secret-error") {
		process.stderr.write("Unexpected failure with api_key=sk-ant-1234567890abcdef\\n");
		process.exit(2);
	}
	if (mode === "claude-empty-ok") {
		process.exit(0);
	}
	if (mode === "claude-no-api-key-ok") {
		process.stdout.write("No API key configured\\n");
		process.exit(0);
	}
	if (mode === "claude-ambiguous-mentions-ok") {
		process.stdout.write("Visit claude.ai to configure your subscription or API key.\\n");
		process.exit(0);
	}
	if (mode === "claude-malformed-json-ok") {
		process.stdout.write('{"provider":"claude.ai","loggedIn":true');
		process.exit(0);
	}
	if (mode === "claude-unrecognized-json-ok") {
		process.stdout.write(JSON.stringify({ provider: "claude.ai", subscription: "max", note: "logged in?" }) + "\\n");
		process.exit(0);
	}
	if (mode === "claude-server-status-ready-ok") {
		process.stdout.write("Server status: ready\\n");
		process.exit(0);
	}
	if (mode === "claude-generic-status-ready-ok") {
		process.stdout.write("Status: ready\\n");
		process.exit(0);
	}
	if (mode === "claude-must-be-logged-in-ok") {
		process.stdout.write("You must be logged in\\n");
		process.exit(0);
	}
	if (mode === "claude-ensure-logged-in-ok") {
		process.stdout.write("Please ensure you are logged in\\n");
		process.exit(0);
	}
	if (mode === "claude-logged-in-false-text-ok") {
		process.stdout.write("Logged in: false\\n");
		process.exit(0);
	}
	if (mode === "claude-auth-logged-in-eq-false-ok") {
		process.stdout.write("Auth: logged_in=false\\n");
		process.exit(0);
	}
	if (mode === "claude-status-authenticated-qmark-ok") {
		process.stdout.write("Status: authenticated?\\n");
		process.exit(0);
	}
	if (mode === "claude-authenticated-paren-false-ok") {
		process.stdout.write("Authenticated (false)\\n");
		process.exit(0);
	}
	if (mode === "claude-logged-in-paren-no-ok") {
		process.stdout.write("Logged in (no)\\n");
		process.exit(0);
	}
	if (mode === "claude-authenticated-paren-pending-ok") {
		process.stdout.write("Authenticated (pending)\\n");
		process.exit(0);
	}
	if (mode === "claude-via-oauth-false-ok") {
		process.stdout.write("Authenticated via OAuth (false)\\n");
		process.exit(0);
	}
	if (mode === "claude-as-user-expired-ok") {
		process.stdout.write("Logged in as user@example.org (expired)\\n");
		process.exit(0);
	}
	if (mode === "claude-as-user-pending-ok") {
		process.stdout.write("Logged in as user@example.org (pending)\\n");
		process.exit(0);
	}
	process.stdout.write(JSON.stringify({ loggedIn: true }) + "\\n");
	process.exit(0);
}

// Run mode (for RunnerRegistry cooldown integration tests)
if (mode === "quota-paused") {
	process.stderr.write("HTTP 429 Too Many Requests: retry-after 120s\\n");
	process.stdout.write(JSON.stringify({
		is_error: true,
		session_id: "sess-quota",
		error: "429 rate_limit_error: retry-after 120s",
	}) + "\\n");
	process.exit(1);
}

process.stdout.write(JSON.stringify({
	type: "result",
	is_error: false,
	result: "ok",
	session_id: "sess-ok",
}) + "\\n");
`,
);

describe("AgyRunner — identity, describe(), and backward-compatible exports", () => {
	it("handles only cli:agy* models and preserves legacy family/providerKey/pinnedModel mapping", () => {
		const runner = new AgyRunner({ binaryPath: fakeProbeCli });
		assert.equal(runner.id, "cli:agy");
		assert.equal(runner.canHandle("cli:agy"), true);
		assert.equal(runner.canHandle("cli:agy/gemini-4-neon"), true);
		assert.equal(runner.canHandle("cli:agy/claude-sonnet-4-5"), true);
		assert.equal(runner.canHandle("cli:claude"), false);
		assert.equal(runner.canHandle("cli:claude/sonnet"), false);
		assert.equal(runner.canHandle("cpro/claude-opus-5-5"), false);

		// Bare cli:agy preserves legacy google family and leaves pinnedModel undefined
		const bare = runner.describe("cli:agy");
		assert.equal(bare.id, "cli:agy");
		assert.equal(bare.runnerId, "cli:agy");
		assert.equal(bare.family, "google");
		assert.equal(bare.providerKey, "cli:agy:google");
		assert.equal(bare.pinnedModel, undefined);
		assert.equal(bare.source, "inferred");

		// Explicit Gemini slug
		const gemini = runner.describe("cli:agy/gemini-4-neon");
		assert.equal(gemini.id, "cli:agy/gemini-4-neon");
		assert.equal(gemini.family, "google");
		assert.equal(gemini.providerKey, "cli:agy:google");
		assert.equal(gemini.pinnedModel, "gemini-4-neon");

		// Explicit Anthropic slugs
		for (const slug of ["claude-sonnet-4-5", "opus-4", "haiku-4-5"]) {
			const info = runner.describe(`cli:agy/${slug}`);
			assert.equal(info.family, "anthropic", slug);
			assert.equal(info.providerKey, "cli:agy:anthropic", slug);
			assert.equal(info.pinnedModel, slug);
		}

		// Explicit OpenAI slugs
		for (const slug of ["gpt-5", "gpt-oss-120b", "o3-mini", "codex-mini"]) {
			const info = runner.describe(`cli:agy/${slug}`);
			assert.equal(info.family, "openai", slug);
			assert.equal(info.providerKey, "cli:agy:openai", slug);
			assert.equal(info.pinnedModel, slug);
		}

		// Verify compatibility exports remain intact
		assert.equal(CLI_MODEL_PREFIX, "cli:");
		assert.deepEqual(CLI_BACKENDS, ["claude", "codex", "agy"]);
		assert.deepEqual(parseCliModel("cli:agy/gpt-5"), { backend: "agy", model: "gpt-5" });
		assert.ok(new ExternalCliRunner() instanceof ExternalCliRunner);
		assert.ok(new CompositeRunner() instanceof CompositeRunner);
	});
});

describe("AgyRunner — listModels() probe", () => {
	it("parses `agy models` output, skips preamble/headers, deduplicates, and sets PI_FACTORY_CHILD=1", async () => {
		const logPath = path.join(tmpDir, "agy-models.log");
		const runner = new AgyRunner({
			binaryPath: fakeProbeCli,
			env: { FAKE_PROBE_LOG: logPath, FAKE_PROBE_MODE: "ok" },
		});

		const models = await runner.listModels({ timeoutMs: 3000 });
		assert.deepEqual(
			models.map((m) => ({
				id: m.id,
				family: m.family,
				providerKey: m.providerKey,
				displayName: m.displayName,
				pinnedModel: m.pinnedModel,
				source: m.source,
			})),
			[
				{
					id: "cli:agy/gemini-4-neon",
					family: "google",
					providerKey: "cli:agy:google",
					displayName: "Gemini 4 Neon",
					pinnedModel: "gemini-4-neon",
					source: "discovered",
				},
				{
					id: "cli:agy/gemini-2.5-flash",
					family: "google",
					providerKey: "cli:agy:google",
					displayName: "Gemini 2.5 Flash",
					pinnedModel: "gemini-2.5-flash",
					source: "discovered",
				},
				{
					id: "cli:agy/claude-sonnet-4-5",
					family: "anthropic",
					providerKey: "cli:agy:anthropic",
					displayName: "Claude Sonnet 4.5",
					pinnedModel: "claude-sonnet-4-5",
					source: "discovered",
				},
				{
					id: "cli:agy/gpt-oss-120b",
					family: "openai",
					providerKey: "cli:agy:openai",
					displayName: "GPT-OSS 120B (Medium)",
					pinnedModel: "gpt-oss-120b",
					source: "discovered",
				},
				{
					id: "cli:agy/o3-mini",
					family: "openai",
					providerKey: "cli:agy:openai",
					displayName: undefined,
					pinnedModel: "o3-mini",
					source: "discovered",
				},
			],
		);

		const logLine = JSON.parse(fs.readFileSync(logPath, "utf8").trim().split("\n")[0]);
		assert.deepEqual(logLine.argv, ["models"]);
		assert.equal(logLine.stdinBytes, 0);
		assert.equal(logLine.childEnv, "1");
	});

	it("fails open to [] on non-zero exit, missing binary, timeout, and reaps pipe-holding grandchildren", async () => {
		const errRunner = new AgyRunner({
			binaryPath: fakeProbeCli,
			env: { FAKE_PROBE_MODE: "exit-1" },
		});
		assert.deepEqual(await errRunner.listModels(), []);

		const missingRunner = new AgyRunner({ binaryPath: path.join(tmpDir, "does-not-exist-agy") });
		assert.deepEqual(await missingRunner.listModels(), []);

		// Pipe-holding grandchild must not hang listModels() and must be reaped
		const pidFile = path.join(tmpDir, "agy-models-pipe-gc.pid");
		const pipeRunner = new AgyRunner({
			binaryPath: fakeProbeCli,
			env: { FAKE_PROBE_MODE: "pipe-grandchild-exit0", FAKE_PROBE_PIDFILE: pidFile },
		});
		const models = await pipeRunner.listModels({ timeoutMs: 3000 });
		assert.equal(models.length, 1);
		assert.equal(models[0].id, "cli:agy/gemini-4-neon");
		const gcPid = Number(fs.readFileSync(pidFile, "utf8").trim());
		assert.equal(await waitUntilDead(gcPid), true, "pipe-holding grandchild should be reaped");
	});

	it("parseAgyModelsOutput strips ANSI codes, parses single-space rows, and ignores status lines", () => {
		const models = parseAgyModelsOutput(
			"\x1b[32mFetching available models...\x1b[0m\nNo models found\n\x1b[1mgemini-2.5-pro\x1b[0m\tGemini 2.5 Pro\ngemini-2.5-flash Gemini 2.5 Flash\n",
		);
		assert.equal(models.length, 2);
		assert.equal(models[0].id, "cli:agy/gemini-2.5-pro");
		assert.equal(models[0].displayName, "Gemini 2.5 Pro");
		assert.equal(models[1].id, "cli:agy/gemini-2.5-flash");
		assert.equal(models[1].displayName, "Gemini 2.5 Flash");
	});
});

describe("AgyRunner — checkQuota() probe", () => {
	it("parses command.data.groups[].buckets[] with strict bucket-to-model attribution", async () => {
		const fixedNow = Date.parse("2026-12-14T13:00:00.000Z");
		const runner = new AgyRunner({
			binaryPath: fakeProbeCli,
			env: { FAKE_PROBE_MODE: "ok" },
			now: () => fixedNow,
		});

		const report = await runner.checkQuota({ timeoutMs: 3000 });
		assert.equal(report.runnerId, "cli:agy");
		assert.equal(report.supported, true);
		assert.equal(report.authStatus, "ready");
		assert.equal(report.checkedAt, "2026-12-14T13:00:00.000Z");
		assert.equal(report.diagnostic, undefined);
		assert.equal(report.windows.length, 3);

		const [gemini5h, claudeGpt5h, claudeGptWeekly] = report.windows;

		// Gemini bucket is healthy and scoped strictly to google/gemini
		assert.equal(gemini5h.id, "gemini-5h");
		assert.equal(gemini5h.window, "5h");
		assert.equal(gemini5h.remainingFraction, 0.85);
		assert.equal(gemini5h.remainingPct, 85);
		assert.equal(gemini5h.status, "ok");
		assert.equal(gemini5h.resetsAt, "2026-12-14T18:00:00Z");
		assert.deepEqual(gemini5h.appliesTo, ["google", "gemini"]);

		// Exhausted Claude/GPT bucket MUST NOT include google or gemini
		assert.equal(claudeGpt5h.id, "claude-gpt-5h");
		assert.equal(claudeGpt5h.remainingFraction, 0);
		assert.equal(claudeGpt5h.remainingPct, 0);
		assert.equal(claudeGpt5h.status, "exhausted");
		assert.ok(claudeGpt5h.appliesTo?.includes("anthropic"));
		assert.ok(claudeGpt5h.appliesTo?.includes("openai"));
		assert.ok(claudeGpt5h.appliesTo?.includes("claude"));
		assert.ok(claudeGpt5h.appliesTo?.includes("gpt"));
		assert.equal(claudeGpt5h.appliesTo?.includes("google"), false);
		assert.equal(claudeGpt5h.appliesTo?.includes("gemini"), false);

		// 0.15 boundary is "low", not "ok" and not "exhausted"
		assert.equal(claudeGptWeekly.remainingFraction, 0.15);
		assert.equal(claudeGptWeekly.remainingPct, 15);
		assert.equal(claudeGptWeekly.status, "low");
	});

	it("never rounds strictly positive remaining_fraction > 0 down to 0 or exhausted", async () => {
		const runner = new AgyRunner({
			binaryPath: fakeProbeCli,
			env: { FAKE_PROBE_MODE: "tiny-positive" },
		});

		const report = await runner.checkQuota({ timeoutMs: 3000 });
		assert.equal(report.authStatus, "ready");
		assert.equal(report.windows.length, 3);

		const [w004, w00001, wZero] = report.windows;
		assert.equal(w004.remainingFraction, 0.004);
		assert.equal(w004.remainingPct, 0.4);
		assert.equal(w004.status, "low");

		assert.equal(w00001.remainingFraction, 0.00001);
		assert.ok((w00001.remainingPct ?? 0) > 0, `expected > 0, got ${w00001.remainingPct}`);
		assert.equal(w00001.status, "low");
		assert.notEqual(w00001.status, "exhausted");

		assert.equal(wZero.remainingFraction, 0);
		assert.equal(wZero.remainingPct, 0);
		assert.equal(wZero.status, "exhausted");
	});

	it("fails open with sanitized diagnostics on malformed JSON, missing groups, non-zero exit with secrets, and missing binary", async () => {
		for (const mode of ["malformed-json", "missing-groups", "invalid-buckets", "secret-error"]) {
			const runner = new AgyRunner({
				binaryPath: fakeProbeCli,
				env: { FAKE_PROBE_MODE: mode },
			});
			const report = await runner.checkQuota({ timeoutMs: 3000 });
			assert.equal(report.runnerId, "cli:agy");
			assert.equal(report.supported, true);
			assert.equal(report.authStatus, "unknown");
			assert.deepEqual(report.windows, []);
			assert.ok(report.diagnostic && report.diagnostic.length > 0, `expected diagnostic for ${mode}`);
			assert.equal(report.diagnostic.includes("eyJhbGciOiJIUzI1NiJ9"), false, "JWT must be redacted");
			assert.equal(report.diagnostic.includes("sk-ant-secretkey99999"), false, "sk- key must be redacted");
		}

		const missing = new AgyRunner({ binaryPath: path.join(tmpDir, "missing-agy-bin") });
		const rep = await missing.checkQuota({ timeoutMs: 3000 });
		assert.equal(rep.supported, true);
		assert.equal(rep.authStatus, "unknown");
		assert.deepEqual(rep.windows, []);
		assert.ok(rep.diagnostic);
	});

	it("kills the entire process group on timeout and fails open", async () => {
		const pidFile = path.join(tmpDir, "agy-timeout-gc.pid");
		const runner = new AgyRunner({
			binaryPath: fakeProbeCli,
			env: { FAKE_PROBE_MODE: "hang-with-grandchild", FAKE_PROBE_PIDFILE: pidFile },
			probeKillGraceMs: 50,
		});

		const start = Date.now();
		const report = await runner.checkQuota({ timeoutMs: 200 });
		const elapsed = Date.now() - start;

		assert.equal(report.supported, true);
		assert.equal(report.authStatus, "unknown");
		assert.deepEqual(report.windows, []);
		assert.match(report.diagnostic ?? "", /timed out/i);
		assert.ok(elapsed < 2500, `probe timeout took too long: ${elapsed}ms`);

		if (fs.existsSync(pidFile)) {
			const gcPid = Number(fs.readFileSync(pidFile, "utf8").trim());
			assert.equal(await waitUntilDead(gcPid), true, "grandchild process should be killed on timeout");
		}
	});

	it("prioritizes explicit model scopes and group names over conflicting descriptions", async () => {
		const runner = new AgyRunner({
			binaryPath: fakeProbeCli,
			env: { FAKE_PROBE_MODE: "conflicting-descriptions" },
		});

		const report = await runner.checkQuota({ timeoutMs: 3000 });
		assert.equal(report.authStatus, "ready");
		assert.equal(report.windows.length, 6);

		const [
			claudeGpt,
			explicitGemini,
			fallbackDesc,
			bucketOverridesGroupModels,
			bucketOverridesGroupName,
			bucketUnderscoreId,
		] = report.windows;
		// "Claude and GPT models" with description "Separate from Gemini Models" must NEVER include google/gemini
		assert.equal(claudeGpt.status, "exhausted");
		assert.ok(claudeGpt.appliesTo?.includes("anthropic"));
		assert.ok(claudeGpt.appliesTo?.includes("openai"));
		assert.equal(claudeGpt.appliesTo?.includes("google"), false);
		assert.equal(claudeGpt.appliesTo?.includes("gemini"), false);

		// Explicit bucket.models takes precedence over description "Not for Claude or GPT models"
		assert.ok(explicitGemini.appliesTo?.includes("gemini-4-neon"));
		assert.ok(explicitGemini.appliesTo?.includes("google"));
		assert.ok(explicitGemini.appliesTo?.includes("gemini"));
		assert.equal(explicitGemini.appliesTo?.includes("anthropic"), false);
		assert.equal(explicitGemini.appliesTo?.includes("openai"), false);

		// Generic group name with no explicit models falls back to description
		assert.deepEqual(fallbackDesc.appliesTo, ["google", "gemini"]);

		// Exhausted bucket with bucket.models=['claude-sonnet-4-5'] inside mixed group.models=['gemini-4-neon','claude-sonnet-4-5'] MUST exclude Gemini
		assert.equal(bucketOverridesGroupModels.status, "exhausted");
		assert.ok(bucketOverridesGroupModels.appliesTo?.includes("claude-sonnet-4-5"));
		assert.ok(bucketOverridesGroupModels.appliesTo?.includes("anthropic"));
		assert.ok(bucketOverridesGroupModels.appliesTo?.includes("claude"));
		assert.equal(bucketOverridesGroupModels.appliesTo?.includes("google"), false);
		assert.equal(bucketOverridesGroupModels.appliesTo?.includes("gemini"), false);
		assert.equal(bucketOverridesGroupModels.appliesTo?.includes("gemini-4-neon"), false);

		// Exhausted bucket named "Claude 5-hour" (without bucket.models) inside mixed group with group.models=['gemini-4-neon','claude-sonnet-4-5'] MUST exclude Gemini
		assert.equal(bucketOverridesGroupName.status, "exhausted");
		assert.ok(bucketOverridesGroupName.appliesTo?.includes("anthropic"));
		assert.ok(bucketOverridesGroupName.appliesTo?.includes("claude"));
		assert.equal(bucketOverridesGroupName.appliesTo?.includes("google"), false);
		assert.equal(bucketOverridesGroupName.appliesTo?.includes("gemini"), false);
		assert.equal(bucketOverridesGroupName.appliesTo?.includes("gemini-4-neon"), false);

		// Underscore-separated bucket ID { id: 'claude_5h', name: '5-hour' } inside mixed group MUST resolve Claude and exclude Gemini
		assert.equal(bucketUnderscoreId.status, "exhausted");
		assert.ok(bucketUnderscoreId.appliesTo?.includes("anthropic"));
		assert.ok(bucketUnderscoreId.appliesTo?.includes("claude"));
		assert.equal(bucketUnderscoreId.appliesTo?.includes("google"), false);
		assert.equal(bucketUnderscoreId.appliesTo?.includes("gemini"), false);
		assert.equal(bucketUnderscoreId.appliesTo?.includes("gemini-4-neon"), false);
	});

	it("normalizes invalid timeout values (0, negative, NaN, Infinity) so probes never hang unbounded", async () => {
		for (const badTimeout of [0, -50, Number.NaN, Number.POSITIVE_INFINITY]) {
			const runner = new AgyRunner({
				binaryPath: fakeProbeCli,
				env: { FAKE_PROBE_MODE: "hang-with-grandchild" },
				defaultProbeTimeoutMs: 150,
				probeKillGraceMs: 50,
			});
			const start = Date.now();
			const report = await runner.checkQuota({ timeoutMs: badTimeout });
			const elapsed = Date.now() - start;

			assert.equal(report.supported, true);
			assert.equal(report.authStatus, "unknown");
			assert.deepEqual(report.windows, []);
			assert.match(report.diagnostic ?? "", /timed out after 150ms/i, `bad timeout: ${badTimeout}`);
			assert.ok(elapsed < 2000, `probe with timeoutMs=${badTimeout} took ${elapsed}ms`);
		}
	});
});

describe("ClaudeCliRunner — describe(), listModels(), and checkQuota()", () => {
	it("handles only cli:claude* models, returns static model aliases, and describes metadata accurately", async () => {
		const runner = new ClaudeCliRunner({ binaryPath: fakeProbeCli });
		assert.equal(runner.id, "cli:claude");
		assert.equal(runner.canHandle("cli:claude"), true);
		assert.equal(runner.canHandle("cli:claude/sonnet"), true);
		assert.equal(runner.canHandle("cli:agy"), false);
		assert.equal(runner.canHandle("cpro/claude-opus-5-5"), false);

		const bare = runner.describe("cli:claude");
		assert.equal(bare.id, "cli:claude");
		assert.equal(bare.runnerId, "cli:claude");
		assert.equal(bare.family, "anthropic");
		assert.equal(bare.providerKey, "cli:claude");
		assert.equal(bare.pinnedModel, undefined);
		assert.equal(bare.contextWindow, 200_000);

		const pinned = runner.describe("cli:claude/sonnet");
		assert.equal(pinned.id, "cli:claude/sonnet");
		assert.equal(pinned.pinnedModel, "sonnet");
		assert.equal(pinned.contextWindow, 200_000);
		assert.equal(pinned.source, "static");

		const custom = runner.describe("cli:claude/claude-opus-4-6");
		assert.equal(custom.id, "cli:claude/claude-opus-4-6");
		assert.equal(custom.pinnedModel, "claude-opus-4-6");
		assert.equal(custom.contextWindow, 200_000);

		const models = await runner.listModels();
		assert.deepEqual(
			models.map((m) => m.id),
			["cli:claude/opus", "cli:claude/sonnet", "cli:claude/haiku"],
		);
		for (const m of models) {
			assert.equal(m.runnerId, "cli:claude");
			assert.equal(m.family, "anthropic");
			assert.equal(m.providerKey, "cli:claude");
			assert.equal(m.source, "static");
			assert.equal(m.contextWindow, 200_000);
		}
	});

	it("probes `claude auth status` conservatively across JSON, plain text, errors, and timeouts", async () => {
		const logPath = path.join(tmpDir, "claude-auth.log");
		const jsonReady = new ClaudeCliRunner({
			binaryPath: fakeProbeCli,
			env: { FAKE_PROBE_LOG: logPath, FAKE_PROBE_MODE: "claude-json-ready" },
		});
		const r1 = await jsonReady.checkQuota({ timeoutMs: 3000 });
		assert.equal(r1.runnerId, "cli:claude");
		assert.equal(r1.supported, false);
		assert.equal(r1.authStatus, "ready");
		assert.deepEqual(r1.windows, []);

		const logLine = JSON.parse(fs.readFileSync(logPath, "utf8").trim().split("\n")[0]);
		assert.deepEqual(logLine.argv, ["auth", "status"]);
		assert.equal(logLine.stdinBytes, 0);
		assert.equal(logLine.childEnv, "1");

		const jsonNotReady = new ClaudeCliRunner({
			binaryPath: fakeProbeCli,
			env: { FAKE_PROBE_MODE: "claude-json-not-ready" },
		});
		const r2 = await jsonNotReady.checkQuota({ timeoutMs: 3000 });
		assert.equal(r2.supported, false);
		assert.equal(r2.authStatus, "not_ready");
		assert.deepEqual(r2.windows, []);

		const textReady = new ClaudeCliRunner({
			binaryPath: fakeProbeCli,
			env: { FAKE_PROBE_MODE: "claude-text-ready" },
		});
		assert.equal((await textReady.checkQuota({ timeoutMs: 3000 })).authStatus, "ready");

		const textNotReady = new ClaudeCliRunner({
			binaryPath: fakeProbeCli,
			env: { FAKE_PROBE_MODE: "claude-text-not-ready" },
		});
		assert.equal((await textNotReady.checkQuota({ timeoutMs: 3000 })).authStatus, "not_ready");

		const secretErr = new ClaudeCliRunner({
			binaryPath: fakeProbeCli,
			env: { FAKE_PROBE_MODE: "claude-secret-error" },
		});
		const rErr = await secretErr.checkQuota({ timeoutMs: 3000 });
		assert.equal(rErr.supported, false);
		assert.equal(rErr.authStatus, "unknown");
		assert.ok(rErr.diagnostic);
		assert.equal(rErr.diagnostic.includes("sk-ant-1234567890abcdef"), false, "secret key must be redacted");

		const emptyOk = new ClaudeCliRunner({
			binaryPath: fakeProbeCli,
			env: { FAKE_PROBE_MODE: "claude-empty-ok" },
		});
		assert.equal((await emptyOk.checkQuota({ timeoutMs: 3000 })).authStatus, "unknown");

		// Timeout kills grandchild process group
		const pidFile = path.join(tmpDir, "claude-timeout-gc.pid");
		const hangRunner = new ClaudeCliRunner({
			binaryPath: fakeProbeCli,
			env: { FAKE_PROBE_MODE: "hang-with-grandchild", FAKE_PROBE_PIDFILE: pidFile },
			probeKillGraceMs: 50,
		});
		const rTimeout = await hangRunner.checkQuota({ timeoutMs: 200 });
		assert.equal(rTimeout.supported, false);
		assert.equal(rTimeout.authStatus, "unknown");
		assert.match(rTimeout.diagnostic ?? "", /timed out/i);
		if (fs.existsSync(pidFile)) {
			const gcPid = Number(fs.readFileSync(pidFile, "utf8").trim());
			assert.equal(await waitUntilDead(gcPid), true, "grandchild should be killed on claude auth status timeout");
		}
	});

	it("rejects ambiguous, negative-mention, malformed JSON, and unrecognized JSON auth outputs instead of classifying as ready", async () => {
		// Exit 0 with negative/unauthenticated plain text must return not_ready, NEVER ready
		for (const mode of [
			"claude-no-api-key-ok",
			"claude-must-be-logged-in-ok",
			"claude-logged-in-false-text-ok",
			"claude-auth-logged-in-eq-false-ok",
			"claude-authenticated-paren-false-ok",
			"claude-logged-in-paren-no-ok",
			"claude-via-oauth-false-ok",
			"claude-as-user-expired-ok",
		]) {
			const runner = new ClaudeCliRunner({
				binaryPath: fakeProbeCli,
				env: { FAKE_PROBE_MODE: mode },
			});
			const rep = await runner.checkQuota({ timeoutMs: 3000 });
			assert.equal(rep.supported, false, mode);
			assert.equal(rep.authStatus, "not_ready", `${mode} must return not_ready, got ${rep.authStatus}`);
		}

		// Exit 0 with ambiguous mentions, generic status lines, interrogative text, unrecognized parentheticals, malformed JSON, or unrecognized JSON must return unknown + diagnostic
		for (const mode of [
			"claude-ambiguous-mentions-ok",
			"claude-malformed-json-ok",
			"claude-unrecognized-json-ok",
			"claude-server-status-ready-ok",
			"claude-generic-status-ready-ok",
			"claude-ensure-logged-in-ok",
			"claude-status-authenticated-qmark-ok",
			"claude-authenticated-paren-pending-ok",
			"claude-as-user-pending-ok",
		]) {
			const runner = new ClaudeCliRunner({
				binaryPath: fakeProbeCli,
				env: { FAKE_PROBE_MODE: mode },
			});
			const rep = await runner.checkQuota({ timeoutMs: 3000 });
			assert.equal(rep.supported, false, mode);
			assert.equal(rep.authStatus, "unknown", `${mode} must return unknown, got ${rep.authStatus}`);
			assert.ok(rep.diagnostic && rep.diagnostic.length > 0, `${mode} must include sanitized diagnostic`);
		}
	});
});

describe("RunnerRegistry integration with AgyRunner & ClaudeCliRunner", () => {
	it("registers both runners cleanly, routes models, aggregates listAllModels/probeAll, and merges provider-scoped cooldowns", async () => {
		let nowMs = Date.parse("2026-12-14T14:00:00.000Z");
		const agy = new AgyRunner({
			binaryPath: fakeProbeCli,
			env: { FAKE_PROBE_MODE: "ok" },
			now: () => nowMs,
		});
		const claude = new ClaudeCliRunner({
			binaryPath: fakeProbeCli,
			env: { FAKE_PROBE_MODE: "claude-json-ready" },
			now: () => nowMs,
		});

		const registry = new RunnerRegistry({ now: () => nowMs });
		registry.register(agy).register(claude);

		assert.equal(registry.resolve("cli:agy"), agy);
		assert.equal(registry.resolve("cli:agy/claude-sonnet-4-5"), agy);
		assert.equal(registry.resolve("cli:claude"), claude);
		assert.equal(registry.resolve("cli:claude/opus"), claude);
		assert.throws(() => registry.resolve("cli:other/model"), (err: unknown) => {
			return err instanceof RunnerRegistryError && err.code === "UNCLAIMED_NAMESPACE";
		});

		const allModels = await registry.listAllModels({ timeoutMs: 3000 });
		const ids = allModels.map((m) => m.id);
		assert.ok(ids.includes("cli:agy/gemini-4-neon"));
		assert.ok(ids.includes("cli:agy/claude-sonnet-4-5"));
		assert.ok(ids.includes("cli:claude/opus"));
		assert.ok(ids.includes("cli:claude/sonnet"));
		assert.ok(ids.includes("cli:claude/haiku"));

		const reports = await registry.probeAll({ timeoutMs: 3000 });
		assert.equal(reports.length, 2);
		assert.equal(reports[0].runnerId, "cli:agy");
		assert.equal(reports[0].supported, true);
		assert.equal(reports[0].authStatus, "ready");
		assert.equal(reports[1].runnerId, "cli:claude");
		assert.equal(reports[1].supported, false);
		assert.equal(reports[1].authStatus, "ready");

		// Learned quota_paused cooldowns: claude sets whole-runner cooldown, agy sets provider-scoped cooldown
		const agyPaused = new AgyRunner({
			binaryPath: fakeProbeCli,
			env: { FAKE_PROBE_MODE: "quota-paused" },
			now: () => nowMs,
		});
		const claudePaused = new ClaudeCliRunner({
			binaryPath: fakeProbeCli,
			env: { FAKE_PROBE_MODE: "quota-paused" },
			now: () => nowMs,
		});
		const cdRegistry = new RunnerRegistry({ now: () => nowMs });
		cdRegistry.register(agyPaused).register(claudePaused);

		const resAgy = await cdRegistry.run({ cwd: tmpDir, prompt: "hi", model: "cli:agy/claude-sonnet-4-5" });
		assert.equal(resAgy.status, "quota_paused");
		const resClaude = await cdRegistry.run({ cwd: tmpDir, prompt: "hi", model: "cli:claude/sonnet" });
		assert.equal(resClaude.status, "quota_paused");

		assert.ok(cdRegistry.getCooldown("cli:agy:anthropic"));
		assert.equal(cdRegistry.getCooldown("cli:agy:google"), undefined);
		assert.ok(cdRegistry.getCooldown("cli:claude"));

		const agyReport = await cdRegistry.checkQuota("cli:agy", { timeoutMs: 3000 });
		assert.ok(agyReport.providers?.["cli:agy:anthropic"]?.cooldownUntil);
		assert.equal(agyReport.providers?.["cli:agy:google"], undefined);

		const claudeReport = await cdRegistry.checkQuota("cli:claude", { timeoutMs: 3000 });
		assert.ok(claudeReport.cooldownUntil);
	});

	it("rejects interrogative parenthesized email auth text and numeric-only agy model summary prefixes", async () => {
		const qmarkEmailCli = writeFixture(
			"fake-claude-qmark-email.mjs",
			'#!/usr/bin/env node\nconsole.log("Authenticated via OAuth (user@example.org?)");\n',
		);
		const claude = new ClaudeCliRunner({ binaryPath: qmarkEmailCli });
		const report = await claude.checkQuota({ timeoutMs: 3000 });
		assert.equal(report.authStatus, "unknown");
		assert.ok(report.diagnostic && report.diagnostic.length > 0);

		const models = parseAgyModelsOutput("5 models available\ngemini-2.5-pro Gemini 2.5 Pro\n");
		assert.deepEqual(
			models.map((m) => m.id),
			["cli:agy/gemini-2.5-pro"],
		);
	});
});

describe("AgyRunner — stream-json args, parseCliOutput(), and live telemetry streaming", () => {
	it("buildCliArgs('agy', ...) emits --output-format stream-json and claude streams with its prompt on stdin", () => {
		const agyBuild = buildCliArgs("agy", { prompt: "ship it", model: "gemini-4-neon", sessionFile: "conv-123" });
		assert.equal(agyBuild[0], "--output-format");
		assert.equal(agyBuild[1], "stream-json");
		assert.ok(agyBuild.includes("--disable-slash-commands"));
		assert.ok(agyBuild.includes("--sandbox"));
		assert.ok(agyBuild.includes("--mode") && agyBuild[agyBuild.indexOf("--mode") + 1] === "auto");
		assert.ok(agyBuild.includes("--model") && agyBuild[agyBuild.indexOf("--model") + 1] === "gemini-4-neon");
		assert.ok(agyBuild.includes("--resume") && agyBuild[agyBuild.indexOf("--resume") + 1] === "conv-123");
		assert.equal(agyBuild[agyBuild.length - 1], "--print=ship it");

		const agyRo = buildCliArgs("agy", { prompt: "review it", readOnly: true });
		assert.equal(agyRo[0], "--output-format");
		assert.equal(agyRo[1], "stream-json");
		assert.ok(agyRo.includes("--settings"));
		assert.equal(agyRo[agyRo.length - 1], "--print=review it");

		const claudeInv = buildCliInvocation("claude", { prompt: "hello" });
		assert.equal(claudeInv.args[claudeInv.args.indexOf("--output-format") + 1], "stream-json");
		assert.ok(claudeInv.args.includes("--verbose"), "claude rejects stream-json with -p unless --verbose is set");
		assert.equal(claudeInv.stdin, "hello");
		assert.throws(() => buildCliArgs("claude", { prompt: "hello" }), /requires stdin/);

		const smallAgyInv = buildCliInvocation("agy", { prompt: "ship it", model: "gemini-4-neon", sessionFile: "conv-123" });
		assert.equal(smallAgyInv.stdin, undefined);
		assert.deepEqual(smallAgyInv.args, agyBuild);
	});

	it("parseCliOutput() handles agy stream-json NDJSON, error statuses, text_delta fallback, cache_read_tokens, and legacy JSON", () => {
		const ndjson = [
			JSON.stringify({
				event: "init",
				conversation_id: "conv-uuid-1",
				init: { model: "gemini-4-neon", cwd: "/tmp", tools: ["run_command"], permission_mode: "auto" },
			}),
			JSON.stringify({
				event: "step_update",
				step_update: { conversation_id: "conv-uuid-1", step_index: 0, state: "DONE", step_type: "user_input" },
			}),
			JSON.stringify({
				event: "step_update",
				step_update: {
					conversation_id: "conv-uuid-1",
					step_index: 1,
					state: "DONE",
					step_type: "agent_response",
					duration_seconds: 3.0,
					usage: { input_tokens: 13264, output_tokens: 86, thinking_tokens: 41, cache_read_tokens: 0, total_tokens: 13350 },
				},
			}),
			JSON.stringify({
				event: "step_update",
				step_update: {
					conversation_id: "conv-uuid-1",
					step_index: 2,
					state: "ACTIVE",
					step_type: "tool",
					tool_name: "run_command",
					tool_info: { name: "run_command", parameters: { CommandLine: "echo hi" } },
				},
			}),
			JSON.stringify({
				event: "step_update",
				step_update: {
					conversation_id: "conv-uuid-1",
					step_index: 3,
					state: "ACTIVE",
					step_type: "agent_response",
					text_delta: "DO",
				},
			}),
			JSON.stringify({
				event: "result",
				result: {
					conversation_id: "conv-uuid-1",
					status: "SUCCESS",
					response: "DONE\n",
					duration_seconds: 5.91,
					num_turns: 1,
					usage: { input_tokens: 15592, output_tokens: 99, thinking_tokens: 52, cache_read_tokens: 11060, total_tokens: 15691 },
				},
			}),
		].join("\n");

		const ok = parseCliOutput(ndjson);
		assert.equal(ok.json, true);
		assert.equal(ok.isError, false);
		assert.equal(ok.errorText, undefined);
		assert.equal(ok.text, "DONE\n");
		assert.equal(ok.sessionId, "conv-uuid-1");
		assert.equal(ok.turns, 1);
		assert.equal(ok.inputTokens, 15592);
		assert.equal(ok.outputTokens, 99);
		assert.equal(ok.totalTokens, 15691);

		// When total_tokens is omitted, cache_read_tokens is added into inputTokens & totalTokens
		const cacheOnly = parseCliOutput(
			JSON.stringify({
				event: "result",
				result: {
					conversation_id: "conv-cache",
					status: "SUCCESS",
					response: "cached",
					num_turns: 2,
					usage: { input_tokens: 100, cache_read_tokens: 250, output_tokens: 30 },
				},
			}),
		);
		assert.equal(cacheOnly.json, true);
		assert.equal(cacheOnly.inputTokens, 350);
		assert.equal(cacheOnly.outputTokens, 30);
		assert.equal(cacheOnly.totalTokens, 380);
		assert.equal(cacheOnly.turns, 2);

		// Non-SUCCESS status sets isError: true with clear errorText
		const errOut = parseCliOutput(
			[
				JSON.stringify({ event: "init", conversation_id: "conv-err", init: { model: "gemini-4-neon" } }),
				JSON.stringify({
					event: "result",
					result: { conversation_id: "conv-err", status: "ERROR", error: "backend overloaded" },
				}),
			].join("\n"),
		);
		assert.equal(errOut.json, true);
		assert.equal(errOut.isError, true);
		assert.equal(errOut.errorText, "backend overloaded");
		assert.equal(errOut.sessionId, "conv-err");

		// Explicit error field is ALWAYS treated as an error even when response text is also present (and no failing status)
		const errWithText = parseCliOutput(
			JSON.stringify({
				event: "result",
				result: { conversation_id: "conv-err-text", response: "partial output", error: "429 quota exceeded" },
			}),
		);
		assert.equal(errWithText.json, true);
		assert.equal(errWithText.isError, true);
		assert.equal(errWithText.errorText, "429 quota exceeded");
		assert.equal(errWithText.text, "partial output");

		// Earlier streamError is retained as errorText fallback when a subsequent result frame lacks error details
		const streamErrFallback = parseCliOutput(
			[
				JSON.stringify({ event: "init", conversation_id: "conv-stream-err", init: { model: "gemini-4-neon" } }),
				JSON.stringify({ event: "error", conversation_id: "conv-stream-err", error: "429 rate_limit_error" }),
				JSON.stringify({ event: "result", result: { conversation_id: "conv-stream-err", status: "ERROR", response: "" } }),
			].join("\n"),
		);
		assert.equal(streamErrFallback.json, true);
		assert.equal(streamErrFallback.isError, true);
		assert.equal(streamErrFallback.errorText, "429 rate_limit_error");

		// Legacy single JSON object with both response text and explicit error field also reports isError: true
		const legacyErrWithText = parseCliOutput(JSON.stringify({ response: "partial", error: "explicit legacy error" }));
		assert.equal(legacyErrWithText.json, true);
		assert.equal(legacyErrWithText.isError, true);
		assert.equal(legacyErrWithText.errorText, "explicit legacy error");

		// Structured error object without error.message/error.type (e.g. { code: 429 } + sibling message, or {}) is ALWAYS an error
		const structuredCodeErr = parseCliOutput(
			JSON.stringify({
				event: "result",
				result: { response: "partial", error: { code: 429 }, message: "quota exceeded" },
			}),
		);
		assert.equal(structuredCodeErr.json, true);
		assert.equal(structuredCodeErr.isError, true);
		assert.match(structuredCodeErr.errorText ?? "", /429/);
		assert.match(structuredCodeErr.errorText ?? "", /quota exceeded/);

		const emptyObjErr = parseCliOutput(
			JSON.stringify({
				event: "result",
				result: { response: "partial", error: {} },
			}),
		);
		assert.equal(emptyObjErr.json, true);
		assert.equal(emptyObjErr.isError, true);
		assert.ok(emptyObjErr.errorText && emptyObjErr.errorText.length > 0);

		const nullErrOk = parseCliOutput(
			JSON.stringify({
				event: "result",
				result: { status: "SUCCESS", response: "clean", error: null },
			}),
		);
		assert.equal(nullErrOk.isError, false);
		assert.equal(nullErrOk.text, "clean");

		// Fallback text reconstruction when no result frame is emitted (even with a truncated trailing line)
		const partial = [
			JSON.stringify({ event: "init", conversation_id: "conv-partial", init: { model: "gemini-4-neon" } }),
			JSON.stringify({
				event: "step_update",
				step_update: { step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "Hello " },
			}),
			JSON.stringify({
				event: "step_update",
				step_update: {
					step_index: 1,
					state: "DONE",
					step_type: "agent_response",
					text_delta: "world",
					usage: { input_tokens: 400, output_tokens: 25, total_tokens: 425 },
				},
			}),
			'{"event":"step_update","step_update":{"truncated":true',
		].join("\n");
		const partialParsed = parseCliOutput(partial);
		assert.equal(partialParsed.json, true);
		assert.equal(partialParsed.isError, false);
		assert.equal(partialParsed.text, "Hello world");
		assert.equal(partialParsed.sessionId, "conv-partial");
		assert.equal(partialParsed.turns, 1);
		assert.equal(partialParsed.totalTokens, 425);

		// Legacy single JSON object (legacy agy & claude) still parses cleanly
		const legacyAgy = parseCliOutput(
			JSON.stringify({
				response: "legacy ok",
				conversation_id: "legacy-conv",
				stats: { inputTokens: 120, outputTokens: 45, totalTokens: 165 },
				cost: 0.004,
			}),
		);
		assert.equal(legacyAgy.json, true);
		assert.equal(legacyAgy.isError, false);
		assert.equal(legacyAgy.text, "legacy ok");
		assert.equal(legacyAgy.sessionId, "legacy-conv");
		assert.equal(legacyAgy.totalTokens, 165);
		assert.equal(legacyAgy.cost, 0.004);
	});

	it("streams live incremental telemetry before process exit, avoids step_index double-counting, handles split chunks, and preserves session on mid-stream 429", async () => {
		const fakeAgyStream = writeFixture(
			"fake-agy-stream.mjs",
			`#!/usr/bin/env node
const mode = process.env.FAKE_AGY_STREAM_MODE ?? "normal";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Drain stdin immediately (stdio: "ignore")
for await (const _ of process.stdin) {}

if (mode === "rate-limit-midstream") {
	process.stdout.write(JSON.stringify({
		event: "init",
		conversation_id: "agy-conv-rate-429",
		init: { model: "gemini-4-neon", cwd: process.cwd(), tools: ["run_command"], permission_mode: "auto" },
	}) + "\\n");
	await wait(25);
	process.stdout.write(JSON.stringify({
		event: "step_update",
		step_update: {
			conversation_id: "agy-conv-rate-429",
			step_index: 2,
			state: "ACTIVE",
			step_type: "tool",
			tool_name: "read_file",
			tool_info: { name: "read_file", parameters: { Path: "src/index.ts" } },
		},
	}) + "\\n");
	await wait(25);
	process.stderr.write("HTTP 429 Too Many Requests: quota exceeded, retry-after 60s\\n");
	process.exit(1);
}

if (mode === "delta-no-result") {
	process.stdout.write(JSON.stringify({
		event: "init",
		conversation_id: "agy-conv-fallback",
		init: { model: "gemini-4-neon" },
	}) + "\\n");
	await wait(15);
	// Split a multi-byte UTF-8 character ("世") across two raw byte chunks!
	const line = Buffer.from(
		JSON.stringify({
			event: "step_update",
			step_update: { step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "Hello 世界" },
		}) + "\\n",
		"utf8",
	);
	const splitIdx = line.indexOf(0xe4) + 1; // mid-UTF-8 sequence for "世"
	process.stdout.write(line.subarray(0, splitIdx));
	await wait(15);
	process.stdout.write(line.subarray(splitIdx));
	process.exit(0);
}

// Normal streaming run with split chunk boundaries and trailing partial line (no final LF)
const initLine = JSON.stringify({
	event: "init",
	conversation_id: "agy-stream-conv-1",
	init: { model: "gemini-4-neon", cwd: process.cwd(), tools: ["run_command"], permission_mode: "auto" },
}) + "\\n";
process.stdout.write(initLine.slice(0, 25));
await wait(20);
process.stdout.write(initLine.slice(25));
await wait(20);

process.stdout.write(JSON.stringify({
	event: "step_update",
	step_update: {
		conversation_id: "agy-stream-conv-1",
		step_index: 1,
		state: "DONE",
		step_type: "agent_response",
		duration_seconds: 1.2,
		usage: { input_tokens: 13264, output_tokens: 86, thinking_tokens: 41, cache_read_tokens: 0, total_tokens: 13350 },
	},
}) + "\\n");
await wait(20);

process.stdout.write(JSON.stringify({
	event: "step_update",
	step_update: {
		conversation_id: "agy-stream-conv-1",
		step_index: 2,
		state: "ACTIVE",
		step_type: "tool",
		tool_name: "run_command",
		tool_info: { name: "run_command", parameters: { CommandLine: "npm test" } },
	},
}) + "\\n");
await wait(25);

process.stdout.write(JSON.stringify({
	event: "step_update",
	step_update: {
		conversation_id: "agy-stream-conv-1",
		step_index: 2,
		state: "DONE",
		step_type: "tool",
		tool_name: "run_command",
		duration_seconds: 0.56,
		tool_info: { name: "run_command", parameters: { CommandLine: "npm test" }, output: "all passed" },
	},
}) + "\\n");
await wait(20);

// Multiple ACTIVE text_delta frames + DONE for the same step_index: 3
process.stdout.write(JSON.stringify({
	event: "step_update",
	step_update: {
		conversation_id: "agy-stream-conv-1",
		step_index: 3,
		state: "ACTIVE",
		step_type: "agent_response",
		text_delta: "DO",
	},
}) + "\\n");
await wait(15);
process.stdout.write(JSON.stringify({
	event: "step_update",
	step_update: {
		conversation_id: "agy-stream-conv-1",
		step_index: 3,
		state: "ACTIVE",
		step_type: "agent_response",
		text_delta: "NE\\n",
	},
}) + "\\n");
await wait(15);
process.stdout.write(JSON.stringify({
	event: "step_update",
	step_update: {
		conversation_id: "agy-stream-conv-1",
		step_index: 3,
		state: "DONE",
		step_type: "agent_response",
		usage: { input_tokens: 2328, output_tokens: 13, cache_read_tokens: 0, total_tokens: 2341 },
	},
}) + "\\n");
await wait(20);

// Emit final result WITHOUT trailing newline to verify flush-on-close
process.stdout.write(JSON.stringify({
	event: "result",
	result: {
		conversation_id: "agy-stream-conv-1",
		status: "SUCCESS",
		response: "DONE\\n",
		duration_seconds: 5.91,
		num_turns: 1,
		usage: { input_tokens: 15592, output_tokens: 99, thinking_tokens: 52, cache_read_tokens: 11060, total_tokens: 15691 },
	},
}));
`,
		);

		// 1. Live streaming run: assert incremental telemetry BEFORE child exit and no double-counting
		let exited = false;
		const events: Array<{ telemetry: RunnerTelemetry; beforeExit: boolean }> = [];
		const runner = new ExternalCliRunner({
			binaryPath: fakeAgyStream,
			env: { FAKE_AGY_STREAM_MODE: "normal" },
			onSpawn: (child) => {
				child.on("exit", () => {
					exited = true;
				});
			},
		});

		const res = await runner.run({
			cwd: tmpDir,
			model: "cli:agy/gemini-4-neon",
			prompt: "run tests",
			onTelemetry: (t) => {
				events.push({ telemetry: { ...t }, beforeExit: !exited });
			},
		});

		assert.equal(res.status, "ok", res.error);
		assert.equal(res.text, "DONE\n");
		assert.equal(res.sessionId, "agy-stream-conv-1");
		assert.equal(res.sessionFile, "agy-stream-conv-1");
		assert.equal(res.telemetry.inputTokens, 15592);
		assert.equal(res.telemetry.outputTokens, 99);
		assert.equal(res.telemetry.totalTokens, 15691);
		assert.equal(res.telemetry.turn, 1);

		const live = events.filter((e) => e.beforeExit).map((e) => e.telemetry);
		assert.ok(live.some((t) => t.activity.includes("agy initialized") && t.sessionId === "agy-stream-conv-1"), "init emitted live");
		assert.ok(
			live.some((t) => t.turn === 1 && t.totalTokens === 13350 && t.inputTokens === 13264 && t.outputTokens === 86),
			"step 1 agent_response tokens emitted live",
		);
		assert.ok(
			live.some((t) => t.toolName === "run_command" && t.activity.includes("tool #1 run_command") && t.activity.includes("npm test")),
			"tool ACTIVE emitted live with concise summary",
		);
		assert.ok(
			live.some((t) => t.toolName === undefined && t.activity === "tool #1 run_command done"),
			"tool DONE kept tool #1 without double-counting step_index 2",
		);
		const respondingEvents = live.filter((t) => t.activity === "responding...");
		assert.equal(respondingEvents.length, 1, "repeated ACTIVE text_delta frames on same step_index should be throttled to 1 emit");
		assert.equal(respondingEvents[0].turn, 2, "step 3 agent_response incremented turn to 2");
		assert.ok(
			live.some((t) => t.activity === "turn 2 done" && t.turn === 2 && t.totalTokens === 15691),
			"step 3 DONE kept turn 2 without double-counting and accumulated live tokens",
		);
		assert.equal(
			events.some((e) => e.telemetry.turn > 2),
			false,
			"turn count never double-counted past 2",
		);

		// 2. Mid-stream 429 after init -> quota_paused preserving conversation_id as sessionFile
		const rateEvents: RunnerTelemetry[] = [];
		const rateRunner = new AgyRunner({
			binaryPath: fakeAgyStream,
			env: { FAKE_AGY_STREAM_MODE: "rate-limit-midstream" },
		});
		const rateRes = await rateRunner.run({
			cwd: tmpDir,
			model: "cli:agy/gemini-4-neon",
			prompt: "do work",
			onTelemetry: (t) => rateEvents.push({ ...t }),
		});
		assert.equal(rateRes.status, "quota_paused", rateRes.error);
		assert.equal(rateRes.sessionId, "agy-conv-rate-429");
		assert.equal(rateRes.sessionFile, "agy-conv-rate-429");
		assert.ok(rateEvents.some((t) => t.toolName === "read_file" && t.activity.includes("src/index.ts")));

		// 3. Split multi-byte UTF-8 text_delta without result frame -> fallback text reconstruction
		const fallbackRunner = new AgyRunner({
			binaryPath: fakeAgyStream,
			env: { FAKE_AGY_STREAM_MODE: "delta-no-result" },
		});
		const fallbackRes = await fallbackRunner.run({
			cwd: tmpDir,
			model: "cli:agy",
			prompt: "say hi",
		});
		assert.equal(fallbackRes.status, "ok", fallbackRes.error);
		assert.equal(fallbackRes.text, "Hello 世界");
		assert.equal(fallbackRes.sessionId, "agy-conv-fallback");
		assert.equal(fallbackRes.sessionFile, "agy-conv-fallback");
	});

	it("preserves explicit errors with response text, retains reconstructed text_delta on abnormal exit, and handles oversized (>4 MiB) tool and result frames safely", async () => {
		const fakeAgyEdge = writeFixture(
			"fake-agy-stream-edge.mjs",
			`#!/usr/bin/env node
const mode = process.env.FAKE_AGY_EDGE_MODE ?? "error-with-text";
for await (const _ of process.stdin) {}

if (mode === "error-with-text") {
	process.stdout.write(JSON.stringify({
		event: "init",
		conversation_id: "agy-conv-err-text",
		init: { model: "gemini-4-neon" },
	}) + "\\n");
	process.stdout.write(JSON.stringify({
		event: "result",
		result: {
			conversation_id: "agy-conv-err-text",
			response: "partial response before limit",
			error: "429 quota exceeded",
		},
	}) + "\\n");
	process.exit(0);
}

if (mode === "nonzero-delta") {
	process.stdout.write(JSON.stringify({
		event: "init",
		conversation_id: "agy-conv-nonzero-delta",
		init: { model: "gemini-4-neon" },
	}) + "\\n");
	process.stdout.write(JSON.stringify({
		event: "step_update",
		step_update: { step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "partial " },
	}) + "\\n");
	process.stdout.write(JSON.stringify({
		event: "step_update",
		step_update: { step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "answer" },
	}) + "\\n");
	process.stderr.write("unexpected crash\\n");
	process.exit(1);
}

if (mode === "oversized-tool-then-result") {
	process.stdout.write(JSON.stringify({
		event: "init",
		conversation_id: "agy-conv-big-tool",
		init: { model: "gemini-4-neon" },
	}) + "\\n");
	process.stdout.write(JSON.stringify({
		event: "step_update",
		step_update: {
			conversation_id: "agy-conv-big-tool",
			step_index: 2,
			state: "ACTIVE",
			step_type: "tool",
			tool_name: "run_command",
			tool_info: { name: "run_command", parameters: { CommandLine: "cat huge.log" } },
		},
	}) + "\\n");
	process.stdout.write(JSON.stringify({
		event: "step_update",
		step_update: {
			conversation_id: "agy-conv-big-tool",
			step_index: 2,
			state: "DONE",
			step_type: "tool",
			tool_name: "run_command",
			tool_info: { name: "run_command", output: "A".repeat(5 * 1024 * 1024) },
		},
	}) + "\\n");
	process.stdout.write(JSON.stringify({
		event: "result",
		result: {
			conversation_id: "agy-conv-big-tool",
			status: "SUCCESS",
			response: "AFTER_BIG_TOOL\\n",
			num_turns: 1,
			usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
		},
	}) + "\\n");
	process.stdout.end();
} else if (mode === "oversized-result-ok") {
	process.stdout.write(JSON.stringify({
		event: "init",
		conversation_id: "agy-conv-big-res-ok",
		init: { model: "gemini-4-neon" },
	}) + "\\n");
	process.stdout.write(JSON.stringify({
		event: "result",
		result: {
			conversation_id: "agy-conv-big-res-ok",
			status: "SUCCESS",
			response: "X".repeat(5 * 1024 * 1024),
			num_turns: 1,
			usage: { input_tokens: 500, output_tokens: 50, total_tokens: 550 },
		},
	}) + "\\n");
	process.stdout.end();
} else if (mode === "oversized-result-error") {
	process.stdout.write(JSON.stringify({
		event: "init",
		conversation_id: "agy-conv-big-res-err",
		init: { model: "gemini-4-neon" },
	}) + "\\n");
	process.stdout.write(JSON.stringify({
		event: "result",
		result: {
			conversation_id: "agy-conv-big-res-err",
			status: "ERROR",
			response: "Y".repeat(5 * 1024 * 1024),
			error: "429 quota exceeded on big result",
		},
	}) + "\\n");
	process.stdout.end();
} else if (mode === "structured-code-error") {
	process.stdout.write(JSON.stringify({
		event: "init",
		conversation_id: "agy-conv-struct-429",
		init: { model: "gemini-4-neon" },
	}) + "\\n");
	process.stdout.write(JSON.stringify({
		event: "result",
		result: {
			conversation_id: "agy-conv-struct-429",
			response: "partial",
			error: { code: 429 },
			message: "quota exceeded",
		},
	}) + "\\n");
	process.stdout.end();
} else if (mode === "oversized-corrupt-terminal") {
	process.stdout.write(JSON.stringify({
		event: "init",
		conversation_id: "agy-conv-big-corrupt",
		init: { model: "gemini-4-neon" },
	}) + "\\n");
	process.stdout.write('{"event":"result","result":{"response":"' + "Z".repeat(5 * 1024 * 1024));
	process.stdout.end();
}
`,
		);

		// 1. Explicit error field with accompanying response text -> quota_paused + text preserved
		const errWithTextRes = await new AgyRunner({
			binaryPath: fakeAgyEdge,
			env: { FAKE_AGY_EDGE_MODE: "error-with-text" },
		}).run({ cwd: tmpDir, model: "cli:agy", prompt: "test" });
		assert.equal(errWithTextRes.status, "quota_paused");
		assert.equal(errWithTextRes.text, "partial response before limit");
		assert.equal(errWithTextRes.sessionId, "agy-conv-err-text");

		// 2. Non-zero exit after text_delta -> error status + reconstructed fallback text + session preserved
		const nonzeroDeltaRes = await new AgyRunner({
			binaryPath: fakeAgyEdge,
			env: { FAKE_AGY_EDGE_MODE: "nonzero-delta" },
		}).run({ cwd: tmpDir, model: "cli:agy", prompt: "test" });
		assert.equal(nonzeroDeltaRes.status, "error");
		assert.equal(nonzeroDeltaRes.exitCode, 1);
		assert.equal(nonzeroDeltaRes.text, "partial answer");
		assert.equal(nonzeroDeltaRes.sessionId, "agy-conv-nonzero-delta");
		assert.equal(nonzeroDeltaRes.sessionFile, "agy-conv-nonzero-delta");

		// 3. Oversized (> 4 MiB) tool output followed by a valid result -> succeeds cleanly with live tool telemetry
		const bigToolEvents: RunnerTelemetry[] = [];
		const bigToolRes = await new AgyRunner({
			binaryPath: fakeAgyEdge,
			env: { FAKE_AGY_EDGE_MODE: "oversized-tool-then-result" },
		}).run({
			cwd: tmpDir,
			model: "cli:agy",
			prompt: "test",
			onTelemetry: (t) => bigToolEvents.push({ ...t }),
		});
		assert.equal(bigToolRes.status, "ok", bigToolRes.error);
		assert.equal(bigToolRes.text, "AFTER_BIG_TOOL\n");
		assert.equal(bigToolRes.sessionId, "agy-conv-big-tool");
		assert.ok(bigToolEvents.some((t) => t.toolName === "run_command" && t.activity.includes("cat huge.log")));

		// 4. Oversized (> 4 MiB, < STDOUT_CAP) SUCCESS result -> recovered from retained stdout
		const bigOkRes = await new AgyRunner({
			binaryPath: fakeAgyEdge,
			env: { FAKE_AGY_EDGE_MODE: "oversized-result-ok" },
		}).run({ cwd: tmpDir, model: "cli:agy", prompt: "test" });
		assert.equal(bigOkRes.status, "ok", bigOkRes.error);
		assert.equal(bigOkRes.text.length, 5 * 1024 * 1024);
		assert.equal(bigOkRes.sessionId, "agy-conv-big-res-ok");
		assert.equal(bigOkRes.telemetry.totalTokens, 550);

		// 5. Oversized (> 4 MiB, < STDOUT_CAP) ERROR result -> recovered as quota_paused (never silently ok!)
		const bigErrRes = await new AgyRunner({
			binaryPath: fakeAgyEdge,
			env: { FAKE_AGY_EDGE_MODE: "oversized-result-error" },
		}).run({ cwd: tmpDir, model: "cli:agy", prompt: "test" });
		assert.equal(bigErrRes.status, "quota_paused");
		assert.match(bigErrRes.error ?? "", /quota/i);
		assert.equal(bigErrRes.sessionId, "agy-conv-big-res-err");

		// 6. Structured error object ({ code: 429 } + sibling message) on exit 0 -> quota_paused + session preserved
		const struct429Res = await new AgyRunner({
			binaryPath: fakeAgyEdge,
			env: { FAKE_AGY_EDGE_MODE: "structured-code-error" },
		}).run({ cwd: tmpDir, model: "cli:agy", prompt: "test" });
		assert.equal(struct429Res.status, "quota_paused");
		assert.match(struct429Res.error ?? "", /429|quota/i);
		assert.equal(struct429Res.text, "partial");
		assert.equal(struct429Res.sessionId, "agy-conv-struct-429");

		// 7. Oversized unrecoverable/corrupt terminal frame on exit 0 -> fails closed (never silently ok!)
		const bigCorruptRes = await new AgyRunner({
			binaryPath: fakeAgyEdge,
			env: { FAKE_AGY_EDGE_MODE: "oversized-corrupt-terminal" },
		}).run({ cwd: tmpDir, model: "cli:agy", prompt: "test" });
		assert.equal(bigCorruptRes.status, "error");
		assert.match(bigCorruptRes.error ?? "", /oversized frame/i);
		assert.equal(bigCorruptRes.sessionId, "agy-conv-big-corrupt");
	});
});
