import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { FlowManager, TICKET_LOOP_WORKFLOW } from "../extensions/pi-factory/v2/flow/index.ts";
import type {
	ArtifactTypeSpec,
	AgentAdapterSpec,
	CommandAdapterSpec,
	FlowCheckpoint,
	StorePresetKind,
	SubGraphSpec,
	WorkflowSpec,
} from "../extensions/pi-factory/v2/types.ts";
import {
	WorkflowManager,
	WorkflowManagerError,
	createDefaultLocalPolicy,
	createFileResourceSlotManager,
	createTrustStore,
	isProcessOrGroupAlive,
	resolveRepoId,
	validateLocalPolicy,
} from "../extensions/pi-factory/v2/workflow/index.ts";
import { FileLeaseManager, resolveGitCommonLocksDir } from "../extensions/pi-factory/v2/locks.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MANAGER_MODULE_URL = pathToFileURL(path.join(REPO_ROOT, "extensions", "pi-factory", "v2", "workflow", "index.ts")).href;

const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "pi-factory-e5-07-"));
const trackedChildren = new Set<ChildProcess>();
const trackedPids = new Set<number>();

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
	for (const pid of trackedPids) {
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			// already exited
		}
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// already exited
		}
	}
	fs.rmSync(TEST_ROOT, { recursive: true, force: true });
});

function mkEnv(homeDir: string, stateDir: string, policyPath: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
	return {
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		HOME: homeDir,
		XDG_CONFIG_HOME: path.join(homeDir, ".config"),
		XDG_STATE_HOME: path.join(homeDir, ".local", "state"),
		PI_FACTORY_WORKFLOW_STATE_DIR: stateDir,
		PI_FACTORY_WORKFLOW_POLICY_PATH: policyPath,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_TERMINAL_PROMPT: "0",
		...extra,
	};
}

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

function writePolicy(policyPath: string, policyObj: unknown): void {
	fs.mkdirSync(path.dirname(policyPath), { recursive: true, mode: 0o700 });
	fs.writeFileSync(policyPath, `${JSON.stringify(policyObj, null, 2)}\n`, { mode: 0o600 });
}

