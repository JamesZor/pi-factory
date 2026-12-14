import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import {
	DEFAULT_PI_PROVIDERS,
	PiRpcRunner,
	derivePiModelFamily,
	normalizeProbeTimeoutMs,
	parsePiListModelsOutput,
	parseTokenCount,
	stripThinkingSuffix,
} from "../extensions/pi-factory/runners/pi-rpc.ts";
import { DEFAULT_PROBE_TIMEOUT_MS, RunnerRegistry, RunnerRegistryError } from "../extensions/pi-factory/runners/registry.ts";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-factory-pi-probes-"));
after(() => {
	fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function writeFakePi(name: string, body: string): string {
	const file = path.join(tmpRoot, `${name}.mjs`);
	fs.writeFileSync(file, body, { mode: 0o755 });
	return file;
}

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
	} catch {
		return false;
	}
	// On Linux PID namespaces where PID 1 does not immediately reap reparented zombies,
	// `kill(pid, 0)` succeeds for a dead zombie ("Z") process.
	try {
		const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
		const rparen = stat.lastIndexOf(")");
		if (rparen > 0) {
			const state = stat.slice(rparen + 2, rparen + 3);
			if (state === "Z" || state === "X") return false;
		}
	} catch {
		// /proc unavailable or process already gone
	}
	return true;
}

async function waitUntilDead(pid: number, maxMs = 2000): Promise<boolean> {
	const deadline = Date.now() + maxMs;
	while (Date.now() < deadline) {
		if (!isPidAlive(pid)) return true;
		await new Promise((r) => setTimeout(r, 40));
	}
	return !isPidAlive(pid);
}

describe("PiRpcRunner — RegisteredRunner metadata & canHandle", () => {
	it("rejects reserved namespaces (cli:*, api:*, local:*) and accepts standard or empty refs", () => {
		const runner = new PiRpcRunner({ piBin: "/nonexistent/pi" });
		assert.equal(runner.id, "pi");

		assert.equal(runner.canHandle("cli:claude"), false);
		assert.equal(runner.canHandle("cli:claude/sonnet"), false);
		assert.equal(runner.canHandle("cli:agy"), false);
		assert.equal(runner.canHandle("cli:agy/gemini-4-neon"), false);
		assert.equal(runner.canHandle("CLI:agy/gemini-4-neon"), false);
		assert.equal(runner.canHandle("api:openai/gpt-5"), false);
		assert.equal(runner.canHandle("API:anthropic/claude"), false);
		assert.equal(runner.canHandle("local:ollama/llama3"), false);
		assert.equal(runner.canHandle("LOCAL:vllm/qwen"), false);

		assert.equal(runner.canHandle("cpro/claude-opus-5-5"), true);
		assert.equal(runner.canHandle("cpro/claude-opus-5-5:high"), true);
		assert.equal(runner.canHandle("openai-codex/gpt-6.2-sol"), true);
		assert.equal(runner.canHandle("google-ai-ultra/gemini-4-neon"), true);
		assert.equal(runner.canHandle(""), true);
		assert.equal(runner.canHandle("   "), true);
	});

	it("synchronously describes models, strips :thinking suffixes, and derives family and providerKey", () => {
		const runner = new PiRpcRunner({ piBin: "/nonexistent/pi" });

		const cpro = runner.describe("cpro/claude-opus-5-5:high");
		assert.deepEqual(cpro, {
			id: "cpro/claude-opus-5-5",
			runnerId: "pi",
			family: "anthropic",
			providerKey: "cpro",
			source: "inferred",
		});

		const codex = runner.describe("OpenAI-Codex/gpt-6.2-sol:medium");
		assert.deepEqual(codex, {
			id: "OpenAI-Codex/gpt-6.2-sol",
			runnerId: "pi",
			family: "openai",
			providerKey: "openai-codex",
			source: "inferred",
		});

		const gemini = runner.describe("google-ai-ultra/gemini-4-neon:xhigh");
		assert.deepEqual(gemini, {
			id: "google-ai-ultra/gemini-4-neon",
			runnerId: "pi",
			family: "google",
			providerKey: "google-ai-ultra",
			source: "inferred",
		});

		// Non-thinking colons (e.g. ollama model tags) are preserved.
		const ollama = runner.describe("ollama/llama3:8b");
		assert.deepEqual(ollama, {
			id: "ollama/llama3:8b",
			runnerId: "pi",
			family: "unknown",
			providerKey: "ollama",
			source: "inferred",
		});

		const empty = runner.describe("");
		assert.deepEqual(empty, {
			id: "pi/default",
			runnerId: "pi",
			family: "unknown",
			providerKey: "pi",
			source: "inferred",
		});

		assert.deepEqual(stripThinkingSuffix("cpro/claude-opus-5-5:max"), { base: "cpro/claude-opus-5-5", thinking: "max" });
		assert.deepEqual(stripThinkingSuffix("ollama/llama3:8b"), { base: "ollama/llama3:8b" });
		assert.equal(derivePiModelFamily("openrouter", "anthropic-sonnet-4"), "anthropic");
		assert.equal(derivePiModelFamily("custom", "o3-mini"), "openai");
		assert.equal(derivePiModelFamily("custom", "gemini-2.5-pro"), "google");
		assert.equal(derivePiModelFamily("custom", "mistral-large"), "unknown");
	});
});

