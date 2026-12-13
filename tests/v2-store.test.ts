import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { FileLeaseManager, resolveGitCommonLocksDir } from "../extensions/pi-factory/v2/locks.ts";
import { eligibleReadyTickets, foldOpLog, GitHybridStore, hasChildren, parseOpLog, rollupParentStatuses, validateTicketDag } from "../extensions/pi-factory/v2/store/index.ts";
import { canonicalJson, sha256Hex } from "../extensions/pi-factory/v2/types.ts";
import type { FlowCheckpoint, LeaseManager, LockOwner, ProjectConfig, SettleDecisionAction, StoreOp, SubGraphSpec, TicketRecord, WorkflowSpec } from "../extensions/pi-factory/v2/types.ts";

const ts = "2026-12-13T12:00:00.000Z";
const config: ProjectConfig = { version: 1, preset: "git-hybrid", createdAt: ts };
const ticket = (key: string, fields: Partial<TicketRecord> = {}): TicketRecord => ({
	key, name: key.toLowerCase(), title: key, kind: "feature", status: "ready", blockedBy: [], owns: [],
	rev: 1, createdAt: ts, updatedAt: ts, ...fields,
});
const op = (kind: StoreOp["kind"], lc: number, payload: object, opId = `op-${lc}`): StoreOp => ({
	v: 1, opId, lc, ts, actor: "test", kind, payload: { ...payload },
});
function temp(t: TestContext): string {
	const path = mkdtempSync(join(tmpdir(), "pi-factory-v2-store-"));
	t.after(() => rmSync(path, { recursive: true, force: true }));
	return path;
}
function git(root: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}
function repo(t: TestContext): string {
	const path = temp(t);
	git(path, "init", "-q");
	return path;
}

function seedOwner(dir: string, owner: Partial<LockOwner> = {}): void {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "owner.json"), JSON.stringify({
		name: "store", token: "old-token", pid: process.pid, host: hostname(), createdAt: ts, ...owner,
	}));
	utimesSync(dir, 1, 1);
}

test("git-common locks are shared by linked worktrees and ignore git environment overrides", (t) => {
	const root = repo(t);
	const sibling = join(temp(t), "linked worktree");
	git(root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "base");
	git(root, "worktree", "add", "-q", "--detach", sibling);
	const expected = join(root, ".git", "pi-factory-locks");
	const original = process.env.GIT_DIR;
	try {
		process.env.GIT_DIR = join(root, "bogus");
		assert.equal(resolveGitCommonLocksDir(root), expected);
		assert.equal(resolveGitCommonLocksDir(sibling), expected);
		assert.equal(existsSync(expected), false);
	} finally {
		if (original === undefined) delete process.env.GIT_DIR;
		else process.env.GIT_DIR = original;
	}
});

test("lease contention times out without stealing live owners regardless of age", (t) => {
	const root = temp(t);
	const manager = new FileLeaseManager(root, { acquireTimeoutMs: 30 });
	const other = new FileLeaseManager(root);
	const first = manager.acquire("store");
	seedOwner(first.dirPath, { token: first.token });
	assert.equal(other.tryAcquire("store"), undefined);
	assert.throws(() => manager.acquire("store"), /Timed out acquiring lease store.*lock held/);
	first.release();
	const successor = other.acquire("store");
	first.release();
	assert.equal(manager.tryAcquire("store"), undefined);
	successor.release();
	assert.equal(existsSync(successor.dirPath), false);
	assert.throws(() => manager.tryAcquire("../bad"), /Invalid lease name/);
});

test("lease release checks the owner token even when called for the first time", (t) => {
	const root = temp(t);
	const lease = new FileLeaseManager(root).acquire("store");
	seedOwner(lease.dirPath, { token: "replacement" });
	lease.release();
	assert.equal(JSON.parse(readFileSync(join(lease.dirPath, "owner.json"), "utf8")).token, "replacement");
});

