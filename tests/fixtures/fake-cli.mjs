#!/usr/bin/env node
// Deterministic fake `claude -p` / `agy -p` binary for ExternalCliRunner tests.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const dashDash = argv.indexOf("--");
const printEq = argv.find((a) => a.startsWith("--print="));
const flags = dashDash >= 0 ? argv.slice(0, dashDash) : argv.filter((a) => !a.startsWith("--print="));
const prompt = printEq ? printEq.slice("--print=".length) : dashDash >= 0 ? (argv[dashDash + 1] ?? "") : (argv[argv.length - 1] ?? "");

// Verify `< /dev/null` poka-yoke: stdin must reach EOF immediately without blocking.
const stdinChunks = [];
for await (const chunk of process.stdin) stdinChunks.push(chunk);
const stdinBytes = Buffer.concat(stdinChunks).length;

const argVal = (name) => {
	const i = flags.indexOf(name);
	return i >= 0 ? flags[i + 1] : undefined;
};

const isAgy = flags.includes("--sandbox") || flags.includes("--disable-slash-commands");
const backend = isAgy ? "agy" : "claude";
const model = argVal("--model") ?? (isAgy ? "gemini-2.5-pro" : "claude-sonnet-4-6");
const resume = argVal("--resume");
const sessionId = resume ?? `${backend}-sess-${process.pid}`;

if (process.env.FAKE_CLI_LOG) {
	fs.appendFileSync(
		process.env.FAKE_CLI_LOG,
		`${JSON.stringify({
			backend,
			argv,
			flags,
			prompt,
			model,
			resume: resume ?? null,
			stdinBytes,
			childEnv: process.env.PI_FACTORY_CHILD ?? null,
			cwd: process.cwd(),
		})}\n`,
	);
}

if (prompt.includes("#grandchild")) {
	const gc = spawn(process.execPath, ["-e", "setInterval(()=>{}, 1000)"], { stdio: "ignore" });
	if (process.env.FAKE_CLI_PIDFILE) fs.writeFileSync(process.env.FAKE_CLI_PIDFILE, String(gc.pid));
	await new Promise((r) => setTimeout(r, 60_000));
}

if (prompt.includes("#pipe-grandchild")) {
	// Spawn a descendant that INHERITS stdout & stderr pipes and stays alive for 60s while the CLI leader exits 0 immediately!
	const gc = spawn(process.execPath, ["-e", "setInterval(()=>{}, 1000)"], { stdio: "inherit" });
	if (process.env.FAKE_CLI_PIDFILE) fs.writeFileSync(process.env.FAKE_CLI_PIDFILE, String(gc.pid));
	gc.unref();
}

if (prompt.includes("#hang")) {
	await new Promise((r) => setTimeout(r, 60_000));
}

if (prompt.includes("#429")) {
	process.stderr.write("HTTP 429 Too Many Requests: 5-hour quota exceeded\n");
	process.stdout.write(
		`${JSON.stringify({
			type: "result",
			subtype: "error_during_execution",
			is_error: true,
			session_id: sessionId,
			error: "429 rate_limit_error: usage limit reached",
		})}\n`,
	);
	process.exit(1);
}

if (prompt.includes("#oauth-expired")) {
	process.stdout.write(
		`${JSON.stringify({
			is_error: true,
			conversation_id: sessionId,
			error: { message: "OAuth token expired — please log in again" },
		})}\n`,
	);
	process.exit(1);
}

if (prompt.includes("#plain")) {
	process.stdout.write("Verdict: APPROVED\n");
	process.exit(0);
}

if (prompt.includes("#write:") && !flags.includes("plan")) {
	const m = /#write:([^\s=]+)=([^\n]+)/.exec(prompt);
	if (m) {
		const target = path.join(process.cwd(), m[1]);
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.writeFileSync(target, `${m[2]}\n`);
	}
}

const resultText = prompt.includes("#verdict-ok")
	? '```json\n{"verdict":"APPROVED","findings":[]}\n```'
	: `ok:${backend}:${model}:stdin=${stdinBytes}:prompt=${prompt.slice(0, 40)}`;

const payload = isAgy
	? {
			response: resultText,
			conversation_id: sessionId,
			stats: { inputTokens: 120, outputTokens: 45, totalTokens: 165 },
			cost: 0.004,
		}
	: {
			type: "result",
			subtype: "success",
			is_error: false,
			result: resultText,
			session_id: sessionId,
			num_turns: 2,
			total_cost_usd: 0.012,
			usage: { input_tokens: 200, cache_read_input_tokens: 50, output_tokens: 60 },
		};

process.stdout.write(`${JSON.stringify(payload)}\n`);
