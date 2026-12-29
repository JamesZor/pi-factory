import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import {
	createDefaultRunnerRegistry,
	type DefaultRunnerRegistryOptions,
} from "../extensions/pi-factory/runners/planner.ts";
import { AgyRunner } from "../extensions/pi-factory/runners/external-cli.ts";
import { RunnerRegistry } from "../extensions/pi-factory/runners/registry.ts";
import type {
	RegisteredRunner,
	RunOptions,
	RunnerResult,
	ModelInfo,
	QuotaReport,
} from "../extensions/pi-factory/types.ts";
import { canonicalJson, sha256Hex, type AgentAdapterSpec, type ArtifactTypeSpec, type WorkflowSpec } from "../extensions/pi-factory/v2/types.ts";
import { createFileArtifactStore } from "../extensions/pi-factory/v2/workflow/artifacts.ts";
import { CheckpointAttemptLedger } from "../extensions/pi-factory/v2/workflow/attempts.ts";
import { buildExecutionBundle } from "../extensions/pi-factory/v2/workflow/bundle.ts";
import {
	type AgentRoleProfile,
	type ResolvedAgentAdapter,
	type ResourceSlotLease,
	type ResourceSlotLeaseInfo,
	type ResourceSlotManager,
	type WorkflowLocalPolicy,
} from "../extensions/pi-factory/v2/workflow/contracts.ts";
import { createDefaultLocalPolicy } from "../extensions/pi-factory/v2/workflow/policy.ts";
import {
	WorkflowScheduler,
	computeInputHashes,
	createCancellationHandle,
	createWorkflowCheckpoint,
} from "../extensions/pi-factory/v2/workflow/scheduler.ts";
import {
	AGENT_DEPTH_ENV_VAR,
	createAgentAdapterRunner,
} from "../extensions/pi-factory/v2/workflow/agent.ts";

const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "pi-factory-e5-agent-"));
const trackedPids = new Set<number>();

after(() => {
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

function mkClock(start = Date.parse("2026-12-19T22:00:00.000Z")): () => string {
	let t = start;
	return () => {
		const iso = new Date(t).toISOString();
		t += 1000;
		return iso;
	};
}

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function waitUntilFile(filePath: string, timeoutMs = 5000): Promise<string> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (fs.existsSync(filePath)) {
			const content = fs.readFileSync(filePath, "utf8").trim();
			if (content.length > 0) return content;
		}
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error(`Timed out waiting for file: ${filePath}`);
}

async function waitUntilDead(pid: number, timeoutMs = 3000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (!isPidAlive(pid)) return true;
		await new Promise((r) => setTimeout(r, 25));
	}
	return !isPidAlive(pid);
}

function git(cwd: string, args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], {
		encoding: "utf8",
		env: {
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			HOME: cwd,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_AUTHOR_NAME: "Test",
			GIT_AUTHOR_EMAIL: "test@example.invalid",
			GIT_COMMITTER_NAME: "Test",
			GIT_COMMITTER_EMAIL: "test@example.invalid",
			GIT_TERMINAL_PROMPT: "0",
		},
	}).trim();
}

/**
 * Reusable fake executable recipe for E5-09:
 * - Supports both `cli:agy` (`stream-json` NDJSON) `cli:claude` (`result` event) and `cli:codex` (`exec --json`).
 * - Never calls any network or real model API.
 * - Reads staged input files referenced in the `[E5-AGENT-CONTRACT v1]` framing.
 * - Records invocation count, argv, cwd, env snapshot (without secrets), and prompt bytes when requested.
 */
const FAKE_AGENT_SCRIPT = `#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const mode = process.env.FAKE_AGENT_MODE ?? "ok";
const protocol = process.env.FAKE_AGENT_PROTOCOL ?? (argv[0] === "exec" ? "codex" : argv[0] === "-p" ? "claude" : "agy");
const countFile = process.env.FAKE_AGENT_COUNT_FILE;
const recordFile = process.env.FAKE_AGENT_RECORD_FILE;
const pidFile = process.env.FAKE_AGENT_PID_FILE;

if (countFile) {
	const prev = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8").trim() || "0") : 0;
	fs.writeFileSync(countFile, String(prev + 1), "utf8");
}

let model;
let prompt = "";
for (let i = 0; i < argv.length; i++) {
	const arg = argv[i];
	if ((arg === "--model" || arg === "-m") && i + 1 < argv.length) {
		model = argv[++i];
	} else if (arg.startsWith("--print=")) {
		prompt = arg.slice("--print=".length);
	}
}
if (protocol !== "agy" && prompt === "") prompt = fs.readFileSync(0, "utf8");

const inputsMatch = prompt.match(/^inputs=(.+)$/m);
const stagedInputs = inputsMatch ? JSON.parse(inputsMatch[1]) : {};
const inputPayloads = {};
for (const [port, filePath] of Object.entries(stagedInputs)) {
	const raw = fs.readFileSync(filePath, "utf8");
	try {
		inputPayloads[port] = JSON.parse(raw);
	} catch {
		inputPayloads[port] = raw;
	}
}

if (recordFile) {
	fs.writeFileSync(
		recordFile,
		JSON.stringify({
			protocol,
			argv,
			model: model ?? null,
			cwd: process.cwd(),
			prompt,
			inputPayloads,
			env: {
				HOME: process.env.HOME ?? null,
				TMPDIR: process.env.TMPDIR ?? null,
				PI_FACTORY_DEPTH: process.env.PI_FACTORY_DEPTH ?? null,
				PI_FACTORY_CHILD: process.env.PI_FACTORY_CHILD ?? null,
				AMBIENT_SECRET: process.env.AMBIENT_SECRET ?? null,
				PI_FACTORY_AGY_BIN: process.env.PI_FACTORY_AGY_BIN ?? null,
				PI_FACTORY_CLAUDE_BIN: process.env.PI_FACTORY_CLAUDE_BIN ?? null,
				FAKE_AGENT_MODE: process.env.FAKE_AGENT_MODE ?? null,
			},
		}, null, 2),
		"utf8",
	);
}

function emitResult(text, opts = {}) {
	if (protocol === "agy") {
		process.stdout.write(JSON.stringify({
			event: "init",
			conversation_id: "fake-agy-conv-1",
			init: { model: model ?? "default" },
		}) + "\\n");
		process.stdout.write(JSON.stringify({
			event: "result",
			result: {
				conversation_id: "fake-agy-conv-1",
				result: text,
				is_error: opts.isError === true,
				status: opts.isError ? "ERROR" : "SUCCESS",
				num_turns: 1,
				usage: { input_tokens: 12, output_tokens: 8, total_tokens: 20 },
			},
		}) + "\\n");
		return;
	}
	if (protocol === "codex") {
		for (const e of [
			{ type: "thread.started", thread_id: "fake-codex-thread-1" },
			{ type: "item.completed", item: { type: "agent_message", text, phase: "final_answer" } },
			{ type: "turn.completed", usage: { input_tokens: 12, output_tokens: 8 } },
		]) process.stdout.write(JSON.stringify(e) + "\\n");
		return;
	}
	process.stdout.write(JSON.stringify({
		type: "result",
		session_id: "fake-claude-sess-1",
		result: text,
		is_error: opts.isError === true,
		num_turns: 1,
		usage: { input_tokens: 12, output_tokens: 8, total_tokens: 20 },
	}) + "\\n");
}

if (mode === "ok") {
	emitResult(JSON.stringify({
		v: 1,
		outputs: {
			proposal: {
				title: "Approved deterministic proposal",
				protocol,
				model: model ?? null,
				sawSeed: inputPayloads.seed ?? null,
				marker: prompt.includes("APPROVED_PROMPT_MARKER") ? "approved" : "missing",
			},
		},
	}));
	process.exit(0);
}

if (mode === "verdict_pass") {
	emitResult(JSON.stringify({
		v: 1,
		outputs: {
			proposal: { ok: true },
			verdict: { v: 1, status: "pass", summary: "proposal accepted" },
		},
	}));
	process.exit(0);
}

if (mode === "verdict_reject") {
	emitResult(JSON.stringify({
		v: 1,
		outputs: {
			proposal: { ok: false },
			verdict: { v: 1, status: "reject", summary: "proposal rejected by proposer", reason: "constraint" },
		},
	}));
	process.exit(0);
}

if (mode === "empty") {
	emitResult("");
	process.exit(0);
}

if (mode === "whitespace") {
	emitResult("   \\n\\t  ");
	process.exit(0);
}

if (mode === "malformed_json") {
	emitResult("{not-valid-json");
	process.exit(0);
}

if (mode === "wrong_version") {
	emitResult(JSON.stringify({ v: 2, outputs: { proposal: { ok: true } } }));
	process.exit(0);
}

if (mode === "extra_top_key") {
	emitResult(JSON.stringify({ v: 1, outputs: { proposal: { ok: true } }, extra: true }));
	process.exit(0);
}

if (mode === "missing_port") {
	emitResult(JSON.stringify({ v: 1, outputs: {} }));
	process.exit(0);
}

if (mode === "extra_port") {
	emitResult(JSON.stringify({ v: 1, outputs: { proposal: { ok: true }, bonus: { x: 1 } } }));
	process.exit(0);
}

if (mode === "invalid_verdict") {
	emitResult(JSON.stringify({
		v: 1,
		outputs: {
			proposal: { ok: true },
			verdict: { v: 1, status: "maybe", summary: "invalid status" },
		},
	}));
	process.exit(0);
}

if (mode === "oversized_output") {
	emitResult(JSON.stringify({
		v: 1,
		outputs: {
			proposal: { blob: "x".repeat(4096) },
		},
	}));
	process.exit(0);
}

if (mode === "quota_paused") {
	process.stderr.write("HTTP 429 rate limit exceeded; retry after 45s Bearer supersecretTOKEN999999\\n");
	process.exit(1);
}

if (mode === "error_once") {
	process.stderr.write("boom: synthetic failure\\n");
	process.exit(1);
}

if (mode === "hang_with_grandchild") {
	const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
	if (pidFile) fs.writeFileSync(pidFile, String(gc.pid), "utf8");
	await new Promise((r) => setTimeout(r, 60_000));
	process.exit(0);
}

process.stderr.write("unknown mode: " + mode + "\\n");
process.exit(2);
`;

interface SpyLease extends ResourceSlotLease {
	markedChildren: Array<{ pid: number; pgid?: number }>;
	uncertainReasons: string[];
	releaseCalls: string[];
}

class SpySlotManager implements ResourceSlotManager {
	readonly leases: SpyLease[] = [];
	private seq = 0;

	async acquire(input: {
		repoId: string;
		resourceName: string;
		capacity: number;
		flowId: string;
		attemptId: string;
	}): Promise<ResourceSlotLease> {
		const info: ResourceSlotLeaseInfo = {
			leaseId: `lease-${++this.seq}`,
			repoId: input.repoId,
			resourceName: input.resourceName,
			slotIndex: 0,
			capacity: input.capacity,
			flowId: input.flowId,
			attemptId: input.attemptId,
			ownerPid: process.pid,
			ownerHost: "localhost",
			acquiredAt: "2026-12-19T22:00:00.000Z",
		};
		const lease: SpyLease = {
			...info,
			markedChildren: [],
			uncertainReasons: [],
			releaseCalls: [],
			async markChild(pid: number, pgid?: number) {
				this.childPid = pid;
				this.childPgid = pgid;
				this.markedChildren.push({ pid, pgid });
			},
			async markUncertain(reason: string) {
				this.uncertain = true;
				this.reason = reason;
				this.uncertainReasons.push(reason);
			},
			async release(confirmation: "child_exited" | "never_spawned" | "operator_reconciled") {
				this.releaseCalls.push(confirmation);
			},
		};
		this.leases.push(lease);
		return lease;
	}

