import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
	BUILTIN_RESEARCH_WORKFLOW,
	BUILTIN_SPRINT_BUILD_WORKFLOW,
	BUILTIN_SUBGRAPHS,
	BUILTIN_TICKET_BUILD_SUBGRAPH,
	BUILTIN_TICKET_TMUX_SUBGRAPH,
	GraphExecutor,
	createFlowCheckpoint,
	validateSubGraphSpec,
	validateWorkflowSpec,
} from "../extensions/pi-factory/v2/graph/index.ts";
import {
	DEFAULT_MAX_CONCURRENCY,
	DEFAULT_MAX_DEPTH,
	DEFAULT_MAX_TOTAL_EXPANSIONS,
	MAX_ADAPTER_TIMEOUT_MS,
	MAX_ARTIFACT_BYTES_LIMIT,
	MAX_CONCURRENCY_LIMIT,
	MAX_PROMPT_BYTES_LIMIT,
	MAX_REPEAT_ITERATIONS,
	MAX_RESOURCE_CAPACITY_LIMIT,
	MAX_TOTAL_EXPANSIONS_LIMIT,
	computeWorkflowExpansion,
	isCheckpointCompatible,
	isVerdictRef,
	validateRelativeRepoPath,
	type AdapterSpec,
	type AgentAdapterSpec,
	type ApprovalReceipt,
	type AttemptIdentity,
	type AttemptRecord,
	type BranchInputOutcome,
	type CommandAdapterSpec,
	type ExecutionBundleManifest,
	type ReplayPolicy,
	type ResourceSlotLeaseInfo,
	type WorkflowCancellationHandle,
	type WorkflowLocalPolicy,
} from "../extensions/pi-factory/v2/workflow/contracts.ts";
import {
	sha256Hex,
	type ArtifactHandle,
	type ArtifactKind,
	type FlowCheckpoint,
	type NodeSpec,
	type SubGraphSpec,
	type VerdictRef,
	type WorkflowSpec,
} from "../extensions/pi-factory/v2/types.ts";

const codes = (r: { issues: { code: string }[] }) => r.issues.map((i) => i.code);

function sub(partial: Partial<SubGraphSpec> & Pick<SubGraphSpec, "id" | "nodes" | "edges">): SubGraphSpec {
	return { version: 1, label: partial.id, inputs: {}, outputs: {}, ...partial };
}

function wf(partial: Partial<WorkflowSpec> & Pick<WorkflowSpec, "id" | "nodes" | "edges">): WorkflowSpec {
	return { version: 1, label: partial.id, inputs: {}, outputs: {}, isolation: "read_research", ...partial };
}

function proposerAdapter(overrides: Partial<AgentAdapterSpec> = {}): AgentAdapterSpec {
	return {
		id: "proposer",
		kind: "agent",
		role: "researcher",
		prompt: "prompts/propose.md",
		inputs: { spec: "SpecRef" },
		outputs: { proposal: "x-proposal" },
		timeoutMs: 60_000,
		maxPromptBytes: 64_000,
		maxOutputBytes: 256_000,
		readOnly: true,
		replayPolicy: "never",
		...overrides,
	};
}

function smokeAdapter(overrides: Partial<CommandAdapterSpec> = {}): CommandAdapterSpec {
	return {
		id: "smoke",
		kind: "command",
		script: "scripts/smoke.mjs",
		runtime: "node",
		args: ["--strict"],
		inputs: { proposal: "x-proposal" },
		outputs: { verdict: "VerdictRef" },
		timeoutMs: 30_000,
		maxOutputBytes: 64_000,
		rejectExitCodes: [2],
		replayPolicy: "idempotent_only",
		...overrides,
	};
}

function verifyAdapter(overrides: Partial<CommandAdapterSpec> = {}): CommandAdapterSpec {
	return {
		id: "verifier",
		kind: "command",
		script: "scripts/verify.mjs",
		resource: "verifier-slot",
		inputs: { proposal: "x-proposal", smoke: "VerdictRef" },
		outputs: { verdict: "VerdictRef", metrics: "x-metrics" },
		timeoutMs: 120_000,
		maxOutputBytes: 512_000,
		replayPolicy: "operator_only",
		...overrides,
	};
}

function pilotSubgraph(): SubGraphSpec {
	return sub({
		id: "propose-and-smoke",
		inputs: { spec: "SpecRef" },
		outputs: { proposal: "x-proposal", verdict: "VerdictRef" },
		artifacts: {
			"x-proposal": { mediaType: "application/json", format: "json", maxBytes: 256_000 },
		},
		adapters: {
			proposer: proposerAdapter(),
			smoke: smokeAdapter(),
		},
		nodes: [
			{
				id: "propose",
				kind: "agent",
				impl: "adapter",
				adapter: "proposer",
				readOnly: true,
				inputs: { spec: "SpecRef" },
				outputs: { proposal: "x-proposal" },
			},
			{
				id: "smoke",
				kind: "gate",
				via: "cmd",
				adapter: "smoke",
				inputs: { proposal: "x-proposal" },
				outputs: { verdict: "VerdictRef" },
			},
		],
		edges: [
			["$in.spec", "propose.spec"],
			["propose.proposal", "smoke.proposal"],
			["propose.proposal", "$out.proposal"],
			["smoke.verdict", "$out.verdict"],
		],
	});
}

function reportAdapter(): CommandAdapterSpec {
	return {
		id: "reporter",
		kind: "command",
		script: "scripts/report.mjs",
		inputs: {
			smoke: "VerdictRef",
			verified: "VerdictRef",
			metrics: "x-metrics",
		},
		outputs: { report: "x-report" },
		timeoutMs: 30_000,
		maxOutputBytes: 256_000,
		replayPolicy: "idempotent_only",
	};
}

function pilotWorkflow(): WorkflowSpec {
	return wf({
		id: "pilot-research",
		isolation: "read_research",
		inputs: { spec: "SpecRef" },
		outputs: { report: "x-report" },
		artifacts: {
			"x-proposal": { mediaType: "application/json", format: "json", maxBytes: 256_000 },
			"x-metrics": { mediaType: "application/json", format: "json", maxBytes: 512_000 },
			"x-report": { mediaType: "text/markdown", format: "text", maxBytes: 256_000 },
		},
		adapters: {
			verifier: verifyAdapter(),
			reporter: reportAdapter(),
		},
		limits: {
			maxConcurrency: 2,
			maxTotalExpansions: 32,
			maxDepth: 4,
			maxArtifactBytes: 1_000_000,
		},
		nodes: [
			{
				id: "branchA",
				kind: "loop",
				over: "once",
				subgraph: "propose-and-smoke",
				inputs: { spec: "SpecRef" },
				outputs: { proposal: "x-proposal", verdict: "VerdictRef" },
			},
			{
				id: "verifyA",
				kind: "gate",
				via: "cmd",
				adapter: "verifier",
				inputs: { proposal: "x-proposal", smoke: "VerdictRef" },
				outputs: { verdict: "VerdictRef", metrics: "x-metrics" },
			},
			{
				id: "report",
				kind: "gate",
				via: "cmd",
				adapter: "reporter",
				inputs: { smoke: "VerdictRef", verified: "VerdictRef", metrics: "x-metrics" },
				outputs: { report: "x-report" },
			},
		],
		edges: [
			["$in.spec", "branchA.spec"],
			["branchA.proposal", "verifyA.proposal"],
			["branchA.verdict", "verifyA.smoke", { when: "verdict_pass" }],
			["branchA.verdict", "report.smoke"],
			["verifyA.verdict", "report.verified", { onSkipped: "pass_outcome" }],
			["verifyA.metrics", "report.metrics", { onSkipped: "pass_outcome" }],
			["report.report", "$out.report"],
		],
	});
}

