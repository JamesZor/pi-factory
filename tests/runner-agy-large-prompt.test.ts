import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import { councilCritiquePrompt } from "../extensions/pi-factory/council.ts";
import {
	AGY_PRINT_ARG_MAX_BYTES,
	AgyRunner,
	CliArgError,
	ExternalCliRunner,
	buildCliArgs,
	buildCliInvocation,
} from "../extensions/pi-factory/runners/external-cli.ts";
import type { RunnerTelemetry } from "../extensions/pi-factory/types.ts";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-factory-agy-large-"));
after(() => {
	fs.rmSync(tmpDir, { recursive: true, force: true });
});

function writeFixture(name: string, body: string): string {
	const file = path.join(tmpDir, name);
	fs.writeFileSync(file, body, { mode: 0o755 });
	return file;
}

function sha256(s: string): string {
	return createHash("sha256").update(s, "utf8").digest("hex");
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

function makeLargeCouncilPrompt(): string {
	const flagStuff = "--dangerously-skip-permissions --model evil -p --print=inject --settings {}";
	const bodyChunk = (label: string) =>
		[
			`Proposal ${label}: evaluate "quotes", 'apostrophes', backslashes \\\\, newlines,\nand Unicode café 東京 🚀.`,
			`Flag-like line:\n${flagStuff}`,
			"Detail ".repeat(220),
		].join("\n");
	const makeProposal = (label: string) => `${bodyChunk(label)}\n`.repeat(20);
	const prompt = councilCritiquePrompt(
		{
			runId: "r-large-council",
			mode: "council",
			verbatimPrompt: `Design safe large-prompt transport\n${flagStuff}`,
			contextCard: "4-seat blind council over Linux MAX_ARG_STRLEN (128 KiB).",
			cwd: tmpDir,
			owns: [],
			builderModel: "cli:agy/gemini-4-neon",
			lenses: [],
			maxRepairs: 0,
			createdAt: "2026-12-22T14:00:00Z",
		},
		{ name: "architecture", model: "cli:agy/gemini-4-neon" },
		[
			{ label: "A", seatIndex: 0, seatId: "c0", seatLabel: "s0", model: "m0", family: "anthropic", rawText: makeProposal("A"), scrubbedText: makeProposal("A") },
			{ label: "B", seatIndex: 1, seatId: "c1", seatLabel: "s1", model: "m1", family: "openai", rawText: makeProposal("B"), scrubbedText: makeProposal("B") },
			{ label: "C", seatIndex: 2, seatId: "c2", seatLabel: "s2", model: "m2", family: "google", rawText: makeProposal("C"), scrubbedText: makeProposal("C") },
			{ label: "D", seatIndex: 3, seatId: "c3", seatLabel: "s3", model: "m3", family: "anthropic", rawText: makeProposal("D"), scrubbedText: makeProposal("D") },
		],
	);
	assert.ok(Buffer.byteLength(prompt, "utf8") > 134_342, `expected prompt > 134342 UTF-8 bytes, got ${Buffer.byteLength(prompt, "utf8")}`);
	return prompt;
}

/**
 * Offline fake `agy` executable that inspects argv, reads raw stdin bytes,
 * records decoded metadata to `FAKE_AGY_CAPTURE`, and emits configurable stream-json responses.
 */
const fakeAgy = writeFixture(
	"fake-agy-stdin.mjs",
	`#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";

const argv = process.argv.slice(2);
const mode = process.env.FAKE_AGY_MODE ?? "ok";
const capturePath = process.env.FAKE_AGY_CAPTURE;
const pidFile = process.env.FAKE_AGY_PIDFILE;

const writeCapture = (obj) => {
	if (capturePath) fs.writeFileSync(capturePath, JSON.stringify(obj));
};

if (mode === "hang-before-read") {
	const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
	if (pidFile) fs.writeFileSync(pidFile, String(gc.pid));
	writeCapture({ argv, childEnv: process.env.PI_FACTORY_CHILD ?? null, stage: "hanging" });
	await new Promise((r) => setTimeout(r, 60_000));
	process.exit(0);
}

if (mode === "early-close-success") {
	writeCapture({ argv, childEnv: process.env.PI_FACTORY_CHILD ?? null, stage: "early-close" });
	process.stdout.write(JSON.stringify({ event: "init", conversation_id: "conv-early", init: { model: "gemini-4-neon" } }) + "\\n");
	process.stdout.write(JSON.stringify({ event: "result", result: { conversation_id: "conv-early", status: "SUCCESS", response: "false-ok" } }) + "\\n");
	process.stdin.destroy();
	process.exit(0);
}

if (mode === "partial-read-success") {
	let received = 0;
	await new Promise((resolve) => {
		process.stdin.once("data", (chunk) => {
			received += chunk.length;
			process.stdin.destroy();
			resolve();
		});
		process.stdin.once("end", resolve);
	});
	writeCapture({ argv, received, stage: "partial-read" });
	process.stdout.write(JSON.stringify({ event: "result", result: { conversation_id: "conv-partial-read", status: "SUCCESS", response: "false-ok" } }) + "\\n");
	process.exit(0);
}

if (mode === "early-close-quota") {
	process.stdout.write(JSON.stringify({ event: "init", conversation_id: "conv-quota-stdin", init: { model: "gemini-4-neon" } }) + "\\n");
	process.stderr.write("HTTP 429 Too Many Requests: quota exceeded, retry-after 60s\\n");
	process.stdin.destroy();
	process.exit(1);
}

if (mode === "early-close-auth") {
	process.stdout.write(JSON.stringify({ event: "init", conversation_id: "conv-auth-stdin", init: { model: "gemini-4-neon" } }) + "\\n");
	process.stderr.write("authentication expired: please run agy login\\n");
	process.stdin.destroy();
	process.exit(1);
}

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const rawStdin = Buffer.concat(chunks);
const rawText = rawStdin.toString("utf8");

let decodedLines = [];
if (rawText.length > 0) {
	const withoutFinalNl = rawText.endsWith("\\n") ? rawText.slice(0, -1) : rawText;
	decodedLines = withoutFinalNl.split("\\n");
}

let firstMsg = null;
let parseError = null;
if (decodedLines.length === 1) {
	try {
		firstMsg = JSON.parse(decodedLines[0]);
	} catch (err) {
		parseError = err.message;
	}
}

const content = firstMsg?.message?.content;
writeCapture({
	argv,
	childEnv: process.env.PI_FACTORY_CHILD ?? null,
	stdinBytes: rawStdin.length,
	endsWithNewline: rawText.endsWith("\\n"),
	lineCount: decodedLines.length,
	event: firstMsg?.event ?? null,
	hasMessageContent: typeof content === "string",
	contentBytes: typeof content === "string" ? Buffer.byteLength(content, "utf8") : -1,
	contentSha256: typeof content === "string" ? createHash("sha256").update(content, "utf8").digest("hex") : null,
	parseError,
	hasPromptEnv: Object.entries(process.env).some(([k, v]) => k.toLowerCase().includes("pi_factory_prompt") || (typeof v === "string" && v.includes("Proposal A: evaluate"))),
});

if (mode === "hang-after-read") {
	const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
	if (pidFile) fs.writeFileSync(pidFile, String(gc.pid));
	process.stdout.write(JSON.stringify({ event: "init", conversation_id: "conv-hang-after", init: { model: "gemini-4-neon" } }) + "\\n");
	await new Promise((r) => setTimeout(r, 60_000));
	process.exit(0);
}

if (mode === "missing-result") {
	process.stdout.write(JSON.stringify({ event: "init", conversation_id: "conv-no-res", init: { model: "gemini-4-neon" } }) + "\\n");
	process.stdout.write(JSON.stringify({
		event: "step_update",
		step_update: { step_index: 1, state: "DONE", step_type: "agent_response", text_delta: "partial ballot without terminal result" },
	}) + "\\n");
	process.exit(0);
}

if (mode === "empty-stdout-ok") {
	process.exit(0);
}

if (mode === "result-error") {
	process.stdout.write(JSON.stringify({ event: "init", conversation_id: "conv-res-err", init: { model: "gemini-4-neon" } }) + "\\n");
	process.stdout.write(JSON.stringify({
		event: "result",
		result: { conversation_id: "conv-res-err", status: "ERROR", error: "backend rejected oversized context" },
	}) + "\\n");
	process.exit(0);
}

if (mode === "pipe-grandchild-ok") {
	const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
	if (pidFile) fs.writeFileSync(pidFile, String(gc.pid));
	gc.unref();
}

process.stdout.write(JSON.stringify({
	event: "init",
	conversation_id: "conv-large-ok",
	init: { model: "gemini-4-neon" },
}) + "\\n");
process.stdout.write(JSON.stringify({
	event: "step_update",
	step_update: {
		conversation_id: "conv-large-ok",
		step_index: 1,
		state: "DONE",
		step_type: "agent_response",
		usage: { input_tokens: 40000, output_tokens: 300, total_tokens: 40300 },
	},
}) + "\\n");
process.stdout.write(JSON.stringify({
	event: "result",
	result: {
		conversation_id: "conv-large-ok",
		status: "SUCCESS",
		response: "BALLOT_OK",
		num_turns: 1,
		usage: { input_tokens: 40000, output_tokens: 300, total_tokens: 40300 },
	},
}) + "\\n");
`,
);

describe("cli:agy large prompt stream-json stdin routing (T-05)", () => {
	it("routes by UTF-8 byte size at the exact AGY_PRINT_ARG_MAX_BYTES boundary and keeps buildCliArgs coherent", () => {
		const overhead = Buffer.byteLength("--print=", "utf8") + 1;
		const atCap = "a".repeat(AGY_PRINT_ARG_MAX_BYTES - overhead);
		const overCap = "a".repeat(AGY_PRINT_ARG_MAX_BYTES - overhead + 1);

		const smallInv = buildCliInvocation("agy", { prompt: atCap, model: "gemini-4-neon", sessionFile: "sess-1", readOnly: true });
		assert.equal(smallInv.stdin, undefined);
		assert.equal(smallInv.args.includes("--input-format"), false);
		assert.equal(smallInv.args[smallInv.args.length - 1], `--print=${atCap}`);
		assert.deepEqual(buildCliArgs("agy", { prompt: atCap, model: "gemini-4-neon", sessionFile: "sess-1", readOnly: true }), smallInv.args);

		const largeInv = buildCliInvocation("agy", { prompt: overCap, model: "gemini-4-neon", sessionFile: "sess-1", readOnly: true });
		assert.equal(largeInv.args[0], "--input-format");
		assert.equal(largeInv.args[1], "stream-json");
		assert.equal(largeInv.args[2], "--output-format");
		assert.equal(largeInv.args[3], "stream-json");
		assert.ok(largeInv.args.includes("--disable-slash-commands"));
		assert.ok(largeInv.args.includes("--sandbox"));
		assert.ok(largeInv.args.includes("--mode") && largeInv.args[largeInv.args.indexOf("--mode") + 1] === "auto");
		assert.ok(largeInv.args.includes("--settings") && largeInv.args[largeInv.args.indexOf("--settings") + 1] === JSON.stringify({ allowNonWorkspaceAccess: false }));
		assert.ok(largeInv.args.includes("--model") && largeInv.args[largeInv.args.indexOf("--model") + 1] === "gemini-4-neon");
		assert.ok(largeInv.args.includes("--resume") && largeInv.args[largeInv.args.indexOf("--resume") + 1] === "sess-1");
		assert.equal(largeInv.args.includes("-p"), false);
		assert.equal(largeInv.args.some((a) => a === "--print" || a.startsWith("--print=")), false);
		assert.equal(largeInv.args.some((a) => a.includes(overCap)), false);
		assert.equal(largeInv.stdin, `${JSON.stringify({ event: "user", message: { content: overCap } })}\n`);
		assert.throws(() => buildCliArgs("agy", { prompt: overCap }), /requires stdin; use buildCliInvocation/);

		// Multibyte UTF-8 where JS .length is well below 120 KiB but UTF-8 byte length exceeds the cutoff
		const emojiPrompt = "😀".repeat(32_000);
		assert.ok(emojiPrompt.length < AGY_PRINT_ARG_MAX_BYTES);
		assert.ok(Buffer.byteLength(emojiPrompt, "utf8") > AGY_PRINT_ARG_MAX_BYTES);
		const mbInv = buildCliInvocation("agy", { prompt: emojiPrompt });
		assert.ok(mbInv.stdin !== undefined);
		assert.equal(mbInv.args.some((a) => a.startsWith("--print")), false);
		assert.deepEqual(JSON.parse(mbInv.stdin!), { event: "user", message: { content: emojiPrompt } });

		// cli:claude stays completely unchanged even above AGY_PRINT_ARG_MAX_BYTES
		const claudeInv = buildCliInvocation("claude", { prompt: overCap, model: "opus", readOnly: true });
		assert.equal(claudeInv.stdin, undefined);
		assert.equal(claudeInv.args[0], "-p");
		assert.equal(claudeInv.args[claudeInv.args.indexOf("--output-format") + 1], "json");
		assert.equal(claudeInv.args[claudeInv.args.indexOf("--") + 1], overCap);

		// Argument validation still runs before switching to stdin
		assert.throws(() => buildCliInvocation("agy", { prompt: `${overCap}\0tail` }), CliArgError);
		assert.throws(() => buildCliInvocation("agy", { prompt: overCap, model: "--evil" }), /must not start with "-"/);
		assert.throws(() => buildCliInvocation("agy", { prompt: overCap, sessionFile: "bad\nsess" }), /control characters/);
	});

	it("round-trips a >134 KiB four-seat councilCritiquePrompt with multibyte text, quotes, newlines, and flag-like lines", async () => {
		const prompt = makeLargeCouncilPrompt();
		const capturePath = path.join(tmpDir, "cap-council.json");
		const events: RunnerTelemetry[] = [];
		const runner = new ExternalCliRunner({
			binaryPath: fakeAgy,
			env: { FAKE_AGY_MODE: "ok", FAKE_AGY_CAPTURE: capturePath },
		});

		const res = await runner.run({
			cwd: tmpDir,
			model: "cli:agy/gemini-4-neon",
			sessionFile: "resume-conv-42",
			readOnly: true,
			prompt,
			timeoutMs: 5000,
			onTelemetry: (t) => events.push({ ...t }),
		});

		assert.equal(res.status, "ok", res.error);
		assert.equal(res.text, "BALLOT_OK");
		assert.equal(res.sessionId, "conv-large-ok");
		assert.equal(res.telemetry.totalTokens, 40300);
		assert.ok(events.some((t) => t.activity.includes("stream-json stdin")));
		assert.ok(events.some((t) => t.activity.includes("agy initialized") && t.sessionId === "conv-large-ok"));

		const cap = JSON.parse(fs.readFileSync(capturePath, "utf8"));
		assert.equal(cap.childEnv, "1");
		assert.equal(cap.hasPromptEnv, false);
		assert.equal(cap.argv[0], "--input-format");
		assert.equal(cap.argv[1], "stream-json");
		assert.equal(cap.argv[2], "--output-format");
		assert.equal(cap.argv[3], "stream-json");
		assert.ok(cap.argv.includes("--disable-slash-commands"));
		assert.ok(cap.argv.includes("--sandbox"));
		assert.ok(cap.argv.includes("--settings"));
		assert.ok(cap.argv.includes("--model") && cap.argv[cap.argv.indexOf("--model") + 1] === "gemini-4-neon");
		assert.ok(cap.argv.includes("--resume") && cap.argv[cap.argv.indexOf("--resume") + 1] === "resume-conv-42");
		assert.equal(cap.argv.includes("-p"), false);
		assert.equal(cap.argv.some((a: string) => a === "--print" || a.startsWith("--print=") || a.includes("--dangerously-skip-permissions")), false);

		assert.equal(cap.endsWithNewline, true);
		assert.equal(cap.lineCount, 1);
		assert.equal(cap.parseError, null);
		assert.equal(cap.event, "user");
		assert.equal(cap.hasMessageContent, true);
		assert.equal(cap.contentBytes, Buffer.byteLength(prompt, "utf8"));
		assert.equal(cap.contentSha256, sha256(prompt));
	});

	it("preserves legacy --print= and /dev/null stdin for small prompts", async () => {
		const capturePath = path.join(tmpDir, "cap-small.json");
		const runner = new AgyRunner({
			binaryPath: fakeAgy,
			env: { FAKE_AGY_MODE: "ok", FAKE_AGY_CAPTURE: capturePath },
		});
		const res = await runner.run({
			cwd: tmpDir,
			model: "cli:agy/gemini-4-neon",
			prompt: "-short flag-like prompt",
			timeoutMs: 5000,
		});
		assert.equal(res.status, "ok", res.error);
		const cap = JSON.parse(fs.readFileSync(capturePath, "utf8"));
		assert.equal(cap.stdinBytes, 0);
		assert.equal(cap.argv.includes("--input-format"), false);
		assert.equal(cap.argv[cap.argv.length - 1], "--print=-short flag-like prompt");
	});

	it("fails closed on early pipe close, partial read, missing terminal result, and empty stdout", async () => {
		// Exceed Linux AF_UNIX socketpair send+receive buffer so early destroy/partial read triggers real EPIPE.
		const largeUnbufferedPrompt = `${makeLargeCouncilPrompt()}\n${"x".repeat(2 * 1024 * 1024)}`;
		const councilPrompt = makeLargeCouncilPrompt();
		for (const [mode, prompt, expected] of [
			["early-close-success", largeUnbufferedPrompt, /stdin|before/i],
			["partial-read-success", largeUnbufferedPrompt, /stdin|before/i],
			["missing-result", councilPrompt, /terminal result/i],
			["empty-stdout-ok", councilPrompt, /terminal result/i],
		] as const) {
			const runner = new AgyRunner({
				binaryPath: fakeAgy,
				env: { FAKE_AGY_MODE: mode },
			});
			const res = await runner.run({
				cwd: tmpDir,
				model: "cli:agy/gemini-4-neon",
				prompt,
				timeoutMs: 5000,
			});
			assert.equal(res.status, "error", `${mode} must not report ok`);
			assert.match(res.error ?? "", expected, `${mode} error message`);
		}
	});

	it("preserves quota, auth, and result error classifications and session IDs even when stdin closes early", async () => {
		// Exceed Linux AF_UNIX socketpair buffer so real EPIPE occurs concurrently with error exit.
		const prompt = `${makeLargeCouncilPrompt()}\n${"q".repeat(2 * 1024 * 1024)}`;

		const quotaRes = await new AgyRunner({
			binaryPath: fakeAgy,
			env: { FAKE_AGY_MODE: "early-close-quota" },
		}).run({ cwd: tmpDir, model: "cli:agy", prompt, timeoutMs: 5000 });
		assert.equal(quotaRes.status, "quota_paused");
		assert.equal(quotaRes.sessionId, "conv-quota-stdin");
		assert.match(quotaRes.error ?? "", /429|quota/i);

		const authRes = await new AgyRunner({
			binaryPath: fakeAgy,
			env: { FAKE_AGY_MODE: "early-close-auth" },
		}).run({ cwd: tmpDir, model: "cli:agy", prompt, timeoutMs: 5000 });
		assert.equal(authRes.status, "error");
		assert.equal(authRes.sessionId, "conv-auth-stdin");
		assert.match(authRes.stderrTail, /authentication expired/i);

		const resultErrRes = await new AgyRunner({
			binaryPath: fakeAgy,
			env: { FAKE_AGY_MODE: "result-error" },
		}).run({ cwd: tmpDir, model: "cli:agy", prompt: makeLargeCouncilPrompt(), timeoutMs: 5000 });
		assert.equal(resultErrRes.status, "error");
		assert.equal(resultErrRes.sessionId, "conv-res-err");
		assert.match(resultErrRes.error ?? "", /oversized context/i);
	});

	it("tears down cleanly on timeout, abort, and pipe-holding grandchild without hanging", async () => {
		const prompt = makeLargeCouncilPrompt();
		async function assertReaped(file: string) {
			const pid = Number(fs.readFileSync(file, "utf8").trim());
			assert.ok(Number.isSafeInteger(pid) && pid > 1, `expected a grandchild PID in ${file}`);
			assert.equal(await waitUntilDead(pid), true, `grandchild ${pid} survived`);
		}

		// Timeout before child reads stdin
		const timeoutPid = path.join(tmpDir, "timeout-gc.pid");
		const t0 = Date.now();
		const timeoutRes = await new AgyRunner({
			binaryPath: fakeAgy,
			env: { FAKE_AGY_MODE: "hang-before-read", FAKE_AGY_PIDFILE: timeoutPid },
			killGraceMs: 50,
		}).run({ cwd: tmpDir, model: "cli:agy", prompt, timeoutMs: 1000 });
		assert.equal(timeoutRes.status, "timeout");
		assert.ok(Date.now() - t0 < 3000, "timeout must return promptly");
		await assertReaped(timeoutPid);

		// Abort after child reads stdin
		const abortPid = path.join(tmpDir, "abort-gc.pid");
		const ac = new AbortController();
		const t1 = Date.now();
		const abortRes = await new AgyRunner({
			binaryPath: fakeAgy,
			env: { FAKE_AGY_MODE: "hang-after-read", FAKE_AGY_PIDFILE: abortPid },
			killGraceMs: 50,
		}).run({
			cwd: tmpDir, model: "cli:agy", prompt, timeoutMs: 5000, signal: ac.signal,
			onTelemetry: (t) => {
				// The fake emits init only after reading EOF and recording the grandchild PID.
				if (t.sessionId === "conv-hang-after") ac.abort();
			},
		});
		assert.equal(abortRes.status, "aborted");
		assert.ok(Date.now() - t1 < 3000, "abort must return promptly");
		await assertReaped(abortPid);

		// Grandchild inheriting stdin/stdout does not hang completion and is reaped
		const pipePid = path.join(tmpDir, "pipe-gc.pid");
		const t2 = Date.now();
		const pipeRes = await new AgyRunner({
			binaryPath: fakeAgy,
			env: { FAKE_AGY_MODE: "pipe-grandchild-ok", FAKE_AGY_PIDFILE: pipePid },
		}).run({ cwd: tmpDir, model: "cli:agy", prompt, timeoutMs: 5000 });
		assert.equal(pipeRes.status, "ok", pipeRes.error);
		assert.ok(Date.now() - t2 < 3000, "pipe-holding grandchild must not hang");
		await assertReaped(pipePid);
	});
});
