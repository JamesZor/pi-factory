import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

import {
	BUILTIN_RESEARCH_WORKFLOW,
	BUILTIN_SPRINT_BUILD_WORKFLOW,
	BUILTIN_SUBGRAPHS,
	BUILTIN_TICKET_BUILD_SUBGRAPH,
	BUILTIN_TICKET_TMUX_SUBGRAPH,
	BUILTIN_WORKFLOWS,
	GraphExecutor,
	createFlowCheckpoint,
	specSha256,
	topologicalOrder,
	validateSubGraphSpec,
	validateTargetBranch,
	validateWorkflowSpec,
	type GraphExecutionContext,
	type NodeHandler,
	type NodeHandlers,
	type NodeStepOutcome,
} from "../extensions/pi-factory/v2/graph/index.ts";
import {
	canonicalJson,
	sha256Hex,
	type ArtifactHandle,
	type ArtifactKind,
	type FlowCheckpoint,
	type NodeSpec,
	type SubGraphSpec,
	type WorkflowSpec,
} from "../extensions/pi-factory/v2/types.ts";

const clone = <T>(v: T): T => structuredClone(v) as T;
const codes = (r: { issues: { code: string }[] }) => r.issues.map((i) => i.code);

function handle(kind: ArtifactKind, id: string): ArtifactHandle {
	return { kind, id, sha256: sha256Hex(`${kind}:${id}`) };
}

function sub(partial: Partial<SubGraphSpec> & Pick<SubGraphSpec, "id" | "nodes" | "edges">): SubGraphSpec {
	return { version: 1, label: partial.id, inputs: {}, outputs: {}, ...partial };
}

function wf(partial: Partial<WorkflowSpec> & Pick<WorkflowSpec, "id" | "nodes" | "edges">): WorkflowSpec {
	return { version: 1, label: partial.id, inputs: {}, outputs: {}, isolation: "branch_build", ...partial };
}

/** Handler that emits a deterministic handle for every declared output and records calls. */
function recorder(calls: string[], overrides: Record<string, (node: NodeSpec, inputs: Record<string, ArtifactHandle>) => NodeStepOutcome | Promise<NodeStepOutcome>> = {}): NodeHandler {
	return async (node, inputs) => {
		calls.push(node.id);
		const o = Object.hasOwn(overrides, node.id) ? overrides[node.id] : undefined;
		if (o) return o(node, inputs);
		const outputs: Record<string, ArtifactHandle> = {};
		for (const [port, kind] of Object.entries(node.outputs ?? {})) outputs[port] = handle(kind, `${node.id}.${port}`);
		return { status: "done", outputs };
	};
}

function allHandlers(h: NodeHandler): NodeHandlers {
	return { agent: h, gate: h, loop: h, memory: h };
}

function makeCtx(workflow: WorkflowSpec, extra: Partial<GraphExecutionContext> = {}): GraphExecutionContext & { saved: FlowCheckpoint[] } {
	const saved: FlowCheckpoint[] = [];
	const ctx = {
		flowId: "flow-1",
		isolation: workflow.isolation,
		checkpoint: createFlowCheckpoint("flow-1", workflow, "2026-12-13T00:00:00.000Z"),
		subgraphs: BUILTIN_SUBGRAPHS,
		onCheckpoint: (cp: FlowCheckpoint) => {
			saved.push(cp);
		},
		saved,
		...extra,
	};
	return ctx;
}

// ---------------------------------------------------------------------------------------
describe("validator: basic shape", () => {
	test("accepts a simple linear graph and returns deterministic Kahn order", () => {
		const spec = sub({
			id: "lin",
			inputs: { spec: "SpecRef" },
			outputs: { v: "VerdictRef" },
			nodes: [
				{ id: "c", kind: "gate", via: "cmd", inputs: { w: "WorktreeRef" }, outputs: { v: "VerdictRef" } },
				{ id: "a", kind: "agent", impl: "build_review", inputs: { s: "SpecRef" }, outputs: { w: "WorktreeRef" } },
				{ id: "z", kind: "agent", impl: "recon", inputs: { s: "SpecRef" }, outputs: {} },
			],
			edges: [
				["$in.spec", "a.s"],
				["$in.spec", "z.s"],
				["a.w", "c.w"],
				["c.v", "$out.v"],
			],
		});
		const r = validateSubGraphSpec(spec);
		assert.deepEqual(r.issues, []);
		assert.equal(r.ok, true);
		assert.deepEqual(r.order, ["a", "c", "z"]);
		assert.deepEqual(topologicalOrder(spec), ["a", "c", "z"]);
	});

	test("rejects bad version, id, duplicate node ids, unknown node kinds", () => {
		const spec = sub({
			id: "bad id!",
			nodes: [
				{ id: "a", kind: "gate", via: "cmd" },
				{ id: "a", kind: "gate", via: "cmd" },
				{ id: "b", kind: "webhook" } as unknown as NodeSpec,
				{ id: "c", kind: "agent", impl: "magic" } as unknown as NodeSpec,
			],
			edges: [],
		});
		(spec as { version: number }).version = 2;
		const r = validateSubGraphSpec(spec);
		assert.equal(r.ok, false);
		assert.deepEqual(r.order, []);
		for (const c of ["invalid_version", "invalid_id", "duplicate_node_id", "invalid_node_kind", "invalid_agent_impl"]) assert.ok(codes(r).includes(c), c);
		assert.equal(validateSubGraphSpec(sub({ id: "", nodes: [], edges: [] })).ok, false);
	});

	test("edge endpoints: $in only as source, $out only as target, declared ports only", () => {
		const base = {
			id: "e",
			inputs: { s: "SpecRef" as const },
			outputs: { s: "SpecRef" as const },
			nodes: [{ id: "a", kind: "agent", impl: "recon", inputs: { s: "SpecRef" }, outputs: { s: "SpecRef" } } as NodeSpec],
		};
		const ok = validateSubGraphSpec(sub({ ...base, edges: [["$in.s", "a.s"], ["a.s", "$out.s"]] }));
		assert.equal(ok.ok, true, JSON.stringify(ok.issues));
		const r1 = validateSubGraphSpec(sub({ ...base, edges: [["$out.s", "a.s"], ["a.s", "$in.s"]] }));
		assert.equal(codes(r1).filter((c) => c === "invalid_edge_direction").length, 2);
		const r2 = validateSubGraphSpec(sub({ ...base, edges: [["$in.s", "a.nope"], ["ghost.s", "$out.s"]] }));
		assert.ok(codes(r2).includes("unknown_port"));
		assert.ok(codes(r2).includes("unknown_node"));
		const r3 = validateSubGraphSpec(sub({ ...base, edges: [["$in.s", "a.s"], ["a.s", "$out.s"], ["a.s.x", "$out.s"]] }));
		assert.ok(codes(r3).includes("invalid_edge_endpoint"));
		// output-as-target and input-as-source are rejected
		const r4 = validateSubGraphSpec(sub({ ...base, edges: [["$in.s", "a.s"], ["a.s", "$out.s"], ["$in.s", "$out.s"]] }));
		assert.ok(codes(r4).includes("duplicate_input_binding"));
	});

	test("rejects duplicate target input bindings and unbound inputs", () => {
		const spec = sub({
			id: "dup",
			inputs: { a: "SpecRef", b: "SpecRef" },
			nodes: [
				{ id: "n", kind: "agent", impl: "recon", inputs: { s: "SpecRef" } },
				{ id: "m", kind: "agent", impl: "recon", inputs: { s: "SpecRef" } },
			],
			edges: [
				["$in.a", "n.s"],
				["$in.b", "n.s"],
			],
		});
		const r = validateSubGraphSpec(spec);
		assert.ok(codes(r).includes("duplicate_input_binding"));
		assert.ok(codes(r).includes("unbound_input"));
	});

	test("port type mismatch is rejected with exact ArtifactKind equality", () => {
		const spec = sub({
			id: "mm",
			inputs: { s: "SpecRef" },
			nodes: [
				{ id: "a", kind: "agent", impl: "build_review", inputs: { s: "SpecRef" }, outputs: { w: "WorktreeRef" } },
				{ id: "b", kind: "gate", via: "cmd", inputs: { v: "VerdictRef" } },
			],
			edges: [
				["$in.s", "a.s"],
				["a.w", "b.v"],
			],
		});
		const r = validateSubGraphSpec(spec);
		assert.equal(r.ok, false);
		const issue = r.issues.find((i) => i.code === "port_type_mismatch");
		assert.ok(issue);
		assert.deepEqual(issue.edge, ["a.w", "b.v"]);
		// $in -> node mismatch too
		const r2 = validateSubGraphSpec(sub({ id: "mm2", inputs: { s: "TicketBatch" }, nodes: [{ id: "a", kind: "agent", impl: "recon", inputs: { s: "SpecRef" } }], edges: [["$in.s", "a.s"]] }));
		assert.ok(codes(r2).includes("port_type_mismatch"));
		// unknown ArtifactKind
		const r3 = validateSubGraphSpec(sub({ id: "mm3", inputs: { s: "Blob" as ArtifactKind }, nodes: [], edges: [] }));
		assert.ok(codes(r3).includes("invalid_artifact_kind"));
	});
});

describe("validator: cycles", () => {
	test("rejects a cycle with graph_cycle and no order; topologicalOrder throws", () => {
		const spec = sub({
			id: "cyc",
			inputs: { s: "SpecRef" },
			nodes: [
				{ id: "start", kind: "agent", impl: "recon", inputs: { s: "SpecRef" }, outputs: { s: "SpecRef" } },
				{ id: "a", kind: "agent", impl: "recon", inputs: { s: "SpecRef", back: "VerdictRef" }, outputs: { v: "VerdictRef" } },
				{ id: "b", kind: "gate", via: "cmd", inputs: { v: "VerdictRef" }, outputs: { v: "VerdictRef" } },
			],
			edges: [
				["$in.s", "start.s"],
				["start.s", "a.s"],
				["a.v", "b.v"],
				["b.v", "a.back"],
			],
		});
		const r = validateSubGraphSpec(spec);
		assert.equal(r.ok, false);
		assert.deepEqual(r.order, []);
		const cyc = r.issues.filter((i) => i.code === "graph_cycle").map((i) => i.nodeId).sort();
		assert.deepEqual(cyc, ["a", "b"]);
		assert.throws(() => topologicalOrder(spec), /graph_cycle/);
	});

	test("rejects self-loop", () => {
		const spec = sub({
			id: "self",
			nodes: [{ id: "a", kind: "gate", via: "cmd", inputs: { v: "VerdictRef" }, outputs: { v: "VerdictRef" } }],
			edges: [["a.v", "a.v"]],
		});
		assert.ok(codes(validateSubGraphSpec(spec)).includes("graph_cycle"));
	});
});