function makeFakeAgentScript(binPath: string, opts: { countFile: string; recordFile?: string; outputKey?: string }): void {
	const script = `#!/usr/bin/env node
import fs from "node:fs";

const countFile = ${JSON.stringify(opts.countFile)};
const recordFile = ${JSON.stringify(opts.recordFile ?? "")};
const outputKey = ${JSON.stringify(opts.outputKey ?? "proposal")};

const prev = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8").trim() || "0") : 0;
fs.writeFileSync(countFile, String(prev + 1), "utf8");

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
const inputPayloads = {};
for (const [port, filePath] of Object.entries(stagedInputs)) {
	const raw = fs.readFileSync(filePath, "utf8");
	try { inputPayloads[port] = JSON.parse(raw); } catch { inputPayloads[port] = raw; }
}

if (recordFile) {
	fs.writeFileSync(recordFile, JSON.stringify({
		model: model ?? null,
		depth: process.env.PI_FACTORY_DEPTH ?? null,
		childFlag: process.env.PI_FACTORY_CHILD ?? null,
		inputPayloads,
	}, null, 2), "utf8");
}

const envelope = JSON.stringify({
	v: 1,
	outputs: {
		[outputKey]: {
			title: "Deterministic proposal",
			model: model ?? null,
			briefTopic: inputPayloads.brief?.topic ?? "default",
		},
	},
});

process.stdout.write(JSON.stringify({ event: "init", conversation_id: "conv-1", init: { model: model ?? "default" } }) + "\\n");
process.stdout.write(JSON.stringify({
	event: "result",
	result: {
		conversation_id: "conv-1",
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

async function waitForFile(filePath: string, timeoutMs = 8_000): Promise<string> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (fs.existsSync(filePath)) {
			const text = fs.readFileSync(filePath, "utf8");
			if (text.length > 0) return text;
		}
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error(`Timed out waiting for file: ${filePath}`);
}

async function waitUntilDead(pid: number, timeoutMs = 4_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			process.kill(pid, 0);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
		}
		await new Promise((r) => setTimeout(r, 25));
	}
	try {
		process.kill(pid, 0);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH";
	}
}

function readCount(countFile: string): number {
	if (!fs.existsSync(countFile)) return 0;
	return Number(fs.readFileSync(countFile, "utf8").trim() || "0");
}

function killChildTree(child: ChildProcess): void {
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

function runWorker(script: string, env: NodeJS.ProcessEnv, timeoutMs = 15_000): Promise<{ code: number; stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
			cwd: REPO_ROOT,
			env,
			stdio: ["ignore", "pipe", "pipe"],
			detached: true,
		});
		trackedChildren.add(child);
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d) => { stdout += String(d); });
		child.stderr.on("data", (d) => { stderr += String(d); });
		const timer = setTimeout(() => {
			killChildTree(child);
			reject(new Error(`Worker timed out after ${timeoutMs}ms\nstdout:\n${stdout}\nstderr:\n${stderr}`));
		}, timeoutMs);
		timer.unref?.();
		child.on("close", (code) => {
			clearTimeout(timer);
			trackedChildren.delete(child);
			resolve({ code: code ?? -1, stdout, stderr });
		});
		child.on("error", (err) => {
			clearTimeout(timer);
			trackedChildren.delete(child);
			reject(err);
		});
	});
}

function spawnWorker(script: string, env: NodeJS.ProcessEnv, timeoutMs = 15_000): {
	child: ChildProcess;
	kill: () => void;
	done: Promise<{ code: number; stdout: string; stderr: string }>;
} {
	const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
		cwd: REPO_ROOT,
		env,
		stdio: ["ignore", "pipe", "pipe"],
		detached: true,
	});
	trackedChildren.add(child);
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (d) => { stdout += String(d); });
	child.stderr.on("data", (d) => { stderr += String(d); });
	const kill = () => killChildTree(child);
	const done = new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
		const timer = setTimeout(() => {
			kill();
			reject(new Error(`Spawned worker timed out after ${timeoutMs}ms\nstdout:\n${stdout}\nstderr:\n${stderr}`));
		}, timeoutMs);
		timer.unref?.();
		child.on("close", (code) => {
			clearTimeout(timer);
			trackedChildren.delete(child);
			resolve({ code: code ?? -1, stdout, stderr });
		});
		child.on("error", (err) => {
			clearTimeout(timer);
			trackedChildren.delete(child);
			reject(err);
		});
	});
	return { child, kill, done };
}

function listRefs(repoDir: string, homeDir: string): string[] {
	const out = git(repoDir, homeDir, ["for-each-ref", "--format=%(refname)"]);
	return out ? out.split("\n").filter(Boolean).sort() : [];
}

function approvePreview(
	flowManager: FlowManager,
	manager: WorkflowManager,
	preview: Awaited<ReturnType<WorkflowManager["preview"]>>,
	overrides: Partial<{ expiresAt: string; repoId: string; policySha256: string; bundleSha256: string; commitSha: string; now: string }> = {},
) {
	for (const spec of preview.requiredSpecApprovals) {
		flowManager.store.approveSpec(spec.id, spec.sha256);
	}
	const trustStore = createTrustStore({ receiptsDir: manager.paths.receiptsDir, repoRoot: manager.repoRoot });
	return trustStore.writeReceipt({
		version: 1,
		receiptId: `rcpt-${Date.now()}-${Math.random().toString(16).slice(2)}`,
		repoId: overrides.repoId ?? preview.repoId,
		commitSha: overrides.commitSha ?? preview.commitSha,
		workflowId: preview.workflowId,
		workflowSha256: preview.manifest.workflowSha256,
		bundleSha256: overrides.bundleSha256 ?? preview.manifest.bundleSha256,
		policySha256: overrides.policySha256 ?? preview.policySha256,
		approvedBy: "human",
		approvedAt: overrides.now ?? "2026-12-19T23:00:00.000Z",
		...(overrides.expiresAt ? { expiresAt: overrides.expiresAt } : {}),
	});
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

function makePilotFiles(opts: {
	agentPrompt?: string;
	smokeACode?: string;
	smokeBCode?: string;
	verifierCode?: string;
	reportCode?: string;
	includeSubgraph?: boolean;
}) {
	const artifactTypes: Record<string, ArtifactTypeSpec> = {
		"x-brief": { maxBytes: 16_384, format: "json" },
		"x-proposal": { maxBytes: 16_384, format: "json" },
		"x-report": { maxBytes: 16_384, format: "json" },
	};

	const adapters: Record<string, AgentAdapterSpec | CommandAdapterSpec> = {
		proposer: {
			id: "proposer",
			kind: "agent",
			role: "researcher",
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
			script: "scripts/smoke-a.mjs",
			inputs: { proposal: "x-proposal" },
			outputs: { verdict: "VerdictRef" },
			timeoutMs: 10_000,
			maxOutputBytes: 16_384,
			rejectExitCodes: [10],
			replayPolicy: "never",
		},
		smoke_b_cmd: {
			id: "smoke_b_cmd",
			kind: "command",
			script: "scripts/smoke-b.mjs",
			inputs: { brief: "x-brief" },
			outputs: { verdict: "VerdictRef" },
			timeoutMs: 10_000,
			maxOutputBytes: 16_384,
			rejectExitCodes: [10],
			replayPolicy: "never",
		},
		verifier_cmd: {
			id: "verifier_cmd",
			kind: "command",
			script: "scripts/verify.mjs",
			inputs: { proposal: "x-proposal" },
			outputs: { verdict: "VerdictRef" },
			resource: "verifier",
			timeoutMs: 15_000,
			maxOutputBytes: 16_384,
			replayPolicy: "never",
		},
		verifier_b_cmd: {
			id: "verifier_b_cmd",
			kind: "command",
			script: "scripts/verify.mjs",
			inputs: { brief: "x-brief" },
			outputs: { verdict: "VerdictRef" },
			resource: "verifier",
			timeoutMs: 15_000,
			maxOutputBytes: 16_384,
			replayPolicy: "never",
		},
		report_cmd: {
			id: "report_cmd",
			kind: "command",
			script: "scripts/report.mjs",
			inputs: {
				proposal_a: "x-proposal",
				smoke_a: "VerdictRef",
				verify_a: "VerdictRef",
				smoke_b: "VerdictRef",
			},
			outputs: { report: "x-report" },
			timeoutMs: 10_000,
			maxOutputBytes: 16_384,
			replayPolicy: "never",
		},
	};

	const subgraphs: Record<string, SubGraphSpec> = {};
	if (opts.includeSubgraph) {
		subgraphs["pilot-sub"] = {
			version: 1,
			id: "pilot-sub",
			label: "Pilot subgraph",
			inputs: { brief: "x-brief" },
			outputs: { verdict: "VerdictRef" },
			artifacts: { "x-brief": { maxBytes: 16_384, format: "json" } },
			adapters: {
				smoke_sub_cmd: {
					id: "smoke_sub_cmd",
					kind: "command",
					script: "scripts/smoke-b.mjs",
					inputs: { brief: "x-brief" },
					outputs: { verdict: "VerdictRef" },
					timeoutMs: 10_000,
					maxOutputBytes: 16_384,
					rejectExitCodes: [10],
					replayPolicy: "never",
				},
			},
			nodes: [
				{ id: "inner", kind: "gate", via: "cmd", adapter: "smoke_sub_cmd", inputs: { brief: "x-brief" }, outputs: { verdict: "VerdictRef" } },
			],
			edges: [
				["$in.brief", "inner.brief"],
				["inner.verdict", "$out.verdict"],
			],
		};
	}

	const workflow: WorkflowSpec = {
		version: 1,
		id: "pilot-wf",
		label: "E5-07 Pilot Workflow",
		isolation: "read_research",
		inputs: { brief: "x-brief" },
		outputs: { report: "x-report" },
		artifacts: artifactTypes,
		adapters,
		limits: {
			maxConcurrency: 2,
			maxTotalExpansions: 32,
			maxDepth: 4,
			maxArtifactBytes: 16_384,
		},
		nodes: [
			{ id: "propose_a", kind: "agent", impl: "adapter", readOnly: true, adapter: "proposer", inputs: { brief: "x-brief" }, outputs: { proposal: "x-proposal" } },
			{ id: "smoke_a", kind: "gate", via: "cmd", adapter: "smoke_a_cmd", inputs: { proposal: "x-proposal" }, outputs: { verdict: "VerdictRef" } },
			{ id: "verify_a", kind: "gate", via: "cmd", adapter: "verifier_cmd", inputs: { proposal: "x-proposal" }, outputs: { verdict: "VerdictRef" } },
			opts.includeSubgraph
				? { id: "smoke_b", kind: "loop", over: "once", subgraph: "pilot-sub", inputs: { brief: "x-brief" }, outputs: { verdict: "VerdictRef" } }
				: { id: "smoke_b", kind: "gate", via: "cmd", adapter: "smoke_b_cmd", inputs: { brief: "x-brief" }, outputs: { verdict: "VerdictRef" } },
			{ id: "verify_b", kind: "gate", via: "cmd", adapter: "verifier_b_cmd", inputs: { brief: "x-brief" }, outputs: { verdict: "VerdictRef" } },
			{
				id: "report",
				kind: "gate",
				via: "cmd",
				adapter: "report_cmd",
				inputs: {
					proposal_a: "x-proposal",
					smoke_a: "VerdictRef",
					verify_a: "VerdictRef",
					smoke_b: "VerdictRef",
				},
				outputs: { report: "x-report" },
			},
		],
		edges: [
			["$in.brief", "propose_a.brief"],
			["propose_a.proposal", "smoke_a.proposal"],
			["propose_a.proposal", "verify_a.proposal"],
			["smoke_a.verdict", "verify_a.proposal", { when: "verdict_pass" }].slice(0, 2) as never, // replaced below
		],
	};

	// Clean typed edges: `when: "verdict_pass"` gates verify_a on smoke_a.verdict and verify_b on smoke_b.verdict.
	workflow.edges = [
		["$in.brief", "propose_a.brief"],
		["propose_a.proposal", "smoke_a.proposal"],
		["propose_a.proposal", "verify_a.proposal"],
		["smoke_a.verdict", "verify_a.verdict", { when: "verdict_pass" }],
		["$in.brief", "smoke_b.brief"],
		["$in.brief", "verify_b.brief"],
		["smoke_b.verdict", "verify_b.verdict", { when: "verdict_pass" }],
		["propose_a.proposal", "report.proposal_a"],
		["smoke_a.verdict", "report.smoke_a"],
		["verify_a.verdict", "report.verify_a"],
		["smoke_b.verdict", "report.smoke_b"],
		["report.report", "$out.report"],
	];
	// Declare gate ports matching conditional edge targets (validator checks exact endpoints).
	workflow.nodes = workflow.nodes.map((node) => {
		if (node.id === "verify_a") {
			return { ...node, inputs: { proposal: "x-proposal", verdict: "VerdictRef" } };
		}
		if (node.id === "verify_b") {
			return { ...node, inputs: { brief: "x-brief", verdict: "VerdictRef" } };
		}
		return node;
	});
	// Match adapter input maps with gate input ports (stageAttemptInputs checks exact match).
	adapters.verifier_cmd = {
		...(adapters.verifier_cmd as CommandAdapterSpec),
		inputs: { proposal: "x-proposal", verdict: "VerdictRef" },
	};
	adapters.verifier_b_cmd = {
		...(adapters.verifier_b_cmd as CommandAdapterSpec),
		inputs: { brief: "x-brief", verdict: "VerdictRef" },
	};

	const smokeADefault = `import fs from "node:fs";
import path from "node:path";
const m = JSON.parse(fs.readFileSync(process.env.PI_FACTORY_INPUT_MANIFEST, "utf8"));
const proposal = JSON.parse(fs.readFileSync(m.inputs.proposal.path, "utf8"));
const outPath = path.join(m.outputDir, "verdict.json");
fs.writeFileSync(outPath, JSON.stringify({ v: 1, status: "pass", summary: "smoke A ok", details: { title: proposal.title } }));
fs.writeFileSync(m.outputManifestPath, JSON.stringify({ verdict: "out/verdict.json" }));
`;
	const smokeBDefault = `import fs from "node:fs";
import path from "node:path";
const m = JSON.parse(fs.readFileSync(process.env.PI_FACTORY_INPUT_MANIFEST, "utf8"));
const outPath = path.join(m.outputDir, "verdict.json");
fs.writeFileSync(outPath, JSON.stringify({ v: 1, status: "reject", code: "smoke_rejected", summary: "smoke B rejected", reason: "threshold_failed" }));
fs.writeFileSync(m.outputManifestPath, JSON.stringify({ verdict: "out/verdict.json" }));
process.exit(10);
`;
	const verifyDefault = `import fs from "node:fs";
import path from "node:path";
const m = JSON.parse(fs.readFileSync(process.env.PI_FACTORY_INPUT_MANIFEST, "utf8"));
const outPath = path.join(m.outputDir, "verdict.json");
fs.writeFileSync(outPath, JSON.stringify({ v: 1, status: "pass", summary: "verified ok", score: 0.95 }));
fs.writeFileSync(m.outputManifestPath, JSON.stringify({ verdict: "out/verdict.json" }));
`;
	const reportDefault = `import fs from "node:fs";
import path from "node:path";
const m = JSON.parse(fs.readFileSync(process.env.PI_FACTORY_INPUT_MANIFEST, "utf8"));
const proposalA = JSON.parse(fs.readFileSync(m.inputs.proposal_a.path, "utf8"));
const smokeA = JSON.parse(fs.readFileSync(m.inputs.smoke_a.path, "utf8"));
const verifyA = JSON.parse(fs.readFileSync(m.inputs.verify_a.path, "utf8"));
const smokeB = JSON.parse(fs.readFileSync(m.inputs.smoke_b.path, "utf8"));
const outPath = path.join(m.outputDir, "report.json");
fs.writeFileSync(outPath, JSON.stringify({
	accepted: { title: proposalA.title, smoke: smokeA.status, verify: verifyA.status, score: verifyA.score },
	rejected: { smoke: smokeB.status, code: smokeB.code, reason: smokeB.reason },
}));
fs.writeFileSync(m.outputManifestPath, JSON.stringify({ report: "out/report.json" }));
`;

	const files: Record<string, string> = {
		".factory/workflows/pilot-wf.json": `${JSON.stringify(workflow, null, 2)}\n`,
		"prompts/propose.md": opts.agentPrompt ?? "Produce a deterministic JSON proposal for the given brief.\n",
		"scripts/smoke-a.mjs": opts.smokeACode ?? smokeADefault,
		"scripts/smoke-b.mjs": opts.smokeBCode ?? smokeBDefault,
		"scripts/verify.mjs": opts.verifierCode ?? verifyDefault,
		"scripts/report.mjs": opts.reportCode ?? reportDefault,
	};
	for (const [id, sg] of Object.entries(subgraphs)) {
		files[`.factory/subgraphs/${id}.json`] = `${JSON.stringify(sg, null, 2)}\n`;
	}
	return files;
}

describe("E5-07 WorkflowManager integration", () => {
	it("enforces missing binary pin at preview, approval/receipt/drift/tampering with zero launches, and clean checkout", async () => {
		const sb = makeSandbox("auth");
		const agentCountFile = path.join(sb.root, "agent.count");
		const verifyCountFile = path.join(sb.root, "verify.count");
		const agentBin = path.join(sb.binDir, "fake-agy.mjs");
		makeFakeAgentScript(agentBin, { countFile: agentCountFile });

		const flowManager = new FlowManager(sb.repoDir);
		flowManager.initProject({ preset: "git-hybrid" });
		const files = makePilotFiles({
			includeSubgraph: true,
			verifierCode: `import fs from "node:fs";
import path from "node:path";
const c = ${JSON.stringify(verifyCountFile)};
fs.writeFileSync(c, String((fs.existsSync(c) ? Number(fs.readFileSync(c, "utf8")) : 0) + 1));
const m = JSON.parse(fs.readFileSync(process.env.PI_FACTORY_INPUT_MANIFEST, "utf8"));
const outPath = path.join(m.outputDir, "verdict.json");
fs.writeFileSync(outPath, JSON.stringify({ v: 1, status: "pass", summary: "ok" }));
fs.writeFileSync(m.outputManifestPath, JSON.stringify({ verdict: "out/verdict.json" }));
`,
		});
		const commit1 = commitFiles(sb.repoDir, sb.homeDir, files, "pilot v1");
		const refsBefore = listRefs(sb.repoDir, sb.homeDir);

		// 1. Missing binaryPath pin on reachable agent role refused at preview.
		const unpinnedPolicy = createDefaultLocalPolicy({
			roles: {
				researcher: { role: "researcher", runner: "cli:agy", model: "cli:agy/gemini-helium-high" },
			},
			resources: { verifier: 1 },
			limits: { maxConcurrency: 2, maxTotalExpansions: 64, maxDepth: 8, maxArtifactBytes: 65_536, maxPromptBytes: 65_536, maxAdapterTimeoutMs: 60_000, maxStdioBytes: 65_536 },
		});
		writePolicy(sb.policyPath, unpinnedPolicy);
		const manager = new WorkflowManager(sb.repoDir, { stateDir: sb.stateDir, policyPath: sb.policyPath, homeDir: sb.homeDir, env: sb.env, store: flowManager.store });
		await assert.rejects(() => manager.preview({ workflowId: "pilot-wf", rev: commit1 }), /role_binary_unbound|binaryPath/);

		// 2. Pinned policy succeeds preview, reports unapproved.
		const pinnedPolicy = createDefaultLocalPolicy({
			roles: {
				researcher: { role: "researcher", runner: "cli:agy", model: "cli:agy/gemini-helium-high", binaryPath: agentBin },
			},
			resources: { verifier: 1 },
			limits: { maxConcurrency: 2, maxTotalExpansions: 64, maxDepth: 8, maxArtifactBytes: 65_536, maxPromptBytes: 65_536, maxAdapterTimeoutMs: 60_000, maxStdioBytes: 65_536 },
		});
		writePolicy(sb.policyPath, pinnedPolicy);
		const preview = await manager.preview({ workflowId: "pilot-wf", rev: commit1 });
		assert.equal(preview.authorization.ok, false);
		assert.equal(preview.pinnedAgentBinaries.researcher, agentBin);
		assert.ok(preview.requiredSpecApprovals.some((s) => s.kind === "subgraph" && s.id === "pilot-sub"));

		const flowId = "auth-flow";
		const store = manager.openArtifactStore(flowId);
		const brief = await store.publishArtifact({ port: "brief", kind: "x-brief", id: "brief-1", data: JSON.stringify({ topic: "alpha" }), artifactTypes: { "x-brief": { maxBytes: 16_384, format: "json" } } });
		assert.equal(brief.ok, true);
		const inputs = { brief: brief.handle };

		// 3. Missing receipt and spec approval -> rejected, zero launches, no checkpoint created.
		await assert.rejects(() => manager.run({ flowId, workflowId: "pilot-wf", rev: commit1, inputs }), (err: unknown) => {
			assert.ok(err instanceof WorkflowManagerError);
			assert.equal(err.code, "spec_unapproved");
			return true;
		});
		assert.equal(readCount(agentCountFile), 0);
		assert.equal(readCount(verifyCountFile), 0);
		assert.equal(fs.existsSync(manager.flowPaths(flowId).checkpointPath), false);

		// 4. Approve root workflow ONLY (omit reachable subgraph) + write receipt -> still rejected!
		const rootSpec = preview.requiredSpecApprovals.find((s) => s.kind === "workflow")!;
		flowManager.store.approveSpec(rootSpec.id, rootSpec.sha256);
		const trustStore = createTrustStore({ receiptsDir: manager.paths.receiptsDir, repoRoot: manager.repoRoot });
		trustStore.writeReceipt({
			version: 1,
			receiptId: "rcpt-partial",
			repoId: preview.repoId,
			commitSha: preview.commitSha,
			workflowId: preview.workflowId,
			workflowSha256: preview.manifest.workflowSha256,
			bundleSha256: preview.manifest.bundleSha256,
			policySha256: preview.policySha256,
			approvedBy: "human",
			approvedAt: "2026-12-19T23:00:00.000Z",
		});
		await assert.rejects(() => manager.run({ flowId, workflowId: "pilot-wf", rev: commit1, inputs }), (err: unknown) => {
			assert.ok(err instanceof WorkflowManagerError);
			assert.equal(err.code, "spec_unapproved");
			return true;
		});
		assert.equal(readCount(agentCountFile), 0);

		// 5. Approve all specs, revoke receipt -> missing_receipt!
		approvePreview(flowManager, manager, preview);
		trustStore.revokeReceipt(preview.repoId, preview.workflowId);
		await assert.rejects(() => manager.run({ flowId, workflowId: "pilot-wf", rev: commit1, inputs }), (err: unknown) => {
			assert.ok(err instanceof WorkflowManagerError);
			assert.equal(err.code, "missing_receipt");
			return true;
		});

		// 6. Expired receipt -> rejected!
		approvePreview(flowManager, manager, preview, { now: "2020-01-01T00:00:00.000Z", expiresAt: "2020-01-02T00:00:00.000Z" });
		await assert.rejects(() => manager.run({ flowId, workflowId: "pilot-wf", rev: commit1, inputs }), (err: unknown) => {
			assert.ok(err instanceof WorkflowManagerError);
			assert.equal(err.code, "expired");
			return true;
		});

		// 7. Wrong expectedBundleSha256 / policy drift -> rejected!
		approvePreview(flowManager, manager, preview);
		await assert.rejects(
			() => manager.run({ flowId, workflowId: "pilot-wf", rev: commit1, inputs, expectedBundleSha256: "f".repeat(64) }),
			(err: unknown) => err instanceof WorkflowManagerError && err.code === "bundle_drift",
		);
		const driftedPolicy = createDefaultLocalPolicy({
			...pinnedPolicy,
			limits: { ...pinnedPolicy.limits, maxConcurrency: 3 },
		});
		writePolicy(sb.policyPath, driftedPolicy);
		await assert.rejects(() => manager.run({ flowId, workflowId: "pilot-wf", rev: commit1, inputs }), (err: unknown) => {
			assert.ok(err instanceof WorkflowManagerError);
			assert.equal(err.code, "policy_drift");
			return true;
		});
		writePolicy(sb.policyPath, pinnedPolicy);

		// 8. Script/prompt drift in a new commit -> rejected against old receipt!
		const commit2 = commitFiles(sb.repoDir, sb.homeDir, { "prompts/propose.md": "DRIFTED PROMPT\n" }, "drift prompt");
		await assert.rejects(() => manager.run({ flowId, workflowId: "pilot-wf", rev: commit2, inputs }), (err: unknown) => {
			assert.ok(err instanceof WorkflowManagerError);
			assert.ok(["commit_mismatch", "bundle_drift", "spec_unapproved"].includes(err.code));
			return true;
		});

		// 9. Wrong repoId receipt -> rejected!
		approvePreview(flowManager, manager, preview, { repoId: "b".repeat(64) });
		// Receipt written under wrong repoId leaves real repoId missing_receipt.
		trustStore.revokeReceipt(preview.repoId, preview.workflowId);
		await assert.rejects(() => manager.run({ flowId, workflowId: "pilot-wf", rev: commit1, inputs }), (err: unknown) => {
			assert.ok(err instanceof WorkflowManagerError);
			assert.equal(err.code, "missing_receipt");
			return true;
		});

		// 10. Tampered snapshot file -> rejected!
		approvePreview(flowManager, manager, preview);
		const checkoutStatusBefore = git(sb.repoDir, sb.homeDir, ["status", "--porcelain"]);
		const opsBeforePath = path.join(sb.repoDir, ".factory", "ops.jsonl");
		const opsBefore = fs.readFileSync(opsBeforePath, "utf8");
		const snapPrompt = path.join(preview.bundle.snapshotDir, "prompts", "propose.md");
		fs.chmodSync(snapPrompt, 0o600);
		fs.writeFileSync(snapPrompt, "TAMPERED\n");
		await assert.rejects(() => manager.run({ flowId, workflowId: "pilot-wf", rev: commit1, inputs }), (err: unknown) => {
			assert.ok(err instanceof WorkflowManagerError);
			assert.equal(err.code, "bundle_tampered");
			return true;
		});

		// 11. State root inside checkout refused.
		assert.throws(() => new WorkflowManager(sb.repoDir, { stateDir: path.join(sb.repoDir, ".evil-state"), homeDir: sb.homeDir, env: sb.env }));

		assert.equal(readCount(agentCountFile), 0);
		assert.equal(readCount(verifyCountFile), 0);
		assert.deepEqual(listRefs(sb.repoDir, sb.homeDir), refsBefore);
		assert.equal(git(sb.repoDir, sb.homeDir, ["status", "--porcelain"]), checkoutStatusBefore);
		assert.equal(fs.readFileSync(opsBeforePath, "utf8"), opsBefore);
	});

	it("runs full pilot with rejection handling, report output, owner-only state, disjoint paths, and no parent depth bump", async () => {
		const sb = makeSandbox("pilot");
		const agentCountFile = path.join(sb.root, "agent.count");
		const agentRecordFile = path.join(sb.root, "agent.record.json");
		const verifyCountFile = path.join(sb.root, "verify.count");
		const agentBin = path.join(sb.binDir, "fake-agy.mjs");
		makeFakeAgentScript(agentBin, { countFile: agentCountFile, recordFile: agentRecordFile });

		const flowManager = new FlowManager(sb.repoDir);
		flowManager.initProject({ preset: "git-hybrid" });
		const files = makePilotFiles({
			verifierCode: `import fs from "node:fs";
import path from "node:path";
const c = ${JSON.stringify(verifyCountFile)};
fs.writeFileSync(c, String((fs.existsSync(c) ? Number(fs.readFileSync(c, "utf8")) : 0) + 1));
const m = JSON.parse(fs.readFileSync(process.env.PI_FACTORY_INPUT_MANIFEST, "utf8"));
const outPath = path.join(m.outputDir, "verdict.json");
fs.writeFileSync(outPath, JSON.stringify({ v: 1, status: "pass", summary: "verified ok", score: 0.95 }));
fs.writeFileSync(m.outputManifestPath, JSON.stringify({ verdict: "out/verdict.json" }));
`,
		});
		const commit = commitFiles(sb.repoDir, sb.homeDir, files, "pilot");
		const refsBefore = listRefs(sb.repoDir, sb.homeDir);
		const parentDepthBefore = process.env.PI_FACTORY_DEPTH;

		const policy = createDefaultLocalPolicy({
			roles: {
				researcher: { role: "researcher", runner: "cli:agy", model: "cli:agy/gemini-helium-high", binaryPath: agentBin },
			},
			resources: { verifier: 1 },
			limits: { maxConcurrency: 2, maxTotalExpansions: 64, maxDepth: 8, maxArtifactBytes: 65_536, maxPromptBytes: 65_536, maxAdapterTimeoutMs: 60_000, maxStdioBytes: 65_536 },
		});
		writePolicy(sb.policyPath, policy);

		const manager = new WorkflowManager(sb.repoDir, { stateDir: sb.stateDir, policyPath: sb.policyPath, homeDir: sb.homeDir, env: sb.env, store: flowManager.store });
		const preview = await manager.preview({ workflowId: "pilot-wf", rev: commit });
		approvePreview(flowManager, manager, preview);
		const checkoutStatusBefore = git(sb.repoDir, sb.homeDir, ["status", "--porcelain"]);
		const opsPath = path.join(sb.repoDir, ".factory", "ops.jsonl");
		const opsBefore = fs.readFileSync(opsPath, "utf8");

		const flowId = "pilot-run-1";
		const artifacts = manager.openArtifactStore(flowId);
		const brief = await artifacts.publishArtifact({ port: "brief", kind: "x-brief", id: "brief-1", data: JSON.stringify({ topic: "pilot-topic" }), artifactTypes: { "x-brief": { maxBytes: 16_384, format: "json" } } });
		assert.equal(brief.ok, true);

		const result = await manager.run({
			flowId,
			workflowId: "pilot-wf",
			rev: commit,
			inputs: { brief: brief.handle },
			expectedBundleSha256: preview.manifest.bundleSha256,
			expectedPolicySha256: preview.policySha256,
		});

		assert.equal(result.status, "completed", result.error);
		assert.equal(readCount(agentCountFile), 1);
		assert.equal(readCount(verifyCountFile), 1); // verify_b skipped after smoke_b reject!
		assert.equal(process.env.PI_FACTORY_DEPTH, parentDepthBefore);

		const agentRecord = JSON.parse(fs.readFileSync(agentRecordFile, "utf8"));
		assert.equal(agentRecord.depth, "1");
		assert.equal(agentRecord.childFlag, "1");
		assert.equal(agentRecord.inputPayloads.brief.topic, "pilot-topic");

		// Verify report artifact via ArtifactStore.
		assert.ok(result.outputs.report);
		const reportBytes = await artifacts.readVerifiedBytes(result.outputs.report, "x-report", { maxBytes: 16_384, expectedFlowId: flowId });
		assert.equal(reportBytes.ok, true);
		const report = JSON.parse(Buffer.from(reportBytes.bytes).toString("utf8"));
		assert.equal(report.accepted.smoke, "pass");
		assert.equal(report.accepted.verify, "pass");
		assert.equal(report.accepted.score, 0.95);
		assert.equal(report.rejected.smoke, "reject");
		assert.equal(report.rejected.code, "smoke_rejected");

		// Owner-only permissions & disjoint sibling attempt directory.
		const paths = manager.flowPaths(flowId);
		assert.equal(fs.lstatSync(paths.flowDir).mode & 0o077, 0);
		assert.equal(fs.lstatSync(paths.artifactsDir).mode & 0o077, 0);
		assert.equal(fs.lstatSync(paths.checkpointPath).mode & 0o077, 0);
		const siblings = fs.readdirSync(paths.flowDir).filter((n) => n.startsWith(".pi-factory-attempts-"));
		assert.equal(siblings.length, 1);
		assert.equal(fs.lstatSync(path.join(paths.flowDir, siblings[0])).mode & 0o077, 0);

		// No target refs or checkout mutations by WorkflowManager.
		assert.deepEqual(listRefs(sb.repoDir, sb.homeDir), refsBefore);
		assert.equal(git(sb.repoDir, sb.homeDir, ["status", "--porcelain"]), checkoutStatusBefore);
		assert.equal(fs.readFileSync(opsPath, "utf8"), opsBefore);

		// Resume in a separate Node process reuses completed work with zero new invocations.
		const resumeScript = `
			import { WorkflowManager } from ${JSON.stringify(MANAGER_MODULE_URL)};
			const m = new WorkflowManager(${JSON.stringify(sb.repoDir)}, {
				stateDir: ${JSON.stringify(sb.stateDir)},
				policyPath: ${JSON.stringify(sb.policyPath)},
				homeDir: ${JSON.stringify(sb.homeDir)},
			});
			const res = await m.resume({
				flowId: ${JSON.stringify(flowId)},
				inputs: ${JSON.stringify({ brief: brief.handle })},
			});
			process.stdout.write(JSON.stringify({ status: res.status, hasReport: Boolean(res.outputs.report) }));
		`;
		const worker = await runWorker(resumeScript, sb.env);
		assert.equal(worker.code, 0, worker.stderr);
		const resumed = JSON.parse(worker.stdout);
		assert.equal(resumed.status, "completed");
		assert.equal(resumed.hasReport, true);
		assert.equal(readCount(agentCountFile), 1);
		assert.equal(readCount(verifyCountFile), 1);
	});

	it("preserves uncertainty for crash between slot acquire and leaseId persist, blocks second verifier, and reconciles cleanly", async () => {
		const sb = makeSandbox("reconcile");
		const agentCountFile = path.join(sb.root, "agent.count");
		const verifyCountFile = path.join(sb.root, "verify.count");
		const agentBin = path.join(sb.binDir, "fake-agy.mjs");
		makeFakeAgentScript(agentBin, { countFile: agentCountFile });

		const flowManager = new FlowManager(sb.repoDir);
		flowManager.initProject({ preset: "git-hybrid" });
		const files = makePilotFiles({
			verifierCode: `import fs from "node:fs";
import path from "node:path";
const c = ${JSON.stringify(verifyCountFile)};
fs.writeFileSync(c, String((fs.existsSync(c) ? Number(fs.readFileSync(c, "utf8")) : 0) + 1));
const m = JSON.parse(fs.readFileSync(process.env.PI_FACTORY_INPUT_MANIFEST, "utf8"));
const outPath = path.join(m.outputDir, "verdict.json");
fs.writeFileSync(outPath, JSON.stringify({ v: 1, status: "pass", summary: "verified after reconcile", score: 0.99 }));
fs.writeFileSync(m.outputManifestPath, JSON.stringify({ verdict: "out/verdict.json" }));
`,
		});
		const commit = commitFiles(sb.repoDir, sb.homeDir, files, "pilot");
		const policy = createDefaultLocalPolicy({
			roles: {
				researcher: { role: "researcher", runner: "cli:agy", model: "cli:agy/gemini-helium-high", binaryPath: agentBin },
			},
			resources: { verifier: 1 },
			limits: { maxConcurrency: 2, maxTotalExpansions: 64, maxDepth: 8, maxArtifactBytes: 65_536, maxPromptBytes: 65_536, maxAdapterTimeoutMs: 60_000, maxStdioBytes: 65_536 },
		});
		writePolicy(sb.policyPath, policy);

		const manager = new WorkflowManager(sb.repoDir, { stateDir: sb.stateDir, policyPath: sb.policyPath, homeDir: sb.homeDir, env: sb.env, store: flowManager.store });
		const preview = await manager.preview({ workflowId: "pilot-wf", rev: commit });
		const receipt = approvePreview(flowManager, manager, preview);

		// First run to completion so we have valid upstream completed attempts (propose_a, smoke_a, smoke_b).
		const flowId = "uncertain-flow";
		const artifacts = manager.openArtifactStore(flowId);
		const brief = await artifacts.publishArtifact({ port: "brief", kind: "x-brief", id: "brief-1", data: JSON.stringify({ topic: "rec" }), artifactTypes: { "x-brief": { maxBytes: 16_384, format: "json" } } });
		assert.equal(brief.ok, true);
		const initial = await manager.run({ flowId, workflowId: "pilot-wf", rev: commit, inputs: { brief: brief.handle } });
		assert.equal(initial.status, "completed");
		assert.equal(readCount(agentCountFile), 1);
		assert.equal(readCount(verifyCountFile), 1);

		// Mutate checkpoint to simulate crash on verify_a BETWEEN slot acquire and persisting resourceLeaseId.
		const cpPath = manager.flowPaths(flowId).checkpointPath;
		const cp = JSON.parse(fs.readFileSync(cpPath, "utf8")) as FlowCheckpoint;
		const attempts = cp.workflowMeta!.attempts!;
		const verifyEntry = Object.entries(attempts).find(([, rec]) => rec.identity.nodeKey === "verify_a")!;
		const [verifyAttemptId, verifyRec] = verifyEntry;
		const orphanAttemptId = verifyAttemptId;
		verifyRec.status = "pending";
		delete verifyRec.resourceLeaseId;
		delete verifyRec.outputs;
		delete verifyRec.endedAt;
		delete verifyRec.startedAt;
		// Remove report attempt so downstream re-runs after verify_a completes.
		for (const [k, rec] of Object.entries(attempts)) {
			if (rec.identity.nodeKey === "report") delete attempts[k];
		}
		cp.nodes.verify_a = { nodeId: "verify_a", status: "running" };
		cp.nodes.report = { nodeId: "report", status: "pending" };
		cp.status = "running";
		fs.writeFileSync(cpPath, `${JSON.stringify(cp, null, 2)}\n`, { mode: 0o600 });

		// Acquire a real slot lease representing a dead manager (ownerPid=99999999) with NO resourceLeaseId on attempt!
		const repoId = resolveRepoId(sb.repoDir);
		const slots = createFileResourceSlotManager({ slotsDir: manager.paths.slotsDir, ownerPid: 99999999 });
		const orphanLease = await slots.tryAcquire({
			repoId,
			resourceName: "verifier",
			capacity: 1,
			flowId,
			attemptId: orphanAttemptId,
		});
		assert.ok(orphanLease);

		// Manager death alone NEVER frees capacity.
		const slots2 = createFileResourceSlotManager({ slotsDir: manager.paths.slotsDir });
		assert.equal(await slots2.tryAcquire({ repoId, resourceName: "verifier", capacity: 1, flowId: "other-flow", attemptId: "other-att" }), undefined);

		// Resume in a separate process blocks with needs_you and does NOT invoke a second verifier!
		const blockedWorker = await runWorker(`
			import { WorkflowManager } from ${JSON.stringify(MANAGER_MODULE_URL)};
			const m = new WorkflowManager(${JSON.stringify(sb.repoDir)}, { stateDir: ${JSON.stringify(sb.stateDir)}, policyPath: ${JSON.stringify(sb.policyPath)}, homeDir: ${JSON.stringify(sb.homeDir)} });
			const res = await m.resume({ flowId: ${JSON.stringify(flowId)}, inputs: ${JSON.stringify({ brief: brief.handle })} });
			process.stdout.write(JSON.stringify({ status: res.status, error: res.error }));
		`, sb.env);
		assert.equal(blockedWorker.code, 0, blockedWorker.stderr);
		const blocked = JSON.parse(blockedWorker.stdout);
		assert.equal(blocked.status, "needs_you");
		assert.equal(readCount(verifyCountFile), 1);

		const st = await manager.status(flowId);
		assert.ok(st);
		assert.equal(st.activeLeases.length, 1);
		assert.equal(st.activeLeases[0].attemptId, orphanAttemptId);
		assert.equal(st.uncertainAttempts.length, 1);

		// Forged checkpoint receiptDigest must fail closed on resume!
		const forgedCp = JSON.parse(fs.readFileSync(cpPath, "utf8")) as FlowCheckpoint;
		const savedDigest = forgedCp.workflowMeta!.receiptDigest;
		assert.equal(savedDigest, receipt.digest);
		forgedCp.workflowMeta!.receiptDigest = "0".repeat(64);
		fs.writeFileSync(cpPath, `${JSON.stringify(forgedCp, null, 2)}\n`, { mode: 0o600 });
		await assert.rejects(
			() => manager.resume({ flowId, inputs: { brief: brief.handle } }),
			(err: unknown) => err instanceof WorkflowManagerError && err.code === "checkpoint_mismatch",
		);
		forgedCp.workflowMeta!.receiptDigest = savedDigest;
		fs.writeFileSync(cpPath, `${JSON.stringify(forgedCp, null, 2)}\n`, { mode: 0o600 });

		// Non-human reconciliation rejected.
		await assert.rejects(
			() => manager.reconcile({ flowId, nodeKey: "verify_a", attemptId: orphanAttemptId, action: "mark_failed_safe_to_retry", by: "agent" as never, note: "nope" }),
			/human/,
		);

		// keep_blocked preserves uncertainty and lease.
		await manager.reconcile({ flowId, nodeKey: "verify_a", attemptId: orphanAttemptId, action: "keep_blocked", by: "human", note: "still checking" });
		assert.equal((await manager.status(flowId))!.activeLeases.length, 1);

		// Human mark_failed_safe_to_retry releases orphaned lease matched by (flowId, attemptId)!
		const reconciled = await manager.reconcile({
			flowId,
			nodeKey: "verify_a",
			attemptId: orphanAttemptId,
			action: "mark_failed_safe_to_retry",
			by: "human",
			note: "confirmed verifier exited",
		});
		assert.deepEqual(reconciled.reconciledLeaseIds, [orphanLease.leaseId]);
		assert.equal((await manager.status(flowId))!.activeLeases.length, 0);

		// Resume now retries verify_a cleanly and reuses propose_a (agent count stays 1!).
		const finalRes = await manager.resume({ flowId, inputs: { brief: brief.handle } });
		assert.equal(finalRes.status, "completed", finalRes.error);
		assert.equal(readCount(agentCountFile), 1);
		assert.equal(readCount(verifyCountFile), 2);
	});

	it("cancels a running flow from a second controller, enforces same-flow exclusivity without blocking distinct flows, and shares slots across linked worktrees", async () => {
		const sb = makeSandbox("concurrency");
		const startedFile = path.join(sb.root, "started.pid");
		const releaseFile = path.join(sb.root, "release");
		const afterFile = path.join(sb.root, "after.count");
		const activeFile = path.join(sb.root, "active.count");
		const maxActiveFile = path.join(sb.root, "max-active.count");

		const flowManager = new FlowManager(sb.repoDir);
		flowManager.initProject({ preset: "git-hybrid" });

		const gateWf: WorkflowSpec = {
			version: 1,
			id: "slot-wf",
			label: "Slot and Cancel Workflow",
			isolation: "read_research",
			inputs: {},
			outputs: { verdict: "VerdictRef" },
			adapters: {
				wait_cmd: {
					id: "wait_cmd",
					kind: "command",
					script: "scripts/wait.mjs",
					inputs: {},
					outputs: { verdict: "VerdictRef" },
					resource: "verifier",
					timeoutMs: 15_000,
					maxOutputBytes: 16_384,
					replayPolicy: "never",
				},
				after_cmd: {
					id: "after_cmd",
					kind: "command",
					script: "scripts/after.mjs",
					inputs: { prev: "VerdictRef" },
					outputs: { verdict: "VerdictRef" },
					timeoutMs: 10_000,
					maxOutputBytes: 16_384,
					replayPolicy: "never",
				},
			},
			limits: { maxConcurrency: 1, maxTotalExpansions: 16, maxDepth: 4, maxArtifactBytes: 16_384 },
			nodes: [
				{ id: "wait", kind: "gate", via: "cmd", adapter: "wait_cmd", inputs: {}, outputs: { verdict: "VerdictRef" } },
				{ id: "after", kind: "gate", via: "cmd", adapter: "after_cmd", inputs: { prev: "VerdictRef" }, outputs: { verdict: "VerdictRef" } },
			],
			edges: [
				["wait.verdict", "after.prev"],
				["after.verdict", "$out.verdict"],
			],
		};

		const waitScript = `import fs from "node:fs";
import path from "node:path";
const m = JSON.parse(fs.readFileSync(process.env.PI_FACTORY_INPUT_MANIFEST, "utf8"));
const activeFile = ${JSON.stringify(activeFile)};
const maxActiveFile = ${JSON.stringify(maxActiveFile)};
const startedFile = ${JSON.stringify(startedFile)};
const releaseFile = ${JSON.stringify(releaseFile)};

const lock = activeFile + ".lock";
const withLock = (fn) => {
	for (;;) {
		try { fs.mkdirSync(lock); break; } catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2); }
	}
	try { fn(); } finally { fs.rmdirSync(lock); }
};
withLock(() => {
	const cur = fs.existsSync(activeFile) ? Number(fs.readFileSync(activeFile, "utf8")) : 0;
	const next = cur + 1;
	fs.writeFileSync(activeFile, String(next));
	const prevMax = fs.existsSync(maxActiveFile) ? Number(fs.readFileSync(maxActiveFile, "utf8")) : 0;
	if (next > prevMax) fs.writeFileSync(maxActiveFile, String(next));
});
fs.writeFileSync(startedFile + "." + m.flowId, String(process.pid));
const deadline = Date.now() + 10_000;
while (!fs.existsSync(releaseFile) && Date.now() < deadline) {
	await new Promise((r) => setTimeout(r, 20));
}
withLock(() => {
	const cur = fs.existsSync(activeFile) ? Number(fs.readFileSync(activeFile, "utf8")) : 1;
	fs.writeFileSync(activeFile, String(Math.max(0, cur - 1)));
});
const outPath = path.join(m.outputDir, "verdict.json");
fs.writeFileSync(outPath, JSON.stringify({ v: 1, status: "pass", summary: "done" }));
fs.writeFileSync(m.outputManifestPath, JSON.stringify({ verdict: "out/verdict.json" }));
`;
		const afterScript = `import fs from "node:fs";
