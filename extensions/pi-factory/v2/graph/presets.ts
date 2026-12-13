/** E1-02 immutable built-in sub-graphs and workflows. */
import type { SubGraphSpec, WorkflowSpec } from "../types.ts";

/** Recursively freezes a plain JSON-like value so built-ins cannot be mutated in place. */
export function deepFreeze<T>(value: T): T {
	if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
	}
	return value;
}

/** One ticket built by V1 `build_review`, mechanically gated, then recorded as STATE. */
export const BUILTIN_TICKET_BUILD_SUBGRAPH: SubGraphSpec = deepFreeze<SubGraphSpec>({
	version: 1,
	id: "ticket-build",
	label: "Ticket build (build_review → check → state)",
	inputs: { tickets: "TicketBatch" },
	outputs: { worktree: "WorktreeRef", verdict: "VerdictRef", state: "MemoryPatch" },
	nodes: [
		{ id: "build", kind: "agent", impl: "build_review", inputs: { tickets: "TicketBatch" }, outputs: { worktree: "WorktreeRef" } },
		{ id: "check", kind: "gate", via: "cmd", inputs: { worktree: "WorktreeRef" }, outputs: { verdict: "VerdictRef" } },
		{ id: "state", kind: "memory", op: "write", tier: "state", inputs: { verdict: "VerdictRef" }, outputs: { patch: "MemoryPatch" } },
	],
	edges: [
		["$in.tickets", "build.tickets"],
		["build.worktree", "check.worktree"],
		["check.verdict", "state.verdict"],
		["build.worktree", "$out.worktree"],
		["check.verdict", "$out.verdict"],
		["state.patch", "$out.state"],
	],
});

/** One ticket worked interactively in a tmux pane, then gated and cross-family reviewed. */
export const BUILTIN_TICKET_TMUX_SUBGRAPH: SubGraphSpec = deepFreeze<SubGraphSpec>({
	version: 1,
	id: "ticket-tmux",
	label: "Ticket tmux (tmux_ticket → check → review → state)",
	inputs: { tickets: "TicketBatch" },
	outputs: { worktree: "WorktreeRef", verdict: "VerdictRef", state: "MemoryPatch" },
	nodes: [
		{ id: "work", kind: "agent", impl: "tmux_ticket", inputs: { tickets: "TicketBatch" }, outputs: { worktree: "WorktreeRef" } },
		{ id: "check", kind: "gate", via: "cmd", inputs: { worktree: "WorktreeRef" }, outputs: { worktree: "WorktreeRef" } },
		{ id: "review", kind: "agent", impl: "review_only", readOnly: true, inputs: { worktree: "WorktreeRef" }, outputs: { verdict: "VerdictRef" } },
		{ id: "state", kind: "memory", op: "write", tier: "state", inputs: { verdict: "VerdictRef" }, outputs: { patch: "MemoryPatch" } },
	],
	edges: [
		["$in.tickets", "work.tickets"],
		["work.worktree", "check.worktree"],
		["check.worktree", "review.worktree"],
		["review.verdict", "state.verdict"],
		["check.worktree", "$out.worktree"],
		["review.verdict", "$out.verdict"],
		["state.patch", "$out.state"],
	],
});

