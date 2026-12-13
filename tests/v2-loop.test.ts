import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { DISJOINT_TICKET_LOOP_WORKFLOW, FlowManager, TICKET_LOOP_WORKFLOW } from "../extensions/pi-factory/v2/flow/manager.ts";
import type { CandidateReviewer, TicketExecutor } from "../extensions/pi-factory/v2/flow/index.ts";
import { GitRefIntegrator, parseWorktreeListPorcelainZ } from "../extensions/pi-factory/v2/git/index.ts";
import { specSha256 } from "../extensions/pi-factory/v2/graph/index.ts";
import { resolveTicketLoopSchedule } from "../extensions/pi-factory/v2/nodes/ticket-loop.ts";
import type { CandidateReplayInput, CandidateReplayResult, TicketRecord, WorkflowSpec } from "../extensions/pi-factory/v2/types.ts";

delete process.env.PI_FACTORY_CHILD;
const target = "refs/heads/factory/loop";
const flowId = "loop";

function g(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function makeRepo(t: TestContext): string {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pf-v2-loop-"));
	t.after(() => {
		for (const wt of parseWorktreeListPorcelainZ(g(cwd, "worktree", "list", "--porcelain", "-z"))) {
			if (wt.detached && path.basename(path.dirname(wt.path)).startsWith("pf-v2-worktree-")) {
				g(cwd, "worktree", "remove", "--force", wt.path);
				fs.rmSync(path.dirname(wt.path), { recursive: true, force: true });
			}
		}
		fs.rmSync(cwd, { recursive: true, force: true });
	});
	g(cwd, "init", "-q", "-b", "main");
	g(cwd, "config", "user.name", "Loop test");
	g(cwd, "config", "user.email", "test@example.com");
	g(cwd, "config", "commit.gpgsign", "false");
	fs.appendFileSync(path.join(cwd, ".git/info/exclude"), "\n/.factory/\n");
	fs.writeFileSync(path.join(cwd, "README.md"), "base\n");
	g(cwd, "add", "README.md");
	g(cwd, "commit", "-qm", "initial");
	return cwd;
}

interface TicketSpec { key: string; blockedBy?: string[]; owns?: string[]; sprint?: string }
const jsonl = (...tickets: TicketSpec[]) => tickets.map(({ key, blockedBy = [], owns = [`${key}.txt`], sprint = "s1" }) =>
	JSON.stringify({ key, name: key.toLowerCase(), title: `Build ${key}`, kind: "feature", status: "ready", blockedBy, owns, sprint })).join("\n");

function setup(t: TestContext, ...tickets: TicketSpec[]): { cwd: string; manager: FlowManager } {
	const cwd = makeRepo(t);
	const manager = new FlowManager(cwd);
	manager.initProject({ defaultTargetBranch: target });
	manager.importTicketsJsonl(jsonl(...tickets));
	return { cwd, manager };
}

/** Writes the first owned path (`dir/**` → `dir/<key>.txt`). */
function ownedFile(t: TicketRecord): string {
	const owned = t.owns[0];
	return owned.endsWith("/**") ? `${owned.slice(0, -3)}/${t.key}.txt` : owned;
}
function write(dir: string, t: TicketRecord): void {
	const file = path.join(dir, ownedFile(t));
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, `${t.key}\n`);
}

const recordHead = (cwd: string) => `git rev-parse HEAD >> '${path.join(cwd, ".git/checks")}'`;
const checked = (cwd: string) => fs.readFileSync(path.join(cwd, ".git/checks"), "utf8").trim().split("\n");
const status = (manager: FlowManager, key: string) => manager.store.loadSnapshot().tickets.find(t => t.key === key)!;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until(cond: () => boolean, what: string): Promise<void> {
	for (let i = 0; i < 500; i++) { if (cond()) return; await sleep(20); }
	throw new Error(`timed out waiting for ${what}`);
}
const okReviewer = (log: Record<string, boolean>): CandidateReviewer => ({ ticket, integrationReReview }) => {
	log[ticket.key] = integrationReReview;
	return { ok: true };
};

