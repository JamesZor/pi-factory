import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import { FlowManager } from "../extensions/pi-factory/v2/flow/index.ts";
import {
	canonicalJson,
	sha256Hex,
	type AgentAdapterSpec,
	type ArtifactHandle,
	type CommandAdapterSpec,
	type FlowCheckpoint,
	type WorkflowSpec,
} from "../extensions/pi-factory/v2/types.ts";
import {
	WorkflowManager,
	WorkflowManagerError,
	createAttemptId,
	createBundlePreviewBuilder,
	createDefaultLocalPolicy,
	createTrustStore,
	type WorkflowLocalPolicy,
} from "../extensions/pi-factory/v2/workflow/index.ts";

const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "pi-factory-e5-07c-"));
const trackedChildren = new Set<ChildProcess>();
const MANAGER_MODULE_PATH = path.resolve(process.cwd(), "extensions/pi-factory/v2/workflow/index.ts");

after(() => {
	for (const child of trackedChildren) {
		try {
			if (child.pid) process.kill(-child.pid, "SIGKILL");
		} catch {
			// already exited
		}
		try {
			child.kill("SIGKILL");
		} catch {
			// already exited
		}
	}
	fs.rmSync(TEST_ROOT, { recursive: true, force: true });
});

function git(cwd: string, homeDir: string, args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], {
		encoding: "utf8",
		env: {
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			HOME: homeDir,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_TERMINAL_PROMPT: "0",
			GIT_AUTHOR_NAME: "Test",
			GIT_AUTHOR_EMAIL: "test@example.invalid",
			GIT_COMMITTER_NAME: "Test",
			GIT_COMMITTER_EMAIL: "test@example.invalid",
		},
		timeout: 10_000,
	}).trim();
}

function commitFiles(repoDir: string, homeDir: string, files: Record<string, string>, message = "commit"): string {
	for (const [rel, content] of Object.entries(files)) {
		const abs = path.join(repoDir, rel);
		fs.mkdirSync(path.dirname(abs), { recursive: true });
		fs.writeFileSync(abs, content, { mode: 0o644 });
	}
	git(repoDir, homeDir, ["add", "-A"]);
	git(repoDir, homeDir, ["commit", "-m", message]);
	return git(repoDir, homeDir, ["rev-parse", "HEAD"]);
}

function mkEnv(homeDir: string, stateDir: string, policyPath: string): NodeJS.ProcessEnv {
	return {
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		HOME: homeDir,
		XDG_CONFIG_HOME: path.join(homeDir, ".config"),
		XDG_STATE_HOME: path.join(homeDir, ".local", "state"),
		PI_FACTORY_WORKFLOW_STATE_DIR: stateDir,
		PI_FACTORY_WORKFLOW_POLICY_PATH: policyPath,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_TERMINAL_PROMPT: "0",
	};
}

function makeSandbox(name: string) {
	const root = fs.mkdtempSync(path.join(TEST_ROOT, `${name}-`));
	const homeDir = path.join(root, "home");
	const stateDir = path.join(root, "state");
	const repoDir = path.join(root, "repo");
	const binDir = path.join(root, "bin");
	const inputDir = path.join(root, "inputs");
	const policyPath = path.join(homeDir, ".config", "pi-factory", "workflow-policy.json");
	fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
	fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
	fs.mkdirSync(repoDir, { recursive: true, mode: 0o700 });
	fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
	fs.mkdirSync(inputDir, { recursive: true, mode: 0o700 });
	git(repoDir, homeDir, ["init", "-b", "main"]);
	git(repoDir, homeDir, ["config", "user.name", "Test"]);
	git(repoDir, homeDir, ["config", "user.email", "test@example.invalid"]);
	const env = mkEnv(homeDir, stateDir, policyPath);
	return { root, homeDir, stateDir, repoDir, binDir, inputDir, policyPath, env };
}

function writePolicy(policyPath: string, policyObj: WorkflowLocalPolicy): void {
	fs.mkdirSync(path.dirname(policyPath), { recursive: true, mode: 0o700 });
	fs.writeFileSync(policyPath, `${JSON.stringify(policyObj, null, 2)}\n`, { mode: 0o600 });
}