test("lease reclaims only same-host dead PIDs or old interrupted mkdirs", async (t) => {
	const root = temp(t);
	const manager = new FileLeaseManager(root);
	const dir = join(root, "store.lock");
	const child = spawn(process.execPath, ["-e", "process.exit(0)"]);
	await once(child, "exit");
	const deadPid = child.pid!;
	assert.throws(() => process.kill(deadPid, 0), { code: "ESRCH" });
	seedOwner(dir, { host: `${hostname()}-other-host`, pid: deadPid });
	assert.equal(manager.tryAcquire("store"), undefined);
	seedOwner(dir, { pid: deadPid });
	const { dev, ino, birthtimeNs } = lstatSync(dir, { bigint: true });
	const claim = join(dir, `.reaping-${dev}-${ino}-${birthtimeNs}-0`);
	symlinkSync(JSON.stringify({ pid: process.pid, host: hostname() }), claim);
	assert.equal(manager.tryAcquire("store"), undefined, "a live reaper owns the claim");
	rmSync(claim);
	symlinkSync(JSON.stringify({ pid: deadPid, host: hostname() }), claim);
	const reclaimed = manager.tryAcquire("store");
	assert.ok(reclaimed);
	assert.notEqual(reclaimed.token, "old-token");
	reclaimed.release();
	mkdirSync(dir);
	assert.equal(manager.tryAcquire("store"), undefined);
	utimesSync(dir, 1, 1);
	const missingOwner = manager.tryAcquire("store");
	assert.ok(missingOwner);
	missingOwner.release();
	mkdirSync(dir);
	writeFileSync(join(dir, "owner.json"), "{");
	utimesSync(dir, 1, 1);
	assert.equal(manager.tryAcquire("store"), undefined);
});

test("parse/fold tolerates malformed lines and deduplicates union lines in Lamport/opId order", () => {
	const first = op("ticket_upsert", 2, ticket("A"));
	const early = op("ticket_transition", 7, { key: "A", status: "in_progress" }, "a");
	const late = op("ticket_transition", 7, { key: "A", status: "done" }, "z");
	const del = op("ticket_delete", 5, { key: "B" });
	const added = op("ticket_upsert", 3, ticket("B"));
	const raw = `${[late, del, late, first, early, added].map((entry) => JSON.stringify(entry)).join("\n")}\n\n{}\n{"v":`;
	const { ops, parseErrors } = parseOpLog(raw);
	assert.equal(parseErrors.length, 2);
	assert.deepEqual(parseErrors.map(({ code }) => code), ["op_parse_error", "op_parse_error"]);
	const snapshot = foldOpLog(config, ops, parseErrors);
	assert.equal(snapshot.lamportClock, 7);
	assert.deepEqual(snapshot.tickets.map(({ key, status, rev }) => ({ key, status, rev })), [{ key: "A", status: "done", rev: 3 }]);
	assert.deepEqual(snapshot.errors, parseErrors);
});

test("fold quarantines concurrent expected-revision conflicts per ticket", () => {
	const snapshot = foldOpLog(config, [
		op("ticket_upsert", 1, ticket("A")), op("ticket_upsert", 2, ticket("B")),
		op("ticket_transition", 3, { key: "A", status: "in_progress", expectedRev: 1 }, "a"),
		op("ticket_transition", 3, { key: "A", status: "done", expectedRev: 1 }, "b"),
	]);
	assert.deepEqual(snapshot.errors.map(({ ticketKey, code }) => [ticketKey, code]), [["A", "revision_conflict"]]);
	assert.equal(snapshot.tickets[0].status, "in_progress");
	assert.deepEqual(eligibleReadyTickets(snapshot).map(({ key }) => key), ["B"]);
});

test("DAG quarantines bad refs and every cycle member while leaving healthy tickets eligible", () => {
	const tickets = [
		ticket("A", { parentKey: "B" }), ticket("B", { parentKey: "A" }),
		ticket("C", { blockedBy: ["D"] }), ticket("D", { blockedBy: ["C"] }),
		ticket("E", { blockedBy: ["Grandchild"] }), ticket("Child", { parentKey: "E" }), ticket("Grandchild", { parentKey: "Child" }),
		ticket("F", { parentKey: "missing-parent", blockedBy: ["missing-dep"] }),
		ticket("G", { parentKey: "G", blockedBy: ["G"] }),
		ticket("Waiter", { blockedBy: ["C"] }), ticket("Good"),
	];
	const snapshot = foldOpLog(config, tickets.map((record, i) => op("ticket_upsert", i + 1, record)));
	assert.deepEqual(new Set(snapshot.errors.map(({ ticketKey }) => ticketKey)), new Set(["A", "B", "C", "D", "E", "Child", "Grandchild", "F", "G"]));
	assert.deepEqual(snapshot.errors, validateTicketDag(tickets));
	assert.deepEqual(eligibleReadyTickets(snapshot).map(({ key }) => key), ["Good"]);
});

