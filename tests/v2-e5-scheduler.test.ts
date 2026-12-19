import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

import {
	BUILTIN_RESEARCH_WORKFLOW,
	GraphExecutor,
	createFlowCheckpoint,
} from "../extensions/pi-factory/v2/graph/index.ts";
import { createFileArtifactStore } from "../extensions/pi-factory/v2/workflow/artifacts.ts";
import {
	CheckpointAttemptLedger,
	classifyNodeAttempts,
	computeAttemptInputDigest,
	createAttemptId,
	reconcileAttempt,
	validateAttemptRecord,
} from "../extensions/pi-factory/v2/workflow/attempts.ts";
import {
	WorkflowScheduler,
	checkBoundCheckpointCompatibility,
	computeInputHashes,
	createCancellationHandle,
	createWorkflowCheckpoint,
} from "../extensions/pi-factory/v2/workflow/scheduler.ts";
import {
	canonicalJson,
	sha256Hex,
	type AdapterSpec,
	type AgentAdapterSpec,
	type ArtifactHandle,
	type ArtifactKind,
	type ArtifactTypeSpec,
	type CommandAdapterSpec,
	type FlowCheckpoint,
	type NodeSpec,
	type ReplayPolicy,
	type SubGraphSpec,
	type VerdictRef,
	type WorkflowSpec,
} from "../extensions/pi-factory/v2/types.ts";
import type {
	AdapterExecutionResult,
	AgentAdapterRunner,
	AgentRunRequest,
	ArtifactStore,
	ArtifactValidationError,
	BranchInputOutcome,
	CommandAdapterRunner,
	CommandRunRequest,
	ExecutionBundle,
	ExecutionBundleManifest,
	ResolvedAdapter,
	ResolvedAgentAdapter,
	ResolvedCommandAdapter,
	ResourceSlotLease,
	ResourceSlotLeaseInfo,
	ResourceSlotManager,
} from "../extensions/pi-factory/v2/workflow/contracts.ts";
import { isVerdictRef } from "../extensions/pi-factory/v2/workflow/contracts.ts";

// Deterministic barrier helper (no sleeps!) -------------------------------------------

interface Deferred<T = void> {
	promise: Promise<T>;
	resolve: (value: T) => void;
	reject: (err: unknown) => void;
}