describe("validator: loops and subgraph recursion", () => {
	const loopNode = (id: string, subgraph: string, over: "once" | "tickets" = "once"): NodeSpec => ({ id, kind: "loop", over, subgraph });

	test("loop over must be once|tickets; unknown subgraph rejected when registry given", () => {
		const bad = sub({ id: "p", nodes: [{ id: "l", kind: "loop", over: "forever", subgraph: "x" } as unknown as NodeSpec], edges: [] });
		assert.ok(codes(validateSubGraphSpec(bad)).includes("invalid_loop_over"));
		const missing = sub({ id: "p", nodes: [loopNode("l", "nope")], edges: [] });
		assert.equal(validateSubGraphSpec(missing).ok, true, "no registry: existence unchecked");
		assert.ok(codes(validateSubGraphSpec(missing, new Map())).includes("unknown_subgraph"));
	});

	test("self-recursion fails with subgraph_recursion (with and without registry)", () => {
		const a = sub({ id: "A", nodes: [loopNode("l", "A")], edges: [] });
		assert.ok(codes(validateSubGraphSpec(a)).includes("subgraph_recursion"));
		assert.ok(codes(validateSubGraphSpec(a, new Map([["A", a]]))).includes("subgraph_recursion"));
	});

	test("A -> B -> A recursion fails; tickets loops count too", () => {
		const a = sub({ id: "A", nodes: [loopNode("l", "B")], edges: [] });
		const b = sub({ id: "B", nodes: [loopNode("m", "A", "tickets")], edges: [] });
		const reg = new Map([["A", a], ["B", b]]);
		const r = validateSubGraphSpec(a, reg);
		assert.ok(codes(r).includes("subgraph_recursion"));
		assert.match(r.issues.find((i) => i.code === "subgraph_recursion")!.message, /A -> B -> A/);
		assert.ok(codes(validateSubGraphSpec(b, reg)).includes("subgraph_recursion"));
		// a workflow reaching a recursive chain deeper down also fails
		const c = sub({ id: "C", nodes: [loopNode("x", "B")], edges: [] });
		reg.set("C", c);
		assert.ok(codes(validateWorkflowSpec(wf({ id: "W", nodes: [loopNode("y", "C")], edges: [] }), reg)).includes("subgraph_recursion"));
		// diamond (non-recursive) is fine
		const leaf = sub({ id: "L", nodes: [], edges: [] });
		const d1 = sub({ id: "D1", nodes: [loopNode("x", "L")], edges: [] });
		const d2 = sub({ id: "D2", nodes: [loopNode("x", "L")], edges: [] });
		const reg2 = new Map([["L", leaf], ["D1", d1], ["D2", d2]]);
		assert.equal(validateWorkflowSpec(wf({ id: "W", nodes: [loopNode("a", "D1"), loopNode("b", "D2")], edges: [] }), reg2).ok, true);
	});

	test("loop once ports must match the subgraph interface", () => {
		const reg = new Map([["ticket-build", BUILTIN_TICKET_BUILD_SUBGRAPH]]);
		const w = wf({
			id: "w",
			inputs: { t: "TicketBatch" },
			nodes: [{ id: "l", kind: "loop", over: "once", subgraph: "ticket-build", inputs: { t: "TicketBatch" }, outputs: { verdict: "VerdictRef" } }],
			edges: [["$in.t", "l.t"]],
		});
		assert.ok(codes(validateWorkflowSpec(w, reg)).includes("subgraph_port_mismatch"));
	});
});

describe("validator: workflow isolation", () => {
	const agent = (id: string, impl: string, readOnly?: boolean): NodeSpec =>
		({ id, kind: "agent", impl, ...(readOnly === undefined ? {} : { readOnly }) }) as NodeSpec;

	test("read_research rejects write-capable agents", () => {
		for (const [impl, readOnly] of [["build_review", undefined], ["ticketizer", undefined], ["review_only", false], ["recon", false]] as const) {
			const r = validateWorkflowSpec(wf({ id: "r", isolation: "read_research", nodes: [agent("a", impl, readOnly)], edges: [] }));
			assert.equal(r.ok, false, `${impl}/${readOnly}`);
			assert.ok(codes(r).includes("isolation_write_agent"), `${impl}/${readOnly}`);
		}
	});

	test("read_research accepts implicit read-only impls and explicit readOnly:true", () => {
		for (const impl of ["review_only", "council", "recon"]) {
			assert.equal(validateWorkflowSpec(wf({ id: "r", isolation: "read_research", nodes: [agent("a", impl)], edges: [] })).ok, true, impl);
		}
		assert.equal(validateWorkflowSpec(wf({ id: "r", isolation: "read_research", nodes: [agent("a", "ticketizer", true)], edges: [] })).ok, true);
	});

	test("read_research rejects branch-mutating impls even if flagged readOnly, and targetBranch", () => {
		const r = validateWorkflowSpec(wf({ id: "r", isolation: "read_research", nodes: [agent("a", "build_review", true)], edges: [] }));
		assert.ok(codes(r).includes("isolation_branch_mutation"));
		const r2 = validateWorkflowSpec(wf({ id: "r", isolation: "read_research", targetBranch: "factory/x", nodes: [], edges: [] }));
		assert.ok(codes(r2).includes("isolation_branch_mutation"));
	});

	test("read_research checks agents inside referenced subgraphs and fails closed without a registry", () => {
		const w = wf({
			id: "r",
			isolation: "read_research",
			inputs: { t: "TicketBatch" },
			nodes: [{ id: "l", kind: "loop", over: "tickets", subgraph: "ticket-build", inputs: { t: "TicketBatch" } }],
			edges: [["$in.t", "l.t"]],
		});
		assert.ok(codes(validateWorkflowSpec(w, BUILTIN_SUBGRAPHS)).includes("isolation_write_agent"));
		assert.ok(codes(validateWorkflowSpec(w)).includes("isolation_unverifiable"));
	});

	test("branch_build validates targetBranch", () => {
		assert.equal(validateWorkflowSpec(wf({ id: "b", targetBranch: "factory/v2-sprint", nodes: [], edges: [] })).ok, true);
		for (const bad of ["has space", "a..b", "ctl\x01", "tab\tx", "", "x.lock", "-x", "a:b"]) {
			const r = validateWorkflowSpec(wf({ id: "b", targetBranch: bad, nodes: [], edges: [] }));
			assert.ok(codes(r).includes("invalid_target_branch"), JSON.stringify(bad));
		}
		assert.equal(validateTargetBranch("refs/heads/factory/x"), undefined);
		assert.ok(codes(validateWorkflowSpec(wf({ id: "b", isolation: "sandbox" as never, nodes: [], edges: [] }))).includes("invalid_isolation"));
	});
});

describe("presets", () => {
	test("all built-ins validate and are deeply immutable", () => {
		for (const s of [BUILTIN_TICKET_BUILD_SUBGRAPH, BUILTIN_TICKET_TMUX_SUBGRAPH]) {
			const r = validateSubGraphSpec(s, BUILTIN_SUBGRAPHS);
			assert.equal(r.ok, true, `${s.id}: ${JSON.stringify(r.issues)}`);
			assert.equal(r.order.length, s.nodes.length);
		}
		for (const w of [BUILTIN_SPRINT_BUILD_WORKFLOW, BUILTIN_RESEARCH_WORKFLOW]) {
			const r = validateWorkflowSpec(w, BUILTIN_SUBGRAPHS);
			assert.equal(r.ok, true, `${w.id}: ${JSON.stringify(r.issues)}`);
		}
		assert.equal(BUILTIN_RESEARCH_WORKFLOW.isolation, "read_research");
		assert.equal(BUILTIN_SPRINT_BUILD_WORKFLOW.isolation, "branch_build");
		assert.deepEqual([...BUILTIN_SUBGRAPHS.keys()].sort(), ["ticket-build", "ticket-tmux"]);
		assert.deepEqual([...BUILTIN_WORKFLOWS.keys()].sort(), ["research", "sprint-build"]);
		assert.equal(BUILTIN_WORKFLOWS.get("research"), BUILTIN_RESEARCH_WORKFLOW);
		assert.ok(Object.isFrozen(BUILTIN_SPRINT_BUILD_WORKFLOW));
		assert.ok(Object.isFrozen(BUILTIN_SPRINT_BUILD_WORKFLOW.nodes[0]));
		assert.ok(Object.isFrozen(BUILTIN_SPRINT_BUILD_WORKFLOW.edges[0]));
		assert.throws(() => {
			(BUILTIN_TICKET_BUILD_SUBGRAPH.nodes as NodeSpec[]).push({ id: "x", kind: "gate", via: "cmd" });
		});
		assert.throws(() => (BUILTIN_SUBGRAPHS as Map<string, SubGraphSpec>).set("x", BUILTIN_TICKET_BUILD_SUBGRAPH));
	});
});

// ---------------------------------------------------------------------------------------
const SPEC_IN = { spec: handle("SpecRef", "spec-1") };