// ---------------------------------------------------------------------------------------
describe("E5-01 contracts: constants and helpers", () => {
	test("exports agreed limits and bounds", () => {
		assert.equal(MAX_REPEAT_ITERATIONS, 8);
		assert.equal(DEFAULT_MAX_CONCURRENCY, 1);
		assert.ok(MAX_CONCURRENCY_LIMIT >= 1 && MAX_CONCURRENCY_LIMIT <= 64);
		assert.equal(DEFAULT_MAX_TOTAL_EXPANSIONS, 64);
		assert.ok(MAX_TOTAL_EXPANSIONS_LIMIT >= DEFAULT_MAX_TOTAL_EXPANSIONS);
		assert.ok(DEFAULT_MAX_DEPTH >= 1);
		assert.ok(MAX_ARTIFACT_BYTES_LIMIT > 0);
		assert.ok(MAX_PROMPT_BYTES_LIMIT > 0);
		assert.ok(MAX_ADAPTER_TIMEOUT_MS > 0);
		assert.ok(MAX_RESOURCE_CAPACITY_LIMIT >= 1);
	});

	test("isVerdictRef accepts structured pass/reject verdicts and rejects failures/malformed values", () => {
		const pass: VerdictRef = { v: 1, status: "pass", summary: "smoke ok", score: 0.9, metrics: { loss: 0.1 } };
		const reject: VerdictRef = { v: 1, status: "reject", summary: "bad shape", code: "smoke_reject", reason: "NaN loss" };
		assert.equal(isVerdictRef(pass), true);
		assert.equal(isVerdictRef(reject), true);

		for (const bad of [
			null,
			undefined,
			"pass",
			{},
			{ v: 2, status: "pass", summary: "ok" },
			{ v: 1, status: "fail", summary: "process crash" },
			{ v: 1, status: "error", summary: "timeout" },
			{ v: 1, status: "pass", summary: 123 },
			{ v: 1, status: "pass", summary: "ok", score: Number.NaN },
			{ v: 1, status: "pass", summary: "ok", score: Number.POSITIVE_INFINITY },
			{ v: 1, status: "pass", summary: "ok", extraField: true },
			{ v: 1, status: "pass", summary: "ok", metrics: { nested: {} } },
		]) {
			assert.equal(isVerdictRef(bad), false, `expected reject for ${JSON.stringify(bad)}`);
		}
	});

	test("validateRelativeRepoPath rejects traversal, absolute paths, .git, and control chars", () => {
		assert.equal(validateRelativeRepoPath("scripts/smoke.mjs"), undefined);
		assert.equal(validateRelativeRepoPath("prompts/a/b.md"), undefined);
		for (const bad of [
			"",
			"/etc/passwd",
			"../escape.mjs",
			"a/../b.mjs",
			"a/./b.mjs",
			"./a.mjs",
			"a//b.mjs",
			"dir/",
			".git",
			".git/hooks/pre-commit",
			"a\\b.mjs",
			"a\0b.mjs",
			"a\nb.mjs",
		]) {
			assert.ok(validateRelativeRepoPath(bad) !== undefined, `expected invalid path: ${JSON.stringify(bad)}`);
		}
	});

	test("isCheckpointCompatible enforces version, flow, workflow, bundle, policy, repo, commit and input hashes", () => {
		const inputHashes = { spec: sha256Hex("spec-1") };
		const cp: FlowCheckpoint = {
			version: 1,
			flowId: "f-1",
			workflowId: "pilot",
			workflowSha256: sha256Hex("wf-1"),
			isolation: "read_research",
			status: "running",
			nodes: {},
			tickets: {},
			createdAt: "2026-12-19T00:00:00.000Z",
			updatedAt: "2026-12-19T00:00:00.000Z",
			workflowMeta: {
				repoId: "repo-abc",
				commitSha: "a".repeat(40),
				bundleSha256: sha256Hex("bundle-1"),
				policySha256: sha256Hex("policy-1"),
				inputHashes,
			},
		};
		const expected = {
			flowId: "f-1",
			workflowId: "pilot",
			workflowSha256: cp.workflowSha256,
			isolation: "read_research" as const,
			repoId: "repo-abc",
			commitSha: "a".repeat(40),
			bundleSha256: sha256Hex("bundle-1"),
			policySha256: sha256Hex("policy-1"),
			inputHashes,
		};
		assert.deepEqual(isCheckpointCompatible(cp, expected), { ok: true });
		assert.equal(isCheckpointCompatible(cp, { ...expected, bundleSha256: sha256Hex("bundle-2") }).ok, false);
		assert.equal(isCheckpointCompatible(cp, { ...expected, policySha256: sha256Hex("policy-2") }).ok, false);
		assert.equal(isCheckpointCompatible(cp, { ...expected, repoId: "other-repo" }).ok, false);
		assert.equal(isCheckpointCompatible(cp, { ...expected, commitSha: "b".repeat(40) }).ok, false);
		assert.equal(isCheckpointCompatible(cp, { ...expected, inputHashes: { spec: sha256Hex("spec-2") } }).ok, false);
		assert.equal(isCheckpointCompatible(cp, { ...expected, workflowSha256: sha256Hex("wf-2") }).ok, false);
		assert.equal(isCheckpointCompatible({ ...cp, workflowMeta: undefined }, expected).ok, false);
		// Legacy checkpoints without bundle expectations stay compatible.
		assert.deepEqual(
			isCheckpointCompatible(
				{ ...cp, workflowMeta: undefined },
				{ flowId: "f-1", workflowId: "pilot", workflowSha256: cp.workflowSha256, isolation: "read_research" },
			),
			{ ok: true },
		);
	});
});

// ---------------------------------------------------------------------------------------
describe("E5-01 validator: project-local read_research pilot", () => {
	test("accepts read_research graph with nested agent adapter, command gate, bounded x-* files, VerdictRef and join onSkipped", () => {
		const child = pilotSubgraph();
		const parent = pilotWorkflow();
		const reg = new Map([["propose-and-smoke", child]]);
		const res = validateWorkflowSpec(parent, reg, { allowConditionalEdges: true });
		assert.equal(res.ok, true, JSON.stringify(res.issues));
		assert.deepEqual(res.order, ["branchA", "verifyA", "report"]);
		const exp = computeWorkflowExpansion(parent, reg);
		assert.equal(exp.ok, true);
		if (exp.ok) assert.equal(exp.totalExpansions, 5); // branchA (1 + 2) + verifyA (1) + report (1)

		// Without explicit E5 conditional-edge capability, callers fail closed.
		const noCap = validateWorkflowSpec(parent, reg);
		assert.equal(noCap.ok, false);
		assert.ok(codes(noCap).includes("unsupported_edge_semantics"), JSON.stringify(noCap.issues));
	});

	test("preserves all four node families and existing built-ins", () => {
		for (const s of [BUILTIN_TICKET_BUILD_SUBGRAPH, BUILTIN_TICKET_TMUX_SUBGRAPH]) {
			const r = validateSubGraphSpec(s, BUILTIN_SUBGRAPHS);
			assert.equal(r.ok, true, `${s.id}: ${JSON.stringify(r.issues)}`);
		}
		for (const w of [BUILTIN_RESEARCH_WORKFLOW, BUILTIN_SPRINT_BUILD_WORKFLOW]) {
			const r = validateWorkflowSpec(w, BUILTIN_SUBGRAPHS);
			assert.equal(r.ok, true, `${w.id}: ${JSON.stringify(r.issues)}`);
		}
	});

	test("supports external adapter registry without duplicating declarations", () => {
		const child = pilotSubgraph();
		const parent = pilotWorkflow();
		const externalAdapters = new Map<string, AdapterSpec>([
			["verifier", verifyAdapter()],
			["reporter", reportAdapter()],
		]);
		const parentNoInline = { ...parent, adapters: undefined };
		const r = validateWorkflowSpec(parentNoInline, new Map([["propose-and-smoke", child]]), {
			adapters: externalAdapters,
			allowConditionalEdges: true,
		});
		assert.equal(r.ok, true, JSON.stringify(r.issues));
	});
});

