/** E1-02 deterministic, checkpointing graph interpreter. */
import fs from "node:fs";
import path from "node:path";

import {
	canonicalJson,
	sha256Hex,
	type ArtifactHandle,
	type FlowCheckpoint,
	type FlowIsolation,
	type FlowStatus,
	type GraphValidationIssue,
	type NodePortMap,
	type NodeRunState,
	type NodeSpec,
	type SubGraphSpec,
	type WorkflowSpec,
} from "../types.ts";
import { BUILTIN_SUBGRAPHS, BUILTIN_WORKFLOWS, deepFreeze, frozenMap } from "./presets.ts";
import {
	ARTIFACT_KINDS,
	ownPort,
	parseEndpoint,
	referencedSubgraphIds,
	topologicalOrder,
	validateWorkflowSpec,
} from "./validator.ts";
import {
	MAX_CONCURRENCY_LIMIT,
	isPositiveBoundedInt,
	type GraphValidationOptions,
} from "../workflow/contracts.ts";

export type NodeStepOutcome =
	| { status: "done"; outputs: Record<string, ArtifactHandle> }
	| { status: "needs_you"; reason: string; outputs?: Record<string, ArtifactHandle> }
	| { status: "failed"; error: string };

export interface GraphExecutionContext {
	flowId: string;
	isolation: FlowIsolation;
	checkpoint: FlowCheckpoint;
	subgraphs: ReadonlyMap<string, SubGraphSpec>;
	isSpecApproved?: (specId: string, sha256: string) => boolean;
	onCheckpoint?: (cp: FlowCheckpoint) => void | Promise<void>;
	signal?: AbortSignal;
	/** Base directory for relative `ArtifactHandle.path` values (defaults to process.cwd()). */
	artifactsDir?: string;
}

export type NodeHandler = (node: NodeSpec, inputs: Record<string, ArtifactHandle>, ctx: GraphExecutionContext) => Promise<NodeStepOutcome>;

/** Handlers by node kind. `loop` only receives `over: "tickets"` nodes; `over: "once"` is expanded inline. */
export interface NodeHandlers {
	agent?: NodeHandler;
	gate?: NodeHandler;
	loop?: NodeHandler;
	memory?: NodeHandler;
}

export interface GraphExecutorOptions {
	workflow: WorkflowSpec;
	handlers: NodeHandlers;
	/** Built-in registries treated as pre-approved (by exact canonical hash). Defaults to the shipped presets. */
	builtinWorkflows?: ReadonlyMap<string, WorkflowSpec>;
	builtinSubgraphs?: ReadonlyMap<string, SubGraphSpec>;
	/** Optional leaf-level concurrency cap (integer in [1, MAX_CONCURRENCY_LIMIT]). Defaults to 1 (sequential). */
	maxConcurrency?: number;
	/** Optional opt-in validator bounds; omitted by legacy callers so trusted caps never affect legacy runs. */
	validationOptions?: GraphValidationOptions;
	now?: () => string;
}

export interface GraphRunResult {
	status: FlowStatus;
	checkpoint: FlowCheckpoint;
	/** Workflow `$out.*` artifacts that were produced. */
	outputs: Record<string, ArtifactHandle>;
	issues: GraphValidationIssue[];
	error?: string;
}

/** Hash bound by human preview approval: `sha256Hex(canonicalJson(spec))`. */
export function specSha256(spec: SubGraphSpec): string {
	return sha256Hex(canonicalJson(spec));
}