describe("PiRpcRunner — listModels() probe and table parsing", () => {
	it("parses pi --list-models table output including K/M units and yes/no booleans", () => {
		const sample = [
			"\x1b[1mprovider          model                    context  max-out  thinking  images\x1b[0m",
			"-------------------------------------------------------------------------------",
			"cpro              claude-opus-5-5          1M       32K      yes       yes",
			"openai-codex      gpt-6.2-sol              272K     128K     yes       no",
			"google-ai-ultra   gemini-4-neon            1M       65.5K    yes       yes",
			"ollama            llama3:8b                8192     4096     no        no",
		].join("\n");

		const models = parsePiListModelsOutput(sample);
		assert.equal(models.length, 4);

		assert.deepEqual(models[0], {
			id: "cpro/claude-opus-5-5",
			runnerId: "pi",
			family: "anthropic",
			providerKey: "cpro",
			contextWindow: 1_000_000,
			maxOutputTokens: 32_000,
			thinking: true,
			images: true,
			source: "discovered",
		});

		assert.deepEqual(models[1], {
			id: "openai-codex/gpt-6.2-sol",
			runnerId: "pi",
			family: "openai",
			providerKey: "openai-codex",
			contextWindow: 272_000,
			maxOutputTokens: 128_000,
			thinking: true,
			images: false,
			source: "discovered",
		});

		assert.deepEqual(models[2], {
			id: "google-ai-ultra/gemini-4-neon",
			runnerId: "pi",
			family: "google",
			providerKey: "google-ai-ultra",
			contextWindow: 1_000_000,
			maxOutputTokens: 65_500,
			thinking: true,
			images: true,
			source: "discovered",
		});

		assert.deepEqual(models[3], {
			id: "ollama/llama3:8b",
			runnerId: "pi",
			family: "unknown",
			providerKey: "ollama",
			contextWindow: 8192,
			maxOutputTokens: 4096,
			thinking: false,
			images: false,
			source: "discovered",
		});

		assert.equal(parseTokenCount("272K"), 272_000);
		assert.equal(parseTokenCount("1M"), 1_000_000);
		assert.equal(parseTokenCount("1.5M"), 1_500_000);
		assert.equal(parseTokenCount("200,000"), 200_000);
		assert.equal(parseTokenCount("-"), undefined);
	});

	it("rejects empty Pi catalog prose and non-tabular lines instead of fabricating models", async () => {
		assert.deepEqual(parsePiListModelsOutput("No models available. Set an API key or run /login.\n"), []);
		assert.deepEqual(
			parsePiListModelsOutput(
				[
					"No models available.",
					"Run `pi auth login` to authenticate a provider.",
					"Warning: cached catalog is empty",
					"foo bar",
					"foo bar notanumber 32K yes yes",
				].join("\n"),
			),
			[],
		);

		const emptyCatalogPi = writeFakePi(
			"fake-pi-list-empty",
			`#!/usr/bin/env node
process.stdout.write("No models available. Set an API key or run /login.\\n");
process.exit(0);
`,
		);
		const runner = new PiRpcRunner({ piBin: emptyCatalogPi });
		assert.deepEqual(await runner.listModels(), []);
	});

	it("spawns pi --list-models with PI_FACTORY_CHILD=1 and enriches subsequent describe() calls", async () => {
		const fakePi = writeFakePi(
			"fake-pi-list",
			`#!/usr/bin/env node
const args = process.argv.slice(2);
if (process.env.PI_FACTORY_CHILD !== "1") {
  process.stderr.write("missing PI_FACTORY_CHILD");
  process.exit(2);
}
if (args.length !== 1 || args[0] !== "--list-models") {
  process.stderr.write("unexpected args: " + JSON.stringify(args));
  process.exit(3);
}
process.stdout.write([
  "provider          model                    context  max-out  thinking  images",
  "cpro              claude-opus-5-5          1M       32K      yes       yes",
  "openai-codex      gpt-6.2-sol              272K     128K     yes       no",
].join("\\n") + "\\n");
`,
		);

		const runner = new PiRpcRunner({ piBin: fakePi });
		const models = await runner.listModels();
		assert.equal(models.length, 2);
		assert.equal(models[0].id, "cpro/claude-opus-5-5");
		assert.equal(models[0].contextWindow, 1_000_000);
		assert.equal(models[0].source, "discovered");

		// Synchronous describe() now returns discovered metadata even when called with :high suffix.
		const enriched = runner.describe("cpro/claude-opus-5-5:high");
		assert.equal(enriched.source, "discovered");
		assert.equal(enriched.contextWindow, 1_000_000);
		assert.equal(enriched.maxOutputTokens, 32_000);
		assert.equal(enriched.thinking, true);
		assert.equal(enriched.images, true);
	});

	it("fails open to [] on non-zero exit, missing binary, timeout (killing process group), and abort", async () => {
		const failingPi = writeFakePi("fake-pi-list-fail", `#!/usr/bin/env node\nprocess.exit(1);\n`);
		assert.deepEqual(await new PiRpcRunner({ piBin: failingPi }).listModels(), []);

		assert.deepEqual(await new PiRpcRunner({ piBin: path.join(tmpRoot, "does-not-exist-pi") }).listModels(), []);

		// Timeout with detached grandchild verification
		const pidFile = path.join(tmpRoot, "list-grandchild.pid");
		const hangingPi = writeFakePi(
			"fake-pi-list-hang",
			`#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
setInterval(() => {}, 1000);
`,
		);
		const runner = new PiRpcRunner({ piBin: hangingPi });
		const res = await runner.listModels({ timeoutMs: 250 });
		assert.deepEqual(res, []);
		if (fs.existsSync(pidFile)) {
			const gpid = Number(fs.readFileSync(pidFile, "utf8").trim());
			assert.equal(await waitUntilDead(gpid, 2000), true, "grandchild process should be reaped on timeout");
		}

		// Pre-aborted signal
		const ac = new AbortController();
		ac.abort();
		assert.deepEqual(await runner.listModels({ signal: ac.signal }), []);
	});
});

