#!/usr/bin/env node
// Deterministic fake `claude -p` / `codex exec` / `agy -p` binary for ExternalCliRunner tests.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const dashDash = argv.indexOf("--");
const printEq = argv.find((a) => a.startsWith("--print="));
const flags = dashDash >= 0 ? argv.slice(0, dashDash) : argv.filter((a) => !a.startsWith("--print="));

// Every backend must see EOF: agy gets /dev/null, claude and codex get the raw prompt.
const stdinChunks = [];
for await (const chunk of process.stdin) stdinChunks.push(chunk);
const stdinText = Buffer.concat(stdinChunks).toString("utf8");
const stdinBytes = Buffer.byteLength(stdinText);
const isCodex = argv[0] === "exec";
const isClaude = argv[0] === "-p";
const prompt = isCodex || isClaude ? stdinText : printEq ? printEq.slice("--print=".length) : (argv[argv.length - 1] ?? "");

const argVal = (name) => {
	const i = flags.indexOf(name);
	return i >= 0 ? flags[i + 1] : undefined;
};

const isAgy = !isCodex && !isClaude;
const backend = isCodex ? "codex" : isAgy ? "agy" : "claude";
const model = argVal("--model") ?? (isCodex ? "gpt-default" : isAgy ? "gemini-2.5-pro" : "claude-sonnet-4-6");
const resume = isCodex ? argVal("resume") : argVal("--resume");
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
			depth: process.env.PI_FACTORY_DEPTH ?? null,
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

const emitLine = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);

if (isCodex) {
	const has = (tag) => prompt.includes(tag);
	if (has("#logged-out")) {
		process.stderr.write("Error: Not logged in. Run `codex login` or set CODEX_API_KEY.\n");
		process.exit(1);
	}
	if (has("#bad-resume")) {
		process.stderr.write(`Error: thread/resume failed: no rollout found for thread id ${resume} (code -32600)\n`);
		process.exit(1);
	}
	emitLine({ type: "thread.started", thread_id: sessionId });
	emitLine({ type: "item.completed", item: { id: "w", type: "error", message: "Model metadata not found; rate limit unknown", severity: "warning" } });
	emitLine({ type: "turn.started" });
	if (has("#quota")) {
		const message = "You\u2019ve hit your usage limit. Try again later.";
		emitLine({ type: "error", message });
		emitLine({ type: "turn.failed", error: { message } });
		process.exit(1);
	}
	emitLine({ type: "item.completed", item: { id: "0", type: "agent_message", text: "I'll check the rate limit code.", phase: "commentary" } });
	if (has("#stderr-quota")) {
		process.stderr.write("HTTP 429 Too Many Requests\n");
		emitLine({ type: "turn.failed", error: {} });
		process.exit(1);
	}
	if (has("#fail")) {
		emitLine({ type: "turn.failed", error: { message: "model exploded" } });
		process.exit(1);
	}
	emitLine({ type: "item.started", item: { id: "1", type: "command_execution", command: "git diff --stat" } });
	const m = /#write:([^\s=]+)=([^\n]+)/.exec(prompt);
	if (m && argVal("--sandbox") === "workspace-write") {
		// Marks each round, so a repair is visible in the file.
		fs.writeFileSync(path.join(process.cwd(), m[1]), `${m[2]}${resume ? "-repaired" : ""}\n`);
	}
	emitLine({ type: "item.completed", item: { id: "1", type: "command_execution", command: "git diff --stat", exit_code: 0 } });
	if (has("#malformed")) {
		emitLine({ type: "item.completed", item: { id: "s", type: "agent_message", text: "Verdict: APPROVED" } });
		process.stdout.write('{"type":"item.completed","item":{"type":"agent_message","text":"Verdict: REQ\n');
	}
	if (has("#huge")) emitLine({ type: "item.completed", item: { id: "s", type: "agent_message", text: "stale" } });
	if (has("#no-terminal")) process.exit(0);
	if (!has("#no-answer") && !has("#malformed")) {
		const text = has("#huge") ? "x".repeat(Number(/#huge=(\d+)/.exec(prompt)[1])) : has("#verdict-ok") ? '```json\n{"verdict":"APPROVED","findings":[]}\n```' : `ok:codex:${model}`;
		emitLine({ type: "item.completed", item: { id: "2", type: "agent_message", text, ...(has("#no-phase") ? {} : { phase: "final_answer" }) } });
	}
	// Like the real CLI, usage is the running total for the thread: 110 more per run.
	const countFile = process.env.FAKE_CODEX_COUNT;
	const runs = countFile && fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8")) + 1 : 1;
	if (countFile) fs.writeFileSync(countFile, String(runs));
	if (has("#huge")) await new Promise((r) => process.stdout.write("", r));
	emitLine({ type: "turn.completed", usage: { input_tokens: 100 * runs, cached_input_tokens: 40 * runs, output_tokens: 10 * runs, reasoning_output_tokens: 4 * runs } });
	await new Promise((r) => process.stdout.write("", r));
	process.exit(0);
}

if (isClaude && !prompt.includes("#429")) {
	emitLine({ type: "system", subtype: "init", session_id: sessionId, model });
	emitLine({
		type: "assistant",
		session_id: sessionId,
		message: { id: "m1", content: [{ type: "text", text: "Looking" }, { type: "tool_use", name: "Bash", input: { command: "git diff" } }] },
	});
	if (prompt.includes("#no-terminal")) process.exit(0);
	if (prompt.includes("#errors-429")) {
		emitLine({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["HTTP 429"], session_id: sessionId });
		process.exit(1);
	}
	if (prompt.includes("#api-429")) {
		emitLine({ type: "result", subtype: "success", is_error: true, result: "Please wait", api_error_status: 429, session_id: sessionId });
		process.exit(1);
	}
	if (prompt.includes("#error-event")) {
		emitLine({ type: "error", error: { message: "usage limit reached" } });
		process.exit(1);
	}
	if (prompt.includes("#prose-429")) {
		emitLine({ type: "result", subtype: "error_max_turns", is_error: true, result: "The 429 rate limit handler is wrong", session_id: sessionId });
		process.exit(1);
	}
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
