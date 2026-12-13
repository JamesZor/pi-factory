#!/usr/bin/env node
// Deterministic fake `pi --mode rpc` for pi-factory tests.
//
// Env:
//   PI_FAKE_LOG       JSONL file; one record per prompt {model, session, readOnly, role, round, lens, prompt}
//   PI_FAKE_SCENARIO  JSON file driving engine tests:
//                     { builder: {writes: {path: content}, text}, repair: {writes, text},
//                       reviewers: {"<round>": {"default": text, "<model>": text}}, reviewerWrites: {path: content} }
//   PI_FAKE_DIR       directory for generated session files
// Prompt directives (runner tests): #utf8split #u2028 #ui #notify #429 #retry429 #retryok #toolverdict
//   #settledaborted #stray #grandchild #hang #stderr #stubborn #handled #length #textless #lastfail
//   #wrongcmd #uievents
//   PI_FAKE_GETSTATE_FAIL=1 makes get_state fail; with --session, get_last_assistant_text starts as stale text.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const argVal = (name) => {
	const i = argv.indexOf(name);
	return i >= 0 ? argv[i + 1] : undefined;
};
const model = argVal("--model") ?? "fake/model";
const sessionArg = argVal("--session");
const readOnly = (argVal("--tools") ?? "").includes("read") && (argVal("--exclude-tools") ?? "").includes("edit");
const dir = process.env.PI_FAKE_DIR || process.cwd();
const sessionFile = sessionArg ?? path.join(dir, `sess-${process.pid}-${Math.random().toString(16).slice(2, 8)}.jsonl`);
const sessionId = path.basename(sessionFile, ".jsonl");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const writeRaw = (s) => new Promise((r) => process.stdout.write(s, () => r()));
const emit = (obj) => writeRaw(`${JSON.stringify(obj)}\n`);

let stubborn = false;
const uiWaiters = new Map();
// A resumed session already has assistant text from earlier turns.
let lastText = sessionArg ? "Verdict: APPROVED (stale text from a previous turn)" : null;
const uiResponses = [];
const steers = [];

function usage(input, output) {
	return { input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: (input + output) / 1e6 } };
}

function loadScenario() {
	const f = process.env.PI_FAKE_SCENARIO;
	if (!f) return {};
	try {
		return JSON.parse(fs.readFileSync(f, "utf8"));
	} catch {
		return {};
	}
}

function applyWrites(writes) {
	for (const [rel, content] of Object.entries(writes ?? {})) {
		const abs = path.join(process.cwd(), rel);
		fs.mkdirSync(path.dirname(abs), { recursive: true });
		fs.writeFileSync(abs, content);
	}
}