describe("PiRpcRunner — checkQuota() via pi auth check --provider <p> --json", () => {
	it("probes multi-provider auth readiness, never passes --credentials, and handles ready / not_ready / invalid", async () => {
		const logFile = path.join(tmpRoot, "auth-check-args.jsonl");
		const fakePi = writeFakePi(
			"fake-pi-auth-multi",
			`#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args, childEnv: process.env.PI_FACTORY_CHILD }) + "\\n");
if (args.includes("--credentials")) {
  process.stderr.write("FORBIDDEN --credentials flag");
  process.exit(99);
}
if (args[0] !== "auth" || args[1] !== "check" || args[2] !== "--provider" || args[4] !== "--json") {
  process.stderr.write("unexpected args: " + JSON.stringify(args));
  process.exit(2);
}
const provider = args[3];
if (provider === "cpro") {
  process.stdout.write(JSON.stringify({ status: "ready", provider: "cpro", detail: "OAuth token valid" }) + "\\n");
  process.exit(0);
}
if (provider === "openai-codex") {
  process.stdout.write(JSON.stringify({ status: "not_ready", provider: "openai-codex", reason: "No credentials configured" }) + "\\n");
  process.exit(1);
}
if (provider === "google-ai-ultra") {
  process.stdout.write(JSON.stringify({ status: "invalid", provider: "google-ai-ultra", message: "OAuth token expired after 7d (Bearer superSecretToken12345)" }) + "\\n");
  process.exit(1);
}
process.stdout.write(JSON.stringify({ status: "unknown", provider }) + "\\n");
`,
		);

		const runner = new PiRpcRunner({ piBin: fakePi });
		const report = await runner.checkQuota();

		assert.equal(report.runnerId, "pi");
		assert.equal(report.supported, false);
		assert.deepEqual(report.windows, []);
		assert.equal(report.authStatus, "ready");
		assert.ok(report.checkedAt);
		assert.ok(report.providers);

		assert.equal(report.providers.cpro.authStatus, "ready");
		assert.equal(report.providers.cpro.detail, "OAuth token valid");
		assert.equal(report.providers["openai-codex"].authStatus, "not_ready");
		assert.equal(report.providers["openai-codex"].detail, "No credentials configured");
		assert.equal(report.providers["google-ai-ultra"].authStatus, "invalid");
		assert.ok(report.providers["google-ai-ultra"].detail?.includes("[REDACTED]"));
		assert.equal(report.providers["google-ai-ultra"].detail?.includes("superSecretToken12345"), false);

		assert.ok(report.diagnostic);
		assert.equal(report.diagnostic.includes("superSecretToken12345"), false);

		// Verify exact CLI invocations and env
		const calls = fs
			.readFileSync(logFile, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as { args: string[]; childEnv: string });
		assert.equal(calls.length, DEFAULT_PI_PROVIDERS.length);
		for (const c of calls) {
			assert.equal(c.childEnv, "1");
			assert.equal(c.args.includes("--credentials"), false);
		}
	});

	it("probes only the targeted provider for provider/model[:thinking] and bare provider targets", async () => {
		const fakePi = writeFakePi(
			"fake-pi-auth-target",
			`#!/usr/bin/env node
const provider = process.argv[5];
if (provider === "google-ai-ultra") {
  process.stdout.write(JSON.stringify({ status: "invalid", provider, reason: "7-day OAuth expired" }) + "\\n");
  process.exit(1);
}
if (provider === "openai-codex") {
  process.stdout.write(JSON.stringify({ status: "not_ready", provider, reason: "Not logged in" }) + "\\n");
  process.exit(1);
}
process.stdout.write(JSON.stringify({ status: "ready", provider }) + "\\n");
`,
		);

		const runner = new PiRpcRunner({ piBin: fakePi });

		const r1 = await runner.checkQuota({ target: "google-ai-ultra/gemini-4-neon:high" });
		assert.equal(r1.authStatus, "invalid");
		assert.deepEqual(Object.keys(r1.providers ?? {}), ["google-ai-ultra"]);
		assert.equal(r1.providers?.["google-ai-ultra"].authStatus, "invalid");

		const r2 = await runner.checkQuota({ target: "openai-codex" });
		assert.equal(r2.authStatus, "not_ready");
		assert.deepEqual(Object.keys(r2.providers ?? {}), ["openai-codex"]);
		assert.equal(r2.providers?.["openai-codex"].authStatus, "not_ready");
	});

	it("implements Pi's documented exit-code fallback (0=ready, 1=not_ready, 2=invalid, other/crash=unknown)", async () => {
		const fakePi = writeFakePi(
			"fake-pi-auth-fallback",
			`#!/usr/bin/env node
const provider = process.argv[5];
if (provider === "code0-empty") {
  process.exit(0);
}
if (provider === "code0-text") {
  process.stdout.write("ready\\n");
  process.exit(0);
}
if (provider === "code1-empty") {
  process.exit(1);
}
if (provider === "code2-empty") {
  process.exit(2);
}
if (provider === "code2-secret") {
  process.stderr.write("Error 401: token expired sk-secretkey1234567890\\n");
  process.exit(2);
}
if (provider === "code1-crash") {
  process.stderr.write("Unknown command: auth\\n");
  process.exit(1);
}
if (provider === "code127") {
  process.exit(127);
}
process.exit(3);
`,
		);

		const runner = new PiRpcRunner({
			piBin: fakePi,
			providers: ["code1-empty", "code2-empty"],
		});

		// All three documented codes with empty stderr/stdout (and non-empty plain-text 'ready' on code 0)
		const r0Empty = await runner.checkQuota({ target: "code0-empty" });
		assert.equal(r0Empty.authStatus, "ready");
		assert.equal(r0Empty.providers?.["code0-empty"].authStatus, "ready");
		assert.equal(r0Empty.diagnostic, undefined);

		const r0Text = await runner.checkQuota({ target: "code0-text" });
		assert.equal(r0Text.authStatus, "ready");
		assert.equal(r0Text.providers?.["code0-text"].authStatus, "ready");
		assert.equal(r0Text.providers?.["code0-text"].detail, "ready");
		assert.equal(r0Text.diagnostic, undefined);

		const r1Empty = await runner.checkQuota({ target: "code1-empty" });
		assert.equal(r1Empty.authStatus, "not_ready");
		assert.equal(r1Empty.providers?.["code1-empty"].authStatus, "not_ready");

		const r2Empty = await runner.checkQuota({ target: "code2-empty" });
		assert.equal(r2Empty.authStatus, "invalid");
		assert.equal(r2Empty.providers?.["code2-empty"].authStatus, "invalid");

		const r2Secret = await runner.checkQuota({ target: "code2-secret" });
		assert.equal(r2Secret.authStatus, "invalid");
		assert.equal(r2Secret.providers?.["code2-secret"].detail?.includes("sk-secretkey1234567890"), false);

		// Multi-provider using PiRpcRunnerOptions.providers
		const multi = await runner.checkQuota();
		assert.equal(multi.authStatus, "invalid");
		assert.equal(multi.providers?.["code1-empty"].authStatus, "not_ready");
		assert.equal(multi.providers?.["code2-empty"].authStatus, "invalid");

		// Genuine subprocess failures remain "unknown"
		const rCrash = await runner.checkQuota({ target: "code1-crash" });
		assert.equal(rCrash.authStatus, "unknown");
		assert.equal(rCrash.providers?.["code1-crash"].authStatus, "unknown");

		const r127 = await runner.checkQuota({ target: "code127" });
		assert.equal(r127.authStatus, "unknown");

		const r3 = await runner.checkQuota({ target: "code3" });
		assert.equal(r3.authStatus, "unknown");
	});

	it("enforces a hard timeout bound even with retained inherited pipes or nonpositive/nonfinite timeouts", async () => {
		assert.equal(normalizeProbeTimeoutMs(0), DEFAULT_PROBE_TIMEOUT_MS);
		assert.equal(normalizeProbeTimeoutMs(-50), DEFAULT_PROBE_TIMEOUT_MS);
		assert.equal(normalizeProbeTimeoutMs(Number.NaN), DEFAULT_PROBE_TIMEOUT_MS);
		assert.equal(normalizeProbeTimeoutMs(Number.POSITIVE_INFINITY), DEFAULT_PROBE_TIMEOUT_MS);
		assert.equal(normalizeProbeTimeoutMs(0, 200), 200);
		assert.equal(normalizeProbeTimeoutMs(Number.NaN, 200), 200);
		assert.equal(normalizeProbeTimeoutMs(150, 200), 150);

		// Spawn a detached descendant OUTSIDE the child's process group that retains inherited stdout/stderr.
		// Even after the child exits/is killed, `close` would never fire without tearing down local pipes.
		const holderPidFile = path.join(tmpRoot, "pipe-holder.pid");
		const retainedPipePi = writeFakePi(
			"fake-pi-retained-pipe",
			`#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  detached: true,
  stdio: ["ignore", 1, 2],
});
fs.writeFileSync(${JSON.stringify(holderPidFile)}, String(holder.pid));
holder.unref();
process.exit(0);
`,
		);

		const killHolder = () => {
			if (!fs.existsSync(holderPidFile)) return;
			const pid = Number(fs.readFileSync(holderPidFile, "utf8").trim());
			if (Number.isFinite(pid) && pid > 0) {
				try {
					process.kill(-pid, "SIGKILL");
				} catch {
					try {
						process.kill(pid, "SIGKILL");
					} catch {
						// already gone
					}
				}
			}
			fs.rmSync(holderPidFile, { force: true });
		};

		try {
			const runner = new PiRpcRunner({ piBin: retainedPipePi, providers: ["cpro"], defaultProbeTimeoutMs: 200 });

			const t0 = Date.now();
			const models = await runner.listModels({ timeoutMs: 200 });
			const dtModels = Date.now() - t0;
			assert.deepEqual(models, []);
			assert.ok(dtModels < 1500, `listModels with retained pipe must finish within hard bound, took ${dtModels}ms`);
			killHolder();

			const t1 = Date.now();
			const quota = await runner.checkQuota({ timeoutMs: 0 }); // nonpositive falls back to defaultProbeTimeoutMs=200
			const dtQuota = Date.now() - t1;
			assert.equal(quota.authStatus, "unknown");
			assert.ok(quota.diagnostic?.includes("timed out"));
			assert.ok(dtQuota < 1500, `checkQuota with retained pipe and timeoutMs=0 must finish within hard bound, took ${dtQuota}ms`);
		} finally {
			killHolder();
		}
	});

	it("fails open to authStatus: 'unknown' on timeout (reaping process group), abort, or unsafe provider flag", async () => {
		const pidFile = path.join(tmpRoot, "auth-grandchild.pid");
		const hangingPi = writeFakePi(
			"fake-pi-auth-hang",
			`#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
setInterval(() => {}, 1000);
`,
		);

		const runner = new PiRpcRunner({ piBin: hangingPi, providers: ["cpro"] });
		const report = await runner.checkQuota({ timeoutMs: 250 });
		assert.equal(report.supported, false);
		assert.equal(report.authStatus, "unknown");
		assert.equal(report.providers?.cpro.authStatus, "unknown");
		assert.ok(report.diagnostic?.includes("timed out"));
		if (fs.existsSync(pidFile)) {
			const gpid = Number(fs.readFileSync(pidFile, "utf8").trim());
			assert.equal(await waitUntilDead(gpid, 2000), true, "auth check grandchild process should be reaped on timeout");
		}

		// Pre-aborted signal
		const ac = new AbortController();
		ac.abort();
		const aborted = await runner.checkQuota({ signal: ac.signal });
		assert.equal(aborted.authStatus, "unknown");

		// Unsafe leading-dash provider target
		const unsafe = await runner.checkQuota({ target: "--credentials" });
		assert.equal(unsafe.authStatus, "unknown");
		assert.ok(unsafe.diagnostic?.includes("Invalid provider"));
	});
});