import path from "node:path";
const c = ${JSON.stringify(afterFile)};
fs.writeFileSync(c, String((fs.existsSync(c) ? Number(fs.readFileSync(c, "utf8")) : 0) + 1));
const m = JSON.parse(fs.readFileSync(process.env.PI_FACTORY_INPUT_MANIFEST, "utf8"));
const outPath = path.join(m.outputDir, "verdict.json");
fs.writeFileSync(outPath, JSON.stringify({ v: 1, status: "pass", summary: "after ok" }));
fs.writeFileSync(m.outputManifestPath, JSON.stringify({ verdict: "out/verdict.json" }));
`;

		const commit = commitFiles(sb.repoDir, sb.homeDir, {
			".factory/workflows/slot-wf.json": `${JSON.stringify(gateWf, null, 2)}\n`,
			"scripts/wait.mjs": waitScript,
			"scripts/after.mjs": afterScript,
		}, "slot wf");

		const policy = createDefaultLocalPolicy({
			resources: { verifier: 1 },
			limits: { maxConcurrency: 2, maxTotalExpansions: 32, maxDepth: 4, maxArtifactBytes: 65_536, maxPromptBytes: 65_536, maxAdapterTimeoutMs: 60_000, maxStdioBytes: 65_536 },
		});
		writePolicy(sb.policyPath, policy);

		const manager = new WorkflowManager(sb.repoDir, { stateDir: sb.stateDir, policyPath: sb.policyPath, homeDir: sb.homeDir, env: sb.env, store: flowManager.store });
		const preview = await manager.preview({ workflowId: "slot-wf", rev: commit });
		approvePreview(flowManager, manager, preview);

		// Part A: Cross-process cancellation from second controller + same-flow busy check.
		const cancelFlowId = "cancel-flow";
		const runnerA = spawnWorker(`
			import { WorkflowManager } from ${JSON.stringify(MANAGER_MODULE_URL)};
			const m = new WorkflowManager(${JSON.stringify(sb.repoDir)}, { stateDir: ${JSON.stringify(sb.stateDir)}, policyPath: ${JSON.stringify(sb.policyPath)}, homeDir: ${JSON.stringify(sb.homeDir)} });
			const res = await m.run({ flowId: ${JSON.stringify(cancelFlowId)}, workflowId: "slot-wf", rev: ${JSON.stringify(commit)} });
			process.stdout.write(JSON.stringify({ status: res.status, cancelled: res.checkpoint.workflowMeta?.cancellation?.cancelled === true }));
		`, sb.env);

		try {
			const waitPid = Number((await waitForFile(`${startedFile}.${cancelFlowId}`)).trim());
			trackedPids.add(waitPid);

			// Second controller trying to run the SAME flow fails with flow_busy!
			await assert.rejects(
				() => manager.run({ flowId: cancelFlowId, workflowId: "slot-wf", rev: commit }),
				(err: unknown) => err instanceof WorkflowManagerError && err.code === "flow_busy",
			);

			// Second controller cancels cancel-flow!
			const cancelWorker = await runWorker(`
				import { WorkflowManager } from ${JSON.stringify(MANAGER_MODULE_URL)};
				const m = new WorkflowManager(${JSON.stringify(sb.repoDir)}, { stateDir: ${JSON.stringify(sb.stateDir)}, policyPath: ${JSON.stringify(sb.policyPath)}, homeDir: ${JSON.stringify(sb.homeDir)} });
				const res = await m.cancel({ flowId: ${JSON.stringify(cancelFlowId)}, reason: "operator_cancelled", requestedBy: "operator" });
				process.stdout.write(JSON.stringify(res));
			`, sb.env);
			assert.equal(cancelWorker.code, 0, cancelWorker.stderr);
			const cancelRes = JSON.parse(cancelWorker.stdout);
			assert.equal(cancelRes.ok, true);
			assert.equal(cancelRes.activeOwnerDetected, true);

			const resA = await runnerA.done;
			assert.equal(resA.code, 0, resA.stderr);
			const parsedA = JSON.parse(resA.stdout);
			// Cancelling after spawn preserves uncertainty (command.ts: abort_uncertain -> needs_you)
			// and keeps the resource lease held until explicit human reconciliation.
			assert.equal(parsedA.status, "needs_you");
			assert.equal(parsedA.cancelled, true);
			assert.equal(await waitUntilDead(waitPid), true);
			assert.equal(readCount(afterFile), 0); // downstream admission stopped!

			const cancelledStatus = await manager.status(cancelFlowId);
			assert.ok(cancelledStatus);
			assert.equal(cancelledStatus.cancellation.cancelled, true);
			assert.equal(cancelledStatus.uncertainAttempts.length, 1);
			assert.equal(cancelledStatus.activeLeases.length, 1);

			// Human confirms the cancelled child exited and reconciles it as aborted-safe -> lease released!
			const recCancel = await manager.reconcile({
				flowId: cancelFlowId,
				nodeKey: "wait",
				attemptId: cancelledStatus.uncertainAttempts[0].identity.attemptId,
				action: "mark_aborted_safe",
				by: "human",
				note: "confirmed cancelled wait child exited cleanly",
			});
			assert.equal(recCancel.reconciledLeaseIds.length, 1);
			assert.equal((await manager.status(cancelFlowId))!.activeLeases.length, 0);
		} finally {
			runnerA.kill();
		}

		// Reset active-count watermark after cancelled Part A child was torn down mid-wait.
		fs.writeFileSync(activeFile, "0");
		fs.writeFileSync(maxActiveFile, "0");

		// Part B: Shared named capacity across linked Git worktrees without blocking distinct flows from starting!
		// Commit the tracked approval in .factory so the linked worktree sees the exact same approved spec.
		git(sb.repoDir, sb.homeDir, ["add", ".factory"]);
		git(sb.repoDir, sb.homeDir, ["commit", "-m", "record tracked approval"]);
		const wtCommit = git(sb.repoDir, sb.homeDir, ["rev-parse", "HEAD"]);
		const wtDir = path.join(sb.root, "repo-wt");
		git(sb.repoDir, sb.homeDir, ["worktree", "add", "--detach", wtDir, wtCommit]);
		const wtEnv = mkEnv(sb.homeDir, sb.stateDir, sb.policyPath);

		const f1 = spawnWorker(`
			import { WorkflowManager } from ${JSON.stringify(MANAGER_MODULE_URL)};
			const m = new WorkflowManager(${JSON.stringify(sb.repoDir)}, { stateDir: ${JSON.stringify(sb.stateDir)}, policyPath: ${JSON.stringify(sb.policyPath)}, homeDir: ${JSON.stringify(sb.homeDir)} });
			const res = await m.run({ flowId: "wt-flow-1", workflowId: "slot-wf", rev: ${JSON.stringify(commit)} });
			process.stdout.write(JSON.stringify({ status: res.status }));
		`, sb.env);
		let f2: ReturnType<typeof spawnWorker> | undefined;
		try {
			await waitForFile(`${startedFile}.wt-flow-1`);

			f2 = spawnWorker(`
				import { WorkflowManager } from ${JSON.stringify(MANAGER_MODULE_URL)};
				const m = new WorkflowManager(${JSON.stringify(wtDir)}, { stateDir: ${JSON.stringify(sb.stateDir)}, policyPath: ${JSON.stringify(sb.policyPath)}, homeDir: ${JSON.stringify(sb.homeDir)} });
				const res = await m.run({ flowId: "wt-flow-2", workflowId: "slot-wf", rev: ${JSON.stringify(commit)} });
				process.stdout.write(JSON.stringify({ status: res.status }));
			`, wtEnv);

			// Give f2 a moment to contend on the shared slot, then confirm it has NOT entered wait.mjs yet!
			await new Promise((r) => setTimeout(r, 150));
			assert.equal(fs.existsSync(`${startedFile}.wt-flow-2`), false);
			fs.writeFileSync(releaseFile, "go\n");

			const [r1, r2] = await Promise.all([f1.done, f2.done]);
			assert.equal(r1.code, 0, r1.stderr);
			assert.equal(r2.code, 0, r2.stderr);
			assert.equal(JSON.parse(r1.stdout).status, "completed");
			assert.equal(JSON.parse(r2.stdout).status, "completed");
			assert.equal(readCount(maxActiveFile), 1);
			assert.equal(readCount(afterFile), 2);
		} finally {
			fs.writeFileSync(releaseFile, "go\n");
			f1.kill();
			f2?.kill();
		}
	});

	it("works across all three store presets while preserving built-in FlowManager.runTicketFlow restrictions", async () => {
		const presets: StorePresetKind[] = ["git-hybrid", "sqlite-git", "trackercheck"];
		for (const preset of presets) {
			const sb = makeSandbox(`preset-${preset}`);
			const flowManager = new FlowManager(sb.repoDir);
			flowManager.initProject({ preset });

			const wf: WorkflowSpec = {
				version: 1,
				id: "simple-cmd-wf",
				label: `Simple ${preset}`,
				isolation: "read_research",
				inputs: {},
				outputs: { verdict: "VerdictRef" },
				adapters: {
					check_cmd: {
						id: "check_cmd",
						kind: "command",
						script: "scripts/check.mjs",
						inputs: {},
						outputs: { verdict: "VerdictRef" },
						timeoutMs: 10_000,
						maxOutputBytes: 16_384,
						replayPolicy: "never",
					},
				},
				limits: { maxConcurrency: 1, maxTotalExpansions: 8, maxDepth: 2, maxArtifactBytes: 16_384 },
				nodes: [{ id: "check", kind: "gate", via: "cmd", adapter: "check_cmd", inputs: {}, outputs: { verdict: "VerdictRef" } }],
				edges: [["check.verdict", "$out.verdict"]],
			};
			const commit = commitFiles(sb.repoDir, sb.homeDir, {
				".factory/workflows/simple-cmd-wf.json": `${JSON.stringify(wf, null, 2)}\n`,
				"scripts/check.mjs": `import fs from "node:fs";