// ---------------------------------------------------------------------------------------
describe("E5-01 validator: adapters, trust boundaries and isolation", () => {
	test("rejects unknown adapter, kind mismatch, missing adapter id, and adapter on non-cmd gate", () => {
		const w1 = wf({
			id: "unknown-adapter",
			nodes: [{ id: "a", kind: "agent", impl: "adapter", adapter: "missing", readOnly: true }],
			edges: [],
		});
		assert.ok(codes(validateWorkflowSpec(w1)).includes("unknown_adapter"));

		const w2 = wf({
			id: "kind-mismatch",
			adapters: { smoke: smokeAdapter({ inputs: {}, outputs: {} }) },
			nodes: [{ id: "a", kind: "agent", impl: "adapter", adapter: "smoke", readOnly: true }],
			edges: [],
		});
		assert.ok(codes(validateWorkflowSpec(w2)).includes("adapter_kind_mismatch"));

		const w3 = wf({
			id: "no-adapter-id",
			nodes: [{ id: "a", kind: "agent", impl: "adapter", readOnly: true } as NodeSpec],
			edges: [],
		});
		assert.ok(codes(validateWorkflowSpec(w3)).includes("missing_adapter"));

		const w4 = wf({
			id: "non-cmd-gate-adapter",
			adapters: { smoke: smokeAdapter({ inputs: {}, outputs: {} }) },
			nodes: [{ id: "g", kind: "gate", via: "human", adapter: "smoke" } as NodeSpec],
			edges: [],
		});
		assert.ok(codes(validateWorkflowSpec(w4)).includes("invalid_node"));

		const w5 = wf({
			id: "builtin-agent-with-adapter",
			adapters: { proposer: proposerAdapter({ inputs: {}, outputs: {} }) },
			nodes: [{ id: "a", kind: "agent", impl: "recon", adapter: "proposer", readOnly: true } as NodeSpec],
			edges: [],
		});
		assert.ok(codes(validateWorkflowSpec(w5)).includes("invalid_node"));
	});

	test("rejects ambiguous adapters (spec vs external registry, and conflicting subgraphs)", () => {
		const a = proposerAdapter({ inputs: {}, outputs: {} });
		const w = wf({
			id: "ambig-ext",
			adapters: { proposer: a },
			nodes: [{ id: "p", kind: "agent", impl: "adapter", adapter: "proposer", readOnly: true }],
			edges: [],
		});
		const r1 = validateWorkflowSpec(w, new Map(), { adapters: new Map([["proposer", a]]) });
		assert.ok(codes(r1).includes("ambiguous_adapter"));

		const s1 = sub({ id: "s1", adapters: { shared: smokeAdapter({ id: "shared", inputs: {}, outputs: {}, script: "scripts/a.mjs" }) }, nodes: [], edges: [] });
		const s2 = sub({ id: "s2", adapters: { shared: smokeAdapter({ id: "shared", inputs: {}, outputs: {}, script: "scripts/b.mjs" }) }, nodes: [], edges: [] });
		const wp = wf({
			id: "ambig-sub",
			nodes: [
				{ id: "l1", kind: "loop", over: "once", subgraph: "s1" },
				{ id: "l2", kind: "loop", over: "once", subgraph: "s2" },
			],
			edges: [],
		});
		const r2 = validateWorkflowSpec(wp, new Map([["s1", s1], ["s2", s2]]));
		assert.ok(codes(r2).includes("ambiguous_adapter"));
	});

	test("rejects untrusted fields in adapter declarations (model, binary, shell, capacity, env, flags)", () => {
		for (const forbidden of [
			{ model: "opus" },
			{ binary: "/bin/sh" },
			{ executable: "/usr/bin/python3" },
			{ shell: "echo hi" },
			{ env: { PATH: "/tmp" } },
			{ cwd: "/tmp" },
			{ capacity: 99 },
			{ flags: ["--yolo"] },
		]) {
			const badAdapter = { ...proposerAdapter({ inputs: {}, outputs: {} }), ...forbidden } as unknown as AdapterSpec;
			const w = wf({
				id: "bad-field",
				adapters: { proposer: badAdapter },
				nodes: [{ id: "p", kind: "agent", impl: "adapter", adapter: "proposer", readOnly: true }],
				edges: [],
			});
			const r = validateWorkflowSpec(w);
			assert.equal(r.ok, false, `expected reject for ${JSON.stringify(forbidden)}`);
			assert.ok(codes(r).includes("unsafe_adapter_field"), `got ${JSON.stringify(codes(r))}`);
		}
	});

	test("rejects non-node runtime unless explicitly allowed by policy options, and rejects agent idempotent_only replay", () => {
		const py = smokeAdapter({ id: "py-smoke", runtime: "python3", inputs: {}, outputs: {}, rejectExitCodes: undefined });
		const w = wf({
			id: "py",
			adapters: { "py-smoke": py },
			nodes: [{ id: "g", kind: "gate", via: "cmd", adapter: "py-smoke" }],
			edges: [],
		});
		assert.ok(codes(validateWorkflowSpec(w)).includes("untrusted_runtime"));
		assert.equal(validateWorkflowSpec(w, new Map(), { allowedRuntimes: ["python3"] }).ok, true);

		const badAgent = proposerAdapter({ inputs: {}, outputs: {}, replayPolicy: "idempotent_only" as unknown as AgentAdapterSpec["replayPolicy"] });
		const w2 = wf({
			id: "agent-replay",
			adapters: { proposer: badAgent },
			nodes: [{ id: "p", kind: "agent", impl: "adapter", adapter: "proposer", readOnly: true }],
			edges: [],
		});
		assert.ok(codes(validateWorkflowSpec(w2)).includes("unsafe_replay_policy"));
	});

	test("rejects adapter ports mismatching node ports and rejectExitCodes without VerdictRef", () => {
		const w1 = wf({
			id: "port-mm",
			adapters: { smoke: smokeAdapter({ inputs: { p: "SpecRef" }, outputs: { v: "VerdictRef" } }) },
			inputs: { p: "SpecRef" },
			outputs: { v: "VerdictRef" },
			nodes: [{ id: "g", kind: "gate", via: "cmd", adapter: "smoke", inputs: { wrong: "SpecRef" }, outputs: { v: "VerdictRef" } }],
			edges: [["$in.p", "g.wrong"], ["g.v", "$out.v"]],
		});
		assert.ok(codes(validateWorkflowSpec(w1)).includes("adapter_port_mismatch"));

		const w2 = wf({
			id: "reject-no-verdict",
			adapters: { smoke: smokeAdapter({ inputs: {}, outputs: {}, rejectExitCodes: [2] }) },
			nodes: [{ id: "g", kind: "gate", via: "cmd", adapter: "smoke" }],
			edges: [],
		});
		assert.ok(codes(validateWorkflowSpec(w2)).includes("invalid_adapter"));
	});

	test("rejects adapter reachability from branch_build (direct and transitive)", () => {
		const direct = wf({
			id: "bb-direct",
			isolation: "branch_build",
			adapters: { smoke: smokeAdapter({ inputs: {}, outputs: {} }) },
			nodes: [{ id: "g", kind: "gate", via: "cmd", adapter: "smoke" }],
			edges: [],
		});
		assert.ok(codes(validateWorkflowSpec(direct)).includes("isolation_adapter_forbidden"));

		const child = pilotSubgraph();
		const indirect = wf({
			id: "bb-indirect",
			isolation: "branch_build",
			inputs: { spec: "SpecRef" },
			nodes: [{ id: "l", kind: "loop", over: "once", subgraph: "propose-and-smoke", inputs: { spec: "SpecRef" } }],
			edges: [["$in.spec", "l.spec"]],
		});
		assert.ok(codes(validateWorkflowSpec(indirect, new Map([["propose-and-smoke", child]]))).includes("isolation_adapter_forbidden"));
	});

	test("read_research rejects agent adapter with readOnly omitted or false", () => {
		for (const readOnly of [undefined, false]) {
			const w = wf({
				id: "ro",
				adapters: { proposer: proposerAdapter({ inputs: {}, outputs: {} }) },
				nodes: [{ id: "p", kind: "agent", impl: "adapter", adapter: "proposer", ...(readOnly === undefined ? {} : { readOnly }) }],
				edges: [],
			});
			assert.ok(codes(validateWorkflowSpec(w)).includes("isolation_write_agent"));
		}
		const badAdapter = wf({
			id: "ro-adapter",
			adapters: { proposer: proposerAdapter({ inputs: {}, outputs: {}, readOnly: false as unknown as true }) },
			nodes: [{ id: "p", kind: "agent", impl: "adapter", adapter: "proposer", readOnly: true }],
			edges: [],
		});
		assert.ok(codes(validateWorkflowSpec(badAdapter)).includes("isolation_write_agent"));
	});
});