	async tryAcquire(): Promise<ResourceSlotLease | undefined> {
		return undefined;
	}

	async listLeases(): Promise<ResourceSlotLeaseInfo[]> {
		return [...this.leases];
	}

	async reconcileLease(): Promise<boolean> {
		return true;
	}
}

interface FixtureOptions {
	name: string;
	runner?: "cli:agy" | "cli:claude" | "cli:codex" | "pi";
	model?: string | undefined;
	omitModel?: boolean;
	omitBinaryPath?: boolean;
	binaryMode?: number;
	promptText?: string;
	timeoutMs?: number;
	maxPromptBytes?: number;
	maxOutputBytes?: number;
	roleTimeoutMs?: number;
	roleMaxPromptBytes?: number;
	roleMaxOutputBytes?: number;
	withVerdictOutput?: boolean;
	readOnly?: boolean;
	replayPolicy?: "never" | "operator_only" | "idempotent_only";
	extraAdapterFields?: Record<string, unknown>;
	nodeConfig?: Record<string, unknown>;
	resource?: string;
	envAllowlist?: string[];
	artifactTypes?: Record<string, ArtifactTypeSpec>;
}

async function createAgentFixture(opts: FixtureOptions) {
	const dir = path.join(TEST_ROOT, `${opts.name}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
	const repoRoot = path.join(dir, "repo");
	const stateDir = path.join(dir, "state");
	const snapshotsRoot = path.join(stateDir, "bundles");
	const artifactsRoot = path.join(stateDir, "artifacts");
	const homeDir = path.join(dir, "home");
	const binDir = path.join(dir, "bin");
	const attemptDir = path.join(stateDir, "attempts", "att-direct");

	for (const d of [repoRoot, stateDir, snapshotsRoot, artifactsRoot, homeDir, binDir]) {
		fs.mkdirSync(d, { recursive: true, mode: 0o700 });
	}
	const fakeBin = path.join(binDir, `fake-${(opts.runner ?? "cli:agy").replace("cli:", "")}.mjs`);
	fs.writeFileSync(fakeBin, FAKE_AGENT_SCRIPT, { mode: opts.binaryMode ?? 0o755 });
	fs.chmodSync(fakeBin, opts.binaryMode ?? 0o755);

	const countFile = path.join(dir, "calls.count");
	const recordFile = path.join(dir, "last-call.json");
	const pidFile = path.join(dir, "grandchild.pid");

	git(repoRoot, ["init", "-b", "main"]);

	const promptRelPath = ".factory/prompts/propose.md";
	const promptAbsPath = path.join(repoRoot, promptRelPath);
	fs.mkdirSync(path.dirname(promptAbsPath), { recursive: true });
	fs.writeFileSync(promptAbsPath, opts.promptText ?? "APPROVED_PROMPT_MARKER\nGenerate a bounded proposal.\n", "utf8");

	const artifactTypes: Record<string, ArtifactTypeSpec> = opts.artifactTypes ?? {
		"x-proposal": { maxBytes: 16_384, format: "json" },
	};
	const outputs: Record<string, `x-${string}` | "VerdictRef"> = opts.withVerdictOutput
		? { proposal: "x-proposal", verdict: "VerdictRef" }
		: { proposal: "x-proposal" };

	const adapterSpec: AgentAdapterSpec = {
		id: "proposer",
		kind: "agent",
		role: "proposer",
		prompt: promptRelPath,
		inputs: { seed: "x-proposal" },
		outputs,
		...(opts.resource ? { resource: opts.resource } : {}),
		timeoutMs: opts.timeoutMs ?? 15_000,
		maxPromptBytes: opts.maxPromptBytes ?? 8192,
		maxOutputBytes: opts.maxOutputBytes ?? 16_384,
		readOnly: (opts.readOnly ?? true) as true,
		...(opts.replayPolicy ? { replayPolicy: opts.replayPolicy as "never" | "operator_only" } : {}),
		...(opts.extraAdapterFields ?? {}),
	};

	const workflow: WorkflowSpec = {
		version: 1,
		id: "agent-flow",
		label: "Agent Flow",
		isolation: "read_research",
		inputs: { seed: "x-proposal" },
		outputs,
		artifacts: artifactTypes,
		adapters: { proposer: adapterSpec },
		nodes: [
			{
				id: "propose",
				kind: "agent",
				impl: "adapter",
				adapter: "proposer",
				readOnly: opts.readOnly ?? true,
				inputs: { seed: "x-proposal" },
				outputs,
				...(opts.nodeConfig ? { config: opts.nodeConfig } : {}),
			},
		],
		edges: opts.withVerdictOutput
			? [
					["$in.seed", "propose.seed"],
					["propose.proposal", "$out.proposal"],
					["propose.verdict", "$out.verdict"],
				]
			: [
					["$in.seed", "propose.seed"],
					["propose.proposal", "$out.proposal"],
				],
	};

	const wfPath = path.join(repoRoot, ".factory/workflows/agent-flow.json");
	fs.mkdirSync(path.dirname(wfPath), { recursive: true });
	fs.writeFileSync(wfPath, JSON.stringify(workflow, null, 2), "utf8");
	git(repoRoot, ["add", "."]);
	git(repoRoot, ["commit", "-m", "initial workflow"]);

	const runnerId = opts.runner ?? "cli:agy";
	const defaultModel =
		runnerId === "cli:claude"
			? "cli:claude/sonnet"
			: runnerId === "cli:codex"
			? "cli:codex/gpt-6.2-sol"
			: runnerId === "pi"
				? "cpro/claude-opus-5-5"
				: "cli:agy/fake-proposer";

	const roleProfile: AgentRoleProfile = {
		role: "proposer",
		runner: runnerId,
		...(!opts.omitModel ? { model: opts.model ?? defaultModel } : {}),
		...(!opts.omitBinaryPath ? { binaryPath: fakeBin } : {}),
		...(opts.roleTimeoutMs !== undefined ? { timeoutMs: opts.roleTimeoutMs } : {}),
		...(opts.roleMaxPromptBytes !== undefined ? { maxPromptBytes: opts.roleMaxPromptBytes } : {}),
		...(opts.roleMaxOutputBytes !== undefined ? { maxOutputBytes: opts.roleMaxOutputBytes } : {}),
		envAllowlist: opts.envAllowlist ?? [
			"FAKE_AGENT_MODE",
			"FAKE_AGENT_PROTOCOL",
			"FAKE_AGENT_COUNT_FILE",
			"FAKE_AGENT_RECORD_FILE",
			"FAKE_AGENT_PID_FILE",
		],
	};

	const policy: WorkflowLocalPolicy = createDefaultLocalPolicy({
		roles: { proposer: roleProfile },
		...(opts.resource ? { resources: { [opts.resource]: 1 } } : {}),
	});

	const bundle = await buildExecutionBundle({
		repoRoot,
		workflowId: "agent-flow",
		policy,
		snapshotsRoot,
		homeDir,
		env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: homeDir },
	});

	const flowId = `flow-${opts.name}`;
	const store = createFileArtifactStore({ flowId, rootDir: artifactsRoot, maxArtifactBytes: 65_536 });
	const seeded = await store.publishArtifact({
		port: "seed",
		kind: "x-proposal",
		id: "seed-1",
		data: canonicalJson({ topic: "e5-06" }),
		artifactTypes,
	});
	assert.equal(seeded.ok, true, seeded.ok ? "" : `${seeded.code}: ${seeded.message}`);

	const readCallCount = (): number =>
		fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8").trim() || "0") : 0;

	const makeEnv = (extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => ({
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		HOME: homeDir,
		AMBIENT_SECRET: "MUST_NOT_LEAK_TO_CHILD",
		FAKE_AGENT_MODE: "ok",
		FAKE_AGENT_COUNT_FILE: countFile,
		FAKE_AGENT_RECORD_FILE: recordFile,
		FAKE_AGENT_PID_FILE: pidFile,
		...extra,
	});

	return {
		dir,
		repoRoot,
		stateDir,
		snapshotsRoot,
		artifactsRoot,
		homeDir,
		binDir,
		fakeBin,
		attemptDir,
		countFile,
		recordFile,
		pidFile,
		promptAbsPath,
		workflow,
		artifactTypes,
		roleProfile,
		policy,
		bundle,
		flowId,
		store,
		seedHandle: seeded.handle,
		readCallCount,
		makeEnv,
		receiptDigest: sha256Hex("test-receipt"),
	};
}

describe("E5-06 AgentAdapterRunner", () => {
	it("routes cli:agy through trusted role profile, real ArtifactStore, and WorkflowScheduler with isolated env and untouched checkout", async () => {
		const fx = await createAgentFixture({
			name: "happy-agy",
			runner: "cli:agy",
			resource: "proposer-slot",
		});
		const slots = new SpySlotManager();
		const cp = createWorkflowCheckpoint({
			flowId: fx.flowId,
			bundle: fx.bundle,
			receiptDigest: fx.receiptDigest,
			inputHashes: computeInputHashes({ seed: fx.seedHandle }),
			maxConcurrency: 1,
		});

		// Mutate the live checkout prompt AFTER bundle snapshot to prove snapshot bytes are used.
		fs.writeFileSync(fx.promptAbsPath, "TAMPERED_CHECKOUT_PROMPT\n", "utf8");

		const agentRunner = createAgentAdapterRunner({
			policy: fx.policy,
			repoRoot: fx.repoRoot,
			snapshotsRoot: fx.snapshotsRoot,
			env: fx.makeEnv(),
			artifactTypes: fx.artifactTypes,
		});

		const res = await new WorkflowScheduler({
			maxConcurrency: 1,
			maxTotalExpansions: 16,
			maxDepth: 4,
			bundle: fx.bundle,
			artifacts: fx.store,
			attempts: new CheckpointAttemptLedger({ checkpoint: cp, now: mkClock() }),
			slots,
			cancellation: createCancellationHandle(),
			agentRunner,
			now: mkClock(),
		}).run({
			flowId: fx.flowId,
			checkpoint: cp,
			inputs: { seed: fx.seedHandle },
			receiptDigest: fx.receiptDigest,
		});

		assert.equal(res.status, "completed", res.error ?? JSON.stringify(res.issues));
		assert.equal(fx.readCallCount(), 1);

		const recorded = JSON.parse(fs.readFileSync(fx.recordFile, "utf8")) as {
			protocol: string;
			model: string;
			cwd: string;
			prompt: string;
			inputPayloads: { seed: { topic: string } };
			env: Record<string, string | null>;
		};
		assert.equal(recorded.protocol, "agy");
		assert.equal(recorded.model, "fake-proposer");
		assert.notEqual(path.resolve(recorded.cwd), path.resolve(fx.repoRoot));
		assert.ok(recorded.prompt.includes("APPROVED_PROMPT_MARKER"));
		assert.ok(!recorded.prompt.includes("TAMPERED_CHECKOUT_PROMPT"));
		assert.deepEqual(recorded.inputPayloads.seed, { topic: "e5-06" });
		assert.equal(recorded.env.HOME, fx.homeDir);
		assert.equal(recorded.env.PI_FACTORY_DEPTH, "1");
		assert.equal(recorded.env.PI_FACTORY_CHILD, "1");
		assert.equal(recorded.env.AMBIENT_SECRET, null);
		assert.equal(recorded.env.PI_FACTORY_AGY_BIN, null);

		// Verify real artifact handle stored & readable.
		const outHandle = res.outputs?.proposal;
		assert.ok(outHandle);
		const read = await fx.store.readVerifiedBytes(outHandle, "x-proposal");
		assert.equal(read.ok, true);
		const payload = JSON.parse(Buffer.from(read.bytes).toString("utf8")) as { title: string; marker: string; model: string };
		assert.equal(payload.title, "Approved deterministic proposal");
		assert.equal(payload.marker, "approved");
		assert.equal(payload.model, "fake-proposer");

		// Lease was marked with child PID/PGID and released exactly once by scheduler (never double-released).
		assert.equal(slots.leases.length, 1);
		assert.ok(slots.leases[0]!.markedChildren.length >= 1);
		assert.ok(slots.leases[0]!.markedChildren[0]!.pid > 0);
		assert.deepEqual(slots.leases[0]!.releaseCalls, ["child_exited"]);

		// Snapshot remains intact; checkout prompt is still only our deliberate post-snapshot change.
		assert.deepEqual(fx.bundle.verifyIntact(), { ok: true });
		assert.equal(git(fx.repoRoot, ["status", "--porcelain"]).trim(), "M .factory/prompts/propose.md");
	});

	for (const [backend, model] of [["claude", "sonnet"], ["codex", "gpt-6.2-sol"]] as const) it(`routes cli:${backend} through trusted role profile with the prompt on stdin and collects typed output without releasing lease`, async () => {
		const fx = await createAgentFixture({
			name: `happy-${backend}`,
			runner: `cli:${backend}`,
			resource: "proposer-slot",
		});
		const slots = new SpySlotManager();
		const lease = await slots.acquire({
			repoId: fx.bundle.manifest.repoId,
			resourceName: "proposer-slot",
			capacity: 1,
			flowId: fx.flowId,
			attemptId: "att-1-claude",
		});
		const runner = createAgentAdapterRunner({
			policy: fx.policy,
			repoRoot: fx.repoRoot,
			snapshotsRoot: fx.snapshotsRoot,
			env: fx.makeEnv(),
			artifactTypes: fx.artifactTypes,
		});
		const adapter = fx.bundle.adapters.get("proposer") as ResolvedAgentAdapter;
		const res = await runner.run({
			identity: {
				flowId: fx.flowId,
				nodeKey: "propose",
				attemptNumber: 1,
				attemptId: "att-1-claude",
				inputDigest: sha256Hex("in-claude"),
				bundleSha256: fx.bundle.manifest.bundleSha256,
				policySha256: fx.bundle.manifest.policySha256,
				receiptDigest: fx.receiptDigest,
			},
			adapter,
			bundle: fx.bundle,
			artifacts: fx.store,
			inputs: { seed: fx.seedHandle },
			lease,
			attemptDir: fx.attemptDir,
		});

		assert.equal(res.status, "done", res.status === "failed" ? `${res.code}: ${res.error}` : JSON.stringify(res));
		const recorded = JSON.parse(fs.readFileSync(fx.recordFile, "utf8")) as { protocol: string; model: string; argv: string[] };
		assert.equal(recorded.protocol, backend);
		assert.equal(recorded.model, model);
		assert.ok(!recorded.argv.some((a) => a.includes("APPROVED_PROMPT_MARKER")), "prompt must not appear in argv");
		assert.equal(slots.leases[0]!.markedChildren.length, 1);
		assert.equal(slots.leases[0]!.releaseCalls.length, 0, "runner must never release scheduler-owned lease");
		assert.equal(git(fx.repoRoot, ["status", "--porcelain"]), "");
	});

	it("rejects unknown roles, forged role profiles, and repository overrides before calling a runner", async () => {
		const fx = await createAgentFixture({ name: "reject-overrides" });
		const adapter = fx.bundle.adapters.get("proposer") as ResolvedAgentAdapter;
		const baseIdentity = {
			flowId: fx.flowId,
			nodeKey: "propose",
			attemptNumber: 1,
			attemptId: "att-1-override",
			inputDigest: sha256Hex("override"),
			bundleSha256: fx.bundle.manifest.bundleSha256,
			policySha256: fx.bundle.manifest.policySha256,
			receiptDigest: fx.receiptDigest,
		};

		const runner = createAgentAdapterRunner({
			policy: fx.policy,
			repoRoot: fx.repoRoot,
			snapshotsRoot: fx.snapshotsRoot,
			env: fx.makeEnv(),
		});

		// 1. Unknown role
		const unknownRoleRes = await runner.run({
			identity: baseIdentity,
			adapter: { ...adapter, spec: { ...adapter.spec, role: "unapproved-role" } },
			bundle: fx.bundle,
			artifacts: fx.store,
			inputs: { seed: fx.seedHandle },
			attemptDir: path.join(fx.stateDir, "attempts", "att-unk-role"),
		});
		assert.equal(unknownRoleRes.status, "failed");
		assert.equal(unknownRoleRes.code, "role_unconfigured");

		// 2. Forged roleProfile substituting model/binary
		const forgedProfileRes = await runner.run({
			identity: baseIdentity,
			adapter: {
				...adapter,
				roleProfile: { ...adapter.roleProfile, model: "cli:agy/evil-substituted-model" },
			},
			bundle: fx.bundle,
			artifacts: fx.store,
			inputs: { seed: fx.seedHandle },
			attemptDir: path.join(fx.stateDir, "attempts", "att-forged-prof"),
		});
		assert.equal(forgedProfileRes.status, "failed");
		assert.equal(forgedProfileRes.code, "role_profile_mismatch");

		// 3. Repository model/binary/flags overrides on adapter spec
		for (const [key, val] of [
			["model", "cli:agy/other"],
			["binaryPath", "/tmp/other"],
			["runner", "cli:claude"],
			["args", ["--yolo"]],
			["env", { FOO: "bar" }],
		] as const) {
			const overrideRes = await runner.run({
				identity: baseIdentity,
				adapter: {
					...adapter,
					spec: { ...adapter.spec, [key]: val } as AgentAdapterSpec,
				},
				bundle: fx.bundle,
				artifacts: fx.store,
				inputs: { seed: fx.seedHandle },
				attemptDir: path.join(fx.stateDir, "attempts", `att-ovr-${key}`),
			});
			assert.equal(overrideRes.status, "failed");
			assert.equal(overrideRes.code, "repo_override_forbidden", `expected repo_override_forbidden for ${key}`);
		}

		// 4. replayPolicy: "idempotent_only" rejected
		const replayRes = await runner.run({
			identity: baseIdentity,
			adapter: {
				...adapter,
				replayPolicy: "idempotent_only" as unknown as "never",
			},
			bundle: fx.bundle,
			artifacts: fx.store,
			inputs: { seed: fx.seedHandle },
			attemptDir: path.join(fx.stateDir, "attempts", "att-replay"),
		});
		assert.equal(replayRes.status, "failed");
		assert.equal(replayRes.code, "replay_policy_forbidden");

		assert.equal(fx.readCallCount(), 0);
	});

	it("rejects node.config overrides before calling a runner", async () => {
		const fx = await createAgentFixture({
			name: "reject-node-config",
			nodeConfig: { model: "cli:agy/hijack", binaryPath: "/bin/sh" },
		});
		const runner = createAgentAdapterRunner({
			policy: fx.policy,
			repoRoot: fx.repoRoot,
			snapshotsRoot: fx.snapshotsRoot,
			env: fx.makeEnv(),
		});
		const adapter = fx.bundle.adapters.get("proposer") as ResolvedAgentAdapter;
		const res = await runner.run({
			identity: {
				flowId: fx.flowId,
				nodeKey: "propose",
				attemptNumber: 1,
				attemptId: "att-1-nodecfg",
				inputDigest: sha256Hex("nodecfg"),
				bundleSha256: fx.bundle.manifest.bundleSha256,
				policySha256: fx.bundle.manifest.policySha256,
				receiptDigest: fx.receiptDigest,
			},
			adapter,
			bundle: fx.bundle,
			artifacts: fx.store,
			inputs: { seed: fx.seedHandle },
			attemptDir: fx.attemptDir,
		});
		assert.equal(res.status, "failed");
		assert.equal(res.code, "repo_override_forbidden");
		assert.equal(fx.readCallCount(), 0);
	});

	it("rejects mismatched runner/model/binary bindings and unsafe binary paths", async () => {
		// 1. Model backend mismatch (runner cli:agy with cli:claude/sonnet model)
		const fxMismatch = await createAgentFixture({
			name: "model-mismatch",
			runner: "cli:agy",
			model: "cli:claude/sonnet",
		});
		const resMismatch = await createAgentAdapterRunner({
			policy: fxMismatch.policy,
			repoRoot: fxMismatch.repoRoot,
			snapshotsRoot: fxMismatch.snapshotsRoot,
			env: fxMismatch.makeEnv(),
		}).run({
			identity: {
				flowId: fxMismatch.flowId,
				nodeKey: "propose",
				attemptNumber: 1,
				attemptId: "att-1-mm",
				inputDigest: sha256Hex("mm"),
				bundleSha256: fxMismatch.bundle.manifest.bundleSha256,
				policySha256: fxMismatch.bundle.manifest.policySha256,
				receiptDigest: fxMismatch.receiptDigest,
			},
			adapter: fxMismatch.bundle.adapters.get("proposer") as ResolvedAgentAdapter,
			bundle: fxMismatch.bundle,
			artifacts: fxMismatch.store,
			inputs: { seed: fxMismatch.seedHandle },
			attemptDir: fxMismatch.attemptDir,
		});
		assert.equal(resMismatch.status, "failed");
		assert.equal(resMismatch.code, "role_model_mismatch");
		assert.equal(fxMismatch.readCallCount(), 0);

		// 2. pi runner without explicit model fails closed
		const fxPiNoModel = await createAgentFixture({
			name: "pi-no-model",
			runner: "pi",
			omitModel: true,
		});
		const resPiNoModel = await createAgentAdapterRunner({
			policy: fxPiNoModel.policy,
			repoRoot: fxPiNoModel.repoRoot,
			snapshotsRoot: fxPiNoModel.snapshotsRoot,
			env: fxPiNoModel.makeEnv(),
		}).run({
			identity: {
				flowId: fxPiNoModel.flowId,
				nodeKey: "propose",
				attemptNumber: 1,
				attemptId: "att-1-pi",
				inputDigest: sha256Hex("pi"),
				bundleSha256: fxPiNoModel.bundle.manifest.bundleSha256,
				policySha256: fxPiNoModel.bundle.manifest.policySha256,
				receiptDigest: fxPiNoModel.receiptDigest,
			},
			adapter: fxPiNoModel.bundle.adapters.get("proposer") as ResolvedAgentAdapter,
			bundle: fxPiNoModel.bundle,
			artifacts: fxPiNoModel.store,
			inputs: { seed: fxPiNoModel.seedHandle },
			attemptDir: fxPiNoModel.attemptDir,
		});
		assert.equal(resPiNoModel.status, "failed");
		assert.equal(resPiNoModel.code, "role_model_unbound");
		assert.equal(fxPiNoModel.readCallCount(), 0);

		// 3. Supplied createRegistry with wrong binaryPath rejected before spawn
		const fxBin = await createAgentFixture({ name: "bin-mismatch", runner: "cli:agy" });
		const wrongBin = path.join(fxBin.binDir, "other-agy.mjs");
		fs.writeFileSync(wrongBin, FAKE_AGENT_SCRIPT, { mode: 0o755 });
		const wrongRegistry = new RunnerRegistry();
		wrongRegistry.register(new AgyRunner({ binaryPath: wrongBin }));
		const resBin = await createAgentAdapterRunner({
			policy: fxBin.policy,
			repoRoot: fxBin.repoRoot,
			snapshotsRoot: fxBin.snapshotsRoot,
			createRegistry: () => wrongRegistry,
			env: fxBin.makeEnv(),
		}).run({
			identity: {
				flowId: fxBin.flowId,
				nodeKey: "propose",
				attemptNumber: 1,
				attemptId: "att-1-bin",
				inputDigest: sha256Hex("bin"),
				bundleSha256: fxBin.bundle.manifest.bundleSha256,
				policySha256: fxBin.bundle.manifest.policySha256,
				receiptDigest: fxBin.receiptDigest,
			},
			adapter: fxBin.bundle.adapters.get("proposer") as ResolvedAgentAdapter,
			bundle: fxBin.bundle,
			artifacts: fxBin.store,
			inputs: { seed: fxBin.seedHandle },
			attemptDir: fxBin.attemptDir,
		});
		assert.equal(resBin.status, "failed");
		assert.equal(resBin.code, "binary_mismatch");
		assert.equal(fxBin.readCallCount(), 0);

		// 4. World-writable binaryPath rejected before spawn
		const fxWritable = await createAgentFixture({ name: "bin-writable", binaryMode: 0o777 });
		const resWritable = await createAgentAdapterRunner({
			policy: fxWritable.policy,
			repoRoot: fxWritable.repoRoot,
			snapshotsRoot: fxWritable.snapshotsRoot,
			env: fxWritable.makeEnv(),
		}).run({
			identity: {
				flowId: fxWritable.flowId,
				nodeKey: "propose",
				attemptNumber: 1,
				attemptId: "att-1-w",
				inputDigest: sha256Hex("w"),
				bundleSha256: fxWritable.bundle.manifest.bundleSha256,
				policySha256: fxWritable.bundle.manifest.policySha256,
				receiptDigest: fxWritable.receiptDigest,
			},
			adapter: fxWritable.bundle.adapters.get("proposer") as ResolvedAgentAdapter,
			bundle: fxWritable.bundle,
			artifacts: fxWritable.store,
			inputs: { seed: fxWritable.seedHandle },
			attemptDir: fxWritable.attemptDir,
		});
		assert.equal(resWritable.status, "failed");
		assert.equal(resWritable.code, "unsafe_path");
		assert.equal(fxWritable.readCallCount(), 0);

		// 5. binaryPath symlink pointing inside repoRoot rejected before spawn
		const fxSymBin = await createAgentFixture({ name: "bin-sym-repo" });
		const inRepoTarget = path.join(fxSymBin.repoRoot, "evil.mjs");
		fs.writeFileSync(inRepoTarget, FAKE_AGENT_SCRIPT, { mode: 0o755 });
		const symBin = path.join(fxSymBin.binDir, "sym-to-repo.mjs");
		fs.symlinkSync(inRepoTarget, symBin);
		const symPolicy = createDefaultLocalPolicy({
			roles: { proposer: { ...fxSymBin.roleProfile, binaryPath: symBin } },
		});
		const symBundle = await buildExecutionBundle({
			repoRoot: fxSymBin.repoRoot,
			workflowId: "agent-flow",
			policy: symPolicy,
			snapshotsRoot: fxSymBin.snapshotsRoot,
			homeDir: fxSymBin.homeDir,
			env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: fxSymBin.homeDir },
		}).catch((err: Error) => err);
		if (symBundle instanceof Error) {
			// Policy/bundle layer already blocked it before runner even starts.
			assert.match(symBundle.message, /outside repository|unsafe_path/i);
		} else {
			const resSymBin = await createAgentAdapterRunner({
				policy: symPolicy,
				repoRoot: fxSymBin.repoRoot,
				snapshotsRoot: fxSymBin.snapshotsRoot,
				env: fxSymBin.makeEnv(),
			}).run({
				identity: {
					flowId: fxSymBin.flowId,
					nodeKey: "propose",
					attemptNumber: 1,
					attemptId: "att-1-symbin",
					inputDigest: sha256Hex("symbin"),
					bundleSha256: symBundle.manifest.bundleSha256,
					policySha256: symBundle.manifest.policySha256,
					receiptDigest: fxSymBin.receiptDigest,
				},
				adapter: symBundle.adapters.get("proposer") as ResolvedAgentAdapter,
				bundle: symBundle,
				artifacts: fxSymBin.store,
				inputs: { seed: fxSymBin.seedHandle },
				attemptDir: fxSymBin.attemptDir,
			});
			assert.equal(resSymBin.status, "failed");
			assert.equal(resSymBin.code, "unsafe_path");
		}
		assert.equal(fxSymBin.readCallCount(), 0);
	});

	it("enforces recursion depth guard on PI_FACTORY_DEPTH and blocks malformed depth values", async () => {
		const fx = await createAgentFixture({ name: "recursion" });
		const adapter = fx.bundle.adapters.get("proposer") as ResolvedAgentAdapter;
		for (const depthVal of ["1", "2", "not-a-number", "-1"]) {
			const res = await createAgentAdapterRunner({
				policy: fx.policy,
				repoRoot: fx.repoRoot,
				snapshotsRoot: fx.snapshotsRoot,
				env: fx.makeEnv({ [AGENT_DEPTH_ENV_VAR]: depthVal }),
			}).run({
				identity: {
					flowId: fx.flowId,
					nodeKey: "propose",
					attemptNumber: 1,
					attemptId: `att-rec-${depthVal}`,
					inputDigest: sha256Hex(depthVal),
					bundleSha256: fx.bundle.manifest.bundleSha256,
					policySha256: fx.bundle.manifest.policySha256,
					receiptDigest: fx.receiptDigest,
				},
				adapter,
				bundle: fx.bundle,
				artifacts: fx.store,
				inputs: { seed: fx.seedHandle },
				attemptDir: path.join(fx.stateDir, "attempts", `att-rec-${depthVal.replace(/[^a-z0-9]/gi, "_")}`),
			});
			assert.equal(res.status, "failed");
			assert.equal(res.code, "recursion_depth_exceeded", `expected recursion_depth_exceeded for ${depthVal}`);
		}
		assert.equal(fx.readCallCount(), 0);
	});

	it("enforces prompt byte bounds, snapshot integrity, and result/output byte bounds", async () => {
		// 1. Prompt exceeds effectiveMaxPromptBytes (including framing)
		const fxPrompt = await createAgentFixture({
			name: "prompt-bound",
			promptText: "A".repeat(120),
			maxPromptBytes: 128,
		});
		const resPrompt = await createAgentAdapterRunner({
			policy: fxPrompt.policy,
			repoRoot: fxPrompt.repoRoot,
			snapshotsRoot: fxPrompt.snapshotsRoot,
			env: fxPrompt.makeEnv(),
		}).run({
			identity: {
				flowId: fxPrompt.flowId,
				nodeKey: "propose",
				attemptNumber: 1,
				attemptId: "att-prompt",
				inputDigest: sha256Hex("prompt"),
				bundleSha256: fxPrompt.bundle.manifest.bundleSha256,
				policySha256: fxPrompt.bundle.manifest.policySha256,
				receiptDigest: fxPrompt.receiptDigest,
			},
			adapter: fxPrompt.bundle.adapters.get("proposer") as ResolvedAgentAdapter,
			bundle: fxPrompt.bundle,
			artifacts: fxPrompt.store,
			inputs: { seed: fxPrompt.seedHandle },
			attemptDir: fxPrompt.attemptDir,
		});
		assert.equal(resPrompt.status, "failed");
		assert.equal(resPrompt.code, "prompt_too_large");
		assert.equal(fxPrompt.readCallCount(), 0);

		// 2. Tampered snapshot prompt file detected before spawn
		const fxTamper = await createAgentFixture({ name: "tamper-snap" });
		const snapPrompt = path.join(fxTamper.bundle.snapshotDir, ".factory/prompts/propose.md");
		fs.writeFileSync(snapPrompt, "TAMPERED_SNAPSHOT\n", "utf8");
		const resTamper = await createAgentAdapterRunner({
			policy: fxTamper.policy,
			repoRoot: fxTamper.repoRoot,
			snapshotsRoot: fxTamper.snapshotsRoot,
			env: fxTamper.makeEnv(),
		}).run({
			identity: {
				flowId: fxTamper.flowId,
				nodeKey: "propose",
				attemptNumber: 1,
				attemptId: "att-tamper",
				inputDigest: sha256Hex("tamper"),
				bundleSha256: fxTamper.bundle.manifest.bundleSha256,
				policySha256: fxTamper.bundle.manifest.policySha256,
				receiptDigest: fxTamper.receiptDigest,
			},
			adapter: fxTamper.bundle.adapters.get("proposer") as ResolvedAgentAdapter,
			bundle: fxTamper.bundle,
			artifacts: fxTamper.store,
			inputs: { seed: fxTamper.seedHandle },
			attemptDir: fxTamper.attemptDir,
		});
		assert.equal(resTamper.status, "failed");
		assert.equal(fxTamper.readCallCount(), 0);

		// 3. Raw result exceeding maxResultBytes fails closed
		const fxResLimit = await createAgentFixture({ name: "result-limit" });
		const resLimit = await createAgentAdapterRunner({
			policy: fxResLimit.policy,
			repoRoot: fxResLimit.repoRoot,
			snapshotsRoot: fxResLimit.snapshotsRoot,
			maxResultBytes: 128,
			env: fxResLimit.makeEnv({ FAKE_AGENT_MODE: "oversized_output" }),
		}).run({
			identity: {
				flowId: fxResLimit.flowId,
				nodeKey: "propose",
				attemptNumber: 1,
				attemptId: "att-res-limit",
				inputDigest: sha256Hex("reslimit"),
				bundleSha256: fxResLimit.bundle.manifest.bundleSha256,
				policySha256: fxResLimit.bundle.manifest.policySha256,
				receiptDigest: fxResLimit.receiptDigest,
			},
			adapter: fxResLimit.bundle.adapters.get("proposer") as ResolvedAgentAdapter,
			bundle: fxResLimit.bundle,
			artifacts: fxResLimit.store,
			inputs: { seed: fxResLimit.seedHandle },
			attemptDir: fxResLimit.attemptDir,
		});
		assert.equal(resLimit.status, "failed");
		assert.equal(resLimit.code, "result_too_large");

		// 4. Individual output exceeding maxOutputBytes fails closed (no publication)
		const fxOutLimit = await createAgentFixture({
			name: "out-limit",
			maxOutputBytes: 256,
			artifactTypes: { "x-proposal": { maxBytes: 256, format: "json" } },
		});
		const resOutLimit = await createAgentAdapterRunner({
			policy: fxOutLimit.policy,
			repoRoot: fxOutLimit.repoRoot,
			snapshotsRoot: fxOutLimit.snapshotsRoot,
			env: fxOutLimit.makeEnv({ FAKE_AGENT_MODE: "oversized_output" }),
		}).run({
			identity: {
				flowId: fxOutLimit.flowId,
				nodeKey: "propose",
				attemptNumber: 1,
				attemptId: "att-out-limit",
				inputDigest: sha256Hex("outlimit"),
				bundleSha256: fxOutLimit.bundle.manifest.bundleSha256,
				policySha256: fxOutLimit.bundle.manifest.policySha256,
				receiptDigest: fxOutLimit.receiptDigest,
			},
			adapter: fxOutLimit.bundle.adapters.get("proposer") as ResolvedAgentAdapter,
			bundle: fxOutLimit.bundle,
			artifacts: fxOutLimit.store,
			inputs: { seed: fxOutLimit.seedHandle },
			attemptDir: fxOutLimit.attemptDir,
		});
		assert.equal(resOutLimit.status, "failed");
		assert.equal(resOutLimit.code, "size_exceeded");
	});

	it("rejects empty, whitespace, malformed, wrong-version, missing-port, extra-port, and invalid-verdict outputs without partial publication", async () => {
		const fx = await createAgentFixture({ name: "bad-outputs", withVerdictOutput: true });
		const adapter = fx.bundle.adapters.get("proposer") as ResolvedAgentAdapter;
		const publishedDir = path.join(fx.artifactsRoot, fx.flowId, "published");
		const beforePublished = fs.existsSync(publishedDir) ? fs.readdirSync(publishedDir).sort() : [];

		const cases: Array<[string, string]> = [
			["empty", "empty_output"],
			["whitespace", "empty_output"],
			["malformed_json", "malformed_output"],
			["wrong_version", "malformed_output"],
			["extra_top_key", "malformed_output"],
			["missing_port", "missing_output"],
			["extra_port", "extra_output"],
			["invalid_verdict", "invalid_verdict"],
		];

		for (const [mode, expectedCode] of cases) {
			const res = await createAgentAdapterRunner({
				policy: fx.policy,
				repoRoot: fx.repoRoot,
				snapshotsRoot: fx.snapshotsRoot,
				env: fx.makeEnv({ FAKE_AGENT_MODE: mode }),
				artifactTypes: fx.artifactTypes,
			}).run({
				identity: {
					flowId: fx.flowId,
					nodeKey: "propose",
					attemptNumber: 1,
					attemptId: `att-bad-${mode}`,
					inputDigest: sha256Hex(mode),
					bundleSha256: fx.bundle.manifest.bundleSha256,
					policySha256: fx.bundle.manifest.policySha256,
					receiptDigest: fx.receiptDigest,
				},
				adapter,
				bundle: fx.bundle,
				artifacts: fx.store,
				inputs: { seed: fx.seedHandle },
				attemptDir: path.join(fx.stateDir, "attempts", `att-bad-${mode}`),
			});
			assert.equal(res.status, "failed", `mode ${mode} should fail`);
			assert.equal(res.code, expectedCode, `mode ${mode} expected code ${expectedCode}, got ${res.code}: ${res.error}`);
		}

		// Nothing new published to ArtifactStore (only seed exists).
		const afterPublished = fs.existsSync(publishedDir) ? fs.readdirSync(publishedDir).sort() : [];
		assert.deepEqual(afterPublished, beforePublished);
	});

	it("returns rejected with verified VerdictRef when agent emits a clean reject verdict", async () => {
		const fx = await createAgentFixture({ name: "verdict-reject", withVerdictOutput: true });
		const slots = new SpySlotManager();
		const cp = createWorkflowCheckpoint({
			flowId: fx.flowId,
			bundle: fx.bundle,
			receiptDigest: fx.receiptDigest,
			inputHashes: computeInputHashes({ seed: fx.seedHandle }),
			maxConcurrency: 1,
		});
		const res = await new WorkflowScheduler({
			maxConcurrency: 1,
			maxTotalExpansions: 16,
			maxDepth: 4,
			bundle: fx.bundle,
			artifacts: fx.store,
			attempts: new CheckpointAttemptLedger({ checkpoint: cp, now: mkClock() }),
			slots,
			cancellation: createCancellationHandle(),
			agentRunner: createAgentAdapterRunner({
				policy: fx.policy,
				repoRoot: fx.repoRoot,
				snapshotsRoot: fx.snapshotsRoot,
				env: fx.makeEnv({ FAKE_AGENT_MODE: "verdict_reject" }),
				artifactTypes: fx.artifactTypes,
			}),
			now: mkClock(),
		}).run({
			flowId: fx.flowId,
			checkpoint: cp,
			inputs: { seed: fx.seedHandle },
			receiptDigest: fx.receiptDigest,
		});

		assert.equal(res.status, "completed", res.error ?? JSON.stringify(res.issues));
		assert.ok(res.outputs?.verdict);
		const verifiedVerdict = fx.store.verifyHandle(res.outputs.verdict, "VerdictRef");
		assert.equal(verifiedVerdict.ok, true);
		assert.equal(verifiedVerdict.verdict?.status, "reject");
		const attempts = Object.values(cp.workflowMeta?.attempts ?? {});
		assert.equal(attempts.length, 1);
		assert.equal(attempts[0]!.status, "rejected");
		assert.equal(attempts[0]!.verdict?.status, "reject");
	});

	it("classifies quota pause as needs_you with redacted diagnostics and no blind retry", async () => {
		const fx = await createAgentFixture({ name: "quota-pause" });
		const cp = createWorkflowCheckpoint({
			flowId: fx.flowId,
			bundle: fx.bundle,
			receiptDigest: fx.receiptDigest,
			inputHashes: computeInputHashes({ seed: fx.seedHandle }),
			maxConcurrency: 1,
		});
		const runner = createAgentAdapterRunner({
			policy: fx.policy,
			repoRoot: fx.repoRoot,
			snapshotsRoot: fx.snapshotsRoot,
			env: fx.makeEnv({ FAKE_AGENT_MODE: "quota_paused" }),
		});

		const res = await new WorkflowScheduler({
			maxConcurrency: 1,
			maxTotalExpansions: 16,
			maxDepth: 4,
			bundle: fx.bundle,
			artifacts: fx.store,
			attempts: new CheckpointAttemptLedger({ checkpoint: cp, now: mkClock() }),
			slots: new SpySlotManager(),
			cancellation: createCancellationHandle(),
			agentRunner: runner,
			now: mkClock(),
		}).run({
			flowId: fx.flowId,
			checkpoint: cp,
			inputs: { seed: fx.seedHandle },
			receiptDigest: fx.receiptDigest,
		});

		assert.equal(res.status, "needs_you");
		assert.equal(fx.readCallCount(), 1);
		const attempt = Object.values(cp.workflowMeta?.attempts ?? {})[0]!;
		assert.equal(attempt.errorCode, "quota_paused");
		assert.ok(!String(attempt.error ?? "").includes("supersecretTOKEN999999"), "quota diagnostic must redact secrets");
		assert.ok(String(attempt.error ?? "").includes("[REDACTED]"));

		// Second run on same checkpoint must NOT auto-replay.
		const res2 = await new WorkflowScheduler({
			maxConcurrency: 1,
			maxTotalExpansions: 16,
			maxDepth: 4,
			bundle: fx.bundle,
			artifacts: fx.store,
			attempts: new CheckpointAttemptLedger({ checkpoint: cp, now: mkClock() }),
			slots: new SpySlotManager(),
			cancellation: createCancellationHandle(),
			agentRunner: runner,
			now: mkClock(),
		}).run({
			flowId: fx.flowId,
			checkpoint: cp,
			inputs: { seed: fx.seedHandle },
			receiptDigest: fx.receiptDigest,
		});
		assert.equal(res2.status, "needs_you");
		assert.equal(fx.readCallCount(), 1);
	});

	it("marks timeout uncertain, tears down grandchild process group, holds lease, and refuses auto-replay", async () => {
		const fx = await createAgentFixture({
			name: "timeout-gc",
			timeoutMs: 300,
			roleTimeoutMs: 300,
			resource: "proposer-slot",
		});
		const slots = new SpySlotManager();
		const cp = createWorkflowCheckpoint({
			flowId: fx.flowId,
			bundle: fx.bundle,
			receiptDigest: fx.receiptDigest,
			inputHashes: computeInputHashes({ seed: fx.seedHandle }),
			maxConcurrency: 1,
		});
		const runner = createAgentAdapterRunner({
			policy: fx.policy,
			repoRoot: fx.repoRoot,
			snapshotsRoot: fx.snapshotsRoot,
			killGraceMs: 150,
			env: fx.makeEnv({ FAKE_AGENT_MODE: "hang_with_grandchild" }),
		});

		const runPromise = new WorkflowScheduler({
			maxConcurrency: 1,
			maxTotalExpansions: 16,
			maxDepth: 4,
			bundle: fx.bundle,
			artifacts: fx.store,
			attempts: new CheckpointAttemptLedger({ checkpoint: cp, now: mkClock() }),
			slots,
			cancellation: createCancellationHandle(),
			agentRunner: runner,
			now: mkClock(),
		}).run({
			flowId: fx.flowId,
			checkpoint: cp,
			inputs: { seed: fx.seedHandle },
			receiptDigest: fx.receiptDigest,
		});

		const gcPid = Number(await waitUntilFile(fx.pidFile, 3000));
		trackedPids.add(gcPid);

		const res = await runPromise;
		assert.equal(res.status, "needs_you");
		assert.equal(await waitUntilDead(gcPid, 3000), true, "grandchild should be terminated on timeout");

		assert.equal(slots.leases.length, 1);
		assert.equal(slots.leases[0]!.uncertain, true);
		assert.equal(slots.leases[0]!.releaseCalls.length, 0);

		const attempt = Object.values(cp.workflowMeta?.attempts ?? {})[0]!;
		assert.equal(attempt.status, "uncertain");
		assert.equal(attempt.effectUncertain, true);
		assert.equal(attempt.errorCode, "timeout_uncertain");
		assert.equal(fx.readCallCount(), 1);

		// Resume must NOT auto-replay uncertain agent call.
		const res2 = await new WorkflowScheduler({
			maxConcurrency: 1,
			maxTotalExpansions: 16,
			maxDepth: 4,
			bundle: fx.bundle,
			artifacts: fx.store,
			attempts: new CheckpointAttemptLedger({ checkpoint: cp, now: mkClock() }),
			slots,
			cancellation: createCancellationHandle(),
			agentRunner: runner,
			now: mkClock(),
		}).run({
			flowId: fx.flowId,
			checkpoint: cp,
			inputs: { seed: fx.seedHandle },
			receiptDigest: fx.receiptDigest,
		});
		assert.equal(res2.status, "needs_you");
		assert.equal(fx.readCallCount(), 1);
	});

	it("handles pre-spawn abort cleanly and mid-flight abort as abort_uncertain with grandchild teardown", async () => {
		const fx = await createAgentFixture({
			name: "abort-cases",
			resource: "proposer-slot",
		});
		const adapter = fx.bundle.adapters.get("proposer") as ResolvedAgentAdapter;
		const runner = createAgentAdapterRunner({
			policy: fx.policy,
			repoRoot: fx.repoRoot,
			snapshotsRoot: fx.snapshotsRoot,
			killGraceMs: 150,
			env: fx.makeEnv({ FAKE_AGENT_MODE: "hang_with_grandchild" }),
		});

		// Pre-aborted signal -> no spawn.
		const preAc = new AbortController();
		preAc.abort();
		const preRes = await runner.run({
			identity: {
				flowId: fx.flowId,
				nodeKey: "propose",
				attemptNumber: 1,
				attemptId: "att-pre-abort",
				inputDigest: sha256Hex("pre-abort"),
				bundleSha256: fx.bundle.manifest.bundleSha256,
				policySha256: fx.bundle.manifest.policySha256,
				receiptDigest: fx.receiptDigest,
			},
			adapter,
			bundle: fx.bundle,
			artifacts: fx.store,
			inputs: { seed: fx.seedHandle },
			signal: preAc.signal,
			attemptDir: path.join(fx.stateDir, "attempts", "att-pre-abort"),
		});
		assert.equal(preRes.status, "failed");
		assert.equal(preRes.code, "cancelled_before_spawn");
		assert.equal(fx.readCallCount(), 0);

		// Mid-flight abort -> abort_uncertain + grandchild dead.
		const midAc = new AbortController();
		const midPromise = runner.run({
			identity: {
				flowId: fx.flowId,
				nodeKey: "propose",
				attemptNumber: 2,
				attemptId: "att-mid-abort",
				inputDigest: sha256Hex("mid-abort"),
				bundleSha256: fx.bundle.manifest.bundleSha256,
				policySha256: fx.bundle.manifest.policySha256,
				receiptDigest: fx.receiptDigest,
			},
			adapter,
			bundle: fx.bundle,
			artifacts: fx.store,
			inputs: { seed: fx.seedHandle },
			signal: midAc.signal,
			attemptDir: path.join(fx.stateDir, "attempts", "att-mid-abort"),
		});

		const gcPid = Number(await waitUntilFile(fx.pidFile, 3000));
		trackedPids.add(gcPid);
		midAc.abort();
		const midRes = await midPromise;
		assert.equal(midRes.status, "needs_you");
		assert.equal(midRes.code, "abort_uncertain");
		assert.equal(midRes.uncertainEffect, true);
		assert.equal(await waitUntilDead(gcPid, 3000), true, "grandchild should be terminated on abort");
		assert.equal(fx.readCallCount(), 1);
	});

	it("rejects identity mismatch, unsafe attemptDir, and never retries on process error", async () => {
		const fx = await createAgentFixture({ name: "safety-guards" });
		const adapter = fx.bundle.adapters.get("proposer") as ResolvedAgentAdapter;
		const runner = createAgentAdapterRunner({
			policy: fx.policy,
			repoRoot: fx.repoRoot,
			snapshotsRoot: fx.snapshotsRoot,
			env: fx.makeEnv({ FAKE_AGENT_MODE: "error_once" }),
		});

		// 1. Mismatched bundleSha256
		const idRes = await runner.run({
			identity: {
				flowId: fx.flowId,
				nodeKey: "propose",
				attemptNumber: 1,
				attemptId: "att-id-bad",
				inputDigest: sha256Hex("idbad"),
				bundleSha256: "0".repeat(64),
				policySha256: fx.bundle.manifest.policySha256,
				receiptDigest: fx.receiptDigest,
			},
			adapter,
			bundle: fx.bundle,
			artifacts: fx.store,
			inputs: { seed: fx.seedHandle },
			attemptDir: path.join(fx.stateDir, "attempts", "att-id-bad"),
		});
		assert.equal(idRes.status, "failed");
		assert.equal(idRes.code, "identity_mismatch");

		// 2. attemptDir inside artifacts.rootDir
		const overlapRes = await runner.run({
			identity: {
				flowId: fx.flowId,
				nodeKey: "propose",
				attemptNumber: 1,
				attemptId: "att-overlap",
				inputDigest: sha256Hex("overlap"),
				bundleSha256: fx.bundle.manifest.bundleSha256,
				policySha256: fx.bundle.manifest.policySha256,
				receiptDigest: fx.receiptDigest,
			},
			adapter,
			bundle: fx.bundle,
			artifacts: fx.store,
			inputs: { seed: fx.seedHandle },
			attemptDir: path.join(fx.artifactsRoot, "inside-store"),
		});
		assert.equal(overlapRes.status, "failed");
		assert.equal(overlapRes.code, "path_escape");

		// 3. Symlinked attemptDir
		const symDir = path.join(fx.stateDir, "attempts", "att-sym");
		const realTarget = path.join(fx.stateDir, "attempts", "att-sym-target");
		fs.mkdirSync(realTarget, { recursive: true, mode: 0o700 });
		fs.symlinkSync(realTarget, symDir);
		const symRes = await runner.run({
			identity: {
				flowId: fx.flowId,
				nodeKey: "propose",
				attemptNumber: 1,
				attemptId: "att-sym",
				inputDigest: sha256Hex("sym"),
				bundleSha256: fx.bundle.manifest.bundleSha256,
				policySha256: fx.bundle.manifest.policySha256,
				receiptDigest: fx.receiptDigest,
			},
			adapter,
			bundle: fx.bundle,
			artifacts: fx.store,
			inputs: { seed: fx.seedHandle },
			attemptDir: symDir,
		});
		assert.equal(symRes.status, "failed");
		assert.equal(symRes.code, "unsafe_path");

		// 4. World-writable attemptDir
		const writableDir = path.join(fx.stateDir, "attempts", "att-ww");
		fs.mkdirSync(writableDir, { recursive: true, mode: 0o777 });
		fs.chmodSync(writableDir, 0o777);
		const wwRes = await runner.run({
			identity: {
				flowId: fx.flowId,
				nodeKey: "propose",
				attemptNumber: 1,
				attemptId: "att-ww",
				inputDigest: sha256Hex("ww"),
				bundleSha256: fx.bundle.manifest.bundleSha256,
				policySha256: fx.bundle.manifest.policySha256,
				receiptDigest: fx.receiptDigest,
			},
			adapter,
			bundle: fx.bundle,
			artifacts: fx.store,
			inputs: { seed: fx.seedHandle },
			attemptDir: writableDir,
		});
		assert.equal(wwRes.status, "failed");
		assert.equal(wwRes.code, "unsafe_path");
		assert.equal(fx.readCallCount(), 0);

		// 5. Process error executes strictly once (no blind retry)
		const errRes = await runner.run({
			identity: {
				flowId: fx.flowId,
				nodeKey: "propose",
				attemptNumber: 1,
				attemptId: "att-err-once",
				inputDigest: sha256Hex("err-once"),
				bundleSha256: fx.bundle.manifest.bundleSha256,
				policySha256: fx.bundle.manifest.policySha256,
				receiptDigest: fx.receiptDigest,
			},
			adapter,
			bundle: fx.bundle,
			artifacts: fx.store,
			inputs: { seed: fx.seedHandle },
			attemptDir: path.join(fx.stateDir, "attempts", "att-err-once"),
		});
		assert.equal(errRes.status, "failed");
		assert.equal(errRes.code, "runner_error");
		assert.equal(fx.readCallCount(), 1);
	});

	it("reports orphan_child with uncertainEffect when a custom runner leaves a live spawned process", async () => {
		const fx = await createAgentFixture({ name: "orphan-child" });
		const adapter = fx.bundle.adapters.get("proposer") as ResolvedAgentAdapter;
		let spawnedPid: number | undefined;

		const runner = createAgentAdapterRunner({
			policy: fx.policy,
			repoRoot: fx.repoRoot,
			snapshotsRoot: fx.snapshotsRoot,
			killGraceMs: 100,
			env: fx.makeEnv(),
			createRegistry(opts: DefaultRunnerRegistryOptions) {
				const reg = new RunnerRegistry();
				const fakeRunner: RegisteredRunner = {
					id: "cli:agy",
					canHandle: (m) => m.startsWith("cli:agy"),
					describe: (m): ModelInfo => ({
						id: m,
						runnerId: "cli:agy",
						family: "google",
						providerKey: "cli:agy:google",
						source: "static",
					}),
					listModels: async () => [],
					checkQuota: async (): Promise<QuotaReport> => ({
						runnerId: "cli:agy",
						supported: false,
						authStatus: "unknown",
						windows: [],
						checkedAt: new Date().toISOString(),
					}),
					async run(_runOpts: RunOptions): Promise<RunnerResult> {
						const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
							detached: true,
							stdio: "ignore",
						});
						spawnedPid = child.pid;
						if (spawnedPid) trackedPids.add(spawnedPid);
						opts.cliOptions?.onSpawn?.(child);
						return {
							status: "ok",
							text: JSON.stringify({ v: 1, outputs: { proposal: { ok: true } } }),
							telemetry: { turn: 1, activity: "done", inputTokens: 1, outputTokens: 1, totalTokens: 2, cost: 0 },
							stderrTail: "",
							exitCode: 0,
							signal: null,
						};
					},
				};
				// Inject matching binary check helper for the test double.
				Object.assign(fakeRunner, { binary: () => fx.fakeBin });
				reg.register(fakeRunner);
				return reg;
			},
		});

		const res = await runner.run({
			identity: {
				flowId: fx.flowId,
				nodeKey: "propose",
				attemptNumber: 1,
				attemptId: "att-orphan",
				inputDigest: sha256Hex("orphan"),
				bundleSha256: fx.bundle.manifest.bundleSha256,
				policySha256: fx.bundle.manifest.policySha256,
				receiptDigest: fx.receiptDigest,
			},
			adapter,
			bundle: fx.bundle,
			artifacts: fx.store,
			inputs: { seed: fx.seedHandle },
			attemptDir: fx.attemptDir,
		});

		// Either the runner terminated it cleanly (refusing to publish on an unexited child) OR reported orphan_child.
		assert.equal(res.status, "needs_you");
		assert.equal(res.code, "orphan_child");
		assert.equal(res.uncertainEffect, true);
		if (spawnedPid) {
			assert.equal(await waitUntilDead(spawnedPid, 3000), true, "surviving child should be killed");
		}
	});

	it("rejects pre-built registry bypasses and enforces env/depth/markChild/onSpawn invariants on createRegistry", async () => {
		const fx = await createAgentFixture({ name: "create-reg-invariants", resource: "proposer-slot" });
		const adapter = fx.bundle.adapters.get("proposer") as ResolvedAgentAdapter;

		// 1. Pre-built `registry` option is rejected even for untyped JS callers.
		assert.throws(
			() =>
				createAgentAdapterRunner({
					policy: fx.policy,
					repoRoot: fx.repoRoot,
					snapshotsRoot: fx.snapshotsRoot,
					env: fx.makeEnv(),
					registry: new RunnerRegistry(),
				} as unknown as Parameters<typeof createAgentAdapterRunner>[0]),
			(err: unknown) =>
				err instanceof Error &&
				"code" in err &&
				(err as { code?: string }).code === "registry_bypass_forbidden",
		);

		// 2. Spawning through custom `createRegistry` receives scrubbed env, depth, TMPDIR, binaryPath, and onSpawn.
		const slots = new SpySlotManager();
		const lease = await slots.acquire({
			repoId: fx.bundle.manifest.repoId,
			resourceName: "proposer-slot",
			capacity: 1,
			flowId: fx.flowId,
			attemptId: "att-factory-spawn",
		});
		let seenFactoryOpts: DefaultRunnerRegistryOptions | undefined;
		const spawnedRunner = createAgentAdapterRunner({
			policy: fx.policy,
			repoRoot: fx.repoRoot,
			snapshotsRoot: fx.snapshotsRoot,
			env: fx.makeEnv(),
			createRegistry(opts: DefaultRunnerRegistryOptions) {
				seenFactoryOpts = opts;
				return createDefaultRunnerRegistry(opts);
			},
		});
		const factoryRes = await spawnedRunner.run({
			identity: {
				flowId: fx.flowId,
				nodeKey: "propose",
				attemptNumber: 1,
				attemptId: "att-factory-spawn",
				inputDigest: sha256Hex("factory-spawn"),
				bundleSha256: fx.bundle.manifest.bundleSha256,
				policySha256: fx.bundle.manifest.policySha256,
				receiptDigest: fx.receiptDigest,
			},
			adapter,
			bundle: fx.bundle,
			artifacts: fx.store,
			inputs: { seed: fx.seedHandle },
			lease,
			attemptDir: path.join(fx.stateDir, "attempts", "att-factory-spawn"),
		});
		assert.equal(factoryRes.status, "done", factoryRes.status === "failed" ? `${factoryRes.code}: ${factoryRes.error}` : JSON.stringify(factoryRes));
		assert.ok(seenFactoryOpts?.cliOptions?.onSpawn, "createRegistry must receive onSpawn");
		assert.equal(seenFactoryOpts?.cliOptions?.env?.[AGENT_DEPTH_ENV_VAR], "1");
		assert.equal(seenFactoryOpts?.cliOptions?.env?.PI_FACTORY_CHILD, "1");
		assert.equal(seenFactoryOpts?.cliOptions?.env?.AMBIENT_SECRET, undefined);
		assert.equal(
			seenFactoryOpts?.cliOptions?.env?.TMPDIR,
			path.join(fx.stateDir, "attempts", "att-factory-spawn", "tmp"),
		);
		const recorded = JSON.parse(fs.readFileSync(fx.recordFile, "utf8")) as { env: Record<string, string | null> };
		assert.equal(recorded.env.PI_FACTORY_DEPTH, "1");
		assert.equal(recorded.env.PI_FACTORY_CHILD, "1");
		assert.equal(recorded.env.AMBIENT_SECRET, null);
		assert.equal(recorded.env.TMPDIR, path.join(fx.stateDir, "attempts", "att-factory-spawn", "tmp"));
		assert.equal(slots.leases[0]!.markedChildren.length, 1);
		assert.equal(slots.leases[0]!.releaseCalls.length, 0);

		// 3. Custom `createRegistry` returning wrong runner ID fails closed before spawn.
		const wrongIdRunner = createAgentAdapterRunner({
			policy: fx.policy,
			repoRoot: fx.repoRoot,
			snapshotsRoot: fx.snapshotsRoot,
			env: fx.makeEnv(),
			createRegistry() {
				const reg = new RunnerRegistry();
				reg.register({
					id: "cli:claude",
					canHandle: () => true,
					describe: (m): ModelInfo => ({
						id: m,
						runnerId: "cli:claude",
						family: "anthropic",
						providerKey: "cli:claude",
						source: "static",
					}),
					listModels: async () => [],
					checkQuota: async (): Promise<QuotaReport> => ({
						runnerId: "cli:claude",
						supported: false,
						authStatus: "unknown",
						windows: [],
						checkedAt: new Date().toISOString(),
					}),
					async run(): Promise<RunnerResult> {
						throw new Error("must not run wrong runner id");
					},
				});
				return reg;
			},
		});
		const wrongIdRes = await wrongIdRunner.run({
			identity: {
				flowId: fx.flowId,
				nodeKey: "propose",
				attemptNumber: 1,
				attemptId: "att-wrong-id",
				inputDigest: sha256Hex("wrong-id"),
				bundleSha256: fx.bundle.manifest.bundleSha256,
				policySha256: fx.bundle.manifest.policySha256,
				receiptDigest: fx.receiptDigest,
			},
			adapter,
			bundle: fx.bundle,
			artifacts: fx.store,
			inputs: { seed: fx.seedHandle },
			attemptDir: path.join(fx.stateDir, "attempts", "att-wrong-id"),
		});
		assert.equal(wrongIdRes.status, "failed");
		assert.equal(wrongIdRes.code, "runner_mismatch");

		// 4. Custom `createRegistry` that omits onSpawn cannot return `done` or publish outputs (fails closed as effect_uncertain).
		const publishedDir = path.join(fx.artifactsRoot, fx.flowId, "published");
		const beforePublished = fs.existsSync(publishedDir) ? fs.readdirSync(publishedDir).sort() : [];
		for (const status of ["ok", "quota_paused"] as const) {
			const noSpawnRunner = createAgentAdapterRunner({
				policy: fx.policy,
				repoRoot: fx.repoRoot,
				snapshotsRoot: fx.snapshotsRoot,
				env: fx.makeEnv(),
				createRegistry() {
					const reg = new RunnerRegistry();
					const fakeRunner: RegisteredRunner = {
						id: "cli:agy",
						canHandle: (m) => m.startsWith("cli:agy"),
						describe: (m): ModelInfo => ({
							id: m,
							runnerId: "cli:agy",
							family: "google",
							providerKey: "cli:agy:google",
							source: "static",
						}),
						listModels: async () => [],
						checkQuota: async (): Promise<QuotaReport> => ({
							runnerId: "cli:agy",
							supported: false,
							authStatus: "unknown",
							windows: [],
							checkedAt: new Date().toISOString(),
						}),
						async run(): Promise<RunnerResult> {
							return {
								status,
								text: JSON.stringify({ v: 1, outputs: { proposal: { ok: true } } }),
								telemetry: { turn: 1, activity: "done", inputTokens: 1, outputTokens: 1, totalTokens: 2, cost: 0 },
								stderrTail: status === "quota_paused" ? "429 rate limit" : "",
								exitCode: status === "quota_paused" ? 1 : 0,
								signal: null,
							};
						},
					};
					Object.assign(fakeRunner, { binary: () => fx.fakeBin });
					reg.register(fakeRunner);
					return reg;
				},
			});
			const noSpawnRes = await noSpawnRunner.run({
				identity: {
					flowId: fx.flowId,
					nodeKey: "propose",
					attemptNumber: 1,
					attemptId: `att-no-spawn-${status}`,
					inputDigest: sha256Hex(`no-spawn-${status}`),
					bundleSha256: fx.bundle.manifest.bundleSha256,
					policySha256: fx.bundle.manifest.policySha256,
					receiptDigest: fx.receiptDigest,
				},
				adapter,
				bundle: fx.bundle,
				artifacts: fx.store,
				inputs: { seed: fx.seedHandle },
				attemptDir: path.join(fx.stateDir, "attempts", `att-no-spawn-${status}`),
			});
			assert.equal(noSpawnRes.status, "needs_you", `status ${status} without onSpawn must fail closed`);
			assert.equal(noSpawnRes.code, "effect_uncertain");
			assert.equal(noSpawnRes.uncertainEffect, true);
		}
		const afterPublished = fs.existsSync(publishedDir) ? fs.readdirSync(publishedDir).sort() : [];
		assert.deepEqual(afterPublished, beforePublished);
	});

	it("rejects unpinned role binaryPath for every backend even with repo-local PATH, HOME, env, or custom-registry fallbacks", async () => {
		const shebangScript = FAKE_AGENT_SCRIPT.replace("#!/usr/bin/env node", `#!${process.execPath}`);
		const withIsolatedProcessEnv = async (
			homeDir: string,
			pathDir: string,
			extraEnv: Record<string, string | undefined>,
			fn: () => Promise<void>,
		) => {
			const keys = ["HOME", "PATH", "PI_FACTORY_AGY_BIN", "PI_FACTORY_CLAUDE_BIN", "PI_FACTORY_PI_BIN"] as const;
			const saved = new Map<string, string | undefined>();
			for (const k of keys) saved.set(k, process.env[k]);
			process.env.HOME = homeDir;
			process.env.PATH = pathDir;
			delete process.env.PI_FACTORY_AGY_BIN;
			delete process.env.PI_FACTORY_CLAUDE_BIN;
			delete process.env.PI_FACTORY_PI_BIN;
			for (const [k, v] of Object.entries(extraEnv)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
			try {
				await fn();
			} finally {
				for (const [k, v] of saved.entries()) {
					if (v === undefined) delete process.env[k];
					else process.env[k] = v;
				}
			}
		};

		// 1. Unpinned cli:agy with repo-local fake `agy` on isolated PATH and empty isolated HOME.
		const fxAgy = await createAgentFixture({
			name: "unpinned-agy-path",
			runner: "cli:agy",
			omitBinaryPath: true,
			timeoutMs: 2_000,
		});
		const repoFakeAgy = path.join(fxAgy.repoRoot, "agy");
		fs.writeFileSync(repoFakeAgy, shebangScript, { mode: 0o755 });
		fs.chmodSync(repoFakeAgy, 0o755);
		const agyPublishedDir = path.join(fxAgy.artifactsRoot, fxAgy.flowId, "published");
		const agyBefore = fs.existsSync(agyPublishedDir) ? fs.readdirSync(agyPublishedDir).sort() : [];

		await withIsolatedProcessEnv(fxAgy.homeDir, fxAgy.repoRoot, {}, async () => {
			const resAgy = await createAgentAdapterRunner({
				policy: fxAgy.policy,
				repoRoot: fxAgy.repoRoot,
				snapshotsRoot: fxAgy.snapshotsRoot,
				env: fxAgy.makeEnv({
					PATH: fxAgy.repoRoot,
					HOME: fxAgy.homeDir,
					PI_FACTORY_AGY_BIN: undefined,
					PI_FACTORY_CLAUDE_BIN: undefined,
					PI_FACTORY_PI_BIN: undefined,
				}),
				artifactTypes: fxAgy.artifactTypes,
			}).run({
				identity: {
					flowId: fxAgy.flowId,
					nodeKey: "propose",
					attemptNumber: 1,
					attemptId: "att-unpinned-agy",
					inputDigest: sha256Hex("unpinned-agy"),
					bundleSha256: fxAgy.bundle.manifest.bundleSha256,
					policySha256: fxAgy.bundle.manifest.policySha256,
					receiptDigest: fxAgy.receiptDigest,
				},
				adapter: fxAgy.bundle.adapters.get("proposer") as ResolvedAgentAdapter,
				bundle: fxAgy.bundle,
				artifacts: fxAgy.store,
				inputs: { seed: fxAgy.seedHandle },
				attemptDir: fxAgy.attemptDir,
			});
			assert.equal(resAgy.status, "failed", `unpinned cli:agy must fail closed, got ${JSON.stringify(resAgy)}`);
			assert.equal(resAgy.code, "role_binary_unbound");
			assert.equal(fxAgy.readCallCount(), 0, "repo-local fake agy on PATH must not be invoked");
			assert.deepEqual(
				fs.existsSync(agyPublishedDir) ? fs.readdirSync(agyPublishedDir).sort() : [],
				agyBefore,
				"unpinned cli:agy must not publish artifacts",
			);
		});

		// 2. Unpinned cli:claude with repo-local PATH, HOME/.local/bin/claude, and env fallback.
		const fxClaude = await createAgentFixture({
			name: "unpinned-claude-fallbacks",
			runner: "cli:claude",
			omitBinaryPath: true,
			timeoutMs: 2_000,
		});
		const repoFakeClaude = path.join(fxClaude.repoRoot, "claude");
		fs.writeFileSync(repoFakeClaude, shebangScript, { mode: 0o755 });
		fs.chmodSync(repoFakeClaude, 0o755);
		const homeClaudeBin = path.join(fxClaude.homeDir, ".local", "bin", "claude");
		fs.mkdirSync(path.dirname(homeClaudeBin), { recursive: true, mode: 0o700 });
		fs.writeFileSync(homeClaudeBin, shebangScript, { mode: 0o755 });
		const claudePublishedDir = path.join(fxClaude.artifactsRoot, fxClaude.flowId, "published");
		const claudeBefore = fs.existsSync(claudePublishedDir) ? fs.readdirSync(claudePublishedDir).sort() : [];

		await withIsolatedProcessEnv(
			fxClaude.homeDir,
			fxClaude.repoRoot,
			{ PI_FACTORY_CLAUDE_BIN: repoFakeClaude },
			async () => {
				const resClaude = await createAgentAdapterRunner({
					policy: fxClaude.policy,
					repoRoot: fxClaude.repoRoot,
					snapshotsRoot: fxClaude.snapshotsRoot,
					env: fxClaude.makeEnv({
						PATH: fxClaude.repoRoot,
						HOME: fxClaude.homeDir,
						PI_FACTORY_CLAUDE_BIN: repoFakeClaude,
						PI_FACTORY_AGY_BIN: undefined,
						PI_FACTORY_PI_BIN: undefined,
					}),
					artifactTypes: fxClaude.artifactTypes,
				}).run({
					identity: {
						flowId: fxClaude.flowId,
						nodeKey: "propose",
						attemptNumber: 1,
						attemptId: "att-unpinned-claude",
						inputDigest: sha256Hex("unpinned-claude"),
						bundleSha256: fxClaude.bundle.manifest.bundleSha256,
						policySha256: fxClaude.bundle.manifest.policySha256,
						receiptDigest: fxClaude.receiptDigest,
					},
					adapter: fxClaude.bundle.adapters.get("proposer") as ResolvedAgentAdapter,
					bundle: fxClaude.bundle,
					artifacts: fxClaude.store,
					inputs: { seed: fxClaude.seedHandle },
					attemptDir: fxClaude.attemptDir,
				});
				assert.equal(resClaude.status, "failed", `unpinned cli:claude must fail closed, got ${JSON.stringify(resClaude)}`);
				assert.equal(resClaude.code, "role_binary_unbound");
				assert.equal(fxClaude.readCallCount(), 0, "fallback fake claude must not be invoked");
				assert.deepEqual(
					fs.existsSync(claudePublishedDir) ? fs.readdirSync(claudePublishedDir).sort() : [],
					claudeBefore,
				);
			},
		);

		// 3. Unpinned pi runner with explicit model, repo-local PATH, HOME/.pi/agent/bin/pi, and PI_FACTORY_PI_BIN.
		const fxPi = await createAgentFixture({
			name: "unpinned-pi-fallbacks",
			runner: "pi",
			model: "cpro/claude-opus-5-5",
			omitBinaryPath: true,
			timeoutMs: 2_000,
		});
		const repoFakePi = path.join(fxPi.repoRoot, "pi.mjs");
		fs.writeFileSync(repoFakePi, shebangScript, { mode: 0o755 });
		const homePiBin = path.join(fxPi.homeDir, ".pi", "agent", "bin", "pi");
		fs.mkdirSync(path.dirname(homePiBin), { recursive: true, mode: 0o700 });
		fs.writeFileSync(homePiBin, shebangScript, { mode: 0o755 });
		const piPublishedDir = path.join(fxPi.artifactsRoot, fxPi.flowId, "published");
		const piBefore = fs.existsSync(piPublishedDir) ? fs.readdirSync(piPublishedDir).sort() : [];

		await withIsolatedProcessEnv(fxPi.homeDir, fxPi.repoRoot, { PI_FACTORY_PI_BIN: repoFakePi }, async () => {
			const resPi = await createAgentAdapterRunner({
				policy: fxPi.policy,
				repoRoot: fxPi.repoRoot,
				snapshotsRoot: fxPi.snapshotsRoot,
				env: fxPi.makeEnv({
					PATH: fxPi.repoRoot,
					HOME: fxPi.homeDir,
					PI_FACTORY_AGY_BIN: undefined,
					PI_FACTORY_CLAUDE_BIN: undefined,
					PI_FACTORY_PI_BIN: repoFakePi,
				}),
				artifactTypes: fxPi.artifactTypes,
			}).run({
				identity: {
					flowId: fxPi.flowId,
					nodeKey: "propose",
					attemptNumber: 1,
					attemptId: "att-unpinned-pi",
					inputDigest: sha256Hex("unpinned-pi"),
					bundleSha256: fxPi.bundle.manifest.bundleSha256,
					policySha256: fxPi.bundle.manifest.policySha256,
					receiptDigest: fxPi.receiptDigest,
				},
				adapter: fxPi.bundle.adapters.get("proposer") as ResolvedAgentAdapter,
				bundle: fxPi.bundle,
				artifacts: fxPi.store,
				inputs: { seed: fxPi.seedHandle },
				attemptDir: fxPi.attemptDir,
			});
			assert.equal(resPi.status, "failed", `unpinned pi must fail closed, got ${JSON.stringify(resPi)}`);
			assert.equal(resPi.code, "role_binary_unbound");
			assert.equal(fxPi.readCallCount(), 0, "fallback fake pi must not be invoked");
			assert.deepEqual(
				fs.existsSync(piPublishedDir) ? fs.readdirSync(piPublishedDir).sort() : [],
				piBefore,
			);
		});

		// 4. Unpinned role with custom createRegistry must fail closed before calling createRegistry.
		const fxCustom = await createAgentFixture({
			name: "unpinned-custom-registry",
			runner: "cli:agy",
			omitBinaryPath: true,
			timeoutMs: 2_000,
		});
		let createRegistryCalls = 0;
		await withIsolatedProcessEnv(fxCustom.homeDir, fxCustom.repoRoot, {}, async () => {
			const resCustom = await createAgentAdapterRunner({
				policy: fxCustom.policy,
				repoRoot: fxCustom.repoRoot,
				snapshotsRoot: fxCustom.snapshotsRoot,
				env: fxCustom.makeEnv({
					PATH: fxCustom.repoRoot,
					HOME: fxCustom.homeDir,
				}),
				createRegistry(opts: DefaultRunnerRegistryOptions) {
					createRegistryCalls++;
					return createDefaultRunnerRegistry(opts);
				},
			}).run({
				identity: {
					flowId: fxCustom.flowId,
					nodeKey: "propose",
					attemptNumber: 1,
					attemptId: "att-unpinned-custom",
					inputDigest: sha256Hex("unpinned-custom"),
					bundleSha256: fxCustom.bundle.manifest.bundleSha256,
					policySha256: fxCustom.bundle.manifest.policySha256,
					receiptDigest: fxCustom.receiptDigest,
				},
				adapter: fxCustom.bundle.adapters.get("proposer") as ResolvedAgentAdapter,
				bundle: fxCustom.bundle,
				artifacts: fxCustom.store,
				inputs: { seed: fxCustom.seedHandle },
				attemptDir: fxCustom.attemptDir,
			});
			assert.equal(resCustom.status, "failed");
			assert.equal(resCustom.code, "role_binary_unbound");
			assert.equal(createRegistryCalls, 0, "createRegistry must not be called when role binaryPath is absent");
			assert.equal(fxCustom.readCallCount(), 0);
		});
	});

	it("rejects custom-registry runners with unreported or relative binary even when role binaryPath is pinned", async () => {
		const fx = await createAgentFixture({ name: "pinned-unreported-bin", runner: "cli:agy" });
		const adapter = fx.bundle.adapters.get("proposer") as ResolvedAgentAdapter;
		const publishedDir = path.join(fx.artifactsRoot, fx.flowId, "published");
		const before = fs.existsSync(publishedDir) ? fs.readdirSync(publishedDir).sort() : [];

		for (const [label, binaryFn] of [
			["unreported", undefined],
			["relative", () => path.relative(process.cwd(), fx.fakeBin)],
		] as const) {
			let runCalls = 0;
			const runner = createAgentAdapterRunner({
				policy: fx.policy,
				repoRoot: fx.repoRoot,
				snapshotsRoot: fx.snapshotsRoot,
				env: fx.makeEnv(),
				createRegistry() {
					const reg = new RunnerRegistry();
					const fakeRunner: RegisteredRunner = {
						id: "cli:agy",
						canHandle: (m) => m.startsWith("cli:agy"),
						describe: (m): ModelInfo => ({
							id: m,
							runnerId: "cli:agy",
							family: "google",
							providerKey: "cli:agy:google",
							source: "static",
						}),
						listModels: async () => [],
						checkQuota: async (): Promise<QuotaReport> => ({
							runnerId: "cli:agy",
							supported: false,
							authStatus: "unknown",
							windows: [],
							checkedAt: new Date().toISOString(),
						}),
						async run(): Promise<RunnerResult> {
							runCalls++;
							throw new Error("must not execute runner with unreported/relative binary");
						},
					};
					if (binaryFn) {
						Object.assign(fakeRunner, { binary: binaryFn });
					}
					reg.register(fakeRunner);
					return reg;
				},
			});
			const res = await runner.run({
				identity: {
					flowId: fx.flowId,
					nodeKey: "propose",
					attemptNumber: 1,
					attemptId: `att-bin-${label}`,
					inputDigest: sha256Hex(`bin-${label}`),
					bundleSha256: fx.bundle.manifest.bundleSha256,
					policySha256: fx.bundle.manifest.policySha256,
					receiptDigest: fx.receiptDigest,
				},
				adapter,
				bundle: fx.bundle,
				artifacts: fx.store,
				inputs: { seed: fx.seedHandle },
				attemptDir: path.join(fx.stateDir, "attempts", `att-bin-${label}`),
			});
			assert.equal(res.status, "failed", `${label} binary must fail closed`);
			assert.equal(res.code, "binary_mismatch");
			assert.equal(runCalls, 0);
		}
		assert.deepEqual(fs.existsSync(publishedDir) ? fs.readdirSync(publishedDir).sort() : [], before);
	});
});