function readJsonLines(filePath: string): Array<Record<string, unknown>> {
	if (!fs.existsSync(filePath)) return [];
	return fs
		.readFileSync(filePath, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

function makeFakeAgentScript(binPath: string, label: string, logFile: string): void {
	const script = `#!/usr/bin/env node
import fs from "node:fs";

const label = ${JSON.stringify(label)};
const logFile = ${JSON.stringify(logFile)};
const argv = process.argv.slice(2);
let model;
let prompt = "";
for (let i = 0; i < argv.length; i++) {
	const arg = argv[i];
	if (arg === "--model" && i + 1 < argv.length) model = argv[++i];
	else if (arg.startsWith("--print=")) prompt = arg.slice("--print=".length);
	else if (arg === "--" && i + 1 < argv.length) { prompt = argv[i + 1]; break; }
}
const inputsMatch = prompt.match(/^inputs=(.+)$/m);
const stagedInputs = inputsMatch ? JSON.parse(inputsMatch[1]) : {};
const brief = JSON.parse(fs.readFileSync(stagedInputs.brief, "utf8"));
fs.appendFileSync(logFile, JSON.stringify({ stage: label, tag: brief.tag }) + "\\n");
const envelope = JSON.stringify({
	v: 1,
	outputs: {
		proposal: { branch: label, tag: brief.tag, summary: "proposal-" + label },
	},
});
process.stdout.write(JSON.stringify({ event: "init", conversation_id: "conv-" + label, init: { model: model ?? "default" } }) + "\\n");
process.stdout.write(JSON.stringify({
	event: "result",
	result: {
		conversation_id: "conv-" + label,
		result: envelope,
		is_error: false,
		status: "SUCCESS",
		num_turns: 1,
		usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
	},
}) + "\\n");
`;
	fs.writeFileSync(binPath, script, { mode: 0o755 });
}

function makeSmokeScript(label: string, logFile: string): string {
	return `import fs from "node:fs";
import path from "node:path";
const label = ${JSON.stringify(label)};
const logFile = ${JSON.stringify(logFile)};
const m = JSON.parse(fs.readFileSync(process.env.PI_FACTORY_INPUT_MANIFEST, "utf8"));
const brief = JSON.parse(fs.readFileSync(m.inputs.brief.path, "utf8"));
const proposal = JSON.parse(fs.readFileSync(m.inputs.proposal.path, "utf8"));
const reject = label === "a" ? Boolean(brief.rejectA) : Boolean(brief.rejectB);
fs.appendFileSync(logFile, JSON.stringify({ stage: "smoke_" + label, branch: proposal.branch, reject }) + "\\n");
const verdict = reject
	? { v: 1, status: "reject", code: "smoke_rejected_" + label, reason: "policy_gate", summary: "rejected " + label }
	: { v: 1, status: "pass", summary: "smoke passed " + label, score: 1 };
fs.writeFileSync(path.join(m.outputDir, "verdict.json"), JSON.stringify(verdict));
fs.writeFileSync(m.outputManifestPath, JSON.stringify({ verdict: "out/verdict.json" }));
if (reject) process.exit(10);
`;
}

function makeVerifyScript(label: string, logFile: string): string {
	return `import fs from "node:fs";
import path from "node:path";
const label = ${JSON.stringify(label)};
const logFile = ${JSON.stringify(logFile)};
const m = JSON.parse(fs.readFileSync(process.env.PI_FACTORY_INPUT_MANIFEST, "utf8"));
const proposal = JSON.parse(fs.readFileSync(m.inputs.proposal.path, "utf8"));
const smoke = JSON.parse(fs.readFileSync(m.inputs.verdict.path, "utf8"));
fs.appendFileSync(logFile, JSON.stringify({ stage: "verify_" + label, branch: proposal.branch, smokeStatus: smoke.status }) + "\\n");
const verdict = { v: 1, status: "pass", summary: "verified " + label, score: label === "a" ? 0.91 : 0.82 };
fs.writeFileSync(path.join(m.outputDir, "verdict.json"), JSON.stringify(verdict));
fs.writeFileSync(m.outputManifestPath, JSON.stringify({ verdict: "out/verdict.json" }));
`;
}

function makeReportScript(logFile: string): string {
	return `import fs from "node:fs";
import path from "node:path";
const logFile = ${JSON.stringify(logFile)};
const m = JSON.parse(fs.readFileSync(process.env.PI_FACTORY_INPUT_MANIFEST, "utf8"));
const brief = JSON.parse(fs.readFileSync(m.inputs.brief.path, "utf8"));
const branches = {};
for (const branch of ["a", "b"]) {
	const vPort = "verify_" + branch;
	const out = m.inputOutcomes[vPort];
	if (out.state === "present") {
		branches[branch] = { status: "verified", verdict: JSON.parse(fs.readFileSync(m.inputs[vPort].path, "utf8")) };
	} else {
		branches[branch] = { status: "skipped", reason: out.reason, code: out.verdict?.code };
	}
}
const report = { v: 1, tag: brief.tag, branches };
fs.appendFileSync(logFile, JSON.stringify({ stage: "report", branches }) + "\\n");
fs.writeFileSync(path.join(m.outputDir, "report.json"), JSON.stringify(report));
fs.writeFileSync(m.outputManifestPath, JSON.stringify({ report: "out/report.json" }));
`;
}

function buildSymmetricPilotFiles(logFile: string, workflowId = "pilot-sym-wf"): Record<string, string> {
	const adapterProposeA: AgentAdapterSpec = {
		id: "proposer_a",
		kind: "agent",
		role: "proposer_a",
		prompt: "prompts/propose.md",
		readOnly: true,
		inputs: { brief: "x-brief" },
		outputs: { proposal: "x-proposal" },
		timeoutMs: 10_000,
		maxOutputBytes: 16_384,
		maxPromptBytes: 32_768,
		replayPolicy: "never",
	};
	const adapterProposeB: AgentAdapterSpec = {
		id: "proposer_b",
		kind: "agent",
		role: "proposer_b",
		prompt: "prompts/propose.md",
		readOnly: true,
		inputs: { brief: "x-brief" },
		outputs: { proposal: "x-proposal" },
		timeoutMs: 10_000,
		maxOutputBytes: 16_384,
		maxPromptBytes: 32_768,
		replayPolicy: "never",
	};
	const cmdSmokeA: CommandAdapterSpec = {
		id: "smoke_a_cmd",
		kind: "command",
		runtime: "node",
		script: "scripts/smoke_a.mjs",
		inputs: { brief: "x-brief", proposal: "x-proposal" },
		outputs: { verdict: "VerdictRef" },
		timeoutMs: 10_000,
		maxOutputBytes: 16_384,
		rejectExitCodes: [10],
		replayPolicy: "never",
	};
	const cmdSmokeB: CommandAdapterSpec = {
		id: "smoke_b_cmd",
		kind: "command",
		runtime: "node",
		script: "scripts/smoke_b.mjs",
		inputs: { brief: "x-brief", proposal: "x-proposal" },
		outputs: { verdict: "VerdictRef" },
		timeoutMs: 10_000,
		maxOutputBytes: 16_384,
		rejectExitCodes: [10],
		replayPolicy: "never",
	};
	const cmdVerifyA: CommandAdapterSpec = {
		id: "verify_a_cmd",
		kind: "command",
		runtime: "node",
		script: "scripts/verify_a.mjs",
		resource: "verifier",
		inputs: { proposal: "x-proposal", verdict: "VerdictRef" },
		outputs: { verdict: "VerdictRef" },
		timeoutMs: 10_000,
		maxOutputBytes: 16_384,
		replayPolicy: "never",
	};
	const cmdVerifyB: CommandAdapterSpec = {
		id: "verify_b_cmd",
		kind: "command",
		runtime: "node",
		script: "scripts/verify_b.mjs",
		resource: "verifier",
		inputs: { proposal: "x-proposal", verdict: "VerdictRef" },
		outputs: { verdict: "VerdictRef" },
		timeoutMs: 10_000,
		maxOutputBytes: 16_384,
		replayPolicy: "never",
	};
	const cmdReport: CommandAdapterSpec = {
		id: "report_cmd",
		kind: "command",
		runtime: "node",
		script: "scripts/report.mjs",
		inputs: { brief: "x-brief", verify_a: "VerdictRef", verify_b: "VerdictRef" },
		outputs: { report: "x-report" },
		timeoutMs: 10_000,
		maxOutputBytes: 32_768,
		replayPolicy: "never",
	};

	const workflow: WorkflowSpec = {
		id: workflowId,
		label: "Symmetric two-proposer pilot (E5-07c)",
		version: 1,
		isolation: "read_research",
		limits: {
			maxConcurrency: 2,
			maxTotalExpansions: 16,
			maxDepth: 2,
			maxArtifactBytes: 32_768,
		},
		artifacts: {
			"x-brief": { maxBytes: 4_096, format: "json" },
			"x-proposal": { maxBytes: 16_384, format: "json" },
			"x-report": { maxBytes: 32_768, format: "json" },
		},
		inputs: { brief: "x-brief" },
		outputs: { report: "x-report" },
		nodes: [
			{ id: "propose_a", kind: "agent", impl: "adapter", readOnly: true, adapter: "proposer_a", inputs: { brief: "x-brief" }, outputs: { proposal: "x-proposal" } },
			{ id: "propose_b", kind: "agent", impl: "adapter", readOnly: true, adapter: "proposer_b", inputs: { brief: "x-brief" }, outputs: { proposal: "x-proposal" } },
			{ id: "smoke_a", kind: "gate", via: "cmd", adapter: "smoke_a_cmd", inputs: { brief: "x-brief", proposal: "x-proposal" }, outputs: { verdict: "VerdictRef" } },
			{ id: "smoke_b", kind: "gate", via: "cmd", adapter: "smoke_b_cmd", inputs: { brief: "x-brief", proposal: "x-proposal" }, outputs: { verdict: "VerdictRef" } },
			{ id: "verify_a", kind: "gate", via: "cmd", adapter: "verify_a_cmd", inputs: { proposal: "x-proposal", verdict: "VerdictRef" }, outputs: { verdict: "VerdictRef" } },
			{ id: "verify_b", kind: "gate", via: "cmd", adapter: "verify_b_cmd", inputs: { proposal: "x-proposal", verdict: "VerdictRef" }, outputs: { verdict: "VerdictRef" } },
			{ id: "report", kind: "gate", via: "cmd", adapter: "report_cmd", inputs: { brief: "x-brief", verify_a: "VerdictRef", verify_b: "VerdictRef" }, outputs: { report: "x-report" } },
		],
		edges: [
			["$in.brief", "propose_a.brief"],
			["$in.brief", "propose_b.brief"],
			["$in.brief", "smoke_a.brief"],
			["$in.brief", "smoke_b.brief"],
			["propose_a.proposal", "smoke_a.proposal"],
			["propose_b.proposal", "smoke_b.proposal"],
			["propose_a.proposal", "verify_a.proposal"],
			["smoke_a.verdict", "verify_a.verdict", { when: "verdict_pass" }],
			["propose_b.proposal", "verify_b.proposal"],
			["smoke_b.verdict", "verify_b.verdict", { when: "verdict_pass" }],
			["$in.brief", "report.brief"],
			["verify_a.verdict", "report.verify_a", { onSkipped: "pass_outcome" }],
			["verify_b.verdict", "report.verify_b", { onSkipped: "pass_outcome" }],
			["report.report", "$out.report"],
		],
		adapters: {
			proposer_a: adapterProposeA,
			proposer_b: adapterProposeB,
			smoke_a_cmd: cmdSmokeA,
			smoke_b_cmd: cmdSmokeB,
			verify_a_cmd: cmdVerifyA,
			verify_b_cmd: cmdVerifyB,
			report_cmd: cmdReport,
		},
	};

	return {
		[`.factory/workflows/${workflowId}.json`]: `${JSON.stringify(workflow, null, 2)}\n`,
		"prompts/propose.md": "Propose a candidate from the input brief.\n",
		"scripts/smoke_a.mjs": makeSmokeScript("a", logFile),
		"scripts/smoke_b.mjs": makeSmokeScript("b", logFile),
		"scripts/verify_a.mjs": makeVerifyScript("a", logFile),
		"scripts/verify_b.mjs": makeVerifyScript("b", logFile),
		"scripts/report.mjs": makeReportScript(logFile),
	};
}

async function setupAuthorizedPilot(name: string, workflowId = "pilot-sym-wf") {
	const sb = makeSandbox(name);
	const logFile = path.join(sb.root, "events.jsonl");
	const binA = path.join(sb.binDir, "proposer-a.mjs");
	const binB = path.join(sb.binDir, "proposer-b.mjs");
	makeFakeAgentScript(binA, "a", logFile);
	makeFakeAgentScript(binB, "b", logFile);

	const policy = createDefaultLocalPolicy({
		resources: { verifier: 1 },
		limits: {
			maxConcurrency: 2,
			maxTotalExpansions: 64,
			maxDepth: 8,
			maxArtifactBytes: 65_536,
			maxPromptBytes: 65_536,
			maxAdapterTimeoutMs: 60_000,
			maxStdioBytes: 256_000,
		},
		roles: {
			proposer_a: { role: "proposer_a", runner: "cli:agy", model: "cli:agy/gemini-helium-high", binaryPath: binA, timeoutMs: 10_000, maxOutputBytes: 16_384, maxPromptBytes: 32_768 },
			proposer_b: { role: "proposer_b", runner: "cli:agy", model: "cli:agy/gemini-helium-high", binaryPath: binB, timeoutMs: 10_000, maxOutputBytes: 16_384, maxPromptBytes: 32_768 },
		},
	});
	writePolicy(sb.policyPath, policy);

	const flowMgr = new FlowManager(sb.repoDir);
	flowMgr.initProject({ preset: "git-hybrid" });
	const commit = commitFiles(sb.repoDir, sb.homeDir, buildSymmetricPilotFiles(logFile, workflowId), "init symmetric pilot");

	const builder = createBundlePreviewBuilder();
	const previewBundle = await builder.buildPreview({
		repoRoot: sb.repoDir,
		workflowId,
		rev: commit,
		policy,
	});
	const approve = () => {
		for (const s of previewBundle.manifest.specs) {
			flowMgr.store.approveSpec(s.id, s.sha256);
		}
		const trust = createTrustStore({ receiptsDir: path.join(sb.stateDir, "receipts"), repoRoot: sb.repoDir });
		trust.writeReceipt({
			version: 1,
			receiptId: `rcpt-${name}`,
			repoId: previewBundle.manifest.repoId,
			commitSha: previewBundle.manifest.commitSha,
			workflowId: previewBundle.manifest.workflowId,
			workflowSha256: previewBundle.manifest.workflowSha256,
			bundleSha256: previewBundle.manifest.bundleSha256,
			policySha256: previewBundle.manifest.policySha256,
			approvedBy: "human",
			approvedAt: new Date().toISOString(),
		});
	};
	approve();

	const manager = new WorkflowManager(sb.repoDir, {
		stateDir: sb.stateDir,
		policyPath: sb.policyPath,
		homeDir: sb.homeDir,
		env: sb.env,
		store: flowMgr.store,
	});

	return { ...sb, logFile, policy, commit, flowMgr, manager, workflowId, previewBundle };
}

function runNodeScript(script: string, env: NodeJS.ProcessEnv, timeoutMs = 15_000): Promise<{ code: number | null; stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
			cwd: process.cwd(),
			env,
			stdio: ["ignore", "pipe", "pipe"],
			detached: true,
		});
		trackedChildren.add(child);
		let stdout = "";
		let stderr = "";
		const timer = setTimeout(() => {
			try {
				if (child.pid) process.kill(-child.pid, "SIGKILL");
			} catch {
				// ignore
			}
			reject(new Error(`subprocess timed out after ${timeoutMs}ms\nstderr: ${stderr}`));
		}, timeoutMs);
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (d) => (stdout += d));
		child.stderr.on("data", (d) => (stderr += d));
		child.once("error", (err) => {
			clearTimeout(timer);
			trackedChildren.delete(child);
			reject(err);
		});
		child.once("exit", (code) => {
			clearTimeout(timer);
			trackedChildren.delete(child);
			resolve({ code, stdout, stderr });
		});
	});
}

