#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const branch = process.env.E5_MOCK_BRANCH || (path.basename(process.argv[1] || "").includes("-b") ? "b" : "a");
const other = branch === "a" ? "b" : "a";

const argv = process.argv.slice(2);
let model;
let prompt = "";
for (let i = 0; i < argv.length; i++) {
	const arg = argv[i];
	if (arg === "--model" && i + 1 < argv.length) {
		model = argv[++i];
	} else if (arg.startsWith("--print=")) {
		prompt = arg.slice("--print=".length);
	} else if (arg === "--" && i + 1 < argv.length) {
		prompt = argv[i + 1];
		break;
	}
}

const inputsMatch = prompt.match(/^inputs=(.+)$/m);
const stagedInputs = inputsMatch ? JSON.parse(inputsMatch[1]) : {};
const brief = stagedInputs.brief && fs.existsSync(stagedInputs.brief)
	? JSON.parse(fs.readFileSync(stagedInputs.brief, "utf8"))
	: {};

const appendEvent = (event) => {
	if (typeof brief.eventsLog === "string" && brief.eventsLog.length > 0) {
		fs.appendFileSync(brief.eventsLog, `${JSON.stringify(event)}\n`, "utf8");
	}
};

appendEvent({ stage: "propose_enter", branch, pid: process.pid, model: model ?? null, tag: brief.tag ?? "default" });

// Bounded filesystem barrier proving genuine concurrent proposer overlap.
if (typeof brief.proposerBarrierDir === "string" && brief.proposerBarrierDir.length > 0) {
	const barrierDir = brief.proposerBarrierDir;
	fs.mkdirSync(barrierDir, { recursive: true });
	const mine = path.join(barrierDir, `${branch}.arrived`);
	const peer = path.join(barrierDir, `${other}.arrived`);
	fs.writeFileSync(mine, JSON.stringify({ branch, pid: process.pid }), "utf8");
	const timeoutMs = typeof brief.proposerBarrierTimeoutMs === "number" ? brief.proposerBarrierTimeoutMs : 8_000;
	const deadline = Date.now() + timeoutMs;
	while (!fs.existsSync(peer)) {
		if (Date.now() >= deadline) {
			appendEvent({ stage: "propose_barrier_timeout", branch, pid: process.pid });
			process.stderr.write(`proposer ${branch} timed out waiting for ${other} at ${peer}\n`);
			process.exit(1);
		}
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
	}
}

appendEvent({ stage: "propose_released", branch, pid: process.pid, model: model ?? null, tag: brief.tag ?? "default" });

const envelope = JSON.stringify({
	v: 1,
	outputs: {
		proposal: {
			branch,
			tag: brief.tag ?? "default",
			summary: `proposal-${branch}`,
		},
	},
});

process.stdout.write(
	`${JSON.stringify({ event: "init", conversation_id: `conv-${branch}`, init: { model: model ?? "default" } })}\n`,
);
process.stdout.write(
	`${JSON.stringify({
		event: "result",
		result: {
			conversation_id: `conv-${branch}`,
			result: envelope,
			is_error: false,
			status: "SUCCESS",
			num_turns: 1,
			usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
		},
	})}\n`,
);
