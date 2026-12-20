import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { FlowManager } from "../extensions/pi-factory/v2/flow/index.ts";
import { sha256Hex, type FlowCheckpoint, type SubGraphSpec, type WorkflowSpec } from "../extensions/pi-factory/v2/types.ts";
import {
	WorkflowManager,
	WorkflowManagerError,
	createAgentAdapterRunner,
	createCommandAdapterRunner,
	createDefaultLocalPolicy,
	createFileResourceSlotManager,
	createTrustStore,
	isProcessOrGroupAlive,
	resolveRepoId,
} from "../extensions/pi-factory/v2/workflow/index.ts";
import type { ResourceSlotLease, ResourceSlotLeaseInfo } from "../extensions/pi-factory/v2/workflow/contracts.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKFLOW_MODULE_URL = pathToFileURL(path.join(REPO_ROOT, "extensions", "pi-factory", "v2", "workflow", "index.ts")).href;

const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "pi-factory-e5-07a-"));
const trackedChildren = new Set<ChildProcess>();
const trackedPids = new Set<number>();

after(() => {
	for (const child of trackedChildren) {
		killChildTree(child);
	}
	for (const pid of trackedPids) {
		killPidTree(pid);
	}
	fs.rmSync(TEST_ROOT, { recursive: true, force: true });
});

function killPidTree(pid: number): void {
	if (!Number.isInteger(pid) || pid <= 0) return;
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

function killChildTree(child: ChildProcess): void {
	if (child.pid) killPidTree(child.pid);
	try {
		child.kill("SIGKILL");
	} catch {
		// already exited
	}
}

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

interface Sandbox {
	root: string;
	repoDir: string;
	homeDir: string;
	stateDir: string;
	policyPath: string;
	env: NodeJS.ProcessEnv;
}

function makeSandbox(name: string): Sandbox {
	const root = fs.mkdtempSync(path.join(TEST_ROOT, `${name}-`));
	const repoDir = path.join(root, "repo");
	const homeDir = path.join(root, "home");
	const stateDir = path.join(root, "state");
	const policyPath = path.join(homeDir, ".config", "pi-factory", "workflow-policy.json");
	fs.mkdirSync(repoDir, { recursive: true });
	fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
	git(repoDir, homeDir, ["init", "-b", "main"]);
	return { root, repoDir, homeDir, stateDir, policyPath, env: mkEnv(homeDir, stateDir, policyPath) };
}

function approvePreview(
	flowManager: FlowManager,
	wfManager: WorkflowManager,
	preview: Awaited<ReturnType<WorkflowManager["preview"]>>,
) {
	for (const spec of preview.requiredSpecApprovals) {
		flowManager.store.approveSpec(spec.id, spec.sha256);
	}
	const trust = createTrustStore({ receiptsDir: wfManager.paths.receiptsDir, repoRoot: flowManager.repoRoot });
	return trust.writeReceipt({
		version: 1,
		receiptId: `rcpt-${preview.workflowId}-${Date.now()}`,
		repoId: preview.manifest.repoId,
		commitSha: preview.manifest.commitSha,
		workflowId: preview.manifest.workflowId,
		workflowSha256: preview.manifest.workflowSha256,
		bundleSha256: preview.manifest.bundleSha256,
		policySha256: preview.manifest.policySha256,
		approvedBy: "human",
		approvedAt: new Date().toISOString(),
	});
}

async function waitForFile(filePath: string, timeoutMs = 10_000): Promise<string> {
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

async function waitUntilDead(pid: number, timeoutMs = 5_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (!isProcessOrGroupAlive(pid, pid)) return true;
		await new Promise((r) => setTimeout(r, 25));
	}
	return !isProcessOrGroupAlive(pid, pid);
}

function readCount(countFile: string): number {
	if (!fs.existsSync(countFile)) return 0;
	return Number(fs.readFileSync(countFile, "utf8").trim() || "0");
}

function spawnWorker(script: string, env: NodeJS.ProcessEnv, timeoutMs = 20_000): {
	child: ChildProcess;
	kill: () => void;
	done: Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>;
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
	const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>((resolve, reject) => {
		const timer = setTimeout(() => {
			kill();
			reject(new Error(`Spawned worker timed out after ${timeoutMs}ms\nstdout:\n${stdout}\nstderr:\n${stderr}`));
		}, timeoutMs);
		timer.unref?.();
		child.on("close", (code, signal) => {
			clearTimeout(timer);
			trackedChildren.delete(child);
			resolve({ code, signal, stdout, stderr });
		});
		child.on("error", (err) => {
			clearTimeout(timer);
			trackedChildren.delete(child);
			reject(err);
		});
	});
	return { child, kill, done };
}

function findSlotFiles(slotsDir: string): string[] {
	const out: string[] = [];
	if (!fs.existsSync(slotsDir)) return out;
	const walk = (dir: string): void => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (/^slot-\d+\.json$/.test(entry.name)) out.push(full);
		}
	};
	walk(slotsDir);
	return out.sort();
}

function makeFakeAgentBinary(binPath: string, opts: { countFile: string; outputKey?: string }): void {
	const script = `#!/usr/bin/env node
import fs from "node:fs";
const countFile = ${JSON.stringify(opts.countFile)};
const outputKey = ${JSON.stringify(opts.outputKey ?? "proposal")};
const prev = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8").trim() || "0") : 0;
fs.writeFileSync(countFile, String(prev + 1), "utf8");
const envelope = JSON.stringify({ v: 1, outputs: { [outputKey]: { ok: true, pid: process.pid } } });
process.stdout.write(JSON.stringify({ event: "init", conversation_id: "c1", init: { model: "fake" } }) + "\\n");
process.stdout.write(JSON.stringify({
	event: "result",
	result: { conversation_id: "c1", result: envelope, is_error: false, status: "SUCCESS", num_turns: 1, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
}) + "\\n");
`;
	fs.mkdirSync(path.dirname(binPath), { recursive: true, mode: 0o700 });
	fs.writeFileSync(binPath, script, { mode: 0o755 });
}

