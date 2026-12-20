import assert from "node:assert/strict";
import { execFileSync, type ChildProcess } from "node:child_process";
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
	type ArtifactKind,
	type ArtifactTypeSpec,
	type CommandAdapterSpec,
	type VerdictRef,
	type WorkflowSpec,
} from "../extensions/pi-factory/v2/types.ts";
import type { BranchInputOutcome } from "../extensions/pi-factory/v2/workflow/contracts.ts";
import {
	WorkflowManager,
	WorkflowScheduler,
	CheckpointAttemptLedger,
	computeAttemptInputDigest,
	computeInputHashes,
	createAgentAdapterRunner,
	createBundlePreviewBuilder,
	createCancellationHandle,
	createCommandAdapterRunner,
	createDefaultLocalPolicy,
	createFileArtifactStore,
	createTrustStore,
	createWorkflowCheckpoint,
	type ExecutionBundle,
	type ResourceSlotLease,
	type ResourceSlotLeaseInfo,
	type ResourceSlotManager,
	type WorkflowLocalPolicy,
} from "../extensions/pi-factory/v2/workflow/index.ts";

const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "pi-factory-e5-07b-"));
const trackedChildren = new Set<ChildProcess>();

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

function writePolicy(policyPath: string, policyObj: WorkflowLocalPolicy): void {
	fs.mkdirSync(path.dirname(policyPath), { recursive: true, mode: 0o700 });
	fs.writeFileSync(policyPath, `${JSON.stringify(policyObj, null, 2)}\n`, { mode: 0o600 });
}

function makeSandbox(name: string) {
	const root = fs.mkdtempSync(path.join(TEST_ROOT, `${name}-`));
	const homeDir = path.join(root, "home");
	const stateDir = path.join(root, "state");
	const repoDir = path.join(root, "repo");
	const binDir = path.join(root, "bin");
	const policyPath = path.join(homeDir, ".config", "pi-factory", "workflow-policy.json");
	fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
	fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
	fs.mkdirSync(repoDir, { recursive: true, mode: 0o700 });
	fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
	git(repoDir, homeDir, ["init", "-b", "main"]);
	git(repoDir, homeDir, ["config", "user.name", "Test"]);
	git(repoDir, homeDir, ["config", "user.email", "test@example.invalid"]);
	const env = mkEnv(homeDir, stateDir, policyPath);
	return { root, homeDir, stateDir, repoDir, binDir, policyPath, env };
}