// ---------------------------------------------------------------------------------------
describe("E5-01 validator: bounded x-* artifacts and edge conditions", () => {
	test("rejects undeclared x-* kind, unbounded maxBytes, oversized maxBytes, and mismatched x-* edges", () => {
		const undeclared = wf({
			id: "u",
			inputs: { a: "x-foo" as ArtifactKind },
			outputs: { a: "x-foo" as ArtifactKind },
			nodes: [],
			edges: [["$in.a", "$out.a"]],
		});
		assert.ok(codes(validateWorkflowSpec(undeclared)).includes("undeclared_artifact_kind"));

		for (const maxBytes of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, MAX_ARTIFACT_BYTES_LIMIT + 1]) {
			const unbounded = wf({
				id: "ub",
				artifacts: { "x-foo": { maxBytes } },
				inputs: { a: "x-foo" as ArtifactKind },
				outputs: { a: "x-foo" as ArtifactKind },
				nodes: [],
				edges: [["$in.a", "$out.a"]],
			});
			assert.ok(codes(validateWorkflowSpec(unbounded)).includes("unbounded_artifact_size"), `maxBytes=${maxBytes}`);
		}

		const mismatch = wf({
			id: "mm",
			artifacts: {
				"x-a": { maxBytes: 100 },
				"x-b": { maxBytes: 100 },
			},
			inputs: { a: "x-a" as ArtifactKind },
			outputs: { b: "x-b" as ArtifactKind },
			nodes: [],
			edges: [["$in.a", "$out.b"]],
		});
		assert.ok(codes(validateWorkflowSpec(mismatch)).includes("port_type_mismatch"));
	});

	test("rejects edge conditions on non-VerdictRef ports, unknown edge options, and conditional $out edges", () => {
		const w1 = wf({
			id: "cond-non-verdict",
			inputs: { s: "SpecRef" },
			nodes: [{ id: "a", kind: "agent", impl: "recon", inputs: { s: "SpecRef" } }],
			edges: [["$in.s", "a.s", { when: "verdict_pass" }]],
		});
		assert.ok(codes(validateWorkflowSpec(w1)).includes("invalid_edge_condition"));

		const w2 = wf({
			id: "cond-out",
			inputs: { v: "VerdictRef" },
			outputs: { v: "VerdictRef" },
			nodes: [],
			edges: [["$in.v", "$out.v", { when: "verdict_pass" }]],
		});
		assert.ok(codes(validateWorkflowSpec(w2)).includes("invalid_edge_options"));

		const w3 = wf({
			id: "unknown-opt",
			inputs: { v: "VerdictRef" },
			outputs: { v: "VerdictRef" },
			nodes: [],
			edges: [["$in.v", "$out.v", { sneaky: true } as never]],
		});
		assert.ok(codes(validateWorkflowSpec(w3)).includes("invalid_edge_options"));
	});
});

