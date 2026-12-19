import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { canonicalJson, type ArtifactTypeSpec, type CommandAdapterSpec, type VerdictRef, type WorkflowSpec } from "../extensions/pi-factory/v2/types.ts";
import { createFileArtifactStore } from "../extensions/pi-factory/v2/workflow/artifacts.ts";
import { CheckpointAttemptLedger } from "../extensions/pi-factory/v2/workflow/attempts.ts";
import { buildExecutionBundle, resolveRepoId } from "../extensions/pi-factory/v2/workflow/bundle.ts";
import { createCommandAdapterRunner } from "../extensions/pi-factory/v2/workflow/command.ts";
import {
	createDefaultLocalPolicy,
	createAdapterResolver,
} from "../extensions/pi-factory/v2/workflow/policy.ts";
import {
	WorkflowScheduler,
	computeInputHashes,
	createCancellationHandle,
	createWorkflowCheckpoint,
} from "../extensions/pi-factory/v2/workflow/scheduler.ts";
import {
	createFileResourceSlotManager,
	isProcessOrGroupAlive,
	resolveRepoSlotsDir,
	resolveSlotsRoot,
} from "../extensions/pi-factory/v2/workflow/slots.ts";
import type { ExecutionBundle, ResolvedCommandAdapter, ResourceSlotLease } from "../extensions/pi-factory/v2/workflow/contracts.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SLOTS_MODULE_URL = pathToFileURL(path.join(REPO_ROOT, "extensions", "pi-factory", "v2", "workflow", "slots.ts")).href;
const RECEIPT_DIGEST = "a".repeat(64);

function withTmp(fn: (tmpDir: string) => Promise<void> | void): () => Promise<void> {
	return async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-e5-05-"));
		const prevHome = process.env.HOME;
		const prevXdg = process.env.XDG_STATE_HOME;
		const prevSlots = process.env.PI_FACTORY_WORKFLOW_SLOTS_DIR;
		const fakeHome = path.join(tmpDir, "home");
		fs.mkdirSync(fakeHome, { recursive: true, mode: 0o700 });
		process.env.HOME = fakeHome;
		delete process.env.XDG_STATE_HOME;
		delete process.env.PI_FACTORY_WORKFLOW_SLOTS_DIR;
		try {
			await fn(tmpDir);
		} finally {
			if (prevHome === undefined) delete process.env.HOME;
			else process.env.HOME = prevHome;
			if (prevXdg === undefined) delete process.env.XDG_STATE_HOME;
			else process.env.XDG_STATE_HOME = prevXdg;
			if (prevSlots === undefined) delete process.env.PI_FACTORY_WORKFLOW_SLOTS_DIR;
			else process.env.PI_FACTORY_WORKFLOW_SLOTS_DIR = prevSlots;
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	};
}

function cleanGitEnv(homeDir: string): NodeJS.ProcessEnv {
	return {
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		HOME: homeDir,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_TERMINAL_PROMPT: "0",
		GIT_AUTHOR_NAME: "Test",
		GIT_AUTHOR_EMAIL: "test@example.com",
		GIT_COMMITTER_NAME: "Test",
		GIT_COMMITTER_EMAIL: "test@example.com",
	};
}

function gitRun(cwd: string, homeDir: string, args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		env: cleanGitEnv(homeDir),
		encoding: "utf8",
		timeout: 10_000,
	}).trim();
}

function initGitRepo(tmpDir: string): { repoDir: string; homeDir: string } {
	const homeDir = path.join(tmpDir, "home");
	const repoDir = path.join(tmpDir, "repo");
	fs.mkdirSync(repoDir, { recursive: true, mode: 0o700 });
	gitRun(repoDir, homeDir, ["init", "-b", "main"]);
	gitRun(repoDir, homeDir, ["config", "user.name", "Test"]);
	gitRun(repoDir, homeDir, ["config", "user.email", "test@example.com"]);
	return { repoDir, homeDir };
}

function commitFiles(repoDir: string, homeDir: string, files: Record<string, string>, message = "commit"): string {
	for (const [rel, content] of Object.entries(files)) {
		const abs = path.join(repoDir, rel);
		fs.mkdirSync(path.dirname(abs), { recursive: true });
		fs.writeFileSync(abs, content, { mode: 0o644 });
	}
	gitRun(repoDir, homeDir, ["add", "-A"]);
	gitRun(repoDir, homeDir, ["commit", "-m", message]);
	return gitRun(repoDir, homeDir, ["rev-parse", "HEAD"]);
}

function waitForFile(filePath: string, timeoutMs = 5_000): Promise<string> {
	const deadline = Date.now() + timeoutMs;
	return new Promise((resolvePromise, rejectPromise) => {
		const tick = () => {
			if (fs.existsSync(filePath)) {
				resolvePromise(fs.readFileSync(filePath, "utf8"));
				return;
			}
			if (Date.now() > deadline) {
				rejectPromise(new Error(`Timed out waiting for file: ${filePath}`));
				return;
			}
			setTimeout(tick, 15);
		};
		tick();
	});
}

function waitForExit(child: ChildProcess, timeoutMs = 5_000): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
	if (child.exitCode !== null || child.signalCode !== null) {
		return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
	}
	return new Promise((resolvePromise, rejectPromise) => {
		const timer = setTimeout(() => {
			rejectPromise(new Error(`Timed out waiting for child PID ${child.pid} to exit`));
		}, timeoutMs);
		child.once("exit", (code, signal) => {
			clearTimeout(timer);
			resolvePromise({ code, signal });
		});
	});
}

async function waitForDead(pid: number, pgid?: number, timeoutMs = 3_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (!isProcessOrGroupAlive(pid, pgid)) return true;
		await new Promise((r) => setTimeout(r, 20));
	}
	return !isProcessOrGroupAlive(pid, pgid);
}

function killSafe(pid: number, sig: NodeJS.Signals = "SIGKILL", group = false): void {
	try {
		process.kill(group ? -pid : pid, sig);
	} catch {
		// already dead
	}
}

function makeSimpleWorkflow(opts: {
	id?: string;
	scriptPath?: string;
	args?: string[];
	inputs?: Record<string, string>;
	outputs?: Record<string, string>;
	resource?: string;
	timeoutMs?: number;
	maxOutputBytes?: number;
	rejectExitCodes?: number[];
	artifactTypes?: Record<string, ArtifactTypeSpec>;
}): WorkflowSpec {
	const inputs = (opts.inputs ?? { seed: "x-data" }) as WorkflowSpec["inputs"];
	const outputs = (opts.outputs ?? { result: "x-data", verdict: "VerdictRef" }) as WorkflowSpec["outputs"];
	const adapter: CommandAdapterSpec = {
		id: "cmd",
		kind: "command",
		script: opts.scriptPath ?? "scripts/cmd.mjs",
		...(opts.args ? { args: opts.args } : {}),
		inputs,
		outputs,
		...(opts.resource ? { resource: opts.resource } : {}),
		timeoutMs: opts.timeoutMs ?? 5_000,
		maxOutputBytes: opts.maxOutputBytes ?? 64 * 1024,
		...(opts.rejectExitCodes ? { rejectExitCodes: opts.rejectExitCodes } : {}),
		replayPolicy: "never",
	};
	return {
		version: 1,
		id: opts.id ?? "wf-cmd-test",
		label: "wf-cmd-test",
		isolation: "read_research",
		inputs,
		outputs,
		artifacts: opts.artifactTypes ?? { "x-data": { maxBytes: 64 * 1024, format: "json" } },
		adapters: { cmd: adapter },
		nodes: [
			{
				id: "run_cmd",
				kind: "gate",
				via: "cmd",
				adapter: "cmd",
				inputs,
				outputs,
			},
		],
		edges: [
			...Object.keys(inputs).map((p) => [`$in.${p}`, `run_cmd.${p}`] as [string, string]),
			...Object.keys(outputs).map((p) => [`run_cmd.${p}`, `$out.${p}`] as [string, string]),
		],
	};
}