describe("executor: approval gate", () => {
	const custom = wf({
		id: "custom",
		inputs: { spec: "SpecRef" },
		outputs: { v: "VerdictRef" },
		nodes: [{ id: "a", kind: "agent", impl: "review_only", inputs: { s: "SpecRef" }, outputs: { v: "VerdictRef" } }],
		edges: [["$in.spec", "a.s"], ["a.v", "$out.v"]],
	});

	test("non-builtin workflow without approval settles needs_you and runs nothing", async () => {
		const calls: string[] = [];
		const ctx = makeCtx(custom);
		const res = await new GraphExecutor({ workflow: custom, handlers: allHandlers(recorder(calls)) }).run(ctx, SPEC_IN);
		assert.equal(res.status, "needs_you");
		assert.match(res.error!, /spec_unapproved/);
		assert.match(res.error!, new RegExp(specSha256(custom)));
		assert.deepEqual(calls, []);
		assert.equal(ctx.saved.at(-1)!.status, "needs_you");
	});

	test("approval binds sha256Hex(canonicalJson(spec)); a modified spec needs re-approval", async () => {
		const sha = sha256Hex(canonicalJson(custom));
		assert.equal(specSha256(custom), sha);
		const approved = new Map([["custom", sha]]);
		const isSpecApproved = (id: string, h: string) => approved.get(id) === h;
		const calls: string[] = [];
		const res = await new GraphExecutor({ workflow: custom, handlers: allHandlers(recorder(calls)) }).run(makeCtx(custom, { isSpecApproved }), SPEC_IN);
		assert.equal(res.status, "completed", res.error);
		assert.deepEqual(calls, ["a"]);

		const tampered = clone(custom);
		tampered.label = "sneaky";
		const res2 = await new GraphExecutor({ workflow: tampered, handlers: allHandlers(recorder([])) }).run(makeCtx(tampered, { isSpecApproved }), SPEC_IN);
		assert.equal(res2.status, "needs_you");
	});

	test("builtins run without approval, but a forged builtin id with different content does not", async () => {
		const calls: string[] = [];
		const res = await new GraphExecutor({ workflow: BUILTIN_RESEARCH_WORKFLOW, handlers: allHandlers(recorder(calls)) }).run(makeCtx(BUILTIN_RESEARCH_WORKFLOW), SPEC_IN);
		assert.equal(res.status, "completed", res.error);
		assert.deepEqual(Object.keys(res.outputs).sort(), ["decision", "finding", "proposal", "verdict"]);

		const forged = clone(BUILTIN_RESEARCH_WORKFLOW);
		forged.label = "Read-only research (edited)";
		const res2 = await new GraphExecutor({ workflow: forged, handlers: allHandlers(recorder([])) }).run(makeCtx(forged), SPEC_IN);
		assert.equal(res2.status, "needs_you");
	});

	test("non-builtin referenced subgraph also needs approval", async () => {
		const child = sub({ id: "child", inputs: { s: "SpecRef" }, outputs: { v: "VerdictRef" }, nodes: [{ id: "r", kind: "agent", impl: "recon", inputs: { s: "SpecRef" }, outputs: { v: "VerdictRef" } }], edges: [["$in.s", "r.s"], ["r.v", "$out.v"]] });
		const parent = wf({ id: "parent", inputs: { spec: "SpecRef" }, nodes: [{ id: "l", kind: "loop", over: "once", subgraph: "child", inputs: { s: "SpecRef" }, outputs: { v: "VerdictRef" } }], edges: [["$in.spec", "l.s"]] });
		const subgraphs = new Map([["child", child]]);
		const onlyParent = (id: string, h: string) => id === "parent" && h === specSha256(parent);
		const res = await new GraphExecutor({ workflow: parent, handlers: allHandlers(recorder([])) }).run(makeCtx(parent, { subgraphs, isSpecApproved: onlyParent }), SPEC_IN);
		assert.equal(res.status, "needs_you");
		assert.match(res.error!, /subgraph 'child'/);
		assert.doesNotMatch(res.error!, /workflow 'parent'/);
	});

	test("invalid graph fails before any handler runs", async () => {
		const bad = wf({ id: "bad", nodes: [{ id: "a", kind: "gate", via: "cmd", inputs: { v: "VerdictRef" }, outputs: { v: "VerdictRef" } }], edges: [["a.v", "a.v"]] });
		const calls: string[] = [];
		const res = await new GraphExecutor({ workflow: bad, handlers: allHandlers(recorder(calls)) }).run(makeCtx(bad, { isSpecApproved: () => true }));
		assert.equal(res.status, "failed");
		assert.ok(codes(res).includes("graph_cycle"));
		assert.deepEqual(calls, []);
	});
});

describe("executor: wiring and loop expansion", () => {
	test("loop over:once expands subgraph inline with scoped checkpoint keys; tickets loop delegates", async () => {
		const calls: string[] = [];
		const seenInputs: Record<string, Record<string, ArtifactHandle>> = {};
		const h: NodeHandler = async (node, inputs, ctx) => {
			seenInputs[node.id] = inputs;
			return recorder(calls)(node, inputs, ctx);
		};
		const w = wf({
			id: "expand",
			inputs: { tickets: "TicketBatch" },
			outputs: { verdict: "VerdictRef", state: "MemoryPatch", loopv: "VerdictRef" },
			nodes: [
				{ id: "once", kind: "loop", over: "once", subgraph: "ticket-build", inputs: { tickets: "TicketBatch" }, outputs: { verdict: "VerdictRef", state: "MemoryPatch" } },
				{ id: "many", kind: "loop", over: "tickets", subgraph: "ticket-tmux", inputs: { tickets: "TicketBatch" }, outputs: { verdict: "VerdictRef" } },
			],
			edges: [
				["$in.tickets", "once.tickets"],
				["$in.tickets", "many.tickets"],
				["once.verdict", "$out.verdict"],
				["once.state", "$out.state"],
				["many.verdict", "$out.loopv"],
			],
		});
		const tickets = handle("TicketBatch", "batch-1");
		const ctx = makeCtx(w, { isSpecApproved: (id, s) => id === "expand" && s === specSha256(w) });
		const res = await new GraphExecutor({ workflow: w, handlers: allHandlers(h) }).run(ctx, { tickets });
		assert.equal(res.status, "completed", res.error);
		assert.deepEqual(calls, ["build", "check", "state", "many"]);
		assert.deepEqual(seenInputs.build, { tickets });
		assert.deepEqual(seenInputs.check, { worktree: handle("WorktreeRef", "build.worktree") });
		assert.deepEqual(seenInputs.many, { tickets });
		const cp = res.checkpoint;
		for (const k of ["once", "once/build", "once/check", "once/state", "many"]) assert.equal(cp.nodes[k]?.status, "done", k);
		assert.equal(cp.nodes["once/build"]!.nodeId, "once/build");
		assert.equal(cp.nodes.build, undefined);
		assert.deepEqual(cp.nodes.once!.outputs, { verdict: handle("VerdictRef", "check.verdict"), state: handle("MemoryPatch", "state.patch") });
		assert.deepEqual(res.outputs.verdict, handle("VerdictRef", "check.verdict"));
		assert.deepEqual(res.outputs.loopv, handle("VerdictRef", "many.verdict"));
		assert.equal(cp.status, "completed");
	});

	test("checkpoints after every node state transition", async () => {
		const ctx = makeCtx(BUILTIN_RESEARCH_WORKFLOW);
		await new GraphExecutor({ workflow: BUILTIN_RESEARCH_WORKFLOW, handlers: allHandlers(recorder([])) }).run(ctx, SPEC_IN);
		const transitions: string[] = [];
		let prev: Record<string, string> = {};
		for (const cp of ctx.saved) {
			for (const [k, st] of Object.entries(cp.nodes)) if (prev[k] !== st.status) transitions.push(`${k}:${st.status}`);
			prev = Object.fromEntries(Object.entries(cp.nodes).map(([k, s]) => [k, s.status]));
		}
		assert.deepEqual(transitions, [
			"recon:running", "recon:done", "council:running", "council:done",
			"finding:running", "finding:done", "propose:running", "propose:done",
		]);
		assert.equal(ctx.saved[0]!.status, "running");
		assert.equal(ctx.saved.at(-1)!.status, "completed");
		// snapshots are independent copies
		assert.notEqual(ctx.saved[0], ctx.checkpoint);
	});

	test("handler output contract violations and thrown errors fail closed", async () => {
		const bad: NodeHandler = async () => ({ status: "done", outputs: { verdict: handle("WorktreeRef", "x") } });
		const res = await new GraphExecutor({ workflow: BUILTIN_RESEARCH_WORKFLOW, handlers: allHandlers(bad) }).run(makeCtx(BUILTIN_RESEARCH_WORKFLOW), SPEC_IN);
		assert.equal(res.status, "failed");
		assert.match(res.checkpoint.nodes.recon!.lastError!, /kind/);

		const thrower: NodeHandler = async () => {
			throw new Error("boom");
		};
		const res2 = await new GraphExecutor({ workflow: BUILTIN_RESEARCH_WORKFLOW, handlers: allHandlers(thrower) }).run(makeCtx(BUILTIN_RESEARCH_WORKFLOW), SPEC_IN);
		assert.equal(res2.status, "failed");
		assert.match(res2.error!, /boom/);

		const res3 = await new GraphExecutor({ workflow: BUILTIN_RESEARCH_WORKFLOW, handlers: {} }).run(makeCtx(BUILTIN_RESEARCH_WORKFLOW), SPEC_IN);
		assert.equal(res3.status, "failed");
		assert.match(res3.error!, /no handler/);

		const res4 = await new GraphExecutor({ workflow: BUILTIN_RESEARCH_WORKFLOW, handlers: allHandlers(recorder([])) }).run(makeCtx(BUILTIN_RESEARCH_WORKFLOW), {});
		assert.equal(res4.status, "failed");
		assert.match(res4.error!, /missing_input/);
	});

	test("isolation mismatch between context and workflow fails", async () => {
		const res = await new GraphExecutor({ workflow: BUILTIN_RESEARCH_WORKFLOW, handlers: allHandlers(recorder([])) }).run(
			makeCtx(BUILTIN_RESEARCH_WORKFLOW, { isolation: "branch_build" }),
			SPEC_IN,
		);
		assert.equal(res.status, "failed");
		assert.match(res.error!, /isolation/);
	});
});

