/** E1-02 static, fail-closed graph validation for V2 sub-graphs and workflows. */
import type {
	AgentNodeImpl,
	ArtifactKind,
	GraphEdge,
	GraphValidationIssue,
	GraphValidationResult,
	NodePortMap,
	NodeSpec,
	SubGraphSpec,
	WorkflowSpec,
} from "../types.ts";

export const SPEC_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
/** Node IDs and port names are addressed as `nodeId.port`, so neither may contain `.` or `/`. */
export const NODE_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
export const PORT_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

export const ARTIFACT_KINDS: readonly ArtifactKind[] = Object.freeze([
	"SpecRef",
	"TicketBatch",
	"WorktreeRef",
	"VerdictRef",
	"DecisionRef",
	"MemoryPatch",
]);
export const NODE_KINDS = Object.freeze(["agent", "gate", "loop", "memory"] as const);
export const AGENT_IMPLS: readonly AgentNodeImpl[] = Object.freeze([
	"review_only",
	"build_review",
	"council",
	"parallel_lanes",
	"tmux_ticket",
	"recon",
	"ticketizer",
]);
/** Agent impls that are read-only by nature when `readOnly` is omitted. */
export const READ_ONLY_AGENT_IMPLS: readonly AgentNodeImpl[] = Object.freeze(["review_only", "council", "recon"]);
/** Agent impls that inherently mutate a worktree/branch; never allowed in `read_research`, even if flagged readOnly. */
export const BRANCH_MUTATING_AGENT_IMPLS: readonly AgentNodeImpl[] = Object.freeze(["build_review", "parallel_lanes", "tmux_ticket"]);
const GATE_VIAS = Object.freeze(["cmd", "route", "human", "mockup"]);
const LOOP_OVERS = Object.freeze(["once", "tickets"]);
const LOOP_MODES = Object.freeze(["sequential", "disjoint_parallel", "sprint_filter"]);
const MEMORY_OPS = Object.freeze(["read", "write"]);
const MEMORY_TIERS = Object.freeze(["state", "finding", "decision"]);
const ISOLATIONS = Object.freeze(["read_research", "branch_build"]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Own-property lookup: inherited members (`constructor`, `toString`, ...) are never ports. */
export function ownPort<V>(map: Readonly<Record<string, V>> | undefined, port: string): V | undefined {
	return map !== undefined && map !== null && Object.prototype.hasOwnProperty.call(map, port) ? map[port] : undefined;
}

function emptyPortMap(): NodePortMap {
	return Object.create(null) as NodePortMap;
}

function includes<T>(list: readonly T[], value: unknown): value is T {
	return (list as readonly unknown[]).includes(value);
}

export type ParsedEndpoint =
	| { scope: "in"; port: string }
	| { scope: "out"; port: string }
	| { scope: "node"; nodeId: string; port: string };

/** Parses `$in.port`, `$out.port`, or `nodeId.port`; returns undefined when malformed. */
export function parseEndpoint(ref: unknown): ParsedEndpoint | undefined {
	if (typeof ref !== "string") return undefined;
	const dot = ref.indexOf(".");
	if (dot <= 0 || dot !== ref.lastIndexOf(".")) return undefined;
	const head = ref.slice(0, dot);
	const port = ref.slice(dot + 1);
	if (!PORT_NAME_PATTERN.test(port)) return undefined;
	if (head === "$in") return { scope: "in", port };
	if (head === "$out") return { scope: "out", port };
	if (!NODE_ID_PATTERN.test(head)) return undefined;
	return { scope: "node", nodeId: head, port };
}

/** Validates a git branch name (short name or `refs/heads/...`). */
export function validateTargetBranch(branch: unknown): string | undefined {
	if (typeof branch !== "string" || branch.length === 0) return "targetBranch must be a non-empty string";
	if (/[\s\x00-\x1f\x7f]/.test(branch)) return "targetBranch must not contain whitespace or control characters";
	if (branch.includes("..")) return "targetBranch must not contain '..'";
	if (/[~^:?*[\\]/.test(branch)) return "targetBranch must not contain ~ ^ : ? * [ or \\";
	if (branch.includes("@{") || branch === "@") return "targetBranch must not contain '@{' or be '@'";
	if (branch.startsWith("-") || branch.startsWith("/") || branch.endsWith("/") || branch.includes("//")) {
		return "targetBranch has an invalid '/' or leading '-'";
	}
	if (branch.endsWith(".") || branch.endsWith(".lock")) return "targetBranch must not end with '.' or '.lock'";
	if (branch.split("/").some((part) => part.startsWith("."))) return "targetBranch components must not start with '.'";
	return undefined;
}

function validatePortMap(map: unknown, label: string, issues: GraphValidationIssue[], nodeId?: string): NodePortMap {
	if (map === undefined) return emptyPortMap();
	if (!isRecord(map)) {
		issues.push({ code: "invalid_port_map", message: `${label} must be an object of port -> ArtifactKind`, nodeId });
		return emptyPortMap();
	}
	const out = emptyPortMap();
	for (const [port, kind] of Object.entries(map)) {
		if (!PORT_NAME_PATTERN.test(port)) {
			issues.push({ code: "invalid_port_name", message: `${label} port '${port}' must match ${PORT_NAME_PATTERN}`, nodeId });
			continue;
		}
		if (!includes(ARTIFACT_KINDS, kind)) {
			issues.push({ code: "invalid_artifact_kind", message: `${label} port '${port}' has unknown ArtifactKind ${JSON.stringify(kind)}`, nodeId });
			continue;
		}
		out[port] = kind;
	}
	return out;
}

function validateNodeShape(node: NodeSpec, issues: GraphValidationIssue[]): void {
	const nodeId = node.id;
	const raw = node as unknown as Record<string, unknown>;
	if (raw.label !== undefined && typeof raw.label !== "string") issues.push({ code: "invalid_node", message: `node '${nodeId}' label must be a string`, nodeId });
	if (raw.config !== undefined && !isRecord(raw.config)) issues.push({ code: "invalid_node", message: `node '${nodeId}' config must be an object`, nodeId });
	switch (node.kind) {
		case "agent":
			if (!includes(AGENT_IMPLS, raw.impl)) issues.push({ code: "invalid_agent_impl", message: `agent node '${nodeId}' has unknown impl ${JSON.stringify(raw.impl)}`, nodeId });
			if (raw.readOnly !== undefined && typeof raw.readOnly !== "boolean") issues.push({ code: "invalid_node", message: `agent node '${nodeId}' readOnly must be boolean`, nodeId });
			break;
		case "gate":
			if (!includes(GATE_VIAS, raw.via)) issues.push({ code: "invalid_gate_via", message: `gate node '${nodeId}' has unknown via ${JSON.stringify(raw.via)}`, nodeId });
			break;
		case "loop":
			if (!includes(LOOP_OVERS, raw.over)) issues.push({ code: "invalid_loop_over", message: `loop node '${nodeId}' over must be "once" | "tickets"`, nodeId });
			if (raw.mode !== undefined && !includes(LOOP_MODES, raw.mode)) issues.push({ code: "invalid_loop_mode", message: `loop node '${nodeId}' has unknown mode ${JSON.stringify(raw.mode)}`, nodeId });
			if (raw.sprint !== undefined && typeof raw.sprint !== "string") issues.push({ code: "invalid_node", message: `loop node '${nodeId}' sprint must be a string`, nodeId });
			if (typeof raw.subgraph !== "string" || !SPEC_ID_PATTERN.test(raw.subgraph)) {
				issues.push({ code: "invalid_loop_subgraph", message: `loop node '${nodeId}' must reference a valid subgraph id`, nodeId });
			}
			break;
		case "memory":
			if (!includes(MEMORY_OPS, raw.op)) issues.push({ code: "invalid_memory_op", message: `memory node '${nodeId}' op must be "read" | "write"`, nodeId });
			if (!includes(MEMORY_TIERS, raw.tier)) issues.push({ code: "invalid_memory_tier", message: `memory node '${nodeId}' has unknown tier ${JSON.stringify(raw.tier)}`, nodeId });
			break;
		default:
			issues.push({ code: "invalid_node_kind", message: `node '${nodeId}' has unknown kind ${JSON.stringify(raw.kind)}`, nodeId });
	}
}

/** Node-to-node dependency edges (deduplicated), ignoring `$in` / `$out` and unknown endpoints. */
function nodeDependencies(spec: SubGraphSpec, ids: ReadonlySet<string>): Map<string, Set<string>> {
	const deps = new Map<string, Set<string>>();
	for (const id of ids) deps.set(id, new Set());
	for (const edge of Array.isArray(spec.edges) ? spec.edges : []) {
		if (!Array.isArray(edge)) continue;
		const from = parseEndpoint(edge[0]);
		const to = parseEndpoint(edge[1]);
		if (from?.scope !== "node" || to?.scope !== "node") continue;
		if (!ids.has(from.nodeId) || !ids.has(to.nodeId)) continue;
		deps.get(to.nodeId)!.add(from.nodeId);
	}
	return deps;
}

/** Kahn's algorithm with declaration-order tie-breaking. Returns the order and nodes left on cycles. */
function kahn(spec: SubGraphSpec): { order: string[]; cyclic: string[] } {
	const nodes = Array.isArray(spec.nodes) ? spec.nodes : [];
	const ids: string[] = [];
	const seen = new Set<string>();
	for (const node of nodes) {
		if (isRecord(node) && typeof node.id === "string" && !seen.has(node.id)) {
			seen.add(node.id);
			ids.push(node.id);
		}
	}
	const deps = nodeDependencies(spec, seen);
	const indegree = new Map<string, number>();
	const dependents = new Map<string, string[]>();
	for (const id of ids) {
		indegree.set(id, deps.get(id)!.size);
		dependents.set(id, []);
	}
	for (const id of ids) for (const dep of deps.get(id)!) dependents.get(dep)!.push(id);
	const index = new Map(ids.map((id, i) => [id, i]));
	const ready = ids.filter((id) => indegree.get(id) === 0);
	const order: string[] = [];
	while (ready.length > 0) {
		ready.sort((a, b) => index.get(a)! - index.get(b)!);
		const id = ready.shift()!;
		order.push(id);
		for (const next of dependents.get(id)!) {
			const remaining = indegree.get(next)! - 1;
			indegree.set(next, remaining);
			if (remaining === 0) ready.push(next);
		}
	}
	const placed = new Set(order);
	return { order, cyclic: ids.filter((id) => !placed.has(id)) };
}

/** Deterministic topological node order. Throws on cycles (fail closed). */
export function topologicalOrder(spec: SubGraphSpec): string[] {
	const { order, cyclic } = kahn(spec);
	if (cyclic.length > 0) throw new Error(`graph_cycle: subgraph '${spec.id}' has a cycle through ${cyclic.join(", ")}`);
	return order;
}

/** Subgraph IDs referenced by loop nodes in declaration order (deduplicated). */
export function referencedSubgraphIds(spec: SubGraphSpec): string[] {
	const out: string[] = [];
	for (const node of Array.isArray(spec.nodes) ? spec.nodes : []) {
		if (isRecord(node) && node.kind === "loop" && typeof node.subgraph === "string" && !out.includes(node.subgraph)) out.push(node.subgraph);
	}
	return out;
}

/**
 * All subgraphs transitively reachable from `spec` through loop nodes (excluding `spec` itself
 * unless it is reached recursively). Unknown IDs are skipped.
 */
export function collectReachableSubgraphs(spec: SubGraphSpec, subgraphs: ReadonlyMap<string, SubGraphSpec>): SubGraphSpec[] {
	const out: SubGraphSpec[] = [];
	const visited = new Set<string>();
	const queue = [...referencedSubgraphIds(spec)];
	while (queue.length > 0) {
		const id = queue.shift()!;
		if (visited.has(id)) continue;
		visited.add(id);
		const child = subgraphs.get(id);
		if (!child) continue;
		out.push(child);
		queue.push(...referencedSubgraphIds(child));
	}
	return out;
}

/** Finds a recursive chain reachable from `spec` (e.g. [A, B, A]); undefined if none. */
function findRecursion(spec: SubGraphSpec, subgraphs: ReadonlyMap<string, SubGraphSpec> | undefined): string[] | undefined {
	const stack: string[] = [spec.id];
	const done = new Set<string>();
	const visit = (current: SubGraphSpec): string[] | undefined => {
		for (const ref of referencedSubgraphIds(current)) {
			const at = stack.indexOf(ref);
			if (at >= 0) return [...stack.slice(at), ref];
			if (done.has(ref)) continue;
			const child = ref === spec.id ? spec : subgraphs?.get(ref);
			if (!child) continue;
			stack.push(ref);
			const found = visit(child);
			stack.pop();
			if (found) return found;
			done.add(ref);
		}
		return undefined;
	};
	return visit(spec);
}

function samePortMap(a: NodePortMap, b: NodePortMap): boolean {
	const ak = Object.keys(a).sort();
	const bk = Object.keys(b).sort();
	return ak.length === bk.length && ak.every((key, i) => key === bk[i] && ownPort(a, key) === ownPort(b, key));
}

export function validateSubGraphSpec(spec: SubGraphSpec, subgraphs?: ReadonlyMap<string, SubGraphSpec>): GraphValidationResult {
	const issues: GraphValidationIssue[] = [];
	if (!isRecord(spec)) {
		return { ok: false, issues: [{ code: "invalid_spec", message: "spec must be an object" }], order: [] };
	}
	if (spec.version !== 1) issues.push({ code: "invalid_version", message: `spec version must be 1 (got ${JSON.stringify(spec.version)})` });
	if (typeof spec.id !== "string" || !SPEC_ID_PATTERN.test(spec.id)) issues.push({ code: "invalid_id", message: `spec id must match ${SPEC_ID_PATTERN}` });
	if (typeof spec.label !== "string") issues.push({ code: "invalid_label", message: "spec label must be a string" });
	const graphInputs = validatePortMap(spec.inputs, "spec inputs", issues);
	const graphOutputs = validatePortMap(spec.outputs, "spec outputs", issues);
	if (!isRecord(spec.inputs)) issues.push({ code: "invalid_port_map", message: "spec inputs must be declared" });
	if (!isRecord(spec.outputs)) issues.push({ code: "invalid_port_map", message: "spec outputs must be declared" });

	const nodes = new Map<string, { node: NodeSpec; inputs: NodePortMap; outputs: NodePortMap }>();
	if (!Array.isArray(spec.nodes)) {
		issues.push({ code: "invalid_nodes", message: "spec nodes must be an array" });
	} else {
		for (const node of spec.nodes) {
			if (!isRecord(node)) {
				issues.push({ code: "invalid_node", message: "node must be an object" });
				continue;
			}
			const nodeId = node.id;
			if (typeof nodeId !== "string" || !NODE_ID_PATTERN.test(nodeId)) {
				issues.push({ code: "invalid_node_id", message: `node id ${JSON.stringify(nodeId)} must match ${NODE_ID_PATTERN}` });
				continue;
			}
			if (nodes.has(nodeId)) {
				issues.push({ code: "duplicate_node_id", message: `duplicate node id '${nodeId}'`, nodeId });
				continue;
			}
			validateNodeShape(node, issues);
			const inputs = validatePortMap(node.inputs, `node '${nodeId}' inputs`, issues, nodeId);
			const outputs = validatePortMap(node.outputs, `node '${nodeId}' outputs`, issues, nodeId);
			nodes.set(nodeId, { node, inputs, outputs });
		}
	}

	// Edges: endpoint direction, declared ports, kind equality, unique target bindings.
	const boundTargets = new Map<string, GraphEdge>();
	if (!Array.isArray(spec.edges)) {
		issues.push({ code: "invalid_edges", message: "spec edges must be an array" });
	} else {
		for (const edge of spec.edges) {
			if (!Array.isArray(edge) || edge.length !== 2 || typeof edge[0] !== "string" || typeof edge[1] !== "string") {
				issues.push({ code: "invalid_edge", message: `edge must be a [fromPort, toPort] string pair: ${JSON.stringify(edge)}` });
				continue;
			}
			const from = parseEndpoint(edge[0]);
			const to = parseEndpoint(edge[1]);
			let fromKind: ArtifactKind | undefined;
			let toKind: ArtifactKind | undefined;
			if (!from) {
				issues.push({ code: "invalid_edge_endpoint", message: `malformed edge source '${edge[0]}'`, edge });
			} else if (from.scope === "out") {
				issues.push({ code: "invalid_edge_direction", message: `'$out.*' may only be an edge target ('${edge[0]}')`, edge });
			} else if (from.scope === "in") {
				fromKind = ownPort(graphInputs, from.port);
				if (!fromKind) issues.push({ code: "unknown_port", message: `edge source '${edge[0]}' is not a declared spec input`, edge });
			} else {
				const entry = nodes.get(from.nodeId);
				if (!entry) issues.push({ code: "unknown_node", message: `edge source references unknown node '${from.nodeId}'`, edge });
				else {
					fromKind = ownPort(entry.outputs, from.port);
					if (!fromKind) issues.push({ code: "unknown_port", message: `edge source '${edge[0]}' is not a declared output of node '${from.nodeId}'`, nodeId: from.nodeId, edge });
				}
			}
			if (!to) {
				issues.push({ code: "invalid_edge_endpoint", message: `malformed edge target '${edge[1]}'`, edge });
			} else if (to.scope === "in") {
				issues.push({ code: "invalid_edge_direction", message: `'$in.*' may only be an edge source ('${edge[1]}')`, edge });
			} else if (to.scope === "out") {
				toKind = ownPort(graphOutputs, to.port);
				if (!toKind) issues.push({ code: "unknown_port", message: `edge target '${edge[1]}' is not a declared spec output`, edge });
			} else {
				const entry = nodes.get(to.nodeId);
				if (!entry) issues.push({ code: "unknown_node", message: `edge target references unknown node '${to.nodeId}'`, edge });
				else {
					toKind = ownPort(entry.inputs, to.port);
					if (!toKind) issues.push({ code: "unknown_port", message: `edge target '${edge[1]}' is not a declared input of node '${to.nodeId}'`, nodeId: to.nodeId, edge });
				}
			}
			if (fromKind && toKind && fromKind !== toKind) {
				issues.push({ code: "port_type_mismatch", message: `edge ${edge[0]} (${fromKind}) -> ${edge[1]} (${toKind}) has mismatched ArtifactKind`, edge });
			}
			if (to && to.scope !== "in") {
				const prior = boundTargets.get(edge[1]);
				if (prior) issues.push({ code: "duplicate_input_binding", message: `target '${edge[1]}' is bound more than once`, edge });
				else boundTargets.set(edge[1], edge);
			}
		}
	}
	// Every declared node input and spec output must be bound (the executor cannot invent artifacts).
	for (const [nodeId, entry] of nodes) {
		for (const port of Object.keys(entry.inputs)) {
			if (!boundTargets.has(`${nodeId}.${port}`)) issues.push({ code: "unbound_input", message: `input '${nodeId}.${port}' has no incoming edge`, nodeId });
		}
	}
	for (const port of Object.keys(graphOutputs)) {
		if (!boundTargets.has(`$out.${port}`)) issues.push({ code: "unbound_output", message: `spec output '$out.${port}' has no incoming edge` });
	}

	// Loops: subgraph existence, port compatibility for inline expansion, recursion.
	for (const [nodeId, entry] of nodes) {
		const node = entry.node;
		if (node.kind !== "loop" || typeof node.subgraph !== "string") continue;
		if (node.subgraph === spec.id) continue; // reported below as recursion
		if (!subgraphs) continue;
		const child = subgraphs.get(node.subgraph);
		if (!child) {
			issues.push({ code: "unknown_subgraph", message: `loop node '${nodeId}' references unknown subgraph '${node.subgraph}'`, nodeId });
			continue;
		}
		if (node.over === "once" && isRecord(child.inputs) && isRecord(child.outputs)) {
			if (!samePortMap(entry.inputs, child.inputs)) {
				issues.push({ code: "subgraph_port_mismatch", message: `loop node '${nodeId}' inputs must equal subgraph '${child.id}' inputs`, nodeId });
			}
			for (const [port, kind] of Object.entries(entry.outputs)) {
				if (ownPort(child.outputs as NodePortMap, port) !== kind) {
					issues.push({ code: "subgraph_port_mismatch", message: `loop node '${nodeId}' output '${port}' (${kind}) is not provided by subgraph '${child.id}'`, nodeId });
				}
			}
		}
	}
	if (typeof spec.id === "string") {
		const chain = findRecursion(spec, subgraphs);
		if (chain) issues.push({ code: "subgraph_recursion", message: `recursive subgraph chain: ${chain.join(" -> ")}` });
	}

	const { order, cyclic } = kahn(spec);
	if (cyclic.length > 0) {
		for (const nodeId of cyclic) issues.push({ code: "graph_cycle", message: `node '${nodeId}' is on or behind a dependency cycle`, nodeId });
	}
	const ok = issues.length === 0;
	return { ok, issues, order: ok ? order : [] };
}

function isolationIssuesFor(graph: SubGraphSpec, where: string, issues: GraphValidationIssue[]): void {
	for (const node of Array.isArray(graph.nodes) ? graph.nodes : []) {
		if (!isRecord(node) || node.kind !== "agent") continue;
		const readOnlyOk = node.readOnly === true || (node.readOnly === undefined && includes(READ_ONLY_AGENT_IMPLS, node.impl));
		if (!readOnlyOk) {
			issues.push({ code: "isolation_write_agent", message: `read_research forbids write-capable agent '${node.id}' (impl ${node.impl})${where}`, nodeId: node.id });
		} else if (includes(BRANCH_MUTATING_AGENT_IMPLS, node.impl)) {
			issues.push({ code: "isolation_branch_mutation", message: `read_research forbids branch-mutating agent impl '${node.impl}' on '${node.id}'${where}`, nodeId: node.id });
		}
	}
}

export function validateWorkflowSpec(spec: WorkflowSpec, subgraphs?: ReadonlyMap<string, SubGraphSpec>): GraphValidationResult {
	const base = validateSubGraphSpec(spec, subgraphs);
	if (!isRecord(spec)) return base;
	const issues = [...base.issues];
	if (!includes(ISOLATIONS, spec.isolation)) {
		issues.push({ code: "invalid_isolation", message: `isolation must be "read_research" | "branch_build" (got ${JSON.stringify(spec.isolation)})` });
	} else if (spec.isolation === "read_research") {
		if (spec.targetBranch !== undefined) {
			issues.push({ code: "isolation_branch_mutation", message: "read_research workflows cannot set targetBranch (branch_build only)" });
		}
		isolationIssuesFor(spec, "", issues);
		for (const node of Array.isArray(spec.nodes) ? spec.nodes : []) {
			if (!isRecord(node) || node.kind !== "loop" || typeof node.subgraph !== "string") continue;
			if (!subgraphs?.has(node.subgraph) && node.subgraph !== spec.id) {
				issues.push({ code: "isolation_unverifiable", message: `read_research cannot verify loop '${node.id}' subgraph '${node.subgraph}' is read-only without a registry`, nodeId: node.id });
			}
		}
		if (subgraphs) {
			for (const child of collectReachableSubgraphs(spec, subgraphs)) isolationIssuesFor(child, ` in subgraph '${child.id}'`, issues);
		}
	} else if (spec.targetBranch !== undefined) {
		const problem = validateTargetBranch(spec.targetBranch);
		if (problem) issues.push({ code: "invalid_target_branch", message: problem });
	}
	const ok = issues.length === 0;
	return { ok, issues, order: ok ? base.order : [] };
}