async function prepareBundle(
	tmpDir: string,
	repoDir: string,
	homeDir: string,
	workflow: WorkflowSpec,
	extraFiles: Record<string, string>,
	policyOverrides: Parameters<typeof createDefaultLocalPolicy>[0] = {},
): Promise<{
	bundle: ExecutionBundle;
	adapter: ResolvedCommandAdapter;
	snapshotsRoot: string;
}> {
	const files: Record<string, string> = {
		...extraFiles,
		[`.factory/workflows/${workflow.id}.json`]: JSON.stringify(workflow, null, 2),
	};
	commitFiles(repoDir, homeDir, files);
	const policy = createDefaultLocalPolicy({
		allowNodeRuntime: true,
		limits: {
			maxConcurrency: 4,
			maxTotalExpansions: 32,
			maxDepth: 4,
			maxArtifactBytes: 256 * 1024,
			maxPromptBytes: 64 * 1024,
			maxAdapterTimeoutMs: 30_000,
			maxStdioBytes: 16 * 1024,
			...policyOverrides.limits,
		},
		...policyOverrides,
	});
	const snapshotsRoot = path.join(tmpDir, "snapshots");
	const bundle = await buildExecutionBundle({
		repoRoot: repoDir,
		workflowId: workflow.id,
		policy,
		snapshotsRoot,
	});
	const resolver = createAdapterResolver(policy, repoDir);
	const adapter = bundle.adapters.get("cmd") ?? resolver.resolve(workflow.adapters!.cmd, bundle);
	assert.equal(adapter.kind, "command");
	return { bundle, adapter: adapter as ResolvedCommandAdapter, snapshotsRoot };
}

function makeFakeLease(overrides: Partial<ResourceSlotLease> = {}): {
	lease: ResourceSlotLease;
	calls: { markChild: Array<[number, number | undefined]>; markUncertain: string[]; release: string[] };
} {
	const calls = {
		markChild: [] as Array<[number, number | undefined]>,
		markUncertain: [] as string[],
		release: [] as string[],
	};
	const lease: ResourceSlotLease = {
		leaseId: "lease-1",
		repoId: "repo-1",
		resourceName: "verifier",
		slotIndex: 0,
		capacity: 1,
		flowId: "flow-1",
		attemptId: "att-1",
		ownerPid: process.pid,
		ownerHost: os.hostname(),
		acquiredAt: new Date().toISOString(),
		...overrides,
		async markChild(pid: number, pgid?: number) {
			calls.markChild.push([pid, pgid]);
			lease.childPid = pid;
			lease.childPgid = pgid ?? pid;
		},
		async markUncertain(reason: string) {
			calls.markUncertain.push(reason);
			lease.uncertain = true;
			lease.reason = reason;
		},
		async release(confirmation) {
			calls.release.push(confirmation);
		},
	};
	return { lease, calls };
}

// ======================================================================================
// ResourceSlotManager tests
// ======================================================================================