function snapshotTree(rootDir: string): string {
	const entries: string[] = [];
	const walk = (dir: string): void => {
		if (!fs.existsSync(dir)) return;
		const st = fs.lstatSync(dir);
		if (st.isSymbolicLink()) {
			entries.push(`L:${path.relative(rootDir, dir)}->${fs.readlinkSync(dir)}`);
			return;
		}
		entries.push(`D:${path.relative(rootDir, dir)}:${(st.mode & 0o777).toString(8)}`);
		const names = fs.readdirSync(dir).sort();
		for (const name of names) {
			const full = path.join(dir, name);
			const fst = fs.lstatSync(full);
			if (fst.isDirectory()) walk(full);
			else if (fst.isSymbolicLink()) entries.push(`L:${path.relative(rootDir, full)}->${fs.readlinkSync(full)}`);
			else if (fst.isFile()) {
				const hash = sha256Hex(fs.readFileSync(full));
				entries.push(`F:${path.relative(rootDir, full)}:${(fst.mode & 0o777).toString(8)}:${fst.size}:${Math.trunc(fst.mtimeMs)}:${hash}`);
			} else {
				entries.push(`O:${path.relative(rootDir, full)}:${fst.mode}`);
			}
		}
	};
	walk(rootDir);
	return entries.join("\n");
}

function waitForFile(filePath: string, timeoutMs = 10_000): Promise<void> {
	const start = Date.now();
	return new Promise((resolve, reject) => {
		const check = () => {
			if (fs.existsSync(filePath)) return resolve();
			if (Date.now() - start > timeoutMs) return reject(new Error(`timed out waiting for ${filePath}`));
			setTimeout(check, 20);
		};
		check();
	});
}

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