/** Spec → tickets → human approval → per-ticket build loop → STATE. */
export const BUILTIN_SPRINT_BUILD_WORKFLOW: WorkflowSpec = deepFreeze<WorkflowSpec>({
	version: 1,
	id: "sprint-build",
	label: "Sprint build",
	isolation: "branch_build",
	inputs: { spec: "SpecRef" },
	outputs: { tickets: "TicketBatch", verdict: "VerdictRef", state: "MemoryPatch" },
	nodes: [
		{ id: "ticketize", kind: "agent", impl: "ticketizer", inputs: { spec: "SpecRef" }, outputs: { tickets: "TicketBatch" } },
		{ id: "approve", kind: "gate", via: "human", inputs: { tickets: "TicketBatch" }, outputs: { tickets: "TicketBatch" } },
		{
			id: "tickets",
			kind: "loop",
			over: "tickets",
			mode: "disjoint_parallel",
			subgraph: "ticket-build",
			inputs: { tickets: "TicketBatch" },
			outputs: { verdict: "VerdictRef" },
		},
		{ id: "state", kind: "memory", op: "write", tier: "state", inputs: { verdict: "VerdictRef" }, outputs: { patch: "MemoryPatch" } },
	],
	edges: [
		["$in.spec", "ticketize.spec"],
		["ticketize.tickets", "approve.tickets"],
		["approve.tickets", "tickets.tickets"],
		["tickets.verdict", "state.verdict"],
		["approve.tickets", "$out.tickets"],
		["tickets.verdict", "$out.verdict"],
		["state.patch", "$out.state"],
	],
});

/** Read-only research: recon + council in parallel, evidence-backed finding, provisional decision. */
export const BUILTIN_RESEARCH_WORKFLOW: WorkflowSpec = deepFreeze<WorkflowSpec>({
	version: 1,
	id: "research",
	label: "Read-only research",
	isolation: "read_research",
	inputs: { spec: "SpecRef" },
	outputs: { verdict: "VerdictRef", decision: "DecisionRef", finding: "MemoryPatch", proposal: "MemoryPatch" },
	nodes: [
		{ id: "recon", kind: "agent", impl: "recon", readOnly: true, inputs: { spec: "SpecRef" }, outputs: { verdict: "VerdictRef" } },
		{ id: "council", kind: "agent", impl: "council", readOnly: true, inputs: { spec: "SpecRef" }, outputs: { decision: "DecisionRef" } },
		{ id: "finding", kind: "memory", op: "write", tier: "finding", inputs: { verdict: "VerdictRef" }, outputs: { patch: "MemoryPatch" } },
		{ id: "propose", kind: "memory", op: "write", tier: "decision", inputs: { decision: "DecisionRef" }, outputs: { patch: "MemoryPatch" } },
	],
	edges: [
		["$in.spec", "recon.spec"],
		["$in.spec", "council.spec"],
		["recon.verdict", "finding.verdict"],
		["council.decision", "propose.decision"],
		["recon.verdict", "$out.verdict"],
		["council.decision", "$out.decision"],
		["finding.patch", "$out.finding"],
		["propose.patch", "$out.proposal"],
	],
});

/** Read-only Map view: no set/delete/clear exposed at runtime. */
export function frozenMap<V>(entries: Array<[string, V]>): ReadonlyMap<string, V> {
	const map = new Map(entries);
	const view: ReadonlyMap<string, V> = {
		get size() {
			return map.size;
		},
		get: (key) => map.get(key),
		has: (key) => map.has(key),
		forEach: (fn, thisArg) => map.forEach((value, key) => fn.call(thisArg, value, key, view)),
		entries: () => map.entries(),
		keys: () => map.keys(),
		values: () => map.values(),
		[Symbol.iterator]: () => map[Symbol.iterator](),
	};
	return Object.freeze(view);
}

export const BUILTIN_SUBGRAPHS: ReadonlyMap<string, SubGraphSpec> = frozenMap([
	[BUILTIN_TICKET_BUILD_SUBGRAPH.id, BUILTIN_TICKET_BUILD_SUBGRAPH],
	[BUILTIN_TICKET_TMUX_SUBGRAPH.id, BUILTIN_TICKET_TMUX_SUBGRAPH],
]);

export const BUILTIN_WORKFLOWS: ReadonlyMap<string, WorkflowSpec> = frozenMap([
	[BUILTIN_SPRINT_BUILD_WORKFLOW.id, BUILTIN_SPRINT_BUILD_WORKFLOW],
	[BUILTIN_RESEARCH_WORKFLOW.id, BUILTIN_RESEARCH_WORKFLOW],
]);