test("rollup follows priority recursively and eligible leaves inherit ancestor blockers and sprint filter", () => {
	for (const [a, b, expected] of [
		["done", "done", "done"], ["needs_you", "in_progress", "needs_you"], ["review", "ready", "in_progress"],
		["ready", "done", "ready"], ["draft", "done", "draft"],
	] as const) {
		const records = [ticket("E"), ticket("P", { parentKey: "E" }), ticket("A", { parentKey: "P", status: a }), ticket("B", { parentKey: "P", status: b })];
		assert.equal(hasChildren("E", records), true);
		assert.equal(hasChildren("A", records), false);
		assert.deepEqual(rollupParentStatuses(records).slice(0, 2).map(({ status }) => status), [expected, expected]);
		assert.equal(records[0].status, "ready");
	}
	const records = [ticket("E", { blockedBy: ["Gate"] }), ticket("P", { parentKey: "E" }),
		ticket("A", { parentKey: "P", sprint: "s1" }), ticket("B", { parentKey: "P", sprint: "s2" }),
		ticket("C", { parentKey: "P", sprint: "s1", blockedBy: ["Pending"] }), ticket("Gate", { status: "review" }), ticket("Pending", { status: "draft" })];
	const ops = records.map((record, i) => op("ticket_upsert", i + 1, record));
	assert.deepEqual(eligibleReadyTickets(foldOpLog(config, ops)), []);
	const open = foldOpLog(config, [...ops, op("ticket_transition", 8, { key: "Gate", status: "done" })]);
	assert.deepEqual(eligibleReadyTickets(open).map(({ key }) => key), ["A", "B"]);
	assert.deepEqual(eligibleReadyTickets(open, { sprint: "s1" }).map(({ key }) => key), ["A"]);
	open.errors.push({ ticketKey: "A", code: "bad", message: "quarantined" });
	assert.deepEqual(eligibleReadyTickets(open, { sprint: "s1" }), []);
});

test("uninitialized store creates no files and does not acquire a lease", (t) => {
	const root = temp(t); // Deliberately not a git repo.
	const unavailable: LeaseManager = { locksDir: root, acquire: () => assert.fail("uninitialized lease acquisition"), tryAcquire: () => assert.fail("uninitialized lease acquisition") };
	const store = new GitHybridStore(root, unavailable);
	assert.equal(store.isInitialized(), false);
	assert.equal(store.readReadyCard(), undefined);
	assert.deepEqual(store.listCheckpoints(), []);
	assert.deepEqual(store.listWorkflowSpecs(), []);
	assert.equal(store.loadCheckpoint("never"), undefined);
	assert.throws(() => store.refreshReadyCard(), /not initialized/);
	assert.throws(() => store.loadSnapshot(), /not initialized/);
	assert.deepEqual(readdirSync(root), []);
});

test("store initializes and persists ticket and sprint edits, revisions, and Markdown brief path", (t) => {
	const root = repo(t);
	const factory = join(root, ".factory");
	const store = new GitHybridStore(root);
	store.init(config);
	assert.equal(store.isInitialized(), true);
	assert.deepEqual(readdirSync(factory).sort(), [".gitattributes", ".gitignore", "checkpoints", "config.json", "memory", "ops.jsonl", "runtime", "subgraphs", "tickets", "workflows"]);
	assert.equal(readFileSync(join(factory, ".gitattributes"), "utf8"), "ops.jsonl merge=union\n");
	assert.equal(readFileSync(join(factory, ".gitignore"), "utf8"), "runtime/\nlocal.db*\n");
	const input = { key: "E1-01", name: "initial", title: "Initial", kind: "feature" as const, status: "ready" as const, expectedRev: 0 };
	const added = store.upsertTicket(input);
	assert.equal(added.rev, 1);
	assert.equal(store.readReadyCard()?.counts.ready, 1);
	const renamed = store.upsertTicket({ ...input, expectedRev: 1, name: "renamed", title: "Renamed", description: "Brief" });
	assert.equal(renamed.briefPath, ".factory/tickets/E1-01-initial.md");
	assert.deepEqual(readdirSync(join(factory, "tickets")), ["E1-01-initial.md"]);
	assert.equal(readFileSync(join(root, renamed.briefPath!), "utf8"), "# E1-01: Renamed\n\nBrief\n");
	assert.throws(() => store.upsertTicket(input), /Revision conflict/);
	assert.throws(() => store.transitionTicket(input.key, "needs_you", { expectedRev: 1 }), /Revision conflict/);
	assert.throws(() => store.transitionTicket("missing", "done"), /Unknown ticket/);
	assert.throws(() => store.upsertTicket({ ...input, expectedRev: 2, blockedBy: ["missing"] }), /missing_blocker/);
	const inProgress = store.transitionTicket(input.key, "in_progress", { expectedRev: 2, activePaneId: "%1", baseHead: "base" });
	assert.equal(inProgress.rev, 3);
	assert.equal(inProgress.activePaneId, "%1");
	const done = store.transitionTicket(input.key, "done", { expectedRev: 3, activePaneId: undefined, publishedCommit: "tip" });
	assert.equal(done.activePaneId, undefined);
	assert.equal(done.baseHead, "base");
	assert.equal(done.publishedCommit, "tip");
	const sprint = store.upsertSprint({ id: "s1", name: "Sprint 1", status: "planned" });
	const active = store.upsertSprint({ id: "s1", name: "Sprint 1", status: "active", goal: "ship" });
	assert.equal(active.createdAt, sprint.createdAt);
	assert.equal(store.readReadyCard()?.activeSprint, "s1");
	assert.equal(store.readReadyCard()?.counts.done, 1);
	store.init(config); // Never overwrite the log on repeat init.
	const snapshot = new GitHybridStore(root).loadSnapshot();
	assert.deepEqual(snapshot.tickets, [done]);
	assert.deepEqual(snapshot.sprints, [active]);
	assert.deepEqual(snapshot.errors, []);
	assert.equal(snapshot.lamportClock, 6);
});