test("disjoint_parallel: a needs_you ticket stays parked on H0 while disjoint siblings rebase, publish and unlock dependents", async t => {
	const { cwd, manager } = setup(t, { key: "A" }, { key: "B" }, { key: "C" }, { key: "D", blockedBy: ["B", "C"] });
	const h0 = g(cwd, "rev-parse", "main");
	const started = new Set<string>();
	const bases: Record<string, string> = {};
	let active = 0, peak = 0;
	const reviews: Record<string, boolean> = {};
	const executeTicket: TicketExecutor = async (ticket, head, dir) => {
		started.add(ticket.key);
		bases[ticket.key] = head;
		peak = Math.max(peak, ++active);
		try {
			write(dir, ticket);
			if (ticket.key === "D") {
				for (const key of ["A", "B", "C"]) assert.equal(fs.existsSync(path.join(dir, `${key}.txt`)), key !== "A");
				return;
			}
			await until(() => ["A", "B", "C"].every(k => started.has(k)), "A, B and C to run concurrently");
			if (ticket.key === "A") return { status: "needs_you", reason: "please choose an API shape" };
			// C finishes only after B has advanced the target, so its candidate lazily rebases H0 -> H1.
			if (ticket.key === "C") await until(() => g(cwd, "rev-parse", target) !== h0, "B to publish H1");
		} finally { active--; }
	};
	const cp = await manager.runTicketFlow({ flowId, workflowId: DISJOINT_TICKET_LOOP_WORKFLOW.id, executeTicket,
		checkCommand: recordHead(cwd), reviewCandidate: okReviewer(reviews) });

	assert.equal(cp.status, "needs_you");
	assert.match(cp.lastError!, /A: please choose an API shape/);
	assert.equal(peak, 3);
	assert.deepEqual([...started].sort(), ["A", "B", "C", "D"]);
	const [h1, h2, h3] = g(cwd, "rev-list", "--reverse", `${h0}..${target}`).split("\n");
	assert.equal(cp.tickets.B.publishedCommit, h1);
	assert.equal(cp.tickets.C.publishedCommit, h2);
	assert.equal(cp.tickets.D.publishedCommit, h3);
	assert.equal(g(cwd, "rev-parse", `${h2}^`), h1);
	assert.deepEqual({ A: bases.A, B: bases.B, C: bases.C, D: bases.D }, { A: h0, B: h0, C: h0, D: h2 });
	assert.deepEqual(reviews, { B: false, C: true, D: false });
	assert.deepEqual(checked(cwd), [h1, h2, h3]);
	for (const key of ["B", "C", "D"]) assert.equal(status(manager, key).status, "done");

	// A is safely parked: its preserved worktree still sits on H0 with the builder's uncommitted file.
	const a = status(manager, "A");
	assert.equal(a.status, "needs_you");
	assert.equal(cp.tickets.A.status, "needs_you");
	const worktree = cp.tickets.A.worktreePath!;
	assert.equal(a.worktreePath, worktree);
	assert.equal(g(worktree, "rev-parse", "HEAD"), h0);
	assert.equal(fs.readFileSync(path.join(worktree, "A.txt"), "utf8"), "A\n");
	assert.equal(g(cwd, "show", `${target}:B.txt`), "B");
	assert.throws(() => g(cwd, "cat-file", "-e", `${target}:A.txt`));
	// Only A's worktree survives; published tickets and verification checkouts were cleaned up.
	assert.equal(parseWorktreeListPorcelainZ(g(cwd, "worktree", "list", "--porcelain", "-z")).length, 2);
	assert.equal(fs.existsSync(path.join(manager.leases.locksDir, `flow-${flowId}.lock`)), false);
	for (const lease of ["store", "publish"]) assert.equal(fs.existsSync(path.join(manager.leases.locksDir, `${lease}.lock`)), false);
});