import path from "node:path";
const m = JSON.parse(fs.readFileSync(process.env.PI_FACTORY_INPUT_MANIFEST, "utf8"));
const out = path.join(m.outputDir, "v.json");
fs.writeFileSync(out, JSON.stringify({ v: 1, status: "pass", summary: "preset ok" }));
fs.writeFileSync(m.outputManifestPath, JSON.stringify({ verdict: "out/v.json" }));
`,
			}, "add workflow");
			const refsBefore = listRefs(sb.repoDir, sb.homeDir);

			// Built-in runTicketFlow refuses read_research workflow (publication restriction preserved).
			flowManager.store.saveWorkflowSpec(wf);
			await assert.rejects(
				() => flowManager.runTicketFlow({ workflowId: "simple-cmd-wf", executeTicket: async () => ({ status: "needs_you", reason: "never" }) }),
				/Not a branch-build workflow/,
			);

			// Built-in ticket loop workflow still runs cleanly.
			const ticketFlow = await flowManager.runTicketFlow({
				flowId: `t-${preset}`,
				workflowId: TICKET_LOOP_WORKFLOW.id,
				executeTicket: async () => ({ status: "needs_you", reason: "unused" }),
			});
			assert.equal(ticketFlow.status, "completed");

			// WorkflowManager via FlowManager.workflow() executes approved read_research workflow.
			const policy = createDefaultLocalPolicy({
				limits: { maxConcurrency: 1, maxTotalExpansions: 16, maxDepth: 4, maxArtifactBytes: 65_536, maxPromptBytes: 65_536, maxAdapterTimeoutMs: 60_000, maxStdioBytes: 65_536 },
			});
			writePolicy(sb.policyPath, policy);
			const wfManager = flowManager.workflow({ stateDir: sb.stateDir, policyPath: sb.policyPath, homeDir: sb.homeDir, env: sb.env });
			const preview = await wfManager.preview({ workflowId: "simple-cmd-wf", rev: commit });
			approvePreview(flowManager, wfManager, preview);
			const refsAfterTicket = listRefs(sb.repoDir, sb.homeDir);
			const res = await wfManager.run({ flowId: `wf-${preset}`, workflowId: "simple-cmd-wf", rev: commit });
			assert.equal(res.status, "completed", res.error);
			// No target refs created by experiment run (only ticket flow touched its branch ref).
			assert.deepEqual(listRefs(sb.repoDir, sb.homeDir), refsAfterTicket);
			assert.ok(refsAfterTicket.length >= refsBefore.length);
		}
	});

	it("cancel() reads checkpoint and cancel record strictly after acquiring the flow lock and never overwrites completed work or a winning cancel record", async () => {
		const sb = makeSandbox("cancel-race");
		const checkCountFile = path.join(sb.root, "check.count");
		const flowManager = new FlowManager(sb.repoDir);
		flowManager.initProject({ preset: "git-hybrid" });

		const wf: WorkflowSpec = {
			version: 1,
			id: "race-wf",
			label: "Cancel race test",
			isolation: "read_research",
			inputs: {},
			outputs: { verdict: "VerdictRef" },
			adapters: {
				check_cmd: {
					id: "check_cmd",
					kind: "command",
					script: "scripts/check.mjs",
					inputs: {},
					outputs: { verdict: "VerdictRef" },
					timeoutMs: 10_000,
					maxOutputBytes: 16_384,
					replayPolicy: "never",
				},
			},
			limits: { maxConcurrency: 1, maxTotalExpansions: 8, maxDepth: 2, maxArtifactBytes: 16_384 },
			nodes: [{ id: "check", kind: "gate", via: "cmd", adapter: "check_cmd", inputs: {}, outputs: { verdict: "VerdictRef" } }],
			edges: [["check.verdict", "$out.verdict"]],
		};
		const commit = commitFiles(sb.repoDir, sb.homeDir, {
			".factory/workflows/race-wf.json": `${JSON.stringify(wf, null, 2)}\n`,
			"scripts/check.mjs": `import fs from "node:fs";
