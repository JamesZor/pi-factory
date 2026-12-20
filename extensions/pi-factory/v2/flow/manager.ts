import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { git } from "../../context.ts";
import { GitRefIntegrator, normalizeBranchRef } from "../git/index.ts";
import { BUILTIN_SUBGRAPHS, BUILTIN_WORKFLOWS, createFlowCheckpoint, deepFreeze, GraphExecutor, specSha256 } from "../graph/index.ts";
import type { NodeHandlers } from "../graph/index.ts";
import { FileLeaseManager, resolveGitCommonLocksDir } from "../locks.ts";
import { renderDecisionsMarkdown, renderFindingsMarkdown, renderStateMarkdown } from "../memory/index.ts";
import { mockupGate } from "../nodes/mockup-gate.ts";
import { resolveTicketLoopSchedule, runTicketLoop, withPublishSerial } from "../nodes/ticket-loop.ts";
import type { CandidateReviewer, TicketExecutor } from "../nodes/ticket-loop.ts";
import { eligibleReadyTickets } from "../store/index.ts";
import { openPresetStore, readProjectConfig } from "../presets/index.ts";
import { runTmuxTicket } from "../tmux/index.ts";
import { sha256Hex } from "../types.ts";
import type { FlowCheckpoint, LandFlowResult, LeaseManager, ProjectConfig, ProjectStore, RefIntegrator, StorePresetKind, UpsertTicketInput, WorkflowSpec } from "../types.ts";
import { WorkflowManager } from "../workflow/manager.ts";
import type { WorkflowLocationOptions } from "../workflow/manager.ts";

export function openProjectStore(repoRoot: string, leases: LeaseManager): ProjectStore {
	return openPresetStore(repoRoot, leases);
}

/** Headless workflow for tickets already in the store, rather than a SpecRef needing ticketization. */
export const TICKET_LOOP_WORKFLOW = deepFreeze<WorkflowSpec>({
	version: 1, id: "ticket-loop", label: "Run imported tickets", isolation: "branch_build",
	inputs: {}, outputs: {}, edges: [],
	nodes: [
		{ id: "tickets", kind: "loop", over: "tickets", mode: "sequential", subgraph: "ticket-build" },
		{ id: "state", kind: "memory", op: "write", tier: "state" },
	],
});
/** Same as TICKET_LOOP_WORKFLOW, but runs provably disjoint ready tickets concurrently. */
export const DISJOINT_TICKET_LOOP_WORKFLOW = deepFreeze<WorkflowSpec>({
	version: 1, id: "ticket-loop-parallel", label: "Run imported tickets (disjoint parallel)", isolation: "branch_build",
	inputs: {}, outputs: {}, edges: [],
	nodes: [
		{ id: "tickets", kind: "loop", over: "tickets", mode: "disjoint_parallel", subgraph: "ticket-build" },
		{ id: "state", kind: "memory", op: "write", tier: "state" },
	],
});
const workflows = new Map([...BUILTIN_WORKFLOWS,
	[TICKET_LOOP_WORKFLOW.id, TICKET_LOOP_WORKFLOW], [DISJOINT_TICKET_LOOP_WORKFLOW.id, DISJOINT_TICKET_LOOP_WORKFLOW]]);

export interface RunTicketFlowOptions {
	flowId?: string;
	workflowId?: string;
	targetBranch?: string;
	sprint?: string;
	checkCommand?: string;
	/** Overrides the loop node's `config.maxConcurrency`. */
	maxConcurrency?: number;
	executeTicket: TicketExecutor;
	reviewCandidate?: CandidateReviewer;
}

export interface FlowManagerOptions {
	leases?: LeaseManager;
	store?: ProjectStore;
	integrator?: RefIntegrator;
}

async function refHead(repoRoot: string, ref: string): Promise<string | undefined> {
	const result = await git(repoRoot, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]);
	return result.code === 0 ? result.stdout.trim() : undefined;
}

export class FlowManager {
	readonly repoRoot: string;
	readonly leases: LeaseManager;
	private projectStore: ProjectStore;
	readonly integrator: RefIntegrator;

	get store(): ProjectStore { return this.projectStore; }