test("store rolls up containers without persisting their derived status as leaf status", (t) => {
	const store = new GitHybridStore(repo(t));
	store.init(config);
	const parent = { key: "Parent", name: "parent", title: "Parent", kind: "epic" } as const;
	const child = { key: "Child", name: "child", title: "Child", kind: "chore" } as const;
	store.upsertTicket({ ...parent, status: "draft" });
	store.upsertTicket({ ...child, status: "done", parentKey: parent.key });
	assert.equal(store.upsertTicket({ ...parent, title: "Retitled" }).status, "done");
	assert.throws(() => store.transitionTicket(parent.key, "ready"), /rollup container/);
	assert.equal(store.upsertTicket({ ...child, parentKey: undefined }).parentKey, undefined);
	assert.equal(store.loadSnapshot().tickets.find(({ key }) => key === parent.key)?.status, "draft");
});

test("store persists checkpoints and specs and binds approval to the previewed hash", (t) => {
	const store = new GitHybridStore(repo(t));
	store.init(config);
	const subgraph: SubGraphSpec = { version: 1, id: "sub.graph", label: "Subgraph", inputs: {}, outputs: {}, nodes: [], edges: [] };
	const workflow: WorkflowSpec = { ...subgraph, id: "flow", isolation: "read_research" };
	const hash = sha256Hex(canonicalJson(workflow));
	store.saveSubGraphSpec(subgraph);
	store.saveWorkflowSpec(workflow);
	assert.equal(store.isSpecApproved(workflow.id, hash), false);
	store.approveSpec(workflow.id, hash);
	assert.equal(store.isSpecApproved(workflow.id, hash), true);
	const revised = { ...workflow, label: "Revised workflow" };
	store.saveWorkflowSpec(revised);
	assert.deepEqual(store.listWorkflowSpecs(), [revised]);
	assert.deepEqual(store.listSubGraphSpecs(), [subgraph]);
	assert.equal(store.isSpecApproved(workflow.id, sha256Hex(canonicalJson(revised))), false);
	const checkpoint: FlowCheckpoint = { version: 1, flowId: "run-1", workflowId: workflow.id, workflowSha256: hash,
		isolation: workflow.isolation, status: "running", nodes: {}, tickets: {}, createdAt: ts, updatedAt: ts };
	assert.equal(store.loadCheckpoint(checkpoint.flowId), undefined);
	store.saveCheckpoint(checkpoint);
	const finished = { ...checkpoint, status: "completed" } as const;
	store.saveCheckpoint(finished);
	assert.deepEqual(store.loadCheckpoint(checkpoint.flowId), finished);
	assert.deepEqual(store.listCheckpoints(), [finished]);
});