import path from "node:path";
const c = ${JSON.stringify(checkCountFile)};
fs.writeFileSync(c, String((fs.existsSync(c) ? Number(fs.readFileSync(c, "utf8")) : 0) + 1));
const m = JSON.parse(fs.readFileSync(process.env.PI_FACTORY_INPUT_MANIFEST, "utf8"));
const out = path.join(m.outputDir, "verdict.json");
fs.writeFileSync(out, JSON.stringify({ v: 1, status: "pass", summary: "ok" }));
fs.writeFileSync(m.outputManifestPath, JSON.stringify({ verdict: "out/verdict.json" }));
`,
		}, "race wf");

		const policy = createDefaultLocalPolicy({
			limits: { maxConcurrency: 1, maxTotalExpansions: 16, maxDepth: 4, maxArtifactBytes: 65_536, maxPromptBytes: 65_536, maxAdapterTimeoutMs: 60_000, maxStdioBytes: 65_536 },
		});
		writePolicy(sb.policyPath, policy);

		const manager = new WorkflowManager(sb.repoDir, { stateDir: sb.stateDir, policyPath: sb.policyPath, homeDir: sb.homeDir, env: sb.env, store: flowManager.store });
		const preview = await manager.preview({ workflowId: "race-wf", rev: commit });
		approvePreview(flowManager, manager, preview);

		// 1. Produce a real completed checkpoint with succeeded attempt records and outputs.
		const flowId = "race-flow";
		const runRes = await manager.run({ flowId, workflowId: "race-wf", rev: commit });
		assert.equal(runRes.status, "completed", runRes.error);
		assert.equal(readCount(checkCountFile), 1);

		const cpPath = manager.flowPaths(flowId).checkpointPath;
		const cancelPath = manager.flowPaths(flowId).cancelPath;
		const completedRaw = fs.readFileSync(cpPath, "utf8");
		const completedCp = JSON.parse(completedRaw) as FlowCheckpoint;
		const completedAttemptIds = Object.keys(completedCp.workflowMeta!.attempts!);
		assert.equal(completedAttemptIds.length, 1);

		// 2. Write a stale "running" snapshot (simulating what a pre-lock read would see).
		const staleCp: FlowCheckpoint = structuredClone(completedCp);
		staleCp.status = "running";
		staleCp.nodes = { check: { nodeId: "check", status: "running" } };
		staleCp.workflowMeta!.attempts = {};
		staleCp.workflowMeta!.cancellation = { cancelled: false };
		fs.writeFileSync(cpPath, `${JSON.stringify(staleCp, null, 2)}\n`, { mode: 0o600 });

		// Intercept tryAcquire so the owning run "finishes and releases" right before cancel acquires the lock.
		const leaseMgr = (manager as unknown as { leases: { tryAcquire: (name: string) => unknown } }).leases;
		const origTryAcquire = leaseMgr.tryAcquire.bind(leaseMgr);
		try {
			leaseMgr.tryAcquire = (name: string) => {
				fs.writeFileSync(cpPath, completedRaw, { mode: 0o600 });
				return origTryAcquire(name);
			};
			const cancelRes = await manager.cancel({ flowId, reason: "operator_cancelled", requestedBy: "late-operator" });
			assert.equal(cancelRes.ok, true);
			assert.equal(cancelRes.activeOwnerDetected, false);
		} finally {
			leaseMgr.tryAcquire = origTryAcquire;
		}

		// Completed checkpoint, succeeded attempt records, node state, and outputs must all survive!
		const afterCp = JSON.parse(fs.readFileSync(cpPath, "utf8")) as FlowCheckpoint;
		assert.equal(afterCp.status, "completed");
		assert.equal(afterCp.nodes.check?.status, "done");
		assert.deepEqual(Object.keys(afterCp.workflowMeta!.attempts!), completedAttemptIds);
		assert.equal(afterCp.workflowMeta!.attempts![completedAttemptIds[0]].status, "succeeded");
		assert.equal(afterCp.workflowMeta!.cancellation?.cancelled, false);
		assert.equal(fs.existsSync(cancelPath), false);

		// Late cancel on completed flow keeps status and resume completed with verified outputs and zero repeated work.
		const lateStatus = await manager.status(flowId);
		assert.equal(lateStatus?.status, "completed");
		const resumedAfterLateCancel = await manager.resume({ flowId });
		assert.equal(resumedAfterLateCancel.status, "completed", resumedAfterLateCancel.error);
		assert.ok(resumedAfterLateCancel.outputs.verdict);
		assert.equal(readCount(checkCountFile), 1);
		assert.equal(resumedAfterLateCancel.checkpoint.nodes.check?.status, "done");
		assert.equal(resumedAfterLateCancel.checkpoint.workflowMeta!.attempts![completedAttemptIds[0]].status, "succeeded");

		// Even when a racing cancel.json already exists on disk alongside a completed checkpoint,
		// cancel() preserves the winning record and resume() stays completed with verified outputs and zero repeated work.
		const racingCancel = {
			v: 1,
			flowId,
			repoId: manager.repoId,
			reason: "timeout",
			requestedAt: "2026-12-20T08:55:00.000Z",
			requestedBy: "racing-watchdog",
		};
		fs.writeFileSync(cancelPath, `${JSON.stringify(racingCancel, null, 2)}\n`, { mode: 0o600 });
		const cancelAfterRace = await manager.cancel({ flowId, reason: "operator_cancelled", requestedBy: "late-operator" });
		assert.equal(cancelAfterRace.ok, true);
		assert.equal(cancelAfterRace.activeOwnerDetected, false);
		assert.equal(cancelAfterRace.alreadyCancelled, true);
		assert.equal(cancelAfterRace.cancellation.reason, "timeout");
		assert.equal(cancelAfterRace.cancellation.requestedBy, "racing-watchdog");
		assert.equal(JSON.parse(fs.readFileSync(cancelPath, "utf8")).requestedBy, "racing-watchdog");

		const resumedWithRacingCancel = await manager.resume({ flowId });
		assert.equal(resumedWithRacingCancel.status, "completed", resumedWithRacingCancel.error);
		assert.ok(resumedWithRacingCancel.outputs.verdict);
		assert.equal(readCount(checkCountFile), 1);
		assert.equal(resumedWithRacingCancel.checkpoint.nodes.check?.status, "done");
		assert.equal(resumedWithRacingCancel.checkpoint.workflowMeta!.attempts![completedAttemptIds[0]].status, "succeeded");
		assert.equal(JSON.parse(fs.readFileSync(cpPath, "utf8")).status, "completed");

		// Tampered artifact alongside racing cancel.json still fails closed on resume (verification is not skipped).
		const verdictHandle = resumedWithRacingCancel.outputs.verdict;
		const artifactsRoot = manager.flowPaths(flowId).artifactsDir;
		const artifactFiles: string[] = [];
		const walk = (dir: string): void => {
			for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
				const full = path.join(dir, entry.name);
				if (entry.isDirectory()) walk(full);
				else if (entry.isFile()) artifactFiles.push(full);
			}
		};
		walk(artifactsRoot);
		const artifactFile = artifactFiles.find((f) => {
			const text = fs.readFileSync(f, "utf8");
			return text.includes('"summary"') && text.includes('"pass"') && !f.endsWith(".meta.json");
		});
		assert.ok(artifactFile && verdictHandle.sha256.length === 64, "expected verdict artifact file on disk");
		const origArtifactBytes = fs.readFileSync(artifactFile);
		const origMode = fs.lstatSync(artifactFile).mode & 0o777;
		try {
			fs.chmodSync(artifactFile, 0o600);
			fs.writeFileSync(artifactFile, JSON.stringify({ v: 1, status: "pass", summary: "tampered" }));
			const tamperedRes = await manager.resume({ flowId });
			assert.equal(tamperedRes.status, "failed");
			assert.equal(readCount(checkCountFile), 1);
		} finally {
			fs.chmodSync(artifactFile, 0o600);
			fs.writeFileSync(artifactFile, origArtifactBytes);
			fs.chmodSync(artifactFile, origMode);
		}
		assert.equal(JSON.parse(fs.readFileSync(cpPath, "utf8")).status, "completed");

		// 3. Concurrent cancel.json race in the !lease (live owner) branch preserves winning original record.
		fs.rmSync(cancelPath, { force: true });
		const winningCancel = {
			v: 1,
			flowId,
			repoId: manager.repoId,
			reason: "timeout",
			requestedAt: "2026-12-20T09:00:00.000Z",
			requestedBy: "watchdog",
		};
		try {
			leaseMgr.tryAcquire = () => {
				// Another controller wins the race right after our initial pre-lock check.
				fs.writeFileSync(cancelPath, `${JSON.stringify(winningCancel, null, 2)}\n`, { mode: 0o600 });
				return undefined;
			};
			const loser = await manager.cancel({ flowId, reason: "operator_cancelled", requestedBy: "late-controller" });
			assert.equal(loser.ok, true);
			assert.equal(loser.activeOwnerDetected, true);
			assert.equal(loser.alreadyCancelled, true);
			assert.equal(loser.cancellation.reason, "timeout");
			assert.equal(loser.cancellation.requestedBy, "watchdog");
		} finally {
			leaseMgr.tryAcquire = origTryAcquire;
		}
		const persistedCancel = JSON.parse(fs.readFileSync(cancelPath, "utf8"));
		assert.equal(persistedCancel.reason, "timeout");
		assert.equal(persistedCancel.requestedBy, "watchdog");
		assert.equal(persistedCancel.requestedAt, "2026-12-20T09:00:00.000Z");
	});

	it("refuses safety-clearing reconciliation while a child, process group, or remote lease may still be live, never clears mismatched leases, and admits after exit", async () => {
		const sb = makeSandbox("reconcile-live");
		const flowManager = new FlowManager(sb.repoDir);
		flowManager.initProject({ preset: "git-hybrid" });

		const wf: WorkflowSpec = {
			version: 1,
			id: "live-child-wf",
			label: "Live child reconcile test",
			isolation: "read_research",
			inputs: {},
			outputs: { verdict: "VerdictRef" },
			adapters: {
				check_cmd: {
					id: "check_cmd",
					kind: "command",
					script: "scripts/check.mjs",
					inputs: {},
					outputs: { verdict: "VerdictRef" },
					resource: "verifier",
					timeoutMs: 10_000,
					maxOutputBytes: 16_384,
					replayPolicy: "never",
				},
			},
			limits: { maxConcurrency: 1, maxTotalExpansions: 8, maxDepth: 2, maxArtifactBytes: 16_384 },
			nodes: [{ id: "check", kind: "gate", via: "cmd", adapter: "check_cmd", inputs: {}, outputs: { verdict: "VerdictRef" } }],
			edges: [["check.verdict", "$out.verdict"]],
		};
		const commit = commitFiles(sb.repoDir, sb.homeDir, {
			".factory/workflows/live-child-wf.json": `${JSON.stringify(wf, null, 2)}\n`,
			"scripts/check.mjs": `import fs from "node:fs";