describe("E5-05 FileResourceSlotManager", () => {
	test("enforces default capacity 1, named capacity bounds, and rejects invalid inputs", withTmp(async (tmpDir) => {
		const slots = createFileResourceSlotManager({ slotsDir: path.join(tmpDir, "slots") });

		const l1 = await slots.tryAcquire({
			repoId: "repo-a",
			resourceName: "verifier",
			capacity: 1,
			flowId: "f1",
			attemptId: "a1",
		});
		assert.ok(l1);
		assert.equal(l1.slotIndex, 0);
		assert.equal(l1.capacity, 1);

		const l2 = await slots.tryAcquire({
			repoId: "repo-a",
			resourceName: "verifier",
			capacity: 1,
			flowId: "f2",
			attemptId: "a2",
		});
		assert.equal(l2, undefined);

		// A looser caller cannot violate an active capacity-1 lease.
		const l2Looser = await slots.tryAcquire({
			repoId: "repo-a",
			resourceName: "verifier",
			capacity: 2,
			flowId: "f2",
			attemptId: "a2",
		});
		assert.equal(l2Looser, undefined);

		// Different resource name is independent.
		const other = await slots.tryAcquire({
			repoId: "repo-a",
			resourceName: "gpu",
			capacity: 2,
			flowId: "f2",
			attemptId: "a2",
		});
		assert.ok(other);
		const other2 = await slots.tryAcquire({
			repoId: "repo-a",
			resourceName: "gpu",
			capacity: 2,
			flowId: "f3",
			attemptId: "a3",
		});
		assert.ok(other2);
		assert.notEqual(other.slotIndex, other2.slotIndex);
		assert.equal(
			await slots.tryAcquire({ repoId: "repo-a", resourceName: "gpu", capacity: 2, flowId: "f4", attemptId: "a4" }),
			undefined,
		);

		// Duplicate attemptId on same resource is rejected.
		await assert.rejects(
			() => slots.tryAcquire({ repoId: "repo-a", resourceName: "gpu", capacity: 4, flowId: "f2", attemptId: "a2" }),
			/duplicate/i,
		);

		// Invalid names / capacity rejected.
		await assert.rejects(() =>
			slots.tryAcquire({ repoId: "repo-a", resourceName: "../escape", capacity: 1, flowId: "f1", attemptId: "x" }),
		);
		await assert.rejects(() =>
			slots.tryAcquire({ repoId: "repo-a", resourceName: "ok", capacity: 0, flowId: "f1", attemptId: "x" }),
		);
		await assert.rejects(() =>
			slots.tryAcquire({ repoId: "repo-a", resourceName: "ok", capacity: 17, flowId: "f1", attemptId: "x" }),
		);

		await l1.release("never_spawned");
		await l1.release("never_spawned"); // idempotent
		assert.equal((await slots.listLeases("repo-a", "verifier")).length, 0);

		const reacquired = await slots.tryAcquire({
			repoId: "repo-a",
			resourceName: "verifier",
			capacity: 1,
			flowId: "f2",
			attemptId: "a2",
		});
		assert.ok(reacquired);
		await reacquired.release("never_spawned");
		await other.release("never_spawned");
		await other2.release("never_spawned");
	}));

	test("shares durable slots across linked worktrees of the same Git repository", withTmp(async (tmpDir) => {
		const { repoDir, homeDir } = initGitRepo(tmpDir);
		commitFiles(repoDir, homeDir, { "README.md": "hello\n" });
		const worktreeDir = path.join(tmpDir, "repo-wt");
		gitRun(repoDir, homeDir, ["worktree", "add", "-b", "wt-branch", worktreeDir]);

		const repoIdMain = resolveRepoId(repoDir);
		const repoIdWt = resolveRepoId(worktreeDir);
		assert.equal(repoIdMain, repoIdWt);

		const slotsDirMain = resolveRepoSlotsDir(repoDir);
		const slotsDirWt = resolveRepoSlotsDir(worktreeDir);
		assert.equal(slotsDirMain, slotsDirWt);

		const mgrMain = createFileResourceSlotManager(slotsDirMain);
		const mgrWt = createFileResourceSlotManager(slotsDirWt);

		const leaseMain = await mgrMain.tryAcquire({
			repoId: repoIdMain,
			resourceName: "verifier",
			capacity: 1,
			flowId: "f-main",
			attemptId: "att-main",
		});
		assert.ok(leaseMain);

		const blockedWt = await mgrWt.tryAcquire({
			repoId: repoIdWt,
			resourceName: "verifier",
			capacity: 1,
			flowId: "f-wt",
			attemptId: "att-wt",
		});
		assert.equal(blockedWt, undefined);
		assert.equal((await mgrWt.listLeases(repoIdWt, "verifier")).length, 1);

		await leaseMain.release("never_spawned");
		const leaseWt = await mgrWt.tryAcquire({
			repoId: repoIdWt,
			resourceName: "verifier",
			capacity: 1,
			flowId: "f-wt",
			attemptId: "att-wt",
		});
		assert.ok(leaseWt);
		await leaseWt.release("never_spawned");

		// Also verify resolveSlotsRoot respects env override without touching real HOME.
		const envDir = path.join(tmpDir, "env-slots");
		process.env.PI_FACTORY_WORKFLOW_SLOTS_DIR = envDir;
		assert.equal(resolveSlotsRoot(), path.resolve(envDir));
	}));

	test("arbitrates contention across independent processes with zero overlap", withTmp(async (tmpDir) => {
		const slotsDir = path.join(tmpDir, "slots");
		const logFile = path.join(tmpDir, "events.jsonl");
		const workerScript = path.join(tmpDir, "worker.mjs");
		fs.writeFileSync(
			workerScript,
			`
import fs from "node:fs";
import { createFileResourceSlotManager } from ${JSON.stringify(SLOTS_MODULE_URL)};
const [slotsDir, logFile, workerId] = process.argv.slice(2);
const mgr = createFileResourceSlotManager({ slotsDir, pollIntervalMs: 10 });
const lease = await mgr.acquire({
	repoId: "repo-contend",
	resourceName: "verifier",
	capacity: 1,
	flowId: "flow-" + workerId,
	attemptId: "att-" + workerId,
});
fs.appendFileSync(logFile, JSON.stringify({ event: "enter", workerId, pid: process.pid, slot: lease.slotIndex, t: Date.now() }) + "\\n");
await new Promise((r) => setTimeout(r, 80));
fs.appendFileSync(logFile, JSON.stringify({ event: "leave", workerId, pid: process.pid, slot: lease.slotIndex, t: Date.now() }) + "\\n");
await lease.release("never_spawned");
`,
			{ mode: 0o600 },
		);

		// Run directly with pure Node (no _pi-loader.mjs) to also prove slots.ts has zero Pi runtime imports.
		const workers = ["w1", "w2", "w3", "w4"].map((id) =>
			spawn(process.execPath, [workerScript, slotsDir, logFile, id], {
				stdio: ["ignore", "pipe", "pipe"],
				env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: path.join(tmpDir, "home") },
			}),
		);
		const results = await Promise.all(
			workers.map(async (w) => {
				let stderr = "";
				w.stderr?.on("data", (d) => (stderr += d.toString()));
				const exit = await waitForExit(w, 15_000);
				return { ...exit, stderr };
			}),
		);
		for (const r of results) {
			assert.equal(r.code, 0, r.stderr);
		}

		const events = fs
			.readFileSync(logFile, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as { event: "enter" | "leave"; workerId: string });
		assert.equal(events.length, 8);
		let active = 0;
		let maxActive = 0;
		for (const ev of events) {
			if (ev.event === "enter") {
				active += 1;
				maxActive = Math.max(maxActive, active);
			} else {
				active -= 1;
			}
		}
		assert.equal(maxActive, 1, "at most one process may hold the verifier slot at a time");
		assert.equal(active, 0);
	}));

	test("cancels cleanly while waiting on a contended slot without leaking leases", withTmp(async (tmpDir) => {
		const slots = createFileResourceSlotManager({ slotsDir: path.join(tmpDir, "slots"), pollIntervalMs: 10 });
		const holder = await slots.acquire({
			repoId: "repo-cancel",
			resourceName: "verifier",
			capacity: 1,
			flowId: "f-hold",
			attemptId: "a-hold",
		});

		const ac = new AbortController();
		const waiterPromise = slots.acquire({
			repoId: "repo-cancel",
			resourceName: "verifier",
			capacity: 1,
			flowId: "f-wait",
			attemptId: "a-wait",
			signal: ac.signal,
		});
		setTimeout(() => ac.abort(), 40);
		await assert.rejects(() => waiterPromise, (err: Error) => err.name === "AbortError");

		// Original holder is still intact; no stray lease from cancelled waiter.
		const leases = await slots.listLeases("repo-cancel", "verifier");
		assert.equal(leases.length, 1);
		assert.equal(leases[0].leaseId, holder.leaseId);

		await holder.release("never_spawned");
		assert.equal((await slots.listLeases("repo-cancel", "verifier")).length, 0);
	}));

	test("does NOT reclaim slot on manager SIGKILL alone; blocks restart until explicit human reconciliation", withTmp(async (tmpDir) => {
		const slotsDir = path.join(tmpDir, "slots");
		const readyFile = path.join(tmpDir, "ready.json");
		const managerScript = path.join(tmpDir, "manager.mjs");
		const childScript = path.join(tmpDir, "crash-child.mjs");
		fs.writeFileSync(
			childScript,
			`
import { spawn } from "node:child_process";
const gc = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
process.stdout.write(String(gc.pid) + "\\n");
setTimeout(() => {}, 60000);
`,
			{ mode: 0o600 },
		);
		fs.writeFileSync(
			managerScript,
			`
import fs from "node:fs";
import { spawn } from "node:child_process";
import { createFileResourceSlotManager } from ${JSON.stringify(SLOTS_MODULE_URL)};
const [slotsDir, readyFile] = process.argv.slice(2);
const mgr = createFileResourceSlotManager({ slotsDir });
const lease = await mgr.acquire({
	repoId: "repo-crash",
	resourceName: "verifier",
	capacity: 1,
	flowId: "flow-crash",
	attemptId: "att-crash",
});
const child = spawn(process.execPath, [${JSON.stringify(childScript)}], {
	detached: true,
	stdio: ["ignore", "pipe", "pipe"],
});
child.stderr.on("data", (d) => process.stderr.write(d));
child.stdout.once("data", async (chunk) => {
	const gcPid = Number(chunk.toString().trim());
	await lease.markChild(child.pid, child.pid);
	fs.writeFileSync(readyFile, JSON.stringify({
		leaseId: lease.leaseId,
		managerPid: process.pid,
		childPid: child.pid,
		grandchildPid: gcPid,
	}));
});
setTimeout(() => {}, 60000);
`,
			{ mode: 0o600 },
		);

		// Run directly with pure Node (no _pi-loader.mjs) to also prove slots.ts has zero Pi runtime imports.
		const mgrProc = spawn(process.execPath, [managerScript, slotsDir, readyFile], {
			stdio: ["ignore", "ignore", "pipe"],
			env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: path.join(tmpDir, "home") },
		});
		let mgrStderr = "";
		mgrProc.stderr?.on("data", (d) => (mgrStderr += d.toString()));

		let info: { leaseId: string; managerPid: number; childPid: number; grandchildPid: number } | undefined;
		try {
			const readyRaw = await waitForFile(readyFile, 10_000).catch((err) => {
				throw new Error(`${err.message}\nstderr: ${mgrStderr}`);
			});
			info = JSON.parse(readyRaw) as { leaseId: string; managerPid: number; childPid: number; grandchildPid: number };
			assert.equal(isProcessOrGroupAlive(info.childPid, info.childPid), true);
			assert.equal(isProcessOrGroupAlive(info.grandchildPid), true);

			// Crash the manager abruptly with SIGKILL.
			mgrProc.kill("SIGKILL");
			await waitForExit(mgrProc);
			assert.equal(isProcessOrGroupAlive(info.managerPid), false);

			// Restarted manager sees durable lease and MUST refuse to start a second verifier.
			const restarted = createFileResourceSlotManager({ slotsDir });
			const leases = await restarted.listLeases("repo-crash", "verifier");
			assert.equal(leases.length, 1);
			assert.equal(leases[0].leaseId, info.leaseId);
			assert.equal(leases[0].ownerPid, info.managerPid);
			assert.equal(leases[0].childPid, info.childPid);
			assert.equal(leases[0].childPgid, info.childPid);
			assert.equal(await restarted.tryAcquire({
				repoId: "repo-crash",
				resourceName: "verifier",
				capacity: 1,
				flowId: "flow-restart",
				attemptId: "att-restart",
			}), undefined);

			// Kill the child and grandchild — STILL must NOT auto-reclaim without explicit reconciliation!
			killSafe(info.childPid, "SIGKILL", true);
			assert.equal(await waitForDead(info.childPid, info.childPid), true);
			assert.equal(await waitForDead(info.grandchildPid), true);

			assert.equal(await restarted.tryAcquire({
				repoId: "repo-crash",
				resourceName: "verifier",
				capacity: 1,
				flowId: "flow-restart-2",
				attemptId: "att-restart-2",
			}), undefined);

			const leaseId = info.leaseId;
			// Non-human or empty-note reconciliation must be rejected.
			await assert.rejects(() =>
				restarted.reconcileLease({
					leaseId,
					by: "agent" as "human",
					note: "bad",
					at: new Date().toISOString(),
				}),
			);
			await assert.rejects(() =>
				restarted.reconcileLease({
					leaseId,
					by: "human",
					note: "   ",
					at: new Date().toISOString(),
				}),
			);

			// Explicit human reconciliation frees the slot and returns true; second call returns false.
			assert.equal(
				await restarted.reconcileLease({
					leaseId: info.leaseId,
					by: "human",
					note: "confirmed child and grandchild dead via kill -9",
					at: new Date().toISOString(),
				}),
				true,
			);
			assert.equal(
				await restarted.reconcileLease({
					leaseId: info.leaseId,
					by: "human",
					note: "duplicate",
					at: new Date().toISOString(),
				}),
				false,
			);

			const next = await restarted.tryAcquire({
				repoId: "repo-crash",
				resourceName: "verifier",
				capacity: 1,
				flowId: "flow-after",
				attemptId: "att-after",
			});
			assert.ok(next);
			await next.release("never_spawned");
		} finally {
			killSafe(mgrProc.pid ?? 0, "SIGKILL");
			if (info) {
				killSafe(info.childPid, "SIGKILL", true);
				killSafe(info.grandchildPid, "SIGKILL");
			}
		}
	}));

	test("refuses unsafe release on uncertain leases, live children, and fails closed on corrupt slot files", withTmp(async (tmpDir) => {
		const slotsDir = path.join(tmpDir, "slots");
		const slots = createFileResourceSlotManager({ slotsDir });

		// 1. Live child refuses release("child_exited").
		const liveLease = await slots.tryAcquire({
			repoId: "repo-safe",
			resourceName: "verifier",
			capacity: 1,
			flowId: "f1",
			attemptId: "a1",
		});
		assert.ok(liveLease);
		const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
			detached: true,
			stdio: "ignore",
		});
		try {
			await liveLease.markChild(sleeper.pid!, sleeper.pid!);
			await assert.rejects(() => liveLease.release("child_exited"), /alive|still/i);
			assert.equal((await slots.listLeases("repo-safe", "verifier")).length, 1);
		} finally {
			killSafe(sleeper.pid!, "SIGKILL", true);
			await waitForDead(sleeper.pid!, sleeper.pid!);
		}
		await liveLease.release("child_exited");

		// 2. Uncertain lease refuses child_exited and never_spawned until human reconciliation.
		const uncertainLease = await slots.tryAcquire({
			repoId: "repo-safe",
			resourceName: "verifier",
			capacity: 1,
			flowId: "f2",
			attemptId: "a2",
		});
		assert.ok(uncertainLease);
		await uncertainLease.markUncertain("timeout_uncertain");
		await assert.rejects(() => uncertainLease.release("child_exited"), /uncertain/i);
		await assert.rejects(() => uncertainLease.release("never_spawned"), /uncertain/i);
		assert.equal(await slots.reconcileLease({
			leaseId: uncertainLease.leaseId,
			by: "human",
			note: "operator verified safe",
			at: new Date().toISOString(),
		}), true);

		// 3. Corrupted slot file fails closed (blocks acquisition and surfaces as uncertain).
		const tempLease = await slots.tryAcquire({
			repoId: "repo-corrupt",
			resourceName: "verifier",
			capacity: 1,
			flowId: "f3",
			attemptId: "a3",
		});
		assert.ok(tempLease);
		const findSlotFiles = (dir: string): string[] => {
			const out: string[] = [];
			for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
				const full = path.join(dir, entry.name);
				if (entry.isDirectory()) out.push(...findSlotFiles(full));
				else if (/^slot-\d+\.json$/.test(entry.name)) out.push(full);
			}
			return out;
		};
		const [slotFile] = findSlotFiles(slotsDir);
		assert.ok(slotFile);
		fs.writeFileSync(slotFile, "{not valid json", { mode: 0o600 });

		const corruptLeases = await slots.listLeases("repo-corrupt", "verifier");
		assert.equal(corruptLeases.length, 1);
		assert.equal(corruptLeases[0].uncertain, true);
		assert.equal(await slots.tryAcquire({
			repoId: "repo-corrupt",
			resourceName: "verifier",
			capacity: 1,
			flowId: "f4",
			attemptId: "a4",
		}), undefined);
	}));

	test("rejects never_spawned after child registration using durable metadata, even after exit", withTmp(async (tmpDir) => {
		const slotsDir = path.join(tmpDir, "slots");
		const mgr1 = createFileResourceSlotManager({ slotsDir });
		const mgr2 = createFileResourceSlotManager({ slotsDir });

		const lease = await mgr1.tryAcquire({
			repoId: "repo-never-spawned-guard",
			resourceName: "verifier",
			capacity: 1,
			flowId: "flow-1",
			attemptId: "att-1",
		});
		assert.ok(lease);

		const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
			detached: true,
			stdio: "ignore",
		});
		const childPid = child.pid!;
		assert.ok(childPid > 0);
		let childExited = false;
		try {
			await lease.markChild(childPid, childPid);
			assert.equal(isProcessOrGroupAlive(childPid, childPid), true);

			// Second manager cannot acquire while child is registered and alive.
			assert.equal(
				await mgr2.tryAcquire({
					repoId: "repo-never-spawned-guard",
					resourceName: "verifier",
					capacity: 1,
					flowId: "flow-2",
					attemptId: "att-2",
				}),
				undefined,
			);

			// 1. Live child: never_spawned must be rejected and slot must remain intact.
			await assert.rejects(() => lease.release("never_spawned"), /never_spawned|child.*registered/i);
			let active = await mgr2.listLeases("repo-never-spawned-guard", "verifier");
			assert.equal(active.length, 1);
			assert.equal(active[0].leaseId, lease.leaseId);
			assert.equal(active[0].childPid, childPid);
			assert.equal(active[0].childPgid, childPid);
			assert.equal(
				await mgr2.tryAcquire({
					repoId: "repo-never-spawned-guard",
					resourceName: "verifier",
					capacity: 1,
					flowId: "flow-2",
					attemptId: "att-2",
				}),
				undefined,
			);

			// 2. Caller clearing mutable handle fields must not bypass the durable metadata check.
			const mutable = lease as { childPid?: number; childPgid?: number };
			delete mutable.childPid;
			delete mutable.childPgid;
			await assert.rejects(() => lease.release("never_spawned"), /never_spawned|child.*registered/i);
			active = await mgr2.listLeases("repo-never-spawned-guard", "verifier");
			assert.equal(active.length, 1);
			assert.equal(active[0].childPid, childPid);
			assert.equal(active[0].childPgid, childPid);
			assert.equal(
				await mgr2.tryAcquire({
					repoId: "repo-never-spawned-guard",
					resourceName: "verifier",
					capacity: 1,
					flowId: "flow-2",
					attemptId: "att-2",
				}),
				undefined,
			);

			// 3. After confirmed exit, never_spawned must STILL be rejected; slot remains held.
			killSafe(childPid, "SIGKILL", true);
			await waitForExit(child);
			assert.equal(await waitForDead(childPid, childPid), true);
			childExited = true;

			await assert.rejects(() => lease.release("never_spawned"), /never_spawned|child.*registered/i);
			active = await mgr2.listLeases("repo-never-spawned-guard", "verifier");
			assert.equal(active.length, 1);
			assert.equal(active[0].leaseId, lease.leaseId);
			assert.equal(
				await mgr2.tryAcquire({
					repoId: "repo-never-spawned-guard",
					resourceName: "verifier",
					capacity: 1,
					flowId: "flow-2",
					attemptId: "att-2",
				}),
				undefined,
			);

			// 4. Correct confirmed release succeeds after exit, and only then can mgr2 acquire.
			await lease.release("child_exited");
			assert.equal((await mgr2.listLeases("repo-never-spawned-guard", "verifier")).length, 0);

			const nextLease = await mgr2.tryAcquire({
				repoId: "repo-never-spawned-guard",
				resourceName: "verifier",
				capacity: 1,
				flowId: "flow-2",
				attemptId: "att-2",
			});
			assert.ok(nextLease);
			// True no-spawn release stays idempotent.
			await nextLease.release("never_spawned");
			await nextLease.release("never_spawned");
			assert.equal((await mgr2.listLeases("repo-never-spawned-guard", "verifier")).length, 0);
		} finally {
			if (!childExited) {
				killSafe(childPid, "SIGKILL", true);
				await waitForExit(child).catch(() => {});
				await waitForDead(childPid, childPid);
			}
		}

		// 5. Partial durable metadata (only childPid or only childPgid) also blocks never_spawned.
		const findSlotFile = (dir: string): string => {
			for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
				const full = path.join(dir, entry.name);
				if (entry.isDirectory()) {
					try {
						return findSlotFile(full);
					} catch {
						// keep searching
					}
				} else if (/^slot-\d+\.json$/.test(entry.name)) {
					return full;
				}
			}
			throw new Error("slot file not found");
		};
		for (const field of ["childPid", "childPgid"] as const) {
			const partialLease = await mgr1.tryAcquire({
				repoId: "repo-never-spawned-guard",
				resourceName: "verifier",
				capacity: 1,
				flowId: `flow-partial-${field}`,
				attemptId: `att-partial-${field}`,
			});
			assert.ok(partialLease);
			const slotFile = findSlotFile(slotsDir);
			const record = JSON.parse(fs.readFileSync(slotFile, "utf8")) as Record<string, unknown>;
			// Use the already-confirmed-dead childPid to avoid colliding with any live PID.
			record[field] = childPid;
			fs.writeFileSync(slotFile, JSON.stringify(record), { mode: 0o600 });

			await assert.rejects(() => partialLease.release("never_spawned"), /never_spawned|child.*registered/i);
			assert.equal((await mgr2.listLeases("repo-never-spawned-guard", "verifier")).length, 1);
			await partialLease.release("child_exited");
			assert.equal((await mgr2.listLeases("repo-never-spawned-guard", "verifier")).length, 0);
		}
	}));
});