test("an initialized linked worktree creates missing artifact directories on first write", (t) => {
	const root = repo(t);
	new GitHybridStore(root).init(config);
	git(root, "add", ".factory");
	git(root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", "Initialize factory");
	const linked = join(temp(t), "linked");
	git(root, "worktree", "add", "-q", "--detach", linked);
	const factory = join(linked, ".factory");
	const store = new GitHybridStore(linked);
	assert.equal(store.isInitialized(), true);
	assert.deepEqual(store.listCheckpoints(), []);
	assert.deepEqual(store.listWorkflowSpecs(), []);
	assert.deepEqual(store.listSubGraphSpecs(), []);
	assert.equal(store.readReadyCard(), undefined);
	for (const dir of ["tickets", "checkpoints", "workflows", "subgraphs", "runtime"]) {
		assert.equal(existsSync(join(factory, dir)), false, `${dir}/ should be absent before writing`);
	}

	const subgraph: SubGraphSpec = { version: 1, id: "sub", label: "Subgraph", inputs: {}, outputs: {}, nodes: [], edges: [] };
	const workflow: WorkflowSpec = { ...subgraph, id: "flow", isolation: "read_research" };
	const checkpoint: FlowCheckpoint = { version: 1, flowId: "run", workflowId: workflow.id,
		workflowSha256: sha256Hex(canonicalJson(workflow)), isolation: workflow.isolation,
		status: "running", nodes: {}, tickets: {}, createdAt: ts, updatedAt: ts };
	store.saveWorkflowSpec(workflow);
	store.saveSubGraphSpec(subgraph);
	store.saveCheckpoint(checkpoint);
	const ticket = store.upsertTicket({ key: "T-01", name: "first", title: "First", kind: "chore", status: "ready" });

	const reopened = new GitHybridStore(linked);
	assert.deepEqual(reopened.listWorkflowSpecs(), [workflow]);
	assert.deepEqual(reopened.listSubGraphSpecs(), [subgraph]);
	assert.deepEqual(reopened.loadCheckpoint("run"), checkpoint);
	assert.deepEqual(reopened.loadSnapshot().tickets, [ticket]);
	assert.equal(readFileSync(join(factory, "tickets", "T-01-first.md"), "utf8"), "# T-01: First\n");
	assert.equal(reopened.readReadyCard()?.counts.ready, 1);
});

test("store confines file IDs and rejects symlink escapes", (t) => {
	const root = repo(t);
	const outside = temp(t);
	const store = new GitHybridStore(root);
	store.init(config);
	const spec: WorkflowSpec = { version: 1, id: "id", label: "Spec", inputs: {}, outputs: {}, nodes: [], edges: [], isolation: "read_research" };
	for (const id of ["../escape", "..", "nested/name", "/tmp/escape", "nested\\name", "bad\0name"]) {
		assert.throws(() => store.saveWorkflowSpec({ ...spec, id }), /Invalid path ID/);
		assert.throws(() => store.saveSubGraphSpec({ ...spec, id }), /Invalid path ID/);
		assert.throws(() => store.loadCheckpoint(id), /Invalid path ID/);
	}
	const subgraphs = join(root, ".factory/subgraphs");
	rmSync(subgraphs, { recursive: true });
	symlinkSync(outside, subgraphs);
	assert.throws(() => store.saveSubGraphSpec(spec), /Unsafe store path/);
	const destination = join(outside, "unmodified");
	writeFileSync(destination, "original");
	symlinkSync(destination, join(root, ".factory/workflows/id.json"));
	assert.throws(() => store.saveWorkflowSpec(spec), /Unsafe store path/);
	assert.deepEqual(readdirSync(outside), ["unmodified"]);
	assert.equal(readFileSync(destination, "utf8"), "original");
});

test("store records findings and provisional proposals; only humans can settle or supersede", (t) => {
	const store = new GitHybridStore(repo(t));
	store.init(config);
	const finding = store.recordFinding({ date: "2026-12-13", claim: "Checks pass", commitSha: "a".repeat(40),
		verifiedBy: { kind: "test", ref: "scripts/check.sh", exitCode: 0 } });
	assert.deepEqual(store.loadSnapshot().findings, [finding]);
	const draft = { date: "2026-12-13", title: "Choice", text: "One", proposedBy: "agent", status: "settled", settledBy: "human", supersedesId: "forged" };
	const first = store.proposeDecision(draft);
	const second = store.proposeDecision({ ...draft, text: "Two" });
	assert.equal(first.status, "provisional");
	assert.equal(first.settledBy, undefined);
	assert.equal(first.supersedesId, undefined);
	assert.equal(store.readReadyCard()?.counts.provisionalDecisions, 2);
	const action: SettleDecisionAction = { outcome: "settled", settledBy: "human", userWords: "yes" };
	assert.throws(() => store.settleDecision(first.id, { ...action, settledBy: "agent" } as unknown as SettleDecisionAction), /Only a human/);
	assert.throws(() => store.settleDecision(second.id, { ...action, supersedesId: first.id }), /invalid decision supersession/);
	assert.equal(store.settleDecision(first.id, action).userWords, "yes");
	assert.throws(() => store.settleDecision(first.id, action), /not provisional/);
	assert.throws(() => store.settleDecision(second.id, { ...action, outcome: "rejected", supersedesId: first.id }), /invalid decision supersession/);
	assert.equal(store.settleDecision(second.id, { ...action, supersedesId: first.id, text: "Updated" }).text, "Updated");
	const third = store.proposeDecision(draft);
	assert.throws(() => store.settleDecision(third.id, { ...action, supersedesId: first.id }), /invalid decision supersession/);
	assert.equal(store.settleDecision(third.id, { ...action, outcome: "rejected" }).status, "rejected");
	assert.equal(store.loadSnapshot().decisions[0].supersededById, second.id);
	assert.equal(store.loadSnapshot().decisions[1].supersedesId, first.id);
	assert.equal(store.readReadyCard()?.counts.provisionalDecisions, 0);
});

test("store reconciles complete and torn non-newline tails without losing healthy ops", (t) => {
	const root = repo(t);
	const store = new GitHybridStore(root);
	store.init(config);
	const path = join(root, ".factory/ops.jsonl");
	appendFileSync(path, JSON.stringify(op("ticket_upsert", 12, ticket("External"))));
	const sprint = { id: "s", name: "Sprint", status: "active" } as const;
	store.upsertSprint(sprint);
	assert.deepEqual(store.loadSnapshot().tickets.map(({ key }) => key), ["External"]);
	assert.equal(store.loadSnapshot().lamportClock, 13);
	appendFileSync(path, '{"v":1,"opId":');
	store.upsertTicket({ key: "Good", name: "good", title: "Good", kind: "chore", status: "ready" });
	const snapshot = store.loadSnapshot();
	assert.equal(snapshot.errors.length, 1);
	assert.equal(snapshot.lamportClock, 14);
	assert.deepEqual(eligibleReadyTickets(snapshot).map(({ key }) => key), ["External", "Good"]);
	assert.equal(store.readReadyCard()?.counts.ready, 2);
	assert.ok(readFileSync(path, "utf8").endsWith("\n"));
});

test("independent writers serialize Lamport appends under the store lease", async (t) => {
	const root = repo(t);
	const store = new GitHybridStore(root);
	store.init(config);
	const module = new URL("../extensions/pi-factory/v2/store/index.ts", import.meta.url).href;
	const source = `import { GitHybridStore } from ${JSON.stringify(module)};
	const [root, prefix] = process.argv.slice(1);
	const store = new GitHybridStore(root);
	for (let i = 0; i < 8; i++) store.upsertTicket({ key: prefix + i, name: "task", title: "Task", kind: "chore" });`;
	await Promise.all(["A", "B", "C"].map(async (prefix) => {
		const child = spawn(process.execPath, ["--input-type=module", "-e", source, root, prefix], { stdio: ["ignore", "ignore", "pipe"] });
		let stderr = "";
		child.stderr.on("data", (chunk) => { stderr += String(chunk); });
		const [code] = await once(child, "close");
		assert.equal(code, 0, stderr);
	}));
	const snapshot = store.loadSnapshot();
	assert.equal(snapshot.tickets.length, 24);
	assert.deepEqual(snapshot.errors, []);
	const { ops } = parseOpLog(readFileSync(join(root, ".factory/ops.jsonl"), "utf8"));
	assert.deepEqual(ops.map(({ lc }) => lc), Array.from({ length: 24 }, (_, i) => i + 1));
});

test("ready card reads just cached JSON in less than 10 ms and without git or op-log", (t) => {
	const root = repo(t);
	const writer = new GitHybridStore(root);
	writer.init(config);
	const card = writer.refreshReadyCard();
	rmSync(join(root, ".git"), { recursive: true });
	rmSync(join(root, ".factory/ops.jsonl"));
	const reader = new GitHybridStore(root);
	const start = performance.now();
	const actual = reader.readReadyCard();
	const elapsed = performance.now() - start;
	assert.deepEqual(actual, card);
	assert.ok(elapsed < 10, `cached read took ${elapsed.toFixed(2)} ms`);
	writeFileSync(join(root, ".factory/runtime/ready-card.json"), "{");
	assert.equal(reader.readReadyCard(), undefined);
});