	/** Opens a pure-Node `WorkflowManager` for artifact-only `read_research` workflows sharing `this.store` read-only. */
	workflow(opts: WorkflowLocationOptions & { now?: () => string } = {}): WorkflowManager {
		return new WorkflowManager(this.repoRoot, { ...opts, store: this.projectStore });
	}

	constructor(repoRoot: string, opts: FlowManagerOptions = {}) {
		this.repoRoot = resolve(repoRoot);
		this.leases = opts.leases ?? new FileLeaseManager(resolveGitCommonLocksDir(this.repoRoot));
		this.projectStore = opts.store ?? openProjectStore(this.repoRoot, this.leases);
		this.integrator = opts.integrator ?? new GitRefIntegrator({ repoRoot: this.repoRoot, leases: this.leases });
	}

	initProject(opts: { preset?: StorePresetKind; defaultTargetBranch?: string } = {}): ProjectConfig {
		const existing = readProjectConfig(this.repoRoot);
		const preset = opts.preset ?? existing?.preset ?? "git-hybrid";
		if (existing && existing.preset !== preset) throw new Error(`Project already initialized with preset ${existing.preset}`);
		if (opts.defaultTargetBranch !== undefined && !normalizeBranchRef(opts.defaultTargetBranch)) throw new Error("Invalid default target branch");
		const store = preset === this.store.preset ? this.store : openPresetStore(this.repoRoot, this.leases, preset);
		store.init({ version: 1, preset, defaultTargetBranch: opts.defaultTargetBranch, createdAt: new Date().toISOString() });
		this.projectStore = store;
		if (existing && opts.defaultTargetBranch !== undefined && existing.defaultTargetBranch !== opts.defaultTargetBranch) {
			this.writeConfig({ ...existing, defaultTargetBranch: opts.defaultTargetBranch });
		}
		this.syncMemory();
		return this.store.loadSnapshot().config;
	}