async function assistantTurn(text, opts = {}) {
	await emit({ type: "turn_start" });
	if (opts.toolText) {
		// Tool-use turn that ALSO carries text (e.g. a premature verdict), followed by a failing final turn.
		await emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: opts.toolText }, { type: "toolCall", id: "c0", name: "bash", arguments: {} }], stopReason: "toolUse", usage: usage(10, 10) } });
		lastText = opts.toolText;
		await emit({ type: "turn_end", message: { role: "assistant" }, toolResults: [] });
		await emit({ type: "turn_start" });
	}
	await emit({ type: "message_start", message: { role: "assistant", content: [], stopReason: "pending" } });
	await emit({ type: "message_update", usage: usage(0, 0), assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } });
	if (opts.tool) {
		await emit({ type: "message_update", usage: usage(100, 5), assistantMessageEvent: { type: "toolcall_start", contentIndex: 1, id: "call_1", toolName: "bash" } });
		await emit({ type: "message_end", message: { role: "assistant", content: [{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls -la" } }], stopReason: "toolUse", usage: usage(100, 10) } });
		await emit({ type: "tool_execution_start", toolCallId: "call_1", toolName: "bash", args: { command: "ls -la" } });
		await sleep(5);
		await emit({ type: "tool_execution_end", toolCallId: "call_1", toolName: "bash", result: { content: [{ type: "text", text: "ok" }], details: {} }, isError: false, durationMs: 3 });
		await emit({ type: "turn_end", message: { role: "assistant" }, toolResults: [] });
		await emit({ type: "turn_start" });
	}
	if (opts.length) {
		// Truncated mid-output: partial text with stopReason "length".
		await emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Verdict: APPR" }], stopReason: "length", usage: usage(0, 0) } });
		await emit({ type: "turn_end", message: { role: "assistant" }, toolResults: [] });
		return;
	}
	if (opts.textless) {
		// Successful terminal turn with no text content (lastText intentionally NOT updated).
		await emit({ type: "message_end", message: { role: "assistant", content: [], stopReason: "stop", usage: usage(1, 1) } });
		await emit({ type: "turn_end", message: { role: "assistant" }, toolResults: [] });
		return;
	}
	if (opts.error) {
		await emit({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: opts.error, usage: usage(0, 0) } });
		await emit({ type: "turn_end", message: { role: "assistant" }, toolResults: [] });
		return;
	}
	await emit({ type: "message_update", usage: usage(200, 20), assistantMessageEvent: { type: "text_start", contentIndex: 2 } });
	const final = { type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", usage: usage(200, 40) } };
	if (opts.utf8split) {
		// Write the record byte-by-byte-ish so multi-byte sequences straddle chunk boundaries.
		const buf = Buffer.from(`${JSON.stringify(final)}\n`, "utf8");
		for (let i = 0; i < buf.length; i += 3) {
			await new Promise((r) => process.stdout.write(buf.subarray(i, Math.min(i + 3, buf.length)), () => r()));
			if (i % 30 === 0) await sleep(1);
		}
	} else {
		await emit(final);
	}
	lastText = text;
	await emit({ type: "turn_end", message: { role: "assistant" }, toolResults: [] });
}

function roleOf(prompt) {
	if (readOnly) return "reviewer";
	if (prompt.startsWith("REPAIR ROUND")) return "repair";
	return "builder";
}

async function handlePrompt(id, prompt) {
	const role = roleOf(prompt);
	const round = Number(/round (\d+)/i.exec(prompt)?.[1] ?? 1);
	const lens = /\(lens: ([^)]+)\)/.exec(prompt)?.[1];
	if (process.env.PI_FAKE_LOG) {
		fs.appendFileSync(process.env.PI_FAKE_LOG, `${JSON.stringify({ model, session: sessionArg ?? null, sessionFile, readOnly, role, round, lens, prompt, argv, childEnv: process.env.PI_FACTORY_CHILD ?? null })}\n`);
	}
	if (prompt.includes("#handled")) {
		await emit({ id, type: "response", command: "prompt", success: true, data: { disposition: "handled" } });
		lastText = "handled-text";
		return;
	}
	if (prompt.includes("#wrongcmd")) {
		// Same id as our prompt request but a different command: must not be accepted as the prompt response.
		await emit({ id, type: "response", command: "get_state", success: false, error: "429 quota" });
	}
	if (prompt.includes("#stray")) {
		// Unmatched / unrelated responses must be ignored by the client.
		await emit({ id: "someone-else", type: "response", command: "set_model", success: false, error: "429 Too Many Requests" });
		await emit({ type: "response", command: "parse", success: false, error: "quota exceeded" });
	}
	await emit({ id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
	await emit({ type: "agent_start" });
	if (prompt.includes("#stderr")) process.stderr.write(`${"E".repeat(20000)}\nSTDERR-END-MARKER\n`);
	if (prompt.includes("#stubborn")) stubborn = true;
	if (prompt.includes("#grandchild")) {
		const gc = spawn("sleep", ["60"], { stdio: "ignore" });
		if (process.env.PI_FAKE_PIDFILE) fs.writeFileSync(process.env.PI_FAKE_PIDFILE, String(gc.pid));
		return; // never settles; grandchild stays in our process group
	}
	if (prompt.includes("#hang")) return; // never settles

	let text = "done";
	const scenario = loadScenario();
	if (role === "builder" && scenario.builder) {
		applyWrites(scenario.builder.writes);
		text = scenario.builder.text ?? "built";
	} else if (role === "repair" && scenario.repair) {
		applyWrites(scenario.repair.writes);
		if (scenario.repair.commit) {
			const { execFileSync } = await import("node:child_process");
			const g = (a) => execFileSync("git", a, { cwd: process.cwd(), stdio: "ignore" });
			g(["add", "-A"]);
			g(["-c", "user.email=b@example.com", "-c", "user.name=builder", "-c", "commit.gpgsign=false", "commit", "-q", "-m", scenario.repair.commit]);
		}
		text = scenario.repair.text ?? "repaired";
	} else if (role === "reviewer" && scenario.reviewers) {
		if (scenario.reviewerWrites) applyWrites(scenario.reviewerWrites);
		const r = scenario.reviewers[String(round)] ?? scenario.reviewers.default ?? {};
		text = r[model] ?? r[lens ?? ""] ?? r.default ?? "Verdict: APPROVED";
	}

	if (prompt.includes("#ui")) {
		const uiId = "ui-1";
		const waiter = new Promise((r) => uiWaiters.set(uiId, r));
		await emit({ type: "extension_ui_request", id: "notify-1", method: "notify", message: "hello" });
		await emit({ type: "extension_ui_request", id: uiId, method: "select", title: "Pick", options: ["a", "b"] });
		const resp = await Promise.race([waiter, sleep(3000).then(() => null)]);
		text = resp?.cancelled ? "ui:cancelled" : "ui:timeout";
	}
	if (prompt.includes("#scouting-nudge")) {
		await emit({ type: "turn_start" });
		await emit({ type: "tool_execution_start", toolCallId: "tc-r", toolName: "read", args: { path: "README.md" } });
		await sleep(160);
		await emit({ type: "tool_execution_end", toolCallId: "tc-r", toolName: "read", isError: false });
		text = `steers:${steers.length}:${steers[0] ?? ""}`;
	}
	if (prompt.includes("#soft-extend")) {
		await emit({ type: "turn_start" });
		await emit({ type: "tool_execution_start", toolCallId: "tc-w", toolName: "write", args: { path: "src/a.ts" } });
		await sleep(220);
		await emit({ type: "tool_execution_end", toolCallId: "tc-w", toolName: "write", isError: false });
		text = `extended-ok:steers=${steers.length}`;
	}
	if (prompt.includes("#no-write-stall")) {
		await emit({ type: "turn_start" });
		await emit({ type: "tool_execution_start", toolCallId: "tc-r2", toolName: "read", args: { path: "README.md" } });
		await sleep(350);
	}
	if (prompt.includes("#uievents")) {
		await emit({ type: "extension_ui_request", id: "st-1", method: "setStatus", statusKey: "k", statusText: "busy" });
		await emit({ type: "extension_ui_request", id: "wd-1", method: "setWidget", widgetKey: "w", widgetLines: ["x"] });
		await emit({ type: "extension_ui_request", id: "ti-1", method: "setTitle", title: "t" });
		await sleep(150);
		text = `ui-replies:${uiResponses.filter((r) => ["st-1", "wd-1", "ti-1"].includes(r.id)).length}`;
	}
	if (prompt.includes("#notify")) {
		await emit({ type: "extension_ui_request", id: "notify-only", method: "notify", message: "fire and forget" });
		await sleep(150);
		text = `notify-replies:${uiResponses.filter((r) => r.id === "notify-only").length}`;
	}
	if (prompt.includes("#u2028")) text = `line\u2028sep\u2029para é€😀 end`;
	if (prompt.includes("#utf8split")) text = `ünïcödé €€€ 😀😀 日本語テキスト ${text}`;

	if (prompt.includes("#settledaborted")) {
		await assistantTurn("partial");
		await emit({ type: "agent_end", messages: [], willRetry: false });
		await emit({ type: "agent_settled", aborted: true });
		return;
	}
	if (prompt.includes("#length")) {
		await assistantTurn("", { length: true });
	} else if (prompt.includes("#textless")) {
		await assistantTurn("", { textless: true });
	} else if (prompt.includes("#trailingtool")) {
		await assistantTurn("earlier turn verdict text");
		await assistantTurn("", { textless: true });
	} else if (prompt.includes("#toolverdict")) {
		await assistantTurn("", { toolText: "Verdict: APPROVED", error: "Internal server error: overloaded" });
	} else if (prompt.includes("#resumederror")) {
		await assistantTurn("", { error: "Internal server error" });
	} else if (prompt.includes("#retryok")) {
		await assistantTurn("", { error: "HTTP 429 Too Many Requests" });
		await emit({ type: "agent_end", messages: [], willRetry: true });
		await emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 1, errorMessage: "429" });
		await assistantTurn("recovered after retry");
		await emit({ type: "auto_retry_end", success: true, attempt: 2 });
	} else if (prompt.includes("#retry429")) {
		await assistantTurn("", { error: "429 rate limited" });
		await emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 1, delayMs: 1, errorMessage: "429" });
		await emit({ type: "auto_retry_end", success: false, attempt: 1, finalError: "429 Too Many Requests: quota exceeded" });
	} else if (prompt.includes("#429")) {
		await assistantTurn("", { error: "HTTP 429 Too Many Requests: rate_limit_error" });
	} else {
		await assistantTurn(text, { tool: true, utf8split: prompt.includes("#utf8split") });
	}
	await emit({ type: "agent_end", messages: [], willRetry: false });
	await emit({ type: "agent_settled", aborted: false });
}

async function handle(cmd) {
	switch (cmd.type) {
		case "get_state":
			if (process.env.PI_FAKE_GETSTATE_FAIL === "1") return emit({ id: cmd.id, type: "response", command: "get_state", success: false, error: "state unavailable" });
			return emit({ id: cmd.id, type: "response", command: "get_state", success: true, data: { sessionFile, sessionId, isStreaming: false, messageCount: 0 } });
		case "prompt":
			return handlePrompt(cmd.id, String(cmd.message ?? ""));
		case "get_last_assistant_text":
			if (process.env.PI_FAKE_LAST_FAIL === "1") return emit({ id: cmd.id, type: "response", command: "get_last_assistant_text", success: false, error: "429 Too Many Requests" });
			return emit({ id: cmd.id, type: "response", command: "get_last_assistant_text", success: true, data: { text: lastText } });
		case "extension_ui_response": {
			uiResponses.push(cmd);
			const w = uiWaiters.get(cmd.id);
			if (w) {
				uiWaiters.delete(cmd.id);
				w(cmd);
			}
			return;
		}
		case "steer":
			steers.push(String(cmd.message ?? ""));
			return emit({ id: cmd.id, type: "response", command: "steer", success: true });
		case "abort":
			return emit({ id: cmd.id, type: "response", command: "abort", success: true });
		default:
			return emit({ id: cmd.id, type: "response", command: cmd.type, success: false, error: `unknown command ${cmd.type}` });
	}
}

// Strict LF framing on stdin.
const decoder = new TextDecoder("utf-8");
let buf = "";
process.stdin.on("data", (chunk) => {
	buf += decoder.decode(chunk, { stream: true });
	let idx;
	while ((idx = buf.indexOf("\n")) >= 0) {
		const line = buf.slice(0, idx).replace(/\r$/, "");
		buf = buf.slice(idx + 1);
		if (!line) continue;
		let cmd;
		try {
			cmd = JSON.parse(line);
		} catch {
			emit({ type: "response", command: "parse", success: false, error: "bad json" });
			continue;
		}
		handle(cmd);
	}
});
process.stdin.on("end", () => {
	if (stubborn) {
		setInterval(() => {}, 1000); // ignore EOF; must be SIGTERM'd
		return;
	}
	setTimeout(() => process.exit(0), 5);
});