/** Creates a fresh pending checkpoint for a workflow. */
export function createFlowCheckpoint(flowId: string, workflow: WorkflowSpec, now: string = new Date().toISOString()): FlowCheckpoint {
	const cp: FlowCheckpoint = {
		version: 1,
		flowId,
		workflowId: workflow.id,
		workflowSha256: specSha256(workflow),
		isolation: workflow.isolation,
		status: "pending",
		nodes: {},
		tickets: {},
		createdAt: now,
		updatedAt: now,
	};
	if (workflow.isolation === "branch_build" && workflow.targetBranch) cp.targetBranch = workflow.targetBranch;
	return cp;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function isHandle(value: unknown): value is ArtifactHandle {
	if (typeof value !== "object" || value === null) return false;
	const h = value as Record<string, unknown>;
	return (
		(ARTIFACT_KINDS as readonly unknown[]).includes(h.kind) &&
		typeof h.id === "string" &&
		typeof h.sha256 === "string" &&
		/^[0-9a-f]{64}$/.test(h.sha256) &&
		(h.path === undefined || (typeof h.path === "string" && h.path.length > 0))
	);
}

/**
 * Persisted node state. `inputDigest` binds a `done` result to the exact node spec, the deep hash of any
 * referenced subgraph revision, and the input handles it consumed. A missing digest (e.g. a store that
 * drops unknown fields) simply forces a re-run: resume always fails toward re-execution, never staleness.
 */
export interface GraphNodeRunState extends NodeRunState {
	inputDigest?: string;
}

type GraphRunStatus = "done" | "needs_you" | "failed" | "aborted";

interface GraphRun {
	status: GraphRunStatus;
	outputs: Record<string, ArtifactHandle>;
	error?: string;
}

interface StepResult {
	status: "done" | "needs_you" | "failed" | "aborted";
	outputs?: Record<string, ArtifactHandle>;
	error?: string;
}

interface Semaphore {
	acquire(): Promise<void>;
	release(): void;
}

function createSemaphore(limit: number): Semaphore {
	let active = 0;
	const waiters: Array<() => void> = [];
	return {
		acquire(): Promise<void> {
			if (active < limit) {
				active += 1;
				return Promise.resolve();
			}
			return new Promise<void>((resolve) => {
				waiters.push(() => {
					active += 1;
					resolve();
				});
			});
		},
		release(): void {
			active -= 1;
			const next = waiters.shift();
			if (next) next();
		},
	};
}

/** Everything one `run()` invocation needs. Never stored on the executor, so overlapping runs cannot cross-wire. */
interface RunScope {
	/** Frozen copy of the caller's context captured at entry; caller mutations after entry are never observed. */
	ctx: Readonly<GraphExecutionContext>;
	/** Context handed to delegated handlers: same checkpoint, but the frozen, approved registry snapshot. */
	handlerCtx: GraphExecutionContext;
	/** Frozen JSON snapshot of the workflow that was validated, hashed, and approved. */
	workflow: WorkflowSpec;
	/** Frozen JSON snapshots of every reachable subgraph, read exactly once from the caller's registry. */
	subgraphs: ReadonlyMap<string, SubGraphSpec>;
	deepHashes: Map<string, string>;
	persistChain: Promise<void>;
	maxConcurrency: number;
	leafSemaphore: Semaphore;
}

interface GraphShape {
	order: string[];
	byId: Map<string, NodeSpec>;
	/** nodeId -> [fromRef, toPort] */
	incoming: Map<string, Array<[string, string]>>;
	upstream: Map<string, Set<string>>;
	dependents: Map<string, Set<string>>;
	/** [fromRef, outPort] */
	outEdges: Array<[string, string]>;
}

const shapeCache = new WeakMap<SubGraphSpec, GraphShape>();

/** Static wiring for a (frozen, validated) spec. */
function graphShape(spec: SubGraphSpec): GraphShape {
	const cached = shapeCache.get(spec);
	if (cached) return cached;
	const order = topologicalOrder(spec);
	const byId = new Map(spec.nodes.map((n) => [n.id, n]));
	const incoming = new Map<string, Array<[string, string]>>();
	const upstream = new Map<string, Set<string>>();
	const dependents = new Map<string, Set<string>>();
	for (const id of order) {
		incoming.set(id, []);
		upstream.set(id, new Set());
		dependents.set(id, new Set());
	}
	const outEdges: Array<[string, string]> = [];
	for (const [from, to] of spec.edges) {
		const target = parseEndpoint(to)!;
		const source = parseEndpoint(from)!;
		if (target.scope === "out") {
			outEdges.push([from, target.port]);
			continue;
		}
		if (target.scope !== "node") continue;
		incoming.get(target.nodeId)!.push([from, target.port]);
		if (source.scope === "node") {
			upstream.get(target.nodeId)!.add(source.nodeId);
			dependents.get(source.nodeId)!.add(target.nodeId);
		}
	}
	const shape = { order, byId, incoming, upstream, dependents, outEdges };
	if (Object.isFrozen(spec)) shapeCache.set(spec, shape);
	return shape;
}

function transitiveDependents(shape: GraphShape, id: string): string[] {
	const out: string[] = [];
	const queue = [...shape.dependents.get(id)!];
	while (queue.length > 0) {
		const next = queue.shift()!;
		if (out.includes(next)) continue;
		out.push(next);
		queue.push(...shape.dependents.get(next)!);
	}
	return out;
}

/** Detached JSON copy (the exact form that `canonicalJson` hashes). */
function jsonClone<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}

function hasOwn(obj: object, key: string): boolean {
	return Object.prototype.hasOwnProperty.call(obj, key);
}

/**
 * Prototype-safe keyed write. Plain `obj[key] = v` with key `"__proto__"` replaces the prototype instead of
 * creating an own entry, so every artifact/port/node-state record write goes through here.
 */