	/** Atomic config rewrite under the store lease (the store has no config-update API). */
	private writeConfig(config: ProjectConfig): void {
		const lease = this.leases.acquire("store");
		try {
			const file = join(this.repoRoot, ".factory", "config.json");
			if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error(`Unsafe project config: ${file}`);
			const tmp = `${file}.${randomUUID()}.tmp`;
			try {
				writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { flag: "wx" });
				renameSync(tmp, file);
			} finally { rmSync(tmp, { force: true }); }
		} finally { lease.release(); }
	}

	importTicketsJsonl(jsonlText: string): { imported: number; keys: string[] } {
		const entries = jsonlText.split(/\r?\n/).flatMap((raw, index) => {
			if (!raw.trim()) return [];
			try {
				const input = JSON.parse(raw) as UpsertTicketInput | null;
				if (!input || typeof input.key !== "string") throw new Error("expected a ticket object with a key");
				return [{ input, line: index + 1 }];
			} catch (error) { throw new Error(`Import line ${index + 1}: ${String(error)}`); }
		});
		const keys: string[] = [];
		try {
			for (const { input, line } of entries) {
				try { keys.push(this.store.upsertTicket(input).key); }
				catch (error) { throw new Error(`Import line ${line}: ${String(error)}`); }
			}
		} finally {
			// Store upserts commit individually. Keep projections current even after a partial import.
			this.store.refreshReadyCard();
			this.syncMemory();
		}
		return { imported: keys.length, keys };
	}

	async runTicketFlow(opts: RunTicketFlowOptions): Promise<FlowCheckpoint> {
		const flowId = opts.flowId ?? randomUUID();
		if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(flowId)) throw new Error(`Invalid flow ID: ${flowId}`);
		const config = this.store.loadSnapshot().config;
		const lease = this.leases.tryAcquire(`flow-${flowId}`);
		if (!lease) throw new Error(`flow_busy: ${flowId}`);
		try {
			const saved = this.store.loadCheckpoint(flowId);
			const workflowId = opts.workflowId ?? saved?.workflowId ?? TICKET_LOOP_WORKFLOW.id;
			const workflow = this.store.listWorkflowSpecs().find(spec => spec.id === workflowId) ?? workflows.get(workflowId);
			if (!workflow || workflow.isolation !== "branch_build") throw new Error(`Not a branch-build workflow: ${workflowId}`);
			const checkpoint = saved ?? createFlowCheckpoint(flowId, workflow);
			if (checkpoint.workflowId !== workflowId || checkpoint.workflowSha256 !== specSha256(workflow)) throw new Error(`checkpoint_mismatch: workflow changed for ${flowId}`);
			const sprint = opts.sprint ?? saved?.sprint;
			if (saved && sprint !== saved.sprint) throw new Error(`checkpoint_mismatch: sprint changed for ${flowId}`);
			const branch = opts.targetBranch ?? saved?.targetRef ?? config.defaultTargetBranch ?? `factory/${flowId}`;
			if (saved && (normalizeBranchRef(branch) !== saved.targetRef || !saved.targetRef || !(await refHead(this.repoRoot, saved.targetRef)))) {
				throw new Error(`checkpoint_mismatch: missing or changed target ref for ${flowId}`);
			}
			const target = await this.integrator.ensureTargetRef(branch);
			if (!target.ok) throw new Error(`${target.code}: ${target.message}`);
			checkpoint.targetRef = target.targetRef;
			checkpoint.targetBranch = target.targetRef.slice("refs/heads/".length);
			checkpoint.sprint = sprint;
			if (saved) this.reopenTicketLoops(checkpoint, workflow, sprint);
			const subgraphs = new Map(BUILTIN_SUBGRAPHS);
			for (const spec of this.store.listSubGraphSpecs()) subgraphs.set(spec.id, spec);
			const executor = new GraphExecutor({ workflow, handlers: this.handlers(opts, sprint), builtinWorkflows: workflows });
			const { checkpoint: result } = await executor.run({ flowId, checkpoint, isolation: "branch_build", subgraphs,
				isSpecApproved: (id, sha) => this.store.isSpecApproved(id, sha),
				onCheckpoint: cp => this.store.saveCheckpoint(cp) });
			this.store.refreshReadyCard();
			this.syncMemory();
			return result;
		} finally { lease.release(); }
	}

	/**
	 * A settled flow's ticket loop is `done` (or parked) in the checkpoint, so the executor would skip it.
	 * Re-open it when new ready work exists or when resuming a paused flow.
	 */
	private reopenTicketLoops(checkpoint: FlowCheckpoint, workflow: WorkflowSpec, sprint?: string): void {
		if (checkpoint.status !== "completed" && checkpoint.status !== "needs_you" && checkpoint.status !== "paused") return;
		const snapshot = this.store.loadSnapshot();
		for (const node of workflow.nodes) {
			if (node.kind !== "loop" || node.over !== "tickets") continue;
			const state = checkpoint.nodes[node.id];
			if (!state || state.status === "pending" || state.status === "running") continue;
			const resuming = checkpoint.status !== "completed" || state.status === "needs_you";
			if (!resuming && !eligibleReadyTickets(snapshot, { sprint: sprint ?? node.sprint }).length) continue;
			checkpoint.nodes[node.id] = { nodeId: node.id, status: "pending", lastError: "reopened: re-running ticket loop" };
		}
	}

	private handlers(opts: RunTicketFlowOptions, sprint?: string): NodeHandlers {
		return {
			// Headless build/review is injected at the per-ticket seam. Do not pretend other agent routes ran.
			agent: async (node, inputs, ctx) => node.kind === "agent" && node.impl === "tmux_ticket"
				? runTmuxTicket(node, inputs, ctx) : { status: "failed", error: "Agent route not available in the headless ticket bootstrap" },
			gate: async (node, inputs, ctx) => {
				if (node.kind === "gate" && node.via === "mockup") return mockupGate(node, inputs, ctx);
				if (node.kind === "gate" && node.via === "human") return { status: "needs_you", reason: "Human approval required" };
				return { status: "failed", error: "Standalone gate not available; pass checkCommand to the ticket flow" };
			},
			loop: async (node, _inputs, { checkpoint, subgraphs }) => {
				if (node.kind !== "loop" || node.over !== "tickets" ||
					Object.keys(node.inputs ?? {}).length || Object.keys(node.outputs ?? {}).length) {
					return { status: "failed", error: "Headless ticket flows support only portless ticket loops" };
				}
				const loopOpts = { mode: node.mode ?? "sequential", maxConcurrency: opts.maxConcurrency, sprint, node };
				try { resolveTicketLoopSchedule(loopOpts); }
				catch (error) { return { status: "failed", error: error instanceof Error ? error.message : String(error) }; }
				const subgraph = subgraphs.get(node.subgraph);
				const builtin = BUILTIN_SUBGRAPHS.get("ticket-build")!;
				if (!subgraph || specSha256(subgraph) !== specSha256(builtin)) {
					return { status: "failed", error: "Headless bootstrap supports only the built-in ticket-build subgraph" };
				}
				const result = await runTicketLoop({ ...opts, ...loopOpts, store: this.store, integrator: this.integrator,
					leases: this.leases, checkpoint });
				return result.status === "completed" ? { status: "done", outputs: {} } : result;
			},
			memory: async (node) => {
				if (node.kind !== "memory" || (node.op === "write" && node.tier !== "state") ||
					Object.values(node.outputs ?? {}).some(kind => kind !== "MemoryPatch")) {
					return { status: "failed", error: "Only Manager STATE writes and memory reads are supported" };
				}
				const content = this.syncMemory(node.op === "write")[node.tier];
				return { status: "done", outputs: Object.fromEntries(Object.keys(node.outputs ?? {}).map(port =>
					[port, { kind: "MemoryPatch", id: `${node.id}:${port}`, sha256: sha256Hex(content) }])) };
			},
		};
	}

	private syncMemory(write = true): Record<"state" | "decision" | "finding", string> {
		const lease = write ? this.leases.acquire("store") : undefined;
		try {
			const snapshot = this.store.loadSnapshot();
			const state = renderStateMarkdown(snapshot, this.store.listCheckpoints());
			const decision = renderDecisionsMarkdown(snapshot.decisions);
			const finding = renderFindingsMarkdown(snapshot.findings);
			if (write) {
				const factory = join(this.repoRoot, ".factory");
				const dir = join(factory, "memory");
				for (const path of [factory, dir]) {
					const stat = lstatSync(path, { throwIfNoEntry: false });
					if (stat && !stat.isDirectory()) throw new Error(`Unsafe memory directory: ${path}`);
				}
				mkdirSync(dir, { recursive: true });
				for (const [name, text] of [["STATE", state], ["DECISIONS", decision], ["FINDINGS", finding]]) {
					const file = join(dir, `${name}.md`);
					const tmp = `${file}.${randomUUID()}.tmp`;
					try {
						writeFileSync(tmp, text, { flag: "wx" });
						renameSync(tmp, file);
					} finally { rmSync(tmp, { force: true }); }
				}
			}
			return { state, decision, finding };
		} finally { lease?.release(); }
	}

	async landFlow(flowId: string, targetBranch?: string): Promise<LandFlowResult> {
		if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(flowId)) return { ok: false, code: "invalid_flow", message: `Invalid flow ID: ${flowId}` };
		// Hold the flow lease for the land so a run cannot start publishing to the flow ref mid-land.
		const lease = this.leases.tryAcquire(`flow-${flowId}`);
		if (!lease) return { ok: false, code: "flow_busy", message: `Flow ${flowId} is running; wait for it to settle before landing` };
		try { return await this.landUnderFlowLease(flowId, targetBranch); }
		finally { lease.release(); }
	}

	private async landUnderFlowLease(flowId: string, targetBranch?: string): Promise<LandFlowResult> {
		const flowRef = this.store.loadCheckpoint(flowId)?.targetRef;
		if (!flowRef) return { ok: false, code: "flow_ref_missing", message: `No integration ref recorded for flow ${flowId}` };
		const current = targetBranch === undefined ? await git(this.repoRoot, ["symbolic-ref", "-q", "HEAD"]) : undefined;
		const targetRef = normalizeBranchRef(targetBranch ?? current?.stdout.trim() ?? "");
		if (!targetRef) return { ok: false, code: "invalid_ref", message: "Specify a target branch or check out the destination branch" };
		const [flowHead, expectedOld] = await Promise.all([refHead(this.repoRoot, flowRef), refHead(this.repoRoot, targetRef)]);
		if (!flowHead || !expectedOld) return { ok: false, code: "ref_missing", message: "Flow and target refs must both exist to land" };
		return withPublishSerial(this.leases.locksDir, () => this.integrator.landFlow({ flowId, flowRef, flowHead, targetRef, expectedOld }));
	}
}