test("overlapping Owns: waits behind an in-flight ticket and never races a parked needs_you ticket", async t => {
	const { cwd, manager } = setup(t,
		{ key: "X", owns: ["src/x/**"] }, { key: "Y", owns: ["src/x/Y.txt"] }, { key: "Z", owns: ["z.txt"] });
	const events: string[] = [];
	const started = new Set<string>();
	const reviews: Record<string, boolean> = {};
	const executeTicket: TicketExecutor = async (ticket, _head, dir) => {
		events.push(`start ${ticket.key}`);
		started.add(ticket.key);
		if (ticket.key === "Y") assert.equal(status(manager, "X").status, "done", "Y must wait for X to publish");
		if (ticket.key === "X" || ticket.key === "Z") await until(() => started.has("X") && started.has("Z"), "X and Z to run concurrently");
		write(dir, ticket);
		events.push(`end ${ticket.key}`);
	};
	const cp = await manager.runTicketFlow({ flowId, workflowId: DISJOINT_TICKET_LOOP_WORKFLOW.id, executeTicket,
		checkCommand: recordHead(cwd), reviewCandidate: okReviewer(reviews) });
	assert.equal(cp.status, "completed", cp.lastError);
	assert.deepEqual(events.slice(0, 2).sort(), ["start X", "start Z"]);
	assert.ok(events.indexOf("start Y") > events.indexOf("end X"));
	assert.deepEqual(g(cwd, "ls-tree", "-r", "--name-only", target).split("\n").sort(), ["README.md", "src/x/X.txt", "src/x/Y.txt", "z.txt"]);

	// Parked reservations: P pauses holding shared/**; Q (overlapping) must not start on a moved base; R runs.
	const second = setup(t, { key: "P", owns: ["shared/**"] }, { key: "Q", owns: ["shared/Q.txt"] }, { key: "R", owns: ["r.txt"] });
	const seen: string[] = [];
	let pause = true;
	const builder: TicketExecutor = (ticket, _head, dir) => {
		seen.push(ticket.key);
		write(dir, ticket);
		if (ticket.key === "P" && pause) return { status: "needs_you", reason: "human input" };
	};
	const opts = { flowId, workflowId: DISJOINT_TICKET_LOOP_WORKFLOW.id, executeTicket: builder, checkCommand: recordHead(second.cwd),
		reviewCandidate: okReviewer({}) };
	const parked = await second.manager.runTicketFlow(opts);
	assert.equal(parked.status, "needs_you");
	assert.deepEqual(seen.slice().sort(), ["P", "R"]);
	assert.equal(status(second.manager, "Q").status, "ready");
	assert.equal(status(second.manager, "R").status, "done");
	assert.equal(status(second.manager, "P").status, "needs_you");

	// Re-running the paused flow re-opens the loop but still refuses to race P's preserved worktree.
	const again = await second.manager.runTicketFlow(opts);
	assert.equal(again.status, "needs_you");
	assert.deepEqual(seen.slice().sort(), ["P", "R"]);
	assert.equal(status(second.manager, "Q").status, "ready");

	// Once the human resolves P (back to ready), P re-runs first and Q is serialized behind it.
	const p = status(second.manager, "P");
	second.manager.store.transitionTicket("P", "ready", { expectedRev: p.rev, lastError: undefined });
	pause = false;
	const resumed = await second.manager.runTicketFlow(opts);
	assert.equal(resumed.status, "completed", resumed.lastError);
	assert.deepEqual(seen.slice(0, 2).sort(), ["P", "R"]);
	assert.deepEqual(seen.slice(2), ["P", "Q"]);
	assert.deepEqual(g(second.cwd, "ls-tree", "-r", "--name-only", target).split("\n").sort(), ["README.md", "r.txt", "shared/P.txt", "shared/Q.txt"]);
});

test("a ready ticket overlapping a parked ticket settles needs_you with its own wait reason", async t => {
	const { manager } = setup(t, { key: "P", owns: ["shared/**"], sprint: "s0" }, { key: "Q", owns: ["shared/Q.txt"] });
	// P is parked by an earlier run of this flow (outside the s1 view of this run).
	const p = status(manager, "P");
	manager.store.transitionTicket("P", "in_progress", { expectedRev: p.rev, assignedFlowId: flowId });
	manager.store.transitionTicket("P", "needs_you", { expectedRev: p.rev + 1, lastError: "paused" });
	const seen: string[] = [];
	const cp = await manager.runTicketFlow({ flowId, workflowId: DISJOINT_TICKET_LOOP_WORKFLOW.id, sprint: "s1",
		executeTicket: ticket => { seen.push(ticket.key); } });
	assert.equal(cp.status, "needs_you");
	assert.match(cp.lastError!, /Q: Owns overlap with parked needs_you ticket P/);
	assert.deepEqual(seen, []);
});