import path from "node:path";
const m = JSON.parse(fs.readFileSync(process.env.PI_FACTORY_INPUT_MANIFEST, "utf8"));
const out = path.join(m.outputDir, "verdict.json");
fs.writeFileSync(out, JSON.stringify({ v: 1, status: "pass", summary: "ok" }));
fs.writeFileSync(m.outputManifestPath, JSON.stringify({ verdict: "out/verdict.json" }));
`,
		}, "live child wf");

		const policy = createDefaultLocalPolicy({
			resources: { verifier: 1 },
			limits: { maxConcurrency: 1, maxTotalExpansions: 8, maxDepth: 2, maxArtifactBytes: 65_536, maxPromptBytes: 65_536, maxAdapterTimeoutMs: 60_000, maxStdioBytes: 65_536 },
		});
		writePolicy(sb.policyPath, policy);
		const manager = new WorkflowManager(sb.repoDir, { stateDir: sb.stateDir, policyPath: sb.policyPath, homeDir: sb.homeDir, env: sb.env, store: flowManager.store });
		const preview = await manager.preview({ workflowId: "live-child-wf", rev: commit });
		approvePreview(flowManager, manager, preview);

		const flowId = "live-flow";
		const initial = await manager.run({ flowId, workflowId: "live-child-wf", rev: commit });
		assert.equal(initial.status, "completed", initial.error);

		const cpPath = manager.flowPaths(flowId).checkpointPath;
		const cp = JSON.parse(fs.readFileSync(cpPath, "utf8")) as FlowCheckpoint;
		const [attemptId, attemptRec] = Object.entries(cp.workflowMeta!.attempts!)[0];

		// Revert checkpoint to uncertain crash-gap state (no resourceLeaseId persisted on attempt).
		attemptRec.status = "uncertain";
		attemptRec.effectUncertain = true;
		delete attemptRec.resourceLeaseId;
		delete attemptRec.outputs;
		delete attemptRec.endedAt;
		cp.nodes.check = { nodeId: "check", status: "needs_you", lastError: "manager crashed" };
		cp.status = "needs_you";
		fs.writeFileSync(cpPath, `${JSON.stringify(cp, null, 2)}\n`, { mode: 0o600 });

		const repoId = resolveRepoId(sb.repoDir);
		const slots = createFileResourceSlotManager({ slotsDir: manager.paths.slotsDir, ownerPid: 99999999 });
		const slots2 = createFileResourceSlotManager({ slotsDir: manager.paths.slotsDir });

		// Spawn a real detached child process with deterministic ready/exit barrier.
		const readyFile = path.join(sb.root, "child.ready");
		const releaseFile = path.join(sb.root, "child.release");
		const child = spawn(process.execPath, [
			"-e",
			`const fs = require("node:fs");
			 fs.writeFileSync(${JSON.stringify(readyFile)}, String(process.pid));
			 const t = setInterval(() => {
			   if (fs.existsSync(${JSON.stringify(releaseFile)})) { clearInterval(t); process.exit(0); }
			 }, 20);
			 setTimeout(() => process.exit(0), 10_000).unref();`,
		], { detached: true, stdio: "ignore" });
		trackedChildren.add(child);
		let liveLease: Awaited<ReturnType<typeof slots.tryAcquire>>;
		try {
			const childPid = Number((await waitForFile(readyFile)).trim());
			assert.equal(isProcessOrGroupAlive(childPid, childPid), true);
			trackedPids.add(childPid);

			// Crash-gap lease (matched only by flowId/attemptId, NO resourceLeaseId persisted on attempt).
			liveLease = await slots.tryAcquire({ repoId, resourceName: "verifier", capacity: 1, flowId, attemptId });
			assert.ok(liveLease);
			await liveLease.markChild(childPid, childPid);

			// Second holder is blocked while live child holds capacity.
			assert.equal(await slots2.tryAcquire({ repoId, resourceName: "verifier", capacity: 1, flowId: "other", attemptId: "other-att" }), undefined);

			// Snapshot checkpoint before refused reconciliations.
			const cpBeforeRefusal = fs.readFileSync(cpPath, "utf8");

			// Both safety-clearing actions MUST refuse while the child/group is live!
			for (const action of ["mark_failed_safe_to_retry", "mark_aborted_safe"] as const) {
				await assert.rejects(
					() => manager.reconcile({ flowId, nodeKey: "check", attemptId, action, by: "human", note: "premature clear" }),
					(err: unknown) => err instanceof WorkflowManagerError && err.code === "child_still_alive",
				);
				assert.equal(fs.readFileSync(cpPath, "utf8"), cpBeforeRefusal);
				assert.equal((await slots2.listLeases(repoId)).length, 1);
				assert.equal(await slots2.tryAcquire({ repoId, resourceName: "verifier", capacity: 1, flowId: "other", attemptId: "other-att" }), undefined);
			}

			// keep_blocked MUST still succeed while the child is live and keep the lease intact.
			await manager.reconcile({ flowId, nodeKey: "check", attemptId, action: "keep_blocked", by: "human", note: "still running" });
			assert.equal((await slots2.listLeases(repoId)).length, 1);
			assert.equal(await slots2.tryAcquire({ repoId, resourceName: "verifier", capacity: 1, flowId: "other", attemptId: "other-att" }), undefined);

			// Release child and wait for confirmed exit.
			fs.writeFileSync(releaseFile, "exit\n");
			assert.equal(await waitUntilDead(childPid), true);
			assert.equal(isProcessOrGroupAlive(childPid, childPid), false);

			// Reconcile now succeeds, releases lease, and readmits a second holder.
			const rec = await manager.reconcile({ flowId, nodeKey: "check", attemptId, action: "mark_failed_safe_to_retry", by: "human", note: "child exited" });
			assert.deepEqual(rec.reconciledLeaseIds, [liveLease.leaseId]);
			assert.equal((await slots2.listLeases(repoId)).length, 0);
			const second = await slots2.tryAcquire({ repoId, resourceName: "verifier", capacity: 1, flowId: "other", attemptId: "other-att" });
			assert.ok(second);
			await second.release("never_spawned");

			// Mismatched resourceLeaseId pointing to another attempt's lease MUST fail closed and leave it intact.
			const otherLease = await slots.tryAcquire({ repoId, resourceName: "verifier", capacity: 1, flowId: "foreign-flow", attemptId: "foreign-att" });
			assert.ok(otherLease);
			try {
				const cpMismatch = JSON.parse(fs.readFileSync(cpPath, "utf8")) as FlowCheckpoint;
				cpMismatch.workflowMeta!.attempts![attemptId].status = "uncertain";
				cpMismatch.workflowMeta!.attempts![attemptId].effectUncertain = true;
				cpMismatch.workflowMeta!.attempts![attemptId].resourceLeaseId = otherLease.leaseId;
				cpMismatch.nodes.check = { nodeId: "check", status: "needs_you" };
				cpMismatch.status = "needs_you";
				fs.writeFileSync(cpPath, `${JSON.stringify(cpMismatch, null, 2)}\n`, { mode: 0o600 });

				await assert.rejects(
					() => manager.reconcile({ flowId, nodeKey: "check", attemptId, action: "mark_failed_safe_to_retry", by: "human", note: "bad lease id" }),
					(err: unknown) => err instanceof WorkflowManagerError && err.code === "identity_mismatch",
				);
				assert.equal((await slots2.listLeases(repoId)).filter((l) => l.leaseId === otherLease.leaseId).length, 1);
			} finally {
				await otherLease.release("never_spawned");
			}

			// Remote-host lease MUST fail closed even with no childPid/childPgid.
			const remoteSlots = createFileResourceSlotManager({ slotsDir: manager.paths.slotsDir, host: "remote-worker.invalid", ownerPid: 99999999 });
			const remoteLease = await remoteSlots.tryAcquire({ repoId, resourceName: "verifier", capacity: 1, flowId, attemptId });
			assert.ok(remoteLease);
			try {
				const cpRemote = JSON.parse(fs.readFileSync(cpPath, "utf8")) as FlowCheckpoint;
				cpRemote.workflowMeta!.attempts![attemptId].status = "uncertain";
				cpRemote.workflowMeta!.attempts![attemptId].effectUncertain = true;
				delete cpRemote.workflowMeta!.attempts![attemptId].resourceLeaseId;
				cpRemote.nodes.check = { nodeId: "check", status: "needs_you" };
				cpRemote.status = "needs_you";
				fs.writeFileSync(cpPath, `${JSON.stringify(cpRemote, null, 2)}\n`, { mode: 0o600 });

				await assert.rejects(
					() => manager.reconcile({ flowId, nodeKey: "check", attemptId, action: "mark_aborted_safe", by: "human", note: "remote host" }),
					(err: unknown) => err instanceof WorkflowManagerError && err.code === "child_still_alive",
				);
				assert.equal((await slots2.listLeases(repoId)).filter((l) => l.leaseId === remoteLease.leaseId).length, 1);
			} finally {
				await remoteSlots.reconcileLease({ leaseId: remoteLease.leaseId, by: "human", note: "test cleanup", at: new Date().toISOString() });
			}
		} finally {
			fs.writeFileSync(releaseFile, "exit\n");
			killChildTree(child);
		}
	});

	it("coordinates fallback specStore() with the shared git-common project-store lock while keeping flow locks private", async () => {
		const sb = makeSandbox("store-lock");
		const flowManager = new FlowManager(sb.repoDir);
		flowManager.initProject({ preset: "sqlite-git" });

		const wf: WorkflowSpec = {
			version: 1,
			id: "lock-wf",
			label: "Store lock coordination test",
			isolation: "read_research",
			inputs: {},
			outputs: { verdict: "VerdictRef" },
			adapters: {
				check_cmd: {
					id: "check_cmd",
					kind: "command",
					script: "scripts/check.mjs",
					inputs: {},
					outputs: { verdict: "VerdictRef" },
					timeoutMs: 10_000,
					maxOutputBytes: 16_384,
					replayPolicy: "never",
				},
			},
			limits: { maxConcurrency: 1, maxTotalExpansions: 8, maxDepth: 2, maxArtifactBytes: 16_384 },
			nodes: [{ id: "check", kind: "gate", via: "cmd", adapter: "check_cmd", inputs: {}, outputs: { verdict: "VerdictRef" } }],
			edges: [["check.verdict", "$out.verdict"]],
		};
		const commit = commitFiles(sb.repoDir, sb.homeDir, {
			".factory/workflows/lock-wf.json": `${JSON.stringify(wf, null, 2)}\n`,
			"scripts/check.mjs": `import fs from "node:fs";