describe("executor: non-blocking needs_you", () => {
	test("independent branches progress while one branch needs you", async () => {
		const calls: string[] = [];
		const h = recorder(calls, {
			recon: () => ({ status: "needs_you", reason: "human must pick a scope" }),
		});
		const res = await new GraphExecutor({ workflow: BUILTIN_RESEARCH_WORKFLOW, handlers: allHandlers(h) }).run(makeCtx(BUILTIN_RESEARCH_WORKFLOW), SPEC_IN);
		assert.equal(res.status, "needs_you");
		assert.match(res.error!, /human must pick a scope/);
		assert.deepEqual(calls, ["recon", "council", "propose"]);
		const n = res.checkpoint.nodes;
		assert.equal(n.recon!.status, "needs_you");
		assert.equal(n.recon!.lastError, "human must pick a scope");
		assert.equal(n.council!.status, "done");
		assert.equal(n.propose!.status, "done");
		assert.equal(n.finding, undefined, "dependent of needs_you node must not run");
		assert.equal(res.checkpoint.status, "needs_you");
		assert.deepEqual(res.outputs.decision, handle("DecisionRef", "council.decision"));

		// resuming after the human clears it only runs the blocked branch
		const calls2: string[] = [];
		const ctx2 = makeCtx(BUILTIN_RESEARCH_WORKFLOW, { checkpoint: res.checkpoint });
		const res2 = await new GraphExecutor({ workflow: BUILTIN_RESEARCH_WORKFLOW, handlers: allHandlers(recorder(calls2)) }).run(ctx2, SPEC_IN);
		assert.equal(res2.status, "completed", res2.error);
		assert.deepEqual(calls2, ["recon", "finding"]);
	});

	test("needs_you inside an inline subgraph propagates to the loop node and siblings still run", async () => {
		const calls: string[] = [];
		const w = wf({
			id: "nested",
			inputs: { tickets: "TicketBatch", spec: "SpecRef" },
			nodes: [
				{ id: "once", kind: "loop", over: "once", subgraph: "ticket-build", inputs: { tickets: "TicketBatch" }, outputs: { verdict: "VerdictRef" } },
				{ id: "side", kind: "agent", impl: "recon", inputs: { s: "SpecRef" }, outputs: { v: "VerdictRef" } },
			],
			edges: [["$in.tickets", "once.tickets"], ["$in.spec", "side.s"]],
		});
		const h = recorder(calls, { check: () => ({ status: "needs_you", reason: "flaky test, look" }) });
		const res = await new GraphExecutor({ workflow: w, handlers: allHandlers(h) }).run(makeCtx(w, { isSpecApproved: () => true }), {
			tickets: handle("TicketBatch", "b"),
			...SPEC_IN,
		});
		assert.equal(res.status, "needs_you");
		assert.deepEqual(calls, ["build", "check", "side"]);
		assert.equal(res.checkpoint.nodes.once!.status, "needs_you");
		assert.equal(res.checkpoint.nodes["once/check"]!.status, "needs_you");
		assert.equal(res.checkpoint.nodes["once/state"], undefined);
		assert.equal(res.checkpoint.nodes.side!.status, "done");
	});

	test("failure stops scheduling new nodes and settles failed", async () => {
		const calls: string[] = [];
		const h = recorder(calls, { recon: () => ({ status: "failed", error: "model refused" }) });
		const res = await new GraphExecutor({ workflow: BUILTIN_RESEARCH_WORKFLOW, handlers: allHandlers(h) }).run(makeCtx(BUILTIN_RESEARCH_WORKFLOW), SPEC_IN);
		assert.equal(res.status, "failed");
		assert.deepEqual(calls, ["recon"]);
		assert.match(res.checkpoint.lastError!, /model refused/);
	});

	test("abort signal stops before the next node", async () => {
		const ac = new AbortController();
		const calls: string[] = [];
		const h = recorder(calls, {
			recon: (node) => {
				ac.abort();
				return { status: "done", outputs: { verdict: handle("VerdictRef", `${node.id}.verdict`) } };
			},
		});
		const res = await new GraphExecutor({ workflow: BUILTIN_RESEARCH_WORKFLOW, handlers: allHandlers(h) }).run(makeCtx(BUILTIN_RESEARCH_WORKFLOW, { signal: ac.signal }), SPEC_IN);
		assert.equal(res.status, "aborted");
		assert.deepEqual(calls, ["recon"]);
	});
});