test("sprint_filter runs only the selected sprint and fails closed without a sprint", async t => {
	const { cwd, manager } = setup(t, { key: "S1-A", sprint: "s1" }, { key: "S1-B", sprint: "s1" }, { key: "S2-A", sprint: "s2" });
	const spec: WorkflowSpec = { ...structuredClone(TICKET_LOOP_WORKFLOW) as WorkflowSpec, id: "sprint-loop", label: "Sprint loop",
		nodes: [{ id: "tickets", kind: "loop", over: "tickets", mode: "sprint_filter", subgraph: "ticket-build", config: { maxConcurrency: 2 } }] };
	manager.store.saveWorkflowSpec(spec);
	manager.store.approveSpec(spec.id, specSha256(spec));

	const seen: string[] = [];
	const executeTicket: TicketExecutor = (ticket, _head, dir) => { seen.push(ticket.key); write(dir, ticket); };
	const refused = await manager.runTicketFlow({ flowId: "no-sprint", workflowId: spec.id, executeTicket });
	assert.equal(refused.status, "failed");
	assert.match(refused.lastError!, /sprint_filter requires a non-empty sprint/);
	assert.deepEqual(seen, []);

	const cp = await manager.runTicketFlow({ flowId, workflowId: spec.id, sprint: "s1", executeTicket, checkCommand: recordHead(cwd), reviewCandidate: okReviewer({}) });
	assert.equal(cp.status, "completed", cp.lastError);
	assert.deepEqual(seen.sort(), ["S1-A", "S1-B"]);
	assert.equal(status(manager, "S2-A").status, "ready");

	assert.throws(() => resolveTicketLoopSchedule({ mode: "sprint_filter" }), /non-empty sprint/);
	assert.throws(() => resolveTicketLoopSchedule({ mode: "sprint_filter", sprint: "  " }), /non-empty sprint/);
	assert.deepEqual(resolveTicketLoopSchedule({ node: { mode: "sprint_filter", sprint: "s9" } }), { parallel: true, maxConcurrency: 4, sprint: "s9" });
	assert.deepEqual(resolveTicketLoopSchedule({ mode: "sprint_filter", sprint: "s1", maxConcurrency: 1 }), { parallel: false, maxConcurrency: 1, sprint: "s1" });
	assert.deepEqual(resolveTicketLoopSchedule({ mode: "sprint_filter", sprint: "s1", concurrency: "sequential" }), { parallel: false, maxConcurrency: 1, sprint: "s1" });
	assert.deepEqual(resolveTicketLoopSchedule({ mode: "disjoint_parallel" }), { parallel: true, maxConcurrency: 4, sprint: undefined });
	assert.deepEqual(resolveTicketLoopSchedule({ mode: "disjoint_parallel", node: { config: { maxConcurrency: 2 } } }).maxConcurrency, 2);
	assert.deepEqual(resolveTicketLoopSchedule({}), { parallel: false, maxConcurrency: 1, sprint: undefined });
	assert.throws(() => resolveTicketLoopSchedule({ mode: "disjoint_parallel", maxConcurrency: 0 }), /positive integer/);
});

test("maxConcurrency caps disjoint parallelism", async t => {
	const { cwd, manager } = setup(t, { key: "A" }, { key: "B" }, { key: "C" });
	let active = 0, peak = 0;
	const firstWave = new Set<string>();
	const cp = await manager.runTicketFlow({ flowId, workflowId: DISJOINT_TICKET_LOOP_WORKFLOW.id, maxConcurrency: 2,
		checkCommand: recordHead(cwd), reviewCandidate: okReviewer({}),
		executeTicket: async (ticket, _head, dir) => {
			peak = Math.max(peak, ++active);
			firstWave.add(ticket.key);
			if (firstWave.size <= 2) await until(() => firstWave.size === 2, "two concurrent tickets active");
			write(dir, ticket);
			active--;
		} });
	assert.equal(cp.status, "completed", cp.lastError);
	assert.equal(peak, 2);
	// CAS races re-check a rebased candidate, so count published commits rather than check runs.
	assert.ok(checked(cwd).length >= 3);
	assert.equal(g(cwd, "rev-list", "--count", `main..${target}`), "3");
});