// ---------------------------------------------------------------------------------------
describe("E5-01 validator: bounded repeat loops, carry, limits and expansion", () => {
	const refineSub = (id = "refine"): SubGraphSpec =>
		sub({
			id,
			artifacts: { "x-draft": { maxBytes: 4096 } },
			inputs: { spec: "SpecRef", draft: "x-draft" },
			outputs: { next: "x-draft", verdict: "VerdictRef" },
			nodes: [{ id: "step", kind: "agent", impl: "recon", readOnly: true, inputs: { spec: "SpecRef", draft: "x-draft" }, outputs: { next: "x-draft", verdict: "VerdictRef" } }],
			edges: [
				["$in.spec", "step.spec"],
				["$in.draft", "step.draft"],
				["step.next", "$out.next"],
				["step.verdict", "$out.verdict"],
			],
		});

	test("accepts valid repeat loop with carry, initialInputs, untilVerdict, finalOutputs and cap <= 8", () => {
		const rsub = refineSub();
		const w = wf({
			id: "rep-ok",
			artifacts: { "x-draft": { maxBytes: 4096 } },
			inputs: { spec: "SpecRef", seed: "x-draft" },
			outputs: { finalDraft: "x-draft", finalVerdict: "VerdictRef" },
			nodes: [
				{
					id: "refineLoop",
					kind: "loop",
					over: "repeat",
					subgraph: "refine",
					inputs: { spec: "SpecRef", seed: "x-draft" },
					outputs: { finalDraft: "x-draft", finalVerdict: "VerdictRef" },
					repeat: {
						maxIterations: 8,
						untilVerdict: "verdict",
						carry: { draft: "next" },
						initialInputs: { spec: "spec", seed: "draft" },
						finalOutputs: { next: "finalDraft", verdict: "finalVerdict" },
					},
				},
			],
			edges: [
				["$in.spec", "refineLoop.spec"],
				["$in.seed", "refineLoop.seed"],
				["refineLoop.finalDraft", "$out.finalDraft"],
				["refineLoop.finalVerdict", "$out.finalVerdict"],
			],
		});
		const res = validateWorkflowSpec(w, new Map([["refine", rsub]]));
		assert.equal(res.ok, true, JSON.stringify(res.issues));
	});

	test("rejects repeat maxIterations > 8, 0, negative, float, missing repeat, bad carry, bad untilVerdict", () => {
		const rsub = refineSub();
		const reg = new Map([["refine", rsub]]);
		for (const maxIterations of [0, -1, 9, 100, 2.5, Number.NaN]) {
			const w = wf({
				id: "rep-cap",
				artifacts: { "x-draft": { maxBytes: 4096 } },
				inputs: { spec: "SpecRef", draft: "x-draft" },
				outputs: { next: "x-draft", verdict: "VerdictRef" },
				nodes: [{
					id: "l",
					kind: "loop",
					over: "repeat",
					subgraph: "refine",
					inputs: { spec: "SpecRef", draft: "x-draft" },
					outputs: { next: "x-draft", verdict: "VerdictRef" },
					repeat: { maxIterations, untilVerdict: "verdict", carry: { draft: "next" } },
				}],
				edges: [["$in.spec", "l.spec"], ["$in.draft", "l.draft"], ["l.next", "$out.next"], ["l.verdict", "$out.verdict"]],
			});
			assert.ok(codes(validateWorkflowSpec(w, reg)).includes("unsafe_limit"), `maxIterations=${maxIterations}`);
		}

		// Missing repeat config
		const noRepeat = wf({
			id: "rep-missing",
			nodes: [{ id: "l", kind: "loop", over: "repeat", subgraph: "refine" }],
			edges: [],
		});
		assert.ok(codes(validateWorkflowSpec(noRepeat, reg)).includes("invalid_repeat_config"));

		// Carry type mismatch
		const badCarry = wf({
			id: "rep-carry",
			artifacts: { "x-draft": { maxBytes: 4096 } },
			inputs: { spec: "SpecRef", draft: "x-draft" },
			nodes: [{
				id: "l",
				kind: "loop",
				over: "repeat",
				subgraph: "refine",
				inputs: { spec: "SpecRef", draft: "x-draft" },
				repeat: { maxIterations: 3, untilVerdict: "verdict", carry: { spec: "next" } },
			}],
			edges: [["$in.spec", "l.spec"], ["$in.draft", "l.draft"]],
		});
		assert.ok(codes(validateWorkflowSpec(badCarry, reg)).includes("repeat_port_mismatch"));

		// untilVerdict not VerdictRef
		const badUntil = wf({
			id: "rep-until",
			artifacts: { "x-draft": { maxBytes: 4096 } },
			inputs: { spec: "SpecRef", draft: "x-draft" },
			nodes: [{
				id: "l",
				kind: "loop",
				over: "repeat",
				subgraph: "refine",
				inputs: { spec: "SpecRef", draft: "x-draft" },
				repeat: { maxIterations: 3, untilVerdict: "next", carry: { draft: "next" } },
			}],
			edges: [["$in.spec", "l.spec"], ["$in.draft", "l.draft"]],
		});
		assert.ok(codes(validateWorkflowSpec(badUntil, reg)).includes("invalid_repeat_until"));
	});

	test("rejects exponential nested repeat expansion and excessive depth", () => {
		const leaf = sub({
			id: "leaf",
			inputs: { v: "VerdictRef" },
			outputs: { v: "VerdictRef" },
			nodes: [
				{ id: "a", kind: "gate", via: "cmd", inputs: { v: "VerdictRef" }, outputs: { v: "VerdictRef" } },
				{ id: "b", kind: "gate", via: "cmd", inputs: { v: "VerdictRef" }, outputs: { v: "VerdictRef" } },
			],
			edges: [["$in.v", "a.v"], ["a.v", "b.v"], ["b.v", "$out.v"]],
		});
		const inner = sub({
			id: "inner",
			inputs: { v: "VerdictRef" },
			outputs: { v: "VerdictRef" },
			nodes: [{
				id: "l2",
				kind: "loop",
				over: "repeat",
				subgraph: "leaf",
				inputs: { v: "VerdictRef" },
				outputs: { v: "VerdictRef" },
				repeat: { maxIterations: 8, untilVerdict: "v", carry: { v: "v" } },
			}],
			edges: [["$in.v", "l2.v"], ["l2.v", "$out.v"]],
		});
		const outer = wf({
			id: "outer",
			inputs: { v: "VerdictRef" },
			outputs: { v: "VerdictRef" },
			nodes: [{
				id: "l1",
				kind: "loop",
				over: "repeat",
				subgraph: "inner",
				inputs: { v: "VerdictRef" },
				outputs: { v: "VerdictRef" },
				repeat: { maxIterations: 8, untilVerdict: "v", carry: { v: "v" } },
			}],
			edges: [["$in.v", "l1.v"], ["l1.v", "$out.v"]],
		});
		const reg = new Map([["leaf", leaf], ["inner", inner]]);
		const r = validateWorkflowSpec(outer, reg);
		assert.ok(codes(r).includes("expansion_limit_exceeded"));

		// Excessive maxTotalExpansions declared in spec is rejected as unsafe_limit
		const unsafe = { ...outer, limits: { maxTotalExpansions: MAX_TOTAL_EXPANSIONS_LIMIT + 1 } };
		assert.ok(codes(validateWorkflowSpec(unsafe, reg)).includes("unsafe_limit"));

		// Excessive depth
		const deepNodes = new Map<string, SubGraphSpec>();
		for (let i = 0; i <= DEFAULT_MAX_DEPTH + 1; i++) {
			deepNodes.set(
				`d${i}`,
				sub({
					id: `d${i}`,
					nodes: i === 0 ? [] : [{ id: "next", kind: "loop", over: "once", subgraph: `d${i - 1}` }],
					edges: [],
				}),
			);
		}
		const deepWf = wf({
			id: "deep-wf",
			nodes: [{ id: "start", kind: "loop", over: "once", subgraph: `d${DEFAULT_MAX_DEPTH + 1}` }],
			edges: [],
		});
		assert.ok(codes(validateWorkflowSpec(deepWf, deepNodes)).includes("depth_limit_exceeded"));
	});

	test("counts diamond DAG reuse accurately, rejects conflicting concurrency limits, empty carry and invalid untrusted JSON", () => {
		const leaf = sub({
			id: "shared-leaf",
			nodes: [
				{ id: "n1", kind: "gate", via: "cmd" },
				{ id: "n2", kind: "gate", via: "cmd" },
			],
			edges: [],
		});
		const diamond = wf({
			id: "diamond",
			nodes: [
				{ id: "l1", kind: "loop", over: "once", subgraph: "shared-leaf" },
				{ id: "l2", kind: "loop", over: "once", subgraph: "shared-leaf" },
			],
			edges: [],
		});
		const exp = computeWorkflowExpansion(diamond, new Map([["shared-leaf", leaf]]));
		assert.equal(exp.ok, true);
		if (exp.ok) assert.equal(exp.totalExpansions, 6); // (1 + 2) + (1 + 2)

		const badConc = wf({ id: "bad-conc", maxConcurrency: 2, limits: { maxConcurrency: 3 }, nodes: [], edges: [] });
		assert.ok(codes(validateWorkflowSpec(badConc)).includes("unsafe_limit"));
		assert.ok(codes(validateWorkflowSpec(wf({ id: "huge-conc", maxConcurrency: MAX_CONCURRENCY_LIMIT + 1, nodes: [], edges: [] }))).includes("unsafe_limit"));

		const emptyCarry = wf({
			id: "empty-carry",
			nodes: [{
				id: "l",
				kind: "loop",
				over: "repeat",
				subgraph: "refine",
				repeat: { maxIterations: 2, untilVerdict: "v", carry: {} },
			}],
			edges: [],
		});
		assert.ok(codes(validateWorkflowSpec(emptyCarry, new Map([["refine", refineSub()]]))).includes("invalid_repeat_config"));

		const nulArg = wf({
			id: "nul-arg",
			adapters: { smoke: smokeAdapter({ inputs: {}, outputs: {}, args: ["--bad\0arg"], rejectExitCodes: undefined }) },
			nodes: [{ id: "g", kind: "gate", via: "cmd", adapter: "smoke" }],
			edges: [],
		});
		assert.ok(codes(validateWorkflowSpec(nulArg)).includes("invalid_adapter"));

		const untrustedJson = JSON.parse('{"version":1,"id":"u","label":"u","isolation":"read_research","inputs":{},"outputs":{},"nodes":[],"edges":[["$in.a","$out.a",{},"extra"]],"artifacts":null,"adapters":[]}') as WorkflowSpec;
		const ur = validateWorkflowSpec(untrustedJson);
		assert.equal(ur.ok, false);
		for (const c of ["invalid_edge", "invalid_artifacts", "invalid_adapter"]) {
			assert.ok(codes(ur).includes(c), `expected ${c} in ${JSON.stringify(codes(ur))}`);
		}
	});

	test("type-level contract compilation smoke test for dependent tickets (E5-02..E5-07)", () => {
		const replay: ReplayPolicy = "never";
		const identity: AttemptIdentity = {
			flowId: "f",
			nodeKey: "n",
			attemptNumber: 1,
			attemptId: "f:n:1",
			inputDigest: sha256Hex("in"),
			bundleSha256: sha256Hex("bundle"),
			policySha256: sha256Hex("policy"),
		};
		const attempt: AttemptRecord = {
			identity,
			replayPolicy: replay,
			status: "uncertain",
			effectUncertain: true,
		};
		const skipped: BranchInputOutcome = {
			state: "skipped",
			port: "verified",
			source: "verifyA.verdict",
			reason: "verdict_reject",
		};
		const present: BranchInputOutcome = {
			state: "present",
			port: "smoke",
			source: "branchA.verdict",
			handle: { kind: "VerdictRef", id: "v1", sha256: sha256Hex("v1") } satisfies ArtifactHandle,
		};
		const manifest: ExecutionBundleManifest = {
			version: 1,
			repoId: "repo-1",
			commitSha: "a".repeat(40),
			workflowId: "pilot",
			workflowSha256: sha256Hex("wf"),
			isolation: "read_research",
			specs: [],
			adapters: [],
			files: [],
			policySha256: sha256Hex("policy"),
			effectiveLimits: { maxConcurrency: 1, maxTotalExpansions: 64, maxDepth: 8, maxStdioBytes: 1024 },
			bundleSha256: sha256Hex("bundle"),
		};
		const receipt: ApprovalReceipt = {
			version: 1,
			receiptId: "r-1",
			repoId: manifest.repoId,
			commitSha: manifest.commitSha,
			workflowId: manifest.workflowId,
			workflowSha256: manifest.workflowSha256,
			bundleSha256: manifest.bundleSha256,
			policySha256: manifest.policySha256,
			approvedBy: "human",
			approvedAt: "2026-12-19T00:00:00.000Z",
			digest: sha256Hex("receipt"),
		};
		const policy: WorkflowLocalPolicy = {
			version: 1,
			allowNodeRuntime: true,
			runtimes: {},
			roles: {},
			resources: { verifier: 1 },
			limits: {
				maxConcurrency: 2,
				maxTotalExpansions: 64,
				maxDepth: 8,
				maxArtifactBytes: 1_000_000,
				maxPromptBytes: 100_000,
				maxAdapterTimeoutMs: 60_000,
				maxStdioBytes: 1_000_000,
			},
		};
		const lease: ResourceSlotLeaseInfo = {
			leaseId: "l-1",
			repoId: "repo-1",
			resourceName: "verifier",
			slotIndex: 0,
			capacity: 1,
			flowId: "f",
			attemptId: identity.attemptId,
			ownerPid: 123,
			ownerHost: "localhost",
			acquiredAt: "2026-12-19T00:00:00.000Z",
		};
		const ac = new AbortController();
		const cancel: WorkflowCancellationHandle = {
			signal: ac.signal,
			state: () => ({ cancelled: ac.signal.aborted }),
			requestCancel: () => ac.abort(),
		};
		assert.equal(attempt.effectUncertain, true);
		assert.equal(skipped.state, "skipped");
		assert.equal(present.state, "present");
		assert.equal(receipt.approvedBy, "human");
		assert.equal(policy.resources.verifier, 1);
		assert.equal(lease.slotIndex, 0);
		assert.equal(cancel.state().cancelled, false);
		cancel.requestCancel("operator_cancelled");
		assert.equal(cancel.state().cancelled, true);
	});
});