describe("E5-07a process recovery and capacity safety", () => {
	it("repro 1: delayed markChild + SIGKILL manager keeps live child and capacity quarantined across resume, reconcile, and direct slot calls", async () => {
		const sb = makeSandbox("repro1-delayed-mark");
		const countFile = path.join(sb.root, "verify.count");
		const childPidFile = path.join(sb.root, "child.pid");
		const childExitFile = path.join(sb.root, "child.exit");
		const delayEnteredFile = path.join(sb.root, "delay.entered");
		const delayReleaseFile = path.join(sb.root, "delay.release");

		const flowManager = new FlowManager(sb.repoDir);
		flowManager.initProject({ preset: "git-hybrid" });

		const wf: WorkflowSpec = {
			version: 1,
			id: "repro1-wf",
			label: "Repro 1 delayed markChild",
			isolation: "read_research",
			inputs: {},
			outputs: { verdict: "VerdictRef" },
			adapters: {
				verify_cmd: {
					id: "verify_cmd",
					kind: "command",
					script: "scripts/verify.mjs",
					inputs: {},
					outputs: { verdict: "VerdictRef" },
					resource: "verifier",
					timeoutMs: 20_000,
					maxOutputBytes: 16_384,
					replayPolicy: "never",
				},
			},
			limits: { maxConcurrency: 1, maxTotalExpansions: 8, maxDepth: 2, maxArtifactBytes: 16_384 },
			nodes: [{ id: "verify", kind: "gate", via: "cmd", adapter: "verify_cmd", inputs: {}, outputs: { verdict: "VerdictRef" } }],
			edges: [["verify.verdict", "$out.verdict"]],
		};
		const commit = commitFiles(sb.repoDir, sb.homeDir, {
			".factory/workflows/repro1-wf.json": `${JSON.stringify(wf, null, 2)}\n`,
			"scripts/verify.mjs": `import fs from "node:fs";
import path from "node:path";
const countFile = ${JSON.stringify(countFile)};
const childPidFile = ${JSON.stringify(childPidFile)};
const childExitFile = ${JSON.stringify(childExitFile)};
const prev = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8").trim() || "0") : 0;
fs.writeFileSync(countFile, String(prev + 1));
fs.writeFileSync(childPidFile, JSON.stringify({ pid: process.pid }));
const timer = setInterval(() => {
	if (fs.existsSync(childExitFile)) {
		clearInterval(timer);
		const m = JSON.parse(fs.readFileSync(process.env.PI_FACTORY_INPUT_MANIFEST, "utf8"));
		fs.writeFileSync(path.join(m.outputDir, "v.json"), JSON.stringify({ v: 1, status: "pass", summary: "ok" }));
		fs.writeFileSync(m.outputManifestPath, JSON.stringify({ verdict: "out/v.json" }));
		process.exit(0);
	}
}, 20);
setTimeout(() => process.exit(1), 20_000).unref();
`,
		}, "repro1 wf");

		const policy = createDefaultLocalPolicy({
			resources: { verifier: 1 },
			limits: { maxConcurrency: 1, maxTotalExpansions: 8, maxDepth: 2, maxArtifactBytes: 65_536, maxPromptBytes: 65_536, maxAdapterTimeoutMs: 60_000, maxStdioBytes: 65_536 },
		});
		writePolicy(sb.policyPath, policy);

		const manager = new WorkflowManager(sb.repoDir, { stateDir: sb.stateDir, policyPath: sb.policyPath, homeDir: sb.homeDir, env: sb.env, store: flowManager.store });
		const preview = await manager.preview({ workflowId: "repro1-wf", rev: commit });
		approvePreview(flowManager, manager, preview);

		const flowId = "repro1-flow";
		const worker = spawnWorker(`
			import fs from "node:fs";
			import { WorkflowManager, FileResourceSlotManager } from ${JSON.stringify(WORKFLOW_MODULE_URL)};
			const origAcquire = FileResourceSlotManager.prototype.acquire;
			FileResourceSlotManager.prototype.acquire = async function(input) {
				const realLease = await origAcquire.call(this, input);
				const origMarkChild = realLease.markChild.bind(realLease);
				realLease.markChild = async (pid, pgid) => {
					fs.writeFileSync(${JSON.stringify(delayEnteredFile)}, JSON.stringify({ pid, pgid }));
					const deadline = Date.now() + 20_000;
					while (!fs.existsSync(${JSON.stringify(delayReleaseFile)}) && Date.now() < deadline) {
						await new Promise((r) => setTimeout(r, 20));
					}
					return origMarkChild(pid, pgid);
				};
				return realLease;
			};
			const m = new WorkflowManager(${JSON.stringify(sb.repoDir)}, { stateDir: ${JSON.stringify(sb.stateDir)}, policyPath: ${JSON.stringify(sb.policyPath)}, homeDir: ${JSON.stringify(sb.homeDir)} });
			await m.run({ flowId: ${JSON.stringify(flowId)}, workflowId: "repro1-wf", rev: ${JSON.stringify(commit)} });
		`, sb.env);

		let childPid = 0;
		try {
			const childInfo = JSON.parse(await waitForFile(childPidFile)) as { pid: number };
			childPid = childInfo.pid;
			trackedPids.add(childPid);
			await waitForFile(delayEnteredFile);
			assert.equal(isProcessOrGroupAlive(childPid, childPid), true);

			// Kill manager process abruptly BEFORE markChild records childPid on the lease.
			worker.child.kill("SIGKILL");
			await worker.done;

			// Slot lease MUST durably record dispatch_possible with no childPid yet.
			const slots = createFileResourceSlotManager({ slotsDir: manager.paths.slotsDir });
			const repoId = resolveRepoId(sb.repoDir);
			const leasesBefore = await slots.listLeases(repoId, "verifier");
			assert.equal(leasesBefore.length, 1);
			assert.equal(leasesBefore[0].childPid, undefined);
			assert.equal(leasesBefore[0].spawnState, "dispatch_possible");

			// Competing holder stays blocked.
			assert.equal(await slots.tryAcquire({ repoId, resourceName: "verifier", capacity: 1, flowId: "other", attemptId: "other-att" }), undefined);

			// Restarted controller resume pauses with needs_you and does NOT invoke a second child.
			const resumed = await manager.resume({ flowId });
			assert.equal(resumed.status, "needs_you");
			assert.equal(readCount(countFile), 1);

			const st = await manager.status(flowId);
			assert.ok(st);
			assert.equal(st.uncertainAttempts.length, 1);
			const attId = st.uncertainAttempts[0].identity.attemptId;
			const cpPath = manager.flowPaths(flowId).checkpointPath;
			const cpBefore = fs.readFileSync(cpPath, "utf8");

			// BOTH safety-clearing actions MUST refuse unresolved liveness while child is alive.
			for (const action of ["mark_failed_safe_to_retry", "mark_aborted_safe"] as const) {
				await assert.rejects(
					() => manager.reconcile({ flowId, nodeKey: "verify", attemptId: attId, action, by: "human", note: "premature clear" }),
					(err: unknown) => err instanceof WorkflowManagerError && (err.code === "child_liveness_unknown" || err.code === "child_still_alive"),
				);
				assert.equal(fs.readFileSync(cpPath, "utf8"), cpBefore);
				assert.equal((await slots.listLeases(repoId, "verifier")).length, 1);
				assert.equal(await slots.tryAcquire({ repoId, resourceName: "verifier", capacity: 1, flowId: "other", attemptId: "other-att" }), undefined);
			}

			// Direct slots.reconcileLease (bypassing manager) MUST also refuse under the metadata lock.
			await assert.rejects(
				() => slots.reconcileLease({ leaseId: leasesBefore[0].leaseId, by: "human", note: "bypass attempt", at: new Date().toISOString() }),
				(err: unknown) => (err as { code?: string })?.code === "child_liveness_unknown",
			);
			assert.equal((await slots.listLeases(repoId, "verifier")).length, 1);

			// keep_blocked MUST succeed and preserve uncertainty and lease.
			await manager.reconcile({ flowId, nodeKey: "verify", attemptId: attId, action: "keep_blocked", by: "human", note: "still verifying" });
			assert.equal((await slots.listLeases(repoId, "verifier")).length, 1);

			// Even after the real child dies, missing PID still CANNOT prove exit (remains quarantined).
			killPidTree(childPid);
			assert.equal(await waitUntilDead(childPid), true);
			await assert.rejects(
				() => manager.reconcile({ flowId, nodeKey: "verify", attemptId: attId, action: "mark_failed_safe_to_retry", by: "human", note: "missing pid" }),
				(err: unknown) => err instanceof WorkflowManagerError && err.code === "child_liveness_unknown",
			);
			assert.equal((await slots.listLeases(repoId, "verifier")).length, 1);
			assert.equal(await slots.tryAcquire({ repoId, resourceName: "verifier", capacity: 1, flowId: "other", attemptId: "other-att" }), undefined);
		} finally {
			fs.writeFileSync(childExitFile, "go\n");
			fs.writeFileSync(delayReleaseFile, "go\n");
			worker.kill();
			if (childPid) killPidTree(childPid);
		}
	});

	it("enforces lock-guarded release and reconciliation matrix across reserved, dispatch_possible, child_registered, legacy, corrupt, and remote leases", async () => {
		const sb = makeSandbox("slot-matrix");
		const slotsDir = path.join(sb.root, "slots");
		const slots = createFileResourceSlotManager({ slotsDir });
		const repoId = "repo-matrix";

		// 1. Fresh reserved lease: never_spawned and reconcileLease succeed; child_exited refuses.
		const reserved = await slots.tryAcquire({ repoId, resourceName: "gpu", capacity: 1, flowId: "f1", attemptId: "a1" });
		assert.ok(reserved);
		assert.equal((reserved as ResourceSlotLeaseInfo).spawnState, "reserved");
		await assert.rejects(() => reserved.release("child_exited"));
		await reserved.release("never_spawned");
		assert.equal((await slots.listLeases(repoId, "gpu")).length, 0);

		const reservedRec = await slots.tryAcquire({ repoId, resourceName: "gpu", capacity: 1, flowId: "f1b", attemptId: "a1b" });
		assert.ok(reservedRec);
		assert.equal(await slots.reconcileLease({ leaseId: reservedRec.leaseId, by: "human", note: "confirmed never started", at: new Date().toISOString() }), true);

		// 2. dispatch_possible lease (no PID): all release confirmations and reconcileLease refuse.
		const disp = await slots.tryAcquire({ repoId, resourceName: "gpu", capacity: 1, flowId: "f2", attemptId: "a2" });
		assert.ok(disp);
		const markDisp = (disp as ResourceSlotLease & { markDispatchPossible?: () => Promise<void> }).markDispatchPossible;
		assert.equal(typeof markDisp, "function");
		await markDisp!.call(disp);
		await assert.rejects(() => disp.release("never_spawned"));
		await assert.rejects(() => disp.release("child_exited"));
		await assert.rejects(() => disp.release("operator_reconciled"));
		await assert.rejects(
			() => slots.reconcileLease({ leaseId: disp.leaseId, by: "human", note: "try clear unknown", at: new Date().toISOString() }),
			(err: unknown) => (err as { code?: string })?.code === "child_liveness_unknown",
		);
		const relExited = (slots as unknown as { releaseExitedLease?: (i: unknown) => Promise<boolean> }).releaseExitedLease;
		assert.equal(typeof relExited, "function");
		await assert.rejects(
			() => relExited!.call(slots, { leaseId: disp.leaseId, expectedRepoId: repoId, expectedFlowId: "f2", expectedAttemptId: "a2", note: "try", at: new Date().toISOString() }),
			(err: unknown) => (err as { code?: string })?.code === "child_liveness_unknown",
		);

		// 3. Legacy slot record missing spawnState and PID/PGID remains quarantined.
		const [slotFile] = findSlotFiles(slotsDir);
		const legacyObj = JSON.parse(fs.readFileSync(slotFile, "utf8")) as Record<string, unknown>;
		delete legacyObj.spawnState;
		fs.writeFileSync(slotFile, JSON.stringify(legacyObj), { mode: 0o600 });
		await assert.rejects(() => disp.release("never_spawned"));
		await assert.rejects(() => disp.release("child_exited"));
		await assert.rejects(() => disp.release("operator_reconciled"));
		await assert.rejects(
			() => slots.reconcileLease({ leaseId: disp.leaseId, by: "human", note: "try legacy", at: new Date().toISOString() }),
			(err: unknown) => (err as { code?: string })?.code === "child_liveness_unknown",
		);

		// 4. child_registered claiming registered without PID/PGID stays quarantined.
		legacyObj.spawnState = "child_registered";
		fs.writeFileSync(slotFile, JSON.stringify(legacyObj), { mode: 0o600 });
		await assert.rejects(
			() => slots.reconcileLease({ leaseId: disp.leaseId, by: "human", note: "try missing pid", at: new Date().toISOString() }),
			(err: unknown) => (err as { code?: string })?.code === "child_liveness_unknown",
		);

		// 5. Corrupt slot file refuses reconcileLease.
		const corruptRaw = "{corrupt";
		fs.writeFileSync(slotFile, corruptRaw, { mode: 0o600 });
		const corruptList = await slots.listLeases(repoId, "gpu");
		await assert.rejects(
			() => slots.reconcileLease({ leaseId: corruptList[0].leaseId, by: "human", note: "try corrupt", at: new Date().toISOString() }),
			(err: unknown) => (err as { code?: string })?.code === "child_liveness_unknown",
		);
		fs.rmSync(slotFile, { force: true });

		// 6. Remote host lease (even reserved) refuses local release and reconcileLease.
		const remoteSlots = createFileResourceSlotManager({ slotsDir, host: "other-host.invalid", ownerPid: 99999999 });
		const remoteLease = await remoteSlots.tryAcquire({ repoId, resourceName: "gpu", capacity: 1, flowId: "f-rem", attemptId: "a-rem" });
		assert.ok(remoteLease);
		await assert.rejects(
			() => slots.reconcileLease({ leaseId: remoteLease.leaseId, by: "human", note: "local clear remote", at: new Date().toISOString() }),
			(err: unknown) => (err as { code?: string })?.code === "child_still_alive",
		);
		await remoteLease.release("never_spawned");

		// 7. child_registered with live child refuses all clears; after exit, releaseExitedLease succeeds once and is idempotent.
		const readyFile = path.join(sb.root, "child.ready");
		const exitFile = path.join(sb.root, "child.exit");
		const live = await slots.tryAcquire({ repoId, resourceName: "gpu", capacity: 1, flowId: "f-live", attemptId: "a-live" });
		assert.ok(live);
		const child = spawn(process.execPath, [
			"-e",
			`const fs = require("node:fs");
			 fs.writeFileSync(${JSON.stringify(readyFile)}, String(process.pid));
			 const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(exitFile)})) { clearInterval(t); process.exit(0); } }, 20);
			 setTimeout(() => process.exit(0), 15000).unref();`,
		], { detached: true, stdio: "ignore" });
		trackedChildren.add(child);
		try {
			const pid = Number((await waitForFile(readyFile)).trim());
			trackedPids.add(pid);
			await live.markChild(pid, pid);
			await assert.rejects(() => live.release("never_spawned"));
			await assert.rejects(() => live.release("child_exited"));
			await assert.rejects(() => live.release("operator_reconciled"));
			await assert.rejects(
				() => relExited!.call(slots, { leaseId: live.leaseId, expectedRepoId: repoId, expectedFlowId: "f-live", expectedAttemptId: "a-live", note: "try live", at: new Date().toISOString() }),
				(err: unknown) => (err as { code?: string })?.code === "child_still_alive",
			);
			await assert.rejects(
				() => slots.reconcileLease({ leaseId: live.leaseId, by: "human", note: "wrong flow", at: new Date().toISOString(), expectedRepoId: repoId, expectedFlowId: "wrong", expectedAttemptId: "a-live" } as Parameters<typeof slots.reconcileLease>[0]),
				(err: unknown) => (err as { code?: string })?.code === "identity_mismatch",
			);

			fs.writeFileSync(exitFile, "go\n");
			assert.equal(await waitUntilDead(pid), true);

			// Uncertain lease refuses releaseExitedLease even after child exit.
			await live.markUncertain("forced_uncertain");
			await assert.rejects(
				() => relExited!.call(slots, { leaseId: live.leaseId, expectedRepoId: repoId, expectedFlowId: "f-live", expectedAttemptId: "a-live", note: "try uncertain", at: new Date().toISOString() }),
				(err: unknown) => (err as { code?: string })?.code === "lease_uncertain",
			);
			assert.equal(await slots.reconcileLease({ leaseId: live.leaseId, by: "human", note: "confirmed dead", at: new Date().toISOString(), expectedRepoId: repoId, expectedFlowId: "f-live", expectedAttemptId: "a-live" } as Parameters<typeof slots.reconcileLease>[0]), true);
		} finally {
			fs.writeFileSync(exitFile, "go\n");
			killChildTree(child);
		}

		// Clean confirmed-exited terminal lease recovery is idempotent.
		const term = await slots.tryAcquire({ repoId, resourceName: "gpu", capacity: 1, flowId: "f-term", attemptId: "a-term" });
		assert.ok(term);
		const deadChild = spawn(process.execPath, ["-e", "process.exit(0)"], { detached: true, stdio: "ignore" });
		await new Promise<void>((res) => deadChild.once("close", () => res()));
		await waitUntilDead(deadChild.pid!);
		await term.markChild(deadChild.pid!, deadChild.pid!);
		assert.equal(await relExited!.call(slots, { leaseId: term.leaseId, expectedRepoId: repoId, expectedFlowId: "f-term", expectedAttemptId: "a-term", expectedResourceName: "gpu", note: "terminal recovery", at: new Date().toISOString() }), true);
		assert.equal(await relExited!.call(slots, { leaseId: term.leaseId, expectedRepoId: repoId, expectedFlowId: "f-term", expectedAttemptId: "a-term", expectedResourceName: "gpu", note: "duplicate", at: new Date().toISOString() }), false);
	});

	it("records child provenance on unleased agent and command attempts and on failed lease registration", async () => {
		const sb = makeSandbox("unleased-provenance");
		const agentCountFile = path.join(sb.root, "agent.count");
		const fakeBin = path.join(sb.root, "bin", "fake-agy.mjs");
		makeFakeAgentBinary(fakeBin, { countFile: agentCountFile });

		const flowManager = new FlowManager(sb.repoDir);
		flowManager.initProject({ preset: "git-hybrid" });

		const wf: WorkflowSpec = {
			version: 1,
			id: "unleased-wf",
			label: "Unleased provenance",
			isolation: "read_research",
			inputs: {},
			outputs: { verdict: "VerdictRef" },
			artifacts: { "x-prop": { maxBytes: 16_384, format: "json" } },
			adapters: {
				propose_agent: {
					id: "propose_agent",
					kind: "agent",
					role: "proposer",
					prompt: "prompts/propose.md",
					inputs: {},
					outputs: { proposal: "x-prop" },
					timeoutMs: 10_000,
					maxPromptBytes: 16_384,
					maxOutputBytes: 16_384,
					readOnly: true,
					replayPolicy: "never",
				},
				check_cmd: {
					id: "check_cmd",
					kind: "command",
					script: "scripts/check.mjs",
					inputs: { proposal: "x-prop" },
					outputs: { verdict: "VerdictRef" },
					timeoutMs: 10_000,
					maxOutputBytes: 16_384,
					replayPolicy: "never",
				},
			},
			limits: { maxConcurrency: 1, maxTotalExpansions: 8, maxDepth: 2, maxArtifactBytes: 16_384 },
			nodes: [
				{ id: "propose", kind: "agent", impl: "adapter", adapter: "propose_agent", readOnly: true, inputs: {}, outputs: { proposal: "x-prop" } },
				{ id: "check", kind: "gate", via: "cmd", adapter: "check_cmd", inputs: { proposal: "x-prop" }, outputs: { verdict: "VerdictRef" } },
			],
			edges: [["propose.proposal", "check.proposal"], ["check.verdict", "$out.verdict"]],
		};
		const commit = commitFiles(sb.repoDir, sb.homeDir, {
			".factory/workflows/unleased-wf.json": `${JSON.stringify(wf, null, 2)}\n`,
			"prompts/propose.md": "Propose something deterministic.\n",
			"scripts/check.mjs": `import fs from "node:fs";
import path from "node:path";
const m = JSON.parse(fs.readFileSync(process.env.PI_FACTORY_INPUT_MANIFEST, "utf8"));
fs.writeFileSync(path.join(m.outputDir, "v.json"), JSON.stringify({ v: 1, status: "pass", summary: "ok" }));
fs.writeFileSync(m.outputManifestPath, JSON.stringify({ verdict: "out/v.json" }));
`,
		}, "unleased wf");

		const policy = createDefaultLocalPolicy({
			roles: { proposer: { role: "proposer", runner: "cli:agy", model: "cli:agy/fake", binaryPath: fakeBin } },
			limits: { maxConcurrency: 1, maxTotalExpansions: 8, maxDepth: 2, maxArtifactBytes: 65_536, maxPromptBytes: 65_536, maxAdapterTimeoutMs: 60_000, maxStdioBytes: 65_536 },
		});
		writePolicy(sb.policyPath, policy);

		const manager = new WorkflowManager(sb.repoDir, { stateDir: sb.stateDir, policyPath: sb.policyPath, homeDir: sb.homeDir, env: sb.env, store: flowManager.store });
		const preview = await manager.preview({ workflowId: "unleased-wf", rev: commit });
		approvePreview(flowManager, manager, preview);

		const res = await manager.run({ flowId: "unleased-flow", workflowId: "unleased-wf", rev: commit });
		assert.equal(res.status, "completed", res.error);
		assert.equal(readCount(agentCountFile), 1);

		const attempts = Object.values(res.checkpoint.workflowMeta!.attempts!);
		const proposeAtt = attempts.find((a) => a.identity.nodeKey === "propose");
		const checkAtt = attempts.find((a) => a.identity.nodeKey === "check");
		assert.ok(proposeAtt && checkAtt);
		assert.equal(proposeAtt.resourceLeaseId, undefined);
		assert.equal(checkAtt.resourceLeaseId, undefined);
		assert.equal(proposeAtt.spawnState, "child_registered");
		assert.ok(typeof proposeAtt.pid === "number" && proposeAtt.pid > 0);
		assert.ok(typeof proposeAtt.pgid === "number" && proposeAtt.pgid > 0);
		assert.equal(checkAtt.spawnState, "child_registered");
		assert.ok(typeof checkAtt.pid === "number" && checkAtt.pid > 0);
		assert.ok(typeof checkAtt.pgid === "number" && checkAtt.pgid > 0);

		// Failed lease.markChild on BOTH command and agent runners still invokes onChildSpawned provenance and returns needs_you.
		const artifacts = manager.openArtifactStore("prov-fail-flow");
		const failingLease: ResourceSlotLease = {
			leaseId: "lease-fail",
			repoId: preview.manifest.repoId,
			resourceName: "verifier",
			slotIndex: 0,
			capacity: 1,
			flowId: "prov-fail-flow",
			attemptId: "att-fail-cmd",
			ownerPid: process.pid,
			ownerHost: os.hostname(),
			acquiredAt: new Date().toISOString(),
			async markChild() { throw new Error("simulated markChild failure"); },
			async markUncertain() {},
			async release() {},
		};
		const cmdRunner = createCommandAdapterRunner({ repoRoot: sb.repoDir });
		const cmdRecorded: Array<[number, number | undefined]> = [];
		const cmdAdapter = preview.bundle.adapters.get("check_cmd")!;
		assert.equal(cmdAdapter.kind, "command");
		const propHandle = (proposeAtt.outputs as Record<string, Parameters<typeof cmdRunner.run>[0]["inputs"][string]>).proposal;
		// Stage a fresh handle inside prov-fail-flow using the real store.
		const propDir = path.join(sb.root, "prop-src");
		fs.mkdirSync(propDir, { recursive: true, mode: 0o700 });
		fs.writeFileSync(path.join(propDir, "p.json"), JSON.stringify({ ok: true }));
		const stagedProp = await artifacts.collectAttemptOutputs({
			attemptId: "seed",
			nodeKey: "seed",
			declaredOutputs: { proposal: "x-prop" },
			artifactTypes: wf.artifacts,
			defaultMaxBytes: 16_384,
			attemptDir: propDir,
			outputPaths: { proposal: "p.json" },
		});
		assert.equal(stagedProp.ok, true);
		void propHandle;
		const cmdRes = await cmdRunner.run({
			identity: {
				flowId: "prov-fail-flow",
				nodeKey: "check",
				attemptNumber: 1,
				attemptId: "att-fail-cmd",
				inputDigest: sha256Hex("cmd-fail"),
				bundleSha256: preview.manifest.bundleSha256,
				policySha256: preview.manifest.policySha256,
			},
			adapter: cmdAdapter,
			bundle: preview.bundle,
			artifacts,
			inputs: { proposal: stagedProp.handles.proposal },
			lease: failingLease,
			attemptDir: path.join(sb.root, "att-fail-cmd"),
			onChildSpawned: async (pid: number, pgid?: number) => { cmdRecorded.push([pid, pgid]); },
		} as Parameters<typeof cmdRunner.run>[0]);
		assert.equal(cmdRes.status, "needs_you");
		assert.equal(cmdRes.uncertainEffect, true);
		assert.equal(cmdRecorded.length, 1);
		assert.equal(await waitUntilDead(cmdRecorded[0][0]), true);

		const agentRunner = createAgentAdapterRunner({ policy: preview.bundle.adapters.get("propose_agent")!.kind === "agent" ? JSON.parse(fs.readFileSync(sb.policyPath, "utf8")) : policy, repoRoot: sb.repoDir, snapshotsRoot: manager.paths.snapshotsRoot, env: sb.env });
		const agentRecorded: Array<[number, number | undefined]> = [];
		const agentAdapter = preview.bundle.adapters.get("propose_agent")!;
		assert.equal(agentAdapter.kind, "agent");
		const policyWithSha = JSON.parse(fs.readFileSync(sb.policyPath, "utf8"));
		void agentRunner;
		const agentRunner2 = createAgentAdapterRunner({ policy: policyWithSha, repoRoot: sb.repoDir, snapshotsRoot: manager.paths.snapshotsRoot, env: sb.env });
		const agentRes = await agentRunner2.run({
			identity: {
				flowId: "prov-fail-flow",
				nodeKey: "propose",
				attemptNumber: 1,
				attemptId: "att-fail-agent",
				inputDigest: sha256Hex("agent-fail"),
				bundleSha256: preview.manifest.bundleSha256,
				policySha256: preview.manifest.policySha256,
			},
			adapter: agentAdapter,
			bundle: preview.bundle,
			artifacts,
			inputs: {},
			lease: { ...failingLease, attemptId: "att-fail-agent" },
			attemptDir: path.join(sb.root, "att-fail-agent"),
			onChildSpawned: async (pid: number, pgid?: number) => { agentRecorded.push([pid, pgid]); },
		} as Parameters<typeof agentRunner2.run>[0]);
		assert.equal(agentRes.status, "needs_you");
		assert.equal(agentRes.uncertainEffect, true);
		assert.equal(agentRecorded.length, 1);
		assert.equal(await waitUntilDead(agentRecorded[0][0]), true);

		// manager.reconcile on unleased attempt with dispatch_possible or legacy missing spawnState/PID must refuse.
		const cpPath = manager.flowPaths("unleased-flow").checkpointPath;
		const cp = JSON.parse(fs.readFileSync(cpPath, "utf8")) as FlowCheckpoint;
		const recAtt = cp.workflowMeta!.attempts![checkAtt.identity.attemptId];
		recAtt.status = "uncertain";
		recAtt.effectUncertain = true;
		recAtt.spawnState = "dispatch_possible";
		delete recAtt.pid;
		delete recAtt.pgid;
		delete recAtt.outputs;
		cp.nodes.check = { nodeId: "check", status: "needs_you" };
		cp.status = "needs_you";
		fs.writeFileSync(cpPath, JSON.stringify(cp, null, 2), { mode: 0o600 });
		await assert.rejects(
			() => manager.reconcile({ flowId: "unleased-flow", nodeKey: "check", attemptId: checkAtt.identity.attemptId, action: "mark_failed_safe_to_retry", by: "human", note: "try" }),
			(err: unknown) => err instanceof WorkflowManagerError && err.code === "child_liveness_unknown",
		);
		delete recAtt.spawnState;
		fs.writeFileSync(cpPath, JSON.stringify(cp, null, 2), { mode: 0o600 });
		await assert.rejects(
			() => manager.reconcile({ flowId: "unleased-flow", nodeKey: "check", attemptId: checkAtt.identity.attemptId, action: "mark_aborted_safe", by: "human", note: "try legacy" }),
			(err: unknown) => err instanceof WorkflowManagerError && err.code === "child_liveness_unknown",
		);
	});

	it("repro 2: SIGKILL before lease.release('child_exited') after durable success safely recovers stranded lease idempotently on resume", async () => {
		const sb = makeSandbox("repro2-stranded-success");
		const countFile = path.join(sb.root, "verify.count");
		const beforeReleaseFile = path.join(sb.root, "before.release");
		const releaseProceedFile = path.join(sb.root, "release.proceed");

		const flowManager = new FlowManager(sb.repoDir);
		flowManager.initProject({ preset: "git-hybrid" });

		const wf: WorkflowSpec = {
			version: 1,
			id: "repro2-wf",
			label: "Repro 2 stranded success",
			isolation: "read_research",
			inputs: {},
			outputs: { verdict: "VerdictRef" },
			adapters: {
				verify_cmd: {
					id: "verify_cmd",
					kind: "command",
					script: "scripts/verify.mjs",
					inputs: {},
					outputs: { verdict: "VerdictRef" },
					resource: "verifier",
					timeoutMs: 15_000,
					maxOutputBytes: 16_384,
					replayPolicy: "never",
				},
			},
			limits: { maxConcurrency: 1, maxTotalExpansions: 8, maxDepth: 2, maxArtifactBytes: 16_384 },
			nodes: [{ id: "verify", kind: "gate", via: "cmd", adapter: "verify_cmd", inputs: {}, outputs: { verdict: "VerdictRef" } }],
			edges: [["verify.verdict", "$out.verdict"]],
		};
		const commit = commitFiles(sb.repoDir, sb.homeDir, {
			".factory/workflows/repro2-wf.json": `${JSON.stringify(wf, null, 2)}\n`,
			"scripts/verify.mjs": `import fs from "node:fs";
import path from "node:path";
const c = ${JSON.stringify(countFile)};
fs.writeFileSync(c, String((fs.existsSync(c) ? Number(fs.readFileSync(c, "utf8")) : 0) + 1));
const m = JSON.parse(fs.readFileSync(process.env.PI_FACTORY_INPUT_MANIFEST, "utf8"));
fs.writeFileSync(path.join(m.outputDir, "v.json"), JSON.stringify({ v: 1, status: "pass", summary: "ok" }));
fs.writeFileSync(m.outputManifestPath, JSON.stringify({ verdict: "out/v.json" }));
`,
		}, "repro2 wf");

		const policy = createDefaultLocalPolicy({
			resources: { verifier: 1 },
			limits: { maxConcurrency: 1, maxTotalExpansions: 8, maxDepth: 2, maxArtifactBytes: 65_536, maxPromptBytes: 65_536, maxAdapterTimeoutMs: 60_000, maxStdioBytes: 65_536 },
		});
		writePolicy(sb.policyPath, policy);

		const manager = new WorkflowManager(sb.repoDir, { stateDir: sb.stateDir, policyPath: sb.policyPath, homeDir: sb.homeDir, env: sb.env, store: flowManager.store });
		const preview = await manager.preview({ workflowId: "repro2-wf", rev: commit });
		approvePreview(flowManager, manager, preview);

		const flowId = "repro2-flow";
		const worker = spawnWorker(`
			import fs from "node:fs";
			import { WorkflowManager, FileResourceSlotManager } from ${JSON.stringify(WORKFLOW_MODULE_URL)};
			const origAcquire = FileResourceSlotManager.prototype.acquire;
			FileResourceSlotManager.prototype.acquire = async function(input) {
				const realLease = await origAcquire.call(this, input);
				const origRelease = realLease.release.bind(realLease);
				realLease.release = async (confirmation) => {
					fs.writeFileSync(${JSON.stringify(beforeReleaseFile)}, JSON.stringify({ leaseId: realLease.leaseId, confirmation }));
					const deadline = Date.now() + 20_000;
					while (!fs.existsSync(${JSON.stringify(releaseProceedFile)}) && Date.now() < deadline) {
						await new Promise((r) => setTimeout(r, 20));
					}
					return origRelease(confirmation);
				};
				return realLease;
			};
			const m = new WorkflowManager(${JSON.stringify(sb.repoDir)}, { stateDir: ${JSON.stringify(sb.stateDir)}, policyPath: ${JSON.stringify(sb.policyPath)}, homeDir: ${JSON.stringify(sb.homeDir)} });
			await m.run({ flowId: ${JSON.stringify(flowId)}, workflowId: "repro2-wf", rev: ${JSON.stringify(commit)} });
		`, sb.env);

		try {
			const relInfo = JSON.parse(await waitForFile(beforeReleaseFile)) as { leaseId: string; confirmation: string };
			assert.equal(relInfo.confirmation, "child_exited");
			worker.child.kill("SIGKILL");
			await worker.done;

			const slots = createFileResourceSlotManager({ slotsDir: manager.paths.slotsDir });
			const repoId = resolveRepoId(sb.repoDir);
			assert.equal((await slots.listLeases(repoId, "verifier")).length, 1);
			assert.equal(await slots.tryAcquire({ repoId, resourceName: "verifier", capacity: 1, flowId: "other", attemptId: "other-att" }), undefined);

			const stBefore = await manager.status(flowId);
			assert.ok(stBefore);
			const att = Object.values(stBefore.checkpoint.workflowMeta!.attempts!)[0];
			assert.equal(att.status, "succeeded");
			assert.equal(readCount(countFile), 1);

			// Reconciliation must still refuse mutating a valid terminal attempt.
			await assert.rejects(
				() => manager.reconcile({ flowId, nodeKey: "verify", attemptId: att.identity.attemptId, action: "mark_failed_safe_to_retry", by: "human", note: "try terminal" }),
				(err: unknown) => err instanceof WorkflowManagerError && err.code === "invalid_reconciliation",
			);

			// Resume verifies result/identity/exit, reclaims stranded matched lease, completes with 1 invocation!
			const resumed = await manager.resume({ flowId });
			assert.equal(resumed.status, "completed", resumed.error);
			assert.equal(readCount(countFile), 1);
			assert.equal((await slots.listLeases(repoId, "verifier")).length, 0);
			assert.equal(resumed.checkpoint.workflowMeta!.attempts![att.identity.attemptId].status, "succeeded");

			// Competing holder can now acquire capacity 1.
			const next = await slots.tryAcquire({ repoId, resourceName: "verifier", capacity: 1, flowId: "other", attemptId: "other-att" });
			assert.ok(next);
			await next.release("never_spawned");

			// Second resume is idempotent.
			const resumed2 = await manager.resume({ flowId });
			assert.equal(resumed2.status, "completed", resumed2.error);
			assert.equal(readCount(countFile), 1);
			assert.equal((await slots.listLeases(repoId, "verifier")).length, 0);
		} finally {
			fs.writeFileSync(releaseProceedFile, "go\n");
			worker.kill();
		}
	});

	it("repro 2b: stranded lease after durable rejected outcome refuses tampered/uncertain/mismatched cleanup and recovers cleanly once valid", async () => {
		const sb = makeSandbox("repro2-stranded-reject");
		const countFile = path.join(sb.root, "verify.count");
		const beforeReleaseFile = path.join(sb.root, "before.release");
		const releaseProceedFile = path.join(sb.root, "release.proceed");

		const flowManager = new FlowManager(sb.repoDir);
		flowManager.initProject({ preset: "git-hybrid" });

		const wf: WorkflowSpec = {
			version: 1,
			id: "repro2-rej-wf",
			label: "Repro 2 stranded reject",
			isolation: "read_research",
			inputs: {},
			outputs: { verdict: "VerdictRef" },
			adapters: {
				verify_cmd: {
					id: "verify_cmd",
					kind: "command",
					script: "scripts/verify.mjs",
					inputs: {},
					outputs: { verdict: "VerdictRef" },
					resource: "verifier",
					rejectExitCodes: [2],
					timeoutMs: 15_000,
					maxOutputBytes: 16_384,
					replayPolicy: "never",
				},
			},
			limits: { maxConcurrency: 1, maxTotalExpansions: 8, maxDepth: 2, maxArtifactBytes: 16_384 },
			nodes: [{ id: "verify", kind: "gate", via: "cmd", adapter: "verify_cmd", inputs: {}, outputs: { verdict: "VerdictRef" } }],
			edges: [["verify.verdict", "$out.verdict"]],
		};
		const commit = commitFiles(sb.repoDir, sb.homeDir, {
			".factory/workflows/repro2-rej-wf.json": `${JSON.stringify(wf, null, 2)}\n`,
			"scripts/verify.mjs": `import fs from "node:fs";
import path from "node:path";
const c = ${JSON.stringify(countFile)};
fs.writeFileSync(c, String((fs.existsSync(c) ? Number(fs.readFileSync(c, "utf8")) : 0) + 1));
const m = JSON.parse(fs.readFileSync(process.env.PI_FACTORY_INPUT_MANIFEST, "utf8"));
fs.writeFileSync(path.join(m.outputDir, "v.json"), JSON.stringify({ v: 1, status: "reject", summary: "bad candidate", reason: "metric failed" }));
fs.writeFileSync(m.outputManifestPath, JSON.stringify({ verdict: "out/v.json" }));
process.exit(2);
`,
		}, "repro2 rej wf");

		const policy = createDefaultLocalPolicy({
			resources: { verifier: 1 },
			limits: { maxConcurrency: 1, maxTotalExpansions: 8, maxDepth: 2, maxArtifactBytes: 65_536, maxPromptBytes: 65_536, maxAdapterTimeoutMs: 60_000, maxStdioBytes: 65_536 },
		});
		writePolicy(sb.policyPath, policy);

		const manager = new WorkflowManager(sb.repoDir, { stateDir: sb.stateDir, policyPath: sb.policyPath, homeDir: sb.homeDir, env: sb.env, store: flowManager.store });
		const preview = await manager.preview({ workflowId: "repro2-rej-wf", rev: commit });
		approvePreview(flowManager, manager, preview);

		const flowId = "repro2-rej-flow";
		const worker = spawnWorker(`
			import fs from "node:fs";
			import { WorkflowManager, FileResourceSlotManager } from ${JSON.stringify(WORKFLOW_MODULE_URL)};
			const origAcquire = FileResourceSlotManager.prototype.acquire;
			FileResourceSlotManager.prototype.acquire = async function(input) {
				const realLease = await origAcquire.call(this, input);
				const origRelease = realLease.release.bind(realLease);
				realLease.release = async (confirmation) => {
					fs.writeFileSync(${JSON.stringify(beforeReleaseFile)}, JSON.stringify({ leaseId: realLease.leaseId, confirmation }));
					const deadline = Date.now() + 20_000;
					while (!fs.existsSync(${JSON.stringify(releaseProceedFile)}) && Date.now() < deadline) {
						await new Promise((r) => setTimeout(r, 20));
					}
					return origRelease(confirmation);
				};
				return realLease;
			};
			const m = new WorkflowManager(${JSON.stringify(sb.repoDir)}, { stateDir: ${JSON.stringify(sb.stateDir)}, policyPath: ${JSON.stringify(sb.policyPath)}, homeDir: ${JSON.stringify(sb.homeDir)} });
			await m.run({ flowId: ${JSON.stringify(flowId)}, workflowId: "repro2-rej-wf", rev: ${JSON.stringify(commit)} });
		`, sb.env);

		try {
			await waitForFile(beforeReleaseFile);
			worker.child.kill("SIGKILL");
			await worker.done;

			const slots = createFileResourceSlotManager({ slotsDir: manager.paths.slotsDir });
			const repoId = resolveRepoId(sb.repoDir);
			assert.equal((await slots.listLeases(repoId, "verifier")).length, 1);

			const st = await manager.status(flowId);
			assert.ok(st);
			const att = Object.values(st.checkpoint.workflowMeta!.attempts!)[0];
			assert.equal(att.status, "rejected");

			// A. Tampered artifact refuses recovery and keeps lease held and rejected status intact.
			const verdictPath = att.outputs?.verdict?.path;
			assert.ok(verdictPath, "expected persisted verdict artifact path");
			const artFile = path.join(manager.flowPaths(flowId).artifactsDir, verdictPath);
			const origBytes = fs.readFileSync(artFile);
			const origMode = fs.lstatSync(artFile).mode & 0o777;
			try {
				fs.chmodSync(artFile, 0o600);
				fs.writeFileSync(artFile, JSON.stringify({ v: 1, status: "pass", summary: "forged pass" }));
				const tampered = await manager.resume({ flowId });
				assert.equal(tampered.status, "failed");
				assert.equal((await slots.listLeases(repoId, "verifier")).length, 1);
				assert.equal(tampered.checkpoint.workflowMeta!.attempts![att.identity.attemptId].status, "rejected");
				assert.equal(readCount(countFile), 1);
			} finally {
				fs.chmodSync(artFile, 0o600);
				fs.writeFileSync(artFile, origBytes);
				fs.chmodSync(artFile, origMode);
			}

			// B. Uncertain flag on stranded lease refuses automatic recovery.
			const [slotFile] = findSlotFiles(manager.paths.slotsDir);
			const origSlot = fs.readFileSync(slotFile, "utf8");
			const uncSlot = JSON.parse(origSlot) as Record<string, unknown>;
			uncSlot.uncertain = true;
			fs.writeFileSync(slotFile, JSON.stringify(uncSlot), { mode: 0o600 });
			try {
				const blockedUnc = await manager.resume({ flowId });
				assert.equal(blockedUnc.status, "needs_you");
				assert.equal((await slots.listLeases(repoId, "verifier")).length, 1);
				assert.equal(blockedUnc.checkpoint.workflowMeta!.attempts![att.identity.attemptId].status, "rejected");
				assert.equal(readCount(countFile), 1);
			} finally {
				fs.writeFileSync(slotFile, origSlot, { mode: 0o600 });
			}

			// C. Restored valid artifact + clean matched lease recovers cleanly and keeps rejected outcome!
			const recovered = await manager.resume({ flowId });
			assert.equal(recovered.status, "completed", recovered.error);
			assert.equal((await slots.listLeases(repoId, "verifier")).length, 0);
			assert.equal(recovered.checkpoint.workflowMeta!.attempts![att.identity.attemptId].status, "rejected");
			assert.equal(recovered.checkpoint.workflowMeta!.attempts![att.identity.attemptId].verdict?.status, "reject");
			assert.equal(readCount(countFile), 1);
		} finally {
			fs.writeFileSync(releaseProceedFile, "go\n");
			worker.kill();
		}
	});

	it("repro 3: contending sibling stops promptly on timeout uncertainty without hanging, preserves unrelated flows, and unlocks reconcile", async () => {
		const sb = makeSandbox("repro3-contending-timeout");
		const countA = path.join(sb.root, "verifyA.count");
		const countB = path.join(sb.root, "verifyB.count");
		const fastModeFile = path.join(sb.root, "fast.mode");
		const unrelatedCount = path.join(sb.root, "unrelated.count");

		const flowManager = new FlowManager(sb.repoDir);
		flowManager.initProject({ preset: "git-hybrid" });

		const wf: WorkflowSpec = {
			version: 1,
			id: "repro3-wf",
			label: "Repro 3 contending verifiers",
			isolation: "read_research",
			inputs: {},
			outputs: { a: "VerdictRef", b: "VerdictRef" },
			adapters: {
				verify_a: {
					id: "verify_a",
					kind: "command",
					script: "scripts/verify-a.mjs",
					inputs: {},
					outputs: { verdict: "VerdictRef" },
					resource: "verifier",
					timeoutMs: 400,
					maxOutputBytes: 16_384,
					replayPolicy: "never",
				},
				verify_b: {
					id: "verify_b",
					kind: "command",
					script: "scripts/verify-b.mjs",
					inputs: {},
					outputs: { verdict: "VerdictRef" },
					resource: "verifier",
					timeoutMs: 5_000,
					maxOutputBytes: 16_384,
					replayPolicy: "never",
				},
			},
			limits: { maxConcurrency: 2, maxTotalExpansions: 8, maxDepth: 2, maxArtifactBytes: 16_384 },
			nodes: [
				{ id: "verify_a", kind: "gate", via: "cmd", adapter: "verify_a", inputs: {}, outputs: { verdict: "VerdictRef" } },
				{ id: "verify_b", kind: "gate", via: "cmd", adapter: "verify_b", inputs: {}, outputs: { verdict: "VerdictRef" } },
			],
			edges: [["verify_a.verdict", "$out.a"], ["verify_b.verdict", "$out.b"]],
		};
		const unrelatedWf: WorkflowSpec = {
			version: 1,
			id: "unrelated-wf",
			label: "Unrelated flow",
			isolation: "read_research",
			inputs: {},
			outputs: { verdict: "VerdictRef" },
			adapters: {
				u_cmd: {
					id: "u_cmd",
					kind: "command",
					script: "scripts/unrelated.mjs",
					inputs: {},
					outputs: { verdict: "VerdictRef" },
					timeoutMs: 5_000,
					maxOutputBytes: 16_384,
					replayPolicy: "never",
				},
			},
			limits: { maxConcurrency: 1, maxTotalExpansions: 8, maxDepth: 2, maxArtifactBytes: 16_384 },
			nodes: [{ id: "u", kind: "gate", via: "cmd", adapter: "u_cmd", inputs: {}, outputs: { verdict: "VerdictRef" } }],
			edges: [["u.verdict", "$out.verdict"]],
		};
		const commit = commitFiles(sb.repoDir, sb.homeDir, {
			".factory/workflows/repro3-wf.json": `${JSON.stringify(wf, null, 2)}\n`,
			".factory/workflows/unrelated-wf.json": `${JSON.stringify(unrelatedWf, null, 2)}\n`,
			"scripts/verify-a.mjs": `import fs from "node:fs";
import path from "node:path";
const c = ${JSON.stringify(countA)};
fs.writeFileSync(c, String((fs.existsSync(c) ? Number(fs.readFileSync(c, "utf8")) : 0) + 1));
if (!fs.existsSync(${JSON.stringify(fastModeFile)})) {
	setTimeout(() => {}, 30_000);
} else {
	const m = JSON.parse(fs.readFileSync(process.env.PI_FACTORY_INPUT_MANIFEST, "utf8"));
	fs.writeFileSync(path.join(m.outputDir, "v.json"), JSON.stringify({ v: 1, status: "pass", summary: "a ok" }));
	fs.writeFileSync(m.outputManifestPath, JSON.stringify({ verdict: "out/v.json" }));
}
`,
			"scripts/verify-b.mjs": `import fs from "node:fs";
import path from "node:path";
const c = ${JSON.stringify(countB)};
fs.writeFileSync(c, String((fs.existsSync(c) ? Number(fs.readFileSync(c, "utf8")) : 0) + 1));
const m = JSON.parse(fs.readFileSync(process.env.PI_FACTORY_INPUT_MANIFEST, "utf8"));
fs.writeFileSync(path.join(m.outputDir, "v.json"), JSON.stringify({ v: 1, status: "pass", summary: "b ok" }));
fs.writeFileSync(m.outputManifestPath, JSON.stringify({ verdict: "out/v.json" }));
`,
			"scripts/unrelated.mjs": `import fs from "node:fs";
import path from "node:path";
const c = ${JSON.stringify(unrelatedCount)};
fs.writeFileSync(c, String((fs.existsSync(c) ? Number(fs.readFileSync(c, "utf8")) : 0) + 1));
const m = JSON.parse(fs.readFileSync(process.env.PI_FACTORY_INPUT_MANIFEST, "utf8"));
fs.writeFileSync(path.join(m.outputDir, "v.json"), JSON.stringify({ v: 1, status: "pass", summary: "unrelated ok" }));
fs.writeFileSync(m.outputManifestPath, JSON.stringify({ verdict: "out/v.json" }));
`,
		}, "repro3 wf");

		const policy = createDefaultLocalPolicy({
			resources: { verifier: 1 },
			limits: { maxConcurrency: 2, maxTotalExpansions: 8, maxDepth: 2, maxArtifactBytes: 65_536, maxPromptBytes: 65_536, maxAdapterTimeoutMs: 60_000, maxStdioBytes: 65_536 },
		});
		writePolicy(sb.policyPath, policy);

		const manager = new WorkflowManager(sb.repoDir, { stateDir: sb.stateDir, policyPath: sb.policyPath, homeDir: sb.homeDir, env: sb.env, store: flowManager.store });
		const preview = await manager.preview({ workflowId: "repro3-wf", rev: commit });
		approvePreview(flowManager, manager, preview);
		const uPreview = await manager.preview({ workflowId: "unrelated-wf", rev: commit });
		approvePreview(flowManager, manager, uPreview);

		const flowId = "repro3-flow";
		// Bound manager.run() tightly so a hang fails deterministically instead of stalling the test suite.
		const runPromise = manager.run({ flowId, workflowId: "repro3-wf", rev: commit });
		let timeoutHandle: NodeJS.Timeout | undefined;
		const runRes = await Promise.race([
			runPromise,
			new Promise<never>((_, reject) => {
				timeoutHandle = setTimeout(() => reject(new Error("manager.run() hung on contending sibling")), 6_000);
			}),
		]).finally(() => {
			if (timeoutHandle) clearTimeout(timeoutHandle);
		});

		// Must return needs_you preserving uncertainty and slot, with NO second dispatch and NOT marked as operator cancel.
		assert.equal(runRes.status, "needs_you");
		assert.equal(readCount(countA), 1);
		assert.equal(readCount(countB), 0);

		const st = await manager.status(flowId);
		assert.ok(st);
		assert.equal(st.cancellation.cancelled, false);
		assert.equal(st.activeLeases.length, 1);
		assert.equal(st.activeLeases[0].uncertain, true);
		assert.equal(st.uncertainAttempts.length, 1);
		const attA = st.uncertainAttempts[0];
		assert.equal(attA.identity.nodeKey, "verify_a");
		assert.equal(attA.errorCode, "timeout_uncertain");

		const attB = Object.values(st.checkpoint.workflowMeta!.attempts!).find((a) => a.identity.nodeKey === "verify_b");
		assert.ok(attB);
		assert.equal(attB.status, "aborted");
		assert.equal(attB.errorCode, "admission_stopped");
		assert.equal(attB.effectUncertain, false);
		assert.equal(attB.spawnState, "reserved");

		// Unrelated flow runs and completes normally while repro3-flow is quarantined.
		const uRes = await manager.run({ flowId: "unrelated-flow", workflowId: "unrelated-wf", rev: commit });
		assert.equal(uRes.status, "completed", uRes.error);
		assert.equal(readCount(unrelatedCount), 1);

		// reconcile() succeeds immediately (no flow_busy!) and frees verify_a's lease after timeout teardown killed its child.
		const rec = await manager.reconcile({
			flowId,
			nodeKey: "verify_a",
			attemptId: attA.identity.attemptId,
			action: "mark_failed_safe_to_retry",
			by: "human",
			note: "confirmed timed-out verify_a process group terminated",
		});
		assert.equal(rec.reconciledLeaseIds.length, 1);
		assert.equal((await manager.status(flowId))!.activeLeases.length, 0);

		// Resume now retries verify_a and runs verify_b cleanly without requiring bogus reconciliation on verify_b.
		fs.writeFileSync(fastModeFile, "1\n");
		const resumed = await manager.resume({ flowId });
		assert.equal(resumed.status, "completed", resumed.error);
		assert.equal(readCount(countA), 2);
		assert.equal(readCount(countB), 1);
	});

	it("preserves safe pre-spawn operator cancellation with never_spawned release and never turns user cancel into a retry", async () => {
		const sb = makeSandbox("prespawn-cancel");
		const countFile = path.join(sb.root, "verify.count");

		const flowManager = new FlowManager(sb.repoDir);
		flowManager.initProject({ preset: "git-hybrid" });

		const wf: WorkflowSpec = {
			version: 1,
			id: "cancel-prespawn-wf",
			label: "Pre-spawn cancel",
			isolation: "read_research",
			inputs: {},
			outputs: { verdict: "VerdictRef" },
			adapters: {
				verify_cmd: {
					id: "verify_cmd",
					kind: "command",
					script: "scripts/verify.mjs",
					inputs: {},
					outputs: { verdict: "VerdictRef" },
					resource: "verifier",
					timeoutMs: 10_000,
					maxOutputBytes: 16_384,
					replayPolicy: "never",
				},
			},
			limits: { maxConcurrency: 1, maxTotalExpansions: 8, maxDepth: 2, maxArtifactBytes: 16_384 },
			nodes: [{ id: "verify", kind: "gate", via: "cmd", adapter: "verify_cmd", inputs: {}, outputs: { verdict: "VerdictRef" } }],
			edges: [["verify.verdict", "$out.verdict"]],
		};
		const commit = commitFiles(sb.repoDir, sb.homeDir, {
			".factory/workflows/cancel-prespawn-wf.json": `${JSON.stringify(wf, null, 2)}\n`,
			"scripts/verify.mjs": `import fs from "node:fs";
import path from "node:path";
const c = ${JSON.stringify(countFile)};
fs.writeFileSync(c, String((fs.existsSync(c) ? Number(fs.readFileSync(c, "utf8")) : 0) + 1));
const m = JSON.parse(fs.readFileSync(process.env.PI_FACTORY_INPUT_MANIFEST, "utf8"));
fs.writeFileSync(path.join(m.outputDir, "v.json"), JSON.stringify({ v: 1, status: "pass", summary: "ok" }));
fs.writeFileSync(m.outputManifestPath, JSON.stringify({ verdict: "out/v.json" }));
`,
		}, "cancel prespawn wf");

		const policy = createDefaultLocalPolicy({
			resources: { verifier: 1 },
			limits: { maxConcurrency: 1, maxTotalExpansions: 8, maxDepth: 2, maxArtifactBytes: 65_536, maxPromptBytes: 65_536, maxAdapterTimeoutMs: 60_000, maxStdioBytes: 65_536 },
		});
		writePolicy(sb.policyPath, policy);

		const manager = new WorkflowManager(sb.repoDir, { stateDir: sb.stateDir, policyPath: sb.policyPath, homeDir: sb.homeDir, env: sb.env, store: flowManager.store });
		const preview = await manager.preview({ workflowId: "cancel-prespawn-wf", rev: commit });
		approvePreview(flowManager, manager, preview);

		// Hold capacity 1 externally so the flow waits inside slots.acquire(), then operator cancels BEFORE spawn.
		const slots = createFileResourceSlotManager({ slotsDir: manager.paths.slotsDir });
		const repoId = resolveRepoId(sb.repoDir);
		const blocker = await slots.tryAcquire({ repoId, resourceName: "verifier", capacity: 1, flowId: "blocker", attemptId: "b1" });
		assert.ok(blocker);

		const flowId = "cancel-prespawn-flow";
		const worker = spawnWorker(`
			import { WorkflowManager } from ${JSON.stringify(WORKFLOW_MODULE_URL)};
			const m = new WorkflowManager(${JSON.stringify(sb.repoDir)}, { stateDir: ${JSON.stringify(sb.stateDir)}, policyPath: ${JSON.stringify(sb.policyPath)}, homeDir: ${JSON.stringify(sb.homeDir)} });
			const res = await m.run({ flowId: ${JSON.stringify(flowId)}, workflowId: "cancel-prespawn-wf", rev: ${JSON.stringify(commit)} });
			process.stdout.write(JSON.stringify({ status: res.status, cancelled: res.checkpoint.workflowMeta?.cancellation?.cancelled ?? false }));
		`, sb.env);

		try {
			// Wait deterministically until the worker has persisted its pending attempt waiting for the slot.
			const deadline = Date.now() + 8_000;
			let waiting = false;
			while (Date.now() < deadline) {
				const st = await manager.status(flowId);
				if (st && st.openAttempts.length === 1 && st.openAttempts[0].status === "pending") {
					waiting = true;
					break;
				}
				await new Promise((r) => setTimeout(r, 20));
			}
			assert.equal(waiting, true, "expected worker to persist pending attempt while waiting on slot");

			const cancelRes = await manager.cancel({ flowId, reason: "operator_cancelled", requestedBy: "operator" });
			assert.equal(cancelRes.ok, true);

			const workerOut = await worker.done;
			assert.equal(workerOut.code, 0, workerOut.stderr);
			const parsed = JSON.parse(workerOut.stdout) as { status: string; cancelled: boolean };
			assert.equal(parsed.status, "aborted");
			assert.equal(parsed.cancelled, true);
			assert.equal(readCount(countFile), 0);

			const stAfter = await manager.status(flowId);
			assert.ok(stAfter);
			assert.equal(stAfter.cancellation.cancelled, true);
			assert.equal(stAfter.cancellation.reason, "operator_cancelled");
			const att = Object.values(stAfter.checkpoint.workflowMeta!.attempts!)[0];
			assert.equal(att.status, "aborted");
			assert.equal(att.errorCode, "cancelled");
			assert.equal(att.effectUncertain, false);
			assert.equal(att.spawnState, "reserved");

			// Free blocker and confirm resume does NOT turn operator cancellation into an automatic retry.
			await blocker.release("never_spawned");
			const afterResume = await manager.resume({ flowId });
			assert.equal(afterResume.status, "aborted");
			assert.equal(readCount(countFile), 0);
		} finally {
			await blocker.release("never_spawned").catch(() => undefined);
			worker.kill();
		}
	});

	it("repro 3b: nested over:'once' container contending on shared slot stops cleanly and preserves flow needs_you", async () => {
		const sb = makeSandbox("repro3-once-container");
		const countA = path.join(sb.root, "verifyA.count");
		const countB = path.join(sb.root, "verifyB.count");
		const fastModeFile = path.join(sb.root, "fast.mode");

		const flowManager = new FlowManager(sb.repoDir);
		flowManager.initProject({ preset: "git-hybrid" });

		const subB: SubGraphSpec = {
			version: 1,
			id: "sub-verify-b",
			label: "Subgraph verify B",
			inputs: {},
			outputs: { verdict: "VerdictRef" },
			adapters: {
				verify_b: {
					id: "verify_b",
					kind: "command",
					script: "scripts/verify-b.mjs",
					inputs: {},
					outputs: { verdict: "VerdictRef" },
					resource: "verifier",
					timeoutMs: 5_000,
					maxOutputBytes: 16_384,
					replayPolicy: "never",
				},
			},
			nodes: [{ id: "verify_b", kind: "gate", via: "cmd", adapter: "verify_b", inputs: {}, outputs: { verdict: "VerdictRef" } }],
			edges: [["verify_b.verdict", "$out.verdict"]],
		};
		const wf: WorkflowSpec = {
			version: 1,
			id: "repro3-once-wf",
			label: "Repro 3 over once container",
			isolation: "read_research",
			inputs: {},
			outputs: { a: "VerdictRef", b: "VerdictRef" },
			adapters: {
				verify_a: {
					id: "verify_a",
					kind: "command",
					script: "scripts/verify-a.mjs",
					inputs: {},
					outputs: { verdict: "VerdictRef" },
					resource: "verifier",
					timeoutMs: 400,
					maxOutputBytes: 16_384,
					replayPolicy: "never",
				},
			},
			limits: { maxConcurrency: 2, maxTotalExpansions: 16, maxDepth: 4, maxArtifactBytes: 16_384 },
			nodes: [
				{ id: "verify_a", kind: "gate", via: "cmd", adapter: "verify_a", inputs: {}, outputs: { verdict: "VerdictRef" } },
				{ id: "sub_b", kind: "loop", over: "once", subgraph: "sub-verify-b", inputs: {}, outputs: { verdict: "VerdictRef" } },
			],
			edges: [["verify_a.verdict", "$out.a"], ["sub_b.verdict", "$out.b"]],
		};
		const commit = commitFiles(sb.repoDir, sb.homeDir, {
			".factory/subgraphs/sub-verify-b.json": `${JSON.stringify(subB, null, 2)}\n`,
			".factory/workflows/repro3-once-wf.json": `${JSON.stringify(wf, null, 2)}\n`,
			"scripts/verify-a.mjs": `import fs from "node:fs";
import path from "node:path";
const c = ${JSON.stringify(countA)};
fs.writeFileSync(c, String((fs.existsSync(c) ? Number(fs.readFileSync(c, "utf8")) : 0) + 1));
if (!fs.existsSync(${JSON.stringify(fastModeFile)})) {
	setTimeout(() => {}, 30_000);
} else {
	const m = JSON.parse(fs.readFileSync(process.env.PI_FACTORY_INPUT_MANIFEST, "utf8"));
	fs.writeFileSync(path.join(m.outputDir, "v.json"), JSON.stringify({ v: 1, status: "pass", summary: "a ok" }));
	fs.writeFileSync(m.outputManifestPath, JSON.stringify({ verdict: "out/v.json" }));
}
`,
			"scripts/verify-b.mjs": `import fs from "node:fs";
import path from "node:path";
const c = ${JSON.stringify(countB)};
fs.writeFileSync(c, String((fs.existsSync(c) ? Number(fs.readFileSync(c, "utf8")) : 0) + 1));
const m = JSON.parse(fs.readFileSync(process.env.PI_FACTORY_INPUT_MANIFEST, "utf8"));
fs.writeFileSync(path.join(m.outputDir, "v.json"), JSON.stringify({ v: 1, status: "pass", summary: "b ok" }));
fs.writeFileSync(m.outputManifestPath, JSON.stringify({ verdict: "out/v.json" }));
`,
		}, "repro3 once wf");

		const policy = createDefaultLocalPolicy({
			resources: { verifier: 1 },
			limits: { maxConcurrency: 2, maxTotalExpansions: 16, maxDepth: 4, maxArtifactBytes: 65_536, maxPromptBytes: 65_536, maxAdapterTimeoutMs: 60_000, maxStdioBytes: 65_536 },
		});
		writePolicy(sb.policyPath, policy);

		const manager = new WorkflowManager(sb.repoDir, { stateDir: sb.stateDir, policyPath: sb.policyPath, homeDir: sb.homeDir, env: sb.env, store: flowManager.store });
		const preview = await manager.preview({ workflowId: "repro3-once-wf", rev: commit });
		approvePreview(flowManager, manager, preview);

		const flowId = "repro3-once-flow";
		let timeoutHandle: NodeJS.Timeout | undefined;
		const runRes = await Promise.race([
			manager.run({ flowId, workflowId: "repro3-once-wf", rev: commit }),
			new Promise<never>((_, reject) => {
				timeoutHandle = setTimeout(() => reject(new Error("manager.run() hung on nested over:'once' sibling")), 6_000);
			}),
		]).finally(() => {
			if (timeoutHandle) clearTimeout(timeoutHandle);
		});

		assert.equal(runRes.status, "needs_you", `expected needs_you, got ${runRes.status}: ${runRes.error}`);
		assert.match(runRes.error ?? "", /timed out/i);
		assert.doesNotMatch(runRes.error ?? "", /did not produce declared output/i);
		assert.equal(readCount(countA), 1);
		assert.equal(readCount(countB), 0);

		const st = await manager.status(flowId);
		assert.ok(st);
		assert.equal(st.cancellation.cancelled, false);
		assert.notEqual(st.checkpoint.nodes.sub_b?.status, "failed");
		assert.equal(st.activeLeases.length, 1);
		assert.equal(st.activeLeases[0].uncertain, true);
		assert.equal(st.uncertainAttempts.length, 1);
		assert.equal(st.uncertainAttempts[0].identity.nodeKey, "verify_a");

		const rec = await manager.reconcile({
			flowId,
			nodeKey: "verify_a",
			attemptId: st.uncertainAttempts[0].identity.attemptId,
			action: "mark_failed_safe_to_retry",
			by: "human",
			note: "confirmed timed-out verify_a terminated",
		});
		assert.equal(rec.reconciledLeaseIds.length, 1);

		fs.writeFileSync(fastModeFile, "1\n");
		const resumed = await manager.resume({ flowId });
		assert.equal(resumed.status, "completed", resumed.error);
		assert.equal(readCount(countA), 2);
		assert.equal(readCount(countB), 1);
	});

	it("repro 3c: nested over:'repeat' container contending on shared slot stops cleanly as pending and preserves flow needs_you", async () => {
		const sb = makeSandbox("repro3-repeat-container");
		const countA = path.join(sb.root, "verifyA.count");
		const countB = path.join(sb.root, "verifyB.count");
		const fastModeFile = path.join(sb.root, "fast.mode");

		const flowManager = new FlowManager(sb.repoDir);
		flowManager.initProject({ preset: "git-hybrid" });

		const subR: SubGraphSpec = {
			version: 1,
			id: "sub-repeat-b",
			label: "Repeat subgraph B",
			inputs: { state: "VerdictRef" },
			outputs: { verdict: "VerdictRef" },
			adapters: {
				verify_b: {
					id: "verify_b",
					kind: "command",
					script: "scripts/verify-b.mjs",
					inputs: { state: "VerdictRef" },
					outputs: { verdict: "VerdictRef" },
					resource: "verifier",
					timeoutMs: 5_000,
					maxOutputBytes: 16_384,
					replayPolicy: "never",
				},
			},
			nodes: [{ id: "verify_b", kind: "gate", via: "cmd", adapter: "verify_b", inputs: { state: "VerdictRef" }, outputs: { verdict: "VerdictRef" } }],
			edges: [["$in.state", "verify_b.state"], ["verify_b.verdict", "$out.verdict"]],
		};
		const wf: WorkflowSpec = {
			version: 1,
			id: "repro3-repeat-wf",
			label: "Repro 3 over repeat container",
			isolation: "read_research",
			inputs: { seed: "VerdictRef" },
			outputs: { a: "VerdictRef", b: "VerdictRef" },
			adapters: {
				verify_a: {
					id: "verify_a",
					kind: "command",
					script: "scripts/verify-a.mjs",
					inputs: {},
					outputs: { verdict: "VerdictRef" },
					resource: "verifier",
					timeoutMs: 400,
					maxOutputBytes: 16_384,
					replayPolicy: "never",
				},
			},
			limits: { maxConcurrency: 2, maxTotalExpansions: 16, maxDepth: 4, maxArtifactBytes: 16_384 },
			nodes: [
				{ id: "verify_a", kind: "gate", via: "cmd", adapter: "verify_a", inputs: {}, outputs: { verdict: "VerdictRef" } },
				{
					id: "rep_b",
					kind: "loop",
					over: "repeat",
					subgraph: "sub-repeat-b",
					repeat: {
						maxIterations: 2,
						untilVerdict: "verdict",
						carry: { state: "verdict" },
						initialInputs: { seed: "state" },
						finalOutputs: { verdict: "verdict" },
					},
					inputs: { seed: "VerdictRef" },
					outputs: { verdict: "VerdictRef" },
				},
			],
			edges: [["verify_a.verdict", "$out.a"], ["$in.seed", "rep_b.seed"], ["rep_b.verdict", "$out.b"]],
		};
		const commit = commitFiles(sb.repoDir, sb.homeDir, {
			".factory/subgraphs/sub-repeat-b.json": `${JSON.stringify(subR, null, 2)}\n`,
			".factory/workflows/repro3-repeat-wf.json": `${JSON.stringify(wf, null, 2)}\n`,
			"scripts/verify-a.mjs": `import fs from "node:fs";
import path from "node:path";
const c = ${JSON.stringify(countA)};
fs.writeFileSync(c, String((fs.existsSync(c) ? Number(fs.readFileSync(c, "utf8")) : 0) + 1));
if (!fs.existsSync(${JSON.stringify(fastModeFile)})) {
	setTimeout(() => {}, 30_000);
} else {
	const m = JSON.parse(fs.readFileSync(process.env.PI_FACTORY_INPUT_MANIFEST, "utf8"));
	fs.writeFileSync(path.join(m.outputDir, "v.json"), JSON.stringify({ v: 1, status: "pass", summary: "a ok" }));
	fs.writeFileSync(m.outputManifestPath, JSON.stringify({ verdict: "out/v.json" }));
}
`,
			"scripts/verify-b.mjs": `import fs from "node:fs";
import path from "node:path";
const c = ${JSON.stringify(countB)};
fs.writeFileSync(c, String((fs.existsSync(c) ? Number(fs.readFileSync(c, "utf8")) : 0) + 1));
const m = JSON.parse(fs.readFileSync(process.env.PI_FACTORY_INPUT_MANIFEST, "utf8"));
fs.writeFileSync(path.join(m.outputDir, "v.json"), JSON.stringify({ v: 1, status: "pass", summary: "b ok" }));
fs.writeFileSync(m.outputManifestPath, JSON.stringify({ verdict: "out/v.json" }));
`,
		}, "repro3 repeat wf");

		const policy = createDefaultLocalPolicy({
			resources: { verifier: 1 },
			limits: { maxConcurrency: 2, maxTotalExpansions: 16, maxDepth: 4, maxArtifactBytes: 65_536, maxPromptBytes: 65_536, maxAdapterTimeoutMs: 60_000, maxStdioBytes: 65_536 },
		});
		writePolicy(sb.policyPath, policy);

		const manager = new WorkflowManager(sb.repoDir, { stateDir: sb.stateDir, policyPath: sb.policyPath, homeDir: sb.homeDir, env: sb.env, store: flowManager.store });
		const preview = await manager.preview({ workflowId: "repro3-repeat-wf", rev: commit });
		approvePreview(flowManager, manager, preview);

		const flowId = "repro3-repeat-flow";
		const seedDir = path.join(sb.root, "seed-src");
		fs.mkdirSync(seedDir, { recursive: true, mode: 0o700 });
		fs.writeFileSync(path.join(seedDir, "seed.json"), JSON.stringify({ v: 1, status: "reject", summary: "seed" }));
		const store = manager.openArtifactStore(flowId, 65_536);
		const seedCollected = await store.collectAttemptOutputs({
			attemptId: "seed",
			nodeKey: "seed",
			declaredOutputs: { seed: "VerdictRef" },
			defaultMaxBytes: 16_384,
			attemptDir: seedDir,
			outputPaths: { seed: "seed.json" },
		});
		assert.equal(seedCollected.ok, true);
		const seedInputs = { seed: seedCollected.handles.seed };

		let timeoutHandle: NodeJS.Timeout | undefined;
		const runRes = await Promise.race([
			manager.run({ flowId, workflowId: "repro3-repeat-wf", rev: commit, inputs: seedInputs }),
			new Promise<never>((_, reject) => {
				timeoutHandle = setTimeout(() => reject(new Error("manager.run() hung on nested over:'repeat' sibling")), 6_000);
			}),
		]).finally(() => {
			if (timeoutHandle) clearTimeout(timeoutHandle);
		});

		assert.equal(runRes.status, "needs_you", `expected needs_you, got ${runRes.status}: ${runRes.error}`);
		assert.match(runRes.error ?? "", /timed out/i);
		assert.doesNotMatch(runRes.error ?? "", /did not produce declared output/i);
		assert.equal(readCount(countA), 1);
		assert.equal(readCount(countB), 0);

		const st = await manager.status(flowId);
		assert.ok(st);
		assert.equal(st.cancellation.cancelled, false);
		assert.equal(st.checkpoint.nodes.rep_b?.status, "pending");
		assert.equal(st.activeLeases.length, 1);
		assert.equal(st.activeLeases[0].uncertain, true);
		assert.equal(st.uncertainAttempts.length, 1);
		assert.equal(st.uncertainAttempts[0].identity.nodeKey, "verify_a");

		const rec = await manager.reconcile({
			flowId,
			nodeKey: "verify_a",
			attemptId: st.uncertainAttempts[0].identity.attemptId,
			action: "mark_failed_safe_to_retry",
			by: "human",
			note: "confirmed timed-out verify_a terminated",
		});
		assert.equal(rec.reconciledLeaseIds.length, 1);

		fs.writeFileSync(fastModeFile, "1\n");
		const resumed = await manager.resume({ flowId, inputs: seedInputs });
		assert.equal(resumed.status, "completed", resumed.error);
		assert.equal(readCount(countA), 2);
		assert.equal(readCount(countB), 1);
	});
});