describe("E5-07c durable inputs, resume by flow ID, and read-only status", () => {
	it("runs symmetric pilot with inputFiles, deletes original, resumes in fresh process by flowId only with zero duplicated work", async () => {
		const fx = await setupAuthorizedPilot("sym-inputfiles");
		const flowId = "sym-pilot-flow";
		const secretInputName = "TOP_SECRET_LOCAL_BRIEF_NAME.json";
		const briefPath = path.join(fx.inputDir, secretInputName);
		const briefPayload = JSON.stringify({ tag: "pilot-07c", rejectA: true, rejectB: false });
		fs.writeFileSync(briefPath, briefPayload, { mode: 0o600 });

		const runRes = await fx.manager.run({
			flowId,
			workflowId: fx.workflowId,
			rev: fx.commit,
			inputFiles: { brief: briefPath },
		});
		assert.equal(runRes.status, "completed");
		assert.ok(runRes.outputs.report);

		// No raw source path or content persisted in checkpoint.json.
		const cpRaw = fs.readFileSync(runRes.checkpointPath, "utf8");
		assert.equal(cpRaw.includes(secretInputName), false);
		assert.equal(cpRaw.includes(fx.inputDir), false);
		assert.equal(cpRaw.includes("TOP_SECRET"), false);
		assert.equal(cpRaw.includes("pilot-07c"), false);

		const cpObj = JSON.parse(cpRaw) as FlowCheckpoint;
		assert.ok(cpObj.workflowMeta?.inputs?.brief);
		assert.equal(cpObj.workflowMeta?.inputs?.brief.kind, "x-brief");
		assert.equal(cpObj.workflowMeta?.inputs?.brief.sha256, sha256Hex(briefPayload));

		// Read report content and exact invocation counts before deleting original file.
		const store = fx.manager.openArtifactStore(flowId);
		const reportBytes = await store.readVerifiedBytes(runRes.outputs.report, "x-report");
		assert.equal(reportBytes.ok, true);
		const reportJson = JSON.parse(Buffer.from(reportBytes.bytes).toString("utf8"));
		assert.equal(reportJson.branches.a.status, "skipped");
		assert.equal(reportJson.branches.a.code, "smoke_rejected_a");
		assert.equal(reportJson.branches.b.status, "verified");
		assert.equal(reportJson.branches.b.verdict.score, 0.82);

		const eventsBefore = readJsonLines(fx.logFile);
		assert.equal(eventsBefore.filter((e) => e.stage === "a").length, 1);
		assert.equal(eventsBefore.filter((e) => e.stage === "b").length, 1);
		assert.equal(eventsBefore.filter((e) => e.stage === "smoke_a").length, 1);
		assert.equal(eventsBefore.filter((e) => e.stage === "smoke_b").length, 1);
		assert.equal(eventsBefore.filter((e) => e.stage === "verify_a").length, 0);
		assert.equal(eventsBefore.filter((e) => e.stage === "verify_b").length, 1);
		assert.equal(eventsBefore.filter((e) => e.stage === "report").length, 1);

		// Delete original file completely!
		fs.unlinkSync(briefPath);
		assert.equal(fs.existsSync(briefPath), false);

		// Fresh Node process resume by flowId ONLY.
		const childRes = await runNodeScript(
			`import { WorkflowManager } from ${JSON.stringify(MANAGER_MODULE_PATH)};
			const m = new WorkflowManager(${JSON.stringify(fx.repoDir)}, {
				stateDir: ${JSON.stringify(fx.stateDir)},
				policyPath: ${JSON.stringify(fx.policyPath)},
				homeDir: ${JSON.stringify(fx.homeDir)},
			});
			const res = await m.resume({ flowId: ${JSON.stringify(flowId)} });
			process.stdout.write(JSON.stringify({ status: res.status, error: res.error, report: res.outputs.report }));`,
			fx.env,
		);
		assert.equal(childRes.code, 0, childRes.stderr);
		const parsed = JSON.parse(childRes.stdout) as { status: string; error?: string; report: ArtifactHandle };
		assert.equal(parsed.status, "completed", `expected completed, got ${parsed.status}: ${parsed.error}`);
		assert.deepEqual(parsed.report, runRes.outputs.report);

		// Zero duplicated work.
		const eventsAfter = readJsonLines(fx.logFile);
		assert.equal(eventsAfter.length, eventsBefore.length);
	});

	it("preserves existing handle callers and lets them resume by flowId only without resupplying handles", async () => {
		const fx = await setupAuthorizedPilot("handle-caller");
		const flowId = "handle-pilot-flow";
		const store = fx.manager.openArtifactStore(flowId);
		const brief = await store.publishArtifact({
			port: "brief",
			kind: "x-brief",
			id: "brief.v1",
			data: JSON.stringify({ tag: "handle-mode", rejectA: false, rejectB: true }),
			artifactTypes: { "x-brief": { maxBytes: 4_096, format: "json" } },
		});
		assert.equal(brief.ok, true);

		const runRes = await fx.manager.run({
			flowId,
			workflowId: fx.workflowId,
			rev: fx.commit,
			inputs: { brief: brief.handle },
		});
		assert.equal(runRes.status, "completed");
		const eventsBefore = readJsonLines(fx.logFile).length;

		// Fresh process resume by flowId ONLY.
		const childRes = await runNodeScript(
			`import { WorkflowManager } from ${JSON.stringify(MANAGER_MODULE_PATH)};
			const m = new WorkflowManager(${JSON.stringify(fx.repoDir)}, {
				stateDir: ${JSON.stringify(fx.stateDir)},
				policyPath: ${JSON.stringify(fx.policyPath)},
				homeDir: ${JSON.stringify(fx.homeDir)},
			});
			const res = await m.resume({ flowId: ${JSON.stringify(flowId)} });
			process.stdout.write(JSON.stringify({ status: res.status, reportSha: res.outputs.report.sha256 }));`,
			fx.env,
		);
		assert.equal(childRes.code, 0, childRes.stderr);
		const parsed = JSON.parse(childRes.stdout) as { status: string; reportSha: string };
		assert.equal(parsed.status, "completed");
		assert.equal(parsed.reportSha, runRes.outputs.report.sha256);
		assert.equal(readJsonLines(fx.logFile).length, eventsBefore);

		// Matching handle override succeeds; wrong handle override fails closed.
		const okOverride = await fx.manager.resume({ flowId, inputs: { brief: brief.handle } });
		assert.equal(okOverride.status, "completed");

		const otherBrief = await store.publishArtifact({
			port: "brief",
			kind: "x-brief",
			id: "brief.v2",
			data: JSON.stringify({ tag: "wrong", rejectA: true, rejectB: true }),
			artifactTypes: { "x-brief": { maxBytes: 4_096, format: "json" } },
		});
		assert.equal(otherBrief.ok, true);
		await assert.rejects(
			() => fx.manager.resume({ flowId, inputs: { brief: otherBrief.handle } }),
			(err: unknown) => err instanceof WorkflowManagerError && err.code === "checkpoint_mismatch",
		);
	});

	it("rejects unsafe/invalid inputFiles and enforces authorization before touching input files", async () => {
		const fx = await setupAuthorizedPilot("input-negatives");
		const goodBrief = path.join(fx.inputDir, "good.json");
		fs.writeFileSync(goodBrief, JSON.stringify({ tag: "ok", rejectA: true, rejectB: true }), { mode: 0o600 });

		// 1. Symlink file
		const symlinkFile = path.join(fx.inputDir, "brief-link.json");
		fs.symlinkSync(goodBrief, symlinkFile);
		await assert.rejects(
			() => fx.manager.run({ flowId: "neg-symlink", workflowId: fx.workflowId, rev: fx.commit, inputFiles: { brief: symlinkFile } }),
			(err: unknown) => err instanceof WorkflowManagerError && err.code === "invalid_input",
		);
		assert.equal(fs.existsSync(fx.manager.flowPaths("neg-symlink").checkpointPath), false);

		// 2. Symlink parent directory
		const realSub = path.join(fx.inputDir, "real-sub");
		fs.mkdirSync(realSub, { mode: 0o700 });
		fs.writeFileSync(path.join(realSub, "b.json"), JSON.stringify({ tag: "ok", rejectA: true, rejectB: true }), { mode: 0o600 });
		const linkSub = path.join(fx.inputDir, "link-sub");
		fs.symlinkSync(realSub, linkSub);
		await assert.rejects(
			() => fx.manager.run({ flowId: "neg-symlink-dir", workflowId: fx.workflowId, rev: fx.commit, inputFiles: { brief: path.join(linkSub, "b.json") } }),
			(err: unknown) => err instanceof WorkflowManagerError && err.code === "invalid_input",
		);

		// 3. Traversal segment (keep raw unnormalized '..' — path.join would strip it before reaching the manager)
		const traversal = `${realSub}/../good.json`;
		await assert.rejects(
			() => fx.manager.run({ flowId: "neg-traversal", workflowId: fx.workflowId, rev: fx.commit, inputFiles: { brief: traversal } }),
			(err: unknown) => err instanceof WorkflowManagerError && err.code === "invalid_input",
		);

		// 4. FIFO (must reject promptly without hanging)
		const fifoPath = path.join(fx.inputDir, "brief.fifo");
		execFileSync("mkfifo", [fifoPath], { timeout: 5_000 });
		await assert.rejects(
			() => fx.manager.run({ flowId: "neg-fifo", workflowId: fx.workflowId, rev: fx.commit, inputFiles: { brief: fifoPath } }),
			(err: unknown) => err instanceof WorkflowManagerError && err.code === "invalid_input",
		);

		// 5. Directory
		await assert.rejects(
			() => fx.manager.run({ flowId: "neg-dir", workflowId: fx.workflowId, rev: fx.commit, inputFiles: { brief: realSub } }),
			(err: unknown) => err instanceof WorkflowManagerError && err.code === "invalid_input",
		);

		// 6. Hardlink
		const hardlinkPath = path.join(fx.inputDir, "brief-hardlink.json");
		fs.linkSync(goodBrief, hardlinkPath);
		await assert.rejects(
			() => fx.manager.run({ flowId: "neg-hardlink", workflowId: fx.workflowId, rev: fx.commit, inputFiles: { brief: hardlinkPath } }),
			(err: unknown) => err instanceof WorkflowManagerError && err.code === "invalid_input",
		);
		fs.unlinkSync(hardlinkPath);

		// 7. Oversized file (> 4096 bytes declared for x-brief)
		const bigBrief = path.join(fx.inputDir, "big.json");
		fs.writeFileSync(bigBrief, JSON.stringify({ tag: "big", pad: "x".repeat(5_000) }), { mode: 0o600 });
		await assert.rejects(
			() => fx.manager.run({ flowId: "neg-big", workflowId: fx.workflowId, rev: fx.commit, inputFiles: { brief: bigBrief } }),
			(err: unknown) => err instanceof WorkflowManagerError && err.code === "invalid_input",
		);

		// 8. Malformed JSON for format: "json"
		const badJson = path.join(fx.inputDir, "bad.json");
		fs.writeFileSync(badJson, "{ not valid json", { mode: 0o600 });
		await assert.rejects(
			() => fx.manager.run({ flowId: "neg-badjson", workflowId: fx.workflowId, rev: fx.commit, inputFiles: { brief: badJson } }),
			(err: unknown) => err instanceof WorkflowManagerError && err.code === "invalid_input",
		);

		// 9. Private control file (policyPath) and .git file
		await assert.rejects(
			() => fx.manager.run({ flowId: "neg-policy", workflowId: fx.workflowId, rev: fx.commit, inputFiles: { brief: fx.policyPath } }),
			(err: unknown) => err instanceof WorkflowManagerError && err.code === "invalid_input",
		);
		await assert.rejects(
			() => fx.manager.run({ flowId: "neg-git", workflowId: fx.workflowId, rev: fx.commit, inputFiles: { brief: path.join(fx.repoDir, ".git", "HEAD") } }),
			(err: unknown) => err instanceof WorkflowManagerError && err.code === "invalid_input",
		);

		// 10. Undeclared port and missing port and overlapping inputs+inputFiles
		await assert.rejects(
			() => fx.manager.run({ flowId: "neg-extra", workflowId: fx.workflowId, rev: fx.commit, inputFiles: { brief: goodBrief, extra: goodBrief } }),
			(err: unknown) => err instanceof WorkflowManagerError && err.code === "invalid_input",
		);
		await assert.rejects(
			() => fx.manager.run({ flowId: "neg-missing", workflowId: fx.workflowId, rev: fx.commit, inputFiles: {} }),
			(err: unknown) => err instanceof WorkflowManagerError && err.code === "missing_input",
		);
		const store = fx.manager.openArtifactStore("neg-overlap");
		const h = await store.publishArtifact({ port: "brief", kind: "x-brief", id: "b1", data: JSON.stringify({ tag: "o", rejectA: true, rejectB: true }) });
		assert.equal(h.ok, true);
		await assert.rejects(
			() => fx.manager.run({ flowId: "neg-overlap", workflowId: fx.workflowId, rev: fx.commit, inputs: { brief: h.handle }, inputFiles: { brief: goodBrief } }),
			(err: unknown) => err instanceof WorkflowManagerError && err.code === "invalid_input",
		);

		// 11. Authorization MUST run before touching inputFiles (revoked receipt beats missing/FIFO input).
		const trust = createTrustStore({ receiptsDir: path.join(fx.stateDir, "receipts"), repoRoot: fx.repoDir });
		trust.revokeReceipt(fx.previewBundle.manifest.repoId, fx.workflowId);
		await assert.rejects(
			() => fx.manager.run({ flowId: "neg-unauth-first", workflowId: fx.workflowId, rev: fx.commit, inputFiles: { brief: fifoPath } }),
			(err: unknown) => err instanceof WorkflowManagerError && err.code === "missing_receipt",
		);
		assert.equal(readJsonLines(fx.logFile).length, 0);
	});

	it("fails closed on tampered/swapped inputs, wrong caller inputFiles override, and revoked authorization on resume", async () => {
		const fx = await setupAuthorizedPilot("tamper-resume");
		const flowId = "tamper-flow";
		const briefPath = path.join(fx.inputDir, "brief.json");
		const origBytes = JSON.stringify({ tag: "orig", rejectA: true, rejectB: true });
		fs.writeFileSync(briefPath, origBytes, { mode: 0o600 });

		const runRes = await fx.manager.run({
			flowId,
			workflowId: fx.workflowId,
			rev: fx.commit,
			inputFiles: { brief: briefPath },
		});
		assert.equal(runRes.status, "completed");
		const eventsBefore = readJsonLines(fx.logFile).length;

		// Matching inputFiles override succeeds cleanly without mutating or rerunning.
		const matchRes = await fx.manager.resume({ flowId, inputFiles: { brief: briefPath } });
		assert.equal(matchRes.status, "completed");
		assert.equal(readJsonLines(fx.logFile).length, eventsBefore);

		// Mismatched inputFiles override fails closed.
		const otherBrief = path.join(fx.inputDir, "other.json");
		fs.writeFileSync(otherBrief, JSON.stringify({ tag: "other", rejectA: true, rejectB: true }), { mode: 0o600 });
		await assert.rejects(
			() => fx.manager.resume({ flowId, inputFiles: { brief: otherBrief } }),
			(err: unknown) => err instanceof WorkflowManagerError && err.code === "checkpoint_mismatch",
		);

		// Delete original; healthy resume still passes.
		fs.unlinkSync(briefPath);
		const cp = JSON.parse(fs.readFileSync(runRes.checkpointPath, "utf8")) as FlowCheckpoint;
		const inputHandle = cp.workflowMeta!.inputs!.brief;
		const inputPayloadAbs = path.join(fx.manager.flowPaths(flowId).artifactsDir, inputHandle.path!);
		const savedPayload = fs.readFileSync(inputPayloadAbs);
		const savedMode = fs.lstatSync(inputPayloadAbs).mode & 0o777;

		// Tampered persisted input payload bytes -> status reports completed_corrupt AND resume fails closed.
		try {
			fs.chmodSync(inputPayloadAbs, 0o600);
			fs.writeFileSync(inputPayloadAbs, JSON.stringify({ tag: "TAMPERED", rejectA: true, rejectB: true }));
			const corruptSt = await fx.manager.status(flowId);
			assert.ok(corruptSt);
			assert.equal(corruptSt.recordedStatus, "completed");
			assert.equal(corruptSt.effectiveStatus, "completed_corrupt");
			assert.equal(corruptSt.artifacts.state, "failed");
			assert.ok(corruptSt.artifacts.issues.some((i) => i.scope === "input" && i.name === "brief"));
			await assert.rejects(
				() => fx.manager.resume({ flowId }),
				(err: unknown) => err instanceof WorkflowManagerError && err.code === "invalid_input",
			);
		} finally {
			fs.chmodSync(inputPayloadAbs, 0o600);
			fs.writeFileSync(inputPayloadAbs, savedPayload);
			fs.chmodSync(inputPayloadAbs, savedMode);
		}

		// Tampered report output artifact -> status reports completed_corrupt.
		const reportHandle = runRes.outputs.report;
		const reportAbs = path.join(fx.manager.flowPaths(flowId).artifactsDir, reportHandle.path!);
		const savedReport = fs.readFileSync(reportAbs);
		const savedReportMode = fs.lstatSync(reportAbs).mode & 0o777;
		try {
			fs.chmodSync(reportAbs, 0o600);
			fs.writeFileSync(reportAbs, JSON.stringify({ v: 1, tag: "corrupt" }));
			const stOut = await fx.manager.status(flowId);
			assert.ok(stOut);
			assert.equal(stOut.recordedStatus, "completed");
			assert.equal(stOut.effectiveStatus, "completed_corrupt");
			assert.equal(stOut.artifacts.state, "failed");
			assert.ok(stOut.artifacts.issues.some((i) => i.scope === "output"));
		} finally {
			fs.chmodSync(reportAbs, 0o600);
			fs.writeFileSync(reportAbs, savedReport);
			fs.chmodSync(reportAbs, savedReportMode);
		}

		// Revoked receipt on resume fails closed even though checkpoint says completed.
		const trust = createTrustStore({ receiptsDir: path.join(fx.stateDir, "receipts"), repoRoot: fx.repoDir });
		trust.revokeReceipt(fx.previewBundle.manifest.repoId, fx.workflowId);
		await assert.rejects(
			() => fx.manager.resume({ flowId }),
			(err: unknown) => err instanceof WorkflowManagerError && err.code === "missing_receipt",
		);
		assert.equal(readJsonLines(fx.logFile).length, eventsBefore);
	});

	it("handles legacy input-bearing checkpoints safely and marks them completed_unverified in status", async () => {
		const fx = await setupAuthorizedPilot("legacy-cp");
		const flowId = "legacy-flow";
		const briefPath = path.join(fx.inputDir, "brief.json");
		fs.writeFileSync(briefPath, JSON.stringify({ tag: "legacy", rejectA: true, rejectB: true }), { mode: 0o600 });

		const runRes = await fx.manager.run({
			flowId,
			workflowId: fx.workflowId,
			rev: fx.commit,
			inputFiles: { brief: briefPath },
		});
		assert.equal(runRes.status, "completed");
		const eventsBefore = readJsonLines(fx.logFile).length;

		// Simulate legacy checkpoint written before E5-07c (no workflowMeta.inputs, only inputHashes).
		const cp = JSON.parse(fs.readFileSync(runRes.checkpointPath, "utf8")) as FlowCheckpoint;
		const origHandle = cp.workflowMeta!.inputs!.brief;
		delete cp.workflowMeta!.inputs;
		fs.writeFileSync(runRes.checkpointPath, `${JSON.stringify(cp, null, 2)}\n`, { mode: 0o600 });

		const st = await fx.manager.status(flowId);
		assert.ok(st);
		assert.equal(st.recordedStatus, "completed");
		assert.equal(st.effectiveStatus, "completed_unverified");
		assert.equal(st.artifacts.state, "unverified");
		assert.ok(st.artifacts.unverifiedReasons.includes("legacy_inputs_not_persisted"));

		// resume by flowId only MUST refuse with actionable missing_input.
		await assert.rejects(
			() => fx.manager.resume({ flowId }),
			(err: unknown) => err instanceof WorkflowManagerError && err.code === "missing_input" && err.message.includes("legacy"),
		);

		// resume with inputFiles on legacy input checkpoint MUST refuse (cannot invent handle id/path).
		await assert.rejects(
			() => fx.manager.resume({ flowId, inputFiles: { brief: briefPath } }),
			(err: unknown) => err instanceof WorkflowManagerError && err.code === "missing_input" && err.message.includes("legacy"),
		);

		// resume with original matching handle succeeds without replay.
		const resumed = await fx.manager.resume({ flowId, inputs: { brief: origHandle } });
		assert.equal(resumed.status, "completed");
		assert.equal(readJsonLines(fx.logFile).length, eventsBefore);
	});

	it("reports live/orphaned/unknown ownership, cancelling vs aborted teardown, dispatch_possible, and stays strictly read-only", async () => {
		const fx = await setupAuthorizedPilot("status-readonly");
		const flowId = "status-flow";
		const briefPath = path.join(fx.inputDir, "brief.json");
		fs.writeFileSync(briefPath, JSON.stringify({ tag: "st", rejectA: true, rejectB: false }), { mode: 0o600 });

		const runRes = await fx.manager.run({
			flowId,
			workflowId: fx.workflowId,
			rev: fx.commit,
			inputFiles: { brief: briefPath },
		});
		assert.equal(runRes.status, "completed");

		// 1. Healthy completed flow + before/after immutability check on constructor, status, listFlows.
		const snapBefore = snapshotTree(fx.stateDir);
		const reader = new WorkflowManager(fx.repoDir, {
			stateDir: fx.stateDir,
			policyPath: fx.policyPath,
			homeDir: fx.homeDir,
			env: fx.env,
		});
		const st = await reader.status(flowId);
		const list = await reader.listFlows();
		const snapAfter = snapshotTree(fx.stateDir);
		assert.equal(snapAfter, snapBefore, "constructor, status, and listFlows must not mutate stateDir");

		assert.ok(st);
		assert.equal(st.recordedStatus, "completed");
		assert.equal(st.effectiveStatus, "completed_verified");
		assert.equal(st.ownership.state, "none");
		assert.equal(st.teardown.state, "not_requested");
		assert.equal(st.artifacts.state, "verified");
		assert.equal(st.retainedCapacity.count, 0);
		assert.equal(st.processIdentity.unresolvedCount, 0);
		assert.equal(list.length, 1);
		assert.equal(list[0]!.flowId, flowId);

		// 2. Dead manager (orphaned lock) + running checkpoint + dispatch_possible attempt.
		const orphanFlowId = "orphan-flow";
		const orphanFp = fx.manager.flowPaths(orphanFlowId);
		fs.mkdirSync(orphanFp.artifactsDir, { recursive: true, mode: 0o700 });
		const orphanLockDir = path.join(fx.manager.paths.repoLocksDir, `flow-${orphanFlowId}.lock`);
		fs.mkdirSync(orphanLockDir, { recursive: true, mode: 0o700 });
		const deadPid = 2_000_000_001; // non-existent local PID
		fs.writeFileSync(
			path.join(orphanLockDir, "owner.json"),
			JSON.stringify({ pid: deadPid, host: os.hostname(), createdAt: "2026-12-20T00:00:00.000Z", token: "tok", name: `flow-${orphanFlowId}` }),
			{ mode: 0o600 },
		);
		const orphanDispatchDigest = "1".repeat(64);
		const orphanDispatchAttId = createAttemptId(orphanFlowId, "verify_b", 1, orphanDispatchDigest);
		const orphanCp: FlowCheckpoint = {
			version: 1,
			flowId: orphanFlowId,
			workflowId: fx.workflowId,
			workflowSha256: fx.previewBundle.manifest.workflowSha256,
			isolation: "read_research",
			status: "running",
			nodes: {},
			tickets: {},
			createdAt: "2026-12-20T00:00:00.000Z",
			updatedAt: "2026-12-20T00:00:00.000Z",
			workflowMeta: {
				repoId: fx.previewBundle.manifest.repoId,
				commitSha: fx.commit,
				bundleSha256: fx.previewBundle.manifest.bundleSha256,
				policySha256: fx.previewBundle.manifest.policySha256,
				receiptDigest: "0".repeat(64),
				inputHashes: {},
				attempts: {
					[orphanDispatchAttId]: {
						identity: {
							flowId: orphanFlowId,
							nodeKey: "verify_b",
							attemptNumber: 1,
							attemptId: orphanDispatchAttId,
							inputDigest: orphanDispatchDigest,
							bundleSha256: fx.previewBundle.manifest.bundleSha256,
							policySha256: fx.previewBundle.manifest.policySha256,
						},
						replayPolicy: "never",
						status: "running",
						spawnState: "dispatch_possible",
					},
				},
			},
		};
		fs.writeFileSync(orphanFp.checkpointPath, `${JSON.stringify(orphanCp, null, 2)}\n`, { mode: 0o600 });

		const snapOrphanBefore = snapshotTree(fx.stateDir);
		const orphanSt = await reader.status(orphanFlowId);
		assert.equal(snapshotTree(fx.stateDir), snapOrphanBefore, "status must not reclaim orphaned lock or repair checkpoint");
		assert.ok(orphanSt);
		assert.equal(orphanSt.recordedStatus, "running");
		assert.equal(orphanSt.ownership.state, "orphaned");
		assert.equal(orphanSt.processIdentity.unresolvedCount, 1);
		assert.equal(orphanSt.effectiveStatus, "needs_you");

		// 3. Unknown ownership (remote host)
		fs.writeFileSync(
			path.join(orphanLockDir, "owner.json"),
			JSON.stringify({ pid: 12345, host: "other-host.invalid", createdAt: "2026-12-20T00:00:00.000Z", token: "tok", name: `flow-${orphanFlowId}` }),
			{ mode: 0o600 },
		);
		delete orphanCp.workflowMeta!.attempts![orphanDispatchAttId];
		fs.writeFileSync(orphanFp.checkpointPath, `${JSON.stringify(orphanCp, null, 2)}\n`, { mode: 0o600 });
		const unknownSt = await reader.status(orphanFlowId);
		assert.ok(unknownSt);
		assert.equal(unknownSt.ownership.state, "unknown");
		assert.equal(unknownSt.effectiveStatus, "ownership_unknown");

		// 4. Live ownership held by another process + cancellation requested vs confirmed teardown.
		const readyFile = path.join(fx.root, "holder-ready");
		const stopFile = path.join(fx.root, "holder-stop");
		const holder = spawn(
			process.execPath,
			[
				"-e",
				`const fs = require("node:fs");
				fs.writeFileSync(${JSON.stringify(readyFile)}, String(process.pid));
				const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(stopFile)})) { clearInterval(t); process.exit(0); } }, 20);`,
			],
			{ detached: true, stdio: "ignore" },
		);
		trackedChildren.add(holder);
		try {
			await waitForFile(readyFile);
			assert.ok(holder.pid && isPidAlive(holder.pid));
			fs.writeFileSync(
				path.join(orphanLockDir, "owner.json"),
				JSON.stringify({ pid: holder.pid, host: os.hostname(), createdAt: "2026-12-20T00:00:00.000Z", token: "tok", name: `flow-${orphanFlowId}` }),
				{ mode: 0o600 },
			);
			const liveSt = await reader.status(orphanFlowId);
			assert.ok(liveSt);
			assert.equal(liveSt.ownership.state, "live");
			assert.equal(liveSt.ownership.isCurrentProcess, false);
			assert.equal(liveSt.ownership.pid, holder.pid);
			assert.equal(liveSt.effectiveStatus, "running");

			// Write cancel.json while live owner is still running -> cancelling, NOT confirmed_stopped.
			fs.writeFileSync(
				orphanFp.cancelPath,
				JSON.stringify({ v: 1, flowId: orphanFlowId, repoId: fx.previewBundle.manifest.repoId, reason: "operator_cancelled", requestedAt: "2026-12-20T00:01:00.000Z", requestedBy: "op" }),
				{ mode: 0o600 },
			);
			const cancellingSt = await reader.status(orphanFlowId);
			assert.ok(cancellingSt);
			assert.equal(cancellingSt.cancellation.cancelled, true);
			assert.equal(cancellingSt.teardown.requested, true);
			assert.equal(cancellingSt.teardown.state, "in_progress");
			assert.equal(cancellingSt.effectiveStatus, "cancelling");

			// Stop live owner, mark checkpoint aborted, remove lock -> confirmed_stopped + aborted.
			fs.writeFileSync(stopFile, "1");
			await new Promise<void>((resolve) => holder.once("exit", () => resolve()));
			fs.rmSync(orphanLockDir, { recursive: true, force: true });
			orphanCp.status = "aborted";
			fs.writeFileSync(orphanFp.checkpointPath, `${JSON.stringify(orphanCp, null, 2)}\n`, { mode: 0o600 });
			const abortedSt = await reader.status(orphanFlowId);
			assert.ok(abortedSt);
			assert.equal(abortedSt.teardown.state, "confirmed_stopped");
			assert.equal(abortedSt.effectiveStatus, "aborted");
		} finally {
			fs.writeFileSync(stopFile, "1");
			if (holder.exitCode === null && holder.signalCode === null) {
				await new Promise<void>((resolve) => {
					const t = setTimeout(() => {
						try {
							if (holder.pid) process.kill(-holder.pid, "SIGKILL");
						} catch {
							// ignore
						}
						resolve();
					}, 2_000);
					holder.once("exit", () => {
						clearTimeout(t);
						resolve();
					});
				});
			}
			trackedChildren.delete(holder);
		}
	});

	it("detects swapped port handles and flags stranded leases/live children/symlinked artifactsDir", async () => {
		const fx = await setupAuthorizedPilot("midrun-and-edges");
		const flowId = "swapped-port-flow";
		const store = fx.manager.openArtifactStore(flowId);
		const wrongPort = await store.publishArtifact({
			port: "other",
			kind: "x-brief",
			id: "other-brief",
			data: JSON.stringify({ tag: "wrong-port", rejectA: true, rejectB: true }),
			artifactTypes: { "x-brief": { maxBytes: 4_096, format: "json" } },
		});
		assert.equal(wrongPort.ok, true);

		// Swapped port handle rejected on run() before checkpoint creation.
		await assert.rejects(
			() => fx.manager.run({ flowId, workflowId: fx.workflowId, rev: fx.commit, inputs: { brief: wrongPort.handle } }),
			(err: unknown) => err instanceof WorkflowManagerError && err.code === "invalid_input",
		);
		assert.equal(fs.existsSync(fx.manager.flowPaths(flowId).checkpointPath), false);

		// Valid run with inputFiles, then delete original and verify completed checkpoint with stranded terminal lease.
		const briefPath = path.join(fx.inputDir, "mid.json");
		fs.writeFileSync(briefPath, JSON.stringify({ tag: "mid", rejectA: true, rejectB: false }), { mode: 0o600 });
		const runRes = await fx.manager.run({
			flowId: "stranded-flow",
			workflowId: fx.workflowId,
			rev: fx.commit,
			inputFiles: { brief: briefPath },
		});
		assert.equal(runRes.status, "completed");
		fs.unlinkSync(briefPath);

		// Inject a swapped port handle into checkpoint.workflowMeta.inputs AND update inputHashes to match:
		// resume() and status() MUST both fail closed on port mismatch!
		const cpPath = runRes.checkpointPath;
		const savedCpRaw = fs.readFileSync(cpPath, "utf8");
		try {
			const cp = JSON.parse(savedCpRaw) as FlowCheckpoint;
			const otherStore = fx.manager.openArtifactStore("stranded-flow");
			const otherPortArt = await otherStore.publishArtifact({
				port: "other",
				kind: "x-brief",
				id: "other-port",
				data: JSON.stringify({ tag: "swap", rejectA: true, rejectB: true }),
				artifactTypes: { "x-brief": { maxBytes: 4_096, format: "json" } },
			});
			assert.equal(otherPortArt.ok, true);
			cp.workflowMeta!.inputs!.brief = otherPortArt.handle;
			cp.workflowMeta!.inputHashes!.brief = sha256Hex(
				canonicalJson({ kind: otherPortArt.handle.kind, id: otherPortArt.handle.id, sha256: otherPortArt.handle.sha256, bytes: otherPortArt.handle.bytes ?? null }),
			);
			fs.writeFileSync(cpPath, `${JSON.stringify(cp, null, 2)}\n`, { mode: 0o600 });

			const swappedSt = await fx.manager.status("stranded-flow");
			assert.ok(swappedSt);
			assert.equal(swappedSt.effectiveStatus, "completed_corrupt");
			assert.equal(swappedSt.artifacts.state, "failed");
			await assert.rejects(
				() => fx.manager.resume({ flowId: "stranded-flow" }),
				(err: unknown) => err instanceof WorkflowManagerError && err.code === "invalid_input",
			);
		} finally {
			fs.writeFileSync(cpPath, savedCpRaw, { mode: 0o600 });
		}

		// Stranded terminal lease on completed flow -> completed_unverified (not completed_verified).
		const cpObj = JSON.parse(savedCpRaw) as FlowCheckpoint;
		const terminalAtt = Object.values(cpObj.workflowMeta!.attempts!).find((a) => a.status === "succeeded" && a.identity.nodeKey === "verify_b");
		assert.ok(terminalAtt);
		const repoHash = sha256Hex(fx.previewBundle.manifest.repoId);
		const slotDir = path.join(fx.manager.paths.slotsDir, repoHash, "verifier");
		fs.mkdirSync(slotDir, { recursive: true, mode: 0o700 });
		const slotFile = path.join(slotDir, "slot-0.json");
		fs.writeFileSync(
			slotFile,
			JSON.stringify({
				v: 1,
				leaseId: "lease-stranded-01",
				repoId: fx.previewBundle.manifest.repoId,
				resourceName: "verifier",
				slotIndex: 0,
				capacity: 1,
				flowId: "stranded-flow",
				attemptId: terminalAtt.identity.attemptId,
				ownerPid: 2_000_000_002,
				ownerHost: os.hostname(),
				spawnState: "child_registered",
				childPid: 2_000_000_003,
				acquiredAt: "2026-12-20T00:00:00.000Z",
			}),
			{ mode: 0o600 },
		);
		const strandedSt = await fx.manager.status("stranded-flow");
		assert.ok(strandedSt);
		assert.equal(strandedSt.recordedStatus, "completed");
		assert.equal(strandedSt.effectiveStatus, "completed_unverified");
		assert.equal(strandedSt.retainedCapacity.count, 1);
		assert.equal(strandedSt.retainedCapacity.exitedTerminalCount, 1);
		assert.equal(strandedSt.retainedCapacity.leases[0]!.terminalAttempt, true);
		fs.unlinkSync(slotFile);

		// Symlinked artifactsDir on completed flow -> status reports completed_corrupt without throwing.
		const artDir = fx.manager.flowPaths("stranded-flow").artifactsDir;
		const movedArtDir = `${artDir}.real`;
		fs.renameSync(artDir, movedArtDir);
		fs.symlinkSync(movedArtDir, artDir);
		try {
			const symSt = await fx.manager.status("stranded-flow");
			assert.ok(symSt);
			assert.equal(symSt.recordedStatus, "completed");
			assert.equal(symSt.effectiveStatus, "completed_corrupt");
			assert.equal(symSt.artifacts.state, "failed");
		} finally {
			fs.unlinkSync(artDir);
			fs.renameSync(movedArtDir, artDir);
		}

		// Dead manager with still-alive child PID -> never infers exit from manager death.
		const liveChildReady = path.join(fx.root, "child-ready");
		const liveChildStop = path.join(fx.root, "child-stop");
		const liveChild = spawn(
			process.execPath,
			[
				"-e",
				`const fs = require("node:fs");
				fs.writeFileSync(${JSON.stringify(liveChildReady)}, String(process.pid));
				const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(liveChildStop)})) { clearInterval(t); process.exit(0); } }, 20);`,
			],
			{ detached: true, stdio: "ignore" },
		);
		trackedChildren.add(liveChild);
		try {
			await waitForFile(liveChildReady);
			const orphanFlowId = "dead-mgr-live-child";
			const orphanFp = fx.manager.flowPaths(orphanFlowId);
			fs.mkdirSync(orphanFp.artifactsDir, { recursive: true, mode: 0o700 });
			const orphanLockDir = path.join(fx.manager.paths.repoLocksDir, `flow-${orphanFlowId}.lock`);
			fs.mkdirSync(orphanLockDir, { recursive: true, mode: 0o700 });
			fs.writeFileSync(
				path.join(orphanLockDir, "owner.json"),
				JSON.stringify({ pid: 2_000_000_004, host: os.hostname(), createdAt: "2026-12-20T00:00:00.000Z", token: "tok", name: `flow-${orphanFlowId}` }),
				{ mode: 0o600 },
			);
			const liveAttDigest = "1".repeat(64);
			const liveAttId = createAttemptId(orphanFlowId, "propose_a", 1, liveAttDigest);
			const orphanCp: FlowCheckpoint = {
				version: 1,
				flowId: orphanFlowId,
				workflowId: fx.workflowId,
				workflowSha256: fx.previewBundle.manifest.workflowSha256,
				isolation: "read_research",
				status: "running",
				nodes: {},
				tickets: {},
				createdAt: "2026-12-20T00:00:00.000Z",
				updatedAt: "2026-12-20T00:00:00.000Z",
				workflowMeta: {
					repoId: fx.previewBundle.manifest.repoId,
					commitSha: fx.commit,
					bundleSha256: fx.previewBundle.manifest.bundleSha256,
					policySha256: fx.previewBundle.manifest.policySha256,
					receiptDigest: "0".repeat(64),
					inputHashes: {},
					attempts: {
						[liveAttId]: {
							identity: {
								flowId: orphanFlowId,
								nodeKey: "propose_a",
								attemptNumber: 1,
								attemptId: liveAttId,
								inputDigest: liveAttDigest,
								bundleSha256: fx.previewBundle.manifest.bundleSha256,
								policySha256: fx.previewBundle.manifest.policySha256,
							},
							replayPolicy: "never",
							status: "running",
							spawnState: "child_registered",
							pid: liveChild.pid,
							pgid: liveChild.pid,
						},
					},
				},
			};
			fs.writeFileSync(orphanFp.checkpointPath, `${JSON.stringify(orphanCp, null, 2)}\n`, { mode: 0o600 });
			fs.writeFileSync(
				orphanFp.cancelPath,
				JSON.stringify({ v: 1, flowId: orphanFlowId, repoId: fx.previewBundle.manifest.repoId, reason: "operator_cancelled", requestedAt: "2026-12-20T00:01:00.000Z" }),
				{ mode: 0o600 },
			);

			const st = await fx.manager.status(orphanFlowId);
			assert.ok(st);
			assert.equal(st.ownership.state, "orphaned");
			assert.equal(st.processIdentity.liveCount, 1);
			assert.equal(st.teardown.state, "unconfirmed");
			assert.ok(st.teardown.unconfirmedReasons.includes("child_still_alive"));
			assert.equal(st.effectiveStatus, "needs_you");
		} finally {
			fs.writeFileSync(liveChildStop, "1");
			if (liveChild.exitCode === null && liveChild.signalCode === null) {
				await new Promise<void>((resolve) => {
					const t = setTimeout(() => {
						try {
							if (liveChild.pid) process.kill(-liveChild.pid, "SIGKILL");
						} catch {
							// ignore
						}
						resolve();
					}, 2_000);
					liveChild.once("exit", () => {
						clearTimeout(t);
						resolve();
					});
				});
			}
			trackedChildren.delete(liveChild);
		}
	});

	it("resumes mid-run from a fresh process by flowId only after original file deletion without replaying completed stages", async () => {
		const fx = await setupAuthorizedPilot("midrun-resume");
		const flowId = "midrun-flow";
		const briefPath = path.join(fx.inputDir, "brief.json");
		fs.writeFileSync(briefPath, JSON.stringify({ tag: "midrun", rejectA: true, rejectB: false }), { mode: 0o600 });

		// First run completes full flow once, then we simulate a crash/pause right before verify_b
		// (keeping completed propose_a, propose_b, smoke_a, smoke_b nodes and outputs intact on disk),
		// delete the original input file, and resume in a fresh Node process by flowId only!
		const initial = await fx.manager.run({
			flowId,
			workflowId: fx.workflowId,
			rev: fx.commit,
			inputFiles: { brief: briefPath },
		});
		assert.equal(initial.status, "completed");
		const expectedReportSha = initial.outputs.report.sha256;
		const initialReportBytes = await fx.manager.openArtifactStore(flowId).readVerifiedBytes(initial.outputs.report, "x-report");
		assert.equal(initialReportBytes.ok, true);

		const cp = JSON.parse(fs.readFileSync(initial.checkpointPath, "utf8")) as FlowCheckpoint;
		// Reset verify_b and report back to pre-dispatch state (removing their checkpoint entries
		// and exact prior attempt dirs so on-disk state matches a crash after smoke_a/smoke_b completed).
		cp.status = "paused";
		delete cp.nodes.verify_b;
		delete cp.nodes.report;
		const fpMid = fx.manager.flowPaths(flowId);
		const storeHash = sha256Hex(fs.realpathSync(fpMid.artifactsDir)).slice(0, 32);
		const flowHash = sha256Hex(flowId).slice(0, 32);
		const attemptsFlowDir = path.join(path.dirname(fpMid.artifactsDir), `.pi-factory-attempts-${storeHash}`, flowHash);
		for (const [attId, att] of Object.entries(cp.workflowMeta!.attempts!)) {
			if (att.identity.nodeKey === "verify_b" || att.identity.nodeKey === "report") {
				delete cp.workflowMeta!.attempts![attId];
				fs.rmSync(path.join(attemptsFlowDir, attId), { recursive: true, force: true });
			}
		}
		fs.writeFileSync(initial.checkpointPath, `${JSON.stringify(cp, null, 2)}\n`, { mode: 0o600 });

		// Delete original file completely.
		fs.unlinkSync(briefPath);
		const eventsBeforeResume = readJsonLines(fx.logFile);
		assert.equal(eventsBeforeResume.filter((e) => e.stage === "a").length, 1);
		assert.equal(eventsBeforeResume.filter((e) => e.stage === "b").length, 1);
		assert.equal(eventsBeforeResume.filter((e) => e.stage === "smoke_a").length, 1);
		assert.equal(eventsBeforeResume.filter((e) => e.stage === "smoke_b").length, 1);

		const childRes = await runNodeScript(
			`import { WorkflowManager } from ${JSON.stringify(MANAGER_MODULE_PATH)};
			const m = new WorkflowManager(${JSON.stringify(fx.repoDir)}, {
				stateDir: ${JSON.stringify(fx.stateDir)},
				policyPath: ${JSON.stringify(fx.policyPath)},
				homeDir: ${JSON.stringify(fx.homeDir)},
			});
			const res = await m.resume({ flowId: ${JSON.stringify(flowId)} });
			process.stdout.write(JSON.stringify({ status: res.status, error: res.error, report: res.outputs.report }));`,
			fx.env,
		);
		assert.equal(childRes.code, 0, childRes.stderr);
		const parsed = JSON.parse(childRes.stdout) as { status: string; error?: string; report: ArtifactHandle };
		assert.equal(parsed.status, "completed", `expected completed, got ${parsed.status}: ${parsed.error}`);
		assert.equal(parsed.report.sha256, expectedReportSha);
		const resumedReportBytes = await fx.manager.openArtifactStore(flowId).readVerifiedBytes(parsed.report, "x-report");
		assert.equal(resumedReportBytes.ok, true);
		assert.deepEqual(Buffer.from(resumedReportBytes.bytes), Buffer.from(initialReportBytes.bytes));

		// Only verify_b and report ran on resume; proposers and smoke checks were NEVER duplicated!
		const eventsAfter = readJsonLines(fx.logFile);
		assert.equal(eventsAfter.filter((e) => e.stage === "a").length, 1);
		assert.equal(eventsAfter.filter((e) => e.stage === "b").length, 1);
		assert.equal(eventsAfter.filter((e) => e.stage === "smoke_a").length, 1);
		assert.equal(eventsAfter.filter((e) => e.stage === "smoke_b").length, 1);
		assert.equal(eventsAfter.filter((e) => e.stage === "verify_a").length, 0);
		assert.equal(eventsAfter.filter((e) => e.stage === "verify_b").length, 2);
		assert.equal(eventsAfter.filter((e) => e.stage === "report").length, 2);
	});

	it("never redispatches or reports completed_verified for inconsistent/incomplete completed checkpoints or altered attempt digests", async () => {
		const fx = await setupAuthorizedPilot("completed-integrity");
		const flowId = "integrity-flow";
		const briefPath = path.join(fx.inputDir, "brief.json");
		fs.writeFileSync(briefPath, JSON.stringify({ tag: "integrity", rejectA: true, rejectB: false }), { mode: 0o600 });

		const initial = await fx.manager.run({
			flowId,
			workflowId: fx.workflowId,
			rev: fx.commit,
			inputFiles: { brief: briefPath },
		});
		assert.equal(initial.status, "completed");
		fs.unlinkSync(briefPath);

		// Baseline coherent completed flow with skipped verify_a is completed_verified.
		const baseSt = await fx.manager.status(flowId);
		assert.ok(baseSt);
		assert.equal(baseSt.effectiveStatus, "completed_verified");
		assert.equal(baseSt.artifacts.state, "verified");

		const cpPath = initial.checkpointPath;
		const savedCpRaw = fs.readFileSync(cpPath, "utf8");
		const savedCp = JSON.parse(savedCpRaw) as FlowCheckpoint;
		const eventsBefore = readJsonLines(fx.logFile).length;

		const verifyBAtt = Object.values(savedCp.workflowMeta!.attempts!).find(
			(a) => a.identity.nodeKey === "verify_b" && a.status === "succeeded",
		);
		const reportAtt = Object.values(savedCp.workflowMeta!.attempts!).find(
			(a) => a.identity.nodeKey === "report" && a.status === "succeeded",
		);
		assert.ok(verifyBAtt && reportAtt);

		const assertStatusCorruptAndResumeRefused = async (
			label: string,
			mutate: (cp: FlowCheckpoint) => void,
			expectResumeThrow = true,
		): Promise<void> => {
			const mutated = structuredClone(savedCp);
			mutate(mutated);
			const mutatedRaw = `${JSON.stringify(mutated, null, 2)}\n`;
			try {
				fs.writeFileSync(cpPath, mutatedRaw, { mode: 0o600 });
				const snapBefore = snapshotTree(fx.stateDir);
				const st = await fx.manager.status(flowId);
				assert.equal(snapshotTree(fx.stateDir), snapBefore, `${label}: status must stay strictly read-only`);
				assert.ok(st, `${label}: status must return result`);
				assert.equal(st.recordedStatus, "completed", `${label}: recordedStatus stays completed`);
				assert.notEqual(st.effectiveStatus, "completed_verified", `${label}: status must not claim completed_verified`);
				assert.equal(st.effectiveStatus, "completed_corrupt", `${label}: status should report completed_corrupt`);
				assert.equal(st.artifacts.state, "failed", `${label}: artifacts.state should be failed`);

				if (expectResumeThrow) {
					await assert.rejects(
						() => fx.manager.resume({ flowId }),
						(err: unknown) => err instanceof WorkflowManagerError && err.code === "checkpoint_mismatch",
						`${label}: resume must fail closed with checkpoint_mismatch`,
					);
				}
				assert.equal(fs.readFileSync(cpPath, "utf8"), mutatedRaw, `${label}: resume must not overwrite checkpoint`);
				assert.equal(readJsonLines(fx.logFile).length, eventsBefore, `${label}: resume must execute zero adapters`);
				assert.equal((await fx.manager.status(flowId))!.retainedCapacity.count, 0, `${label}: zero leases acquired`);
			} finally {
				fs.writeFileSync(cpPath, savedCpRaw, { mode: 0o600 });
			}
		};

		// 1a. Altered verify_b.identity.inputDigest with original key/attemptId intact.
		await assertStatusCorruptAndResumeRefused("verify_b_inputDigest", (cp) => {
			cp.workflowMeta!.attempts![verifyBAtt.identity.attemptId]!.identity.inputDigest = "9".repeat(64);
		});

		// 1b. Altered report.identity.inputDigest with original key/attemptId intact.
		await assertStatusCorruptAndResumeRefused("report_inputDigest", (cp) => {
			cp.workflowMeta!.attempts![reportAtt.identity.attemptId]!.identity.inputDigest = "8".repeat(64);
		});

		// 1c. Missing report attempt from workflowMeta.attempts (cp.nodes.report still says done).
		await assertStatusCorruptAndResumeRefused("missing_report_attempt", (cp) => {
			delete cp.workflowMeta!.attempts![reportAtt.identity.attemptId];
		});

		// 2a. Both cp.nodes.report.outputs and terminal report attempt.outputs deleted.
		await assertStatusCorruptAndResumeRefused("missing_both_report_outputs", (cp) => {
			delete cp.nodes.report!.outputs;
			delete cp.workflowMeta!.attempts![reportAtt.identity.attemptId]!.outputs;
		});

		// 2b. cp.workflowMeta.inputHashes set to null.
		await assertStatusCorruptAndResumeRefused("inputHashes_null", (cp) => {
			(cp.workflowMeta as Record<string, unknown>).inputHashes = null;
		});

		// 1d. Consistently re-keyed forged report attempt (matches createAttemptId with fake digest)
		// hits verifyCompletedCheckpoint's IncompleteCompletedFlowError -> must NOT fall through to executeWithScheduler!
		{
			const forged = structuredClone(savedCp);
			const fakeDigest = "7".repeat(64);
			const fakeAttemptId = createAttemptId(flowId, "report", 1, fakeDigest);
			const origAtt = forged.workflowMeta!.attempts![reportAtt.identity.attemptId]!;
			delete forged.workflowMeta!.attempts![reportAtt.identity.attemptId];
			origAtt.identity.attemptId = fakeAttemptId;
			origAtt.identity.inputDigest = fakeDigest;
			forged.workflowMeta!.attempts![fakeAttemptId] = origAtt;
			const forgedRaw = `${JSON.stringify(forged, null, 2)}\n`;
			try {
				fs.writeFileSync(cpPath, forgedRaw, { mode: 0o600 });
				const st = await fx.manager.status(flowId);
				assert.ok(st);
				assert.notEqual(st.effectiveStatus, "completed_verified");
				await assert.rejects(
					() => fx.manager.resume({ flowId }),
					(err: unknown) => err instanceof WorkflowManagerError && err.code === "checkpoint_mismatch",
				);
				assert.equal(fs.readFileSync(cpPath, "utf8"), forgedRaw);
				assert.equal(readJsonLines(fx.logFile).length, eventsBefore);
			} finally {
				fs.writeFileSync(cpPath, savedCpRaw, { mode: 0o600 });
			}
		}

		// 1e. Emptied outputs maps ({}) on report (passes key presence, fails declared output check in BOTH status() and resume()).
		// Must NOT claim completed_verified, must fail closed, never redispatch or overwrite checkpoint.
		{
			const emptyOuts = structuredClone(savedCp);
			emptyOuts.nodes.report!.outputs = {};
			emptyOuts.workflowMeta!.attempts![reportAtt.identity.attemptId]!.outputs = {};
			const emptyRaw = `${JSON.stringify(emptyOuts, null, 2)}\n`;
			try {
				fs.writeFileSync(cpPath, emptyRaw, { mode: 0o600 });
				const snapBefore = snapshotTree(fx.stateDir);
				const stBefore = await fx.manager.status(flowId);
				assert.equal(snapshotTree(fx.stateDir), snapBefore, "1e: status must stay strictly read-only");
				assert.ok(stBefore);
				assert.equal(stBefore.recordedStatus, "completed");
				assert.notEqual(stBefore.effectiveStatus, "completed_verified", "1e: status must not claim completed_verified when declared outputs are emptied");
				assert.equal(stBefore.effectiveStatus, "completed_corrupt");
				assert.equal(stBefore.artifacts.state, "failed");
				assert.ok(stBefore.artifacts.issues.some((i) => i.code === "missing_output" && i.name === "report.report"));

				let failedClosed = false;
				try {
					const emptyRes = await fx.manager.resume({ flowId });
					assert.equal(emptyRes.status, "failed");
					assert.match(emptyRes.error ?? "", /invalid_output|missing_output|checkpoint_mismatch/);
					failedClosed = true;
				} catch (err) {
					assert.ok(err instanceof WorkflowManagerError && err.code === "checkpoint_mismatch");
					failedClosed = true;
				}
				assert.equal(failedClosed, true);
				assert.equal(fs.readFileSync(cpPath, "utf8"), emptyRaw);
				assert.equal(readJsonLines(fx.logFile).length, eventsBefore);
				assert.equal((await fx.manager.status(flowId))!.retainedCapacity.count, 0);
			} finally {
				fs.writeFileSync(cpPath, savedCpRaw, { mode: 0o600 });
			}
		}

		// 2c. Class checks against declared bundle snapshot specs:
		//     - wrong kind on declared output port
		//     - extra undeclared output port
		//     - missing entire terminal node + its attempt record
		//     - missing declared workflow input port from both inputs & inputHashes
		//     - missing stored bundle snapshot downgrades to completed_unverified (never completed_verified)
		{
			const smokeBAtt = Object.values(savedCp.workflowMeta!.attempts!).find(
				(a) => a.identity.nodeKey === "smoke_b" && a.status === "succeeded",
			);
			assert.ok(smokeBAtt?.outputs?.verdict);
			const wrongKindHandle = structuredClone(smokeBAtt.outputs.verdict);

			await assertStatusCorruptAndResumeRefused("wrong_output_kind", (cp) => {
				cp.nodes.report!.outputs!.report = wrongKindHandle;
				cp.workflowMeta!.attempts![reportAtt.identity.attemptId]!.outputs!.report = wrongKindHandle;
			});

			await assertStatusCorruptAndResumeRefused("extra_output_port", (cp) => {
				cp.nodes.report!.outputs!.extra = wrongKindHandle;
				cp.workflowMeta!.attempts![reportAtt.identity.attemptId]!.outputs!.extra = wrongKindHandle;
			});

			await assertStatusCorruptAndResumeRefused("missing_entire_report_node_and_attempt", (cp) => {
				delete cp.nodes.report;
				delete cp.workflowMeta!.attempts![reportAtt.identity.attemptId];
			});

			await assertStatusCorruptAndResumeRefused("missing_declared_workflow_input", (cp) => {
				cp.workflowMeta!.inputs = {};
				cp.workflowMeta!.inputHashes = {};
			});

			const snapDir = path.join(
				fx.manager.paths.snapshotsRoot,
				fx.previewBundle.manifest.repoId,
				fx.previewBundle.manifest.bundleSha256,
			);
			const movedSnapDir = `${snapDir}.hidden`;
			try {
				fs.renameSync(snapDir, movedSnapDir);
				const stNoSnap = await fx.manager.status(flowId);
				assert.ok(stNoSnap);
				assert.equal(stNoSnap.recordedStatus, "completed");
				assert.equal(stNoSnap.effectiveStatus, "completed_unverified");
				assert.equal(stNoSnap.artifacts.state, "unverified");
				assert.ok(stNoSnap.artifacts.unverifiedReasons.includes("bundle_snapshot_unavailable"));
			} finally {
				if (fs.existsSync(movedSnapDir)) fs.renameSync(movedSnapDir, snapDir);
			}
		}

		// 1f. Non-terminal paused flow with altered verify_b inputDigest -> resume fails closed before unsafe reuse/replay.
		{
			const paused = structuredClone(savedCp);
			paused.status = "paused";
			paused.workflowMeta!.attempts![verifyBAtt.identity.attemptId]!.identity.inputDigest = "6".repeat(64);
			const pausedRaw = `${JSON.stringify(paused, null, 2)}\n`;
			try {
				fs.writeFileSync(cpPath, pausedRaw, { mode: 0o600 });
				await assert.rejects(
					() => fx.manager.resume({ flowId }),
					(err: unknown) => err instanceof WorkflowManagerError && err.code === "checkpoint_mismatch",
				);
				assert.equal(fs.readFileSync(cpPath, "utf8"), pausedRaw);
				assert.equal(readJsonLines(fx.logFile).length, eventsBefore);
			} finally {
				fs.writeFileSync(cpPath, savedCpRaw, { mode: 0o600 });
			}
		}
	});
});