// ---------------------------------------------------------------------------------------
describe("E5-01 hardening regressions (notes 1-7)", () => {
	const vRef = (id: string): ArtifactHandle => ({ kind: "VerdictRef", id, sha256: sha256Hex(id) });

	test("note 1: branch_build rejects conditional/skip edges (direct and nested) even with capability flag", () => {
		const opts: Array<Record<string, unknown>> = [
			{ when: "verdict_pass" },
			{ when: "verdict_reject" },
			{ onSkipped: "pass_outcome" },
			{ onSkipped: "skip" },
		];
		for (const edgeOpt of opts) {
			const direct = wf({
				id: "bb-cond",
				isolation: "branch_build",
				inputs: { v: "VerdictRef" },
				nodes: [{ id: "g", kind: "gate", via: "cmd", inputs: { v: "VerdictRef" } }],
				edges: [["$in.v", "g.v", edgeOpt as never]],
			});
			assert.equal(validateWorkflowSpec(direct).ok, false, `direct without flag: ${JSON.stringify(edgeOpt)}`);
			assert.equal(
				validateWorkflowSpec(direct, undefined, { allowConditionalEdges: true }).ok,
				false,
				`direct with flag: ${JSON.stringify(edgeOpt)}`,
			);

			const nestedChild = sub({
				id: "nested-cond",
				inputs: { v: "VerdictRef" },
				outputs: { v: "VerdictRef" },
				nodes: [
					{ id: "g1", kind: "gate", via: "cmd", inputs: { v: "VerdictRef" }, outputs: { v: "VerdictRef" } },
					{ id: "g2", kind: "gate", via: "cmd", inputs: { v: "VerdictRef" }, outputs: { v: "VerdictRef" } },
				],
				edges: [["$in.v", "g1.v"], ["g1.v", "g2.v", edgeOpt as never], ["g2.v", "$out.v"]],
			});
			const nestedParent = wf({
				id: "bb-nested-cond",
				isolation: "branch_build",
				inputs: { v: "VerdictRef" },
				outputs: { v: "VerdictRef" },
				nodes: [{ id: "l", kind: "loop", over: "once", subgraph: "nested-cond", inputs: { v: "VerdictRef" }, outputs: { v: "VerdictRef" } }],
				edges: [["$in.v", "l.v"], ["l.v", "$out.v"]],
			});
			const reg = new Map([["nested-cond", nestedChild]]);
			assert.equal(validateWorkflowSpec(nestedParent, reg).ok, false, `nested without flag: ${JSON.stringify(edgeOpt)}`);
			assert.equal(
				validateWorkflowSpec(nestedParent, reg, { allowConditionalEdges: true }).ok,
				false,
				`nested with flag: ${JSON.stringify(edgeOpt)}`,
			);
		}
	});

	test("note 1: callers without E5 capability (including unchanged GraphExecutor) reject conditional/skip edges", async () => {
		const condRead = wf({
			id: "rr-cond-exec",
			isolation: "read_research",
			inputs: { v: "VerdictRef" },
			outputs: { v: "VerdictRef" },
			nodes: [
				{ id: "a", kind: "gate", via: "cmd", inputs: { v: "VerdictRef" }, outputs: { v: "VerdictRef" } },
				{ id: "b", kind: "gate", via: "cmd", inputs: { v: "VerdictRef" }, outputs: { v: "VerdictRef" } },
			],
			edges: [["$in.v", "a.v"], ["a.v", "b.v", { when: "verdict_pass" }], ["b.v", "$out.v"]],
		});
		const condBranch = wf({
			id: "bb-cond-exec",
			isolation: "branch_build",
			inputs: { v: "VerdictRef" },
			outputs: { v: "VerdictRef" },
			nodes: [
				{ id: "a", kind: "gate", via: "cmd", inputs: { v: "VerdictRef" }, outputs: { v: "VerdictRef" } },
				{ id: "b", kind: "gate", via: "cmd", inputs: { v: "VerdictRef" }, outputs: { v: "VerdictRef" } },
			],
			edges: [["$in.v", "a.v"], ["a.v", "b.v", { when: "verdict_pass" }], ["b.v", "$out.v"]],
		});
		assert.equal(validateWorkflowSpec(condRead).ok, false);
		assert.equal(validateWorkflowSpec(condRead, undefined, { allowConditionalEdges: true }).ok, true);
		assert.equal(validateWorkflowSpec(condBranch, undefined, { allowConditionalEdges: true }).ok, false);

		const condReadNestedChild = sub({
			id: "rr-nested-cond",
			inputs: { v: "VerdictRef" },
			outputs: { v: "VerdictRef" },
			nodes: [
				{ id: "a", kind: "gate", via: "cmd", inputs: { v: "VerdictRef" }, outputs: { v: "VerdictRef" } },
				{ id: "b", kind: "gate", via: "cmd", inputs: { v: "VerdictRef" }, outputs: { v: "VerdictRef" } },
			],
			edges: [["$in.v", "a.v"], ["a.v", "b.v", { onSkipped: "pass_outcome" }], ["b.v", "$out.v"]],
		});
		const condReadNested = wf({
			id: "rr-nested-cond-exec",
			isolation: "read_research",
			inputs: { v: "VerdictRef" },
			outputs: { v: "VerdictRef" },
			nodes: [{ id: "l", kind: "loop", over: "once", subgraph: "rr-nested-cond", inputs: { v: "VerdictRef" }, outputs: { v: "VerdictRef" } }],
			edges: [["$in.v", "l.v"], ["l.v", "$out.v"]],
		});
		const nestedReg = new Map([["rr-nested-cond", condReadNestedChild]]);
		assert.equal(validateWorkflowSpec(condReadNested, nestedReg).ok, false);
		assert.equal(validateWorkflowSpec(condReadNested, nestedReg, { allowConditionalEdges: true }).ok, true);

		for (const [spec, subgraphs] of [
			[condRead, new Map<string, SubGraphSpec>()],
			[condBranch, new Map<string, SubGraphSpec>()],
			[condReadNested, nestedReg],
		] as const) {
			const calls: string[] = [];
			const executor = new GraphExecutor({
				workflow: spec,
				handlers: {
					gate: async (node) => {
						calls.push(node.id);
						return { status: "done", outputs: { v: vRef(`out-${node.id}`) } };
					},
				},
			});
			const cp = createFlowCheckpoint(`flow-${spec.id}`, spec);
			const run = await executor.run(
				{ flowId: cp.flowId, isolation: spec.isolation, checkpoint: cp, subgraphs, isSpecApproved: () => true },
				{ v: vRef("in-v") },
			);
			assert.equal(run.status, "failed", `${spec.id} must fail closed in legacy GraphExecutor`);
			assert.match(run.error ?? "", /graph_invalid/);
			assert.deepEqual(calls, [], `${spec.id} must not execute any node handler`);
		}
	});

	test("note 2: validateWorkflowSpec validates reachable subgraphs transitively, catches nested repeat=1000 and diamond blowup", () => {
		const badGrandchild = sub({
			id: "bad-leaf",
			inputs: { v: "VerdictRef" },
			outputs: { v: "VerdictRef" },
			nodes: [{ id: "g", kind: "gate", via: "cmd", inputs: { v: "VerdictRef" }, outputs: { v: "VerdictRef" } }],
			edges: [["$in.v", "g.v"], ["g.v", "$out.v"]],
		});
		const badChild = sub({
			id: "bad-mid",
			inputs: { v: "VerdictRef" },
			outputs: { v: "VerdictRef" },
			nodes: [{
				id: "rep",
				kind: "loop",
				over: "repeat",
				subgraph: "bad-leaf",
				inputs: { v: "VerdictRef" },
				outputs: { v: "VerdictRef" },
				repeat: { maxIterations: 1000, untilVerdict: "v", carry: { v: "v" } },
			}],
			edges: [["$in.v", "rep.v"], ["rep.v", "$out.v"]],
		});
		const parent = wf({
			id: "parent-nested-bad",
			inputs: { v: "VerdictRef" },
			outputs: { v: "VerdictRef" },
			nodes: [{ id: "m", kind: "loop", over: "once", subgraph: "bad-mid", inputs: { v: "VerdictRef" }, outputs: { v: "VerdictRef" } }],
			edges: [["$in.v", "m.v"], ["m.v", "$out.v"]],
		});
		const res = validateWorkflowSpec(parent, new Map([["bad-mid", badChild], ["bad-leaf", badGrandchild]]));
		assert.equal(res.ok, false);
		assert.ok(codes(res).includes("unsafe_limit"), `expected unsafe_limit in ${JSON.stringify(res.issues)}`);

		// Shared/diamond DAG: each child fits under limit=10, parent aggregate exceeds 10.
		const shared = sub({
			id: "shared-cost",
			limits: { maxTotalExpansions: 10 },
			nodes: Array.from({ length: 6 }, (_, i) => ({ id: `n${i}`, kind: "gate" as const, via: "cmd" as const })),
			edges: [],
		});
		const diamondParent = wf({
			id: "diamond-over",
			limits: { maxTotalExpansions: 10 },
			nodes: [
				{ id: "a", kind: "loop", over: "once", subgraph: "shared-cost" },
				{ id: "b", kind: "loop", over: "once", subgraph: "shared-cost" },
			],
			edges: [],
		});
		const dRes = validateWorkflowSpec(diamondParent, new Map([["shared-cost", shared]]));
		assert.equal(dRes.ok, false);
		assert.ok(codes(dRes).includes("expansion_limit_exceeded"));

		// Deep diamond chain must stay fast (no exponential traversal).
		const chainMap = new Map<string, SubGraphSpec>();
		chainMap.set("c0", sub({ id: "c0", nodes: [{ id: "g", kind: "gate", via: "cmd" }], edges: [] }));
		for (let i = 1; i <= 20; i++) {
			chainMap.set(`c${i}`, sub({
				id: `c${i}`,
				nodes: [
					{ id: "left", kind: "loop", over: "once", subgraph: `c${i - 1}` },
					{ id: "right", kind: "loop", over: "once", subgraph: `c${i - 1}` },
				],
				edges: [],
			}));
		}
		const expChain = wf({
			id: "exp-diamond",
			nodes: [{ id: "root", kind: "loop", over: "once", subgraph: "c20" }],
			edges: [],
		});
		const chainRes = validateWorkflowSpec(expChain, chainMap);
		assert.equal(chainRes.ok, false);
		assert.ok(
			codes(chainRes).includes("depth_limit_exceeded") || codes(chainRes).includes("expansion_limit_exceeded"),
			`got ${JSON.stringify(codes(chainRes))}`,
		);

		// Valid diamond DAG within aggregate budget passes.
		const smallShared = sub({
			id: "small-shared",
			nodes: [{ id: "g", kind: "gate", via: "cmd" }],
			edges: [],
		});
		const validDiamond = wf({
			id: "valid-diamond",
			limits: { maxTotalExpansions: 4 },
			nodes: [
				{ id: "a", kind: "loop", over: "once", subgraph: "small-shared" },
				{ id: "b", kind: "loop", over: "once", subgraph: "small-shared" },
			],
			edges: [],
		});
		assert.equal(validateWorkflowSpec(validDiamond, new Map([["small-shared", smallShared]])).ok, true);

		// Mis-keyed cycle terminates cleanly and fails closed.
		const misKeyedA = sub({ id: "actual-a", nodes: [{ id: "l", kind: "loop", over: "once", subgraph: "key-b" }], edges: [] });
		const misKeyedB = sub({ id: "actual-b", nodes: [{ id: "l", kind: "loop", over: "once", subgraph: "key-a" }], edges: [] });
		const misKeyedWf = wf({ id: "mis-keyed-wf", nodes: [{ id: "s", kind: "loop", over: "once", subgraph: "key-a" }], edges: [] });
		const mkRes = validateWorkflowSpec(misKeyedWf, new Map([["key-a", misKeyedA], ["key-b", misKeyedB]]));
		assert.equal(mkRes.ok, false);
		assert.ok(
			codes(mkRes).includes("subgraph_recursion") || codes(mkRes).includes("subgraph_id_mismatch"),
			`got ${JSON.stringify(codes(mkRes))}`,
		);
	});

	test("note 3: external-registry adapters are validated only where referenced; ambiguity/unknown still fail", () => {
		const child = pilotSubgraph(); // declares x-proposal only, does not reference verifier/reporter
		const ext = new Map<string, AdapterSpec>([
			["verifier", verifyAdapter()], // requires x-metrics
			["reporter", reportAdapter()], // requires x-metrics and x-report
		]);
		const childRes = validateSubGraphSpec(child, undefined, { adapters: ext });
		assert.equal(childRes.ok, true, JSON.stringify(childRes.issues));

		const parent = { ...pilotWorkflow(), adapters: undefined };
		const parentRes = validateWorkflowSpec(parent, new Map([["propose-and-smoke", child]]), {
			adapters: ext,
			allowConditionalEdges: true,
		});
		assert.equal(parentRes.ok, true, JSON.stringify(parentRes.issues));

		// Referencing an external adapter without declaring its x-* type must still fail.
		const missingDecl = wf({
			id: "ext-missing-x",
			inputs: { proposal: "x-proposal" as ArtifactKind, smoke: "VerdictRef" },
			outputs: { verdict: "VerdictRef", metrics: "x-metrics" as ArtifactKind },
			artifacts: { "x-proposal": { maxBytes: 512_000 } }, // missing x-metrics!
			nodes: [{
				id: "v",
				kind: "gate",
				via: "cmd",
				adapter: "verifier",
				inputs: { proposal: "x-proposal" as ArtifactKind, smoke: "VerdictRef" },
				outputs: { verdict: "VerdictRef", metrics: "x-metrics" as ArtifactKind },
			}],
			edges: [
				["$in.proposal", "v.proposal"],
				["$in.smoke", "v.smoke"],
				["v.verdict", "$out.verdict"],
				["v.metrics", "$out.metrics"],
			],
		});
		assert.ok(codes(validateWorkflowSpec(missingDecl, undefined, { adapters: ext })).includes("undeclared_artifact_kind"));

		// Ambiguity protection kept even when not referenced.
		const ambigChild = { ...child, adapters: { verifier: verifyAdapter() } };
		assert.ok(codes(validateSubGraphSpec(ambigChild, undefined, { adapters: ext })).includes("ambiguous_adapter"));

		// Unknown adapter protection kept.
		const unk = wf({ id: "unk", nodes: [{ id: "g", kind: "gate", via: "cmd", adapter: "nope" }], edges: [] });
		assert.ok(codes(validateWorkflowSpec(unk, undefined, { adapters: ext })).includes("unknown_adapter"));
	});

	test("note 4: x-* artifact type limits must match across reachable graphs", () => {
		const child10 = sub({
			id: "child-blob",
			artifacts: { "x-blob": { maxBytes: 10, format: "binary" } },
			inputs: { b: "x-blob" as ArtifactKind },
			outputs: { b: "x-blob" as ArtifactKind },
			nodes: [],
			edges: [["$in.b", "$out.b"]],
		});
		const parent64M = wf({
			id: "parent-blob",
			artifacts: { "x-blob": { maxBytes: MAX_ARTIFACT_BYTES_LIMIT, format: "binary" } },
			inputs: { b: "x-blob" as ArtifactKind },
			outputs: { b: "x-blob" as ArtifactKind },
			nodes: [{ id: "l", kind: "loop", over: "once", subgraph: "child-blob", inputs: { b: "x-blob" as ArtifactKind }, outputs: { b: "x-blob" as ArtifactKind } }],
			edges: [["$in.b", "l.b"], ["l.b", "$out.b"]],
		});
		const conflict = validateWorkflowSpec(parent64M, new Map([["child-blob", child10]]));
		assert.equal(conflict.ok, false);
		assert.ok(codes(conflict).includes("conflicting_artifact_spec"), `got ${JSON.stringify(conflict.issues)}`);

		const childFormatMismatch = sub({
			id: "child-fmt",
			artifacts: { "x-blob": { maxBytes: 10, format: "json" } },
			inputs: { b: "x-blob" as ArtifactKind },
			outputs: { b: "x-blob" as ArtifactKind },
			nodes: [],
			edges: [["$in.b", "$out.b"]],
		});
		const parentFormatMismatch = wf({
			id: "parent-fmt",
			artifacts: { "x-blob": { maxBytes: 10, format: "binary" } },
			inputs: { b: "x-blob" as ArtifactKind },
			outputs: { b: "x-blob" as ArtifactKind },
			nodes: [{ id: "l", kind: "loop", over: "once", subgraph: "child-fmt", inputs: { b: "x-blob" as ArtifactKind }, outputs: { b: "x-blob" as ArtifactKind } }],
			edges: [["$in.b", "l.b"], ["l.b", "$out.b"]],
		});
		assert.ok(codes(validateWorkflowSpec(parentFormatMismatch, new Map([["child-fmt", childFormatMismatch]]))).includes("conflicting_artifact_spec"));

		const parentMatch = { ...parent64M, artifacts: { "x-blob": { maxBytes: 10, format: "binary" as const, description: "different prose allowed" } } };
		assert.equal(validateWorkflowSpec(parentMatch, new Map([["child-blob", child10]])).ok, true);
	});

	test("note 5: malformed trusted validation options fail closed while omitted defaults work", () => {
		const simple = wf({ id: "opt-ok", maxConcurrency: 2, nodes: [], edges: [] });
		assert.equal(validateWorkflowSpec(simple).ok, true);
		assert.equal(validateWorkflowSpec(simple, undefined, {}).ok, true);
		assert.equal(validateWorkflowSpec(simple, undefined, { maxConcurrencyLimit: undefined }).ok, true);
		assert.equal(validateWorkflowSpec(simple, undefined, { maxConcurrencyLimit: 2 }).ok, true);
		assert.equal(validateWorkflowSpec(simple, undefined, { maxConcurrencyLimit: 1 }).ok, false);

		for (const badOpts of [
			{ maxConcurrencyLimit: 0 },
			{ maxConcurrencyLimit: -1 },
			{ maxConcurrencyLimit: 1.5 },
			{ maxConcurrencyLimit: Number.NaN },
			{ maxConcurrencyLimit: Number.POSITIVE_INFINITY },
			{ maxConcurrencyLimit: MAX_CONCURRENCY_LIMIT + 1 },
			{ maxConcurrencyLimit: "4" as unknown as number },
			{ maxTotalExpansionsLimit: 0 },
			{ maxDepthLimit: 0 },
			{ maxArtifactBytesLimit: 0 },
			{ maxAdapterTimeoutMs: 0 },
			{ maxPromptBytesLimit: 0 },
			{ allowedRuntimes: "python3" as unknown as string[] },
			{ allowedRuntimes: ["bad runtime"] },
			{ allowConditionalEdges: "yes" as unknown as boolean },
			{ adapters: {} as unknown as ReadonlyMap<string, AdapterSpec> },
			null as unknown as Record<string, never>,
		]) {
			const r = validateWorkflowSpec(simple, undefined, badOpts);
			assert.equal(r.ok, false, `expected fail closed for ${JSON.stringify(badOpts)}`);
		}
	});

	test("note 6: legacy flat graphs >64 nodes validate consistently with or without empty registry; E5 safeguards retained", () => {
		const flat65 = wf({
			id: "legacy-flat-65",
			isolation: "branch_build",
			nodes: Array.from({ length: 65 }, (_, i) => ({ id: `g${i}`, kind: "gate" as const, via: "cmd" as const })),
			edges: [],
		});
		const noReg = validateWorkflowSpec(flat65);
		const emptyReg = validateWorkflowSpec(flat65, new Map());
		assert.equal(noReg.ok, true, JSON.stringify(noReg.issues));
		assert.equal(emptyReg.ok, true, JSON.stringify(emptyReg.issues));

		const withLimits = { ...flat65, limits: { maxTotalExpansions: 64 } };
		assert.ok(codes(validateWorkflowSpec(withLimits)).includes("expansion_limit_exceeded"));
		assert.ok(codes(validateWorkflowSpec(withLimits, new Map())).includes("expansion_limit_exceeded"));

		assert.ok(codes(validateWorkflowSpec(flat65, undefined, { maxTotalExpansionsLimit: 64 })).includes("expansion_limit_exceeded"));
		assert.ok(codes(validateWorkflowSpec(flat65, new Map(), { maxTotalExpansionsLimit: 64 })).includes("expansion_limit_exceeded"));

		// E5 flat graph with declared artifact type retains expansion safeguard even without registry.
		const e5Flat65 = { ...flat65, artifacts: { "x-note": { maxBytes: 128 } } };
		assert.ok(codes(validateWorkflowSpec(e5Flat65)).includes("expansion_limit_exceeded"));
		assert.ok(codes(validateWorkflowSpec(e5Flat65, new Map())).includes("expansion_limit_exceeded"));
	});

	test("note 7: repeat loops reject ticket-only mode/sprint and receiptDigest prevents cross-receipt checkpoint reuse", () => {
		// Static type-level rejection proof (checked by tsc --noEmit).
		const staticBadMode: NodeSpec = {
			id: "sm",
			kind: "loop",
			over: "repeat",
			subgraph: "rep-sub",
			// @ts-expect-error ticket-only field 'mode' is rejected on repeat loops
			mode: "sequential",
			repeat: { maxIterations: 2, untilVerdict: "v", carry: { v: "v" } },
		};
		const staticBadSprint: NodeSpec = {
			id: "ss",
			kind: "loop",
			over: "repeat",
			subgraph: "rep-sub",
			// @ts-expect-error ticket-only field 'sprint' is rejected on repeat loops
			sprint: "s1",
			repeat: { maxIterations: 2, untilVerdict: "v", carry: { v: "v" } },
		};
		const staticGoodTickets: NodeSpec = {
			id: "st",
			kind: "loop",
			over: "tickets",
			mode: "sequential",
			sprint: "s1",
			subgraph: "rep-sub",
		};
		assert.ok(staticBadMode.id && staticBadSprint.id && staticGoodTickets.id);
		const rsub = sub({
			id: "rep-sub",
			inputs: { v: "VerdictRef" },
			outputs: { v: "VerdictRef" },
			nodes: [{ id: "g", kind: "gate", via: "cmd", inputs: { v: "VerdictRef" }, outputs: { v: "VerdictRef" } }],
			edges: [["$in.v", "g.v"], ["g.v", "$out.v"]],
		});
		for (const extra of [{ mode: "sequential" }, { mode: "disjoint_parallel" }, { sprint: "s1" }]) {
			const badLoop = wf({
				id: "rep-ticket-field",
				inputs: { v: "VerdictRef" },
				outputs: { v: "VerdictRef" },
				nodes: [{
					id: "l",
					kind: "loop",
					over: "repeat",
					subgraph: "rep-sub",
					inputs: { v: "VerdictRef" },
					outputs: { v: "VerdictRef" },
					repeat: { maxIterations: 2, untilVerdict: "v", carry: { v: "v" } },
					...extra,
				} as unknown as NodeSpec],
				edges: [["$in.v", "l.v"], ["l.v", "$out.v"]],
			});
			const r = validateWorkflowSpec(badLoop, new Map([["rep-sub", rsub]]));
			assert.equal(r.ok, false, `expected reject for ${JSON.stringify(extra)}`);
			assert.ok(codes(r).includes("invalid_repeat_config"), `got ${JSON.stringify(codes(r))}`);
		}

		// Receipt binding on AttemptIdentity and checkpoint compatibility.
		const receiptA = sha256Hex("receipt-A");
		const receiptB = sha256Hex("receipt-B");
		const cp: FlowCheckpoint = {
			version: 1,
			flowId: "f-rcpt",
			workflowId: "pilot",
			workflowSha256: sha256Hex("wf"),
			isolation: "read_research",
			status: "running",
			nodes: {},
			tickets: {},
			createdAt: "2026-12-19T00:00:00.000Z",
			updatedAt: "2026-12-19T00:00:00.000Z",
			workflowMeta: {
				bundleSha256: sha256Hex("bundle"),
				policySha256: sha256Hex("policy"),
				receiptDigest: receiptA,
				attempts: {
					"f-rcpt:n1:1": {
						identity: {
							flowId: "f-rcpt",
							nodeKey: "n1",
							attemptNumber: 1,
							attemptId: "f-rcpt:n1:1",
							inputDigest: sha256Hex("in"),
							bundleSha256: sha256Hex("bundle"),
							policySha256: sha256Hex("policy"),
							receiptDigest: receiptA,
						},
						replayPolicy: "never",
						status: "succeeded",
					},
				},
			},
		};
		const baseExpected = {
			flowId: "f-rcpt",
			workflowId: "pilot",
			workflowSha256: cp.workflowSha256,
			isolation: "read_research" as const,
			bundleSha256: sha256Hex("bundle"),
			policySha256: sha256Hex("policy"),
		};
		// Matching receiptDigest passes.
		assert.deepEqual(isCheckpointCompatible(cp, { ...baseExpected, receiptDigest: receiptA }), { ok: true });
		// Different receiptDigest fails.
		assert.equal(isCheckpointCompatible(cp, { ...baseExpected, receiptDigest: receiptB }).ok, false);
		// Missing workflowMeta.receiptDigest fails when expected.
		assert.equal(
			isCheckpointCompatible({ ...cp, workflowMeta: { ...cp.workflowMeta, receiptDigest: undefined } }, { ...baseExpected, receiptDigest: receiptA }).ok,
			false,
		);
		// Mismatched attempt receiptDigest fails even if workflowMeta.receiptDigest matches.
		const tamperedAttemptCp: FlowCheckpoint = {
			...cp,
			workflowMeta: {
				...cp.workflowMeta,
				attempts: {
					"f-rcpt:n1:1": {
						...cp.workflowMeta!.attempts!["f-rcpt:n1:1"]!,
						identity: {
							...cp.workflowMeta!.attempts!["f-rcpt:n1:1"]!.identity,
							receiptDigest: receiptB,
						},
					},
				},
			},
		};
		assert.equal(isCheckpointCompatible(tamperedAttemptCp, { ...baseExpected, receiptDigest: receiptA }).ok, false);
		// Legacy caller omitting expected.receiptDigest remains compatible.
		assert.deepEqual(isCheckpointCompatible(cp, baseExpected), { ok: true });
	});
});