describe("PiRpcRunner — RunnerRegistry integration & provider-scoped cooldown preservation", () => {
	it("integrates with RunnerRegistry and never lets authStatus==='ready' erase an active quota_paused cooldown", async () => {
		const fakePi = writeFakePi(
			"fake-pi-combined",
			`#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "--list-models") {
  process.stdout.write([
    "provider          model              context  max-out  thinking  images",
    "cpro              claude-opus-5-5    1M       32K      yes       yes",
    "openai-codex      gpt-6.2-sol        272K     128K     yes       no",
  ].join("\\n") + "\\n");
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "check") {
  const provider = args[3];
  process.stdout.write(JSON.stringify({ status: "ready", provider }) + "\\n");
  process.exit(0);
}
if (args[0] === "--mode" && args[1] === "rpc") {
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf("\\n")) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.type === "get_state") {
        process.stdout.write(JSON.stringify({ type: "response", id: msg.id, command: "get_state", success: true, data: { sessionId: "s-1" } }) + "\\n");
      } else if (msg.type === "prompt") {
        process.stdout.write(JSON.stringify({ type: "response", id: msg.id, command: "prompt", success: true, data: {} }) + "\\n");
        process.stdout.write(JSON.stringify({
          type: "message_end",
          message: { role: "assistant", stopReason: "error", errorMessage: "429 rate_limit exceeded; retry-after: 120s" },
        }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n");
      }
    }
  });
}
`,
		);

		let nowMs = Date.parse("2026-12-14T12:00:00.000Z");
		const piRunner = new PiRpcRunner({
			piBin: fakePi,
			providers: ["cpro", "openai-codex"],
		});
		const registry = new RunnerRegistry({ now: () => nowMs });
		registry.register(piRunner);

		// Routing & reserved namespace fail-closed
		assert.equal(registry.resolve("cpro/claude-opus-5-5"), piRunner);
		assert.equal(registry.resolve(undefined), piRunner);
		assert.throws(
			() => registry.resolve("cli:claude/sonnet"),
			(err: unknown) => err instanceof RunnerRegistryError && err.code === "UNCLAIMED_NAMESPACE",
		);

		// Model discovery via RunnerRegistry
		const allModels = await registry.listAllModels();
		assert.equal(allModels.length, 2);
		assert.equal(allModels[0].id, "cpro/claude-opus-5-5");

		// Trigger a quota_paused run on cpro/claude-opus-5-5
		const runRes = await registry.run({
			cwd: tmpRoot,
			prompt: "hello",
			model: "cpro/claude-opus-5-5",
		});
		assert.equal(runRes.status, "quota_paused");
		const cd = registry.getCooldown("pi:cpro");
		assert.ok(cd, "expected active cooldown for pi:cpro");
		assert.equal(cd.untilIso, "2026-12-14T12:02:00.000Z");

		// Now probe checkQuota("pi") — fake pi reports authStatus: "ready" for both providers.
		// Active cooldown on cpro MUST remain intact, while openai-codex stays unaffected.
		const quota = await registry.checkQuota("pi", { forceRefresh: true });
		assert.equal(quota.supported, false);
		assert.equal(quota.authStatus, "ready");
		assert.equal(quota.providers?.cpro.authStatus, "ready");
		assert.equal(quota.providers?.cpro.cooldownUntil, "2026-12-14T12:02:00.000Z");
		assert.equal(quota.providers?.["openai-codex"].authStatus, "ready");
		assert.equal(quota.providers?.["openai-codex"].cooldownUntil, undefined);

		// Targeted probe on cpro also surfaces top-level cooldownUntil while preserving authStatus: "ready"
		const targeted = await registry.checkQuota("pi", { target: "cpro/claude-opus-5-5", forceRefresh: true });
		assert.equal(targeted.authStatus, "ready");
		assert.equal(targeted.cooldownUntil, "2026-12-14T12:02:00.000Z");
		assert.equal(targeted.providers?.cpro.cooldownUntil, "2026-12-14T12:02:00.000Z");

		// Cooldown expires after advancing clock past 120s
		nowMs += 121_000;
		const afterExpiry = await registry.checkQuota("pi", { forceRefresh: true });
		assert.equal(afterExpiry.providers?.cpro.cooldownUntil, undefined);
	});
});