export function setOwn<V>(obj: Record<string, V>, key: string, value: V): void {
	Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

/** Binding of the top-level workflow graph: its approved canonical hash. */
function rootBinding(workflowSha256: string): string {
	return sha256Hex(canonicalJson({ workflow: workflowSha256 }));
}

/** Checkpoints currently driven by some `run()`; a second concurrent run on the same object is refused. */
const RUNNING_CHECKPOINTS = new WeakSet<object>();

interface SpecSnapshot {
	workflow: WorkflowSpec;
	subgraphs: ReadonlyMap<string, SubGraphSpec>;
	issues: GraphValidationIssue[];
}

/** Reads the workflow and each reachable registry entry exactly once, detaching and freezing them. */
function snapshotSpecs(workflow: WorkflowSpec, registry: ReadonlyMap<string, SubGraphSpec>): SpecSnapshot {
	const issues: GraphValidationIssue[] = [];
	let wf: WorkflowSpec;
	try {
		wf = deepFreeze(jsonClone(workflow));
	} catch (error) {
		return { workflow, subgraphs: frozenMap([]), issues: [{ code: "invalid_spec", message: `workflow is not JSON-serializable: ${errorMessage(error)}` }] };
	}
	const entries: Array<[string, SubGraphSpec]> = [];
	const seen = new Set<string>();
	const queue = [...referencedSubgraphIds(wf)];
	while (queue.length > 0) {
		const id = queue.shift()!;
		if (seen.has(id)) continue;
		seen.add(id);
		let raw: SubGraphSpec | undefined;
		try {
			raw = registry.get(id);
		} catch (error) {
			issues.push({ code: "invalid_spec", message: `subgraph registry lookup '${id}' threw: ${errorMessage(error)}` });
			continue;
		}
		if (raw === undefined) continue; // reported by the validator as unknown_subgraph
		let child: SubGraphSpec;
		try {
			child = deepFreeze(jsonClone(raw));
		} catch (error) {
			issues.push({ code: "invalid_spec", message: `subgraph '${id}' is not JSON-serializable: ${errorMessage(error)}` });
			continue;
		}
		if (child.id !== id) issues.push({ code: "subgraph_id_mismatch", message: `registry key '${id}' maps to spec id ${JSON.stringify(child.id)}` });
		entries.push([id, child]);
		queue.push(...referencedSubgraphIds(child));
	}
	return { workflow: wf, subgraphs: frozenMap(entries), issues };
}

export class GraphExecutor {
	readonly workflow: WorkflowSpec;
	readonly handlers: NodeHandlers;
	readonly builtinWorkflows: ReadonlyMap<string, WorkflowSpec>;
	readonly builtinSubgraphs: ReadonlyMap<string, SubGraphSpec>;
	private readonly maxConcurrency?: number;
	private readonly validationOptions?: GraphValidationOptions;
	private readonly now: () => string;

	constructor(options: GraphExecutorOptions) {
		this.workflow = options.workflow;
		this.handlers = options.handlers;
		this.builtinWorkflows = options.builtinWorkflows ?? BUILTIN_WORKFLOWS;
		this.builtinSubgraphs = options.builtinSubgraphs ?? BUILTIN_SUBGRAPHS;
		this.maxConcurrency = options.maxConcurrency;
		this.validationOptions = options.validationOptions;
		this.now = options.now ?? (() => new Date().toISOString());
	}

	/** True only when `spec` is canonically identical to the shipped built-in of the same id. */
	isBuiltin(spec: SubGraphSpec, kind: "workflow" | "subgraph"): boolean {
		const builtin = kind === "workflow" ? this.builtinWorkflows.get(spec.id) : this.builtinSubgraphs.get(spec.id);
		return builtin !== undefined && specSha256(builtin) === specSha256(spec);
	}

	/** Specs that need a human preview approval before this workflow may run. */
	unapprovedSpecs(ctx: Pick<GraphExecutionContext, "subgraphs" | "isSpecApproved">): Array<{ kind: "workflow" | "subgraph"; id: string; sha256: string }> {
		const snap = snapshotSpecs(this.workflow, ctx.subgraphs);
		return this.unapprovedIn(snap.workflow, snap.subgraphs, ctx.isSpecApproved);
	}

	private unapprovedIn(
		workflow: WorkflowSpec,
		subgraphs: ReadonlyMap<string, SubGraphSpec>,
		isSpecApproved: GraphExecutionContext["isSpecApproved"],
	): Array<{ kind: "workflow" | "subgraph"; id: string; sha256: string }> {
		const pending: Array<{ kind: "workflow" | "subgraph"; id: string; sha256: string }> = [];
		const check = (spec: SubGraphSpec, kind: "workflow" | "subgraph") => {
			if (this.isBuiltin(spec, kind)) return;
			const sha256 = specSha256(spec);
			let approved = false;
			try {
				approved = isSpecApproved?.(spec.id, sha256) === true;
			} catch {
				approved = false;
			}
			if (!approved) pending.push({ kind, id: spec.id, sha256 });
		};
		check(workflow, "workflow");
		for (const child of subgraphs.values()) check(child, "subgraph");
		return pending;
	}

	async run(callerCtx: GraphExecutionContext, inputs: Record<string, ArtifactHandle> = {}): Promise<GraphRunResult> {
		// Capture every declared context field explicitly (including prototype-defined methods on class instances)
		// so mutating/reusing callerCtx for another flow while parked never redirects this run.
		const rawIsSpecApproved = callerCtx.isSpecApproved;
		const rawOnCheckpoint = callerCtx.onCheckpoint;
		const ctx: Readonly<GraphExecutionContext> = Object.freeze({
			flowId: callerCtx.flowId,
			isolation: callerCtx.isolation,
			checkpoint: callerCtx.checkpoint,
			subgraphs: callerCtx.subgraphs,
			isSpecApproved: typeof rawIsSpecApproved === "function" ? rawIsSpecApproved.bind(callerCtx) : undefined,
			onCheckpoint: typeof rawOnCheckpoint === "function" ? rawOnCheckpoint.bind(callerCtx) : undefined,
			signal: callerCtx.signal,
			artifactsDir: callerCtx.artifactsDir,
		});
		const cp = ctx.checkpoint;
		if (RUNNING_CHECKPOINTS.has(cp)) {
			throw new Error(`checkpoint_busy: flow '${String(cp.flowId)}' checkpoint is already being executed by another run`);
		}
		RUNNING_CHECKPOINTS.add(cp);
		try {
			return await this.runExclusive(ctx, inputs);
		} finally {
			RUNNING_CHECKPOINTS.delete(cp);
		}
	}

	private async runExclusive(ctx: Readonly<GraphExecutionContext>, rawInputs: Record<string, ArtifactHandle>): Promise<GraphRunResult> {
		const cp = ctx.checkpoint;
		const issues: GraphValidationIssue[] = [];
		const snap = snapshotSpecs(this.workflow, ctx.subgraphs);
		const requestedConcurrency = this.maxConcurrency ?? 1;
		const validConcurrency = isPositiveBoundedInt(requestedConcurrency, MAX_CONCURRENCY_LIMIT);
		const effectiveConcurrency = validConcurrency ? requestedConcurrency : 1;
		const scope: RunScope = {
			ctx,
			handlerCtx: Object.freeze({ ...ctx, subgraphs: snap.subgraphs }),
			workflow: snap.workflow,
			subgraphs: snap.subgraphs,
			deepHashes: new Map(),
			persistChain: Promise.resolve(),
			maxConcurrency: effectiveConcurrency,
			leafSemaphore: createSemaphore(effectiveConcurrency),
		};

		// 1. Static validation of the exact snapshot that will execute (fail closed).
		// Note: `validateWorkflowSpec` already validates every reachable subgraph once with `subgraph '<id>': ...` prefixes.
		issues.push(...snap.issues);
		if (!validConcurrency) {
			issues.push({
				code: "unsafe_limit",
				message: `maxConcurrency must be an integer in [1, ${MAX_CONCURRENCY_LIMIT}]`,
			});
		}
		if (this.validationOptions?.allowConditionalEdges === true) {
			issues.push({
				code: "unsupported_edge_semantics",
				message: "GraphExecutor does not support conditional/skip edge semantics; use WorkflowScheduler instead",
			});
		}
		if (issues.length === 0) {
			issues.push(...validateWorkflowSpec(snap.workflow, snap.subgraphs, this.validationOptions).issues);
		}
		if (issues.length > 0) return this.settle(scope, "failed", {}, issues, `graph_invalid: ${issues.map((i) => i.code).join(", ")}`);
		const workflow = snap.workflow;

		// 2. Context/checkpoint consistency.
		const wfSha = specSha256(workflow);
		const mismatch =
			ctx.isolation !== workflow.isolation
				? `context isolation '${ctx.isolation}' does not match workflow isolation '${workflow.isolation}'`
				: cp.version !== 1
					? "checkpoint version must be 1"
					: cp.flowId !== ctx.flowId
						? `checkpoint flowId '${cp.flowId}' does not match context flowId '${ctx.flowId}'`
						: cp.workflowId !== workflow.id
							? `checkpoint workflowId '${cp.workflowId}' does not match workflow '${workflow.id}'`
							: cp.isolation !== workflow.isolation
								? "checkpoint isolation does not match workflow isolation"
								: cp.workflowSha256 && cp.workflowSha256 !== wfSha
									? "workflow spec changed since this checkpoint was created (sha256 mismatch)"
									: undefined;
		if (mismatch) return this.settle(scope, "failed", {}, issues, `checkpoint_mismatch: ${mismatch}`);
		cp.workflowSha256 = wfSha;
		if (!cp.nodes || typeof cp.nodes !== "object" || Array.isArray(cp.nodes)) cp.nodes = {};
		if (!cp.tickets || typeof cp.tickets !== "object") cp.tickets = {};

		// 3. Human preview approval for the non-builtin specs in the snapshot.
		const unapproved = this.unapprovedIn(workflow, snap.subgraphs, ctx.isSpecApproved);
		if (unapproved.length > 0) {
			const list = unapproved.map((u) => `${u.kind} '${u.id}' (sha256 ${u.sha256})`).join(", ");
			return this.settle(scope, "needs_you", {}, issues, `spec_unapproved: human preview approval required for ${list}`);
		}

		// 4. Workflow inputs (own properties only; detached copies).
		const inputs: Record<string, ArtifactHandle> = {};
		for (const [port, kind] of Object.entries(workflow.inputs)) {
			const handle = ownPort(rawInputs, port);
			if (!isHandle(handle) || handle.kind !== kind) {
				return this.settle(scope, "failed", {}, issues, `missing_input: workflow input '$in.${port}' requires a valid ${kind} handle`);
			}
			setOwn(inputs, port, jsonClone(handle));
		}

		cp.status = "running";
		delete cp.lastError;
		await this.persist(scope);

		// Persistence failures propagate to the caller (crash semantics).
		const run = await this.runGraph(scope, workflow, "", inputs, rootBinding(wfSha));
		const status: FlowStatus = run.status === "done" ? "completed" : run.status;
		return this.settle(scope, status, run.outputs, issues, run.error);
	}

	private async settle(scope: RunScope, status: FlowStatus, outputs: Record<string, ArtifactHandle>, issues: GraphValidationIssue[], error?: string): Promise<GraphRunResult> {
		const cp = scope.ctx.checkpoint;
		cp.status = status;
		if (error) cp.lastError = error;
		else delete cp.lastError;
		await this.persist(scope);
		return { status, checkpoint: cp, outputs, issues, error };
	}

	private persist(scope: RunScope): Promise<void> {
		const ctx = scope.ctx;
		ctx.checkpoint.updatedAt = this.now();
		const snapshot = structuredClone(ctx.checkpoint);
		const next = scope.persistChain.then(async () => {
			await ctx.onCheckpoint?.(snapshot);
		});
		scope.persistChain = next.catch(() => undefined);
		return next;
	}

	/** A handle is intact when well-formed and, if file-backed, the file's SHA-256 still matches. */
	isHandleIntact(handle: unknown, artifactsDir?: string): boolean {
		if (!isHandle(handle)) return false;
		if (handle.path === undefined) return true;
		const file = path.isAbsolute(handle.path) ? handle.path : path.resolve(artifactsDir ?? process.cwd(), handle.path);
		try {
			return sha256Hex(fs.readFileSync(file)) === handle.sha256;
		} catch {
			return false;
		}
	}

	/** Hash of a subgraph revision including every subgraph it (transitively) references. */
	private deepSubgraphHash(scope: RunScope, id: string): string {
		const memo = scope.deepHashes.get(id);
		if (memo) return memo;
		const spec = scope.subgraphs.get(id);
		const hash = spec
			? sha256Hex(canonicalJson({ spec: specSha256(spec), refs: referencedSubgraphIds(spec).map((ref) => [ref, this.deepSubgraphHash(scope, ref)]) }))
			: "missing";
		scope.deepHashes.set(id, hash);
		return hash;
	}

	/** Binding for the children of inline loop `node` running inside a graph with binding `parent`. */
	private childBinding(scope: RunScope, parent: string, node: NodeSpec & { kind: "loop" }): string {
		return sha256Hex(canonicalJson({ parent, loop: node.id, subgraph: node.subgraph, revision: this.deepSubgraphHash(scope, node.subgraph) }));
	}

	/**
	 * Binds a node result to the identity + revision chain of every enclosing graph (`binding`), its own spec,
	 * any referenced subgraph revision, and its exact inputs.
	 */
	private fingerprint(scope: RunScope, node: NodeSpec, inputs: Record<string, ArtifactHandle>, binding: string): string {
		return sha256Hex(
			canonicalJson({
				v: 2,
				binding,
				node,
				subgraph: node.kind === "loop" ? this.deepSubgraphHash(scope, node.subgraph) : null,
				inputs,
			}),
		);
	}

	/**
	 * A node's recorded result is current iff it is `done`, its digest matches the present spec/inputs,
	 * every declared output handle is intact, and (for inline loops) every scoped child is current too.
	 */
	private isCurrent(scope: RunScope, node: NodeSpec, key: string, inputs: Record<string, ArtifactHandle>, binding: string): boolean {
		const st = ownPort(scope.ctx.checkpoint.nodes, key) as GraphNodeRunState | undefined;
		if (!st || typeof st !== "object" || st.status !== "done") return false;
		if (st.inputDigest !== this.fingerprint(scope, node, inputs, binding)) return false;
		const outs = st.outputs ?? {};
		for (const [port, kind] of Object.entries(node.outputs ?? {})) {
			const handle = ownPort(outs, port);
			if (!handle || handle.kind !== kind || !this.isHandleIntact(handle, scope.ctx.artifactsDir)) return false;
		}
		if (node.kind === "loop" && node.over === "once") {
			const child = scope.subgraphs.get(node.subgraph);
			if (!child) return false;
			return this.inlineCurrent(scope, child, `${key}/`, inputs, outs, node.outputs ?? {}, this.childBinding(scope, binding, node));
		}
		return true;
	}

	private inlineCurrent(
		scope: RunScope,
		spec: SubGraphSpec,
		prefix: string,
		graphInputs: Record<string, ArtifactHandle>,
		expected: Record<string, ArtifactHandle>,
		declared: NodePortMap,
		binding: string,
	): boolean {
		const shape = graphShape(spec);
		const produced = new Map<string, Record<string, ArtifactHandle>>();
		const resolve = (ref: string): ArtifactHandle | undefined => {
			const ep = parseEndpoint(ref)!;
			if (ep.scope === "in") return ownPort(graphInputs, ep.port);
			if (ep.scope !== "node") return undefined;
			return ownPort(produced.get(ep.nodeId), ep.port);
		};
		for (const id of shape.order) {
			const ins: Record<string, ArtifactHandle> = {};
			for (const [from, port] of shape.incoming.get(id)!) {
				const handle = resolve(from);
				if (!handle) return false;
				setOwn(ins, port, handle);
			}
			if (!this.isCurrent(scope, shape.byId.get(id)!, prefix + id, ins, binding)) return false;
			produced.set(id, ownPort(scope.ctx.checkpoint.nodes, prefix + id)!.outputs ?? {});
		}
		for (const [from, port] of shape.outEdges) {
			if (!hasOwn(declared, port)) continue;
			const handle = resolve(from);
			const recorded = ownPort(expected, port);
			if (!handle || !recorded || canonicalJson(handle) !== canonicalJson(recorded)) return false;
		}
		return true;
	}

	/**
	 * Persistently demotes stale results (and their scoped inline children) to `pending`, so a crash
	 * between invalidation and re-execution can never resurrect them. Returns true if anything changed.
	 */
	private invalidate(scope: RunScope, keys: string[], reason: string): boolean {
		const nodes = scope.ctx.checkpoint.nodes;
		let changed = false;
		for (const existing of Object.keys(nodes)) {
			if (!keys.some((k) => existing === k || existing.startsWith(`${k}/`))) continue;
			const st = ownPort(nodes, existing)!;
			if (st.status === "pending" || st.status === "running") continue;
			setOwn(nodes, existing, { nodeId: existing, status: "pending", lastError: `invalidated: ${reason}` });
			changed = true;
		}
		return changed;
	}

	private checkOutputs(node: NodeSpec, outputs: unknown, partial: boolean): string | undefined {
		if (outputs === undefined && partial) return undefined;
		if (typeof outputs !== "object" || outputs === null || Array.isArray(outputs)) return `node '${node.id}' returned non-object outputs`;
		const declared = node.outputs ?? {};
		for (const [port, handle] of Object.entries(outputs)) {
			const kind = ownPort(declared, port);
			if (!kind) return `node '${node.id}' returned undeclared output '${port}'`;
			if (!isHandle(handle)) return `node '${node.id}' output '${port}' is not a valid ArtifactHandle`;
			if (handle.kind !== kind) return `node '${node.id}' output '${port}' kind ${handle.kind} != declared ${kind}`;
		}
		if (!partial) {
			for (const port of Object.keys(declared)) {
				if (!hasOwn(outputs, port)) return `node '${node.id}' did not produce declared output '${port}'`;
			}
		}
		return undefined;
	}

	private async runGraph(scope: RunScope, spec: SubGraphSpec, prefix: string, graphInputs: Record<string, ArtifactHandle>, binding: string): Promise<GraphRun> {
		const ctx = scope.ctx;
		const cp = ctx.checkpoint;
		const shape = graphShape(spec);
		// Outputs are exposed only from producers confirmed current (skipped-intact or freshly done) in THIS run.
		const current = new Map<string, Record<string, ArtifactHandle>>();
		const resolve = (ref: string): ArtifactHandle | undefined => {
			const ep = parseEndpoint(ref)!;
			if (ep.scope === "in") return ownPort(graphInputs, ep.port);
			if (ep.scope !== "node") return undefined;
			return ownPort(current.get(ep.nodeId), ep.port);
		};

		const settled = new Map<string, "done" | "needs_you" | "failed">();
		let failure: string | undefined;
		let needsYou: string | undefined;
		let aborted = false;

		if (scope.maxConcurrency === 1) {
			for (const id of shape.order) {
				const node = shape.byId.get(id)!;
				const key = prefix + id;
				const blockedBy = [...shape.upstream.get(id)!].filter((u) => settled.get(u) !== "done");
				if (blockedBy.length > 0) {
					// Blocked behind needs_you/failed/aborted: any previous result is stale relative to its producer.
					if (this.invalidate(scope, [key], `upstream '${prefix + blockedBy[0]}' is not current`)) await this.persist(scope);
					continue;
				}
				if (failure) break; // fail closed: start nothing new after a failure
				if (ctx.signal?.aborted) {
					aborted = true;
					break;
				}

				const inputs: Record<string, ArtifactHandle> = {};
				for (const [from, port] of shape.incoming.get(id)!) {
					const handle = resolve(from);
					if (handle) setOwn(inputs, port, handle);
				}
				if (this.isCurrent(scope, node, key, inputs, binding)) {
					settled.set(id, "done");
					current.set(id, ownPort(cp.nodes, key)!.outputs ?? {});
					continue;
				}

				// Re-running: persist invalidation of every transitive dependent in the same write as `running`.
				this.invalidate(scope, transitiveDependents(shape, id).map((d) => prefix + d), `upstream '${key}' re-ran`);
				const digest = this.fingerprint(scope, node, inputs, binding);
				const startedAt = this.now();
				setOwn(cp.nodes, key, { nodeId: key, status: "running", startedAt });
				await this.persist(scope);

				const step = await this.step(scope, node, key, inputs, binding);
				const state: GraphNodeRunState = { nodeId: key, status: step.status === "aborted" ? "pending" : step.status, startedAt };
				if (step.status !== "aborted") state.endedAt = this.now();
				if (step.outputs && Object.keys(step.outputs).length > 0) state.outputs = step.outputs;
				if (step.error) state.lastError = step.error;
				if (step.status === "done") state.inputDigest = digest;
				setOwn(cp.nodes, key, state);
				await this.persist(scope);

				if (step.status === "aborted") {
					aborted = true;
					break;
				}
				settled.set(id, step.status);
				if (step.status === "done") current.set(id, step.outputs ?? {});
				else if (step.status === "failed") failure = `node '${key}' failed: ${step.error ?? "unknown error"}`;
				else if (!needsYou) needsYou = `node '${key}' needs you: ${step.error ?? ""}`.trim();
			}
		} else {
			// Bounded-concurrency DAG scheduler sharing `scope.leafSemaphore` across inline expansions.
			const inFlight = new Map<string, Promise<void>>();
			const launched = new Set<string>();
			let persistError: unknown;
			let hasPersistError = false;
			let wake: (() => void) | undefined;
			const notify = () => {
				const fn = wake;
				wake = undefined;
				fn?.();
			};
			const waitChange = () =>
				new Promise<void>((resolveWait) => {
					wake = resolveWait;
				});

			const runNode = async (id: string, node: NodeSpec, key: string, inputs: Record<string, ArtifactHandle>) => {
				const isContainer = node.kind === "loop" && node.over === "once";
				let acquired = false;
				try {
					if (!isContainer) {
						await scope.leafSemaphore.acquire();
						acquired = true;
						if (failure || hasPersistError) return;
						if (ctx.signal?.aborted) {
							aborted = true;
							return;
						}
					}
					this.invalidate(scope, transitiveDependents(shape, id).map((d) => prefix + d), `upstream '${key}' re-ran`);
					const digest = this.fingerprint(scope, node, inputs, binding);
					const startedAt = this.now();
					setOwn(cp.nodes, key, { nodeId: key, status: "running", startedAt });
					await this.persist(scope);

					const step = await this.step(scope, node, key, inputs, binding, /* slotHeld */ acquired);
					const state: GraphNodeRunState = { nodeId: key, status: step.status === "aborted" ? "pending" : step.status, startedAt };
					if (step.status !== "aborted") state.endedAt = this.now();
					if (step.outputs && Object.keys(step.outputs).length > 0) state.outputs = step.outputs;
					if (step.error) state.lastError = step.error;
					if (step.status === "done") state.inputDigest = digest;
					setOwn(cp.nodes, key, state);
					await this.persist(scope);

					if (step.status === "aborted") {
						aborted = true;
					} else {
						settled.set(id, step.status);
						if (step.status === "done") current.set(id, step.outputs ?? {});
						else if (step.status === "failed" && !failure) failure = `node '${key}' failed: ${step.error ?? "unknown error"}`;
						else if (step.status === "needs_you" && !needsYou) needsYou = `node '${key}' needs you: ${step.error ?? ""}`.trim();
					}
				} catch (error) {
					if (!hasPersistError) {
						hasPersistError = true;
						persistError = error;
					}
					if (!failure) failure = `node '${key}' failed: ${errorMessage(error)}`;
				} finally {
					if (acquired) scope.leafSemaphore.release();
					inFlight.delete(id);
					notify();
				}
			};

			while (true) {
				let progressed = false;
				for (const id of shape.order) {
					if (launched.has(id) || settled.has(id)) continue;
					const ups = [...shape.upstream.get(id)!];
					const blockedBy = ups.filter((u) => settled.has(u) && settled.get(u) !== "done");
					if (blockedBy.length > 0) {
						launched.add(id);
						if (this.invalidate(scope, [prefix + id], `upstream '${prefix + blockedBy[0]}' is not current`)) {
							await this.persist(scope);
						}
						progressed = true;
						continue;
					}
					if (ups.some((u) => !settled.has(u))) continue;
					if (failure || hasPersistError) break;
					if (ctx.signal?.aborted) {
						aborted = true;
						break;
					}

					const node = shape.byId.get(id)!;
					const key = prefix + id;
					const inputs: Record<string, ArtifactHandle> = {};
					for (const [from, port] of shape.incoming.get(id)!) {
						const handle = resolve(from);
						if (handle) setOwn(inputs, port, handle);
					}
					if (this.isCurrent(scope, node, key, inputs, binding)) {
						launched.add(id);
						settled.set(id, "done");
						current.set(id, ownPort(cp.nodes, key)!.outputs ?? {});
						progressed = true;
						continue;
					}
					launched.add(id);
					progressed = true;
					const p = runNode(id, node, key, inputs);
					inFlight.set(id, p);
				}

				if (inFlight.size === 0) {
					if (!progressed || failure || aborted || hasPersistError) break;
					continue;
				}
				await waitChange();
			}

			if (inFlight.size > 0) await Promise.allSettled([...inFlight.values()]);
			if (hasPersistError) throw persistError;
		}

		const outputs: Record<string, ArtifactHandle> = {};
		for (const [from, port] of shape.outEdges) {
			const handle = resolve(from);
			if (handle) setOwn(outputs, port, handle);
		}
		if (failure) return { status: "failed", outputs, error: failure };
		if (aborted) return { status: "aborted", outputs, error: "aborted" };
		if (needsYou) return { status: "needs_you", outputs, error: needsYou };
		for (const port of Object.keys(spec.outputs)) {
			if (!hasOwn(outputs, port)) return { status: "failed", outputs, error: `graph '${spec.id}' did not produce output '$out.${port}'` };
		}
		return { status: "done", outputs };
	}

	private async step(
		scope: RunScope,
		node: NodeSpec,
		key: string,
		inputs: Record<string, ArtifactHandle>,
		binding: string,
		slotHeld = false,
	): Promise<StepResult> {
		if (node.kind === "loop" && node.over === "once") {
			const child = scope.subgraphs.get(node.subgraph);
			if (!child) return { status: "failed", error: `unknown subgraph '${node.subgraph}'` };
			const run = await this.runGraph(scope, child, `${key}/`, inputs, this.childBinding(scope, binding, node));
			const outputs: Record<string, ArtifactHandle> = {};
			for (const port of Object.keys(node.outputs ?? {})) {
				const handle = ownPort(run.outputs, port);
				if (handle) setOwn(outputs, port, handle);
			}
			if (run.status === "done") {
				const problem = this.checkOutputs(node, outputs, false);
				return problem ? { status: "failed", error: problem } : { status: "done", outputs };
			}
			return { status: run.status, outputs, error: run.error };
		}

		const handler = this.handlers[node.kind];
		if (!handler) return { status: "failed", error: `no handler registered for node kind '${node.kind}'` };
		let acquired = false;
		if (scope.maxConcurrency > 1 && !slotHeld) {
			await scope.leafSemaphore.acquire();
			acquired = true;
		}
		let outcome: NodeStepOutcome;
		try {
			if (scope.ctx.signal?.aborted) return { status: "aborted", error: "aborted" };
			outcome = await handler(node, jsonClone(inputs), scope.handlerCtx);
		} catch (error) {
			return { status: "failed", error: `handler threw: ${errorMessage(error)}` };
		} finally {
			if (acquired) scope.leafSemaphore.release();
		}
		if (!outcome || typeof outcome !== "object") return { status: "failed", error: "handler returned no outcome" };
		try {
			switch (outcome.status) {
				case "done": {
					const problem = this.checkOutputs(node, outcome.outputs, false);
					return problem ? { status: "failed", error: problem } : { status: "done", outputs: jsonClone(outcome.outputs) };
				}
				case "needs_you": {
					const problem = this.checkOutputs(node, outcome.outputs, true);
					if (problem) return { status: "failed", error: problem };
					return { status: "needs_you", outputs: outcome.outputs ? jsonClone(outcome.outputs) : undefined, error: String(outcome.reason ?? "") };
				}
				case "failed":
					return { status: "failed", error: String(outcome.error ?? "failed") };
				default:
					return { status: "failed", error: `handler returned unknown status ${JSON.stringify((outcome as { status?: unknown }).status)}` };
			}
		} catch (error) {
			return { status: "failed", error: `handler outcome invalid: ${errorMessage(error)}` };
		}
	}
}