test("re-running a settled flowId executes newly ready tickets; landFlow refuses while the flow lease is held", async t => {
	const { cwd, manager } = setup(t, { key: "T-01" });
	const seen: string[] = [];
	const lands: Array<{ ok: boolean; code?: string }> = [];
	const executeTicket: TicketExecutor = async (ticket, _head, dir) => {
		seen.push(ticket.key);
		if (ticket.key === "T-02") lands.push(await manager.landFlow(flowId, "main") as { ok: boolean; code?: string });
		write(dir, ticket);
	};
	const first = await manager.runTicketFlow({ flowId, executeTicket });
	assert.equal(first.status, "completed", first.lastError);
	assert.equal(first.nodes.tickets.status, "done");
	assert.deepEqual(seen, ["T-01"]);

	// Nothing new: a re-run stays a no-op.
	assert.equal((await manager.runTicketFlow({ flowId, executeTicket })).status, "completed");
	assert.deepEqual(seen, ["T-01"]);

	manager.importTicketsJsonl(jsonl({ key: "T-02", blockedBy: ["T-01"] }));
	const second = await manager.runTicketFlow({ flowId, executeTicket });
	assert.equal(second.status, "completed", second.lastError);
	assert.deepEqual(seen, ["T-01", "T-02"]);
	assert.equal(status(manager, "T-02").status, "done");
	assert.equal(g(cwd, "rev-parse", target), second.tickets["T-02"].publishedCommit);
	assert.deepEqual(lands.map(r => [r.ok, r.code]), [[false, "flow_busy"]]);
	assert.notEqual(g(cwd, "rev-parse", "main"), g(cwd, "rev-parse", target));

	const held = manager.leases.tryAcquire(`flow-${flowId}`)!;
	assert.deepEqual(await manager.landFlow(flowId, "main").then(r => !r.ok && r.code), "flow_busy");
	held.release();
	const landed = await manager.landFlow(flowId, "main");
	assert.ok(landed.ok);
	assert.equal(g(cwd, "rev-parse", "main"), g(cwd, "rev-parse", target));
});

test("initProject persists an explicit defaultTargetBranch on an initialized project", t => {
	const cwd = makeRepo(t);
	const manager = new FlowManager(cwd);
	manager.initProject();
	assert.equal(manager.store.loadSnapshot().config.defaultTargetBranch, undefined);
	const updated = manager.initProject({ defaultTargetBranch: "factory/next" });
	assert.equal(updated.defaultTargetBranch, "factory/next");
	assert.equal(JSON.parse(fs.readFileSync(path.join(cwd, ".factory/config.json"), "utf8")).defaultTargetBranch, "factory/next");
	assert.equal(manager.initProject().defaultTargetBranch, "factory/next");
	assert.throws(() => manager.initProject({ defaultTargetBranch: "bad..ref" }), /Invalid default target branch/);
});

test("an unexpected error after claiming keeps the builder worktree that the ticket record points at", async t => {
	const { manager, cwd } = setup(t, { key: "T-01" });
	class Exploding extends GitRefIntegrator {
		override async replayCandidate(_input: CandidateReplayInput): Promise<CandidateReplayResult> { throw new Error("disk on fire"); }
	}
	const broken = new FlowManager(cwd, { integrator: new Exploding({ repoRoot: cwd, leases: manager.leases }) });
	const executeTicket: TicketExecutor = (ticket, _head, dir) => write(dir, ticket);
	const failed = await broken.runTicketFlow({ flowId, executeTicket });
	assert.equal(failed.status, "failed");
	assert.match(failed.lastError!, /disk on fire/);
	const claimed = status(manager, "T-01");
	assert.equal(claimed.status, "in_progress");
	assert.ok(claimed.worktreePath && fs.existsSync(claimed.worktreePath));
	assert.equal(failed.tickets["T-01"].worktreePath, claimed.worktreePath);
	assert.equal(fs.readFileSync(path.join(claimed.worktreePath, "T-01.txt"), "utf8"), "T-01\n");

	// Recovery parks the interrupted ticket instead of discarding the worker's edits.
	const recovered = await manager.runTicketFlow({ flowId, executeTicket });
	assert.equal(recovered.status, "needs_you");
	assert.match(recovered.lastError!, /Interrupted before a verified publish intent/);
	assert.equal(recovered.tickets["T-01"].worktreePath, claimed.worktreePath);
	assert.ok(fs.existsSync(claimed.worktreePath));
});