function readJsonLines(filePath: string): Array<Record<string, unknown>> {
	if (!fs.existsSync(filePath)) return [];
	return fs
		.readFileSync(filePath, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

function makeFakeAgentScript(binPath: string, opts: { label: string; logFile: string; outputKey: string; recordFile?: string }): void {
	const script = `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const label = ${JSON.stringify(opts.label)};
const logFile = ${JSON.stringify(opts.logFile)};
const outputKey = ${JSON.stringify(opts.outputKey)};
const recordFile = ${JSON.stringify(opts.recordFile ?? "")};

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
const outcomesMatch = prompt.match(/^inputOutcomes=(.+)$/m);
const inputOutcomes = outcomesMatch ? JSON.parse(outcomesMatch[1]) : undefined;
const stagedDirEntries = {};
for (const [port, filePath] of Object.entries(stagedInputs)) {
	const dir = path.dirname(filePath);
	stagedDirEntries[dir] = fs.readdirSync(dir).sort();
}
const inputPayloads = {};
for (const [port, filePath] of Object.entries(stagedInputs)) {
	const raw = fs.readFileSync(filePath, "utf8");
	try { inputPayloads[port] = JSON.parse(raw); } catch { inputPayloads[port] = raw; }
}

fs.appendFileSync(logFile, JSON.stringify({
	label,
	model: model ?? null,
	briefTag: inputPayloads.brief?.tag ?? null,
}) + "\\n", "utf8");

if (recordFile) {
	fs.writeFileSync(recordFile, JSON.stringify({
		label,
		model: model ?? null,
		prompt,
		stagedInputs,
		stagedDirEntries,
		inputOutcomes: inputOutcomes ?? null,
		inputPayloads,
	}, null, 2), "utf8");
}

const outputValue = outputKey === "report"
	? {
		kind: "agent-report",
		inputKeys: Object.keys(stagedInputs).sort(),
		outcomes: inputOutcomes,
		payloads: inputPayloads,
	}
	: {
		branch: label,
		tag: inputPayloads.brief?.tag ?? "default",
		summary: "proposal-" + label,
	};

const envelope = JSON.stringify({
	v: 1,
	outputs: {
		[outputKey]: outputValue,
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
	fs.mkdirSync(path.dirname(binPath), { recursive: true, mode: 0o700 });
	fs.writeFileSync(binPath, script, { mode: 0o755 });
}

function approvePreview(
	flowManager: FlowManager,
	manager: WorkflowManager,
	preview: Awaited<ReturnType<WorkflowManager["preview"]>>,
) {
	for (const spec of preview.requiredSpecApprovals) {
		flowManager.store.approveSpec(spec.id, spec.sha256);
	}
	const trustStore = createTrustStore({ receiptsDir: manager.paths.receiptsDir, repoRoot: manager.repoRoot });
	return trustStore.writeReceipt({
		version: 1,
		receiptId: `rcpt-${Date.now()}-${Math.random().toString(16).slice(2)}`,
		repoId: preview.repoId,
		commitSha: preview.commitSha,
		workflowId: preview.workflowId,
		workflowSha256: preview.manifest.workflowSha256,
		bundleSha256: preview.manifest.bundleSha256,
		policySha256: preview.policySha256,
		approvedBy: "human",
		approvedAt: "2026-12-20T12:00:00.000Z",
	});
}

function makeSymmetricWorkflowFiles(opts: {
	eventsFile: string;
	reportManifestDir: string;
	defaultSkipCheck?: boolean;
}) {
	const artifactTypes: Record<string, ArtifactTypeSpec> = {
		"x-brief": { maxBytes: 16_384, format: "json" },
		"x-proposal": { maxBytes: 16_384, format: "json" },
		"x-report": { maxBytes: 32_768, format: "json" },
	};

	const adapters: Record<string, AgentAdapterSpec | CommandAdapterSpec> = {
		proposer_a: {
			id: "proposer_a",
			kind: "agent",
			role: "researcher_a",
			prompt: "prompts/propose.md",
			inputs: { brief: "x-brief" },
			outputs: { proposal: "x-proposal" },
			timeoutMs: 10_000,
			maxPromptBytes: 8_192,
			maxOutputBytes: 16_384,
			readOnly: true,
			replayPolicy: "never",
		},
		proposer_b: {
			id: "proposer_b",
			kind: "agent",
			role: "researcher_b",
			prompt: "prompts/propose.md",
			inputs: { brief: "x-brief" },
			outputs: { proposal: "x-proposal" },
			timeoutMs: 10_000,
			maxPromptBytes: 8_192,
			maxOutputBytes: 16_384,
			readOnly: true,
			replayPolicy: "never",
		},
		smoke_a_cmd: {
			id: "smoke_a_cmd",
			kind: "command",
			script: "scripts/smoke.mjs",
			args: ["a"],
			inputs: { brief: "x-brief", proposal: "x-proposal" },
			outputs: { verdict: "VerdictRef" },
			timeoutMs: 10_000,
			maxOutputBytes: 16_384,
			rejectExitCodes: [10],
			replayPolicy: "never",
		},
		smoke_b_cmd: {
			id: "smoke_b_cmd",
			kind: "command",
			script: "scripts/smoke.mjs",
			args: ["b"],
			inputs: { brief: "x-brief", proposal: "x-proposal" },
			outputs: { verdict: "VerdictRef" },
			timeoutMs: 10_000,
			maxOutputBytes: 16_384,
			rejectExitCodes: [10],
			replayPolicy: "never",
		},
		verify_a_cmd: {
			id: "verify_a_cmd",
			kind: "command",
			script: "scripts/verify.mjs",
			args: ["a"],
			inputs: { proposal: "x-proposal", verdict: "VerdictRef" },
			outputs: { verdict: "VerdictRef" },
			resource: "verifier",
			timeoutMs: 10_000,
			maxOutputBytes: 16_384,
			replayPolicy: "never",
		},
		verify_b_cmd: {
			id: "verify_b_cmd",
			kind: "command",
			script: "scripts/verify.mjs",
			args: ["b"],
			inputs: { proposal: "x-proposal", verdict: "VerdictRef" },
			outputs: { verdict: "VerdictRef" },
			resource: "verifier",
			timeoutMs: 10_000,
			maxOutputBytes: 16_384,
			replayPolicy: "never",
		},
		report_cmd: {
			id: "report_cmd",
			kind: "command",
			script: "scripts/report.mjs",
			inputs: {
				proposal_a: "x-proposal",
				proposal_b: "x-proposal",
				smoke_a: "VerdictRef",
				verify_a: "VerdictRef",
				smoke_b: "VerdictRef",
				verify_b: "VerdictRef",
			},
			outputs: { report: "x-report" },
			timeoutMs: 10_000,
			maxOutputBytes: 32_768,
			replayPolicy: "never",
		},
	};

	const nodes: WorkflowSpec["nodes"] = [
		{ id: "propose_a", kind: "agent", impl: "adapter", readOnly: true, adapter: "proposer_a", inputs: { brief: "x-brief" }, outputs: { proposal: "x-proposal" } },
		{ id: "propose_b", kind: "agent", impl: "adapter", readOnly: true, adapter: "proposer_b", inputs: { brief: "x-brief" }, outputs: { proposal: "x-proposal" } },
		{ id: "smoke_a", kind: "gate", via: "cmd", adapter: "smoke_a_cmd", inputs: { brief: "x-brief", proposal: "x-proposal" }, outputs: { verdict: "VerdictRef" } },
		{ id: "smoke_b", kind: "gate", via: "cmd", adapter: "smoke_b_cmd", inputs: { brief: "x-brief", proposal: "x-proposal" }, outputs: { verdict: "VerdictRef" } },
		{ id: "verify_a", kind: "gate", via: "cmd", adapter: "verify_a_cmd", inputs: { proposal: "x-proposal", verdict: "VerdictRef" }, outputs: { verdict: "VerdictRef" } },
		{ id: "verify_b", kind: "gate", via: "cmd", adapter: "verify_b_cmd", inputs: { proposal: "x-proposal", verdict: "VerdictRef" }, outputs: { verdict: "VerdictRef" } },
		{
			id: "report",
			kind: "gate",
			via: "cmd",
			adapter: "report_cmd",
			inputs: {
				proposal_a: "x-proposal",
				proposal_b: "x-proposal",
				smoke_a: "VerdictRef",
				verify_a: "VerdictRef",
				smoke_b: "VerdictRef",
				verify_b: "VerdictRef",
			},
			outputs: { report: "x-report" },
		},
	];

	const edges: WorkflowSpec["edges"] = [
		["$in.brief", "propose_a.brief"],
		["$in.brief", "propose_b.brief"],
		["$in.brief", "smoke_a.brief"],
		["propose_a.proposal", "smoke_a.proposal"],
		["$in.brief", "smoke_b.brief"],
		["propose_b.proposal", "smoke_b.proposal"],
		["propose_a.proposal", "verify_a.proposal"],
		["smoke_a.verdict", "verify_a.verdict", { when: "verdict_pass" }],
		["propose_b.proposal", "verify_b.proposal"],
		["smoke_b.verdict", "verify_b.verdict", { when: "verdict_pass" }],
		["propose_a.proposal", "report.proposal_a"],
		["propose_b.proposal", "report.proposal_b"],
		["smoke_a.verdict", "report.smoke_a"],
		["verify_a.verdict", "report.verify_a", { onSkipped: "pass_outcome" }],
		["smoke_b.verdict", "report.smoke_b"],
		["verify_b.verdict", "report.verify_b", { onSkipped: "pass_outcome" }],
		["report.report", "$out.report"],
	];

	if (opts.defaultSkipCheck) {
		adapters.default_skip_cmd = {
			id: "default_skip_cmd",
			kind: "command",
			script: "scripts/verify.mjs",
			args: ["default-skip"],
			inputs: { verify_a: "VerdictRef" },
			outputs: { verdict: "VerdictRef" },
			timeoutMs: 10_000,
			maxOutputBytes: 16_384,
			replayPolicy: "never",
		};
		nodes.push({
			id: "default_after_a",
			kind: "gate",
			via: "cmd",
			adapter: "default_skip_cmd",
			inputs: { verify_a: "VerdictRef" },
			outputs: { verdict: "VerdictRef" },
		});
		edges.push(["verify_a.verdict", "default_after_a.verify_a"]);
	}

	const workflow: WorkflowSpec = {
		version: 1,
		id: "branch-outcomes-wf",
		label: "E5-07b Symmetric Branch Outcomes",
		isolation: "read_research",
		inputs: { brief: "x-brief" },
		outputs: { report: "x-report" },
		artifacts: artifactTypes,
		adapters,
		limits: {
			maxConcurrency: 2,
			maxTotalExpansions: 32,
			maxDepth: 4,
			maxArtifactBytes: 32_768,
		},
		nodes,
		edges,
	};

	const smokeScript = `import fs from "node:fs";
import path from "node:path";
const branch = process.argv[2];
const m = JSON.parse(fs.readFileSync(process.env.PI_FACTORY_INPUT_MANIFEST, "utf8"));
const brief = JSON.parse(fs.readFileSync(m.inputs.brief.path, "utf8"));
const proposal = JSON.parse(fs.readFileSync(m.inputs.proposal.path, "utf8"));
fs.appendFileSync(${JSON.stringify(opts.eventsFile)}, JSON.stringify({
	stage: "smoke",
	branch,
	flowId: m.flowId,
	nodeKey: m.nodeKey,
}) + "\\n");
if (branch === "a" && brief.failSmokeA) {
	process.stderr.write("unexpected smoke infrastructure crash\\n");
	process.exit(42);
}
const reject = branch === "a" ? Boolean(brief.rejectA) : Boolean(brief.rejectB);
const verdict = reject
	? { v: 1, status: "reject", code: "smoke_rejected_" + branch, summary: "smoke " + branch + " rejected", reason: "threshold_" + branch, details: { branch, proposal: proposal.summary } }
	: { v: 1, status: "pass", summary: "smoke " + branch + " passed", details: { branch, proposal: proposal.summary } };
fs.writeFileSync(path.join(m.outputDir, "verdict.json"), JSON.stringify(verdict));
fs.writeFileSync(m.outputManifestPath, JSON.stringify({ verdict: "out/verdict.json" }));
if (reject) process.exit(10);
`;

	const verifyScript = `import fs from "node:fs";
import path from "node:path";
const branch = process.argv[2];
const m = JSON.parse(fs.readFileSync(process.env.PI_FACTORY_INPUT_MANIFEST, "utf8"));
const proposal = JSON.parse(fs.readFileSync(m.inputs.proposal.path, "utf8"));
fs.appendFileSync(${JSON.stringify(opts.eventsFile)}, JSON.stringify({
	stage: "verify",
	branch,
	flowId: m.flowId,
	nodeKey: m.nodeKey,
}) + "\\n");
const score = branch === "a" ? 0.91 : 0.87;
fs.writeFileSync(path.join(m.outputDir, "verdict.json"), JSON.stringify({
	v: 1,
	status: "pass",
	summary: "verify " + branch + " passed",
	score,
	details: { branch, proposal: proposal.summary },
}));
fs.writeFileSync(m.outputManifestPath, JSON.stringify({ verdict: "out/verdict.json" }));
`;

	const reportScript = `import fs from "node:fs";
import path from "node:path";
const m = JSON.parse(fs.readFileSync(process.env.PI_FACTORY_INPUT_MANIFEST, "utf8"));
const stagedFiles = fs.readdirSync(process.env.PI_FACTORY_INPUT_DIR).sort();
fs.appendFileSync(${JSON.stringify(opts.eventsFile)}, JSON.stringify({
	stage: "report",
	flowId: m.flowId,
	nodeKey: m.nodeKey,
	inputKeys: Object.keys(m.inputs).sort(),
	stagedFiles,
}) + "\\n");
fs.writeFileSync(
	path.join(${JSON.stringify(opts.reportManifestDir)}, m.flowId + ".json"),
	JSON.stringify({ manifest: m, stagedFiles }, null, 2),
);
const readJson = (port) => JSON.parse(fs.readFileSync(m.inputs[port].path, "utf8"));
const summarizeBranch = (branch, propPort, smokePort, verifyPort) => {
	const proposal = readJson(propPort);
	const smoke = readJson(smokePort);
	const outcome = m.inputOutcomes?.[verifyPort];
	if (!outcome) {
		throw new Error("missing inputOutcomes entry for " + verifyPort);
	}
	if (outcome.state === "skipped") {
		if (Object.prototype.hasOwnProperty.call(m.inputs, verifyPort)) {
			throw new Error("skipped port " + verifyPort + " must not be staged in m.inputs");
		}
		return {
			branch,
			proposal: proposal.summary,
			smokeStatus: smoke.status,
			verifierState: "skipped",
			skipReason: outcome.reason,
			rejectingCode: outcome.verdict?.code ?? null,
			rejectingReason: outcome.verdict?.reason ?? null,
			score: null,
		};
	}
	const verify = readJson(verifyPort);
	return {
		branch,
		proposal: proposal.summary,
		smokeStatus: smoke.status,
		verifierState: "present",
		skipReason: null,
		rejectingCode: null,
		rejectingReason: null,
		score: verify.score,
	};
};
const report = {
	branches: {
		a: summarizeBranch("a", "proposal_a", "smoke_a", "verify_a"),
		b: summarizeBranch("b", "proposal_b", "smoke_b", "verify_b"),
	},
};
fs.writeFileSync(path.join(m.outputDir, "report.json"), JSON.stringify(report));
fs.writeFileSync(m.outputManifestPath, JSON.stringify({ report: "out/report.json" }));
`;

	return {
		".factory/workflows/branch-outcomes-wf.json": `${JSON.stringify(workflow, null, 2)}\n`,
		"prompts/propose.md": "Produce a deterministic JSON proposal for the given brief.\n",
		"scripts/smoke.mjs": smokeScript,
		"scripts/verify.mjs": verifyScript,
		"scripts/report.mjs": reportScript,
	};
}

class MemorySlotManager implements ResourceSlotManager {
	private leases: ResourceSlotLeaseInfo[] = [];
	async acquire(input: { repoId: string; resourceName: string; capacity: number; flowId: string; attemptId: string }): Promise<ResourceSlotLease> {
		const info: ResourceSlotLeaseInfo = {
			leaseId: `lease-${this.leases.length + 1}`,
			repoId: input.repoId,
			resourceName: input.resourceName,
			slotIndex: 0,
			capacity: input.capacity,
			flowId: input.flowId,
			attemptId: input.attemptId,
			ownerPid: process.pid,
			ownerHost: "localhost",
			spawnState: "reserved",
			acquiredAt: "2026-12-20T12:00:00.000Z",
		};
		this.leases.push(info);
		return {
			...info,
			markDispatchPossible: async () => { info.spawnState = "dispatch_possible"; },
			markChild: async (pid, pgid) => { info.spawnState = "child_registered"; info.childPid = pid; info.childPgid = pgid; },
			markUncertain: async (reason) => { info.uncertain = true; info.reason = reason; },
			release: async () => { this.leases = this.leases.filter((l) => l.leaseId !== info.leaseId); },
		};
	}
	async tryAcquire(input: { repoId: string; resourceName: string; capacity: number; flowId: string; attemptId: string }) {
		return this.acquire(input);
	}
	async listLeases(repoId: string, resourceName?: string) {
		return this.leases.filter((l) => l.repoId === repoId && (!resourceName || l.resourceName === resourceName));
	}
	async reconcileLease() { return true; }
	async releaseExitedLease() { return true; }
}

function assertNoPathLeaks(value: unknown, forbiddenSubstrings: string[], label: string): void {
	const text = JSON.stringify(value);
	for (const sub of forbiddenSubstrings) {
		assert.equal(text.includes(sub), false, `${label} must not leak path fragment '${sub}'`);
	}
}

describe("E5-07b branch outcomes across real manager and adapters", () => {
	it("runs one unchanged symmetric workflow across none/A/B/both rejected with exact verifier counts, stable hashes, and safe resume", async () => {
		const sb = makeSandbox("matrix");
		const eventsFile = path.join(sb.root, "events.jsonl");
		const agentLogFile = path.join(sb.root, "agents.jsonl");
		const reportManifestDir = path.join(sb.root, "report-manifests");
		fs.mkdirSync(reportManifestDir, { recursive: true, mode: 0o700 });

		const agentBinA = path.join(sb.binDir, "fake-proposer-a.mjs");
		const agentBinB = path.join(sb.binDir, "fake-proposer-b.mjs");
		makeFakeAgentScript(agentBinA, { label: "a", logFile: agentLogFile, outputKey: "proposal" });
		makeFakeAgentScript(agentBinB, { label: "b", logFile: agentLogFile, outputKey: "proposal" });

		const flowManager = new FlowManager(sb.repoDir);
		flowManager.initProject({ preset: "git-hybrid" });
		const files = makeSymmetricWorkflowFiles({ eventsFile, reportManifestDir });
		const commit = commitFiles(sb.repoDir, sb.homeDir, files, "symmetric branch outcomes");

		const policy = createDefaultLocalPolicy({
			roles: {
				researcher_a: { role: "researcher_a", runner: "cli:agy", model: "cli:agy/gemini-helium-high", binaryPath: agentBinA },
				researcher_b: { role: "researcher_b", runner: "cli:agy", model: "cli:agy/gemini-helium-high", binaryPath: agentBinB },
			},
			resources: { verifier: 1 },
			limits: {
				maxConcurrency: 2,
				maxTotalExpansions: 64,
				maxDepth: 8,
				maxArtifactBytes: 65_536,
				maxPromptBytes: 65_536,
				maxAdapterTimeoutMs: 60_000,
				maxStdioBytes: 65_536,
			},
		});
		writePolicy(sb.policyPath, policy);

		const manager = new WorkflowManager(sb.repoDir, {
			stateDir: sb.stateDir,
			policyPath: sb.policyPath,
			homeDir: sb.homeDir,
			env: sb.env,
			store: flowManager.store,
		});
		const preview = await manager.preview({ workflowId: "branch-outcomes-wf", rev: commit });
		approvePreview(flowManager, manager, preview);

		const cases = [
			{ flowId: "combo-none", rejectA: false, rejectB: false, expectedVerifiers: ["verify_a", "verify_b"] },
			{ flowId: "combo-a", rejectA: true, rejectB: false, expectedVerifiers: ["verify_b"] },
			{ flowId: "combo-b", rejectA: false, rejectB: true, expectedVerifiers: ["verify_a"] },
			{ flowId: "combo-both", rejectA: true, rejectB: true, expectedVerifiers: [] },
		];

		const reportDigests = new Map<string, string>();
		for (const c of cases) {
			const store = manager.openArtifactStore(c.flowId);
			const briefRes = await store.publishArtifact({
				port: "brief",
				kind: "x-brief",
				id: `brief-${c.flowId}`,
				data: JSON.stringify({ tag: "stable-input", rejectA: c.rejectA, rejectB: c.rejectB }),
				artifactTypes: { "x-brief": { maxBytes: 16_384, format: "json" } },
			});
			assert.equal(briefRes.ok, true);
			const inputs = { brief: briefRes.handle };

			const eventsBefore = readJsonLines(eventsFile).length;
			const agentsBefore = readJsonLines(agentLogFile).length;
			const runRes = await manager.run({
				flowId: c.flowId,
				workflowId: "branch-outcomes-wf",
				rev: commit,
				inputs,
			});
			assert.equal(runRes.status, "completed", `${c.flowId} failed: ${runRes.error ?? ""}`);

			const newEvents = readJsonLines(eventsFile).slice(eventsBefore);
			const newAgents = readJsonLines(agentLogFile).slice(agentsBefore);
			const verifiers = newEvents
				.filter((e) => e.stage === "verify")
				.map((e) => `verify_${String(e.branch)}`)
				.sort();
			assert.deepEqual(verifiers, c.expectedVerifiers, `${c.flowId} verifier invocations`);
			assert.equal(newAgents.length, 2, `${c.flowId} should invoke both proposers once`);

			// Inspect report artifact payload.
			const reportBytesRes = await store.readVerifiedBytes(runRes.outputs.report, "x-report", { maxBytes: 32_768 });
			assert.equal(reportBytesRes.ok, true);
			const reportText = Buffer.from(reportBytesRes.bytes).toString("utf8");
			const report = JSON.parse(reportText) as { branches: { a: Record<string, unknown>; b: Record<string, unknown> } };
			reportDigests.set(c.flowId, sha256Hex(canonicalJson(report)));

			assert.equal(report.branches.a.verifierState, c.rejectA ? "skipped" : "present");
			assert.equal(report.branches.b.verifierState, c.rejectB ? "skipped" : "present");
			assert.equal(report.branches.a.skipReason, c.rejectA ? "upstream_skipped" : null);
			assert.equal(report.branches.b.skipReason, c.rejectB ? "upstream_skipped" : null);
			assert.equal(report.branches.a.rejectingCode, c.rejectA ? "smoke_rejected_a" : null);
			assert.equal(report.branches.b.rejectingCode, c.rejectB ? "smoke_rejected_b" : null);
			assert.equal(report.branches.a.score, c.rejectA ? null : 0.91);
			assert.equal(report.branches.b.score, c.rejectB ? null : 0.87);

			// Inspect real command input-manifest.json and staged inputs directory.
			const captured = JSON.parse(
				fs.readFileSync(path.join(reportManifestDir, `${c.flowId}.json`), "utf8"),
			) as { manifest: Record<string, unknown>; stagedFiles: string[] };
			const manifestInputs = captured.manifest.inputs as Record<string, unknown>;
			const manifestOutcomes = captured.manifest.inputOutcomes as Record<string, Record<string, unknown>>;
			const expectedPresentPorts = [
				"proposal_a",
				"proposal_b",
				"smoke_a",
				"smoke_b",
				...(c.rejectA ? [] : ["verify_a"]),
				...(c.rejectB ? [] : ["verify_b"]),
			].sort();
			assert.deepEqual(Object.keys(manifestInputs).sort(), expectedPresentPorts);
			assert.equal(captured.stagedFiles.length, expectedPresentPorts.length);
			assert.equal(captured.stagedFiles.some((f) => c.rejectA && f.startsWith("verify_a")), false);
			assert.equal(captured.stagedFiles.some((f) => c.rejectB && f.startsWith("verify_b")), false);

			assert.ok(manifestOutcomes);
			assert.deepEqual(Object.keys(manifestOutcomes).sort(), [
				"proposal_a",
				"proposal_b",
				"smoke_a",
				"smoke_b",
				"verify_a",
				"verify_b",
			]);
			assert.equal(manifestOutcomes.verify_a.state, c.rejectA ? "skipped" : "present");
			assert.equal(manifestOutcomes.verify_b.state, c.rejectB ? "skipped" : "present");
			if (c.rejectA) {
				assert.equal(manifestOutcomes.verify_a.source, "verify_a");
				assert.equal(manifestOutcomes.verify_a.reason, "upstream_skipped");
				assert.equal((manifestOutcomes.verify_a.verdict as VerdictRef).status, "reject");
				assert.equal((manifestOutcomes.verify_a.verdict as VerdictRef).code, "smoke_rejected_a");
			}
			if (c.rejectB) {
				assert.equal(manifestOutcomes.verify_b.source, "verify_b");
				assert.equal(manifestOutcomes.verify_b.reason, "upstream_skipped");
				assert.equal((manifestOutcomes.verify_b.verdict as VerdictRef).status, "reject");
				assert.equal((manifestOutcomes.verify_b.verdict as VerdictRef).code, "smoke_rejected_b");
			}
			// No store/home/repo paths leaked inside inputOutcomes.
			assertNoPathLeaks(
				manifestOutcomes,
				[sb.stateDir, sb.homeDir, sb.repoDir, `${c.flowId}/published`, `${c.flowId}/attempts`],
				`${c.flowId} inputOutcomes`,
			);

			// Safe resume with original input handles performs zero additional work.
			const eventsBeforeResume = readJsonLines(eventsFile).length;
			const agentsBeforeResume = readJsonLines(agentLogFile).length;
			const resumed = await manager.resume({
				flowId: c.flowId,
				workflowId: "branch-outcomes-wf",
				rev: commit,
				inputs,
			});
			assert.equal(resumed.status, "completed");
			assert.equal(resumed.outputs.report.sha256, runRes.outputs.report.sha256);
			assert.equal(readJsonLines(eventsFile).length, eventsBeforeResume);
			assert.equal(readJsonLines(agentLogFile).length, agentsBeforeResume);
		}

		// Equivalent inputs in a fresh flowId produce byte-identical canonical report and hash.
		const eqFlowId = "combo-a-repeat";
		const eqStore = manager.openArtifactStore(eqFlowId);
		const eqBrief = await eqStore.publishArtifact({
			port: "brief",
			kind: "x-brief",
			id: "brief-eq",
			data: JSON.stringify({ tag: "stable-input", rejectA: true, rejectB: false }),
			artifactTypes: { "x-brief": { maxBytes: 16_384, format: "json" } },
		});
		assert.equal(eqBrief.ok, true);
		const eqRes = await manager.run({
			flowId: eqFlowId,
			workflowId: "branch-outcomes-wf",
			rev: commit,
			inputs: { brief: eqBrief.handle },
		});
		assert.equal(eqRes.status, "completed");
		const eqBytes = await eqStore.readVerifiedBytes(eqRes.outputs.report, "x-report", { maxBytes: 32_768 });
		assert.equal(eqBytes.ok, true);
		const eqHash = sha256Hex(canonicalJson(JSON.parse(Buffer.from(eqBytes.bytes).toString("utf8"))));
		assert.equal(eqHash, reportDigests.get("combo-a"));
	});

	it("preserves default skip semantics and never converts an execution failure into a skipped outcome", async () => {
		const sb = makeSandbox("failure-and-default");
		const eventsFile = path.join(sb.root, "events.jsonl");
		const agentLogFile = path.join(sb.root, "agents.jsonl");
		const reportManifestDir = path.join(sb.root, "report-manifests");
		fs.mkdirSync(reportManifestDir, { recursive: true, mode: 0o700 });

		const agentBinA = path.join(sb.binDir, "fake-proposer-a.mjs");
		const agentBinB = path.join(sb.binDir, "fake-proposer-b.mjs");
		makeFakeAgentScript(agentBinA, { label: "a", logFile: agentLogFile, outputKey: "proposal" });
		makeFakeAgentScript(agentBinB, { label: "b", logFile: agentLogFile, outputKey: "proposal" });

		const flowManager = new FlowManager(sb.repoDir);
		flowManager.initProject({ preset: "git-hybrid" });
		const files = makeSymmetricWorkflowFiles({ eventsFile, reportManifestDir, defaultSkipCheck: true });
		const commit = commitFiles(sb.repoDir, sb.homeDir, files, "default skip and failure");

		const policy = createDefaultLocalPolicy({
			roles: {
				researcher_a: { role: "researcher_a", runner: "cli:agy", model: "cli:agy/gemini-helium-high", binaryPath: agentBinA },
				researcher_b: { role: "researcher_b", runner: "cli:agy", model: "cli:agy/gemini-helium-high", binaryPath: agentBinB },
			},
			resources: { verifier: 1 },
			limits: {
				maxConcurrency: 2,
				maxTotalExpansions: 64,
				maxDepth: 8,
				maxArtifactBytes: 65_536,
				maxPromptBytes: 65_536,
				maxAdapterTimeoutMs: 60_000,
				maxStdioBytes: 65_536,
			},
		});
		writePolicy(sb.policyPath, policy);
		const manager = new WorkflowManager(sb.repoDir, {
			stateDir: sb.stateDir,
			policyPath: sb.policyPath,
			homeDir: sb.homeDir,
			env: sb.env,
			store: flowManager.store,
		});
		const preview = await manager.preview({ workflowId: "branch-outcomes-wf", rev: commit });
		approvePreview(flowManager, manager, preview);

		// 1. Default skip edge (`default_after_a`) still skips cleanly when verify_a skips.
		const skipStore = manager.openArtifactStore("default-skip-flow");
		const skipBrief = await skipStore.publishArtifact({
			port: "brief",
			kind: "x-brief",
			id: "brief-skip",
			data: JSON.stringify({ tag: "skip", rejectA: true, rejectB: false }),
			artifactTypes: { "x-brief": { maxBytes: 16_384, format: "json" } },
		});
		assert.equal(skipBrief.ok, true);
		const skipRes = await manager.run({
			flowId: "default-skip-flow",
			workflowId: "branch-outcomes-wf",
			rev: commit,
			inputs: { brief: skipBrief.handle },
		});
		assert.equal(skipRes.status, "completed");
		assert.equal(skipRes.checkpoint.nodes.verify_a?.status, "skipped");
		assert.equal(skipRes.checkpoint.nodes.default_after_a?.status, "skipped");
		assert.equal(skipRes.checkpoint.nodes.report?.status, "done");

		// 2. Hard smoke execution failure (exit 42) never becomes a skipped outcome or runs report.
		const failEventsStart = readJsonLines(eventsFile).length;
		const failStore = manager.openArtifactStore("hard-fail-flow");
		const failBrief = await failStore.publishArtifact({
			port: "brief",
			kind: "x-brief",
			id: "brief-fail",
			data: JSON.stringify({ tag: "fail", rejectA: false, rejectB: false, failSmokeA: true }),
			artifactTypes: { "x-brief": { maxBytes: 16_384, format: "json" } },
		});
		assert.equal(failBrief.ok, true);
		const failRes = await manager.run({
			flowId: "hard-fail-flow",
			workflowId: "branch-outcomes-wf",
			rev: commit,
			inputs: { brief: failBrief.handle },
		});
		assert.equal(failRes.status, "failed");
		assert.equal(failRes.checkpoint.nodes.smoke_a?.status, "failed");
		assert.notEqual(failRes.checkpoint.nodes.verify_a?.status, "skipped");
		assert.notEqual(failRes.checkpoint.nodes.report?.status, "done");
		const failEvents = readJsonLines(eventsFile).slice(failEventsStart);
		assert.equal(failEvents.some((e) => e.stage === "report"), false);
		assert.equal(failEvents.some((e) => e.stage === "verify" && e.branch === "a"), false);
	});

	it("rejects tampered, forged, cross-branch, cross-flow, and missing-input skip payloads on commandRunner", async () => {
		const sb = makeSandbox("tamper");
		const eventsFile = path.join(sb.root, "events.jsonl");
		const reportManifestDir = path.join(sb.root, "report-manifests");
		fs.mkdirSync(reportManifestDir, { recursive: true, mode: 0o700 });
		const agentBinA = path.join(sb.binDir, "fake-proposer-a.mjs");
		const agentBinB = path.join(sb.binDir, "fake-proposer-b.mjs");
		makeFakeAgentScript(agentBinA, { label: "a", logFile: path.join(sb.root, "a.log"), outputKey: "proposal" });
		makeFakeAgentScript(agentBinB, { label: "b", logFile: path.join(sb.root, "b.log"), outputKey: "proposal" });

		const files = makeSymmetricWorkflowFiles({ eventsFile, reportManifestDir });
		const commit = commitFiles(sb.repoDir, sb.homeDir, files, "tamper fixture");
		const policy = createDefaultLocalPolicy({
			roles: {
				researcher_a: { role: "researcher_a", runner: "cli:agy", model: "cli:agy/gemini-helium-high", binaryPath: agentBinA },
				researcher_b: { role: "researcher_b", runner: "cli:agy", model: "cli:agy/gemini-helium-high", binaryPath: agentBinB },
			},
			resources: { verifier: 1 },
			limits: {
				maxConcurrency: 2,
				maxTotalExpansions: 64,
				maxDepth: 8,
				maxArtifactBytes: 65_536,
				maxPromptBytes: 65_536,
				maxAdapterTimeoutMs: 60_000,
				maxStdioBytes: 65_536,
			},
		});

		const previewBuilder = createBundlePreviewBuilder({
			snapshotsRoot: path.join(sb.stateDir, "snapshots"),
			env: sb.env,
		});
		const bundle = await previewBuilder.buildPreview({
			repoRoot: sb.repoDir,
			workflowId: "branch-outcomes-wf",
			rev: commit,
			policy,
		});
		const adapter = bundle.adapters.get("report_cmd")!;
		assert.equal(adapter.kind, "command");

		const artifactsRoot = path.join(sb.root, "artifacts");
		const store = createFileArtifactStore({ flowId: "tamper-flow", rootDir: artifactsRoot, maxArtifactBytes: 65_536 });
		const otherStore = createFileArtifactStore({ flowId: "other-flow", rootDir: artifactsRoot, maxArtifactBytes: 65_536 });

		const pub = async (s: typeof store, port: string, kind: ArtifactKind, id: string, data: unknown) => {
			const res = await s.publishArtifact({
				port,
				kind,
				id,
				data: JSON.stringify(data),
				artifactTypes: { "x-proposal": { maxBytes: 16_384, format: "json" } },
			});
			assert.equal(res.ok, true);
			return res.handle;
		};
		const propA = await pub(store, "proposal", "x-proposal", "pa", { summary: "pa" });
		const propB = await pub(store, "proposal", "x-proposal", "pb", { summary: "pb" });
		const smokeAPass = await pub(store, "verdict", "VerdictRef", "sap", { v: 1, status: "pass", summary: "ok" });
		const smokeAReject = await pub(store, "verdict", "VerdictRef", "sar", { v: 1, status: "reject", code: "bad_a", summary: "bad a" });
		const smokeBReject = await pub(store, "verdict", "VerdictRef", "sbr", { v: 1, status: "reject", code: "bad_b", summary: "bad b" });
		const verifyBPass = await pub(store, "verdict", "VerdictRef", "vbp", { v: 1, status: "pass", summary: "ok", score: 0.87 });
		const crossFlowReject = await pub(otherStore, "verdict", "VerdictRef", "cfr", { v: 1, status: "reject", code: "cross", summary: "cross" });

		// Strict ArtifactStore.stageAttemptInputs must still reject missing declared input.
		const directAttemptDir = path.join(sb.root, "direct-stage");
		fs.mkdirSync(directAttemptDir, { recursive: true, mode: 0o700 });
		const directStage = await store.stageAttemptInputs({
			attemptDir: directAttemptDir,
			inputs: { proposal_a: propA, proposal_b: propB, smoke_a: smokeAReject, smoke_b: smokeBReject, verify_b: verifyBPass },
			declaredInputs: adapter.spec.inputs,
			defaultMaxBytes: 32_768,
		});
		assert.equal(directStage.ok, false);
		assert.equal(directStage.code, "invalid_handle");

		const runner = createCommandAdapterRunner({ repoRoot: sb.repoDir });
		const makeIdentity = (idx: number, nodeKey = "report") => ({
			flowId: "tamper-flow",
			nodeKey,
			attemptNumber: idx,
			attemptId: `tamper-att-${idx}`,
			inputDigest: "a".repeat(64),
			bundleSha256: bundle.manifest.bundleSha256,
			policySha256: bundle.manifest.policySha256,
			receiptDigest: "b".repeat(64),
		});

		const baseInputs: Record<string, ArtifactHandle> = {
			proposal_a: propA,
			proposal_b: propB,
			smoke_a: smokeAReject,
			smoke_b: smokeBReject,
			verify_b: verifyBPass,
		};
		const baseOutcomes: Record<string, BranchInputOutcome> = {
			proposal_a: { state: "present", port: "proposal_a", source: "propose_a", handle: propA },
			proposal_b: { state: "present", port: "proposal_b", source: "propose_b", handle: propB },
			smoke_a: { state: "present", port: "smoke_a", source: "smoke_a", handle: smokeAReject },
			verify_a: { state: "skipped", port: "verify_a", source: "verify_a", reason: "upstream_skipped", verdict: smokeAReject },
			smoke_b: { state: "present", port: "smoke_b", source: "smoke_b", handle: smokeBReject },
			verify_b: { state: "present", port: "verify_b", source: "verify_b", handle: verifyBPass },
		};

		let attIdx = 0;
		const runCase = (
			label: string,
			inputs: Record<string, ArtifactHandle>,
			inputOutcomes?: Record<string, BranchInputOutcome>,
		) => {
			attIdx += 1;
			return runner.run({
				identity: makeIdentity(attIdx),
				adapter,
				bundle,
				artifacts: store,
				inputs,
				...(inputOutcomes !== undefined ? { inputOutcomes } : {}),
				attemptDir: path.join(sb.root, `tamper-att-${attIdx}`),
			}).then((res) => ({ label, res }));
		};

		const negativeCases: Array<{ label: string; inputs: Record<string, ArtifactHandle>; inputOutcomes?: Record<string, BranchInputOutcome> }> = [
			{
				label: "missing input without inputOutcomes",
				inputs: baseInputs,
				inputOutcomes: undefined,
			},
			{
				label: "skip on edge without onSkipped pass_outcome",
				inputs: { proposal_b: propB, smoke_a: smokeAReject, smoke_b: smokeBReject, verify_b: verifyBPass },
				inputOutcomes: {
					...baseOutcomes,
					proposal_a: { state: "skipped", port: "proposal_a", source: "propose_a", reason: "upstream_skipped", verdict: smokeAReject },
				},
			},
			{
				label: "wrong source binding",
				inputs: baseInputs,
				inputOutcomes: {
					...baseOutcomes,
					verify_a: { state: "skipped", port: "verify_a", source: "verify_b", reason: "upstream_skipped", verdict: smokeAReject },
				},
			},
			{
				label: "wrong port binding",
				inputs: baseInputs,
				inputOutcomes: {
					...baseOutcomes,
					verify_a: { state: "skipped", port: "verify_b", source: "verify_a", reason: "upstream_skipped", verdict: smokeAReject },
				},
			},
			{
				label: "invalid skip reason",
				inputs: baseInputs,
				inputOutcomes: {
					...baseOutcomes,
					verify_a: { state: "skipped", port: "verify_a", source: "verify_a", reason: "failed" as never, verdict: smokeAReject },
				},
			},
			{
				label: "missing verdict evidence on conditional upstream skip",
				inputs: baseInputs,
				inputOutcomes: {
					...baseOutcomes,
					verify_a: { state: "skipped", port: "verify_a", source: "verify_a", reason: "upstream_skipped" },
				},
			},
			{
				label: "passing verdict used for when:verdict_pass skip",
				inputs: { ...baseInputs, smoke_a: smokeAPass },
				inputOutcomes: {
					...baseOutcomes,
					smoke_a: { state: "present", port: "smoke_a", source: "smoke_a", handle: smokeAPass },
					verify_a: { state: "skipped", port: "verify_a", source: "verify_a", reason: "upstream_skipped", verdict: smokeAPass },
				},
			},
			{
				label: "cross-branch valid rejecting verdict used to skip verify_a when smoke_a passed",
				inputs: { ...baseInputs, smoke_a: smokeAPass },
				inputOutcomes: {
					...baseOutcomes,
					smoke_a: { state: "present", port: "smoke_a", source: "smoke_a", handle: smokeAPass },
					verify_a: { state: "skipped", port: "verify_a", source: "verify_a", reason: "upstream_skipped", verdict: smokeBReject },
				},
			},
			{
				label: "cross-flow verdict handle",
				inputs: baseInputs,
				inputOutcomes: {
					...baseOutcomes,
					verify_a: { state: "skipped", port: "verify_a", source: "verify_a", reason: "upstream_skipped", verdict: crossFlowReject },
				},
			},
			{
				label: "conflicting present handle and skipped outcome",
				inputs: { ...baseInputs, verify_a: verifyBPass },
				inputOutcomes: baseOutcomes,
			},
			{
				label: "present outcome disagrees with req.inputs handle",
				inputs: baseInputs,
				inputOutcomes: {
					...baseOutcomes,
					smoke_a: { state: "present", port: "smoke_a", source: "smoke_a", handle: smokeAPass },
				},
			},
			{
				label: "unexpected extra field on skipped outcome",
				inputs: baseInputs,
				inputOutcomes: {
					...baseOutcomes,
					verify_a: { ...baseOutcomes.verify_a, fakePath: "/tmp/fake" } as never,
				},
			},
			{
				label: "missing port from inputOutcomes map",
				inputs: baseInputs,
				inputOutcomes: Object.fromEntries(Object.entries(baseOutcomes).filter(([k]) => k !== "proposal_b")),
			},
			{
				label: "undeclared port in inputOutcomes map",
				inputs: baseInputs,
				inputOutcomes: {
					...baseOutcomes,
					extra: { state: "skipped", port: "extra", source: "x", reason: "upstream_skipped" },
				},
			},
		];

		for (const nc of negativeCases) {
			const { res } = await runCase(nc.label, nc.inputs, nc.inputOutcomes);
			assert.equal(res.status, "failed", `expected failure for '${nc.label}', got ${res.status}`);
		}

		// Tampered rejecting verdict artifact on disk must fail closed.
		assert.ok(smokeAReject.path);
		const tamperedAbs = path.join(artifactsRoot, smokeAReject.path);
		const origBytes = fs.readFileSync(tamperedAbs);
		try {
			fs.writeFileSync(tamperedAbs, JSON.stringify({ v: 1, status: "reject", code: "tampered", summary: "tampered" }));
			const { res } = await runCase("tampered verdict artifact bytes", baseInputs, baseOutcomes);
			assert.equal(res.status, "failed");
			assert.equal(res.code, "hash_mismatch");
		} finally {
			fs.writeFileSync(tamperedAbs, origBytes);
		}
		assert.equal(readJsonLines(eventsFile).length, 0, "no tampered command invocation should ever spawn report");
	});

	it("invalidates stale report attempts when skipped outcome evidence changes and fails resume on tampered verdict", async () => {
		const sb = makeSandbox("invalidation");
		const eventsFile = path.join(sb.root, "events.jsonl");
		const reportManifestDir = path.join(sb.root, "report-manifests");
		fs.mkdirSync(reportManifestDir, { recursive: true, mode: 0o700 });
		const agentBinA = path.join(sb.binDir, "fake-proposer-a.mjs");
		const agentBinB = path.join(sb.binDir, "fake-proposer-b.mjs");
		makeFakeAgentScript(agentBinA, { label: "a", logFile: path.join(sb.root, "a.log"), outputKey: "proposal" });
		makeFakeAgentScript(agentBinB, { label: "b", logFile: path.join(sb.root, "b.log"), outputKey: "proposal" });

		const files = makeSymmetricWorkflowFiles({ eventsFile, reportManifestDir });
		const commit = commitFiles(sb.repoDir, sb.homeDir, files, "invalidation fixture");
		const policy = createDefaultLocalPolicy({
			roles: {
				researcher_a: { role: "researcher_a", runner: "cli:agy", model: "cli:agy/gemini-helium-high", binaryPath: agentBinA },
				researcher_b: { role: "researcher_b", runner: "cli:agy", model: "cli:agy/gemini-helium-high", binaryPath: agentBinB },
			},
			resources: { verifier: 1 },
			limits: {
				maxConcurrency: 2,
				maxTotalExpansions: 64,
				maxDepth: 8,
				maxArtifactBytes: 65_536,
				maxPromptBytes: 65_536,
				maxAdapterTimeoutMs: 60_000,
				maxStdioBytes: 65_536,
			},
		});
		writePolicy(sb.policyPath, policy);
		const flowManager = new FlowManager(sb.repoDir);
		flowManager.initProject({ preset: "git-hybrid" });
		const manager = new WorkflowManager(sb.repoDir, {
			stateDir: sb.stateDir,
			policyPath: sb.policyPath,
			homeDir: sb.homeDir,
			env: sb.env,
			store: flowManager.store,
		});
		const preview = await manager.preview({ workflowId: "branch-outcomes-wf", rev: commit });
		approvePreview(flowManager, manager, preview);

		// 1. Run combo-a, tamper persisted rejecting verdict file, verify resume fails closed.
		const flowId = "tamper-resume";
		const store = manager.openArtifactStore(flowId);
		const brief = await store.publishArtifact({
			port: "brief",
			kind: "x-brief",
			id: "brief-tr",
			data: JSON.stringify({ tag: "tr", rejectA: true, rejectB: false }),
			artifactTypes: { "x-brief": { maxBytes: 16_384, format: "json" } },
		});
		assert.equal(brief.ok, true);
		const res1 = await manager.run({ flowId, workflowId: "branch-outcomes-wf", rev: commit, inputs: { brief: brief.handle } });
		assert.equal(res1.status, "completed");
		const smokeAHandle = res1.checkpoint.nodes.smoke_a?.outputs?.verdict;
		assert.ok(smokeAHandle?.path);
		const smokeAPath = path.join(manager.flowPaths(flowId).artifactsDir, smokeAHandle.path);
		fs.writeFileSync(smokeAPath, JSON.stringify({ v: 1, status: "reject", code: "tampered", summary: "tampered" }));
		const res2 = await manager.resume({ flowId, workflowId: "branch-outcomes-wf", rev: commit, inputs: { brief: brief.handle } });
		assert.equal(res2.status, "failed");
		assert.match(res2.error ?? "", /hash_mismatch/);

		// 2. Attempt inputDigest strictly changes when skipped outcome verdict handle or state changes,
		// and a real WorkflowScheduler resume re-runs report instead of reusing the stale attempt.
		const reportNode = preview.bundle.workflow.nodes.find((n) => n.id === "report")!;
		const baseDigestArgs = {
			bundleSha256: preview.manifest.bundleSha256,
			policySha256: preview.manifest.policySha256,
			receiptDigest: "r".repeat(64),
			binding: "bind",
			node: reportNode,
			subgraphHash: null,
		};
		const d1 = computeAttemptInputDigest({
			...baseDigestArgs,
			inputs: {
				verify_a: { state: "skipped", port: "verify_a", source: "verify_a", reason: "upstream_skipped", verdict: smokeAHandle },
			},
		});
		const d2 = computeAttemptInputDigest({
			...baseDigestArgs,
			inputs: {
				verify_a: { state: "skipped", port: "verify_a", source: "verify_a", reason: "upstream_skipped", verdict: { ...smokeAHandle, sha256: "f".repeat(64) } },
			},
		});
		const d3 = computeAttemptInputDigest({
			...baseDigestArgs,
			inputs: {
				verify_a: { state: "present", port: "verify_a", source: "verify_a", handle: smokeAHandle },
			},
		});
		assert.notEqual(d1, d2);
		assert.notEqual(d1, d3);
		assert.notEqual(d2, d3);

		// Real WorkflowScheduler resume invalidation when upstream rejecting verdict changes.
		const invFlowId = "evidence-change-flow";
		const invArtifactsRoot = path.join(sb.root, "inv-artifacts");
		const invStore = createFileArtifactStore({ flowId: invFlowId, rootDir: invArtifactsRoot, maxArtifactBytes: 32_768 });
		const invBrief = await invStore.publishArtifact({
			port: "brief",
			kind: "x-brief",
			id: "inv-brief",
			data: JSON.stringify({ tag: "inv", rejectA: true, rejectB: false }),
			artifactTypes: { "x-brief": { maxBytes: 16_384, format: "json" } },
		});
		assert.equal(invBrief.ok, true);
		const invCp = createWorkflowCheckpoint({
			flowId: invFlowId,
			bundle: preview.bundle,
			receiptDigest: "r".repeat(64),
			inputHashes: computeInputHashes({ brief: invBrief.handle }),
			maxConcurrency: 2,
		});
		const invPropA = await invStore.publishArtifact({
			port: "proposal",
			kind: "x-proposal",
			id: "inv-pa",
			data: JSON.stringify({ branch: "a", summary: "pa" }),
			artifactTypes: { "x-proposal": { maxBytes: 16_384, format: "json" } },
		});
		const invPropB = await invStore.publishArtifact({
			port: "proposal",
			kind: "x-proposal",
			id: "inv-pb",
			data: JSON.stringify({ branch: "b", summary: "pb" }),
			artifactTypes: { "x-proposal": { maxBytes: 16_384, format: "json" } },
		});
		const invSmokeARej1 = await invStore.publishArtifact({
			port: "verdict",
			kind: "VerdictRef",
			id: "inv-sa-1",
			data: JSON.stringify({ v: 1, status: "reject", code: "rej_1", summary: "rej 1" }),
		});
		const invSmokeARej2 = await invStore.publishArtifact({
			port: "verdict",
			kind: "VerdictRef",
			id: "inv-sa-2",
			data: JSON.stringify({ v: 1, status: "reject", code: "rej_2", summary: "rej 2" }),
		});
		const invSmokeBPass = await invStore.publishArtifact({
			port: "verdict",
			kind: "VerdictRef",
			id: "inv-sb",
			data: JSON.stringify({ v: 1, status: "pass", summary: "ok" }),
		});
		const invVerifyB = await invStore.publishArtifact({
			port: "verdict",
			kind: "VerdictRef",
			id: "inv-vb",
			data: JSON.stringify({ v: 1, status: "pass", summary: "ok", score: 0.87 }),
		});
		const invReport1 = await invStore.publishArtifact({
			port: "report",
			kind: "x-report",
			id: "inv-r1",
			data: JSON.stringify({ rev: 1 }),
			artifactTypes: { "x-report": { maxBytes: 32_768, format: "json" } },
		});
		const invReport2 = await invStore.publishArtifact({
			port: "report",
			kind: "x-report",
			id: "inv-r2",
			data: JSON.stringify({ rev: 2 }),
			artifactTypes: { "x-report": { maxBytes: 32_768, format: "json" } },
		});
		assert.ok(invPropA.ok && invPropB.ok && invSmokeARej1.ok && invSmokeARej2.ok && invSmokeBPass.ok && invVerifyB.ok && invReport1.ok && invReport2.ok);

		const seenReportEvidenceCodes: string[] = [];
		let reportIdx = 0;
		const makeInvScheduler = (smokeAResult: { handle: ArtifactHandle; verdict: VerdictRef }) =>
			new WorkflowScheduler({
				maxConcurrency: 2,
				maxTotalExpansions: 32,
				maxDepth: 4,
				bundle: preview.bundle,
				artifacts: invStore,
				attempts: new CheckpointAttemptLedger({ checkpoint: invCp }),
				slots: new MemorySlotManager(),
				cancellation: createCancellationHandle(),
				agentRunner: {
					async run(req) {
						return {
							status: "done",
							outputs: { proposal: req.adapter.adapterId === "proposer_a" ? invPropA.handle : invPropB.handle },
							verdicts: {},
							exitCode: 0,
							stdoutBytes: 0,
							stderrBytes: 0,
							durationMs: 0,
						};
					},
				},
				commandRunner: {
					async run(req) {
						const id = req.adapter.adapterId;
						if (id === "smoke_a_cmd") {
							return {
								status: "rejected",
								outputs: { verdict: smokeAResult.handle },
								verdicts: { verdict: smokeAResult.verdict },
								exitCode: 10,
								stdoutBytes: 0,
								stderrBytes: 0,
								durationMs: 0,
								reason: smokeAResult.verdict.code ?? "rej",
							};
						}
						if (id === "smoke_b_cmd") {
							return {
								status: "done",
								outputs: { verdict: invSmokeBPass.handle },
								verdicts: { verdict: { v: 1, status: "pass", summary: "ok" } },
								exitCode: 0,
								stdoutBytes: 0,
								stderrBytes: 0,
								durationMs: 0,
							};
						}
						if (id === "verify_b_cmd") {
							return {
								status: "done",
								outputs: { verdict: invVerifyB.handle },
								verdicts: { verdict: { v: 1, status: "pass", summary: "ok", score: 0.87 } },
								exitCode: 0,
								stdoutBytes: 0,
								stderrBytes: 0,
								durationMs: 0,
							};
						}
						if (id === "report_cmd") {
							reportIdx += 1;
							const vA = req.inputOutcomes?.verify_a;
							assert.ok(vA && vA.state === "skipped" && vA.verdict);
							seenReportEvidenceCodes.push(vA.verdict.id);
							const reportHandle: ArtifactHandle = reportIdx === 1 ? invReport1.handle : invReport2.handle;
							return {
								status: "done",
								outputs: { report: reportHandle } as Record<string, ArtifactHandle>,
								verdicts: {} as Record<string, VerdictRef>,
								exitCode: 0,
								stdoutBytes: 0,
								stderrBytes: 0,
								durationMs: 0,
							};
						}
						throw new Error(`unexpected adapter ${id}`);
					},
				},
			});

		const invRun1 = await makeInvScheduler({
			handle: invSmokeARej1.handle,
			verdict: { v: 1, status: "reject", code: "rej_1", summary: "rej 1" },
		}).run({
			flowId: invFlowId,
			checkpoint: invCp,
			inputs: { brief: invBrief.handle },
			receiptDigest: "r".repeat(64),
		});
		assert.equal(invRun1.status, "completed");
		assert.equal(reportIdx, 1);

		// Mutate smoke_a's recorded attempt to the new rejecting verdict handle to simulate changed upstream evidence.
		const attemptsObj = invCp.workflowMeta!.attempts!;
		const smokeAAtt = Object.values(attemptsObj).find((a) => a.identity.nodeKey === "smoke_a")!;
		smokeAAtt.outputs = { verdict: invSmokeARej2.handle };
		smokeAAtt.verdict = { v: 1, status: "reject", code: "rej_2", summary: "rej 2" };

		const invRun2 = await makeInvScheduler({
			handle: invSmokeARej2.handle,
			verdict: { v: 1, status: "reject", code: "rej_2", summary: "rej 2" },
		}).run({
			flowId: invFlowId,
			checkpoint: invCp,
			inputs: { brief: invBrief.handle },
			receiptDigest: "r".repeat(64),
		});
		assert.equal(invRun2.status, "completed");
		assert.equal(reportIdx, 2, "report must re-run when skipped verdict evidence changes");
		assert.deepEqual(seenReportEvidenceCodes, ["inv-sa-1", "inv-sa-2"]);
		assert.equal(invRun2.outputs.report.id, "inv-r2");
	});

	it("frames verified skipped and present outcomes for real agent adapters, enforces prompt limit, and refuses forged skips before spawn", async () => {
		const sb = makeSandbox("agent-framing");
		const agentLogFile = path.join(sb.root, "agent-log.jsonl");
		const agentRecordFile = path.join(sb.root, "agent-record.json");
		const agentBin = path.join(sb.binDir, "fake-agent-report.mjs");
		makeFakeAgentScript(agentBin, { label: "agent-report", logFile: agentLogFile, outputKey: "report", recordFile: agentRecordFile });

		const workflow: WorkflowSpec = {
			version: 1,
			id: "agent-join-wf",
			label: "Agent Join Outcome Framing",
			isolation: "read_research",
			inputs: {
				smoke_a: "VerdictRef",
				verify_b: "VerdictRef",
			},
			outputs: { report: "x-report" },
			artifacts: {
				"x-report": { maxBytes: 16_384, format: "json" },
			},
			adapters: {
				gate_a: {
					id: "gate_a",
					kind: "command",
					script: "scripts/noop.mjs",
					inputs: { verdict: "VerdictRef" },
					outputs: { verdict: "VerdictRef" },
					timeoutMs: 10_000,
					maxOutputBytes: 16_384,
					replayPolicy: "never",
				},
				report_agent: {
					id: "report_agent",
					kind: "agent",
					role: "reporter",
					prompt: "prompts/report.md",
					inputs: {
						smoke_a: "VerdictRef",
						verify_a: "VerdictRef",
						verify_b: "VerdictRef",
					},
					outputs: { report: "x-report" },
					timeoutMs: 10_000,
					maxPromptBytes: 8_192,
					maxOutputBytes: 16_384,
					readOnly: true,
					replayPolicy: "never",
				},
			},
			limits: { maxConcurrency: 2, maxTotalExpansions: 16, maxDepth: 2, maxArtifactBytes: 16_384 },
			nodes: [
				{ id: "verify_a", kind: "gate", via: "cmd", adapter: "gate_a", inputs: { verdict: "VerdictRef" }, outputs: { verdict: "VerdictRef" } },
				{
					id: "report",
					kind: "agent",
					impl: "adapter",
					readOnly: true,
					adapter: "report_agent",
					inputs: { smoke_a: "VerdictRef", verify_a: "VerdictRef", verify_b: "VerdictRef" },
					outputs: { report: "x-report" },
				},
			],
			edges: [
				["$in.smoke_a", "verify_a.verdict", { when: "verdict_pass" }],
				["$in.smoke_a", "report.smoke_a"],
				["verify_a.verdict", "report.verify_a", { onSkipped: "pass_outcome" }],
				["$in.verify_b", "report.verify_b"],
				["report.report", "$out.report"],
			],
		};

		const commit = commitFiles(
			sb.repoDir,
			sb.homeDir,
			{
				".factory/workflows/agent-join-wf.json": `${JSON.stringify(workflow, null, 2)}\n`,
				"prompts/report.md": "Summarize present and skipped branch outcomes.\n",
				"scripts/noop.mjs": "process.exit(1);\n",
			},
			"agent join wf",
		);
		const policy = createDefaultLocalPolicy({
			roles: {
				reporter: { role: "reporter", runner: "cli:agy", model: "cli:agy/gemini-helium-high", binaryPath: agentBin },
			},
			limits: {
				maxConcurrency: 2,
				maxTotalExpansions: 16,
				maxDepth: 2,
				maxArtifactBytes: 16_384,
				maxPromptBytes: 8_192,
				maxAdapterTimeoutMs: 30_000,
				maxStdioBytes: 65_536,
			},
		});
		const previewBuilder = createBundlePreviewBuilder({
			snapshotsRoot: path.join(sb.stateDir, "snapshots"),
			env: sb.env,
		});
		const bundle: ExecutionBundle = await previewBuilder.buildPreview({
			repoRoot: sb.repoDir,
			workflowId: "agent-join-wf",
			rev: commit,
			policy,
		});

		const artifactsRoot = path.join(sb.root, "agent-artifacts");
		const store = createFileArtifactStore({ flowId: "agent-flow", rootDir: artifactsRoot, maxArtifactBytes: 16_384 });
		const smokeAReject = (await store.publishArtifact({
			port: "verdict",
			kind: "VerdictRef",
			id: "smoke-a-rej",
			data: JSON.stringify({ v: 1, status: "reject", code: "bad_syntax", summary: "smoke a failed", reason: "parse_error" }),
		}));
		assert.equal(smokeAReject.ok, true);
		const verifyBPass = await store.publishArtifact({
			port: "verdict",
			kind: "VerdictRef",
			id: "verify-b-ok",
			data: JSON.stringify({ v: 1, status: "pass", summary: "verify b ok", score: 0.99 }),
		});
		assert.equal(verifyBPass.ok, true);

		const cp = createWorkflowCheckpoint({
			flowId: "agent-flow",
			bundle,
			receiptDigest: "c".repeat(64),
			inputHashes: computeInputHashes({
				smoke_a: smokeAReject.handle,
				verify_b: verifyBPass.handle,
			}),
			maxConcurrency: 2,
		});
		const agentRunner = createAgentAdapterRunner({
			policy,
			repoRoot: sb.repoDir,
			snapshotsRoot: path.join(sb.stateDir, "snapshots"),
			env: sb.env,
		});

		const res = await new WorkflowScheduler({
			maxConcurrency: 2,
			maxTotalExpansions: 16,
			maxDepth: 2,
			bundle,
			artifacts: store,
			attempts: new CheckpointAttemptLedger({ checkpoint: cp }),
			slots: new MemorySlotManager(),
			cancellation: createCancellationHandle(),
			commandRunner: createCommandAdapterRunner({ repoRoot: sb.repoDir }),
			agentRunner,
		}).run({
			flowId: "agent-flow",
			checkpoint: cp,
			inputs: { smoke_a: smokeAReject.handle, verify_b: verifyBPass.handle },
			receiptDigest: "c".repeat(64),
		});
		assert.equal(res.status, "completed", res.error);
		assert.equal(cp.nodes.verify_a?.status, "skipped");
		const rec = JSON.parse(fs.readFileSync(agentRecordFile, "utf8")) as {
			stagedInputs: Record<string, string>;
			stagedDirEntries: Record<string, string[]>;
			inputOutcomes: Record<string, Record<string, unknown>>;
		};
		assert.deepEqual(Object.keys(rec.stagedInputs).sort(), ["smoke_a", "verify_b"]);
		const dirFiles = Object.values(rec.stagedDirEntries)[0];
		assert.equal(dirFiles.length, 2);
		assert.equal(dirFiles.some((f) => f.startsWith("verify_a")), false);
		assert.equal(rec.inputOutcomes.verify_a.state, "skipped");
		assert.equal(rec.inputOutcomes.verify_a.source, "verify_a");
		assert.equal(rec.inputOutcomes.verify_a.reason, "upstream_skipped");
		assert.equal((rec.inputOutcomes.verify_a.verdict as VerdictRef).code, "bad_syntax");
		assertNoPathLeaks(rec.inputOutcomes, [artifactsRoot, sb.homeDir, sb.repoDir], "agent inputOutcomes");

		// Direct forged skip passed to agentRunner must fail closed with ZERO spawns.
		const spawnsBeforeForge = readJsonLines(agentLogFile).length;
		const reportAdapter = bundle.adapters.get("report_agent")!;
		assert.equal(reportAdapter.kind, "agent");
		const forgedRes = await agentRunner.run({
			identity: {
				flowId: "agent-flow",
				nodeKey: "report",
				attemptNumber: 9,
				attemptId: "agent-forged-1",
				inputDigest: "d".repeat(64),
				bundleSha256: bundle.manifest.bundleSha256,
				policySha256: bundle.manifest.policySha256,
				receiptDigest: "c".repeat(64),
			},
			adapter: reportAdapter,
			bundle,
			artifacts: store,
			inputs: { smoke_a: smokeAReject.handle, verify_b: verifyBPass.handle },
			inputOutcomes: {
				smoke_a: { state: "present", port: "smoke_a", source: "$in.smoke_a", handle: smokeAReject.handle },
				verify_a: { state: "skipped", port: "verify_a", source: "wrong_source", reason: "upstream_skipped", verdict: smokeAReject.handle },
				verify_b: { state: "present", port: "verify_b", source: "$in.verify_b", handle: verifyBPass.handle },
			},
			attemptDir: path.join(sb.root, "agent-forged-attempt"),
		});
		assert.equal(forgedRes.status, "failed");
		assert.equal(readJsonLines(agentLogFile).length, spawnsBeforeForge);

		// Prompt size limit strictly counts inputOutcomes (tight role maxPromptBytes fits base prompt + staged paths, fails once inputOutcomes is appended).
		const tinyPolicy = createDefaultLocalPolicy({
			roles: {
				reporter: { role: "reporter", runner: "cli:agy", model: "cli:agy/gemini-helium-high", binaryPath: agentBin, maxPromptBytes: 500 },
			},
			limits: {
				maxConcurrency: 2,
				maxTotalExpansions: 16,
				maxDepth: 2,
				maxArtifactBytes: 16_384,
				maxPromptBytes: 8_192,
				maxAdapterTimeoutMs: 30_000,
				maxStdioBytes: 65_536,
			},
		});
		const tinyBundle = await previewBuilder.buildPreview({
			repoRoot: sb.repoDir,
			workflowId: "agent-join-wf",
			rev: commit,
			policy: tinyPolicy,
		});
		const tinyAdapter = tinyBundle.adapters.get("report_agent")!;
		assert.equal(tinyAdapter.kind, "agent");
		const tinyRunner = createAgentAdapterRunner({
			policy: tinyPolicy,
			repoRoot: sb.repoDir,
			snapshotsRoot: path.join(sb.stateDir, "snapshots"),
			env: sb.env,
		});
		const tinyRes = await tinyRunner.run({
			identity: {
				flowId: "agent-flow",
				nodeKey: "report",
				attemptNumber: 1,
				attemptId: "agent-tiny-1",
				inputDigest: "e".repeat(64),
				bundleSha256: tinyBundle.manifest.bundleSha256,
				policySha256: tinyBundle.manifest.policySha256,
				receiptDigest: "c".repeat(64),
			},
			adapter: tinyAdapter,
			bundle: tinyBundle,
			artifacts: store,
			inputs: { smoke_a: smokeAReject.handle, verify_b: verifyBPass.handle },
			inputOutcomes: {
				smoke_a: { state: "present", port: "smoke_a", source: "$in.smoke_a", handle: smokeAReject.handle },
				verify_a: { state: "skipped", port: "verify_a", source: "verify_a", reason: "upstream_skipped", verdict: smokeAReject.handle },
				verify_b: { state: "present", port: "verify_b", source: "$in.verify_b", handle: verifyBPass.handle },
			},
			attemptDir: path.join(sb.root, "agent-tiny-attempt"),
		});
		assert.equal(tinyRes.status, "failed");
		assert.equal(tinyRes.code, "prompt_too_large");
		assert.equal(readJsonLines(agentLogFile).length, spawnsBeforeForge);

		// Simple present-only agent invocation without inputOutcomes omits `inputOutcomes=` line.
		const presentOnlyRecordFile = path.join(sb.root, "present-only-record.json");
		const presentOnlyBin = path.join(sb.binDir, "fake-agent-present.mjs");
		makeFakeAgentScript(presentOnlyBin, { label: "present-only", logFile: agentLogFile, outputKey: "report", recordFile: presentOnlyRecordFile });
		const presentPolicy = createDefaultLocalPolicy({
			roles: {
				reporter: { role: "reporter", runner: "cli:agy", model: "cli:agy/gemini-helium-high", binaryPath: presentOnlyBin },
			},
			limits: {
				maxConcurrency: 2,
				maxTotalExpansions: 16,
				maxDepth: 2,
				maxArtifactBytes: 16_384,
				maxPromptBytes: 8_192,
				maxAdapterTimeoutMs: 30_000,
				maxStdioBytes: 65_536,
			},
		});
		const presentBundle = await previewBuilder.buildPreview({
			repoRoot: sb.repoDir,
			workflowId: "agent-join-wf",
			rev: commit,
			policy: presentPolicy,
		});
		const presentAdapter = presentBundle.adapters.get("report_agent")!;
		assert.equal(presentAdapter.kind, "agent");
		const presentRunner = createAgentAdapterRunner({
			policy: presentPolicy,
			repoRoot: sb.repoDir,
			snapshotsRoot: path.join(sb.stateDir, "snapshots"),
			env: sb.env,
		});
		const presentRes = await presentRunner.run({
			identity: {
				flowId: "agent-flow",
				nodeKey: "report",
				attemptNumber: 1,
				attemptId: "agent-present-1",
				inputDigest: "f".repeat(64),
				bundleSha256: presentBundle.manifest.bundleSha256,
				policySha256: presentBundle.manifest.policySha256,
				receiptDigest: "c".repeat(64),
			},
			adapter: presentAdapter,
			bundle: presentBundle,
			artifacts: store,
			inputs: { smoke_a: smokeAReject.handle, verify_a: verifyBPass.handle, verify_b: verifyBPass.handle },
			attemptDir: path.join(sb.root, "agent-present-attempt"),
		});
		assert.equal(presentRes.status, "done", presentRes.status === "failed" ? presentRes.error : undefined);
		const presentRec = JSON.parse(fs.readFileSync(presentOnlyRecordFile, "utf8")) as { prompt: string; inputOutcomes: unknown };
		assert.equal(presentRec.prompt.includes("inputOutcomes="), false);
		assert.equal(presentRec.inputOutcomes, null);
	});
});