import path from "node:path";
const m = JSON.parse(fs.readFileSync(process.env.PI_FACTORY_INPUT_MANIFEST, "utf8"));
const out = path.join(m.outputDir, "verdict.json");
fs.writeFileSync(out, JSON.stringify({ v: 1, status: "pass", summary: "ok" }));
fs.writeFileSync(m.outputManifestPath, JSON.stringify({ verdict: "out/verdict.json" }));
`,
		}, "lock wf");

		const policy = createDefaultLocalPolicy({
			limits: { maxConcurrency: 1, maxTotalExpansions: 8, maxDepth: 2, maxArtifactBytes: 65_536, maxPromptBytes: 65_536, maxAdapterTimeoutMs: 60_000, maxStdioBytes: 65_536 },
		});
		writePolicy(sb.policyPath, policy);

		// Manager WITHOUT injected store uses fallback specStore().
		const standalone = new WorkflowManager(sb.repoDir, { stateDir: sb.stateDir, policyPath: sb.policyPath, homeDir: sb.homeDir, env: sb.env });
		const preview = await standalone.preview({ workflowId: "lock-wf", rev: commit });
		approvePreview(flowManager, standalone, preview);

		// Remove local.db index so sqlite-git readData() attempts to acquire the "store" lock to rebuild it.
		const indexPath = path.join(sb.repoDir, ".factory", "local.db");
		assert.equal(fs.existsSync(indexPath), true);
		fs.rmSync(indexPath, { force: true });

		// Hold the REAL shared project-store lock (git-common pi-factory-locks/store).
		const projectLeases = new FileLeaseManager(resolveGitCommonLocksDir(sb.repoDir));
		const storeLease = projectLeases.acquire("store");
		try {
			// Fallback specStore() MUST respect the shared project-store lock: read succeeds
			// using effective data, and does NOT publish an uncoordinated index repair while locked!
			const whileLocked = await standalone.preview({ workflowId: "lock-wf", rev: commit });
			assert.equal(whileLocked.authorization.ok, true);
			assert.equal(fs.existsSync(indexPath), false, "fallback specStore() must not acquire a private lock and repair local.db while shared store lock is held");
			// Private flow locks dir MUST NOT contain a 'store' lock directory.
			assert.equal(fs.existsSync(path.join(standalone.paths.repoLocksDir, "store")), false);
		} finally {
			storeLease.release();
		}

		// Once the shared project-store lock is released, fallback specStore() acquires it and repairs the index.
		const afterRelease = await standalone.preview({ workflowId: "lock-wf", rev: commit });
		assert.equal(afterRelease.authorization.ok, true);
		assert.equal(fs.existsSync(indexPath), true);

		// Flow locks remain private inside stateDir (never placed in git-common pi-factory-locks).
		const commonLocksDir = resolveGitCommonLocksDir(sb.repoDir);
		const runRes = await standalone.run({ flowId: "private-lock-flow", workflowId: "lock-wf", rev: commit });
		assert.equal(runRes.status, "completed", runRes.error);
		assert.equal(fs.existsSync(path.join(commonLocksDir, "flow-private-lock-flow")), false);
	});

	it("keeps pure Node boundaries (zero Pi runtime imports in manager and index barrels)", () => {
		const files = [
			"extensions/pi-factory/v2/workflow/manager.ts",
			"extensions/pi-factory/v2/workflow/index.ts",
			"extensions/pi-factory/v2/flow/manager.ts",
			"extensions/pi-factory/v2/flow/index.ts",
		];
		for (const rel of files) {
			const src = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
			assert.doesNotMatch(src, /from\s+["']@earendil-works\//, `${rel} must not import @earendil-works/*`);
			assert.doesNotMatch(src, /from\s+["']typebox["']/, `${rel} must not import typebox`);
		}
		assert.equal(typeof validateLocalPolicy, "function");
	});
});