test("disjoint_parallel never admits an unprovable (empty or invalid) Owns: claim and still runs later disjoint siblings", async t => {
	const { cwd, manager } = setup(t, { key: "A", owns: ["a.txt"] }, { key: "B", owns: [] }, { key: "C", owns: ["c.txt"] },
		{ key: "D", owns: ["../escape.txt"] }, { key: "E", owns: ["e.txt"], blockedBy: ["B"] });
	const started = new Set<string>();
	let active = 0, peak = 0;
	const cp = await manager.runTicketFlow({ flowId, workflowId: DISJOINT_TICKET_LOOP_WORKFLOW.id, checkCommand: recordHead(cwd), reviewCandidate: okReviewer({}),
		executeTicket: async (ticket, _head, dir) => {
			started.add(ticket.key);
			peak = Math.max(peak, ++active);
			// A and C must be admitted together even though B (empty Owns:) sorts between them.
			await until(() => started.has("A") && started.has("C"), "A and C to run concurrently");
			write(dir, ticket);
			active--;
		} });
	assert.equal(cp.status, "needs_you");
	assert.deepEqual([...started].sort(), ["A", "C"]);
	assert.equal(peak, 2);
	for (const key of ["A", "C"]) assert.equal(status(manager, key).status, "done");
	for (const [key, why] of [["B", /empty Owns: cannot be proven disjoint/], ["D", /invalid Owns:/]] as const) {
		const parked = status(manager, key);
		assert.equal(parked.status, "needs_you");
		assert.match(parked.lastError!, /disjoint_parallel requires provably disjoint Owns:/);
		assert.match(parked.lastError!, why);
		assert.equal(parked.worktreePath, undefined, "a rejected claim never gets a worktree");
		assert.equal(cp.tickets[key].status, "needs_you");
	}
	assert.equal(status(manager, "E").status, "ready");
	assert.match(cp.lastError!, /B: disjoint_parallel requires provably disjoint Owns:/);
	assert.deepEqual(g(cwd, "ls-tree", "-r", "--name-only", target).split("\n").sort(), ["README.md", "a.txt", "c.txt"]);
	assert.equal(parseWorktreeListPorcelainZ(g(cwd, "worktree", "list", "--porcelain", "-z")).length, 1);
});

test("a parked ticket with an unprovable Owns: claim and a live worktree reserves everything on the target ref", async t => {
	for (const owns of [[], ["../x"]]) {
		const { cwd, manager } = setup(t, { key: "P", owns, sprint: "s0" }, { key: "Q", owns: ["q.txt"] });
		// P ran in an earlier (sequential) run of this flow and paused with edits in its worktree.
		const p = status(manager, "P");
		manager.store.transitionTicket("P", "in_progress", { expectedRev: p.rev, assignedFlowId: flowId, worktreePath: path.join(cwd, ".git/p-tree") });
		manager.store.transitionTicket("P", "needs_you", { expectedRev: p.rev + 1, lastError: "paused" });
		const seen: string[] = [];
		const cp = await manager.runTicketFlow({ flowId, workflowId: DISJOINT_TICKET_LOOP_WORKFLOW.id, sprint: "s1",
			executeTicket: ticket => { seen.push(ticket.key); } });
		assert.equal(cp.status, "needs_you");
		assert.match(cp.lastError!, /Q: Owns overlap with parked needs_you ticket P/);
		assert.deepEqual(seen, []);
		assert.equal(status(manager, "Q").status, "ready");
	}
});

test("sequential mode does not require a disjointness proof: an empty Owns: ticket still runs", async t => {
	const { manager } = setup(t, { key: "A", owns: [] }, { key: "B", owns: ["b.txt"] });
	const seen: string[] = [];
	const cp = await manager.runTicketFlow({ flowId, workflowId: TICKET_LOOP_WORKFLOW.id,
		executeTicket: (ticket, _head, dir) => { seen.push(ticket.key); if (ticket.owns.length) write(dir, ticket); } });
	// A executes (it is not refused for its claim); its empty delta then pauses at replay with a live worktree.
	// A paused unprovable claim reserves the whole target ref in every mode, so B is not raced against it.
	assert.deepEqual(seen, ["A"]);
	assert.equal(cp.status, "needs_you");
	const a = status(manager, "A");
	assert.equal(a.status, "needs_you");
	assert.doesNotMatch(a.lastError!, /provably disjoint/);
	assert.ok(a.worktreePath && fs.existsSync(a.worktreePath));
	assert.equal(status(manager, "B").status, "ready");
});

test("an empty Owns: ticket never bypasses a parked reservation (sequential mode, where it is otherwise admitted)", async t => {
	const { manager } = setup(t, { key: "P", owns: ["p.txt"], sprint: "s0" }, { key: "Q", owns: [] });
	const p = status(manager, "P");
	manager.store.transitionTicket("P", "in_progress", { expectedRev: p.rev, assignedFlowId: flowId });
	manager.store.transitionTicket("P", "needs_you", { expectedRev: p.rev + 1, lastError: "paused" });
	const seen: string[] = [];
	const cp = await manager.runTicketFlow({ flowId, sprint: "s1", executeTicket: ticket => { seen.push(ticket.key); } });
	assert.equal(cp.status, "needs_you");
	assert.match(cp.lastError!, /Q: Owns overlap with parked needs_you ticket P/);
	assert.deepEqual(seen, []);
});