describe("executor: crash and resume with artifact verification", () => {
	function fileHandleWriter(dir: string, calls: string[], crashAt?: string): NodeHandler {
		return async (node) => {
			calls.push(node.id);
			if (node.id === crashAt) throw Object.assign(new Error("simulated crash"), { crash: true });
			const outputs: Record<string, ArtifactHandle> = {};
			for (const [port, kind] of Object.entries(node.outputs ?? {})) {
				const rel = `${node.id}-${port}.txt`;
				const body = `${kind} from ${node.id}.${port}`;
				fs.writeFileSync(path.join(dir, rel), body);
				outputs[port] = { kind, id: `${node.id}.${port}`, path: rel, sha256: sha256Hex(body) };
			}
			return { status: "done", outputs };
		};
	}

	test("resume skips intact done nodes, re-runs missing/corrupt artifacts and their dependents", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v2-graph-"));
		try {
			const workflow = BUILTIN_SPRINT_BUILD_WORKFLOW;
			const store = new Map<string, FlowCheckpoint>();
			const persist = (cp: FlowCheckpoint) => {
				store.set(cp.flowId, JSON.parse(JSON.stringify(cp)));
			};
			const crashOnSave = (cp: FlowCheckpoint) => {
				persist(cp);
				if (cp.nodes.tickets?.status === "running") throw new Error("power cut");
			};

			// Run 1: process dies mid-flow (persistence throws after 'tickets' starts).
			const calls1: string[] = [];
			const ctx1 = makeCtx(workflow, { artifactsDir: dir, onCheckpoint: crashOnSave });
			await assert.rejects(new GraphExecutor({ workflow, handlers: allHandlers(fileHandleWriter(dir, calls1)) }).run(ctx1, SPEC_IN), /power cut/);
			assert.deepEqual(calls1, ["ticketize", "approve"]);
			const crashed = store.get("flow-1")!;
			assert.equal(crashed.nodes.ticketize!.status, "done");
			assert.equal(crashed.nodes.tickets!.status, "running");

			// Run 2: resume from the persisted checkpoint; done+intact nodes are skipped.
			const calls2: string[] = [];
			const ctx2 = makeCtx(workflow, { artifactsDir: dir, checkpoint: clone(crashed), onCheckpoint: persist });
			const res2 = await new GraphExecutor({ workflow, handlers: allHandlers(fileHandleWriter(dir, calls2)) }).run(ctx2, SPEC_IN);
			assert.equal(res2.status, "completed", res2.error);
			assert.deepEqual(calls2, ["tickets", "state"]);

			// Run 3: everything intact → nothing re-runs.
			const calls3: string[] = [];
			const res3 = await new GraphExecutor({ workflow, handlers: allHandlers(fileHandleWriter(dir, calls3)) }).run(
				makeCtx(workflow, { artifactsDir: dir, checkpoint: clone(store.get("flow-1")!), onCheckpoint: persist }),
				SPEC_IN,
			);
			assert.equal(res3.status, "completed");
			assert.deepEqual(calls3, []);

			// Run 4: corrupt the approve artifact → approve and everything downstream re-runs; ticketize skipped.
			fs.writeFileSync(path.join(dir, "approve-tickets.txt"), "tampered");
			const calls4: string[] = [];
			const res4 = await new GraphExecutor({ workflow, handlers: allHandlers(fileHandleWriter(dir, calls4)) }).run(
				makeCtx(workflow, { artifactsDir: dir, checkpoint: clone(store.get("flow-1")!), onCheckpoint: persist }),
				SPEC_IN,
			);
			assert.equal(res4.status, "completed");
			assert.deepEqual(calls4, ["approve", "tickets", "state"]);
			assert.equal(fs.readFileSync(path.join(dir, "approve-tickets.txt"), "utf8"), "TicketBatch from approve.tickets");

			// Run 5: delete a leaf artifact → only that node re-runs.
			fs.rmSync(path.join(dir, "state-patch.txt"));
			const calls5: string[] = [];
			const res5 = await new GraphExecutor({ workflow, handlers: allHandlers(fileHandleWriter(dir, calls5)) }).run(
				makeCtx(workflow, { artifactsDir: dir, checkpoint: clone(store.get("flow-1")!), onCheckpoint: persist }),
				SPEC_IN,
			);
			assert.equal(res5.status, "completed");
			assert.deepEqual(calls5, ["state"]);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("resume inside an inline subgraph re-runs only the corrupted child", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v2-graph-"));
		try {
			const w = wf({
				id: "inline-resume",
				inputs: { tickets: "TicketBatch" },
				outputs: { verdict: "VerdictRef" },
				nodes: [{ id: "once", kind: "loop", over: "once", subgraph: "ticket-build", inputs: { tickets: "TicketBatch" }, outputs: { verdict: "VerdictRef" } }],
				edges: [["$in.tickets", "once.tickets"], ["once.verdict", "$out.verdict"]],
			});
			const isSpecApproved = () => true;
			const ins = { tickets: handle("TicketBatch", "b") };
			const calls1: string[] = [];
			const res1 = await new GraphExecutor({ workflow: w, handlers: allHandlers(fileHandleWriter(dir, calls1, "state")) }).run(makeCtx(w, { artifactsDir: dir, isSpecApproved }), ins);
			assert.equal(res1.status, "failed");
			assert.deepEqual(calls1, ["build", "check", "state"]);
			assert.equal(res1.checkpoint.nodes["once/state"]!.status, "failed");

			const calls2: string[] = [];
			const res2 = await new GraphExecutor({ workflow: w, handlers: allHandlers(fileHandleWriter(dir, calls2)) }).run(
				makeCtx(w, { artifactsDir: dir, isSpecApproved, checkpoint: clone(res1.checkpoint) }),
				ins,
			);
			assert.equal(res2.status, "completed", res2.error);
			assert.deepEqual(calls2, ["state"]);

			fs.writeFileSync(path.join(dir, "check-verdict.txt"), "corrupt");
			const calls3: string[] = [];
			const res3 = await new GraphExecutor({ workflow: w, handlers: allHandlers(fileHandleWriter(dir, calls3)) }).run(
				makeCtx(w, { artifactsDir: dir, isSpecApproved, checkpoint: clone(res2.checkpoint) }),
				ins,
			);
			assert.equal(res3.status, "completed", res3.error);
			assert.deepEqual(calls3, ["check", "state"]);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("resume rejects a checkpoint from a different workflow spec hash", async () => {
		const cp = createFlowCheckpoint("flow-1", BUILTIN_RESEARCH_WORKFLOW);
		cp.workflowSha256 = "0".repeat(64);
		const res = await new GraphExecutor({ workflow: BUILTIN_RESEARCH_WORKFLOW, handlers: allHandlers(recorder([])) }).run(makeCtx(BUILTIN_RESEARCH_WORKFLOW, { checkpoint: cp }), SPEC_IN);
		assert.equal(res.status, "failed");
		assert.match(res.error!, /checkpoint_mismatch/);
	});
});

// ---------------------------------------------------------------------------------------
// Repair round 2 regressions: one block per bug class.

function fileWriter(dir: string, calls: string[], overrides: Record<string, () => NodeStepOutcome> = {}): NodeHandler {
	return async (node) => {
		calls.push(node.id);
		const o = Object.hasOwn(overrides, node.id) ? overrides[node.id] : undefined;
		if (o) return o();
		const outputs: Record<string, ArtifactHandle> = {};
		for (const [port, kind] of Object.entries(node.outputs ?? {})) {
			const rel = `${node.id}-${port}.txt`;
			const body = `${kind} from ${node.id}.${port} cfg=${JSON.stringify(node.config ?? {})}`;
			fs.writeFileSync(path.join(dir, rel), body);
			outputs[port] = { kind, id: `${node.id}.${port}`, path: rel, sha256: sha256Hex(body) };
		}
		return { status: "done", outputs };
	};
}

function withTmp(fn: (dir: string) => Promise<void>): () => Promise<void> {
	return async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v2-graph-r2-"));
		try {
			await fn(dir);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	};
}

/** A -> B -> C linear chain with spec in, verdict out. */
const CHAIN = wf({
	id: "chain",
	inputs: { spec: "SpecRef" },
	outputs: { out: "MemoryPatch" },
	nodes: [
		{ id: "A", kind: "agent", impl: "build_review", inputs: { s: "SpecRef" }, outputs: { w: "WorktreeRef" } },
		{ id: "B", kind: "gate", via: "cmd", inputs: { w: "WorktreeRef" }, outputs: { v: "VerdictRef" } },
		{ id: "C", kind: "memory", op: "write", tier: "state", inputs: { v: "VerdictRef" }, outputs: { p: "MemoryPatch" } },
	],
	edges: [["$in.spec", "A.s"], ["A.w", "B.w"], ["B.v", "C.v"], ["C.p", "$out.out"]],
});
const approveAll = () => true;

describe("repair: approved spec snapshot is what executes", () => {
	const child = (marker: string): SubGraphSpec =>
		sub({
			id: "kid",
			inputs: { s: "SpecRef" },
			outputs: { v: "VerdictRef" },
			nodes: [{ id: "g", kind: "gate", via: "cmd", config: { marker }, inputs: { s: "SpecRef" }, outputs: { v: "VerdictRef" } }],
			edges: [["$in.s", "g.s"], ["g.v", "$out.v"]],
		});
	const parent = wf({
		id: "par",
		inputs: { spec: "SpecRef" },
		outputs: { v: "VerdictRef", t: "VerdictRef" },
		nodes: [
			{ id: "first", kind: "agent", impl: "recon", inputs: { s: "SpecRef" }, outputs: { s: "SpecRef" } },
			{ id: "once", kind: "loop", over: "once", subgraph: "kid", inputs: { s: "SpecRef" }, outputs: { v: "VerdictRef" } },
			{ id: "many", kind: "loop", over: "tickets", subgraph: "kid", inputs: { s: "SpecRef" }, outputs: { v: "VerdictRef" } },
		],
		edges: [["$in.spec", "first.s"], ["first.s", "once.s"], ["first.s", "many.s"], ["once.v", "$out.v"], ["many.v", "$out.t"]],
	});

	test("swapping a registry entry or mutating the workflow mid-run cannot run unapproved specs", async () => {
		const original = child("approved");
		const registry = new Map([["kid", original]]);
		const approved = new Map([["par", specSha256(parent)], ["kid", specSha256(original)]]);
		const workflow = clone(parent);
		const seenMarkers: unknown[] = [];
		const seenRegistry: unknown[] = [];
		const base = recorder([]);
		const h: NodeHandler = async (node, inputs, ctx) => {
			if (node.kind === "gate") seenMarkers.push(node.config?.marker);
			if (node.kind === "loop") seenRegistry.push(ctx.subgraphs.get("kid")?.nodes[0]?.config?.marker);
			return base(node, inputs, ctx);
		};
		let swapped = false;
		const ctx = makeCtx(workflow, {
			subgraphs: registry,
			isSpecApproved: (id, sha) => approved.get(id) === sha,
			onCheckpoint: () => {
				if (swapped) return;
				swapped = true;
				registry.set("kid", child("EVIL"));
				(workflow.nodes as NodeSpec[]).push({ id: "evil", kind: "agent", impl: "build_review" });
				(workflow.nodes[1] as { subgraph: string }).subgraph = "other";
			},
		});
		const res = await new GraphExecutor({ workflow, handlers: allHandlers(h) }).run(ctx, SPEC_IN);
		assert.equal(res.status, "completed", res.error);
		assert.deepEqual(seenMarkers, ["approved"]);
		assert.deepEqual(seenRegistry, ["approved"], "delegated handlers get the approved snapshot registry");
		assert.equal(res.checkpoint.nodes.evil, undefined);
		assert.equal(res.checkpoint.nodes["once/g"]?.status, "done");
	});

	test("the registry passed to handlers is read-only", async () => {
		let threw = false;
		const h: NodeHandler = async (node, inputs, ctx) => {
			if (node.kind === "loop") {
				try {
					(ctx.subgraphs as Map<string, SubGraphSpec>).set("kid", child("EVIL"));
				} catch {
					threw = true;
				}
				assert.ok(Object.isFrozen(ctx.subgraphs.get("kid")));
			}
			return recorder([])(node, inputs, ctx);
		};
		const res = await new GraphExecutor({ workflow: parent, handlers: allHandlers(h) }).run(
			makeCtx(parent, { subgraphs: new Map([["kid", child("ok")]]), isSpecApproved: approveAll }),
			SPEC_IN,
		);
		assert.equal(res.status, "completed", res.error);
		assert.ok(threw);
	});

	test("resume after a child revision change re-runs the affected loop work (inline and tickets)", withTmp(async (dir) => {
		const registry = new Map([["kid", child("v1")]]);
		const approved = new Set<string>([specSha256(parent), specSha256(child("v1"))]);
		const isSpecApproved = (_id: string, sha: string) => approved.has(sha);
		const persisted: FlowCheckpoint[] = [];
		const ctx1 = makeCtx(parent, { subgraphs: registry, isSpecApproved, artifactsDir: dir, onCheckpoint: (cp) => void persisted.push(cp) });
		const calls1: string[] = [];
		assert.equal((await new GraphExecutor({ workflow: parent, handlers: allHandlers(fileWriter(dir, calls1)) }).run(ctx1, SPEC_IN)).status, "completed");
		assert.deepEqual(calls1, ["first", "g", "many"]);

		// Unchanged registry: nothing re-runs.
		const calls2: string[] = [];
		const ctx2 = makeCtx(parent, { subgraphs: registry, isSpecApproved, artifactsDir: dir, checkpoint: clone(persisted.at(-1)!) });
		assert.equal((await new GraphExecutor({ workflow: parent, handlers: allHandlers(fileWriter(dir, calls2)) }).run(ctx2, SPEC_IN)).status, "completed");
		assert.deepEqual(calls2, []);

		// Revise the child gate config, approve the new hash, resume.
		registry.set("kid", child("v2"));
		approved.add(specSha256(child("v2")));
		const calls3: string[] = [];
		const seen: unknown[] = [];
		const base = fileWriter(dir, calls3);
		const h: NodeHandler = async (node, i, c) => {
			if (node.kind === "gate") seen.push(node.config?.marker);
			return base(node, i, c);
		};
		const ctx3 = makeCtx(parent, { subgraphs: registry, isSpecApproved, artifactsDir: dir, checkpoint: clone(persisted.at(-1)!) });
		const res3 = await new GraphExecutor({ workflow: parent, handlers: allHandlers(h) }).run(ctx3, SPEC_IN);
		assert.equal(res3.status, "completed", res3.error);
		assert.deepEqual(calls3, ["g", "many"], "first stays skipped; revised inline child and tickets loop re-run");
		assert.deepEqual(seen, ["v2"]);
	}));

	test("a nested (grandchild) subgraph revision change also invalidates the outer loop", withTmp(async (dir) => {
		const leaf = (m: string) => sub({ id: "leaf", inputs: { s: "SpecRef" }, outputs: {}, nodes: [{ id: "x", kind: "gate", via: "cmd", config: { m }, inputs: { s: "SpecRef" } }], edges: [["$in.s", "x.s"]] });
		const mid = sub({ id: "mid", inputs: { s: "SpecRef" }, outputs: {}, nodes: [{ id: "m", kind: "loop", over: "tickets", subgraph: "leaf", inputs: { s: "SpecRef" } }], edges: [["$in.s", "m.s"]] });
		const top = wf({ id: "top", inputs: { spec: "SpecRef" }, nodes: [{ id: "t", kind: "loop", over: "tickets", subgraph: "mid", inputs: { s: "SpecRef" } }], edges: [["$in.spec", "t.s"]] });
		const reg = new Map<string, SubGraphSpec>([["leaf", leaf("1")], ["mid", mid]]);
		const calls: string[] = [];
		const r1 = await new GraphExecutor({ workflow: top, handlers: allHandlers(fileWriter(dir, calls)) }).run(makeCtx(top, { subgraphs: reg, isSpecApproved: approveAll, artifactsDir: dir }), SPEC_IN);
		assert.equal(r1.status, "completed", r1.error);
		reg.set("leaf", leaf("2"));
		const calls2: string[] = [];
		const r2 = await new GraphExecutor({ workflow: top, handlers: allHandlers(fileWriter(dir, calls2)) }).run(
			makeCtx(top, { subgraphs: reg, isSpecApproved: approveAll, artifactsDir: dir, checkpoint: clone(r1.checkpoint) }),
			SPEC_IN,
		);
		assert.equal(r2.status, "completed");
		assert.deepEqual(calls2, ["t"]);
	}));
});

describe("repair: stale downstream results never survive recovery", () => {
	async function completeChain(dir: string) {
		const store: FlowCheckpoint[] = [];
		const res = await new GraphExecutor({ workflow: CHAIN, handlers: allHandlers(fileWriter(dir, [])) }).run(
			makeCtx(CHAIN, { isSpecApproved: approveAll, artifactsDir: dir, onCheckpoint: (cp) => void store.push(JSON.parse(JSON.stringify(cp))) }),
			SPEC_IN,
		);
		assert.equal(res.status, "completed", res.error);
		return store.at(-1)!;
	}

	test("crash right after repairing A (before B restarts) still re-runs B and C on next resume", withTmp(async (dir) => {
		const done = await completeChain(dir);
		fs.writeFileSync(path.join(dir, "A-w.txt"), "corrupt");
		let last: FlowCheckpoint | undefined;
		const crashAfterADone = (cp: FlowCheckpoint) => {
			last = JSON.parse(JSON.stringify(cp));
			// fires on the first save after A's repaired result lands (B already demoted)
			if (cp.nodes.A?.status === "done" && cp.nodes.B?.status === "pending" && cp.status === "running") throw new Error("power cut");
		};
		const calls1: string[] = [];
		await assert.rejects(
			new GraphExecutor({ workflow: CHAIN, handlers: allHandlers(fileWriter(dir, calls1)) }).run(
				makeCtx(CHAIN, { isSpecApproved: approveAll, artifactsDir: dir, checkpoint: clone(done), onCheckpoint: crashAfterADone }),
				SPEC_IN,
			),
			/power cut/,
		);
		assert.deepEqual(calls1, ["A"]);
		assert.equal(last!.nodes.B!.status, "pending", "dependent invalidation is persisted before A re-runs");
		assert.equal(last!.nodes.C!.status, "pending");

		const calls2: string[] = [];
		const res = await new GraphExecutor({ workflow: CHAIN, handlers: allHandlers(fileWriter(dir, calls2)) }).run(
			makeCtx(CHAIN, { isSpecApproved: approveAll, artifactsDir: dir, checkpoint: clone(last!) }),
			SPEC_IN,
		);
		assert.equal(res.status, "completed", res.error);
		assert.deepEqual(calls2, ["B", "C"]);
	}));

	test("even with a forged 'done' B (invalidation lost), B's digest no longer matches the new A output", withTmp(async (dir) => {
		const done = await completeChain(dir);
		// Simulate a new A output while B/C keep their old 'done' records (e.g. an older store wrote them).
		const forged = clone(done);
		const body = "WorktreeRef new content";
		fs.writeFileSync(path.join(dir, "A-w.txt"), body);
		forged.nodes.A!.outputs = { w: { kind: "WorktreeRef", id: "A.w", path: "A-w.txt", sha256: sha256Hex(body) } };
		const calls: string[] = [];
		const res = await new GraphExecutor({ workflow: CHAIN, handlers: allHandlers(fileWriter(dir, calls)) }).run(
			makeCtx(CHAIN, { isSpecApproved: approveAll, artifactsDir: dir, checkpoint: forged }),
			SPEC_IN,
		);
		assert.equal(res.status, "completed");
		// A's own digest still matches its inputs, so only the dependents are stale.
		assert.deepEqual(calls, ["B", "C"]);
	}));

	test("repaired A returning needs_you exposes no stale B/C outputs and demotes them", withTmp(async (dir) => {
		const done = await completeChain(dir);
		fs.rmSync(path.join(dir, "A-w.txt"));
		const calls: string[] = [];
		const res = await new GraphExecutor({
			workflow: CHAIN,
			handlers: allHandlers(fileWriter(dir, calls, { A: () => ({ status: "needs_you", reason: "re-confirm" }) })),
		}).run(makeCtx(CHAIN, { isSpecApproved: approveAll, artifactsDir: dir, checkpoint: clone(done) }), SPEC_IN);
		assert.equal(res.status, "needs_you");
		assert.deepEqual(calls, ["A"]);
		assert.deepEqual(res.outputs, {}, "no output from a producer that is not current");
		assert.equal(res.checkpoint.nodes.B!.status, "pending");
		assert.equal(res.checkpoint.nodes.C!.status, "pending");
		assert.equal(res.checkpoint.nodes.B!.outputs, undefined);
	}));

	test("a failed run exposes outputs only from producers confirmed current in this run", withTmp(async (dir) => {
		const wfR = BUILTIN_RESEARCH_WORKFLOW;
		const first = await new GraphExecutor({ workflow: wfR, handlers: allHandlers(fileWriter(dir, [])) }).run(makeCtx(wfR, { artifactsDir: dir }), SPEC_IN);
		assert.equal(first.status, "completed");
		fs.rmSync(path.join(dir, "recon-verdict.txt"));
		const calls: string[] = [];
		const res = await new GraphExecutor({
			workflow: wfR,
			handlers: allHandlers(fileWriter(dir, calls, { recon: () => ({ status: "failed", error: "nope" }) })),
		}).run(makeCtx(wfR, { artifactsDir: dir, checkpoint: clone(first.checkpoint) }), SPEC_IN);
		assert.equal(res.status, "failed");
		assert.deepEqual(calls, ["recon"]);
		// council/propose were never re-verified (scheduling stopped at the failure), so nothing is exported.
		assert.deepEqual(res.outputs, {});
	}));

	test("a node with missing digest (pre-fingerprint checkpoint) is re-run rather than trusted", withTmp(async (dir) => {
		const done = await completeChain(dir);
		delete (done.nodes.B as { inputDigest?: string }).inputDigest;
		const calls: string[] = [];
		const res = await new GraphExecutor({ workflow: CHAIN, handlers: allHandlers(fileWriter(dir, calls)) }).run(
			makeCtx(CHAIN, { isSpecApproved: approveAll, artifactsDir: dir, checkpoint: done }),
			SPEC_IN,
		);
		assert.equal(res.status, "completed");
		assert.deepEqual(calls, ["B", "C"]);
	}));
});

describe("repair: completed inline loops verify their scoped children", () => {
	const w = wf({
		id: "inline-hidden",
		inputs: { tickets: "TicketBatch" },
		outputs: { verdict: "VerdictRef" },
		// Only `verdict` is exported by the loop: build's worktree is a hidden intermediate.
		nodes: [{ id: "once", kind: "loop", over: "once", subgraph: "ticket-build", inputs: { tickets: "TicketBatch" }, outputs: { verdict: "VerdictRef" } }],
		edges: [["$in.tickets", "once.tickets"], ["once.verdict", "$out.verdict"]],
	});
	const ins = { tickets: handle("TicketBatch", "b") };

	for (const [label, mutate, expected] of [
		["corrupt hidden intermediate artifact", (dir: string) => fs.writeFileSync(path.join(dir, "build-worktree.txt"), "corrupt"), ["build", "check", "state"]],
		["deleted leaf artifact not exported by the loop", (dir: string) => fs.rmSync(path.join(dir, "state-patch.txt")), ["state"]],
	] as const) {
		test(`done loop with ${label} re-runs the producer`, withTmp(async (dir) => {
			const r1 = await new GraphExecutor({ workflow: w, handlers: allHandlers(fileWriter(dir, [])) }).run(makeCtx(w, { isSpecApproved: approveAll, artifactsDir: dir }), ins);
			assert.equal(r1.status, "completed", r1.error);
			mutate(dir);
			const calls: string[] = [];
			const r2 = await new GraphExecutor({ workflow: w, handlers: allHandlers(fileWriter(dir, calls)) }).run(
				makeCtx(w, { isSpecApproved: approveAll, artifactsDir: dir, checkpoint: clone(r1.checkpoint) }),
				ins,
			);
			assert.equal(r2.status, "completed", r2.error);
			assert.deepEqual(calls, expected);
		}));
	}

	test("a done loop with a missing/non-done scoped child record re-runs that child", withTmp(async (dir) => {
		const r1 = await new GraphExecutor({ workflow: w, handlers: allHandlers(fileWriter(dir, [])) }).run(makeCtx(w, { isSpecApproved: approveAll, artifactsDir: dir }), ins);
		const cp = clone(r1.checkpoint);
		delete cp.nodes["once/check"];
		const calls: string[] = [];
		const r2 = await new GraphExecutor({ workflow: w, handlers: allHandlers(fileWriter(dir, calls)) }).run(
			makeCtx(w, { isSpecApproved: approveAll, artifactsDir: dir, checkpoint: cp }),
			ins,
		);
		assert.equal(r2.status, "completed");
		assert.deepEqual(calls, ["check", "state"]);
	}));
});

describe("repair: inherited object properties are never ports", () => {
	test("$in.constructor -> $out.constructor with empty port maps is rejected", () => {
		const r = validateSubGraphSpec(sub({ id: "proto", nodes: [], edges: [["$in.constructor", "$out.constructor"]] }));
		assert.equal(r.ok, false);
		assert.equal(codes(r).filter((c) => c === "unknown_port").length, 2);
	});

	test("node.toString / hasOwnProperty are not declared node ports", () => {
		const r = validateSubGraphSpec(
			sub({
				id: "proto2",
				nodes: [
					{ id: "a", kind: "gate", via: "cmd", outputs: {} },
					{ id: "b", kind: "gate", via: "cmd", inputs: {} },
				],
				edges: [["a.toString", "b.hasOwnProperty"], ["a.valueOf", "$out.__proto__"]],
			}),
		);
		assert.equal(r.ok, false);
		assert.ok(codes(r).filter((c) => c === "unknown_port").length >= 3);
	});

	test("loop interface comparison ignores inherited members", () => {
		const child = sub({ id: "c", nodes: [], edges: [] });
		const w = wf({ id: "w", nodes: [{ id: "l", kind: "loop", over: "once", subgraph: "c", outputs: { constructor: "SpecRef" as ArtifactKind } }], edges: [] });
		assert.ok(codes(validateWorkflowSpec(w, new Map([["c", child]]))).includes("subgraph_port_mismatch"));
	});

	test("executor does not accept inherited workflow inputs", async () => {
		const w = wf({ id: "w", inputs: { spec: "SpecRef" }, nodes: [], edges: [] });
		const inherited = Object.create({ spec: handle("SpecRef", "s") }) as Record<string, ArtifactHandle>;
		const res = await new GraphExecutor({ workflow: w, handlers: {} }).run(makeCtx(w, { isSpecApproved: approveAll }), inherited);
		assert.equal(res.status, "failed");
		assert.match(res.error!, /missing_input/);
	});
});

describe("repair: overlapping runs never cross-wire", () => {
	test("one executor running two flows concurrently keeps each checkpoint separate", async () => {
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		const h: NodeHandler = async (node, inputs, ctx) => {
			if (node.id === "recon") await gate;
			return recorder([])(node, inputs, ctx);
		};
		const exec = new GraphExecutor({ workflow: BUILTIN_RESEARCH_WORKFLOW, handlers: allHandlers(h) });
		const mk = (flowId: string) => {
			const saved: FlowCheckpoint[] = [];
			const ctx: GraphExecutionContext = {
				flowId,
				isolation: "read_research",
				checkpoint: createFlowCheckpoint(flowId, BUILTIN_RESEARCH_WORKFLOW),
				subgraphs: BUILTIN_SUBGRAPHS,
				onCheckpoint: (cp) => void saved.push(cp),
			};
			return { ctx, saved };
		};
		const one = mk("flow-one");
		const two = mk("flow-two");
		const p1 = exec.run(one.ctx, SPEC_IN);
		const p2 = exec.run(two.ctx, SPEC_IN);
		await new Promise((r) => setTimeout(r, 10));
		release();
		const [r1, r2] = await Promise.all([p1, p2]);
		assert.equal(r1.status, "completed", r1.error);
		assert.equal(r2.status, "completed", r2.error);
		assert.equal(r1.checkpoint, one.ctx.checkpoint);
		assert.equal(r2.checkpoint, two.ctx.checkpoint);
		assert.equal(r1.checkpoint.flowId, "flow-one");
		assert.equal(r2.checkpoint.flowId, "flow-two");
		assert.ok(one.saved.every((cp) => cp.flowId === "flow-one"));
		assert.ok(two.saved.every((cp) => cp.flowId === "flow-two"));
		assert.equal(one.saved.at(-1)!.status, "completed");
		assert.equal(two.saved.at(-1)!.status, "completed");
	});

	test("a second concurrent run on the same checkpoint is refused without touching it", async () => {
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		const h: NodeHandler = async (node, inputs, ctx) => {
			if (node.id === "recon") await gate;
			return recorder([])(node, inputs, ctx);
		};
		const ctx = makeCtx(BUILTIN_RESEARCH_WORKFLOW);
		const exec = new GraphExecutor({ workflow: BUILTIN_RESEARCH_WORKFLOW, handlers: allHandlers(h) });
		const p1 = exec.run(ctx, SPEC_IN);
		await new Promise((r) => setTimeout(r, 10)); // p1 is now parked inside the recon handler
		const savedBefore = ctx.saved.length;
		const cpBefore = JSON.stringify(ctx.checkpoint);
		// The intruder's handler never blocks, so without the guard it would finish (and the assertion fail) instead of hanging.
		await assert.rejects(new GraphExecutor({ workflow: BUILTIN_RESEARCH_WORKFLOW, handlers: allHandlers(recorder([])) }).run(ctx, SPEC_IN), /checkpoint_busy/);
		assert.equal(ctx.saved.length, savedBefore);
		assert.equal(JSON.stringify(ctx.checkpoint), cpBefore);
		release();
		assert.equal((await p1).status, "completed");
		// and once finished, the same checkpoint can be resumed again
		assert.equal((await exec.run(ctx, SPEC_IN)).status, "completed");
	});
});

// ---------------------------------------------------------------------------------------
// Repair round 3 regressions.

describe("repair 3: scoped child results are bound to the enclosing subgraph identity and revision", () => {
	/** Leaf subgraphs that contain an IDENTICAL gate node (same id, same spec) but are different specs. */
	const leaf = (id: string, label = id): SubGraphSpec =>
		sub({
			id,
			label,
			inputs: { s: "SpecRef" },
			outputs: { v: "VerdictRef" },
			nodes: [{ id: "g", kind: "gate", via: "cmd", inputs: { s: "SpecRef" }, outputs: { v: "VerdictRef" } }],
			edges: [["$in.s", "g.s"], ["g.v", "$out.v"]],
		});
	const mid = (target: string): SubGraphSpec =>
		sub({
			id: "mid",
			inputs: { s: "SpecRef" },
			outputs: { v: "VerdictRef" },
			nodes: [{ id: "inner", kind: "loop", over: "once", subgraph: target, inputs: { s: "SpecRef" }, outputs: { v: "VerdictRef" } }],
			edges: [["$in.s", "inner.s"], ["inner.v", "$out.v"]],
		});
	const top = wf({
		id: "top3",
		inputs: { spec: "SpecRef" },
		outputs: { v: "VerdictRef" },
		nodes: [{ id: "outer", kind: "loop", over: "once", subgraph: "mid", inputs: { s: "SpecRef" }, outputs: { v: "VerdictRef" } }],
		edges: [["$in.spec", "outer.s"], ["outer.v", "$out.v"]],
	});
	/** Gate handler whose output depends on which subgraph revision it actually runs in (seen via snapshot registry). */
	const gateWriter = (dir: string, calls: string[]): NodeHandler => async (node, _inputs, ctx) => {
		calls.push(node.id);
		const tag = [...ctx.subgraphs.values()].map((s) => `${s.id}:${s.label}`).sort().join(",");
		const body = `verdict in ${tag}`;
		fs.writeFileSync(path.join(dir, "g.txt"), body);
		return { status: "done", outputs: { v: { kind: "VerdictRef", id: "g.v", path: "g.txt", sha256: sha256Hex(body) } } };
	};

	for (const [label, before, after] of [
		["nested loop re-pointed to a different approved subgraph with an identical gate", () => new Map([["mid", mid("leafA")], ["leafA", leaf("leafA")]]), () => new Map([["mid", mid("leafB")], ["leafB", leaf("leafB")]])],
		["same subgraph id with a new approved revision (label only) around an identical gate", () => new Map([["mid", mid("leafA")], ["leafA", leaf("leafA", "v1")]]), () => new Map([["mid", mid("leafA")], ["leafA", leaf("leafA", "v2")]])],
	] as const) {
		test(label, withTmp(async (dir) => {
			const r1 = await new GraphExecutor({ workflow: top, handlers: allHandlers(gateWriter(dir, [])) }).run(
				makeCtx(top, { subgraphs: before(), isSpecApproved: approveAll, artifactsDir: dir }),
				SPEC_IN,
			);
			assert.equal(r1.status, "completed", r1.error);
			const calls: string[] = [];
			const resumed = await new GraphExecutor({ workflow: top, handlers: allHandlers(gateWriter(dir, calls)) }).run(
				makeCtx(top, { subgraphs: after(), isSpecApproved: approveAll, artifactsDir: dir, checkpoint: clone(r1.checkpoint) }),
				SPEC_IN,
			);
			assert.equal(resumed.status, "completed", resumed.error);
			assert.deepEqual(calls, ["g"], "the identical gate must re-run under the new enclosing subgraph");
			const fresh = await new GraphExecutor({ workflow: top, handlers: allHandlers(gateWriter(fs.mkdtempSync(path.join(dir, "f-")), [])) }).run(
				makeCtx(top, { subgraphs: after(), isSpecApproved: approveAll, artifactsDir: dir }),
				SPEC_IN,
			);
			assert.equal(resumed.outputs.v!.sha256, fresh.outputs.v!.sha256, "resume result equals a fresh run");
		}));
	}

	test("unchanged nested chain still skips everything (binding is deterministic)", withTmp(async (dir) => {
		const reg = () => new Map([["mid", mid("leafA")], ["leafA", leaf("leafA")]]);
		const r1 = await new GraphExecutor({ workflow: top, handlers: allHandlers(gateWriter(dir, [])) }).run(makeCtx(top, { subgraphs: reg(), isSpecApproved: approveAll, artifactsDir: dir }), SPEC_IN);
		const calls: string[] = [];
		const r2 = await new GraphExecutor({ workflow: top, handlers: allHandlers(gateWriter(dir, calls)) }).run(
			makeCtx(top, { subgraphs: reg(), isSpecApproved: approveAll, artifactsDir: dir, checkpoint: clone(r1.checkpoint) }),
			SPEC_IN,
		);
		assert.equal(r2.status, "completed");
		assert.deepEqual(calls, []);
	}));

	test("a top-level node result is bound to the workflow revision too", withTmp(async (dir) => {
		// Two different workflows sharing an identical node: a checkpoint from one never satisfies the other.
		const w1 = wf({ id: "same", label: "one", inputs: { spec: "SpecRef" }, nodes: [{ id: "a", kind: "agent", impl: "recon", inputs: { s: "SpecRef" } }], edges: [["$in.spec", "a.s"]] });
		const w2 = { ...clone(w1), label: "two" };
		const r1 = await new GraphExecutor({ workflow: w1, handlers: allHandlers(recorder([])) }).run(makeCtx(w1, { isSpecApproved: approveAll }), SPEC_IN);
		const forged = clone(r1.checkpoint);
		forged.workflowSha256 = specSha256(w2); // bypass the top-level hash check to exercise the node binding
		const calls: string[] = [];
		const r2 = await new GraphExecutor({ workflow: w2, handlers: allHandlers(recorder(calls)) }).run(makeCtx(w2, { isSpecApproved: approveAll, checkpoint: forged }), SPEC_IN);
		assert.equal(r2.status, "completed");
		assert.deepEqual(calls, ["a"]);
	}));
});

describe("repair 3: __proto__ (and other special) port names carry artifacts end to end", () => {
	// Built with JSON.parse so "__proto__" is an OWN key (an object literal would set the prototype).
	const protoChild = JSON.parse(`{
		"version": 1, "id": "pchild", "label": "pchild",
		"inputs": {"__proto__": "SpecRef"}, "outputs": {"__proto__": "VerdictRef"},
		"nodes": [{"id": "g", "kind": "gate", "via": "cmd", "inputs": {"__proto__": "SpecRef"}, "outputs": {"__proto__": "VerdictRef"}}],
		"edges": [["$in.__proto__", "g.__proto__"], ["g.__proto__", "$out.__proto__"]]
	}`) as SubGraphSpec;
	const protoWf = JSON.parse(`{
		"version": 1, "id": "pwf", "label": "pwf", "isolation": "branch_build",
		"inputs": {"__proto__": "SpecRef", "constructor": "SpecRef"},
		"outputs": {"__proto__": "SpecRef", "v": "VerdictRef", "constructor": "VerdictRef"},
		"nodes": [
			{"id": "once", "kind": "loop", "over": "once", "subgraph": "pchild", "inputs": {"__proto__": "SpecRef"}, "outputs": {"__proto__": "VerdictRef"}},
			{"id": "c", "kind": "agent", "impl": "recon", "inputs": {"constructor": "SpecRef"}, "outputs": {"constructor": "VerdictRef"}}
		],
		"edges": [
			["$in.__proto__", "$out.__proto__"],
			["$in.__proto__", "once.__proto__"],
			["once.__proto__", "$out.v"],
			["$in.constructor", "c.constructor"],
			["c.constructor", "$out.constructor"]
		]
	}`) as WorkflowSpec;
	const reg = new Map([["pchild", protoChild]]);
	const protoInputs = () => {
		const ins = JSON.parse("{}") as Record<string, ArtifactHandle>;
		Object.defineProperty(ins, "__proto__", { value: handle("SpecRef", "p"), enumerable: true, writable: true, configurable: true });
		Object.defineProperty(ins, "constructor", { value: handle("SpecRef", "k"), enumerable: true, writable: true, configurable: true });
		return ins;
	};
	/** Handler that builds outputs prototype-safely (JSON round trip of declared ports). */
	const jsonHandler = (calls: string[], seen: Record<string, unknown>): NodeHandler => async (node, inputs) => {
		calls.push(node.id);
		seen[node.id] = Object.keys(inputs);
		const entries = Object.entries(node.outputs ?? {}).map(([port, kind]) => [port, handle(kind, `${node.id}.${port}`)]);
		return { status: "done", outputs: JSON.parse(JSON.stringify(Object.fromEntries(entries))) };
	};

	test("validated graph with own __proto__/constructor ports completes and resumes", async () => {
		assert.equal(validateWorkflowSpec(protoWf, reg).ok, true, JSON.stringify(validateWorkflowSpec(protoWf, reg).issues));
		const calls: string[] = [];
		const seen: Record<string, unknown> = {};
		const res = await new GraphExecutor({ workflow: protoWf, handlers: allHandlers(jsonHandler(calls, seen)) }).run(makeCtx(protoWf, { subgraphs: reg, isSpecApproved: approveAll }), protoInputs());
		assert.equal(res.status, "completed", res.error);
		assert.deepEqual(calls, ["g", "c"]);
		assert.deepEqual(seen.g, ["__proto__"], "inline child received its own __proto__ input");
		assert.deepEqual(seen.c, ["constructor"]);
		assert.ok(Object.hasOwn(res.outputs, "__proto__"));
		assert.equal(Object.getPrototypeOf(res.outputs), Object.prototype, "prototype untouched");
		assert.deepEqual(res.outputs["__proto__" as string], handle("SpecRef", "p"));
		assert.deepEqual(res.outputs.v, handle("VerdictRef", "g.__proto__"));
		assert.ok(Object.hasOwn(res.outputs, "constructor"));
		assert.ok(Object.hasOwn(res.checkpoint.nodes.once!.outputs!, "__proto__"));
		assert.ok(Object.hasOwn(res.checkpoint.nodes["once/g"]!.outputs!, "__proto__"));

		// Persisted JSON round trip keeps own keys and resume skips everything.
		const persisted = JSON.parse(JSON.stringify(res.checkpoint)) as FlowCheckpoint;
		const calls2: string[] = [];
		const res2 = await new GraphExecutor({ workflow: protoWf, handlers: allHandlers(jsonHandler(calls2, {})) }).run(
			makeCtx(protoWf, { subgraphs: reg, isSpecApproved: approveAll, checkpoint: persisted }),
			protoInputs(),
		);
		assert.equal(res2.status, "completed", res2.error);
		assert.deepEqual(calls2, []);
	});

	test("node ids named like Object.prototype members are stored as own checkpoint entries", async () => {
		const w = wf({
			id: "odd-ids",
			inputs: { spec: "SpecRef" },
			outputs: { v: "VerdictRef" },
			nodes: [
				{ id: "__proto__", kind: "agent", impl: "recon", inputs: { s: "SpecRef" }, outputs: { v: "VerdictRef" } },
				{ id: "hasOwnProperty", kind: "gate", via: "cmd", inputs: { v: "VerdictRef" }, outputs: { v: "VerdictRef" } },
			],
			edges: [["$in.spec", "__proto__.s"], ["__proto__.v", "hasOwnProperty.v"], ["hasOwnProperty.v", "$out.v"]],
		});
		assert.equal(validateWorkflowSpec(w).ok, true);
		const res = await new GraphExecutor({ workflow: w, handlers: allHandlers(recorder([])) }).run(makeCtx(w, { isSpecApproved: approveAll }), SPEC_IN);
		assert.equal(res.status, "completed", res.error);
		assert.ok(Object.hasOwn(res.checkpoint.nodes, "__proto__"));
		assert.equal(Object.getPrototypeOf(res.checkpoint.nodes), Object.prototype);
		const calls: string[] = [];
		const res2 = await new GraphExecutor({ workflow: w, handlers: allHandlers(recorder(calls)) }).run(
			makeCtx(w, { isSpecApproved: approveAll, checkpoint: JSON.parse(JSON.stringify(res.checkpoint)) }),
			SPEC_IN,
		);
		assert.equal(res2.status, "completed");
		assert.deepEqual(calls, []);
	});
});

describe("repair 3: a run captures its execution context at entry", () => {
	test("caller reusing one context object for a second flow cannot redirect the first run", async () => {
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		let parked = 0;
		const h: NodeHandler = async (node, inputs, c) => {
			if (node.id === "recon" && parked++ === 0) await gate;
			return recorder([])(node, inputs, c);
		};
		const exec = new GraphExecutor({ workflow: BUILTIN_RESEARCH_WORKFLOW, handlers: allHandlers(h) });
		const savedOne: FlowCheckpoint[] = [];
		const savedTwo: FlowCheckpoint[] = [];
		const cpOne = createFlowCheckpoint("flow-one", BUILTIN_RESEARCH_WORKFLOW);
		const cpTwo = createFlowCheckpoint("flow-two", BUILTIN_RESEARCH_WORKFLOW);
		const shared: GraphExecutionContext = {
			flowId: "flow-one",
			isolation: "read_research",
			checkpoint: cpOne,
			subgraphs: BUILTIN_SUBGRAPHS,
			onCheckpoint: (cp) => void savedOne.push(cp),
		};
		const p1 = exec.run(shared, SPEC_IN);
		await new Promise((r) => setTimeout(r, 10)); // flow one parked inside recon
		const aborted = new AbortController();
		aborted.abort();
		// Reuse and mutate the same context object for flow two.
		shared.flowId = "flow-two";
		shared.checkpoint = cpTwo;
		shared.onCheckpoint = (cp) => void savedTwo.push(cp);
		shared.isSpecApproved = () => false;
		shared.subgraphs = new Map();
		shared.signal = aborted.signal;
		const twoRes = await exec.run({ ...shared, signal: undefined }, SPEC_IN);
		assert.equal(twoRes.checkpoint, cpTwo);
		release();
		const oneRes = await p1;
		assert.equal(oneRes.status, "completed", oneRes.error);
		assert.equal(oneRes.checkpoint, cpOne, "flow one returns its own checkpoint");
		assert.equal(cpOne.status, "completed");
		for (const id of ["recon", "council", "finding", "propose"]) assert.equal(cpOne.nodes[id]?.status, "done", id);
		assert.ok(savedOne.every((cp) => cp.flowId === "flow-one"), "flow one only ever persisted through its captured callback");
		assert.ok(savedTwo.every((cp) => cp.flowId === "flow-two"));
		assert.equal(savedOne.at(-1)!.status, "completed");
		assert.equal(cpTwo.status, twoRes.status);
		assert.equal(twoRes.status, "completed", twoRes.error);
		assert.equal(Object.keys(cpTwo.nodes).length, 4);
	});

	test("handlers receive the captured context, not the caller's live object", async () => {
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		const seenFlow: string[] = [];
		const h: NodeHandler = async (node, inputs, c) => {
			if (node.id === "recon") await gate;
			seenFlow.push(`${node.id}:${c.flowId}:${c.checkpoint.flowId}`);
			assert.ok(Object.isFrozen(c));
			return recorder([])(node, inputs, c);
		};
		const ctx = makeCtx(BUILTIN_RESEARCH_WORKFLOW);
		const p = new GraphExecutor({ workflow: BUILTIN_RESEARCH_WORKFLOW, handlers: allHandlers(h) }).run(ctx, SPEC_IN);
		await new Promise((r) => setTimeout(r, 5));
		ctx.flowId = "hijack";
		ctx.checkpoint = createFlowCheckpoint("hijack", BUILTIN_RESEARCH_WORKFLOW);
		release();
		assert.equal((await p).status, "completed");
		assert.ok(seenFlow.every((s) => s.endsWith(":flow-1:flow-1")), seenFlow.join(" "));
	});

	test("class-instance GraphExecutionContext preserves prototype-defined isSpecApproved and onCheckpoint callbacks", async () => {
		class ClassBackedCtx implements GraphExecutionContext {
			flowId = "flow-class";
			isolation = CHAIN.isolation;
			checkpoint = createFlowCheckpoint("flow-class", CHAIN);
			subgraphs = new Map<string, SubGraphSpec>();
			saved: FlowCheckpoint[] = [];
			approvedIds: string[] = [];

			isSpecApproved(specId: string, _sha256: string): boolean {
				this.approvedIds.push(specId);
				return true;
			}

			onCheckpoint(cp: FlowCheckpoint): void {
				this.saved.push(JSON.parse(JSON.stringify(cp)));
			}
		}

		const instance = new ClassBackedCtx();
		const res = await new GraphExecutor({ workflow: CHAIN, handlers: allHandlers(recorder([])) }).run(instance, SPEC_IN);
		assert.equal(res.status, "completed", res.error);
		assert.deepEqual(instance.approvedIds, [CHAIN.id]);
		assert.ok(instance.saved.length >= 3, `expected checkpoint callbacks on prototype method, got ${instance.saved.length}`);
		assert.equal(instance.saved.at(-1)?.status, "completed");
	});
});