// ======================================================================================
// CommandAdapterRunner tests
// ======================================================================================

describe("E5-05 CommandAdapterRunner", () => {
	test("runs approved snapshot script with real ArtifactStore, minimal env, private cwd, and literal argv", withTmp(async (tmpDir) => {
		const { repoDir, homeDir } = initGitRepo(tmpDir);
		const literalArgs = ["$(echo PWNED)", "$SECRET_TOKEN", "; touch should-not-exist", "plain-arg"];
		const script = `
import fs from "node:fs";
import path from "node:path";

const manifest = JSON.parse(fs.readFileSync(process.env.PI_FACTORY_INPUT_MANIFEST, "utf8"));
const seed = JSON.parse(fs.readFileSync(manifest.inputs.seed.path, "utf8"));
const outDir = process.env.PI_FACTORY_OUTPUT_DIR;
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, "result.json"), JSON.stringify({
	argv: process.argv.slice(2),
	cwd: process.cwd(),
	home: process.env.HOME,
	tmpdir: process.env.TMPDIR,
	secret: process.env.SECRET_TOKEN ?? null,
	nodeOptions: process.env.NODE_OPTIONS ?? null,
	childFlag: process.env.PI_FACTORY_CHILD,
	seed,
	shouldNotExist: fs.existsSync(path.join(process.cwd(), "should-not-exist")),
}));
fs.writeFileSync(path.join(outDir, "verdict.json"), JSON.stringify({
	v: 1,
	status: "pass",
	summary: "command ok",
}));
fs.writeFileSync(process.env.PI_FACTORY_OUTPUT_MANIFEST, JSON.stringify({
	result: "out/result.json",
	verdict: "out/verdict.json",
}));
`;
		const workflow = makeSimpleWorkflow({ args: literalArgs });
		const { bundle, adapter } = await prepareBundle(tmpDir, repoDir, homeDir, workflow, {
			"scripts/cmd.mjs": script,
		});

		const flowId = "flow-cmd-happy";
		const store = createFileArtifactStore({
			flowId,
			rootDir: path.join(tmpDir, "artifacts"),
			maxArtifactBytes: 64 * 1024,
		});
		const seeded = await store.publishArtifact({
			port: "seed",
			kind: "x-data",
			id: "seed-1",
			data: canonicalJson({ n: 42 }),
			artifactTypes: workflow.artifacts,
		});
		assert.equal(seeded.ok, true);

		const attemptDir = path.join(tmpDir, "attempts", "att-1");
		const { lease, calls } = makeFakeLease();

		// Set sensitive inherited env vars to prove they are scrubbed.
		const prevSecret = process.env.SECRET_TOKEN;
		const prevNodeOpts = process.env.NODE_OPTIONS;
		process.env.SECRET_TOKEN = "super-secret-value";
		process.env.NODE_OPTIONS = "--version";
		let res;
		try {
			const runner = createCommandAdapterRunner({ repoRoot: repoDir });
			res = await runner.run({
				identity: {
					flowId,
					nodeKey: "run_cmd",
					attemptNumber: 1,
					attemptId: "att-1",
					inputDigest: "b".repeat(64),
					bundleSha256: bundle.manifest.bundleSha256,
					policySha256: bundle.manifest.policySha256,
					receiptDigest: RECEIPT_DIGEST,
				},
				adapter,
				bundle,
				artifacts: store,
				inputs: { seed: seeded.handle },
				lease,
				attemptDir,
			});
		} finally {
			if (prevSecret === undefined) delete process.env.SECRET_TOKEN;
			else process.env.SECRET_TOKEN = prevSecret;
			if (prevNodeOpts === undefined) delete process.env.NODE_OPTIONS;
			else process.env.NODE_OPTIONS = prevNodeOpts;
		}

		assert.equal(res.status, "done", res.status === "failed" ? `${res.code}: ${res.error}` : JSON.stringify(res));
		assert.equal(res.exitCode, 0);
		assert.equal(res.verdicts.verdict.status, "pass");

		// Runner called markChild and did NOT release the lease (scheduler owns release).
		assert.equal(calls.markChild.length, 1);
		assert.equal(calls.markChild[0][0], calls.markChild[0][1]);
		assert.equal(calls.release.length, 0);
		assert.equal(calls.markUncertain.length, 0);

		const outRead = await store.readVerifiedBytes(res.outputs.result, "x-data", { expectedFlowId: flowId });
		assert.equal(outRead.ok, true);
		const payload = JSON.parse(new TextDecoder().decode(outRead.bytes)) as {
			argv: string[];
			cwd: string;
			home: string;
			tmpdir: string;
			secret: string | null;
			nodeOptions: string | null;
			childFlag: string;
			seed: { n: number };
			shouldNotExist: boolean;
		};
		assert.deepEqual(payload.argv, literalArgs);
		assert.equal(payload.cwd, attemptDir);
		assert.equal(payload.home, path.join(attemptDir, "tmp"));
		assert.equal(payload.tmpdir, path.join(attemptDir, "tmp"));
		assert.equal(payload.secret, null);
		assert.equal(payload.nodeOptions, null);
		assert.equal(payload.childFlag, "1");
		assert.deepEqual(payload.seed, { n: 42 });
		assert.equal(payload.shouldNotExist, false);
		assert.equal(fs.lstatSync(attemptDir).mode & 0o077, 0);
	}));

	test("distinguishes clean smoke rejection (exit 0 and rejectExitCodes) from execution failures", withTmp(async (tmpDir) => {
		const { repoDir, homeDir } = initGitRepo(tmpDir);
		const script = `
import fs from "node:fs";
import path from "node:path";
const mode = process.argv[2];
const outDir = process.env.PI_FACTORY_OUTPUT_DIR;
fs.mkdirSync(outDir, { recursive: true });
if (mode === "reject0" || mode === "reject2") {
	fs.writeFileSync(path.join(outDir, "verdict.json"), JSON.stringify({
		v: 1, status: "reject", summary: "smoke failed threshold", code: "LOW_SCORE",
	}));
	fs.writeFileSync(process.env.PI_FACTORY_OUTPUT_MANIFEST, JSON.stringify({ verdict: "out/verdict.json" }));
	process.exit(mode === "reject2" ? 2 : 0);
}
if (mode === "reject_no_verdict") {
	process.exit(2);
}
if (mode === "reject_pass_verdict") {
	fs.writeFileSync(path.join(outDir, "verdict.json"), JSON.stringify({
		v: 1, status: "pass", summary: "inconsistent exit 2",
	}));
	fs.writeFileSync(process.env.PI_FACTORY_OUTPUT_MANIFEST, JSON.stringify({ verdict: "out/verdict.json" }));
	process.exit(2);
}
if (mode === "crash") {
	fs.writeFileSync(path.join(outDir, "verdict.json"), JSON.stringify({
		v: 1, status: "reject", summary: "should not be collected",
	}));
	fs.writeFileSync(process.env.PI_FACTORY_OUTPUT_MANIFEST, JSON.stringify({ verdict: "out/verdict.json" }));
	process.exit(1);
}
if (mode === "escape") {
	fs.writeFileSync(process.env.PI_FACTORY_OUTPUT_MANIFEST, JSON.stringify({ verdict: "../outside.json" }));
	process.exit(0);
}
`;
		const runMode = async (mode: string) => {
			const wf = makeSimpleWorkflow({
				id: `wf-${mode}`,
				args: [mode],
				inputs: {},
				outputs: { verdict: "VerdictRef" },
				rejectExitCodes: [2],
			});
			const sub = path.join(tmpDir, mode);
			fs.mkdirSync(sub, { recursive: true, mode: 0o700 });
			const { bundle, adapter } = await prepareBundle(sub, repoDir, homeDir, wf, { "scripts/cmd.mjs": script });
			const store = createFileArtifactStore({ flowId: `f-${mode}`, rootDir: path.join(sub, "artifacts"), maxArtifactBytes: 64 * 1024 });
			const runner = createCommandAdapterRunner({ repoRoot: repoDir });
			return runner.run({
				identity: {
					flowId: `f-${mode}`,
					nodeKey: "run_cmd",
					attemptNumber: 1,
					attemptId: `att-${mode}`,
					inputDigest: "c".repeat(64),
					bundleSha256: bundle.manifest.bundleSha256,
					policySha256: bundle.manifest.policySha256,
				},
				adapter,
				bundle,
				artifacts: store,
				inputs: {},
				attemptDir: path.join(sub, "attempt"),
			});
		};

		const r0 = await runMode("reject0");
		assert.equal(r0.status, "rejected");
		assert.equal(r0.exitCode, 0);
		assert.equal(r0.verdicts.verdict.status, "reject");

		const r2 = await runMode("reject2");
		assert.equal(r2.status, "rejected");
		assert.equal(r2.exitCode, 2);
		assert.equal(r2.verdicts.verdict.code, "LOW_SCORE");

		const rNoVerdict = await runMode("reject_no_verdict");
		assert.equal(rNoVerdict.status, "failed");

		const rPassOnRejectCode = await runMode("reject_pass_verdict");
		assert.equal(rPassOnRejectCode.status, "failed");
		assert.equal(rPassOnRejectCode.code, "invalid_verdict");

		const rCrash = await runMode("crash");
		assert.equal(rCrash.status, "failed");
		assert.equal(rCrash.exitCode, 1);

		const rEscape = await runMode("escape");
		assert.equal(rEscape.status, "failed");
		assert.equal(rEscape.code, "path_escape");
	}));

	test("refuses to spawn on tampered snapshot, unsafe executable, or pre-spawn cancellation", withTmp(async (tmpDir) => {
		const { repoDir, homeDir } = initGitRepo(tmpDir);
		const marker = path.join(tmpDir, "spawned-marker");
		const script = `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(marker)}, "ran");`;
		const wf = makeSimpleWorkflow({ inputs: {}, outputs: {} });
		const { bundle, adapter } = await prepareBundle(tmpDir, repoDir, homeDir, wf, { "scripts/cmd.mjs": script });
		const store = createFileArtifactStore({ flowId: "f-tamper", rootDir: path.join(tmpDir, "artifacts"), maxArtifactBytes: 64 * 1024 });
		const runner = createCommandAdapterRunner({ repoRoot: repoDir });

		// 1. Pre-spawn cancellation.
		const ac = new AbortController();
		ac.abort();
		const cancelRes = await runner.run({
			identity: {
				flowId: "f-tamper",
				nodeKey: "run_cmd",
				attemptNumber: 1,
				attemptId: "att-cancel",
				inputDigest: "d".repeat(64),
				bundleSha256: bundle.manifest.bundleSha256,
				policySha256: bundle.manifest.policySha256,
			},
			adapter,
			bundle,
			artifacts: store,
			inputs: {},
			signal: ac.signal,
			attemptDir: path.join(tmpDir, "attempt-1"),
		});
		assert.equal(cancelRes.status, "failed");
		assert.equal(cancelRes.code, "cancelled");
		assert.equal(fs.existsSync(marker), false);

		// 2. Executable inside snapshotDir refused.
		const badExeAdapter: ResolvedCommandAdapter = {
			...adapter,
			executablePath: path.join(bundle.snapshotDir, "scripts", "cmd.mjs"),
		};
		const badExeRes = await runner.run({
			identity: {
				flowId: "f-tamper",
				nodeKey: "run_cmd",
				attemptNumber: 1,
				attemptId: "att-badexe",
				inputDigest: "e".repeat(64),
				bundleSha256: bundle.manifest.bundleSha256,
				policySha256: bundle.manifest.policySha256,
			},
			adapter: badExeAdapter,
			bundle,
			artifacts: store,
			inputs: {},
			attemptDir: path.join(tmpDir, "attempt-2"),
		});
		assert.equal(badExeRes.status, "failed");
		assert.equal(badExeRes.code, "unsafe_path");
		assert.equal(fs.existsSync(marker), false);

		// 3. Tampered snapshot file refused before spawn.
		const snapScript = path.join(bundle.snapshotDir, "scripts", "cmd.mjs");
		fs.chmodSync(snapScript, 0o600);
		fs.writeFileSync(snapScript, script + "\n// tampered\n", { mode: 0o600 });
		const tamperRes = await runner.run({
			identity: {
				flowId: "f-tamper",
				nodeKey: "run_cmd",
				attemptNumber: 1,
				attemptId: "att-tamper",
				inputDigest: "f".repeat(64),
				bundleSha256: bundle.manifest.bundleSha256,
				policySha256: bundle.manifest.policySha256,
			},
			adapter,
			bundle,
			artifacts: store,
			inputs: {},
			attemptDir: path.join(tmpDir, "attempt-3"),
		});
		assert.equal(tamperRes.status, "failed");
		assert.equal(tamperRes.code, "bundle_tampered");
		assert.equal(fs.existsSync(marker), false);
	}));

	test("enforces bounded stdio and tears down offending process group", withTmp(async (tmpDir) => {
		const { repoDir, homeDir } = initGitRepo(tmpDir);
		const script = `
const chunk = Buffer.alloc(4096, 65);
for (let i = 0; i < 64; i++) process.stdout.write(chunk);
setTimeout(() => {}, 10000);
`;
		const wf = makeSimpleWorkflow({ inputs: {}, outputs: {}, timeoutMs: 5_000 });
		const { bundle, adapter } = await prepareBundle(
			tmpDir,
			repoDir,
			homeDir,
			wf,
			{ "scripts/cmd.mjs": script },
			{ limits: { maxStdioBytes: 8 * 1024 } },
		);
		const store = createFileArtifactStore({ flowId: "f-stdio", rootDir: path.join(tmpDir, "artifacts"), maxArtifactBytes: 64 * 1024 });
		const runner = createCommandAdapterRunner({ repoRoot: repoDir, killGraceMs: 100, killConfirmMs: 1_000 });
		const { lease, calls } = makeFakeLease();
		const res = await runner.run({
			identity: {
				flowId: "f-stdio",
				nodeKey: "run_cmd",
				attemptNumber: 1,
				attemptId: "att-stdio",
				inputDigest: "1".repeat(64),
				bundleSha256: bundle.manifest.bundleSha256,
				policySha256: bundle.manifest.policySha256,
			},
			adapter,
			bundle,
			artifacts: store,
			inputs: {},
			lease,
			attemptDir: path.join(tmpDir, "attempt"),
		});
		assert.equal(res.status, "failed");
		assert.equal(res.code, "stdio_limit_exceeded");
		assert.equal(calls.markChild.length, 1);
		assert.equal(await waitForDead(calls.markChild[0][0], calls.markChild[0][1]), true);
	}));

	test("tears down child + grandchild on timeout (escalating past SIGTERM) and reports timeout_uncertain", withTmp(async (tmpDir) => {
		const { repoDir, homeDir } = initGitRepo(tmpDir);
		const pidsFile = path.join(tmpDir, "pids.json");
		const script = `
import fs from "node:fs";
import { spawn } from "node:child_process";
// Ignore SIGTERM so teardown must escalate to SIGKILL.
process.on("SIGTERM", () => {});
const gc = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setTimeout(() => {}, 60000);"], {
	stdio: ["ignore", "pipe", "pipe"],
});
fs.writeFileSync(${JSON.stringify(pidsFile)}, JSON.stringify({ parentPid: process.pid, grandchildPid: gc.pid }));
setTimeout(() => {}, 60000);
`;
		const wf = makeSimpleWorkflow({ inputs: {}, outputs: { verdict: "VerdictRef" }, timeoutMs: 250 });
		const { bundle, adapter } = await prepareBundle(tmpDir, repoDir, homeDir, wf, { "scripts/cmd.mjs": script });
		const store = createFileArtifactStore({ flowId: "f-timeout", rootDir: path.join(tmpDir, "artifacts"), maxArtifactBytes: 64 * 1024 });
		const runner = createCommandAdapterRunner({ repoRoot: repoDir, killGraceMs: 100, killConfirmMs: 1_500 });
		const { lease } = makeFakeLease();

		const res = await runner.run({
			identity: {
				flowId: "f-timeout",
				nodeKey: "run_cmd",
				attemptNumber: 1,
				attemptId: "att-timeout",
				inputDigest: "2".repeat(64),
				bundleSha256: bundle.manifest.bundleSha256,
				policySha256: bundle.manifest.policySha256,
			},
			adapter,
			bundle,
			artifacts: store,
			inputs: {},
			lease,
			attemptDir: path.join(tmpDir, "attempt"),
		});
		assert.equal(res.status, "needs_you");
		assert.equal(res.code, "timeout_uncertain");
		assert.equal(res.uncertainEffect, true);

		const pids = JSON.parse(fs.readFileSync(pidsFile, "utf8")) as { parentPid: number; grandchildPid: number };
		assert.equal(await waitForDead(pids.parentPid, pids.parentPid), true);
		assert.equal(await waitForDead(pids.grandchildPid), true);
	}));

	test("tears down child + grandchild on abort and reports abort_uncertain", withTmp(async (tmpDir) => {
		const { repoDir, homeDir } = initGitRepo(tmpDir);
		const pidsFile = path.join(tmpDir, "pids.json");
		const script = `
import fs from "node:fs";
import { spawn } from "node:child_process";
const gc = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000);"], {
	stdio: ["ignore", "pipe", "pipe"],
});
fs.writeFileSync(${JSON.stringify(pidsFile)}, JSON.stringify({ parentPid: process.pid, grandchildPid: gc.pid }));
setTimeout(() => {}, 60000);
`;
		const wf = makeSimpleWorkflow({ inputs: {}, outputs: {}, timeoutMs: 10_000 });
		const { bundle, adapter } = await prepareBundle(tmpDir, repoDir, homeDir, wf, { "scripts/cmd.mjs": script });
		const store = createFileArtifactStore({ flowId: "f-abort", rootDir: path.join(tmpDir, "artifacts"), maxArtifactBytes: 64 * 1024 });
		const runner = createCommandAdapterRunner({ repoRoot: repoDir, killGraceMs: 100, killConfirmMs: 1_500 });
		const ac = new AbortController();

		const runPromise = runner.run({
			identity: {
				flowId: "f-abort",
				nodeKey: "run_cmd",
				attemptNumber: 1,
				attemptId: "att-abort",
				inputDigest: "3".repeat(64),
				bundleSha256: bundle.manifest.bundleSha256,
				policySha256: bundle.manifest.policySha256,
			},
			adapter,
			bundle,
			artifacts: store,
			inputs: {},
			signal: ac.signal,
			attemptDir: path.join(tmpDir, "attempt"),
		});
		const pids = JSON.parse(await waitForFile(pidsFile, 5_000)) as { parentPid: number; grandchildPid: number };
		ac.abort();

		const res = await runPromise;
		assert.equal(res.status, "needs_you");
		assert.equal(res.code, "abort_uncertain");
		assert.equal(res.uncertainEffect, true);
		assert.equal(await waitForDead(pids.parentPid, pids.parentPid), true);
		assert.equal(await waitForDead(pids.grandchildPid), true);
	}));

	test("detects surviving grandchild after parent exit, refuses output collection, cleans up, and reports orphan_child", withTmp(async (tmpDir) => {
		const { repoDir, homeDir } = initGitRepo(tmpDir);
		const pidsFile = path.join(tmpDir, "gc.json");
		const script = `
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
// Grandchild inherits stdout/stderr and stays alive after parent exits 0!
const gc = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000);"], {
	stdio: "inherit",
});
fs.writeFileSync(${JSON.stringify(pidsFile)}, JSON.stringify({ parentPid: process.pid, grandchildPid: gc.pid }));
const outDir = process.env.PI_FACTORY_OUTPUT_DIR;
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, "verdict.json"), JSON.stringify({ v: 1, status: "pass", summary: "unsafe" }));
fs.writeFileSync(process.env.PI_FACTORY_OUTPUT_MANIFEST, JSON.stringify({ verdict: "out/verdict.json" }));
gc.unref();
process.exit(0);
`;
		const wf = makeSimpleWorkflow({ inputs: {}, outputs: { verdict: "VerdictRef" }, timeoutMs: 10_000 });
		const { bundle, adapter } = await prepareBundle(tmpDir, repoDir, homeDir, wf, { "scripts/cmd.mjs": script });
		const store = createFileArtifactStore({ flowId: "f-orphan", rootDir: path.join(tmpDir, "artifacts"), maxArtifactBytes: 64 * 1024 });
		const runner = createCommandAdapterRunner({
			repoRoot: repoDir,
			orphanGraceMs: 100,
			killGraceMs: 100,
			killConfirmMs: 1_500,
		});

		const res = await runner.run({
			identity: {
				flowId: "f-orphan",
				nodeKey: "run_cmd",
				attemptNumber: 1,
				attemptId: "att-orphan",
				inputDigest: "4".repeat(64),
				bundleSha256: bundle.manifest.bundleSha256,
				policySha256: bundle.manifest.policySha256,
			},
			adapter,
			bundle,
			artifacts: store,
			inputs: {},
			attemptDir: path.join(tmpDir, "attempt"),
		});
		assert.equal(res.status, "needs_you");
		assert.equal(res.code, "orphan_child");
		assert.equal(res.uncertainEffect, true);

		const pids = JSON.parse(fs.readFileSync(pidsFile, "utf8")) as { parentPid: number; grandchildPid: number };
		assert.equal(await waitForDead(pids.parentPid, pids.parentPid), true);
		assert.equal(await waitForDead(pids.grandchildPid), true);
	}));

	test("integrates with WorkflowScheduler: serializes two verifiers on one slot and skips verifier on smoke rejection", withTmp(async (tmpDir) => {
		const { repoDir, homeDir } = initGitRepo(tmpDir);
		const verifyLog = path.join(tmpDir, "verify-events.jsonl");
		const verifierCountFile = path.join(tmpDir, "verifier-count.txt");
		fs.writeFileSync(verifierCountFile, "0");

		const smokeScript = `
import fs from "node:fs";
import path from "node:path";
const manifest = JSON.parse(fs.readFileSync(process.env.PI_FACTORY_INPUT_MANIFEST, "utf8"));
const input = JSON.parse(fs.readFileSync(manifest.inputs.cand.path, "utf8"));
const outDir = process.env.PI_FACTORY_OUTPUT_DIR;
fs.mkdirSync(outDir, { recursive: true });
const verdict = input.pass
	? { v: 1, status: "pass", summary: "smoke passed" }
	: { v: 1, status: "reject", summary: "smoke rejected" };
fs.writeFileSync(path.join(outDir, "verdict.json"), JSON.stringify(verdict));
fs.writeFileSync(process.env.PI_FACTORY_OUTPUT_MANIFEST, JSON.stringify({ verdict: "out/verdict.json" }));
`;
		const verifyScript = `
import fs from "node:fs";
import path from "node:path";
const tag = process.argv[2];
fs.appendFileSync(${JSON.stringify(verifyLog)}, JSON.stringify({ event: "enter", tag, t: Date.now() }) + "\\n");
const prev = Number(fs.readFileSync(${JSON.stringify(verifierCountFile)}, "utf8"));
fs.writeFileSync(${JSON.stringify(verifierCountFile)}, String(prev + 1));
await new Promise((r) => setTimeout(r, 80));
fs.appendFileSync(${JSON.stringify(verifyLog)}, JSON.stringify({ event: "leave", tag, t: Date.now() }) + "\\n");
const outDir = process.env.PI_FACTORY_OUTPUT_DIR;
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, "verdict.json"), JSON.stringify({ v: 1, status: "pass", summary: "verified " + tag }));
fs.writeFileSync(process.env.PI_FACTORY_OUTPUT_MANIFEST, JSON.stringify({ verdict: "out/verdict.json" }));
`;
		const wf: WorkflowSpec = {
			version: 1,
			id: "wf-sched-e5-05",
			label: "wf-sched-e5-05",
			isolation: "read_research",
			maxConcurrency: 3,
			inputs: { cand_a: "x-cand", cand_b: "x-cand", cand_c: "x-cand" },
			outputs: { va: "VerdictRef", vb: "VerdictRef", vc_smoke: "VerdictRef" },
			artifacts: { "x-cand": { maxBytes: 4096, format: "json" } },
			adapters: {
				smoke: {
					id: "smoke",
					kind: "command",
					script: "scripts/smoke.mjs",
					inputs: { cand: "x-cand" },
					outputs: { verdict: "VerdictRef" },
					timeoutMs: 5_000,
					maxOutputBytes: 4096,
					replayPolicy: "never",
				},
				verify_a: {
					id: "verify_a",
					kind: "command",
					script: "scripts/verify.mjs",
					args: ["A"],
					inputs: { cand: "x-cand" },
					outputs: { verdict: "VerdictRef" },
					resource: "verifier",
					timeoutMs: 5_000,
					maxOutputBytes: 4096,
					replayPolicy: "never",
				},
				verify_b: {
					id: "verify_b",
					kind: "command",
					script: "scripts/verify.mjs",
					args: ["B"],
					inputs: { cand: "x-cand" },
					outputs: { verdict: "VerdictRef" },
					resource: "verifier",
					timeoutMs: 5_000,
					maxOutputBytes: 4096,
					replayPolicy: "never",
				},
				verify_c: {
					id: "verify_c",
					kind: "command",
					script: "scripts/verify.mjs",
					args: ["C"],
					inputs: { cand: "x-cand" },
					outputs: { verdict: "VerdictRef" },
					resource: "verifier",
					timeoutMs: 5_000,
					maxOutputBytes: 4096,
					replayPolicy: "never",
				},
			},
			nodes: [
				{ id: "smoke_a", kind: "gate", via: "cmd", adapter: "smoke", inputs: { cand: "x-cand" }, outputs: { verdict: "VerdictRef" } },
				{ id: "smoke_b", kind: "gate", via: "cmd", adapter: "smoke", inputs: { cand: "x-cand" }, outputs: { verdict: "VerdictRef" } },
				{ id: "smoke_c", kind: "gate", via: "cmd", adapter: "smoke", inputs: { cand: "x-cand" }, outputs: { verdict: "VerdictRef" } },
				{ id: "ver_a", kind: "gate", via: "cmd", adapter: "verify_a", inputs: { cand: "x-cand" }, outputs: { verdict: "VerdictRef" } },
				{ id: "ver_b", kind: "gate", via: "cmd", adapter: "verify_b", inputs: { cand: "x-cand" }, outputs: { verdict: "VerdictRef" } },
				{ id: "ver_c", kind: "gate", via: "cmd", adapter: "verify_c", inputs: { cand: "x-cand" }, outputs: { verdict: "VerdictRef" } },
			],
			edges: [
				["$in.cand_a", "smoke_a.cand"],
				["$in.cand_b", "smoke_b.cand"],
				["$in.cand_c", "smoke_c.cand"],
				["$in.cand_a", "ver_a.cand"],
				["$in.cand_b", "ver_b.cand"],
				["$in.cand_c", "ver_c.cand"],
				["smoke_a.verdict", "ver_a.cand", { when: "verdict_pass" }],
				["smoke_b.verdict", "ver_b.cand", { when: "verdict_pass" }],
				["smoke_c.verdict", "ver_c.cand", { when: "verdict_pass" }],
				["ver_a.verdict", "$out.va"],
				["ver_b.verdict", "$out.vb"],
				["smoke_c.verdict", "$out.vc_smoke"],
			],
		};

		// Remove duplicate edges on ver_*.cand by adding a smoke_v input port? Better: declare gate input on verify nodes:
		wf.adapters!.verify_a.inputs = { cand: "x-cand", smoke: "VerdictRef" };
		wf.adapters!.verify_b.inputs = { cand: "x-cand", smoke: "VerdictRef" };
		wf.adapters!.verify_c.inputs = { cand: "x-cand", smoke: "VerdictRef" };
		for (const n of wf.nodes) {
			if (n.id.startsWith("ver_")) n.inputs = { cand: "x-cand", smoke: "VerdictRef" };
		}
		wf.edges = [
			["$in.cand_a", "smoke_a.cand"],
			["$in.cand_b", "smoke_b.cand"],
			["$in.cand_c", "smoke_c.cand"],
			["$in.cand_a", "ver_a.cand"],
			["$in.cand_b", "ver_b.cand"],
			["$in.cand_c", "ver_c.cand"],
			["smoke_a.verdict", "ver_a.smoke", { when: "verdict_pass" }],
			["smoke_b.verdict", "ver_b.smoke", { when: "verdict_pass" }],
			["smoke_c.verdict", "ver_c.smoke", { when: "verdict_pass" }],
			["ver_a.verdict", "$out.va"],
			["ver_b.verdict", "$out.vb"],
			["smoke_c.verdict", "$out.vc_smoke"],
		];

		commitFiles(repoDir, homeDir, {
			"scripts/smoke.mjs": smokeScript,
			"scripts/verify.mjs": verifyScript,
			[`.factory/workflows/${wf.id}.json`]: JSON.stringify(wf, null, 2),
		});
		const policy = createDefaultLocalPolicy({
			allowNodeRuntime: true,
			resources: { verifier: 1 },
			limits: { maxConcurrency: 4, maxTotalExpansions: 32, maxDepth: 4, maxArtifactBytes: 64 * 1024 },
		});
		const bundle = await buildExecutionBundle({
			repoRoot: repoDir,
			workflowId: wf.id,
			policy,
			snapshotsRoot: path.join(tmpDir, "snapshots"),
		});
		const flowId = "flow-sched-05";
		const store = createFileArtifactStore({ flowId, rootDir: path.join(tmpDir, "artifacts"), maxArtifactBytes: 64 * 1024 });
		const ca = await store.publishArtifact({ port: "cand_a", kind: "x-cand", id: "ca", data: canonicalJson({ pass: true }), artifactTypes: wf.artifacts });
		const cb = await store.publishArtifact({ port: "cand_b", kind: "x-cand", id: "cb", data: canonicalJson({ pass: true }), artifactTypes: wf.artifacts });
		const cc = await store.publishArtifact({ port: "cand_c", kind: "x-cand", id: "cc", data: canonicalJson({ pass: false }), artifactTypes: wf.artifacts });
		assert.equal(ca.ok, true);
		assert.equal(cb.ok, true);
		assert.equal(cc.ok, true);
		const inputs = { cand_a: ca.handle, cand_b: cb.handle, cand_c: cc.handle };

		const cp = createWorkflowCheckpoint({
			flowId,
			bundle,
			receiptDigest: RECEIPT_DIGEST,
			inputHashes: computeInputHashes(inputs),
			maxConcurrency: 3,
		});
		const slots = createFileResourceSlotManager({ slotsDir: resolveRepoSlotsDir(repoDir), pollIntervalMs: 10 });
		const scheduler = new WorkflowScheduler({
			maxConcurrency: 3,
			maxTotalExpansions: 32,
			maxDepth: 4,
			bundle,
			artifacts: store,
			attempts: new CheckpointAttemptLedger({ checkpoint: cp }),
			slots,
			cancellation: createCancellationHandle(),
			commandRunner: createCommandAdapterRunner({ repoRoot: repoDir }),
		});

		const run = await scheduler.run({ flowId, checkpoint: cp, inputs, receiptDigest: RECEIPT_DIGEST });
		assert.equal(run.status, "completed", run.error ?? JSON.stringify(run.issues));
		assert.equal(run.checkpoint.nodes.ver_c.status, "skipped");
		assert.equal(Number(fs.readFileSync(verifierCountFile, "utf8")), 2);

		const events = fs.readFileSync(verifyLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { event: string; tag: string });
		let active = 0;
		let maxActive = 0;
		for (const ev of events) {
			active += ev.event === "enter" ? 1 : -1;
			maxActive = Math.max(maxActive, active);
		}
		assert.equal(maxActive, 1);
		assert.equal((await slots.listLeases(bundle.manifest.repoId)).length, 0);
	}));
});