function deferred<T = void>(): Deferred<T> {
	let resolve!: (value: T) => void;
	let reject!: (err: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

class CountLatch {
	private remaining: number;
	private readonly done = deferred<void>();
	constructor(count: number) {
		this.remaining = count;
		if (count <= 0) this.done.resolve();
	}
	arrive(): void {
		this.remaining -= 1;
		if (this.remaining <= 0) this.done.resolve();
	}
	wait(): Promise<void> {
		return this.done.promise;
	}
}

// Deterministic in-memory fakes for E5-01 contracts -----------------------------------

class FakeArtifactStore implements ArtifactStore {
	readonly flowId: string;
	readonly rootDir: string;
	private readonly blobs = new Map<string, { kind: ArtifactKind; flowId: string; bytes: Uint8Array; verdict?: VerdictRef }>();

	constructor(flowId: string, rootDir = `/fake-artifacts/${flowId}`) {
		this.flowId = flowId;
		this.rootDir = rootDir;
	}

	put(kind: ArtifactKind, id: string, payload: unknown, opts?: { flowId?: string; shaOverride?: string }): ArtifactHandle {
		const content = typeof payload === "string" ? payload : canonicalJson(payload);
		const bytes = new TextEncoder().encode(content);
		const sha256 = opts?.shaOverride ?? sha256Hex(bytes);
		const path = `${this.flowId}/${id}.dat`;
		const verdict = kind === "VerdictRef" && isVerdictRef(payload) ? payload : undefined;
		this.blobs.set(path, { kind, flowId: opts?.flowId ?? this.flowId, bytes, verdict });
		return { kind, id, path, sha256, bytes: bytes.byteLength };
	}

	putHandleBytes(handle: ArtifactHandle, bytes: Uint8Array, kind: ArtifactKind, flowId = this.flowId): void {
		const path = handle.path ?? `${flowId}/${handle.id}.dat`;
		let verdict: VerdictRef | undefined;
		if (kind === "VerdictRef") {
			try {
				const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
				if (isVerdictRef(parsed)) verdict = parsed;
			} catch {
				verdict = undefined;
			}
		}
		this.blobs.set(path, { kind, flowId, bytes, verdict });
	}

	tamper(handle: ArtifactHandle, newContent = "TAMPERED"): void {
		const path = handle.path!;
		const existing = this.blobs.get(path);
		assert.ok(existing, `blob not found for ${path}`);
		existing.bytes = new TextEncoder().encode(newContent);
	}

	delete(handle: ArtifactHandle): void {
		if (handle.path) this.blobs.delete(handle.path);
	}

	async collectAttemptOutputs(input: {
		attemptId: string;
		nodeKey: string;
		declaredOutputs: Readonly<Record<string, ArtifactKind>>;
		artifactTypes?: Readonly<Record<string, ArtifactTypeSpec>>;
		defaultMaxBytes: number;
		attemptDir: string;
		outputPaths: Readonly<Record<string, string>>;
	}): Promise<{ ok: true; handles: Record<string, ArtifactHandle>; verdicts: Record<string, VerdictRef> } | ArtifactValidationError> {
		return { ok: false, code: "io_error", message: `unused in fake: ${input.attemptId}` };
	}

	verifyHandle(
		handle: ArtifactHandle,
		expectedKind: ArtifactKind,
		opts?: { maxBytes?: number; expectedFlowId?: string },
	): { ok: true; bytes: number; verdict?: VerdictRef } | ArtifactValidationError {
		if (!handle || typeof handle !== "object") return { ok: false, code: "invalid_handle", message: "missing handle" };
		if (handle.kind !== expectedKind) return { ok: false, code: "bad_kind", message: `expected ${expectedKind}, got ${handle.kind}` };
		if (!handle.path) return { ok: false, code: "missing_output", message: "handle path missing" };
		const blob = this.blobs.get(handle.path);
		if (!blob) return { ok: false, code: "missing_output", message: `blob missing at ${handle.path}` };
		if (opts?.expectedFlowId && blob.flowId !== opts.expectedFlowId) {
			return { ok: false, code: "cross_run", message: `blob belongs to '${blob.flowId}', expected '${opts.expectedFlowId}'` };
		}
		if (blob.kind !== expectedKind) return { ok: false, code: "bad_kind", message: `stored kind ${blob.kind} != ${expectedKind}` };
		const maxBytes = opts?.maxBytes;
		if (maxBytes !== undefined && blob.bytes.byteLength > maxBytes) {
			return { ok: false, code: "size_exceeded", message: `blob ${blob.bytes.byteLength} > max ${maxBytes}` };
		}
		const actualSha = sha256Hex(blob.bytes);
		if (actualSha !== handle.sha256) return { ok: false, code: "hash_mismatch", message: `sha mismatch for ${handle.path}` };
		if (expectedKind === "VerdictRef") {
			let parsed: unknown;
			try {
				parsed = JSON.parse(new TextDecoder().decode(blob.bytes));
			} catch {
				return { ok: false, code: "invalid_verdict", message: "verdict is not valid JSON" };
			}
			if (!isVerdictRef(parsed)) return { ok: false, code: "invalid_verdict", message: "verdict schema invalid" };
			return { ok: true, bytes: blob.bytes.byteLength, verdict: parsed };
		}
		return { ok: true, bytes: blob.bytes.byteLength };
	}

	async readVerifiedBytes(
		handle: ArtifactHandle,
		expectedKind: ArtifactKind,
		opts?: { maxBytes?: number; expectedFlowId?: string },
	): Promise<{ ok: true; bytes: Uint8Array; verdict?: VerdictRef } | ArtifactValidationError> {
		const check = this.verifyHandle(handle, expectedKind, opts);
		if (!check.ok) return check;
		return { ok: true, bytes: this.blobs.get(handle.path!)!.bytes, verdict: check.verdict };
	}

	async stageAttemptInputs(): Promise<{ ok: true; stagedPaths: Record<string, string> } | ArtifactValidationError> {
		return { ok: true, stagedPaths: {} };
	}
}

class FakeSlotManager implements ResourceSlotManager {
	private seq = 0;
	readonly leases = new Map<string, ResourceSlotLeaseInfo>();
	readonly releaseLog: Array<{ leaseId: string; attemptId: string; confirmation: string }> = [];
	readonly acquireLog: Array<{ attemptId: string; resourceName: string }> = [];
	readonly reconcileLog: Array<{ leaseId: string; by: string; note: string }> = [];

	// Optional hook to gate acquisitions via barriers
	onAcquire?: (input: { resourceName: string; attemptId: string; signal?: AbortSignal }) => Promise<void>;

	seedLease(info: ResourceSlotLeaseInfo): void {
		this.leases.set(info.leaseId, { ...info });
	}

	private makeLease(info: ResourceSlotLeaseInfo): ResourceSlotLease {
		const mgr = this;
		return {
			...info,
			async markChild(pid: number, pgid?: number) {
				const cur = mgr.leases.get(info.leaseId);
				if (cur) {
					cur.childPid = pid;
					cur.childPgid = pgid;
				}
			},
			async markUncertain(reason: string) {
				const cur = mgr.leases.get(info.leaseId);
				if (cur) {
					cur.uncertain = true;
					cur.reason = reason;
				}
			},
			async release(confirmation) {
				mgr.releaseLog.push({ leaseId: info.leaseId, attemptId: info.attemptId, confirmation });
				mgr.leases.delete(info.leaseId);
			},
		};
	}

	async acquire(input: {
		repoId: string;
		resourceName: string;
		capacity: number;
		flowId: string;
		attemptId: string;
		signal?: AbortSignal;
	}): Promise<ResourceSlotLease> {
		if (input.signal?.aborted) throw new Error("aborted before lease acquire");
		if (this.onAcquire) await this.onAcquire(input);
		if (input.signal?.aborted) throw new Error("aborted during lease acquire");
		const existing = [...this.leases.values()].filter(
			(l) => l.repoId === input.repoId && l.resourceName === input.resourceName,
		);
		if (existing.length >= input.capacity) {
			throw new Error(`capacity exceeded for '${input.resourceName}': ${existing.length}/${input.capacity}`);
		}
		this.seq += 1;
		const leaseId = `lease-${this.seq}`;
		const info: ResourceSlotLeaseInfo = {
			leaseId,
			repoId: input.repoId,
			resourceName: input.resourceName,
			slotIndex: existing.length,
			capacity: input.capacity,
			flowId: input.flowId,
			attemptId: input.attemptId,
			ownerPid: process.pid,
			ownerHost: "localhost",
			acquiredAt: "2026-12-19T00:00:00.000Z",
		};
		this.leases.set(leaseId, info);
		this.acquireLog.push({ attemptId: input.attemptId, resourceName: input.resourceName });
		return this.makeLease(info);
	}

	async tryAcquire(input: {
		repoId: string;
		resourceName: string;
		capacity: number;
		flowId: string;
		attemptId: string;
	}): Promise<ResourceSlotLease | undefined> {
		const existing = [...this.leases.values()].filter(
			(l) => l.repoId === input.repoId && l.resourceName === input.resourceName,
		);
		if (existing.length >= input.capacity) return undefined;
		return this.acquire(input);
	}

	async listLeases(repoId: string, resourceName?: string): Promise<ResourceSlotLeaseInfo[]> {
		return [...this.leases.values()]
			.filter((l) => l.repoId === repoId && (resourceName === undefined || l.resourceName === resourceName))
			.map((l) => ({ ...l }));
	}

	async reconcileLease(input: { leaseId: string; by: "human"; note: string; at: string }): Promise<boolean> {
		this.reconcileLog.push({ leaseId: input.leaseId, by: input.by, note: input.note });
		return this.leases.delete(input.leaseId);
	}
}

// Bundle builder helper ---------------------------------------------------------------

const REPO_ID = sha256Hex("repo:e5-04-test");
const COMMIT_SHA = "a".repeat(40);
const POLICY_SHA = sha256Hex("policy:e5-04-test");
const RECEIPT_DIGEST = sha256Hex("receipt:e5-04-test");
const OTHER_RECEIPT_DIGEST = sha256Hex("receipt:e5-04-other");

function resolveAdapter(spec: AdapterSpec): ResolvedAdapter {
	if (spec.kind === "command") {
		const resolved: ResolvedCommandAdapter = {
			adapterId: spec.id,
			kind: "command",
			spec,
			executablePath: "/usr/bin/node",
			runtimeId: spec.runtime ?? "node",
			scriptRelPath: spec.script,
			scriptSha256: sha256Hex(`script:${spec.script}`),
			...(spec.resource ? { resource: { name: spec.resource, capacity: 1 } } : {}),
			effectiveTimeoutMs: spec.timeoutMs,
			effectiveMaxOutputBytes: spec.maxOutputBytes,
			effectiveMaxStdioBytes: 1024 * 1024,
			replayPolicy: spec.replayPolicy ?? "never",
		};
		return resolved;
	}
	const resolved: ResolvedAgentAdapter = {
		adapterId: spec.id,
		kind: "agent",
		spec,
		roleProfile: { role: spec.role, runner: "fake" },
		promptRelPath: spec.prompt,
		promptSha256: sha256Hex(`prompt:${spec.prompt}`),
		...(spec.resource ? { resource: { name: spec.resource, capacity: 1 } } : {}),
		effectiveTimeoutMs: spec.timeoutMs,
		effectiveMaxPromptBytes: spec.maxPromptBytes,
		effectiveMaxOutputBytes: spec.maxOutputBytes,
		replayPolicy: spec.replayPolicy ?? "never",
	};
	return resolved;
}

function makeBundle(
	workflow: WorkflowSpec,
	subgraphs: SubGraphSpec[] = [],
	opts?: {
		repoId?: string;
		commitSha?: string;
		policySha256?: string;
		bundleShaOverride?: string;
		effectiveLimits?: Partial<ExecutionBundleManifest["effectiveLimits"]>;
		verifyIntact?: () => { ok: true } | { ok: false; code: string; message: string; relPath?: string };
	},
): ExecutionBundle {
	const sgMap = new Map(subgraphs.map((s) => [s.id, s]));
	const adapterMap = new Map<string, ResolvedAdapter>();
	for (const g of [workflow, ...subgraphs]) {
		for (const [id, spec] of Object.entries(g.adapters ?? {})) {
			adapterMap.set(id, resolveAdapter(spec));
		}
	}
	const wfSha = sha256Hex(canonicalJson(workflow));
	const baseManifest = {
		version: 1 as const,
		repoId: opts?.repoId ?? REPO_ID,
		commitSha: opts?.commitSha ?? COMMIT_SHA,
		workflowId: workflow.id,
		workflowSha256: wfSha,
		isolation: "read_research" as const,
		specs: [
			{ kind: "workflow" as const, id: workflow.id, sha256: wfSha },
			...subgraphs.map((s) => ({ kind: "subgraph" as const, id: s.id, sha256: sha256Hex(canonicalJson(s)) })),
		],
		adapters: [],
		files: [],
		policySha256: opts?.policySha256 ?? POLICY_SHA,
		effectiveLimits: {
			maxConcurrency: 4,
			maxTotalExpansions: 64,
			maxDepth: 8,
			maxArtifactBytes: 1024 * 1024,
			maxStdioBytes: 1024 * 1024,
			...opts?.effectiveLimits,
		},
	};
	const manifest: ExecutionBundleManifest = {
		...baseManifest,
		bundleSha256: opts?.bundleShaOverride ?? sha256Hex(canonicalJson(baseManifest)),
	};
	return {
		manifest,
		snapshotDir: "/fake-snapshot",
		workflow,
		subgraphs: sgMap,
		adapters: adapterMap,
		verifyIntact: opts?.verifyIntact ?? (() => ({ ok: true })),
	};
}

function cmdAdapter(id: string, inputs: Record<string, ArtifactKind>, outputs: Record<string, ArtifactKind>, opts: Partial<CommandAdapterSpec> = {}): CommandAdapterSpec {
	return {
		id,
		kind: "command",
		script: `scripts/${id}.mjs`,
		runtime: "node",
		inputs,
		outputs,
		timeoutMs: 30_000,
		maxOutputBytes: 64_000,
		replayPolicy: "idempotent_only",
		...opts,
	};
}

function agentAdapter(id: string, inputs: Record<string, ArtifactKind>, outputs: Record<string, ArtifactKind>, opts: Partial<AgentAdapterSpec> = {}): AgentAdapterSpec {
	return {
		id,
		kind: "agent",
		role: "researcher",
		prompt: `prompts/${id}.md`,
		inputs,
		outputs,
		timeoutMs: 30_000,
		maxPromptBytes: 64_000,
		maxOutputBytes: 64_000,
		readOnly: true,
		replayPolicy: "never",
		...opts,
	};
}

function doneResult(outputs: Record<string, ArtifactHandle>, verdicts: Record<string, VerdictRef> = {}): AdapterExecutionResult {
	return { status: "done", outputs, verdicts, exitCode: 0, stdoutBytes: 0, stderrBytes: 0, durationMs: 1 };
}

function rejectedResult(outputs: Record<string, ArtifactHandle>, verdicts: Record<string, VerdictRef>, reason = "rejected"): AdapterExecutionResult {
	return { status: "rejected", outputs, verdicts, exitCode: 2, stdoutBytes: 0, stderrBytes: 0, durationMs: 1, reason };
}

function mkClock(): () => string {
	let n = 0;
	return () => `2026-12-19T00:00:${String(n++).padStart(2, "0")}.000Z`;
}

// 1. Legacy GraphExecutor compatibility & duplicate validation fix ---------------------

describe("GraphExecutor: default sequential, bounded concurrency, no duplicate diagnostics", () => {
	test("default maxConcurrency=1 preserves built-in research ordering and checkpoints", async () => {
		const calls: string[] = [];
		const persisted: string[] = [];
		const cp = createFlowCheckpoint("f-legacy", BUILTIN_RESEARCH_WORKFLOW, "2026-12-19T00:00:00.000Z");
		const specIn: ArtifactHandle = { kind: "SpecRef", id: "spec-1", sha256: sha256Hex("spec-1") };

		const mkHandler = (node: NodeSpec) => async () => {
			calls.push(node.id);
			const outputs: Record<string, ArtifactHandle> = {};
			for (const [p, k] of Object.entries(node.outputs ?? {})) {
				outputs[p] = { kind: k, id: `${node.id}-${p}`, sha256: sha256Hex(`${node.id}-${p}`) };
			}
			return { status: "done" as const, outputs };
		};

		const res = await new GraphExecutor({
			workflow: BUILTIN_RESEARCH_WORKFLOW,
			handlers: {
				agent: (n) => mkHandler(n)(),
				gate: (n) => mkHandler(n)(),
				memory: (n) => mkHandler(n)(),
			},
			now: mkClock(),
		}).run(
			{
				flowId: "f-legacy",
				isolation: "read_research",
				checkpoint: cp,
				subgraphs: new Map(),
				onCheckpoint: (snap) => {
					persisted.push(`${snap.status}:${Object.keys(snap.nodes).sort().join(",")}`);
				},
			},
			{ spec: specIn },
		);

		assert.equal(res.status, "completed");
		assert.deepEqual(calls, ["recon", "council", "finding", "propose"]);
		assert.ok(persisted.length >= 8);
	});

	test("does not duplicate transitive subgraph validation diagnostics", async () => {
		const badGrandchild: SubGraphSpec = {
			version: 1,
			id: "bad-grandchild",
			label: "bad-grandchild",
			inputs: { spec: "SpecRef" },
			outputs: { verdict: "VerdictRef" },
			nodes: [
				{
					id: "g1",
					kind: "agent",
					impl: "review_only",
					inputs: { spec: "SpecRef" },
					outputs: { verdict: "VerdictRef" },
				},
			],
			edges: [
				["$in.spec", "g1.missing_port"],
				["g1.verdict", "$out.verdict"],
			],
		};
		const midSub: SubGraphSpec = {
			version: 1,
			id: "mid-sub",
			label: "mid-sub",
			inputs: { spec: "SpecRef" },
			outputs: { verdict: "VerdictRef" },
			nodes: [
				{
					id: "m1",
					kind: "loop",
					over: "once",
					subgraph: "bad-grandchild",
					inputs: { spec: "SpecRef" },
					outputs: { verdict: "VerdictRef" },
				},
			],
			edges: [
				["$in.spec", "m1.spec"],
				["m1.verdict", "$out.verdict"],
			],
		};
		const rootWf: WorkflowSpec = {
			version: 1,
			id: "dup-check",
			label: "dup-check",
			isolation: "read_research",
			inputs: { spec: "SpecRef" },
			outputs: { verdict: "VerdictRef" },
			nodes: [
				{
					id: "r1",
					kind: "loop",
					over: "once",
					subgraph: "mid-sub",
					inputs: { spec: "SpecRef" },
					outputs: { verdict: "VerdictRef" },
				},
			],
			edges: [
				["$in.spec", "r1.spec"],
				["r1.verdict", "$out.verdict"],
			],
		};
		const cp = createFlowCheckpoint("f-dup", rootWf);
		const res = await new GraphExecutor({ workflow: rootWf, handlers: {} }).run(
			{
				flowId: "f-dup",
				isolation: "read_research",
				checkpoint: cp,
				subgraphs: new Map([
					["mid-sub", midSub],
					["bad-grandchild", badGrandchild],
				]),
				isSpecApproved: () => true,
			},
			{ spec: { kind: "SpecRef", id: "s", sha256: sha256Hex("s") } },
		);
		assert.equal(res.status, "failed");
		const unknownPortIssues = res.issues.filter((i) => i.code === "unknown_port");
		assert.equal(unknownPortIssues.length, 1, `expected 1 unknown_port issue, got ${unknownPortIssues.length}: ${JSON.stringify(res.issues)}`);
	});

	test("GraphExecutor rejects allowConditionalEdges opt-in (legacy engine fails closed)", async () => {
		const cp = createFlowCheckpoint("f-cond", BUILTIN_RESEARCH_WORKFLOW);
		const res = await new GraphExecutor({
			workflow: BUILTIN_RESEARCH_WORKFLOW,
			handlers: {},
			validationOptions: { allowConditionalEdges: true },
		}).run(
			{
				flowId: "f-cond",
				isolation: "read_research",
				checkpoint: cp,
				subgraphs: new Map(),
			},
			{ spec: { kind: "SpecRef", id: "s", sha256: sha256Hex("s") } },
		);
		assert.equal(res.status, "failed");
		assert.ok(res.issues.some((i) => i.code === "unsupported_edge_semantics"));
	});

	test("GraphExecutor bounded concurrency overlaps independent inline subgraphs without deadlock", async () => {
		const leafSub: SubGraphSpec = {
			version: 1,
			id: "leaf-sub",
			label: "leaf-sub",
			inputs: { spec: "SpecRef" },
			outputs: { verdict: "VerdictRef" },
			nodes: [
				{
					id: "work",
					kind: "agent",
					impl: "review_only",
					inputs: { spec: "SpecRef" },
					outputs: { verdict: "VerdictRef" },
				},
			],
			edges: [
				["$in.spec", "work.spec"],
				["work.verdict", "$out.verdict"],
			],
		};
		const parWf: WorkflowSpec = {
			version: 1,
			id: "par-inline",
			label: "par-inline",
			isolation: "read_research",
			inputs: { spec: "SpecRef" },
			outputs: { vA: "VerdictRef", vB: "VerdictRef" },
			nodes: [
				{ id: "bA", kind: "loop", over: "once", subgraph: "leaf-sub", inputs: { spec: "SpecRef" }, outputs: { verdict: "VerdictRef" } },
				{ id: "bB", kind: "loop", over: "once", subgraph: "leaf-sub", inputs: { spec: "SpecRef" }, outputs: { verdict: "VerdictRef" } },
			],
			edges: [
				["$in.spec", "bA.spec"],
				["$in.spec", "bB.spec"],
				["bA.verdict", "$out.vA"],
				["bB.verdict", "$out.vB"],
			],
		};

		const bothEntered = new CountLatch(2);
		const release = deferred<void>();
		let active = 0;
		let peak = 0;

		const cp = createFlowCheckpoint("f-par", parWf);
		const runPromise = new GraphExecutor({
			workflow: parWf,
			maxConcurrency: 2,
			handlers: {
				agent: async (node) => {
					active += 1;
					peak = Math.max(peak, active);
					bothEntered.arrive();
					await release.promise;
					active -= 1;
					return {
						status: "done",
						outputs: { verdict: { kind: "VerdictRef", id: node.id, sha256: sha256Hex(node.id) } },
					};
				},
			},
			now: mkClock(),
		}).run(
			{
				flowId: "f-par",
				isolation: "read_research",
				checkpoint: cp,
				subgraphs: new Map([["leaf-sub", leafSub]]),
				isSpecApproved: () => true,
			},
			{ spec: { kind: "SpecRef", id: "s", sha256: sha256Hex("s") } },
		);
		await bothEntered.wait();
		assert.equal(peak, 2);
		release.resolve();
		const res = await runPromise;
		assert.equal(res.status, "completed");
		assert.ok(res.outputs.vA && res.outputs.vB);
	});
});

// 2. WorkflowScheduler: parallel overlap, cap, joins, cancellation ---------------------

describe("WorkflowScheduler: bounded parallelism, barriers, joins, cancellation", () => {
	function threeWayWorkflow(maxConcurrency = 2): WorkflowSpec {
		return {
			version: 1,
			id: "three-way",
			label: "three-way",
			isolation: "read_research",
			inputs: { spec: "SpecRef" },
			outputs: { report: "x-report" },
			artifacts: {
				"x-out": { maxBytes: 10_000, format: "json" },
				"x-report": { maxBytes: 10_000, format: "json" },
			},
			adapters: {
				a: cmdAdapter("a", { spec: "SpecRef" }, { out: "x-out" }),
				b: cmdAdapter("b", { spec: "SpecRef" }, { out: "x-out" }),
				c: cmdAdapter("c", { spec: "SpecRef" }, { out: "x-out" }),
				join: cmdAdapter("join", { a: "x-out", b: "x-out", c: "x-out" }, { report: "x-report" }),
			},
			limits: { maxConcurrency },
			nodes: [
				{ id: "a", kind: "gate", via: "cmd", adapter: "a", inputs: { spec: "SpecRef" }, outputs: { out: "x-out" } },
				{ id: "b", kind: "gate", via: "cmd", adapter: "b", inputs: { spec: "SpecRef" }, outputs: { out: "x-out" } },
				{ id: "c", kind: "gate", via: "cmd", adapter: "c", inputs: { spec: "SpecRef" }, outputs: { out: "x-out" } },
				{ id: "join", kind: "gate", via: "cmd", adapter: "join", inputs: { a: "x-out", b: "x-out", c: "x-out" }, outputs: { report: "x-report" } },
			],
			edges: [
				["$in.spec", "a.spec"],
				["$in.spec", "b.spec"],
				["$in.spec", "c.spec"],
				["a.out", "join.a"],
				["b.out", "join.b"],
				["c.out", "join.c"],
				["join.report", "$out.report"],
			],
		};
	}

	test("overlaps independent stages, enforces cap=2 across 3 branches, and joins exactly once", async () => {
		const wf = threeWayWorkflow(3);
		const bundle = makeBundle(wf);
		const artifacts = new FakeArtifactStore("f-cap");
		const specIn = artifacts.put("SpecRef", "spec", { v: 1 });
		const cp = createWorkflowCheckpoint({
			flowId: "f-cap",
			bundle,
			receiptDigest: RECEIPT_DIGEST,
			inputHashes: computeInputHashes({ spec: specIn }),
			maxConcurrency: 2,
			now: "2026-12-19T00:00:00.000Z",
		});
		const ledger = new CheckpointAttemptLedger({ checkpoint: cp, now: mkClock() });
		const slots = new FakeSlotManager();
		const cancel = createCancellationHandle();

		const twoActive = new CountLatch(2);
		const gateAB = deferred<void>();
		const gateC = deferred<void>();
		const started: string[] = [];
		let active = 0;
		let peak = 0;
		let joinCalls = 0;

		const commandRunner: CommandAdapterRunner = {
			async run(req: CommandRunRequest) {
				started.push(req.adapter.adapterId);
				if (req.adapter.adapterId === "join") {
					joinCalls += 1;
					const report = artifacts.put("x-report", "report", { ok: true });
					return doneResult({ report });
				}
				active += 1;
				peak = Math.max(peak, active);
				if (req.adapter.adapterId === "a" || req.adapter.adapterId === "b") {
					twoActive.arrive();
					await gateAB.promise;
				} else {
					await gateC.promise;
				}
				active -= 1;
				const out = artifacts.put("x-out", `out-${req.adapter.adapterId}`, { id: req.adapter.adapterId });
				return doneResult({ out });
			},
		};

		const scheduler = new WorkflowScheduler({
			maxConcurrency: 2, // Trusted cap overrides spec limit of 3!
			maxTotalExpansions: 32,
			maxDepth: 4,
			bundle,
			artifacts,
			attempts: ledger,
			slots,
			cancellation: cancel,
			commandRunner,
			now: mkClock(),
		});

		const runPromise = scheduler.run({
			flowId: "f-cap",
			checkpoint: cp,
			inputs: { spec: specIn },
			receiptDigest: RECEIPT_DIGEST,
		});

		await twoActive.wait();
		assert.deepEqual(started.sort(), ["a", "b"]);
		assert.equal(active, 2);

		gateAB.resolve();
		gateC.resolve();

		const res = await runPromise;
		assert.equal(res.status, "completed");
		assert.equal(peak, 2);
		assert.equal(joinCalls, 1);
		assert.deepEqual(started, ["a", "b", "c", "join"]);
		assert.ok(res.outputs.report);
	});

	test("cancellation stops all new admissions and never starts successors", async () => {
		const wf = threeWayWorkflow(1);
		const bundle = makeBundle(wf);
		const artifacts = new FakeArtifactStore("f-cancel");
		const specIn = artifacts.put("SpecRef", "spec", { v: 1 });
		const cp = createWorkflowCheckpoint({
			flowId: "f-cancel",
			bundle,
			receiptDigest: RECEIPT_DIGEST,
			inputHashes: computeInputHashes({ spec: specIn }),
			maxConcurrency: 1,
		});
		const ledger = new CheckpointAttemptLedger({ checkpoint: cp, now: mkClock() });
		const slots = new FakeSlotManager();
		const cancel = createCancellationHandle();

		const inA = deferred<void>();
		const releaseA = deferred<void>();
		const started: string[] = [];

		const commandRunner: CommandAdapterRunner = {
			async run(req) {
				started.push(req.adapter.adapterId);
				if (req.adapter.adapterId === "a") {
					inA.resolve();
					await releaseA.promise;
				}
				const out = artifacts.put("x-out", `out-${req.adapter.adapterId}`, { id: req.adapter.adapterId });
				return doneResult({ out });
			},
		};

		const runPromise = new WorkflowScheduler({
			maxConcurrency: 1,
			maxTotalExpansions: 32,
			maxDepth: 4,
			bundle,
			artifacts,
			attempts: ledger,
			slots,
			cancellation: cancel,
			commandRunner,
			now: mkClock(),
		}).run({
			flowId: "f-cancel",
			checkpoint: cp,
			inputs: { spec: specIn },
			receiptDigest: RECEIPT_DIGEST,
		});

		await inA.promise;
		cancel.requestCancel("operator_cancelled", "james");
		releaseA.resolve();

		const res = await runPromise;
		assert.equal(res.status, "aborted");
		assert.deepEqual(started, ["a"]);
		assert.equal(cp.workflowMeta?.cancellation?.cancelled, true);
		assert.equal(cp.workflowMeta?.cancellation?.reason, "operator_cancelled");
	});

	test("cap=2 with three branches: cancellation prevents queued third admission while first two drain", async () => {
		const wf = threeWayWorkflow(3);
		const bundle = makeBundle(wf, [], { effectiveLimits: { maxConcurrency: 2 } });
		const artifacts = new FakeArtifactStore("f-cap-cancel");
		const specIn = artifacts.put("SpecRef", "spec", { v: 1 });
		const cp = createWorkflowCheckpoint({
			flowId: "f-cap-cancel",
			bundle,
			receiptDigest: RECEIPT_DIGEST,
			inputHashes: computeInputHashes({ spec: specIn }),
			maxConcurrency: 2,
		});
		const ledger = new CheckpointAttemptLedger({ checkpoint: cp, now: mkClock() });
		const slots = new FakeSlotManager();
		const cancel = createCancellationHandle();

		const twoActive = new CountLatch(2);
		const gateAB = deferred<void>();
		const started: string[] = [];
		const drained: string[] = [];
		let active = 0;
		let peak = 0;

		const commandRunner: CommandAdapterRunner = {
			async run(req) {
				started.push(req.adapter.adapterId);
				active += 1;
				peak = Math.max(peak, active);
				if (req.adapter.adapterId === "a" || req.adapter.adapterId === "b") {
					twoActive.arrive();
					await gateAB.promise;
				}
				drained.push(req.adapter.adapterId);
				active -= 1;
				return doneResult({ out: artifacts.put("x-out", `out-${req.adapter.adapterId}`, { id: req.adapter.adapterId }) });
			},
		};

		const runPromise = new WorkflowScheduler({
			maxConcurrency: 2,
			maxTotalExpansions: 32,
			maxDepth: 4,
			bundle,
			artifacts,
			attempts: ledger,
			slots,
			cancellation: cancel,
			commandRunner,
			now: mkClock(),
		}).run({
			flowId: "f-cap-cancel",
			checkpoint: cp,
			inputs: { spec: specIn },
			receiptDigest: RECEIPT_DIGEST,
		});

		await twoActive.wait();
		assert.equal(active, 2);
		assert.deepEqual(started.slice().sort(), ["a", "b"]);

		cancel.requestCancel("operator_cancelled", "james");
		gateAB.resolve();

		const res = await runPromise;
		assert.equal(res.status, "aborted");
		assert.equal(peak, 2);
		assert.deepEqual(started.slice().sort(), ["a", "b"]);
		assert.deepEqual(drained.slice().sort(), ["a", "b"]);
		assert.equal((await ledger.listNodeAttempts("f-cap-cancel", "c")).length, 0);
		assert.equal((await ledger.listNodeAttempts("f-cap-cancel", "join")).length, 0);
		assert.equal(cp.workflowMeta?.cancellation?.cancelled, true);
		assert.equal(cp.workflowMeta?.cancellation?.reason, "operator_cancelled");
	});
});

// 3. Repeat loops (carry, early exit, cap, hard failure) -------------------------------

describe("WorkflowScheduler: repeat loop semantics", () => {
	function repeatWorkflow(maxIterations: number): { wf: WorkflowSpec; body: SubGraphSpec } {
		const body: SubGraphSpec = {
			version: 1,
			id: "refine-body",
			label: "refine-body",
			inputs: { draft: "x-draft", spec: "SpecRef" },
			outputs: { draft: "x-draft", verdict: "VerdictRef" },
			artifacts: { "x-draft": { maxBytes: 10_000, format: "json" } },
			adapters: {
				step: cmdAdapter("step", { draft: "x-draft", spec: "SpecRef" }, { draft: "x-draft", verdict: "VerdictRef" }),
			},
			nodes: [
				{
					id: "step",
					kind: "gate",
					via: "cmd",
					adapter: "step",
					inputs: { draft: "x-draft", spec: "SpecRef" },
					outputs: { draft: "x-draft", verdict: "VerdictRef" },
				},
			],
			edges: [
				["$in.draft", "step.draft"],
				["$in.spec", "step.spec"],
				["step.draft", "$out.draft"],
				["step.verdict", "$out.verdict"],
			],
		};
		const wf: WorkflowSpec = {
			version: 1,
			id: "repeat-wf",
			label: "repeat-wf",
			isolation: "read_research",
			inputs: { seed: "x-draft", spec: "SpecRef" },
			outputs: { finalDraft: "x-draft", finalVerdict: "VerdictRef" },
			artifacts: { "x-draft": { maxBytes: 10_000, format: "json" } },
			nodes: [
				{
					id: "loop",
					kind: "loop",
					over: "repeat",
					subgraph: "refine-body",
					inputs: { seed: "x-draft", spec: "SpecRef" },
					outputs: { finalDraft: "x-draft", finalVerdict: "VerdictRef" },
					repeat: {
						maxIterations,
						untilVerdict: "verdict",
						carry: { draft: "draft" },
						initialInputs: { seed: "draft", spec: "spec" },
						finalOutputs: { draft: "finalDraft", verdict: "finalVerdict" },
					},
				},
			],
			edges: [
				["$in.seed", "loop.seed"],
				["$in.spec", "loop.spec"],
				["loop.finalDraft", "$out.finalDraft"],
				["loop.finalVerdict", "$out.finalVerdict"],
			],
		};
		return { wf, body };
	}

	test("carries outputs across iterations and exits early on verdict pass", async () => {
		const { wf, body } = repeatWorkflow(5);
		const bundle = makeBundle(wf, [body]);
		const artifacts = new FakeArtifactStore("f-rep-early");
		const seed = artifacts.put("x-draft", "seed", { iter: 0 });
		const spec = artifacts.put("SpecRef", "spec", { goal: "refine" });
		const cp = createWorkflowCheckpoint({
			flowId: "f-rep-early",
			bundle,
			receiptDigest: RECEIPT_DIGEST,
			inputHashes: computeInputHashes({ seed, spec }),
			maxConcurrency: 1,
		});
		const seenDrafts: string[] = [];

		const res = await new WorkflowScheduler({
			maxConcurrency: 1,
			maxTotalExpansions: 64,
			maxDepth: 4,
			bundle,
			artifacts,
			attempts: new CheckpointAttemptLedger({ checkpoint: cp, now: mkClock() }),
			slots: new FakeSlotManager(),
			cancellation: createCancellationHandle(),
			commandRunner: {
				async run(req) {
					const iter = req.identity.iteration!;
					seenDrafts.push(req.inputs.draft.id);
					const nextDraft = artifacts.put("x-draft", `draft-${iter}`, { iter });
					const v: VerdictRef = { v: 1, status: iter === 2 ? "pass" : "reject", summary: `iter ${iter}` };
					const verdict = artifacts.put("VerdictRef", `verdict-${iter}`, v);
					return iter === 2
						? doneResult({ draft: nextDraft, verdict }, { verdict: v })
						: rejectedResult({ draft: nextDraft, verdict }, { verdict: v });
				},
			},
			now: mkClock(),
		}).run({
			flowId: "f-rep-early",
			checkpoint: cp,
			inputs: { seed, spec },
			receiptDigest: RECEIPT_DIGEST,
		});

		assert.equal(res.status, "completed");
		assert.deepEqual(seenDrafts, ["seed", "draft-1"]);
		assert.equal(res.outputs.finalDraft.id, "draft-2");
		assert.equal(res.outputs.finalVerdict.id, "verdict-2");
	});

	test("stops cleanly at maxIterations cap when never passing", async () => {
		const { wf, body } = repeatWorkflow(3);
		const bundle = makeBundle(wf, [body]);
		const artifacts = new FakeArtifactStore("f-rep-cap");
		const seed = artifacts.put("x-draft", "seed", { iter: 0 });
		const spec = artifacts.put("SpecRef", "spec", { goal: "refine" });
		const cp = createWorkflowCheckpoint({
			flowId: "f-rep-cap",
			bundle,
			receiptDigest: RECEIPT_DIGEST,
			inputHashes: computeInputHashes({ seed, spec }),
			maxConcurrency: 1,
		});
		const iters: number[] = [];

		const res = await new WorkflowScheduler({
			maxConcurrency: 1,
			maxTotalExpansions: 64,
			maxDepth: 4,
			bundle,
			artifacts,
			attempts: new CheckpointAttemptLedger({ checkpoint: cp, now: mkClock() }),
			slots: new FakeSlotManager(),
			cancellation: createCancellationHandle(),
			commandRunner: {
				async run(req) {
					const iter = req.identity.iteration!;
					iters.push(iter);
					const nextDraft = artifacts.put("x-draft", `draft-${iter}`, { iter });
					const v: VerdictRef = { v: 1, status: "reject", summary: `still bad ${iter}` };
					const verdict = artifacts.put("VerdictRef", `verdict-${iter}`, v);
					return rejectedResult({ draft: nextDraft, verdict }, { verdict: v });
				},
			},
			now: mkClock(),
		}).run({
			flowId: "f-rep-cap",
			checkpoint: cp,
			inputs: { seed, spec },
			receiptDigest: RECEIPT_DIGEST,
		});

		assert.equal(res.status, "completed");
		assert.deepEqual(iters, [1, 2, 3]);
		assert.equal(res.outputs.finalDraft.id, "draft-3");
	});

	test("hard failure aborts repeat immediately instead of advancing", async () => {
		const { wf, body } = repeatWorkflow(4);
		const bundle = makeBundle(wf, [body]);
		const artifacts = new FakeArtifactStore("f-rep-fail");
		const seed = artifacts.put("x-draft", "seed", { iter: 0 });
		const spec = artifacts.put("SpecRef", "spec", { goal: "refine" });
		const cp = createWorkflowCheckpoint({
			flowId: "f-rep-fail",
			bundle,
			receiptDigest: RECEIPT_DIGEST,
			inputHashes: computeInputHashes({ seed, spec }),
			maxConcurrency: 1,
		});
		const iters: number[] = [];

		const res = await new WorkflowScheduler({
			maxConcurrency: 1,
			maxTotalExpansions: 64,
			maxDepth: 4,
			bundle,
			artifacts,
			attempts: new CheckpointAttemptLedger({ checkpoint: cp, now: mkClock() }),
			slots: new FakeSlotManager(),
			cancellation: createCancellationHandle(),
			commandRunner: {
				async run(req) {
					const iter = req.identity.iteration!;
					iters.push(iter);
					if (iter === 2) {
						return { status: "failed", code: "boom", error: "process crashed", exitCode: 1, durationMs: 1 };
					}
					const nextDraft = artifacts.put("x-draft", `draft-${iter}`, { iter });
					const v: VerdictRef = { v: 1, status: "reject", summary: `iter ${iter}` };
					const verdict = artifacts.put("VerdictRef", `verdict-${iter}`, v);
					return rejectedResult({ draft: nextDraft, verdict }, { verdict: v });
				},
			},
			now: mkClock(),
		}).run({
			flowId: "f-rep-fail",
			checkpoint: cp,
			inputs: { seed, spec },
			receiptDigest: RECEIPT_DIGEST,
		});

		assert.equal(res.status, "failed");
		assert.deepEqual(iters, [1, 2]);
		assert.match(res.error ?? "", /process crashed/);
	});
});

// 4. Smoke rejection (no verifier), report fan-in, hard failure vs rejection ------------

describe("WorkflowScheduler: conditional routing, skipped inputs, fan-in report", () => {
	function smokeVerifyReportWorkflow(): WorkflowSpec {
		return {
			version: 1,
			id: "smoke-verify-report",
			label: "smoke-verify-report",
			isolation: "read_research",
			inputs: { spec: "SpecRef" },
			outputs: { report: "x-report" },
			artifacts: {
				"x-proposal": { maxBytes: 10_000, format: "json" },
				"x-metrics": { maxBytes: 10_000, format: "json" },
				"x-report": { maxBytes: 10_000, format: "json" },
			},
			adapters: {
				propA: agentAdapter("propA", { spec: "SpecRef" }, { proposal: "x-proposal" }),
				propB: agentAdapter("propB", { spec: "SpecRef" }, { proposal: "x-proposal" }),
				smokeA: cmdAdapter("smokeA", { proposal: "x-proposal" }, { verdict: "VerdictRef" }, { rejectExitCodes: [2] }),
				smokeB: cmdAdapter("smokeB", { proposal: "x-proposal" }, { verdict: "VerdictRef" }, { rejectExitCodes: [2] }),
				verifyA: cmdAdapter("verifyA", { proposal: "x-proposal", smoke: "VerdictRef" }, { verdict: "VerdictRef", metrics: "x-metrics" }, { resource: "verifier-slot" }),
				verifyB: cmdAdapter("verifyB", { proposal: "x-proposal", smoke: "VerdictRef" }, { verdict: "VerdictRef", metrics: "x-metrics" }, { resource: "verifier-slot" }),
				report: cmdAdapter(
					"report",
					{
						smokeA: "VerdictRef",
						verifiedA: "VerdictRef",
						metricsA: "x-metrics",
						smokeB: "VerdictRef",
						verifiedB: "VerdictRef",
						metricsB: "x-metrics",
					},
					{ report: "x-report" },
				),
			},
			limits: { maxConcurrency: 2 },
			nodes: [
				{ id: "propA", kind: "agent", impl: "adapter", adapter: "propA", readOnly: true, inputs: { spec: "SpecRef" }, outputs: { proposal: "x-proposal" } },
				{ id: "propB", kind: "agent", impl: "adapter", adapter: "propB", readOnly: true, inputs: { spec: "SpecRef" }, outputs: { proposal: "x-proposal" } },
				{ id: "smokeA", kind: "gate", via: "cmd", adapter: "smokeA", inputs: { proposal: "x-proposal" }, outputs: { verdict: "VerdictRef" } },
				{ id: "smokeB", kind: "gate", via: "cmd", adapter: "smokeB", inputs: { proposal: "x-proposal" }, outputs: { verdict: "VerdictRef" } },
				{ id: "verifyA", kind: "gate", via: "cmd", adapter: "verifyA", inputs: { proposal: "x-proposal", smoke: "VerdictRef" }, outputs: { verdict: "VerdictRef", metrics: "x-metrics" } },
				{ id: "verifyB", kind: "gate", via: "cmd", adapter: "verifyB", inputs: { proposal: "x-proposal", smoke: "VerdictRef" }, outputs: { verdict: "VerdictRef", metrics: "x-metrics" } },
				{
					id: "report",
					kind: "gate",
					via: "cmd",
					adapter: "report",
					inputs: {
						smokeA: "VerdictRef",
						verifiedA: "VerdictRef",
						metricsA: "x-metrics",
						smokeB: "VerdictRef",
						verifiedB: "VerdictRef",
						metricsB: "x-metrics",
					},
					outputs: { report: "x-report" },
				},
			],
			edges: [
				["$in.spec", "propA.spec"],
				["$in.spec", "propB.spec"],
				["propA.proposal", "smokeA.proposal"],
				["propB.proposal", "smokeB.proposal"],
				["propA.proposal", "verifyA.proposal"],
				["smokeA.verdict", "verifyA.smoke", { when: "verdict_pass" }],
				["propB.proposal", "verifyB.proposal"],
				["smokeB.verdict", "verifyB.smoke", { when: "verdict_pass" }],
				["smokeA.verdict", "report.smokeA"],
				["verifyA.verdict", "report.verifiedA", { onSkipped: "pass_outcome" }],
				["verifyA.metrics", "report.metricsA", { onSkipped: "pass_outcome" }],
				["smokeB.verdict", "report.smokeB"],
				["verifyB.verdict", "report.verifiedB", { onSkipped: "pass_outcome" }],
				["verifyB.metrics", "report.metricsB", { onSkipped: "pass_outcome" }],
				["report.report", "$out.report"],
			],
		};
	}

	test("smoke rejection skips verifier without invocation and join never receives fake skipped handles", async () => {
		const wf = smokeVerifyReportWorkflow();
		const bundle = makeBundle(wf);
		const artifacts = new FakeArtifactStore("f-smoke");
		const spec = artifacts.put("SpecRef", "spec", { v: 1 });
		const cp = createWorkflowCheckpoint({
			flowId: "f-smoke",
			bundle,
			receiptDigest: RECEIPT_DIGEST,
			inputHashes: computeInputHashes({ spec }),
			maxConcurrency: 2,
		});
		const verifierCalls: string[] = [];
		let reportJoinOutcomes: Record<string, BranchInputOutcome> | undefined;

		const agentRunner: AgentAdapterRunner = {
			async run(req: AgentRunRequest) {
				const proposal = artifacts.put("x-proposal", `proposal-${req.adapter.adapterId}`, { from: req.adapter.adapterId });
				return doneResult({ proposal });
			},
		};
		const commandRunner: CommandAdapterRunner = {
			async run(req) {
				const id = req.adapter.adapterId;
				if (id === "smokeA") {
					const v: VerdictRef = { v: 1, status: "reject", summary: "bad syntax", reason: "smoke failed" };
					return rejectedResult({ verdict: artifacts.put("VerdictRef", "smokeA-v", v) }, { verdict: v });
				}
				if (id === "smokeB") {
					const v: VerdictRef = { v: 1, status: "pass", summary: "looks good" };
					return doneResult({ verdict: artifacts.put("VerdictRef", "smokeB-v", v) }, { verdict: v });
				}
				if (id === "verifyA" || id === "verifyB") {
					verifierCalls.push(id);
					const v: VerdictRef = { v: 1, status: "pass", summary: `${id} passed` };
					const m = artifacts.put("x-metrics", `${id}-m`, { score: 0.9 });
					return doneResult({ verdict: artifacts.put("VerdictRef", `${id}-v`, v), metrics: m }, { verdict: v });
				}
				throw new Error(`unexpected command runner call: ${id}`);
			},
		};

		const res = await new WorkflowScheduler({
			maxConcurrency: 2,
			maxTotalExpansions: 64,
			maxDepth: 4,
			bundle,
			artifacts,
			attempts: new CheckpointAttemptLedger({ checkpoint: cp, now: mkClock() }),
			slots: new FakeSlotManager(),
			cancellation: createCancellationHandle(),
			agentRunner,
			commandRunner,
			now: mkClock(),
		}).run({
			flowId: "f-smoke",
			checkpoint: cp,
			inputs: { spec },
			receiptDigest: RECEIPT_DIGEST,
			fallbackHandlers: {
				join: async (node, outcomes) => {
					assert.equal(node.id, "report");
					reportJoinOutcomes = outcomes;
					const report = artifacts.put("x-report", "report", { done: true });
					return { status: "done", outputs: { report } };
				},
			},
		});

		assert.equal(res.status, "completed");
		assert.deepEqual(verifierCalls, ["verifyB"]);
		assert.equal(cp.nodes.verifyA?.status, "skipped");
		assert.equal(cp.workflowMeta?.skippedNodes?.verifyA?.reason, "verdict_reject");
		assert.ok(reportJoinOutcomes);
		assert.equal(reportJoinOutcomes.smokeA.state, "present");
		assert.equal(reportJoinOutcomes.verifiedA.state, "skipped");
		if (reportJoinOutcomes.verifiedA.state === "skipped") {
			assert.equal(reportJoinOutcomes.verifiedA.reason, "upstream_skipped");
			assert.equal(reportJoinOutcomes.verifiedA.verdict?.id, "smokeA-v");
		}
		assert.equal(reportJoinOutcomes.metricsA.state, "skipped");
		assert.equal(reportJoinOutcomes.verifiedB.state, "present");
		assert.equal(reportJoinOutcomes.metricsB.state, "present");
	});

	test("commandRunner join receives ONLY present handles when skipped inputs exist", async () => {
		const wf = smokeVerifyReportWorkflow();
		const bundle = makeBundle(wf);
		const artifacts = new FakeArtifactStore("f-smoke-cmd");
		const spec = artifacts.put("SpecRef", "spec", { v: 1 });
		const cp = createWorkflowCheckpoint({
			flowId: "f-smoke-cmd",
			bundle,
			receiptDigest: RECEIPT_DIGEST,
			inputHashes: computeInputHashes({ spec }),
			maxConcurrency: 2,
		});
		let seenReportKeys: string[] = [];

		const res = await new WorkflowScheduler({
			maxConcurrency: 2,
			maxTotalExpansions: 64,
			maxDepth: 4,
			bundle,
			artifacts,
			attempts: new CheckpointAttemptLedger({ checkpoint: cp, now: mkClock() }),
			slots: new FakeSlotManager(),
			cancellation: createCancellationHandle(),
			agentRunner: {
				async run(req) {
					return doneResult({ proposal: artifacts.put("x-proposal", `p-${req.adapter.adapterId}`, { ok: true }) });
				},
			},
			commandRunner: {
				async run(req) {
					const id = req.adapter.adapterId;
					if (id === "smokeA") {
						const v: VerdictRef = { v: 1, status: "reject", summary: "bad" };
						return rejectedResult({ verdict: artifacts.put("VerdictRef", "sA", v) }, { verdict: v });
					}
					if (id === "smokeB") {
						const v: VerdictRef = { v: 1, status: "pass", summary: "ok" };
						return doneResult({ verdict: artifacts.put("VerdictRef", "sB", v) }, { verdict: v });
					}
					if (id === "verifyB") {
						const v: VerdictRef = { v: 1, status: "pass", summary: "ok" };
						return doneResult(
							{ verdict: artifacts.put("VerdictRef", "vB", v), metrics: artifacts.put("x-metrics", "mB", { s: 1 }) },
							{ verdict: v },
						);
					}
					if (id === "report") {
						seenReportKeys = Object.keys(req.inputs).sort();
						return doneResult({ report: artifacts.put("x-report", "r", { ok: true }) });
					}
					throw new Error(`unexpected ${id}`);
				},
			},
			now: mkClock(),
		}).run({
			flowId: "f-smoke-cmd",
			checkpoint: cp,
			inputs: { spec },
			receiptDigest: RECEIPT_DIGEST,
		});

		assert.equal(res.status, "completed");
		assert.deepEqual(seenReportKeys, ["metricsB", "smokeA", "smokeB", "verifiedB"]);
	});

	test("hard failure in smokeA is NOT converted to a skipped outcome for report", async () => {
		const wf = smokeVerifyReportWorkflow();
		const bundle = makeBundle(wf);
		const artifacts = new FakeArtifactStore("f-smoke-hard");
		const spec = artifacts.put("SpecRef", "spec", { v: 1 });
		const cp = createWorkflowCheckpoint({
			flowId: "f-smoke-hard",
			bundle,
			receiptDigest: RECEIPT_DIGEST,
			inputHashes: computeInputHashes({ spec }),
			maxConcurrency: 2,
		});
		let reportCalled = false;

		const res = await new WorkflowScheduler({
			maxConcurrency: 2,
			maxTotalExpansions: 64,
			maxDepth: 4,
			bundle,
			artifacts,
			attempts: new CheckpointAttemptLedger({ checkpoint: cp, now: mkClock() }),
			slots: new FakeSlotManager(),
			cancellation: createCancellationHandle(),
			agentRunner: {
				async run(req) {
					return doneResult({ proposal: artifacts.put("x-proposal", `p-${req.adapter.adapterId}`, { ok: true }) });
				},
			},
			commandRunner: {
				async run(req) {
					const id = req.adapter.adapterId;
					if (id === "smokeA") {
						return { status: "failed", code: "segfault", error: "smoke crashed", exitCode: 139, durationMs: 1 };
					}
					if (id === "smokeB") {
						const v: VerdictRef = { v: 1, status: "pass", summary: "ok" };
						return doneResult({ verdict: artifacts.put("VerdictRef", "sB", v) }, { verdict: v });
					}
					if (id === "verifyB") {
						const v: VerdictRef = { v: 1, status: "pass", summary: "ok" };
						return doneResult(
							{ verdict: artifacts.put("VerdictRef", "vB", v), metrics: artifacts.put("x-metrics", "mB", { s: 1 }) },
							{ verdict: v },
						);
					}
					if (id === "report") {
						reportCalled = true;
						return doneResult({ report: artifacts.put("x-report", "r", { ok: true }) });
					}
					throw new Error(`unexpected ${id}`);
				},
			},
			now: mkClock(),
		}).run({
			flowId: "f-smoke-hard",
			checkpoint: cp,
			inputs: { spec },
			receiptDigest: RECEIPT_DIGEST,
		});

		assert.equal(res.status, "failed");
		assert.equal(reportCalled, false);
		assert.equal(cp.nodes.smokeA?.status, "failed");
		assert.notEqual(cp.nodes.verifyA?.status, "skipped");
	});
});

// 5. Durable intent ordering, serialized checkpoints, identity binding & recovery ------

describe("WorkflowScheduler: durability, recovery, reconciliation, anti-forgery", () => {
	function linearWorkflow(replayPolicyA: ReplayPolicy = "never", replayPolicyB: ReplayPolicy = "idempotent_only"): WorkflowSpec {
		return {
			version: 1,
			id: "linear-e5",
			label: "linear-e5",
			isolation: "read_research",
			inputs: { spec: "SpecRef" },
			outputs: { out: "x-out" },
			artifacts: {
				"x-mid": { maxBytes: 10_000, format: "json" },
				"x-out": { maxBytes: 10_000, format: "json" },
			},
			adapters: {
				a: cmdAdapter("a", { spec: "SpecRef" }, { mid: "x-mid" }, { resource: "slot-a", replayPolicy: replayPolicyA }),
				b: cmdAdapter("b", { mid: "x-mid" }, { out: "x-out" }, { replayPolicy: replayPolicyB }),
			},
			nodes: [
				{ id: "a", kind: "gate", via: "cmd", adapter: "a", inputs: { spec: "SpecRef" }, outputs: { mid: "x-mid" } },
				{ id: "b", kind: "gate", via: "cmd", adapter: "b", inputs: { mid: "x-mid" }, outputs: { out: "x-out" } },
			],
			edges: [
				["$in.spec", "a.spec"],
				["a.mid", "b.mid"],
				["b.out", "$out.out"],
			],
		};
	}

	test("persists attempt intent before dispatch and verified result before successor", async () => {
		const wf = linearWorkflow("idempotent_only", "idempotent_only");
		const bundle = makeBundle(wf);
		const artifacts = new FakeArtifactStore("f-order");
		const spec = artifacts.put("SpecRef", "spec", { v: 1 });
		const cp = createWorkflowCheckpoint({
			flowId: "f-order",
			bundle,
			receiptDigest: RECEIPT_DIGEST,
			inputHashes: computeInputHashes({ spec }),
			maxConcurrency: 1,
		});
		const events: string[] = [];
		const baseLedger = new CheckpointAttemptLedger({ checkpoint: cp, now: mkClock() });
		const ledger = {
			async recordIntent(rec: Parameters<typeof baseLedger.recordIntent>[0]) {
				events.push(`intent:${rec.identity.nodeKey}:a${rec.identity.attemptNumber}:${rec.status}`);
				return baseLedger.recordIntent(rec);
			},
			async updateAttempt(id: string, patch: Parameters<typeof baseLedger.updateAttempt>[1]) {
				const rec = await baseLedger.updateAttempt(id, patch);
				events.push(`update:${rec.identity.nodeKey}:a${rec.identity.attemptNumber}:${rec.status}`);
				return rec;
			},
			getAttempt: baseLedger.getAttempt.bind(baseLedger),
			listNodeAttempts: baseLedger.listNodeAttempts.bind(baseLedger),
			listOpenAttempts: baseLedger.listOpenAttempts.bind(baseLedger),
		};

		const res = await new WorkflowScheduler({
			maxConcurrency: 1,
			maxTotalExpansions: 32,
			maxDepth: 4,
			bundle,
			artifacts,
			attempts: ledger,
			slots: new FakeSlotManager(),
			cancellation: createCancellationHandle(),
			commandRunner: {
				async run(req) {
					events.push(`dispatch:${req.adapter.adapterId}`);
					if (req.adapter.adapterId === "a") {
						return doneResult({ mid: artifacts.put("x-mid", "mid", { v: 1 }) });
					}
					return doneResult({ out: artifacts.put("x-out", "out", { v: 2 }) });
				},
			},
			now: mkClock(),
		}).run({
			flowId: "f-order",
			checkpoint: cp,
			inputs: { spec },
			receiptDigest: RECEIPT_DIGEST,
		});

		assert.equal(res.status, "completed");
		assert.deepEqual(events, [
			"intent:a:a1:pending",
			"update:a:a1:admitted",
			"update:a:a1:running",
			"dispatch:a",
			"update:a:a1:succeeded",
			"intent:b:a1:pending",
			"update:b:a1:running",
			"dispatch:b",
			"update:b:a1:succeeded",
		]);
	});

	test("serializes concurrent checkpoint writes without dropping updates", async () => {
		const wf: WorkflowSpec = {
			version: 1,
			id: "par-persist",
			label: "par-persist",
			isolation: "read_research",
			inputs: { spec: "SpecRef" },
			outputs: { oA: "x-out", oB: "x-out" },
			artifacts: { "x-out": { maxBytes: 10_000, format: "json" } },
			adapters: {
				a: cmdAdapter("a", { spec: "SpecRef" }, { out: "x-out" }),
				b: cmdAdapter("b", { spec: "SpecRef" }, { out: "x-out" }),
			},
			limits: { maxConcurrency: 2 },
			nodes: [
				{ id: "a", kind: "gate", via: "cmd", adapter: "a", inputs: { spec: "SpecRef" }, outputs: { out: "x-out" } },
				{ id: "b", kind: "gate", via: "cmd", adapter: "b", inputs: { spec: "SpecRef" }, outputs: { out: "x-out" } },
			],
			edges: [
				["$in.spec", "a.spec"],
				["$in.spec", "b.spec"],
				["a.out", "$out.oA"],
				["b.out", "$out.oB"],
			],
		};
		const bundle = makeBundle(wf);
		const artifacts = new FakeArtifactStore("f-serial");
		const spec = artifacts.put("SpecRef", "spec", { v: 1 });
		const cp = createWorkflowCheckpoint({
			flowId: "f-serial",
			bundle,
			receiptDigest: RECEIPT_DIGEST,
			inputHashes: computeInputHashes({ spec }),
			maxConcurrency: 2,
		});
		let inPersist = 0;
		let maxInPersist = 0;
		let lastSaved: FlowCheckpoint | undefined;
		const both = new CountLatch(2);
		const go = deferred<void>();

		const runPromise = new WorkflowScheduler({
			maxConcurrency: 2,
			maxTotalExpansions: 32,
			maxDepth: 4,
			bundle,
			artifacts,
			attempts: new CheckpointAttemptLedger({ checkpoint: cp, now: mkClock() }),
			slots: new FakeSlotManager(),
			cancellation: createCancellationHandle(),
			commandRunner: {
				async run(req) {
					both.arrive();
					await go.promise;
					return doneResult({ out: artifacts.put("x-out", req.adapter.adapterId, { ok: true }) });
				},
			},
			now: mkClock(),
		}).run({
			flowId: "f-serial",
			checkpoint: cp,
			inputs: { spec },
			receiptDigest: RECEIPT_DIGEST,
			onCheckpoint: async (snap) => {
				inPersist += 1;
				maxInPersist = Math.max(maxInPersist, inPersist);
				await Promise.resolve();
				lastSaved = snap;
				inPersist -= 1;
			},
		});
		await both.wait();
		go.resolve();
		const res = await runPromise;
		assert.equal(res.status, "completed");
		assert.equal(maxInPersist, 1);
		assert.equal(lastSaved?.nodes.a?.status, "done");
		assert.equal(lastSaved?.nodes.b?.status, "done");
	});

	test("reuses intact completed node after crash and blocks ambiguous non-idempotent effect as needs_you", async () => {
		const wf = linearWorkflow("never", "never");
		const bundle = makeBundle(wf);
		const artifacts = new FakeArtifactStore("f-crash");
		const spec = artifacts.put("SpecRef", "spec", { v: 1 });
		const cp = createWorkflowCheckpoint({
			flowId: "f-crash",
			bundle,
			receiptDigest: RECEIPT_DIGEST,
			inputHashes: computeInputHashes({ spec }),
			maxConcurrency: 1,
		});
		const slots = new FakeSlotManager();
		const ledger = new CheckpointAttemptLedger({ checkpoint: cp, now: mkClock() });

		// Run 1: a succeeds, b throws unexpectedly -> ambiguous effect!
		const calls1: string[] = [];
		const r1 = await new WorkflowScheduler({
			maxConcurrency: 1,
			maxTotalExpansions: 32,
			maxDepth: 4,
			bundle,
			artifacts,
			attempts: ledger,
			slots,
			cancellation: createCancellationHandle(),
			commandRunner: {
				async run(req) {
					calls1.push(req.adapter.adapterId);
					if (req.adapter.adapterId === "a") {
						return doneResult({ mid: artifacts.put("x-mid", "mid", { v: 1 }) });
					}
					throw new Error("simulated power loss mid-dispatch");
				},
			},
			now: mkClock(),
		}).run({
			flowId: "f-crash",
			checkpoint: cp,
			inputs: { spec },
			receiptDigest: RECEIPT_DIGEST,
		});

		assert.equal(r1.status, "needs_you");
		assert.deepEqual(calls1, ["a", "b"]);
		assert.equal(cp.nodes.a?.status, "done");
		assert.equal(cp.nodes.b?.status, "needs_you");
		const bAttempts = await ledger.listNodeAttempts("f-crash", "b");
		assert.equal(bAttempts.length, 1);
		assert.equal(bAttempts[0].status, "uncertain");
		assert.equal(bAttempts[0].effectUncertain, true);

		// Run 2 (restart without reconciliation): MUST reuse a, MUST NOT retry b!
		const calls2: string[] = [];
		const r2 = await new WorkflowScheduler({
			maxConcurrency: 1,
			maxTotalExpansions: 32,
			maxDepth: 4,
			bundle,
			artifacts,
			attempts: ledger,
			slots,
			cancellation: createCancellationHandle(),
			commandRunner: {
				async run(req) {
					calls2.push(req.adapter.adapterId);
					return doneResult({ out: artifacts.put("x-out", "out", { v: 2 }) });
				},
			},
			now: mkClock(),
		}).run({
			flowId: "f-crash",
			checkpoint: cp,
			inputs: { spec },
			receiptDigest: RECEIPT_DIGEST,
		});

		assert.equal(r2.status, "needs_you");
		assert.deepEqual(calls2, []);

		// Human reconciles b as mark_failed_safe_to_retry
		await reconcileAttempt(ledger, slots, {
			flowId: "f-crash",
			nodeKey: "b",
			attemptId: bAttempts[0].identity.attemptId,
			action: "mark_failed_safe_to_retry",
			by: "human",
			note: "confirmed child exited with no external write",
			at: "2026-12-19T01:00:00.000Z",
		});

		// Run 3: reuses a, retries b as attempt 2, completes!
		const calls3: string[] = [];
		const r3 = await new WorkflowScheduler({
			maxConcurrency: 1,
			maxTotalExpansions: 32,
			maxDepth: 4,
			bundle,
			artifacts,
			attempts: ledger,
			slots,
			cancellation: createCancellationHandle(),
			commandRunner: {
				async run(req) {
					calls3.push(`${req.adapter.adapterId}:a${req.identity.attemptNumber}`);
					return doneResult({ out: artifacts.put("x-out", "out", { v: 2 }) });
				},
			},
			now: mkClock(),
		}).run({
			flowId: "f-crash",
			checkpoint: cp,
			inputs: { spec },
			receiptDigest: RECEIPT_DIGEST,
		});

		assert.equal(r3.status, "completed");
		assert.deepEqual(calls3, ["b:a2"]);
	});

	test("retries replay-safe interrupted attempt ONLY after lease release", async () => {
		const wf = linearWorkflow("idempotent_only", "idempotent_only");
		const bundle = makeBundle(wf);
		const artifacts = new FakeArtifactStore("f-idemp");
		const spec = artifacts.put("SpecRef", "spec", { v: 1 });
		const cp = createWorkflowCheckpoint({
			flowId: "f-idemp",
			bundle,
			receiptDigest: RECEIPT_DIGEST,
			inputHashes: computeInputHashes({ spec }),
			maxConcurrency: 1,
		});
		const slots = new FakeSlotManager();
		const ledger = new CheckpointAttemptLedger({ checkpoint: cp, now: mkClock() });

		const nodeA = wf.nodes[0];
		const digestA = computeAttemptInputDigest({
			bundleSha256: bundle.manifest.bundleSha256,
			policySha256: bundle.manifest.policySha256,
			receiptDigest: RECEIPT_DIGEST,
			binding: sha256Hex(canonicalJson({ workflow: bundle.manifest.workflowSha256, bundle: bundle.manifest.bundleSha256 })),
			node: nodeA,
			subgraphHash: null,
			inputs: {
				spec: { state: "present", port: "spec", source: "$in.spec", handle: spec },
			},
		});
		const attemptIdA = createAttemptId("f-idemp", "a", 1, digestA);
		await ledger.recordIntent({
			identity: {
				flowId: "f-idemp",
				nodeKey: "a",
				attemptNumber: 1,
				attemptId: attemptIdA,
				inputDigest: digestA,
				bundleSha256: bundle.manifest.bundleSha256,
				policySha256: bundle.manifest.policySha256,
				receiptDigest: RECEIPT_DIGEST,
			},
			adapterId: "a",
			adapterKind: "command",
			replayPolicy: "idempotent_only",
			status: "running",
			resourceLeaseId: "lease-stuck",
			resourceName: "slot-a",
			startedAt: "2026-12-19T00:00:00.000Z",
		});

		// Lease still held -> MUST block as needs_you even though replayPolicy=idempotent_only!
		slots.seedLease({
			leaseId: "lease-stuck",
			repoId: bundle.manifest.repoId,
			resourceName: "slot-a",
			slotIndex: 0,
			capacity: 1,
			flowId: "f-idemp",
			attemptId: attemptIdA,
			ownerPid: 99999,
			ownerHost: "localhost",
			acquiredAt: "2026-12-19T00:00:00.000Z",
		});
		const calls1: string[] = [];
		const r1 = await new WorkflowScheduler({
			maxConcurrency: 1,
			maxTotalExpansions: 32,
			maxDepth: 4,
			bundle,
			artifacts,
			attempts: ledger,
			slots,
			cancellation: createCancellationHandle(),
			commandRunner: {
				async run(req) {
					calls1.push(req.adapter.adapterId);
					return doneResult({ mid: artifacts.put("x-mid", "mid", { v: 1 }) });
				},
			},
			now: mkClock(),
		}).run({
			flowId: "f-idemp",
			checkpoint: cp,
			inputs: { spec },
			receiptDigest: RECEIPT_DIGEST,
		});
		assert.equal(r1.status, "needs_you");
		assert.deepEqual(calls1, []);

		// Now simulate explicit operator release of the lease (and clear uncertain flag via human reconciliation or fresh idempotent attempt)
		await slots.reconcileLease({ leaseId: "lease-stuck", by: "human", note: "dead process reaped", at: "2026-12-19T00:10:00.000Z" });
		// Because r1 marked it uncertain while lease was held, re-running still blocks until reconciled — verify that safety property!
		const calls1b: string[] = [];
		const r1b = await new WorkflowScheduler({
			maxConcurrency: 1,
			maxTotalExpansions: 32,
			maxDepth: 4,
			bundle,
			artifacts,
			attempts: ledger,
			slots,
			cancellation: createCancellationHandle(),
			commandRunner: {
				async run(req) {
					calls1b.push(req.adapter.adapterId);
					return doneResult({ mid: artifacts.put("x-mid", "mid", { v: 1 }) });
				},
			},
			now: mkClock(),
		}).run({
			flowId: "f-idemp",
			checkpoint: cp,
			inputs: { spec },
			receiptDigest: RECEIPT_DIGEST,
		});
		assert.equal(r1b.status, "needs_you");
		assert.deepEqual(calls1b, []);

		// Fresh replay-safe running attempt with NO active lease retries automatically!
		const artifacts2 = new FakeArtifactStore("f-idemp-free");
		const spec2 = artifacts2.put("SpecRef", "spec", { v: 1 });
		const digestA2 = computeAttemptInputDigest({
			bundleSha256: bundle.manifest.bundleSha256,
			policySha256: bundle.manifest.policySha256,
			receiptDigest: RECEIPT_DIGEST,
			binding: sha256Hex(canonicalJson({ workflow: bundle.manifest.workflowSha256, bundle: bundle.manifest.bundleSha256 })),
			node: nodeA,
			subgraphHash: null,
			inputs: {
				spec: { state: "present", port: "spec", source: "$in.spec", handle: spec2 },
			},
		});
		const cp2 = createWorkflowCheckpoint({
			flowId: "f-idemp-free",
			bundle,
			receiptDigest: RECEIPT_DIGEST,
			inputHashes: computeInputHashes({ spec: spec2 }),
			maxConcurrency: 1,
		});
		const ledger2 = new CheckpointAttemptLedger({ checkpoint: cp2, now: mkClock() });
		const attemptIdA2 = createAttemptId("f-idemp-free", "a", 1, digestA2);
		await ledger2.recordIntent({
			identity: {
				flowId: "f-idemp-free",
				nodeKey: "a",
				attemptNumber: 1,
				attemptId: attemptIdA2,
				inputDigest: digestA2,
				bundleSha256: bundle.manifest.bundleSha256,
				policySha256: bundle.manifest.policySha256,
				receiptDigest: RECEIPT_DIGEST,
			},
			adapterId: "a",
			adapterKind: "command",
			replayPolicy: "idempotent_only",
			status: "running",
			resourceLeaseId: "lease-released",
			resourceName: "slot-a",
			startedAt: "2026-12-19T00:00:00.000Z",
		});
		const calls2: string[] = [];
		const r2 = await new WorkflowScheduler({
			maxConcurrency: 1,
			maxTotalExpansions: 32,
			maxDepth: 4,
			bundle,
			artifacts: artifacts2,
			attempts: ledger2,
			slots,
			cancellation: createCancellationHandle(),
			commandRunner: {
				async run(req) {
					calls2.push(`${req.adapter.adapterId}:a${req.identity.attemptNumber}`);
					if (req.adapter.adapterId === "a") {
						return doneResult({ mid: artifacts2.put("x-mid", "mid", { v: 1 }) });
					}
					return doneResult({ out: artifacts2.put("x-out", "out", { v: 2 }) });
				},
			},
			now: mkClock(),
		}).run({
			flowId: "f-idemp-free",
			checkpoint: cp2,
			inputs: { spec: spec2 },
			receiptDigest: RECEIPT_DIGEST,
		});
		assert.equal(r2.status, "completed");
		assert.deepEqual(calls2, ["a:a2", "b:a1"]);

		// Superseded attempt a#1 MUST be closed before retry, never left running!
		const aAttemptsAfterRetry = await ledger2.listNodeAttempts("f-idemp-free", "a");
		assert.equal(aAttemptsAfterRetry.length, 2);
		assert.equal(aAttemptsAfterRetry[0].status, "aborted");
		assert.equal(aAttemptsAfterRetry[0].errorCode, "superseded_by_retry");
		assert.equal(aAttemptsAfterRetry[0].effectUncertain, false);
		assert.equal(aAttemptsAfterRetry[1].status, "succeeded");
		assert.deepEqual(await ledger2.listOpenAttempts("f-idemp-free"), []);

		// Resume a 3rd time: MUST reuse completed a#2 and b#1 without blocking as needs_you or marking a#1 uncertain!
		const calls3: string[] = [];
		const r3 = await new WorkflowScheduler({
			maxConcurrency: 1,
			maxTotalExpansions: 32,
			maxDepth: 4,
			bundle,
			artifacts: artifacts2,
			attempts: ledger2,
			slots,
			cancellation: createCancellationHandle(),
			commandRunner: {
				async run(req) {
					calls3.push(`${req.adapter.adapterId}:a${req.identity.attemptNumber}`);
					return doneResult({ out: artifacts2.put("x-out", "out-unexpected", { v: 99 }) });
				},
			},
			now: mkClock(),
		}).run({
			flowId: "f-idemp-free",
			checkpoint: cp2,
			inputs: { spec: spec2 },
			receiptDigest: RECEIPT_DIGEST,
		});
		assert.equal(r3.status, "completed");
		assert.deepEqual(calls3, []);
		const aAttemptsAfterResume = await ledger2.listNodeAttempts("f-idemp-free", "a");
		assert.equal(aAttemptsAfterResume[0].status, "aborted");
		assert.equal(aAttemptsAfterResume[0].effectUncertain, false);
	});

	test("refuses forged/stale checkpoints, missing receiptDigest, tampered bundle, and tampered artifacts", async () => {
		const wf = linearWorkflow("never", "never");
		const bundle = makeBundle(wf);
		const artifacts = new FakeArtifactStore("f-forge");
		const spec = artifacts.put("SpecRef", "spec", { v: 1 });
		const cp = createWorkflowCheckpoint({
			flowId: "f-forge",
			bundle,
			receiptDigest: RECEIPT_DIGEST,
			inputHashes: computeInputHashes({ spec }),
			maxConcurrency: 1,
		});

		// 1. Missing/empty expected receiptDigest -> fail closed
		const missingReceipt = await new WorkflowScheduler({
			maxConcurrency: 1,
			maxTotalExpansions: 32,
			maxDepth: 4,
			bundle,
			artifacts,
			attempts: new CheckpointAttemptLedger({ checkpoint: cp, now: mkClock() }),
			slots: new FakeSlotManager(),
			cancellation: createCancellationHandle(),
			now: mkClock(),
		}).run({
			flowId: "f-forge",
			checkpoint: cp,
			inputs: { spec },
			receiptDigest: "",
		});
		assert.equal(missingReceipt.status, "failed");
		assert.match(missingReceipt.error ?? "", /receiptDigest|checkpoint_mismatch/);

		// 2. Different receiptDigest on resume -> fail closed
		const otherReceipt = checkBoundCheckpointCompatibility(cp, {
			flowId: "f-forge",
			workflowId: wf.id,
			workflowSha256: bundle.manifest.workflowSha256,
			isolation: "read_research",
			repoId: bundle.manifest.repoId,
			commitSha: bundle.manifest.commitSha,
			bundleSha256: bundle.manifest.bundleSha256,
			policySha256: bundle.manifest.policySha256,
			receiptDigest: OTHER_RECEIPT_DIGEST,
			inputHashes: computeInputHashes({ spec }),
		});
		assert.equal(otherReceipt.ok, false);

		// 3. Bundle integrity failure -> refuse to run any node
		const badBundle = makeBundle(wf, [], {
			verifyIntact: () => ({ ok: false, code: "hash_mismatch", message: "script modified", relPath: "scripts/a.mjs" }),
		});
		const artifactsBadB = new FakeArtifactStore("f-b");
		const specBadB = artifactsBadB.put("SpecRef", "spec", { v: 1 });
		const badBundleCp = createWorkflowCheckpoint({ flowId: "f-b", bundle: badBundle, receiptDigest: RECEIPT_DIGEST, inputHashes: computeInputHashes({ spec: specBadB }), maxConcurrency: 1 });
		let ran = false;
		const rBadBundle = await new WorkflowScheduler({
			maxConcurrency: 1,
			maxTotalExpansions: 32,
			maxDepth: 4,
			bundle: badBundle,
			artifacts: artifactsBadB,
			attempts: new CheckpointAttemptLedger({ checkpoint: badBundleCp, now: mkClock() }),
			slots: new FakeSlotManager(),
			cancellation: createCancellationHandle(),
			commandRunner: {
				async run() {
					ran = true;
					return doneResult({});
				},
			},
		}).run({
			flowId: "f-b",
			checkpoint: badBundleCp,
			inputs: { spec: specBadB },
			receiptDigest: RECEIPT_DIGEST,
		});
		assert.equal(rBadBundle.status, "failed");
		assert.equal(ran, false);
		assert.match(rBadBundle.error ?? "", /bundle_tampered/);

		// 4. Tampered output artifact on resume -> MUST NOT reuse!
		const ledger = new CheckpointAttemptLedger({ checkpoint: cp, now: mkClock() });
		let midHandle!: ArtifactHandle;
		const rOk = await new WorkflowScheduler({
			maxConcurrency: 1,
			maxTotalExpansions: 32,
			maxDepth: 4,
			bundle,
			artifacts,
			attempts: ledger,
			slots: new FakeSlotManager(),
			cancellation: createCancellationHandle(),
			commandRunner: {
				async run(req) {
					if (req.adapter.adapterId === "a") {
						midHandle = artifacts.put("x-mid", "mid", { v: 1 });
						return doneResult({ mid: midHandle });
					}
					return doneResult({ out: artifacts.put("x-out", "out", { v: 2 }) });
				},
			},
			now: mkClock(),
		}).run({
			flowId: "f-forge",
			checkpoint: cp,
			inputs: { spec },
			receiptDigest: RECEIPT_DIGEST,
		});
		assert.equal(rOk.status, "completed");

		artifacts.tamper(midHandle, "FORGED");
		const rTampered = await new WorkflowScheduler({
			maxConcurrency: 1,
			maxTotalExpansions: 32,
			maxDepth: 4,
			bundle,
			artifacts,
			attempts: ledger,
			slots: new FakeSlotManager(),
			cancellation: createCancellationHandle(),
			commandRunner: {
				async run() {
					return doneResult({ out: artifacts.put("x-out", "out-2", { v: 3 }) });
				},
			},
			now: mkClock(),
		}).run({
			flowId: "f-forge",
			checkpoint: cp,
			inputs: { spec },
			receiptDigest: RECEIPT_DIGEST,
		});
		assert.equal(rTampered.status, "failed");
		assert.match(rTampered.error ?? "", /hash_mismatch|tamper|artifact/);

		// 5. Forged checkpoint claiming node done with no attempt record -> rejected!
		const artifactsForged = new FakeArtifactStore("f-forged-node");
		const specForged = artifactsForged.put("SpecRef", "spec", { v: 1 });
		const cpForged = createWorkflowCheckpoint({
			flowId: "f-forged-node",
			bundle,
			receiptDigest: RECEIPT_DIGEST,
			inputHashes: computeInputHashes({ spec: specForged }),
			maxConcurrency: 1,
		});
		const fakeMid = artifactsForged.put("x-mid", "fake-mid", { forged: true });
		cpForged.nodes.a = { nodeId: "a", status: "done", outputs: { mid: fakeMid } };
		const rForgedNode = await new WorkflowScheduler({
			maxConcurrency: 1,
			maxTotalExpansions: 32,
			maxDepth: 4,
			bundle,
			artifacts: artifactsForged,
			attempts: new CheckpointAttemptLedger({ checkpoint: cpForged, now: mkClock() }),
			slots: new FakeSlotManager(),
			cancellation: createCancellationHandle(),
			commandRunner: {
				async run() {
					return doneResult({ out: artifactsForged.put("x-out", "out-forged", { v: 99 }) });
				},
			},
			now: mkClock(),
		}).run({
			flowId: "f-forged-node",
			checkpoint: cpForged,
			inputs: { spec: specForged },
			receiptDigest: RECEIPT_DIGEST,
		});
		assert.equal(rForgedNode.status, "failed");
		assert.match(rForgedNode.error ?? "", /forged_checkpoint|attempt/);

		// 6. Forged agent attempt claiming replayPolicy: "idempotent_only" -> rejected!
		const forgedAgentAttempt = validateAttemptRecord({
			identity: {
				flowId: "f-x",
				nodeKey: "p",
				attemptNumber: 1,
				attemptId: "att-1",
				inputDigest: sha256Hex("in"),
				bundleSha256: bundle.manifest.bundleSha256,
				policySha256: bundle.manifest.policySha256,
				receiptDigest: RECEIPT_DIGEST,
			},
			adapterId: "p",
			adapterKind: "agent",
			replayPolicy: "idempotent_only",
			status: "running",
		});
		assert.equal(forgedAgentAttempt.ok, false);

		// 7. classifyNodeAttempts fails closed on missing receiptDigest
		const missingDigestCls = classifyNodeAttempts({
			attempts: [],
			flowId: "f-x",
			nodeKey: "a",
			bundleSha256: bundle.manifest.bundleSha256,
			policySha256: bundle.manifest.policySha256,
			receiptDigest: "",
			inputDigest: sha256Hex("in"),
			effectiveReplayPolicy: "idempotent_only",
			activeLeaseAttemptIds: new Set(),
		});
		assert.equal(missingDigestCls.action, "fail");
	});
});

// 6. Additional edge cases: ledger invariants, forged verdicts, repeat resume, bounds -

describe("WorkflowScheduler & AttemptLedger: edge cases and security boundaries", () => {
	test("CheckpointAttemptLedger enforces uniqueness, immutable identity, and legal transitions", async () => {
		const wf: WorkflowSpec = {
			version: 1,
			id: "ledger-wf",
			label: "ledger-wf",
			isolation: "read_research",
			inputs: { spec: "SpecRef" },
			outputs: { out: "x-out" },
			artifacts: { "x-out": { maxBytes: 1000, format: "json" } },
			adapters: { a: cmdAdapter("a", { spec: "SpecRef" }, { out: "x-out" }) },
			nodes: [{ id: "a", kind: "gate", via: "cmd", adapter: "a", inputs: { spec: "SpecRef" }, outputs: { out: "x-out" } }],
			edges: [["$in.spec", "a.spec"], ["a.out", "$out.out"]],
		};
		const bundle = makeBundle(wf);
		const cp = createWorkflowCheckpoint({
			flowId: "f-ledger",
			bundle,
			receiptDigest: RECEIPT_DIGEST,
			inputHashes: {},
			maxConcurrency: 1,
		});
		const ledger = new CheckpointAttemptLedger({ checkpoint: cp, now: mkClock() });
		const rec = {
			identity: {
				flowId: "f-ledger",
				nodeKey: "a",
				attemptNumber: 1,
				attemptId: "att-1",
				inputDigest: sha256Hex("in"),
				bundleSha256: bundle.manifest.bundleSha256,
				policySha256: bundle.manifest.policySha256,
				receiptDigest: RECEIPT_DIGEST,
			},
			adapterId: "a",
			adapterKind: "command" as const,
			replayPolicy: "never" as const,
			status: "pending" as const,
		};
		await ledger.recordIntent(rec);
		await assert.rejects(() => ledger.recordIntent(rec), /duplicate_attempt/);
		await assert.rejects(
			() => ledger.updateAttempt("att-1", { identity: { ...rec.identity, attemptNumber: 2 } }),
			/immutable_attempt_identity/,
		);
		await ledger.updateAttempt("att-1", { status: "running" });
		await ledger.updateAttempt("att-1", { status: "succeeded" });
		await assert.rejects(() => ledger.updateAttempt("att-1", { status: "running" }), /invalid_attempt_transition/);
	});

	test("recordIntent failure prevents dispatch completely", async () => {
		const wf: WorkflowSpec = {
			version: 1,
			id: "intent-fail",
			label: "intent-fail",
			isolation: "read_research",
			inputs: { spec: "SpecRef" },
			outputs: { out: "x-out" },
			artifacts: { "x-out": { maxBytes: 1000, format: "json" } },
			adapters: { a: cmdAdapter("a", { spec: "SpecRef" }, { out: "x-out" }) },
			nodes: [{ id: "a", kind: "gate", via: "cmd", adapter: "a", inputs: { spec: "SpecRef" }, outputs: { out: "x-out" } }],
			edges: [["$in.spec", "a.spec"], ["a.out", "$out.out"]],
		};
		const bundle = makeBundle(wf);
		const artifacts = new FakeArtifactStore("f-ifail");
		const spec = artifacts.put("SpecRef", "spec", { v: 1 });
		const cp = createWorkflowCheckpoint({
			flowId: "f-ifail",
			bundle,
			receiptDigest: RECEIPT_DIGEST,
			inputHashes: computeInputHashes({ spec }),
			maxConcurrency: 1,
		});
		let dispatched = false;
		const failingLedger = new CheckpointAttemptLedger({
			checkpoint: cp,
			persist: async () => {
				throw new Error("disk full before dispatch");
			},
			now: mkClock(),
		});
		await assert.rejects(
			() =>
				new WorkflowScheduler({
					maxConcurrency: 1,
					maxTotalExpansions: 32,
					maxDepth: 4,
					bundle,
					artifacts,
					attempts: failingLedger,
					slots: new FakeSlotManager(),
					cancellation: createCancellationHandle(),
					commandRunner: {
						async run() {
							dispatched = true;
							return doneResult({ out: artifacts.put("x-out", "out", { ok: true }) });
						},
					},
				}).run({
					flowId: "f-ifail",
					checkpoint: cp,
					inputs: { spec },
					receiptDigest: RECEIPT_DIGEST,
				}),
			/disk full before dispatch/,
		);
		assert.equal(dispatched, false);
	});

	test("runner verdict claim mismatching verified artifact fails closed", async () => {
		const wf: WorkflowSpec = {
			version: 1,
			id: "forged-verdict",
			label: "forged-verdict",
			isolation: "read_research",
			inputs: { spec: "SpecRef" },
			outputs: { verdict: "VerdictRef" },
			adapters: { g: cmdAdapter("g", { spec: "SpecRef" }, { verdict: "VerdictRef" }) },
			nodes: [{ id: "g", kind: "gate", via: "cmd", adapter: "g", inputs: { spec: "SpecRef" }, outputs: { verdict: "VerdictRef" } }],
			edges: [["$in.spec", "g.spec"], ["g.verdict", "$out.verdict"]],
		};
		const bundle = makeBundle(wf);
		const artifacts = new FakeArtifactStore("f-fv");
		const spec = artifacts.put("SpecRef", "spec", { v: 1 });
		const cp = createWorkflowCheckpoint({
			flowId: "f-fv",
			bundle,
			receiptDigest: RECEIPT_DIGEST,
			inputHashes: computeInputHashes({ spec }),
			maxConcurrency: 1,
		});
		const res = await new WorkflowScheduler({
			maxConcurrency: 1,
			maxTotalExpansions: 32,
			maxDepth: 4,
			bundle,
			artifacts,
			attempts: new CheckpointAttemptLedger({ checkpoint: cp, now: mkClock() }),
			slots: new FakeSlotManager(),
			cancellation: createCancellationHandle(),
			commandRunner: {
				async run() {
					const actual: VerdictRef = { v: 1, status: "reject", summary: "actually failed" };
					const forged: VerdictRef = { v: 1, status: "pass", summary: "spoofed pass" };
					return doneResult({ verdict: artifacts.put("VerdictRef", "v", actual) }, { verdict: forged });
				},
			},
			now: mkClock(),
		}).run({
			flowId: "f-fv",
			checkpoint: cp,
			inputs: { spec },
			receiptDigest: RECEIPT_DIGEST,
		});
		assert.equal(res.status, "failed");
		assert.match(res.error ?? "", /invalid_verdict|does not match verified artifact/);
	});

	test("checkBoundCheckpointCompatibility rejects missing identity fields and swapped attempt keys", () => {
		const wf: WorkflowSpec = {
			version: 1,
			id: "compat-wf",
			label: "compat-wf",
			isolation: "read_research",
			inputs: { spec: "SpecRef" },
			outputs: { out: "x-out" },
			artifacts: { "x-out": { maxBytes: 1000, format: "json" } },
			adapters: { a: cmdAdapter("a", { spec: "SpecRef" }, { out: "x-out" }) },
			nodes: [{ id: "a", kind: "gate", via: "cmd", adapter: "a", inputs: { spec: "SpecRef" }, outputs: { out: "x-out" } }],
			edges: [["$in.spec", "a.spec"], ["a.out", "$out.out"]],
		};
		const bundle = makeBundle(wf);
		const cp = createWorkflowCheckpoint({
			flowId: "f-compat",
			bundle,
			receiptDigest: RECEIPT_DIGEST,
			inputHashes: { spec: sha256Hex("s") },
			maxConcurrency: 1,
		});
		const baseExpected = {
			flowId: "f-compat",
			workflowId: wf.id,
			workflowSha256: bundle.manifest.workflowSha256,
			isolation: "read_research" as const,
			repoId: bundle.manifest.repoId,
			commitSha: bundle.manifest.commitSha,
			bundleSha256: bundle.manifest.bundleSha256,
			policySha256: bundle.manifest.policySha256,
			receiptDigest: RECEIPT_DIGEST,
			inputHashes: { spec: sha256Hex("s") },
		};
		assert.equal(checkBoundCheckpointCompatibility(cp, baseExpected).ok, true);
		assert.equal(checkBoundCheckpointCompatibility(cp, { ...baseExpected, receiptDigest: undefined }).ok, false);
		assert.equal(checkBoundCheckpointCompatibility(cp, { ...baseExpected, repoId: undefined }).ok, false);
		assert.equal(checkBoundCheckpointCompatibility(cp, { ...baseExpected, bundleSha256: undefined }).ok, false);
		assert.equal(checkBoundCheckpointCompatibility(cp, { ...baseExpected, inputHashes: undefined }).ok, false);

		// Swapped attempt map key must fail!
		cp.workflowMeta!.attempts = {
			"wrong-key": {
				identity: {
					flowId: "f-compat",
					nodeKey: "a",
					attemptNumber: 1,
					attemptId: "real-id",
					inputDigest: sha256Hex("in"),
					bundleSha256: bundle.manifest.bundleSha256,
					policySha256: bundle.manifest.policySha256,
					receiptDigest: RECEIPT_DIGEST,
				},
				replayPolicy: "never",
				status: "succeeded",
			},
		};
		assert.equal(checkBoundCheckpointCompatibility(cp, baseExpected).ok, false);
	});

	test("resuming repeat loop reuses iteration 1 and runs only interrupted iteration 2", async () => {
		const body: SubGraphSpec = {
			version: 1,
			id: "rep-res-body",
			label: "rep-res-body",
			inputs: { draft: "x-draft" },
			outputs: { draft: "x-draft", verdict: "VerdictRef" },
			artifacts: { "x-draft": { maxBytes: 10_000, format: "json" } },
			adapters: {
				step: cmdAdapter("step", { draft: "x-draft" }, { draft: "x-draft", verdict: "VerdictRef" }, { replayPolicy: "idempotent_only" }),
			},
			nodes: [
				{ id: "step", kind: "gate", via: "cmd", adapter: "step", inputs: { draft: "x-draft" }, outputs: { draft: "x-draft", verdict: "VerdictRef" } },
			],
			edges: [
				["$in.draft", "step.draft"],
				["step.draft", "$out.draft"],
				["step.verdict", "$out.verdict"],
			],
		};
		const wf: WorkflowSpec = {
			version: 1,
			id: "rep-res",
			label: "rep-res",
			isolation: "read_research",
			inputs: { seed: "x-draft" },
			outputs: { finalDraft: "x-draft", finalVerdict: "VerdictRef" },
			artifacts: { "x-draft": { maxBytes: 10_000, format: "json" } },
			nodes: [
				{
					id: "loop",
					kind: "loop",
					over: "repeat",
					subgraph: "rep-res-body",
					inputs: { seed: "x-draft" },
					outputs: { finalDraft: "x-draft", finalVerdict: "VerdictRef" },
					repeat: {
						maxIterations: 3,
						untilVerdict: "verdict",
						carry: { draft: "draft" },
						initialInputs: { seed: "draft" },
						finalOutputs: { draft: "finalDraft", verdict: "finalVerdict" },
					},
				},
			],
			edges: [
				["$in.seed", "loop.seed"],
				["loop.finalDraft", "$out.finalDraft"],
				["loop.finalVerdict", "$out.finalVerdict"],
			],
		};
		const bundle = makeBundle(wf, [body]);
		const artifacts = new FakeArtifactStore("f-rep-res");
		const seed = artifacts.put("x-draft", "seed", { iter: 0 });
		const cp = createWorkflowCheckpoint({
			flowId: "f-rep-res",
			bundle,
			receiptDigest: RECEIPT_DIGEST,
			inputHashes: computeInputHashes({ seed }),
			maxConcurrency: 1,
		});
		const ledger = new CheckpointAttemptLedger({ checkpoint: cp, now: mkClock() });
		const slots = new FakeSlotManager();

		// Run 1: iter 1 rejects cleanly, iter 2 fails cleanly (idempotent_only)
		const calls1: number[] = [];
		const r1 = await new WorkflowScheduler({
			maxConcurrency: 1,
			maxTotalExpansions: 64,
			maxDepth: 4,
			bundle,
			artifacts,
			attempts: ledger,
			slots,
			cancellation: createCancellationHandle(),
			commandRunner: {
				async run(req) {
					const iter = req.identity.iteration!;
					calls1.push(iter);
					if (iter === 2) {
						return { status: "failed", code: "transient", error: "transient error", exitCode: 1, durationMs: 1 };
					}
					const v: VerdictRef = { v: 1, status: "reject", summary: `iter ${iter}` };
					return rejectedResult(
						{ draft: artifacts.put("x-draft", `d-${iter}`, { iter }), verdict: artifacts.put("VerdictRef", `v-${iter}`, v) },
						{ verdict: v },
					);
				},
			},
			now: mkClock(),
		}).run({
			flowId: "f-rep-res",
			checkpoint: cp,
			inputs: { seed },
			receiptDigest: RECEIPT_DIGEST,
		});
		assert.equal(r1.status, "failed");
		assert.deepEqual(calls1, [1, 2]);

		// Run 2: MUST reuse iter 1, retry iter 2, pass early!
		const calls2: string[] = [];
		const r2 = await new WorkflowScheduler({
			maxConcurrency: 1,
			maxTotalExpansions: 64,
			maxDepth: 4,
			bundle,
			artifacts,
			attempts: ledger,
			slots,
			cancellation: createCancellationHandle(),
			commandRunner: {
				async run(req) {
					const iter = req.identity.iteration!;
					calls2.push(`i${iter}:a${req.identity.attemptNumber}`);
					const v: VerdictRef = { v: 1, status: "pass", summary: `iter ${iter} passed` };
					return doneResult(
						{ draft: artifacts.put("x-draft", `d-${iter}-ok`, { iter }), verdict: artifacts.put("VerdictRef", `v-${iter}-ok`, v) },
						{ verdict: v },
					);
				},
			},
			now: mkClock(),
		}).run({
			flowId: "f-rep-res",
			checkpoint: cp,
			inputs: { seed },
			receiptDigest: RECEIPT_DIGEST,
		});
		assert.equal(r2.status, "completed");
		assert.deepEqual(calls2, ["i2:a2"]);
		assert.equal(r2.outputs.finalDraft.id, "d-2-ok");
	});

	test("changed-inputs retry closes superseded open idempotent attempt and subsequent resume reuses cleanly", async () => {
		const wf: WorkflowSpec = {
			version: 1,
			id: "changed-in-retry",
			label: "changed-in-retry",
			isolation: "read_research",
			inputs: { spec: "SpecRef" },
			outputs: { out: "x-out" },
			artifacts: {
				"x-mid": { maxBytes: 10_000, format: "json" },
				"x-out": { maxBytes: 10_000, format: "json" },
			},
			adapters: {
				a: cmdAdapter("a", { spec: "SpecRef" }, { mid: "x-mid" }, { replayPolicy: "idempotent_only" }),
				b: cmdAdapter("b", { mid: "x-mid" }, { out: "x-out" }, { replayPolicy: "idempotent_only" }),
			},
			nodes: [
				{ id: "a", kind: "gate", via: "cmd", adapter: "a", inputs: { spec: "SpecRef" }, outputs: { mid: "x-mid" } },
				{ id: "b", kind: "gate", via: "cmd", adapter: "b", inputs: { mid: "x-mid" }, outputs: { out: "x-out" } },
			],
			edges: [
				["$in.spec", "a.spec"],
				["a.mid", "b.mid"],
				["b.out", "$out.out"],
			],
		};
		const bundle = makeBundle(wf);
		const artifacts = new FakeArtifactStore("f-changed-retry");
		const spec = artifacts.put("SpecRef", "spec", { v: 1 });
		const cp = createWorkflowCheckpoint({
			flowId: "f-changed-retry",
			bundle,
			receiptDigest: RECEIPT_DIGEST,
			inputHashes: computeInputHashes({ spec }),
			maxConcurrency: 1,
		});
		const ledger = new CheckpointAttemptLedger({ checkpoint: cp, now: mkClock() });
		const slots = new FakeSlotManager();
		const binding = sha256Hex(canonicalJson({ workflow: bundle.manifest.workflowSha256, bundle: bundle.manifest.bundleSha256 }));
		const oldMid = artifacts.put("x-mid", "old-mid", { v: 0 });
		const oldBDigest = computeAttemptInputDigest({
			bundleSha256: bundle.manifest.bundleSha256,
			policySha256: bundle.manifest.policySha256,
			receiptDigest: RECEIPT_DIGEST,
			binding,
			node: wf.nodes[1],
			subgraphHash: null,
			inputs: { mid: { state: "present", port: "mid", source: "a", handle: oldMid } },
		});
		// Seed an interrupted idempotent_only attempt on b for an OLD upstream input.
		await ledger.recordIntent({
			identity: {
				flowId: "f-changed-retry",
				nodeKey: "b",
				attemptNumber: 1,
				attemptId: createAttemptId("f-changed-retry", "b", 1, oldBDigest),
				inputDigest: oldBDigest,
				bundleSha256: bundle.manifest.bundleSha256,
				policySha256: bundle.manifest.policySha256,
				receiptDigest: RECEIPT_DIGEST,
			},
			adapterId: "b",
			adapterKind: "command",
			replayPolicy: "idempotent_only",
			status: "running",
			startedAt: "2026-12-19T00:00:00.000Z",
		});

		const calls1: string[] = [];
		const r1 = await new WorkflowScheduler({
			maxConcurrency: 1,
			maxTotalExpansions: 32,
			maxDepth: 4,
			bundle,
			artifacts,
			attempts: ledger,
			slots,
			cancellation: createCancellationHandle(),
			commandRunner: {
				async run(req) {
					calls1.push(`${req.adapter.adapterId}:a${req.identity.attemptNumber}`);
					if (req.adapter.adapterId === "a") {
						return doneResult({ mid: artifacts.put("x-mid", "new-mid", { v: 1 }) });
					}
					return doneResult({ out: artifacts.put("x-out", "new-out", { v: 2 }) });
				},
			},
			now: mkClock(),
		}).run({
			flowId: "f-changed-retry",
			checkpoint: cp,
			inputs: { spec },
			receiptDigest: RECEIPT_DIGEST,
		});
		assert.equal(r1.status, "completed");
		assert.deepEqual(calls1, ["a:a1", "b:a2"]);

		const bAttempts = await ledger.listNodeAttempts("f-changed-retry", "b");
		assert.equal(bAttempts.length, 2);
		assert.equal(bAttempts[0].status, "aborted");
		assert.equal(bAttempts[0].errorCode, "superseded_by_retry");
		assert.equal(bAttempts[0].effectUncertain, false);
		assert.equal(bAttempts[1].status, "succeeded");
		assert.deepEqual(await ledger.listOpenAttempts("f-changed-retry"), []);

		// Resume again: MUST complete with zero runner calls.
		const calls2: string[] = [];
		const r2 = await new WorkflowScheduler({
			maxConcurrency: 1,
			maxTotalExpansions: 32,
			maxDepth: 4,
			bundle,
			artifacts,
			attempts: ledger,
			slots,
			cancellation: createCancellationHandle(),
			commandRunner: {
				async run(req) {
					calls2.push(req.adapter.adapterId);
					return doneResult({});
				},
			},
			now: mkClock(),
		}).run({
			flowId: "f-changed-retry",
			checkpoint: cp,
			inputs: { spec },
			receiptDigest: RECEIPT_DIGEST,
		});
		assert.equal(r2.status, "completed");
		assert.deepEqual(calls2, []);
	});

	test("scheduler defaults to sequential execution (1) when workflow declares no maxConcurrency even with cap > 1", async () => {
		const wf: WorkflowSpec = {
			version: 1,
			id: "default-seq",
			label: "default-seq",
			isolation: "read_research",
			inputs: { spec: "SpecRef" },
			outputs: { oA: "x-out", oB: "x-out" },
			artifacts: { "x-out": { maxBytes: 10_000, format: "json" } },
			adapters: {
				a: cmdAdapter("a", { spec: "SpecRef" }, { out: "x-out" }),
				b: cmdAdapter("b", { spec: "SpecRef" }, { out: "x-out" }),
			},
			// Intentionally NO maxConcurrency and NO limits.maxConcurrency!
			nodes: [
				{ id: "a", kind: "gate", via: "cmd", adapter: "a", inputs: { spec: "SpecRef" }, outputs: { out: "x-out" } },
				{ id: "b", kind: "gate", via: "cmd", adapter: "b", inputs: { spec: "SpecRef" }, outputs: { out: "x-out" } },
			],
			edges: [
				["$in.spec", "a.spec"],
				["$in.spec", "b.spec"],
				["a.out", "$out.oA"],
				["b.out", "$out.oB"],
			],
		};
		const bundle = makeBundle(wf);
		const artifacts = new FakeArtifactStore("f-def-seq");
		const spec = artifacts.put("SpecRef", "spec", { v: 1 });
		const cp = createWorkflowCheckpoint({
			flowId: "f-def-seq",
			bundle,
			receiptDigest: RECEIPT_DIGEST,
			inputHashes: computeInputHashes({ spec }),
			maxConcurrency: 4,
		});

		const inA = deferred<void>();
		const releaseA = deferred<void>();
		const started: string[] = [];
		let active = 0;
		let peak = 0;

		const runPromise = new WorkflowScheduler({
			maxConcurrency: 4, // Trusted cap > 1 must NOT grant parallelism!
			maxTotalExpansions: 32,
			maxDepth: 4,
			bundle,
			artifacts,
			attempts: new CheckpointAttemptLedger({ checkpoint: cp, now: mkClock() }),
			slots: new FakeSlotManager(),
			cancellation: createCancellationHandle(),
			commandRunner: {
				async run(req) {
					started.push(req.adapter.adapterId);
					active += 1;
					peak = Math.max(peak, active);
					if (req.adapter.adapterId === "a") {
						inA.resolve();
						await releaseA.promise;
					}
					active -= 1;
					return doneResult({ out: artifacts.put("x-out", `out-${req.adapter.adapterId}`, { id: req.adapter.adapterId }) });
				},
			},
			now: mkClock(),
		}).run({
			flowId: "f-def-seq",
			checkpoint: cp,
			inputs: { spec },
			receiptDigest: RECEIPT_DIGEST,
		});

		await inA.promise;
		// Yield several microtasks while `a` is paused: `b` MUST NOT have started!
		await Promise.resolve();
		await Promise.resolve();
		await Promise.resolve();
		assert.deepEqual(started, ["a"]);
		releaseA.resolve();

		const res = await runPromise;
		assert.equal(res.status, "completed");
		assert.equal(peak, 1);
		assert.deepEqual(started, ["a", "b"]);
		assert.equal(cp.workflowMeta?.maxConcurrency, 1);
	});

	test("failing to close a superseded open attempt prevents recording a second open attempt", async () => {
		const wf: WorkflowSpec = {
			version: 1,
			id: "close-fail",
			label: "close-fail",
			isolation: "read_research",
			inputs: { spec: "SpecRef" },
			outputs: { out: "x-out" },
			artifacts: { "x-out": { maxBytes: 10_000, format: "json" } },
			adapters: {
				a: cmdAdapter("a", { spec: "SpecRef" }, { out: "x-out" }, { replayPolicy: "idempotent_only" }),
			},
			nodes: [{ id: "a", kind: "gate", via: "cmd", adapter: "a", inputs: { spec: "SpecRef" }, outputs: { out: "x-out" } }],
			edges: [["$in.spec", "a.spec"], ["a.out", "$out.out"]],
		};
		const bundle = makeBundle(wf);
		const artifacts = new FakeArtifactStore("f-close-fail");
		const spec = artifacts.put("SpecRef", "spec", { v: 1 });
		const cp = createWorkflowCheckpoint({
			flowId: "f-close-fail",
			bundle,
			receiptDigest: RECEIPT_DIGEST,
			inputHashes: computeInputHashes({ spec }),
			maxConcurrency: 1,
		});
		const baseLedger = new CheckpointAttemptLedger({ checkpoint: cp, now: mkClock() });
		const binding = sha256Hex(canonicalJson({ workflow: bundle.manifest.workflowSha256, bundle: bundle.manifest.bundleSha256 }));
		const digestA = computeAttemptInputDigest({
			bundleSha256: bundle.manifest.bundleSha256,
			policySha256: bundle.manifest.policySha256,
			receiptDigest: RECEIPT_DIGEST,
			binding,
			node: wf.nodes[0],
			subgraphHash: null,
			inputs: { spec: { state: "present", port: "spec", source: "$in.spec", handle: spec } },
		});
		await baseLedger.recordIntent({
			identity: {
				flowId: "f-close-fail",
				nodeKey: "a",
				attemptNumber: 1,
				attemptId: createAttemptId("f-close-fail", "a", 1, digestA),
				inputDigest: digestA,
				bundleSha256: bundle.manifest.bundleSha256,
				policySha256: bundle.manifest.policySha256,
				receiptDigest: RECEIPT_DIGEST,
			},
			adapterId: "a",
			adapterKind: "command",
			replayPolicy: "idempotent_only",
			status: "running",
			startedAt: "2026-12-19T00:00:00.000Z",
		});

		let recordIntentCalls = 0;
		let dispatched = false;
		const failingCloseLedger = {
			async recordIntent(rec: Parameters<typeof baseLedger.recordIntent>[0]) {
				recordIntentCalls += 1;
				return baseLedger.recordIntent(rec);
			},
			async updateAttempt() {
				throw new Error("ledger write failed while closing superseded attempt");
			},
			getAttempt: baseLedger.getAttempt.bind(baseLedger),
			listNodeAttempts: baseLedger.listNodeAttempts.bind(baseLedger),
			listOpenAttempts: baseLedger.listOpenAttempts.bind(baseLedger),
		};

		await assert.rejects(
			() =>
				new WorkflowScheduler({
					maxConcurrency: 1,
					maxTotalExpansions: 32,
					maxDepth: 4,
					bundle,
					artifacts,
					attempts: failingCloseLedger,
					slots: new FakeSlotManager(),
					cancellation: createCancellationHandle(),
					commandRunner: {
						async run() {
							dispatched = true;
							return doneResult({});
						},
					},
					now: mkClock(),
				}).run({
					flowId: "f-close-fail",
					checkpoint: cp,
					inputs: { spec },
					receiptDigest: RECEIPT_DIGEST,
				}),
			/ledger write failed while closing superseded attempt/,
		);
		assert.equal(recordIntentCalls, 0);
		assert.equal(dispatched, false);
		assert.equal((await baseLedger.listOpenAttempts("f-close-fail")).length, 1);
	});

	test("enforces manifest.effectiveLimits for concurrency, depth, and expansions over caller options", async () => {
		// 1. Concurrency cap in manifest.effectiveLimits overrides higher caller and spec limits.
		const wf3: WorkflowSpec = {
			version: 1,
			id: "eff-three-way",
			label: "eff-three-way",
			isolation: "read_research",
			inputs: { spec: "SpecRef" },
			outputs: { report: "x-report" },
			artifacts: {
				"x-out": { maxBytes: 10_000, format: "json" },
				"x-report": { maxBytes: 10_000, format: "json" },
			},
			adapters: {
				a: cmdAdapter("a", { spec: "SpecRef" }, { out: "x-out" }),
				b: cmdAdapter("b", { spec: "SpecRef" }, { out: "x-out" }),
				c: cmdAdapter("c", { spec: "SpecRef" }, { out: "x-out" }),
				join: cmdAdapter("join", { a: "x-out", b: "x-out", c: "x-out" }, { report: "x-report" }),
			},
			limits: { maxConcurrency: 3 },
			nodes: [
				{ id: "a", kind: "gate", via: "cmd", adapter: "a", inputs: { spec: "SpecRef" }, outputs: { out: "x-out" } },
				{ id: "b", kind: "gate", via: "cmd", adapter: "b", inputs: { spec: "SpecRef" }, outputs: { out: "x-out" } },
				{ id: "c", kind: "gate", via: "cmd", adapter: "c", inputs: { spec: "SpecRef" }, outputs: { out: "x-out" } },
				{ id: "join", kind: "gate", via: "cmd", adapter: "join", inputs: { a: "x-out", b: "x-out", c: "x-out" }, outputs: { report: "x-report" } },
			],
			edges: [
				["$in.spec", "a.spec"],
				["$in.spec", "b.spec"],
				["$in.spec", "c.spec"],
				["a.out", "join.a"],
				["b.out", "join.b"],
				["c.out", "join.c"],
				["join.report", "$out.report"],
			],
		};
		const bundleConc = makeBundle(wf3, [], { effectiveLimits: { maxConcurrency: 2 } });
		const artifactsConc = new FakeArtifactStore("f-eff-conc");
		const specConc = artifactsConc.put("SpecRef", "spec", { v: 1 });
		const cpConc = createWorkflowCheckpoint({
			flowId: "f-eff-conc",
			bundle: bundleConc,
			receiptDigest: RECEIPT_DIGEST,
			inputHashes: computeInputHashes({ spec: specConc }),
			maxConcurrency: 4,
		});
		const twoActive = new CountLatch(2);
		const gateAB = deferred<void>();
		let active = 0;
		let peak = 0;
		const concPromise = new WorkflowScheduler({
			maxConcurrency: 4, // Caller tries to raise approved limit of 2.
			maxTotalExpansions: 64,
			maxDepth: 8,
			bundle: bundleConc,
			artifacts: artifactsConc,
			attempts: new CheckpointAttemptLedger({ checkpoint: cpConc, now: mkClock() }),
			slots: new FakeSlotManager(),
			cancellation: createCancellationHandle(),
			commandRunner: {
				async run(req) {
					if (req.adapter.adapterId === "join") {
						return doneResult({ report: artifactsConc.put("x-report", "report", { ok: true }) });
					}
					active += 1;
					peak = Math.max(peak, active);
					if (req.adapter.adapterId === "a" || req.adapter.adapterId === "b") {
						twoActive.arrive();
						await gateAB.promise;
					}
					active -= 1;
					return doneResult({ out: artifactsConc.put("x-out", `out-${req.adapter.adapterId}`, { id: req.adapter.adapterId }) });
				},
			},
			now: mkClock(),
		}).run({
			flowId: "f-eff-conc",
			checkpoint: cpConc,
			inputs: { spec: specConc },
			receiptDigest: RECEIPT_DIGEST,
		});
		await twoActive.wait();
		assert.equal(active, 2);
		gateAB.resolve();
		const concRes = await concPromise;
		assert.equal(concRes.status, "completed");
		assert.equal(peak, 2);
		assert.equal(cpConc.workflowMeta?.maxConcurrency, 2);

		// 2. Depth cap in manifest.effectiveLimits blocks deeper nesting even when caller allows maxDepth=8.
		const innerSg: SubGraphSpec = {
			version: 1,
			id: "inner-sg",
			label: "inner-sg",
			inputs: { spec: "SpecRef" },
			outputs: { out: "x-out" },
			artifacts: { "x-out": { maxBytes: 10_000, format: "json" } },
			adapters: { leaf: cmdAdapter("leaf", { spec: "SpecRef" }, { out: "x-out" }) },
			nodes: [{ id: "leaf", kind: "gate", via: "cmd", adapter: "leaf", inputs: { spec: "SpecRef" }, outputs: { out: "x-out" } }],
			edges: [["$in.spec", "leaf.spec"], ["leaf.out", "$out.out"]],
		};
		const outerSg: SubGraphSpec = {
			version: 1,
			id: "outer-sg",
			label: "outer-sg",
			inputs: { spec: "SpecRef" },
			outputs: { out: "x-out" },
			artifacts: { "x-out": { maxBytes: 10_000, format: "json" } },
			nodes: [{ id: "inner", kind: "loop", over: "once", subgraph: "inner-sg", inputs: { spec: "SpecRef" }, outputs: { out: "x-out" } }],
			edges: [["$in.spec", "inner.spec"], ["inner.out", "$out.out"]],
		};
		const depthWf: WorkflowSpec = {
			version: 1,
			id: "depth-wf",
			label: "depth-wf",
			isolation: "read_research",
			inputs: { spec: "SpecRef" },
			outputs: { out: "x-out" },
			artifacts: { "x-out": { maxBytes: 10_000, format: "json" } },
			nodes: [{ id: "outer", kind: "loop", over: "once", subgraph: "outer-sg", inputs: { spec: "SpecRef" }, outputs: { out: "x-out" } }],
			edges: [["$in.spec", "outer.spec"], ["outer.out", "$out.out"]],
		};
		const bundleDepth = makeBundle(depthWf, [outerSg, innerSg], { effectiveLimits: { maxDepth: 1 } });
		const artifactsDepth = new FakeArtifactStore("f-eff-depth");
		const specDepth = artifactsDepth.put("SpecRef", "spec", { v: 1 });
		const cpDepth = createWorkflowCheckpoint({
			flowId: "f-eff-depth",
			bundle: bundleDepth,
			receiptDigest: RECEIPT_DIGEST,
			inputHashes: computeInputHashes({ spec: specDepth }),
			maxConcurrency: 1,
		});
		let depthCalls = 0;
		const depthRes = await new WorkflowScheduler({
			maxConcurrency: 1,
			maxTotalExpansions: 64,
			maxDepth: 8, // Caller tries to raise approved depth of 1.
			bundle: bundleDepth,
			artifacts: artifactsDepth,
			attempts: new CheckpointAttemptLedger({ checkpoint: cpDepth, now: mkClock() }),
			slots: new FakeSlotManager(),
			cancellation: createCancellationHandle(),
			commandRunner: {
				async run() {
					depthCalls += 1;
					return doneResult({});
				},
			},
			now: mkClock(),
		}).run({
			flowId: "f-eff-depth",
			checkpoint: cpDepth,
			inputs: { spec: specDepth },
			receiptDigest: RECEIPT_DIGEST,
		});
		assert.equal(depthRes.status, "failed");
		assert.equal(depthCalls, 0);
		assert.ok(depthRes.issues.some((i) => i.code === "depth_limit_exceeded" || i.code === "unsafe_limit"));

		// 3. Expansion cap in manifest.effectiveLimits blocks oversized graph even when caller allows 64.
		const bundleExp = makeBundle(wf3, [], { effectiveLimits: { maxTotalExpansions: 2 } });
		const artifactsExp = new FakeArtifactStore("f-eff-exp");
		const specExp = artifactsExp.put("SpecRef", "spec", { v: 1 });
		const cpExp = createWorkflowCheckpoint({
			flowId: "f-eff-exp",
			bundle: bundleExp,
			receiptDigest: RECEIPT_DIGEST,
			inputHashes: computeInputHashes({ spec: specExp }),
			maxConcurrency: 1,
		});
		let expCalls = 0;
		const expRes = await new WorkflowScheduler({
			maxConcurrency: 1,
			maxTotalExpansions: 64, // Caller tries to raise approved expansion cap of 2.
			maxDepth: 8,
			bundle: bundleExp,
			artifacts: artifactsExp,
			attempts: new CheckpointAttemptLedger({ checkpoint: cpExp, now: mkClock() }),
			slots: new FakeSlotManager(),
			cancellation: createCancellationHandle(),
			commandRunner: {
				async run() {
					expCalls += 1;
					return doneResult({});
				},
			},
			now: mkClock(),
		}).run({
			flowId: "f-eff-exp",
			checkpoint: cpExp,
			inputs: { spec: specExp },
			receiptDigest: RECEIPT_DIGEST,
		});
		assert.equal(expRes.status, "failed");
		assert.equal(expCalls, 0);
		assert.ok(expRes.issues.some((i) => i.code === "expansion_limit_exceeded" || i.code === "unsafe_limit"));
	});

	test("rejects mismatched fresh checkpoint before binding, persisting, or dispatching", async () => {
		const wf: WorkflowSpec = {
			version: 1,
			id: "fresh-check",
			label: "fresh-check",
			isolation: "read_research",
			inputs: { spec: "SpecRef" },
			outputs: { out: "x-out" },
			artifacts: { "x-out": { maxBytes: 10_000, format: "json" } },
			adapters: { a: cmdAdapter("a", { spec: "SpecRef" }, { out: "x-out" }) },
			nodes: [{ id: "a", kind: "gate", via: "cmd", adapter: "a", inputs: { spec: "SpecRef" }, outputs: { out: "x-out" } }],
			edges: [["$in.spec", "a.spec"], ["a.out", "$out.out"]],
		};
		const bundle = makeBundle(wf);
		const cases: Array<{ label: string; mutate: (cp: FlowCheckpoint) => void }> = [
			{ label: "flowId", mutate: (cp) => { cp.flowId = "wrong-flow"; } },
			{ label: "workflowId", mutate: (cp) => { cp.workflowId = "wrong-workflow"; } },
			{ label: "workflowSha256", mutate: (cp) => { cp.workflowSha256 = "f".repeat(64); } },
			{ label: "isolation", mutate: (cp) => { cp.isolation = "branch_build"; } },
		];

		for (const c of cases) {
			const flowId = `f-fresh-${c.label}`;
			const artifacts = new FakeArtifactStore(flowId);
			const spec = artifacts.put("SpecRef", "spec", { v: 1 });
			const cp: FlowCheckpoint = {
				version: 1,
				flowId,
				workflowId: bundle.manifest.workflowId,
				workflowSha256: bundle.manifest.workflowSha256,
				isolation: "read_research",
				status: "pending",
				nodes: {},
				tickets: {},
				createdAt: "2026-12-19T00:00:00.000Z",
				updatedAt: "2026-12-19T00:00:00.000Z",
			};
			c.mutate(cp);

			let persisted = 0;
			let dispatched = 0;
			const res = await new WorkflowScheduler({
				maxConcurrency: 1,
				maxTotalExpansions: 32,
				maxDepth: 4,
				bundle,
				artifacts,
				attempts: new CheckpointAttemptLedger({ checkpoint: cp, now: mkClock() }),
				slots: new FakeSlotManager(),
				cancellation: createCancellationHandle(),
				commandRunner: {
					async run() {
						dispatched += 1;
						return doneResult({ out: artifacts.put("x-out", "out", { ok: true }) });
					},
				},
				now: mkClock(),
			}).run({
				flowId,
				checkpoint: cp,
				inputs: { spec },
				receiptDigest: RECEIPT_DIGEST,
				onCheckpoint: async () => {
					persisted += 1;
				},
			});

			assert.equal(res.status, "failed", `${c.label}: expected failed`);
			assert.match(res.error ?? "", /checkpoint_mismatch/, `${c.label}: expected checkpoint_mismatch`);
			assert.equal(persisted, 0, `${c.label}: must not persist mismatched fresh checkpoint`);
			assert.equal(dispatched, 0, `${c.label}: must not dispatch`);
			assert.equal(cp.workflowMeta, undefined, `${c.label}: must not bind workflowMeta`);
			assert.equal(cp.status, "pending", `${c.label}: must not mutate status`);
		}
	});

	test("reconcileAttempt fails closed when slot reconciliation returns false even without repoId", async () => {
		const wf: WorkflowSpec = {
			version: 1,
			id: "reconcile-fail",
			label: "reconcile-fail",
			isolation: "read_research",
			inputs: { spec: "SpecRef" },
			outputs: { out: "x-out" },
			artifacts: { "x-out": { maxBytes: 10_000, format: "json" } },
			adapters: { a: cmdAdapter("a", { spec: "SpecRef" }, { out: "x-out" }, { resource: "gpu" }) },
			nodes: [{ id: "a", kind: "gate", via: "cmd", adapter: "a", inputs: { spec: "SpecRef" }, outputs: { out: "x-out" } }],
			edges: [["$in.spec", "a.spec"], ["a.out", "$out.out"]],
		};
		const bundle = makeBundle(wf);
		const artifacts = new FakeArtifactStore("f-rec-fail");
		const spec = artifacts.put("SpecRef", "spec", { v: 1 });
		const cp = createWorkflowCheckpoint({
			flowId: "f-rec-fail",
			bundle,
			receiptDigest: RECEIPT_DIGEST,
			inputHashes: computeInputHashes({ spec }),
			maxConcurrency: 1,
		});
		const ledger = new CheckpointAttemptLedger({ checkpoint: cp, now: mkClock() });
		const digest = sha256Hex("d1");
		const attemptId = createAttemptId("f-rec-fail", "a", 1, digest);
		await ledger.recordIntent({
			identity: {
				flowId: "f-rec-fail",
				nodeKey: "a",
				attemptNumber: 1,
				attemptId,
				inputDigest: digest,
				bundleSha256: bundle.manifest.bundleSha256,
				policySha256: bundle.manifest.policySha256,
				receiptDigest: RECEIPT_DIGEST,
			},
			adapterId: "a",
			adapterKind: "command",
			replayPolicy: "idempotent_only",
			status: "uncertain",
			effectUncertain: true,
			resourceLeaseId: "lease-stuck",
			resourceName: "gpu",
		});

		const failingSlots = new FakeSlotManager();
		failingSlots.seedLease({
			leaseId: "lease-stuck",
			repoId: REPO_ID,
			resourceName: "gpu",
			slotIndex: 0,
			capacity: 1,
			flowId: "f-rec-fail",
			attemptId,
			ownerPid: process.pid,
			ownerHost: "localhost",
			acquiredAt: "2026-12-19T00:00:00.000Z",
			uncertain: true,
		});
		failingSlots.reconcileLease = async () => false;

		// 1. Without repoId: must fail closed and never mark safe for retry or abort.
		await assert.rejects(
			() =>
				reconcileAttempt(ledger, failingSlots, {
					flowId: "f-rec-fail",
					nodeKey: "a",
					attemptId,
					action: "mark_failed_safe_to_retry",
					by: "human",
					note: "attempt retry without repoId",
					at: "2026-12-19T00:05:00.000Z",
				}),
			/lease_still_active/,
		);
		let rec = await ledger.getAttempt(attemptId);
		assert.equal(rec?.status, "uncertain");
		assert.equal(rec?.effectUncertain, true);

		// 2. With repoId while lease is still active: must fail closed.
		await assert.rejects(
			() =>
				reconcileAttempt(
					ledger,
					failingSlots,
					{
						flowId: "f-rec-fail",
						nodeKey: "a",
						attemptId,
						action: "mark_aborted_safe",
						by: "human",
						note: "attempt abort while lease still active",
						at: "2026-12-19T00:06:00.000Z",
					},
					{ repoId: REPO_ID },
				),
			/lease_still_active/,
		);
		rec = await ledger.getAttempt(attemptId);
		assert.equal(rec?.status, "uncertain");
		assert.equal(rec?.effectUncertain, true);

		// 3. With repoId once lease is confirmed absent: explicit reconciliation succeeds.
		failingSlots.leases.delete("lease-stuck");
		const reconciled = await reconcileAttempt(
			ledger,
			failingSlots,
			{
				flowId: "f-rec-fail",
				nodeKey: "a",
				attemptId,
				action: "mark_failed_safe_to_retry",
				by: "human",
				note: "lease confirmed absent",
				at: "2026-12-19T00:07:00.000Z",
			},
			{ repoId: REPO_ID },
		);
		assert.equal(reconciled.status, "reconciled");
		assert.equal(reconciled.effectUncertain, false);
		assert.equal(reconciled.errorCode, "reconciled_safe_to_retry");
	});

	test("keep_blocked succeeds for failed and aborted attempts and blocks reclassification after restart", async () => {
		const wf: WorkflowSpec = {
			version: 1,
			id: "keep-blocked-wf",
			label: "keep-blocked-wf",
			isolation: "read_research",
			inputs: { spec: "SpecRef" },
			outputs: { out: "x-out" },
			artifacts: { "x-out": { maxBytes: 10_000, format: "json" } },
			adapters: { a: cmdAdapter("a", { spec: "SpecRef" }, { out: "x-out" }, { replayPolicy: "idempotent_only" }) },
			nodes: [{ id: "a", kind: "gate", via: "cmd", adapter: "a", inputs: { spec: "SpecRef" }, outputs: { out: "x-out" } }],
			edges: [["$in.spec", "a.spec"], ["a.out", "$out.out"]],
		};
		const bundle = makeBundle(wf);
		const binding = sha256Hex(canonicalJson({ workflow: bundle.manifest.workflowSha256, bundle: bundle.manifest.bundleSha256 }));

		for (const initialStatus of ["failed", "aborted"] as const) {
			const flowId = `f-keep-blocked-${initialStatus}`;
			const artifacts = new FakeArtifactStore(flowId);
			const spec = artifacts.put("SpecRef", "spec", { v: 1 });
			const cp = createWorkflowCheckpoint({
				flowId,
				bundle,
				receiptDigest: RECEIPT_DIGEST,
				inputHashes: computeInputHashes({ spec }),
				maxConcurrency: 1,
			});
			const ledger = new CheckpointAttemptLedger({ checkpoint: cp, now: mkClock() });
			const digest = computeAttemptInputDigest({
				bundleSha256: bundle.manifest.bundleSha256,
				policySha256: bundle.manifest.policySha256,
				receiptDigest: RECEIPT_DIGEST,
				binding,
				node: wf.nodes[0],
				subgraphHash: null,
				inputs: { spec: { state: "present", port: "spec", source: "$in.spec", handle: spec } },
			});
			const attemptId = createAttemptId(flowId, "a", 1, digest);
			await ledger.recordIntent({
				identity: {
					flowId,
					nodeKey: "a",
					attemptNumber: 1,
					attemptId,
					inputDigest: digest,
					bundleSha256: bundle.manifest.bundleSha256,
					policySha256: bundle.manifest.policySha256,
					receiptDigest: RECEIPT_DIGEST,
				},
				adapterId: "a",
				adapterKind: "command",
				replayPolicy: "idempotent_only",
				status: initialStatus,
				effectUncertain: false,
				endedAt: "2026-12-19T00:01:00.000Z",
			});

			const blocked = await reconcileAttempt(ledger, new FakeSlotManager(), {
				flowId,
				nodeKey: "a",
				attemptId,
				action: "keep_blocked",
				by: "human",
				note: `hold ${initialStatus} attempt pending investigation`,
				at: "2026-12-19T00:02:00.000Z",
			});
			assert.equal(blocked.status, "uncertain");
			assert.equal(blocked.effectUncertain, true);
			assert.equal(blocked.reconciledBy, "human");

			// Simulate process restart from persisted checkpoint clone.
			const restartedCp = structuredClone(cp);
			const restartedLedger = new CheckpointAttemptLedger({ checkpoint: restartedCp, now: mkClock() });
			const attemptsAfterRestart = await restartedLedger.listNodeAttempts(flowId, "a");
			const decision = classifyNodeAttempts({
				attempts: attemptsAfterRestart,
				flowId,
				nodeKey: "a",
				bundleSha256: bundle.manifest.bundleSha256,
				policySha256: bundle.manifest.policySha256,
				receiptDigest: RECEIPT_DIGEST,
				inputDigest: digest,
				effectiveReplayPolicy: "idempotent_only",
				activeLeaseAttemptIds: new Set(),
			});
			assert.equal(decision.action, "block_needs_you");
			assert.equal(decision.uncertainEffect, true);

			let dispatched = 0;
			const res = await new WorkflowScheduler({
				maxConcurrency: 1,
				maxTotalExpansions: 32,
				maxDepth: 4,
				bundle,
				artifacts,
				attempts: restartedLedger,
				slots: new FakeSlotManager(),
				cancellation: createCancellationHandle(),
				commandRunner: {
					async run() {
						dispatched += 1;
						return doneResult({});
					},
				},
				now: mkClock(),
			}).run({
				flowId,
				checkpoint: restartedCp,
				inputs: { spec },
				receiptDigest: RECEIPT_DIGEST,
			});
			assert.equal(res.status, "needs_you");
			assert.equal(dispatched, 0);
		}
	});

	test("repeat body carries verified $in verdicts across iterations and refuses missing/unverified verdicts", async () => {
		// 1. Static $in VerdictRef forwarded into every repeat iteration for conditional edges.
		const staticBody: SubGraphSpec = {
			version: 1,
			id: "verdict-static-body",
			label: "verdict-static-body",
			inputs: { draft: "x-draft", gate: "VerdictRef" },
			outputs: { draft: "x-draft", verdict: "VerdictRef" },
			artifacts: { "x-draft": { maxBytes: 10_000, format: "json" } },
			adapters: {
				guarded: cmdAdapter("guarded", { gate: "VerdictRef", draft: "x-draft" }, { out: "x-draft" }),
				step: cmdAdapter("step", { draft: "x-draft" }, { draft: "x-draft", verdict: "VerdictRef" }),
			},
			nodes: [
				{
					id: "guarded",
					kind: "gate",
					via: "cmd",
					adapter: "guarded",
					inputs: { gate: "VerdictRef", draft: "x-draft" },
					outputs: { out: "x-draft" },
				},
				{
					id: "step",
					kind: "gate",
					via: "cmd",
					adapter: "step",
					inputs: { draft: "x-draft" },
					outputs: { draft: "x-draft", verdict: "VerdictRef" },
				},
			],
			edges: [
				["$in.gate", "guarded.gate", { when: "verdict_pass" }],
				["$in.draft", "guarded.draft"],
				["$in.draft", "step.draft"],
				["step.draft", "$out.draft"],
				["step.verdict", "$out.verdict"],
			],
		};
		const staticWf: WorkflowSpec = {
			version: 1,
			id: "repeat-verdict-static",
			label: "repeat-verdict-static",
			isolation: "read_research",
			inputs: { seed: "x-draft", gate: "VerdictRef" },
			outputs: { finalDraft: "x-draft", finalVerdict: "VerdictRef" },
			artifacts: { "x-draft": { maxBytes: 10_000, format: "json" } },
			nodes: [
				{
					id: "loop",
					kind: "loop",
					over: "repeat",
					subgraph: "verdict-static-body",
					inputs: { draft: "x-draft", gate: "VerdictRef" },
					outputs: { draft: "x-draft", verdict: "VerdictRef" },
					repeat: {
						maxIterations: 2,
						initialInputs: { draft: "draft", gate: "gate" },
						carry: { draft: "draft" },
						untilVerdict: "verdict",
						finalOutputs: { draft: "draft", verdict: "verdict" },
					},
				},
			],
			edges: [
				["$in.seed", "loop.draft"],
				["$in.gate", "loop.gate"],
				["loop.draft", "$out.finalDraft"],
				["loop.verdict", "$out.finalVerdict"],
			],
		};

		// 1a. pass verdict runs guarded on BOTH iteration 1 and iteration 2.
		{
			const bundle = makeBundle(staticWf, [staticBody]);
			const artifacts = new FakeArtifactStore("f-rep-v-pass");
			const seed = artifacts.put("x-draft", "seed", { n: 0 });
			const gate = artifacts.put("VerdictRef", "gate-pass", { v: 1, status: "pass", summary: "ok" });
			const cp = createWorkflowCheckpoint({
				flowId: "f-rep-v-pass",
				bundle,
				receiptDigest: RECEIPT_DIGEST,
				inputHashes: computeInputHashes({ seed, gate }),
				maxConcurrency: 1,
			});
			const calls: string[] = [];
			let stepIter = 0;
			const res = await new WorkflowScheduler({
				maxConcurrency: 1,
				maxTotalExpansions: 32,
				maxDepth: 4,
				bundle,
				artifacts,
				attempts: new CheckpointAttemptLedger({ checkpoint: cp, now: mkClock() }),
				slots: new FakeSlotManager(),
				cancellation: createCancellationHandle(),
				commandRunner: {
					async run(req) {
						calls.push(`${req.identity.nodeKey}`);
						if (req.adapter.adapterId === "guarded") {
							return doneResult({ out: artifacts.put("x-draft", `g-${req.identity.nodeKey}`, { ok: true }) });
						}
						stepIter += 1;
						const v: VerdictRef = stepIter < 2 ? { v: 1, status: "reject", summary: "retry" } : { v: 1, status: "pass", summary: "done" };
						return doneResult({
							draft: artifacts.put("x-draft", `d-${stepIter}`, { n: stepIter }),
							verdict: artifacts.put("VerdictRef", `v-${stepIter}`, v),
						});
					},
				},
				now: mkClock(),
			}).run({
				flowId: "f-rep-v-pass",
				checkpoint: cp,
				inputs: { seed, gate },
				receiptDigest: RECEIPT_DIGEST,
			});
			assert.equal(res.status, "completed", res.error ?? JSON.stringify(res.issues));
			assert.deepEqual(calls, ["loop#1/guarded", "loop#1/step", "loop#2/guarded", "loop#2/step"]);
		}

		// 1b. reject verdict skips guarded on BOTH iteration 1 and iteration 2.
		{
			const bundle = makeBundle(staticWf, [staticBody]);
			const artifacts = new FakeArtifactStore("f-rep-v-rej");
			const seed = artifacts.put("x-draft", "seed", { n: 0 });
			const gate = artifacts.put("VerdictRef", "gate-rej", { v: 1, status: "reject", summary: "no" });
			const cp = createWorkflowCheckpoint({
				flowId: "f-rep-v-rej",
				bundle,
				receiptDigest: RECEIPT_DIGEST,
				inputHashes: computeInputHashes({ seed, gate }),
				maxConcurrency: 1,
			});
			const calls: string[] = [];
			let stepIter = 0;
			const res = await new WorkflowScheduler({
				maxConcurrency: 1,
				maxTotalExpansions: 32,
				maxDepth: 4,
				bundle,
				artifacts,
				attempts: new CheckpointAttemptLedger({ checkpoint: cp, now: mkClock() }),
				slots: new FakeSlotManager(),
				cancellation: createCancellationHandle(),
				commandRunner: {
					async run(req) {
						calls.push(`${req.identity.nodeKey}`);
						stepIter += 1;
						const v: VerdictRef = stepIter < 2 ? { v: 1, status: "reject", summary: "retry" } : { v: 1, status: "pass", summary: "done" };
						return doneResult({
							draft: artifacts.put("x-draft", `d-${stepIter}`, { n: stepIter }),
							verdict: artifacts.put("VerdictRef", `v-${stepIter}`, v),
						});
					},
				},
				now: mkClock(),
			}).run({
				flowId: "f-rep-v-rej",
				checkpoint: cp,
				inputs: { seed, gate },
				receiptDigest: RECEIPT_DIGEST,
			});
			assert.equal(res.status, "completed", res.error ?? JSON.stringify(res.issues));
			assert.deepEqual(calls, ["loop#1/step", "loop#2/step"]);
			assert.equal(cp.workflowMeta?.skippedNodes?.["loop#1/guarded"]?.reason, "verdict_reject");
			assert.equal(cp.workflowMeta?.skippedNodes?.["loop#2/guarded"]?.reason, "verdict_reject");
		}

		// 2. Carried VerdictRef feeds conditional edge on subsequent iteration.
		{
			const carryBody: SubGraphSpec = {
				version: 1,
				id: "verdict-carry-body",
				label: "verdict-carry-body",
				inputs: { draft: "x-draft", prevVerdict: "VerdictRef" },
				outputs: { draft: "x-draft", verdict: "VerdictRef" },
				artifacts: { "x-draft": { maxBytes: 10_000, format: "json" } },
				adapters: {
					repair: cmdAdapter("repair", { prev: "VerdictRef", draft: "x-draft" }, { out: "x-draft" }),
					step: cmdAdapter("step", { draft: "x-draft" }, { draft: "x-draft", verdict: "VerdictRef" }),
				},
				nodes: [
					{
						id: "repair",
						kind: "gate",
						via: "cmd",
						adapter: "repair",
						inputs: { prev: "VerdictRef", draft: "x-draft" },
						outputs: { out: "x-draft" },
					},
					{
						id: "step",
						kind: "gate",
						via: "cmd",
						adapter: "step",
						inputs: { draft: "x-draft" },
						outputs: { draft: "x-draft", verdict: "VerdictRef" },
					},
				],
				edges: [
					["$in.prevVerdict", "repair.prev", { when: "verdict_reject" }],
					["$in.draft", "repair.draft"],
					["$in.draft", "step.draft"],
					["step.draft", "$out.draft"],
					["step.verdict", "$out.verdict"],
				],
			};
			const carryWf: WorkflowSpec = {
				version: 1,
				id: "repeat-verdict-carry",
				label: "repeat-verdict-carry",
				isolation: "read_research",
				inputs: { seed: "x-draft", initialVerdict: "VerdictRef" },
				outputs: { finalDraft: "x-draft", finalVerdict: "VerdictRef" },
				artifacts: { "x-draft": { maxBytes: 10_000, format: "json" } },
				nodes: [
					{
						id: "loop",
						kind: "loop",
						over: "repeat",
						subgraph: "verdict-carry-body",
						inputs: { draft: "x-draft", prevVerdict: "VerdictRef" },
						outputs: { draft: "x-draft", verdict: "VerdictRef" },
						repeat: {
							maxIterations: 3,
							initialInputs: { draft: "draft", prevVerdict: "prevVerdict" },
							carry: { draft: "draft", prevVerdict: "verdict" },
							untilVerdict: "verdict",
							finalOutputs: { draft: "draft", verdict: "verdict" },
						},
					},
				],
				edges: [
					["$in.seed", "loop.draft"],
					["$in.initialVerdict", "loop.prevVerdict"],
					["loop.draft", "$out.finalDraft"],
					["loop.verdict", "$out.finalVerdict"],
				],
			};
			const bundle = makeBundle(carryWf, [carryBody]);
			const artifacts = new FakeArtifactStore("f-rep-v-carry");
			const seed = artifacts.put("x-draft", "seed", { n: 0 });
			const initV = artifacts.put("VerdictRef", "init-pass", { v: 1, status: "pass", summary: "first" });
			const cp = createWorkflowCheckpoint({
				flowId: "f-rep-v-carry",
				bundle,
				receiptDigest: RECEIPT_DIGEST,
				inputHashes: computeInputHashes({ seed, initialVerdict: initV }),
				maxConcurrency: 1,
			});
			const calls: string[] = [];
			let stepIter = 0;
			const res = await new WorkflowScheduler({
				maxConcurrency: 1,
				maxTotalExpansions: 32,
				maxDepth: 4,
				bundle,
				artifacts,
				attempts: new CheckpointAttemptLedger({ checkpoint: cp, now: mkClock() }),
				slots: new FakeSlotManager(),
				cancellation: createCancellationHandle(),
				commandRunner: {
					async run(req) {
						calls.push(req.identity.nodeKey);
						if (req.adapter.adapterId === "repair") {
							return doneResult({ out: artifacts.put("x-draft", `rep-${req.identity.nodeKey}`, { fixed: true }) });
						}
						stepIter += 1;
						const v: VerdictRef = stepIter === 1 ? { v: 1, status: "reject", summary: "fix-it" } : { v: 1, status: "pass", summary: "ok" };
						return doneResult({
							draft: artifacts.put("x-draft", `d-${stepIter}`, { n: stepIter }),
							verdict: artifacts.put("VerdictRef", `v-${stepIter}`, v),
						});
					},
				},
				now: mkClock(),
			}).run({
				flowId: "f-rep-v-carry",
				checkpoint: cp,
				inputs: { seed, initialVerdict: initV },
				receiptDigest: RECEIPT_DIGEST,
			});
			assert.equal(res.status, "completed", res.error ?? JSON.stringify(res.issues));
			// Iter 1: initialVerdict=pass -> repair skipped, step emits reject.
			// Iter 2: carried prevVerdict=reject -> repair runs, step emits pass -> stop.
			assert.deepEqual(calls, ["loop#1/step", "loop#2/repair", "loop#2/step"]);
		}

		// 3. Unverified/missing verdict on $in conditional edge inside repeat body fails closed.
		{
			const bundle = makeBundle(staticWf, [staticBody]);
			const artifacts = new FakeArtifactStore("f-rep-v-missing");
			const seed = artifacts.put("x-draft", "seed", { n: 0 });
			const gate = artifacts.put("VerdictRef", "gate-unverified", { v: 1, status: "pass", summary: "ok" });
			const origVerify = artifacts.verifyHandle.bind(artifacts);
			let callsVerify = 0;
			artifacts.verifyHandle = (handle, expectedKind, opts) => {
				const res = origVerify(handle, expectedKind, opts);
				if (res.ok && handle.id === "gate-unverified") {
					callsVerify += 1;
					// Simulate an artifact store returning ok without a verified VerdictRef.
					return { ok: true, bytes: res.bytes };
				}
				return res;
			};
			const cp = createWorkflowCheckpoint({
				flowId: "f-rep-v-missing",
				bundle,
				receiptDigest: RECEIPT_DIGEST,
				inputHashes: computeInputHashes({ seed, gate }),
				maxConcurrency: 1,
			});
			let dispatched = 0;
			const res = await new WorkflowScheduler({
				maxConcurrency: 1,
				maxTotalExpansions: 32,
				maxDepth: 4,
				bundle,
				artifacts,
				attempts: new CheckpointAttemptLedger({ checkpoint: cp, now: mkClock() }),
				slots: new FakeSlotManager(),
				cancellation: createCancellationHandle(),
				commandRunner: {
					async run() {
						dispatched += 1;
						return doneResult({});
					},
				},
				now: mkClock(),
			}).run({
				flowId: "f-rep-v-missing",
				checkpoint: cp,
				inputs: { seed, gate },
				receiptDigest: RECEIPT_DIGEST,
			});
			assert.equal(callsVerify, 1);
			assert.equal(res.status, "failed");
			assert.match(res.error ?? "", /missing verified VerdictRef/);
			assert.equal(dispatched, 0);
		}
	});
});

// Real FileArtifactStore integration (E5-03/E5-04 disjoint attemptDir) -------------------

describe("WorkflowScheduler: real FileArtifactStore attemptDir integration", () => {
	function withTmp(fn: (dir: string) => Promise<void> | void): () => Promise<void> {
		return async () => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v2-e5-scheduler-real-"));
			try {
				await fn(dir);
			} finally {
				fs.rmSync(dir, { recursive: true, force: true });
			}
		};
	}

	function isSameOrInsidePath(child: string, parent: string): boolean {
		const c = path.resolve(child);
		const p = path.resolve(parent);
		if (c === p) return true;
		const prefix = p.endsWith(path.sep) ? p : p + path.sep;
		return c.startsWith(prefix);
	}

	function realTwoStageWorkflow(artifactTypes: Record<string, ArtifactTypeSpec>): WorkflowSpec {
		return {
			version: 1,
			id: "real-store-two-stage",
			label: "real-store-two-stage",
			isolation: "read_research",
			inputs: { seed: "x-draft" },
			outputs: { draft: "x-draft", verdict: "VerdictRef" },
			artifacts: artifactTypes,
			adapters: {
				propose: agentAdapter("propose", { seed: "x-draft" }, { draft: "x-draft" }),
				verify: cmdAdapter("verify", { draft: "x-draft" }, { draft: "x-draft", verdict: "VerdictRef" }, {
					resource: "verifier",
				}),
			},
			nodes: [
				{
					id: "propose",
					kind: "agent",
					impl: "adapter",
					adapter: "propose",
					readOnly: true,
					inputs: { seed: "x-draft" },
					outputs: { draft: "x-draft" },
				},
				{
					id: "verify",
					kind: "gate",
					via: "cmd",
					adapter: "verify",
					inputs: { draft: "x-draft" },
					outputs: { draft: "x-draft", verdict: "VerdictRef" },
				},
			],
			edges: [
				["$in.seed", "propose.seed"],
				["propose.draft", "verify.draft"],
				["verify.draft", "$out.draft"],
				["verify.verdict", "$out.verdict"],
			],
		};
	}

	function makeRealBundle(workflow: WorkflowSpec, snapshotDir: string): ExecutionBundle {
		const base = makeBundle(workflow);
		return { ...base, snapshotDir };
	}

	test("stages inputs and collects/verifies outputs through real FileArtifactStore for agent and command paths", withTmp(async (tmpDir) => {
		const rootDir = path.join(tmpDir, "artifacts");
		const snapshotDir = path.join(tmpDir, "snapshot");
		fs.mkdirSync(snapshotDir, { recursive: true, mode: 0o700 });

		const artifactTypes: Record<string, ArtifactTypeSpec> = {
			"x-draft": { maxBytes: 16_384, format: "json" },
		};
		const flowId = "flow-real-e2e";
		const workflow = realTwoStageWorkflow(artifactTypes);
		const bundle = makeRealBundle(workflow, snapshotDir);
		const store = createFileArtifactStore({ flowId, rootDir, maxArtifactBytes: 16_384 });

		const seeded = await store.publishArtifact({
			port: "seed",
			kind: "x-draft",
			id: "seed-1",
			data: canonicalJson({ step: 0, ok: true }),
			artifactTypes,
		});
		assert.equal(seeded.ok, true, seeded.ok ? "" : `${seeded.code}: ${seeded.message}`);

		const cp = createWorkflowCheckpoint({
			flowId,
			bundle,
			receiptDigest: RECEIPT_DIGEST,
			inputHashes: computeInputHashes({ seed: seeded.handle }),
			maxConcurrency: 1,
		});

		const observedAttemptDirs: Record<string, string> = {};
		const res = await new WorkflowScheduler({
			maxConcurrency: 1,
			maxTotalExpansions: 16,
			maxDepth: 4,
			bundle,
			artifacts: store,
			attempts: new CheckpointAttemptLedger({ checkpoint: cp, now: mkClock() }),
			slots: new FakeSlotManager(),
			cancellation: createCancellationHandle(),
			agentRunner: {
				async run(req) {
					observedAttemptDirs.agent = req.attemptDir;
					const staged = await req.artifacts.stageAttemptInputs({
						attemptDir: req.attemptDir,
						inputs: req.inputs,
						declaredInputs: { seed: "x-draft" },
						artifactTypes,
						defaultMaxBytes: 16_384,
					});
					if (!staged.ok) {
						return { status: "failed", code: staged.code, error: staged.message, durationMs: 1 };
					}
					assert.deepEqual(JSON.parse(fs.readFileSync(staged.stagedPaths.seed, "utf8")), { step: 0, ok: true });
					const outFile = path.join(req.attemptDir, "out", "draft.json");
					fs.mkdirSync(path.dirname(outFile), { recursive: true, mode: 0o700 });
					fs.writeFileSync(outFile, canonicalJson({ step: 1, from: "agent" }));
					const collected = await req.artifacts.collectAttemptOutputs({
						attemptId: req.identity.attemptId,
						nodeKey: req.identity.nodeKey,
						declaredOutputs: { draft: "x-draft" },
						artifactTypes,
						defaultMaxBytes: 16_384,
						attemptDir: req.attemptDir,
						outputPaths: { draft: "out/draft.json" },
					});
					if (!collected.ok) {
						return { status: "failed", code: collected.code, error: collected.message, durationMs: 1 };
					}
					return doneResult(collected.handles, collected.verdicts);
				},
			},
			commandRunner: {
				async run(req) {
					observedAttemptDirs.command = req.attemptDir;
					const staged = await req.artifacts.stageAttemptInputs({
						attemptDir: req.attemptDir,
						inputs: req.inputs,
						declaredInputs: { draft: "x-draft" },
						artifactTypes,
						defaultMaxBytes: 16_384,
					});
					if (!staged.ok) {
						return { status: "failed", code: staged.code, error: staged.message, durationMs: 1 };
					}
					assert.deepEqual(JSON.parse(fs.readFileSync(staged.stagedPaths.draft, "utf8")), { step: 1, from: "agent" });
					const draftFile = path.join(req.attemptDir, "out", "draft.json");
					const verdictFile = path.join(req.attemptDir, "out", "verdict.json");
					fs.mkdirSync(path.dirname(draftFile), { recursive: true, mode: 0o700 });
					fs.writeFileSync(draftFile, canonicalJson({ step: 2, from: "command" }));
					const verdict: VerdictRef = { v: 1, status: "pass", summary: "verified ok" };
					fs.writeFileSync(verdictFile, canonicalJson(verdict));
					const collected = await req.artifacts.collectAttemptOutputs({
						attemptId: req.identity.attemptId,
						nodeKey: req.identity.nodeKey,
						declaredOutputs: { draft: "x-draft", verdict: "VerdictRef" },
						artifactTypes,
						defaultMaxBytes: 16_384,
						attemptDir: req.attemptDir,
						outputPaths: { draft: "out/draft.json", verdict: "out/verdict.json" },
					});
					if (!collected.ok) {
						return { status: "failed", code: collected.code, error: collected.message, durationMs: 1 };
					}
					return doneResult(collected.handles, collected.verdicts);
				},
			},
			now: mkClock(),
		}).run({
			flowId,
			checkpoint: cp,
			inputs: { seed: seeded.handle },
			receiptDigest: RECEIPT_DIGEST,
		});

		assert.equal(res.status, "completed", res.error ?? JSON.stringify(res.issues));
		assert.ok(observedAttemptDirs.agent);
		assert.ok(observedAttemptDirs.command);
		assert.notEqual(observedAttemptDirs.agent, observedAttemptDirs.command);

		// Both attemptDirs must stay inside tmpDir and disjoint from both rootDir and snapshotDir.
		for (const [role, dir] of Object.entries(observedAttemptDirs)) {
			assert.equal(isSameOrInsidePath(dir, tmpDir), true, `${role} attemptDir must remain inside tmpDir`);
			assert.equal(isSameOrInsidePath(dir, rootDir), false, `${role} attemptDir must not be inside rootDir`);
			assert.equal(isSameOrInsidePath(rootDir, dir), false, `${role} attemptDir must not contain rootDir`);
			assert.equal(isSameOrInsidePath(dir, snapshotDir), false, `${role} attemptDir must not overlap snapshotDir`);
			assert.equal(dir.includes(flowId), false, `${role} attemptDir must not embed raw flowId`);
			assert.equal(fs.lstatSync(dir).mode & 0o077, 0, `${role} attemptDir must be owner-private`);
		}
		assert.equal(fs.existsSync(path.join(rootDir, "attempts")), false);

		// Verify final outputs directly against the real store.
		const draftRead = await store.readVerifiedBytes(res.outputs.draft, "x-draft", { expectedFlowId: flowId });
		assert.equal(draftRead.ok, true);
		assert.deepEqual(JSON.parse(new TextDecoder().decode(draftRead.bytes)), { step: 2, from: "command" });

		const verdictCheck = store.verifyHandle(res.outputs.verdict, "VerdictRef", { expectedFlowId: flowId });
		assert.equal(verdictCheck.ok, true);
		assert.equal(verdictCheck.verdict?.status, "pass");
		assert.equal(verdictCheck.verdict?.summary, "verified ok");

		// Overlapping directories remain strictly rejected by the real store.
		for (const badDir of [path.join(rootDir, "attempts", "a1"), rootDir, tmpDir]) {
			const stageRes = await store.stageAttemptInputs({
				attemptDir: badDir,
				inputs: {},
				declaredInputs: {},
				defaultMaxBytes: 1024,
			});
			assert.equal(stageRes.ok, false);
			assert.equal(stageRes.code, "path_escape");

			const collectRes = await store.collectAttemptOutputs({
				attemptId: "att-overlap",
				nodeKey: "n",
				declaredOutputs: {},
				defaultMaxBytes: 1024,
				attemptDir: badDir,
				outputPaths: {},
			});
			assert.equal(collectRes.ok, false);
			assert.equal(collectRes.code, "path_escape");
		}
	}));

	test("isolates attemptDir namespaces across distinct stores, flows, and attempts", withTmp(async (tmpDir) => {
		const rootDirA = path.join(tmpDir, "artifacts-a");
		const rootDirB = path.join(tmpDir, "artifacts-b");
		const snapshotDir = path.join(tmpDir, "snapshot");
		fs.mkdirSync(snapshotDir, { recursive: true, mode: 0o700 });

		const artifactTypes: Record<string, ArtifactTypeSpec> = { "x-draft": { maxBytes: 4096, format: "json" } };
		const workflow: WorkflowSpec = {
			version: 1,
			id: "real-store-isolation",
			label: "real-store-isolation",
			isolation: "read_research",
			inputs: { seed: "x-draft" },
			outputs: { outA: "x-draft", outB: "x-draft" },
			artifacts: artifactTypes,
			adapters: {
				worker: cmdAdapter("worker", { seed: "x-draft" }, { out: "x-draft" }),
			},
			nodes: [
				{ id: "n1", kind: "gate", via: "cmd", adapter: "worker", inputs: { seed: "x-draft" }, outputs: { out: "x-draft" } },
				{ id: "n2", kind: "gate", via: "cmd", adapter: "worker", inputs: { seed: "x-draft" }, outputs: { out: "x-draft" } },
			],
			edges: [
				["$in.seed", "n1.seed"],
				["$in.seed", "n2.seed"],
				["n1.out", "$out.outA"],
				["n2.out", "$out.outB"],
			],
		};
		const bundle = makeRealBundle(workflow, snapshotDir);

		const runOne = async (flowId: string, rootDir: string) => {
			const store = createFileArtifactStore({ flowId, rootDir, maxArtifactBytes: 4096 });
			const seeded = await store.publishArtifact({
				port: "seed",
				kind: "x-draft",
				id: "seed",
				data: canonicalJson({ flowId }),
				artifactTypes,
			});
			assert.equal(seeded.ok, true);
			const cp = createWorkflowCheckpoint({
				flowId,
				bundle,
				receiptDigest: RECEIPT_DIGEST,
				inputHashes: computeInputHashes({ seed: seeded.handle }),
				maxConcurrency: 2,
			});
			const dirs: string[] = [];
			const res = await new WorkflowScheduler({
				maxConcurrency: 2,
				maxTotalExpansions: 16,
				maxDepth: 4,
				bundle,
				artifacts: store,
				attempts: new CheckpointAttemptLedger({ checkpoint: cp, now: mkClock() }),
				slots: new FakeSlotManager(),
				cancellation: createCancellationHandle(),
				commandRunner: {
					async run(req) {
						dirs.push(req.attemptDir);
						const staged = await req.artifacts.stageAttemptInputs({
							attemptDir: req.attemptDir,
							inputs: req.inputs,
							declaredInputs: { seed: "x-draft" },
							artifactTypes,
							defaultMaxBytes: 4096,
						});
						if (!staged.ok) return { status: "failed", code: staged.code, error: staged.message, durationMs: 1 };
						const outFile = path.join(req.attemptDir, "out.json");
						fs.writeFileSync(outFile, canonicalJson({ flowId, node: req.identity.nodeKey }));
						const collected = await req.artifacts.collectAttemptOutputs({
							attemptId: req.identity.attemptId,
							nodeKey: req.identity.nodeKey,
							declaredOutputs: { out: "x-draft" },
							artifactTypes,
							defaultMaxBytes: 4096,
							attemptDir: req.attemptDir,
							outputPaths: { out: "out.json" },
						});
						if (!collected.ok) return { status: "failed", code: collected.code, error: collected.message, durationMs: 1 };
						return doneResult(collected.handles);
					},
				},
				now: mkClock(),
			}).run({
				flowId,
				checkpoint: cp,
				inputs: { seed: seeded.handle },
				receiptDigest: RECEIPT_DIGEST,
			});
			assert.equal(res.status, "completed", res.error ?? JSON.stringify(res.issues));
			return { store, res, dirs };
		};

		const a1 = await runOne("Flow.Alpha-1", rootDirA);
		const a2 = await runOne("flow.alpha-1", rootDirA);
		const b1 = await runOne("Flow.Alpha-1", rootDirB);

		const allDirs = [...a1.dirs, ...a2.dirs, ...b1.dirs];
		assert.equal(allDirs.length, 6);
		assert.equal(new Set(allDirs).size, 6, "every (store, flow, attempt) must have a unique attemptDir");

		// Cross-store and cross-flow handles remain rejected by real store verification.
		const crossFlow = a1.store.verifyHandle(a2.res.outputs.outA, "x-draft", { expectedFlowId: "Flow.Alpha-1" });
		assert.equal(crossFlow.ok, false);
		assert.equal(crossFlow.code, "cross_run");

		// Sibling namespaces differ by store rootDir (storeA vs storeB) and by flow hash (a1 vs a2).
		assert.notEqual(path.dirname(path.dirname(a1.dirs[0])), path.dirname(path.dirname(b1.dirs[0])));
		assert.equal(path.dirname(path.dirname(a1.dirs[0])), path.dirname(path.dirname(a2.dirs[0])));
		assert.notEqual(path.dirname(a1.dirs[0]), path.dirname(a2.dirs[0]));
	}));

	test("fails closed without invoking runner or leaking leases when no safe attemptDir exists", withTmp(async (tmpDir) => {
		const artifactTypes: Record<string, ArtifactTypeSpec> = { "x-draft": { maxBytes: 4096, format: "json" } };
		const workflow = realTwoStageWorkflow(artifactTypes);
		const snapshotDir = path.join(tmpDir, "snapshot");
		fs.mkdirSync(snapshotDir, { recursive: true, mode: 0o700 });
		const evilTarget = path.join(tmpDir, "evil");
		fs.mkdirSync(evilTarget, { recursive: true, mode: 0o700 });

		const runUnsafe = async (label: string, flowId: string, rootDir: string, snapDir = snapshotDir, beforeRun?: () => void) => {
			const bundle = makeRealBundle(workflow, snapDir);
			const store = new FakeArtifactStore(flowId, rootDir);
			const seed = store.put("x-draft", "seed", { ok: true });
			const cp = createWorkflowCheckpoint({
				flowId,
				bundle,
				receiptDigest: RECEIPT_DIGEST,
				inputHashes: computeInputHashes({ seed }),
				maxConcurrency: 1,
			});
			const slots = new FakeSlotManager();
			let dispatched = 0;
			beforeRun?.();
			const res = await new WorkflowScheduler({
				maxConcurrency: 1,
				maxTotalExpansions: 16,
				maxDepth: 4,
				bundle,
				artifacts: store,
				attempts: new CheckpointAttemptLedger({ checkpoint: cp, now: mkClock() }),
				slots,
				cancellation: createCancellationHandle(),
				agentRunner: {
					async run() {
						dispatched += 1;
						return doneResult({});
					},
				},
				commandRunner: {
					async run() {
						dispatched += 1;
						return doneResult({});
					},
				},
				now: mkClock(),
			}).run({
				flowId,
				checkpoint: cp,
				inputs: { seed },
				receiptDigest: RECEIPT_DIGEST,
			});
			assert.equal(res.status, "failed", `${label}: expected failed, got ${res.status}`);
			assert.equal(dispatched, 0, `${label}: runner must not execute`);
			assert.equal(slots.leases.size, 0, `${label}: no leases may leak`);
			assert.match(res.error ?? "", /attempt/i, `${label}: error should explain attemptDir rejection`);
		};

		// 1. Filesystem root has no sibling parent.
		await runUnsafe("root-slash", "f-root", "/");

		// 2. Relative rootDir rejected (no cwd-relative writes).
		await runUnsafe("relative-root", "f-rel", "./artifacts");

		// 3. Shared world-writable parent (/tmp) rejected.
		await runUnsafe("world-writable-parent", "f-tmp", path.join(os.tmpdir(), "v2-e5-never-created-store"));

		// 4. Symlinked artifact rootDir rejected.
		const realRoot = path.join(tmpDir, "real-artifacts");
		const symRoot = path.join(tmpDir, "sym-artifacts");
		fs.mkdirSync(realRoot, { recursive: true, mode: 0o700 });
		fs.symlinkSync(realRoot, symRoot);
		await runUnsafe("symlink-root", "f-sym-root", symRoot);

		// 5. Artifact rootDir inside bundle.snapshotDir rejected.
		await runUnsafe("inside-snapshot", "f-snap", path.join(snapshotDir, "artifacts"));

		// 6. Pre-existing symlink at attempts root rejected without touching target.
		const artRoot = path.join(tmpDir, "artifacts-sym-att");
		fs.mkdirSync(artRoot, { recursive: true, mode: 0o700 });
		const canonicalArtRoot = fs.realpathSync(artRoot);
		const storeHash = sha256Hex(canonicalArtRoot).slice(0, 32);
		const attRootLink = path.join(path.dirname(canonicalArtRoot), `.pi-factory-attempts-${storeHash}`);
		await runUnsafe("symlink-attempts-root", "f-sym-att", artRoot, snapshotDir, () => {
			fs.symlinkSync(evilTarget, attRootLink);
		});
		assert.deepEqual(fs.readdirSync(evilTarget), []);

		// 7. Pre-existing group/world-accessible attempts root rejected, and leased command releases with never_spawned.
		const leasedWf: WorkflowSpec = {
			version: 1,
			id: "real-store-leased-fail",
			label: "real-store-leased-fail",
			isolation: "read_research",
			inputs: { seed: "x-draft" },
			outputs: { out: "x-draft" },
			artifacts: artifactTypes,
			adapters: {
				verify: cmdAdapter("verify", { seed: "x-draft" }, { out: "x-draft" }, { resource: "verifier" }),
			},
			nodes: [
				{ id: "verify", kind: "gate", via: "cmd", adapter: "verify", inputs: { seed: "x-draft" }, outputs: { out: "x-draft" } },
			],
			edges: [
				["$in.seed", "verify.seed"],
				["verify.out", "$out.out"],
			],
		};
		const permArtRoot = path.join(tmpDir, "artifacts-bad-perm");
		fs.mkdirSync(permArtRoot, { recursive: true, mode: 0o700 });
		const canonicalPermRoot = fs.realpathSync(permArtRoot);
		const permHash = sha256Hex(canonicalPermRoot).slice(0, 32);
		const badPermAttRoot = path.join(path.dirname(canonicalPermRoot), `.pi-factory-attempts-${permHash}`);
		fs.mkdirSync(badPermAttRoot, { mode: 0o755 });
		fs.chmodSync(badPermAttRoot, 0o755);

		const leasedBundle = makeRealBundle(leasedWf, snapshotDir);
		const leasedStore = new FakeArtifactStore("f-leased-fail", permArtRoot);
		const leasedSeed = leasedStore.put("x-draft", "seed", { ok: true });
		const leasedCp = createWorkflowCheckpoint({
			flowId: "f-leased-fail",
			bundle: leasedBundle,
			receiptDigest: RECEIPT_DIGEST,
			inputHashes: computeInputHashes({ seed: leasedSeed }),
			maxConcurrency: 1,
		});
		const leasedSlots = new FakeSlotManager();
		let leasedDispatched = 0;
		const leasedRes = await new WorkflowScheduler({
			maxConcurrency: 1,
			maxTotalExpansions: 16,
			maxDepth: 4,
			bundle: leasedBundle,
			artifacts: leasedStore,
			attempts: new CheckpointAttemptLedger({ checkpoint: leasedCp, now: mkClock() }),
			slots: leasedSlots,
			cancellation: createCancellationHandle(),
			commandRunner: {
				async run() {
					leasedDispatched += 1;
					return doneResult({});
				},
			},
			now: mkClock(),
		}).run({
			flowId: "f-leased-fail",
			checkpoint: leasedCp,
			inputs: { seed: leasedSeed },
			receiptDigest: RECEIPT_DIGEST,
		});
		assert.equal(leasedRes.status, "failed");
		assert.equal(leasedDispatched, 0);
		assert.equal(leasedSlots.leases.size, 0);
		assert.equal(leasedSlots.releaseLog.length, 1);
		assert.equal(leasedSlots.releaseLog[0].confirmation, "never_spawned");
		assert.match(leasedRes.error ?? "", /group- or world-accessible/);
	}));
});
