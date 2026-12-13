import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { FlowManager } from "../extensions/pi-factory/v2/flow/manager.ts";
import { FileLeaseManager } from "../extensions/pi-factory/v2/locks.ts";
import { openPresetStore, readProjectConfig, SqliteGitStore, TrackercheckStore, validateWithTrackercheckBin } from "../extensions/pi-factory/v2/presets/index.ts";
import { eligibleReadyTickets } from "../extensions/pi-factory/v2/store/dag.ts";
import { canonicalJson, sha256Hex } from "../extensions/pi-factory/v2/types.ts";
import type { FlowCheckpoint, ProjectStore, SettleDecisionAction, StorePresetKind, SubGraphSpec, UpsertTicketInput, WorkflowSpec } from "../extensions/pi-factory/v2/types.ts";

const ts = "2026-12-13T12:00:00.000Z";
const config = (preset: StorePresetKind) => ({ version: 1 as const, preset, createdAt: ts });
function fixture(t: TestContext) {
	const repo = mkdtempSync(join(tmpdir(), "pi-factory-presets-"));
	t.after(() => rmSync(repo, { recursive: true, force: true }));
	const file = (path: string) => join(repo, path);
	const read = (path: string) => readFileSync(file(path), "utf8");
	const write = (path: string, text: string) => {
		mkdirSync(dirname(file(path)), { recursive: true });
		writeFileSync(file(path), text);
	};
	return { repo, file, read, write, leases: new FileLeaseManager(file("locks")) };
}
const ticket = (key: string, other: Partial<UpsertTicketInput> = {}): UpsertTicketInput => ({
	key, name: "slug", title: `Title ${key}`, kind: "chore", status: "ready", ...other,
});
const subgraph: SubGraphSpec = { version: 1, id: "graph", label: "Subgraph", inputs: {}, outputs: {}, nodes: [], edges: [] };
const workflow: WorkflowSpec = { ...subgraph, id: "workflow", isolation: "read_research" };
const hash = sha256Hex(canonicalJson(workflow));
const checkpoint: FlowCheckpoint = { version: 1, flowId: "run", workflowId: workflow.id, workflowSha256: hash,
	isolation: workflow.isolation, status: "running", nodes: {}, tickets: {}, createdAt: ts, updatedAt: ts };

function memoryContract(store: ProjectStore, reopen: () => ProjectStore) {
	const finding = store.recordFinding({ date: "2026-12-13", claim: "Tests pass", commitSha: "a".repeat(40),
		verifiedBy: { kind: "test", ref: "scripts/check.sh", exitCode: 0, outputDigest: "ab".repeat(32) }, ticketKey: "E1-01", flowId: "run" });
	const draft = { date: "2026-12-13", title: "Decision", text: "Choice\nwith details", proposedBy: "agent", artifactSha256: hash,
		specTokens: "V1:box", ticketKey: "E1-01", flowId: "run", status: "settled", settledBy: "human", supersedesId: "forged" };
	const proposal = store.proposeDecision(draft);
	assert.equal(proposal.status, "provisional");
	assert.equal(proposal.settledBy, undefined);
	assert.equal(proposal.supersedesId, undefined);
	assert.equal(store.readReadyCard()?.counts.provisionalDecisions, 1);
	const action: SettleDecisionAction = { outcome: "settled", settledBy: "human", userWords: "approved" };
	assert.throws(() => store.settleDecision(proposal.id, { ...action, settledBy: "agent" } as unknown as SettleDecisionAction), /human/i);
	const first = store.settleDecision(proposal.id, action);
	assert.throws(() => store.settleDecision(proposal.id, action), /not_provisional/);
	const next = store.proposeDecision({ ...draft, title: "Revised" });
	const settled = store.settleDecision(next.id, { ...action, supersedesId: first.id });
	store.saveCheckpoint(checkpoint);
	const loaded = reopen();
	assert.deepEqual(loaded.loadCheckpoint(checkpoint.flowId), checkpoint);
	assert.deepEqual(loaded.listCheckpoints(), [checkpoint]);
	const snap = loaded.loadSnapshot();
	assert.deepEqual(snap.findings, [finding]);
	assert.deepEqual(snap.decisions.find(d => d.id === first.id), { ...first, supersededById: settled.id });
	assert.deepEqual(snap.decisions.find(d => d.id === settled.id), settled);
	assert.equal(loaded.readReadyCard()?.counts.provisionalDecisions, 0);
}

test("sqlite-git implements ProjectStore with an inline canonical brief, rollup, optimistic revisions and controlled memory", t => {
	const { repo, file, read, leases } = fixture(t);
	const store = openPresetStore(repo, leases, "sqlite-git");
	assert.ok(store instanceof SqliteGitStore);
	assert.equal(store.isInitialized(), false);
	assert.equal(store.readReadyCard(), undefined);
	assert.equal(existsSync(file(".factory")), false);
	store.init(config("sqlite-git"));
	assert.deepEqual(readProjectConfig(repo), config("sqlite-git"));
	assert.equal(read(".factory/.gitignore"), "runtime/\nlocal.db*\n");
	const reopen = () => openPresetStore(repo, leases);
	store.upsertTicket(ticket("E1", { kind: "epic", status: "draft" }));
	const a = store.upsertTicket(ticket("E1-01", { parentKey: "E1", expectedRev: 0, description: "Brief\nwith details", owns: ["src/a.ts"] }));
	const b = store.upsertTicket(ticket("E1-02", { parentKey: "E1", blockedBy: [a.key] }));
	assert.deepEqual(eligibleReadyTickets(store.loadSnapshot()), [a]);
	assert.throws(() => store.upsertTicket(ticket(a.key, { expectedRev: 0 })), /Revision conflict/);
	assert.throws(() => store.transitionTicket(a.key, "done", { expectedRev: 0 }), /Revision conflict/);
	assert.throws(() => store.transitionTicket("E1", "done"), /rollup container/);
	const original = read(".factory/export.jsonl");
	assert.throws(() => store.upsertTicket(ticket(a.key, { blockedBy: [b.key] })), /blocked_by_cycle/);
	assert.equal(read(".factory/export.jsonl"), original);
	const running = store.transitionTicket(a.key, "in_progress", { expectedRev: a.rev, assignedFlowId: "run", activePaneId: "%1" });
	assert.equal(running.rev, a.rev + 1);
	assert.equal(store.loadSnapshot().tickets.find(ticket => ticket.key === "E1")?.status, "in_progress");
	const finished = store.transitionTicket(a.key, "done", { activePaneId: undefined, publishedCommit: "tip" });
	assert.equal(finished.activePaneId, undefined);
	assert.equal(finished.assignedFlowId, "run");
	store.transitionTicket(b.key, "done");
	assert.equal(reopen().loadSnapshot().tickets.find(ticket => ticket.key === "E1")?.status, "done");
	const planned = store.upsertSprint({ id: "s1", name: "Sprint", status: "planned" });
	const active = store.upsertSprint({ id: "s1", name: "Sprint", status: "active", targetBranch: "factory/s1" });
	assert.equal(active.createdAt, planned.createdAt);
	assert.deepEqual(reopen().loadSnapshot().sprints, [active]);
	assert.equal(store.readReadyCard()?.activeSprint, "s1");
	store.saveWorkflowSpec(workflow);
	store.saveSubGraphSpec(subgraph);
	assert.deepEqual(reopen().listWorkflowSpecs(), [workflow]);
	assert.deepEqual(reopen().listSubGraphSpecs(), [subgraph]);
	assert.equal(reopen().isSpecApproved(workflow.id, hash), false);
	store.approveSpec(workflow.id, hash);
	assert.equal(reopen().isSpecApproved(workflow.id, hash), true);
	assert.equal(reopen().isSpecApproved(workflow.id, sha256Hex("changed")), false);
	memoryContract(store, reopen);
	assert.match(read(".factory/memory/STATE.md"), /workflow=`workflow`/);
	assert.match(read(".factory/memory/DECISIONS.md"), /User words:.*approved/);
	assert.match(read(".factory/memory/FINDINGS.md"), /Tests pass/);
	const lines = read(".factory/export.jsonl").trimEnd().split("\n");
	const rows = lines.map(line => JSON.parse(line));
	assert.deepEqual(lines, rows.map(canonicalJson));
	const keys = rows.map(row => `${row.kind}\0${row.id}`);
	assert.deepEqual(keys, [...keys].sort());
	assert.deepEqual(new Set(rows.map(row => row.kind)), new Set(["config", "tickets", "sprints", "findings", "decisions", "checkpoints", "approvedSpecs"]));
	assert.equal(rows.find(row => row.id === a.key).value.description, a.description);
	const preInit = read(".factory/export.jsonl");
	store.init(config("sqlite-git"));
	assert.equal(read(".factory/export.jsonl"), preInit);
});

test("sqlite-git reindexes deletion, corruption, tampering and external export edits; imported cycles are quarantined", t => {
	const { repo, read, write, file, leases } = fixture(t);
	const store = new SqliteGitStore(repo, leases);
	store.init(config("sqlite-git"));
	store.upsertTicket(ticket("A"));
	store.upsertTicket(ticket("B", { blockedBy: ["A"] }));
	store.upsertTicket(ticket("C"));
	const dbPath = file(".factory/local.db");
	const exportPath = ".factory/export.jsonl";
	const digest = () => sha256Hex(readFileSync(file(exportPath)));
	const inspect = (title: string) => {
		const db = new DatabaseSync(dbPath, { readOnly: true });
		try {
			assert.equal(db.prepare("SELECT value FROM meta WHERE key='export_sha256'").get()?.value, digest());
			assert.equal(JSON.parse(String(db.prepare("SELECT json FROM records WHERE kind='tickets' AND id='A'").get()?.json)).title, title);
		} finally { db.close(); }
	};
	rmSync(dbPath);
	const lock = leases.acquire("store");
	try {
		assert.equal(store.loadSnapshot().tickets.length, 3);
		assert.equal(existsSync(dbPath), false, "read the export without repairing under another owner's lease");
	} finally { lock.release(); }
	assert.equal(store.loadSnapshot().tickets.length, 3);
	inspect("Title A");
	write(".factory/local.db", "corrupt");
	assert.equal(store.loadSnapshot().tickets.length, 3);
	inspect("Title A");
	const db = new DatabaseSync(dbPath);
	try { db.exec("UPDATE records SET json='{}' WHERE id='A'"); }
	finally { db.close(); }
	assert.equal(store.loadSnapshot().tickets[0].title, "Title A");
	inspect("Title A");
	const rows = read(exportPath).trim().split("\n").map(line => JSON.parse(line));
	const external = rows.find(row => row.id === "A");
	Object.assign(external.value, { title: "Pulled", blockedBy: ["B"] });
	const raw = rows.map(canonicalJson).join("\n") + "\n";
	write(exportPath, raw);
	const reopened = openPresetStore(repo, leases);
	const pulled = reopened.loadSnapshot();
	assert.equal(pulled.tickets[0].title, "Pulled");
	assert.deepEqual(pulled.errors.map(err => [err.ticketKey, err.code]), [["A", "blocked_by_cycle"], ["B", "blocked_by_cycle"]]);
	assert.deepEqual(eligibleReadyTickets(pulled).map(t => t.key), ["C"]);
	assert.equal(read(exportPath), raw);
	inspect("Pulled");
	reopened.upsertTicket(ticket("A", { expectedRev: 1, blockedBy: [] }));
	assert.deepEqual(reopened.loadSnapshot().errors, []);
});

test("sqlite-git honors FlowManager config edits across reopen and uses the edited default for new flows", async t => {
	const { repo, file, read, leases } = fixture(t);
	execFileSync("git", ["init", "-q", repo]);
	execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "initial"]);
	const manager = new FlowManager(repo, { leases });
	manager.initProject({ preset: "sqlite-git", defaultTargetBranch: "factory/old" });
	const updated = manager.initProject({ defaultTargetBranch: "factory/next" });
	assert.equal(updated.defaultTargetBranch, "factory/next");
	const exported = read(".factory/export.jsonl").trim().split("\n").map(line => JSON.parse(line)).find(row => row.kind === "config");
	assert.deepEqual(exported.value, updated, "initProject synchronizes the canonical export immediately");
	assert.match(read(".factory/memory/STATE.md"), /factory\/next/);
	rmSync(file(".factory/local.db"));
	const reopened = new FlowManager(repo, { leases });
	assert.deepEqual(reopened.initProject(), updated);
	const flow = await reopened.runTicketFlow({ flowId: "config-test", executeTicket: async () => assert.fail("No tickets expected") });
	assert.equal(flow.targetRef, "refs/heads/factory/next");
});

test("sqlite-git reconciles independent config edits without relying on the disposable index", t => {
	const { repo, file, read, write, leases } = fixture(t);
	const store = new SqliteGitStore(repo, leases);
	const initial = { ...config("sqlite-git"), defaultTargetBranch: "factory/old" };
	store.init(initial);
	const marker = ".factory/config.json";
	const path = ".factory/export.jsonl";
	const readExportConfig = () => read(path).trim().split("\n").map(line => JSON.parse(line)).find(row => row.kind === "config");
	const edit = { ...config("sqlite-git"), reReviewPolicy: "always" as const };
	const oldExport = read(path);
	const lease = leases.acquire("store");
	try {
		write(marker, JSON.stringify(edit));
		assert.deepEqual(store.loadSnapshot().config, edit, "reads see explicit edits even when the caller already holds the lease");
		assert.equal(read(path), oldExport, "a contended reader cannot publish");
	} finally { lease.release(); }
	rmSync(file(".factory/local.db"));
	assert.throws(() => store.upsertTicket(ticket("T-01", { expectedRev: 1 })), /Revision conflict/);
	assert.equal(read(path), oldExport);
	store.upsertTicket(ticket("T-01"));
	assert.deepEqual(readExportConfig().value, edit, "writes fold in pending config updates, including removed keys");

	const pulled = { ...edit, defaultTargetBranch: "factory/pulled", reReviewPolicy: "code_delta" };
	const rows = read(path).trim().split("\n").map(line => JSON.parse(line));
	rows.find(row => row.kind === "config").value = pulled;
	write(path, rows.map(canonicalJson).join("\n") + "\n");
	rmSync(file(".factory/local.db"));
	assert.deepEqual(store.loadSnapshot().config, pulled, "an unchanged marker cannot hide a config change in the export");
	assert.deepEqual(readProjectConfig(repo), pulled, "export-only edits repair the marker used by the manager");
	assert.deepEqual(readExportConfig().value, pulled);
	write(marker, JSON.stringify(edit));
	store.refreshReadyCard();
	assert.deepEqual(readExportConfig().value, edit, "an explicit revert after mirroring is still a new edit");
	const db = new DatabaseSync(file(".factory/local.db"), { readOnly: true });
	try { assert.equal(db.prepare("SELECT value FROM meta WHERE key='export_sha256'").get()?.value, sha256Hex(read(path))); }
	finally { db.close(); }
});

test("sqlite-git ready card stays below 10 ms without opening the export, SQLite or Git", t => {
	const { repo, file, leases } = fixture(t);
	const store = new SqliteGitStore(repo, leases);
	store.init(config("sqlite-git"));
	store.upsertTicket(ticket("T-01"));
	const expected = store.refreshReadyCard();
	rmSync(file(".factory/local.db"));
	rmSync(file(".factory/export.jsonl"));
	const start = performance.now();
	const actual = store.readReadyCard();
	const duration = performance.now() - start;
	assert.deepEqual(actual, expected);
	assert.ok(duration < 10, `cached ready card took ${duration.toFixed(2)} ms`);
	assert.equal(existsSync(file(".factory/local.db")), false);
});

const nativeEpic = "# E1: Core\n\n**Status:** ticketed\n**Blocked by:** none\n**Own design session:** keep me\n**Settles:** none\n\n## Goal\n\nHuman epic prose.\n";
const requested = "# 01: Existing\n\n**Status:** todo\n**Blocked by:** none\n**Repo / branch:** local\n**Owns:** src/original.ts\n**Custom:** preserve\n\n## Goal\n\nOriginal text.\n\n## Context\n\nKeep this.\n\n## Acceptance\n\n## Boundaries\n\n## Verify\n\n## Escalate\n\n## Handoff\n\n## Notes\n\nExtra section.\n\n## Report\n\nHuman-authored report.\n";

test("trackercheck opens native tickets, updates only metadata in place, and keeps native board state and prose", t => {
	const { repo, read, write, leases } = fixture(t);
	const epic = "work/E1-core/epic.md";
	const path = "work/E1-core/tickets/01-slug.md";
	const source = requested.replaceAll("\n", "\r\n");
	write(epic, nativeEpic);
	write(path, source);
	write("work/E1-core/STATE.md", "# Handwritten state\n\nKeep this state.\n");
	const store = openPresetStore(repo, leases, "trackercheck");
	assert.ok(store instanceof TrackercheckStore);
	store.init(config("trackercheck"));
	assert.deepEqual(store.loadSnapshot().errors, []);
	assert.equal(store.readReadyCard()?.counts.ready, 1);
	const record = store.loadSnapshot().tickets.find(t => t.key === "E1-01")!;
	assert.equal(record.title, "Existing");
	assert.equal(record.status, "ready");
	assert.equal(record.parentKey, "E1");
	assert.equal(record.briefPath, path);
	assert.deepEqual(record.owns, ["src/original.ts"]);
	assert.match(record.description!, /Extra section/);
	const running = store.transitionTicket(record.key, "in_progress", { expectedRev: record.rev, activePaneId: "%2" });
	assert.equal(read(path), source.replace("**Status:** todo", "**Status:** active"));
	assert.equal(store.loadSnapshot().tickets[0].status, "in_progress");
	assert.equal(read(epic), nativeEpic);
	assert.match(read("work/E1-core/STATE.md"), /Keep this state/);
	const reopened = openPresetStore(repo, leases);
	assert.deepEqual(reopened.loadSnapshot().tickets.find(t => t.key === record.key), running);
	const dep = reopened.upsertTicket(ticket("E1-02", { parentKey: "E1", blockedBy: [record.key] }));
	assert.match(read(dep.briefPath!), /\*\*Blocked by:\*\* 01/);
	assert.equal(reopened.readReadyCard()?.counts.ready, 0);
	const blocked = reopened.transitionTicket(record.key, "needs_you");
	assert.match(read(path), /\*\*Status:\*\* blocked/);
	write(path, read(path).replace("**Owns:** src/original.ts", "**Owns:** src/external.ts"));
	assert.throws(() => reopened.transitionTicket(record.key, "done", { expectedRev: blocked.rev }), /Revision conflict/);
	const done = reopened.transitionTicket(record.key, "done");
	assert.deepEqual(done.owns, ["src/external.ts"]);
	assert.equal(reopened.readReadyCard()?.counts.ready, 1);
	const updated = reopened.upsertTicket({ ...ticket(record.key, { kind: record.kind, title: record.title }), status: undefined, owns: ["new.ts"], description: "New goal" });
	assert.equal(updated.description, "New goal");
	assert.equal(reopened.loadSnapshot().tickets.find(t => t.key === record.key)?.description, "New goal");
	assert.match(read(path), /\*\*Owns:\*\* new\.ts\r\n\*\*Custom:\*\* preserve/);
	assert.match(read(path), /New goal[\s\S]*Keep this\.[\s\S]*Extra section\.[\s\S]*Human-authored report\./);
});

test("trackercheck emits native epics and backlog with byte-capped briefs, and round-trips ledger data without clobbering prose", t => {
	const { repo, read, write, file, leases } = fixture(t);
	const store = new TrackercheckStore(repo, leases);
	write("planning/decisions.md", "# Decisions\n\nNative decision prose.\n");
	write("planning/findings.md", "# Findings\n\nNative finding prose.\n");
	store.init({ ...config("trackercheck"), trackerRoot: "planning" });
	const epic = store.upsertTicket(ticket("E1", { kind: "epic", name: "core" }));
	assert.equal(epic.briefPath, "planning/E1-core/epic.md");
	assert.match(read(epic.briefPath), /^# E1: /);
	assert.ok(existsSync(file("planning/E1-core/STATE.md")));
	const item = store.upsertTicket(ticket("T-01", { status: "draft", description: "Local brief" }));
	const path = item.briefPath!;
	assert.equal(path, "planning/backlog/tickets/01-slug.md");
	const before = read(path);
	assert.match(before, /^# 01: Title T-01/);
	assert.match(before, /\*\*Status:\*\* todo/);
	assert.match(before, /\*\*Factory draft:\*\* yes/);
	assert.deepEqual([...before.matchAll(/^## (.*)$/gm)].map(m => m[1]), ["Goal", "Context", "Acceptance", "Boundaries", "Verify", "Escalate", "Handoff", "Report"]);
	assert.equal(store.loadSnapshot().tickets.find(t => t.key === item.key)?.status, "draft");
	assert.throws(() => store.upsertTicket(ticket(item.key, { description: "é".repeat(2049) })), /4096 bytes/);
	assert.equal(read(path), before);
	assert.throws(() => store.upsertTicket(ticket("T-02", { description: "x".repeat(4100) })), /4096 bytes/);
	assert.ok(!existsSync(file("planning/backlog/tickets/02-slug.md")));
	write(path, before + "\n" + "after report ".repeat(1000));
	store.transitionTicket(item.key, "ready");
	assert.doesNotMatch(read(path), /\*\*Factory draft:\*\*/);
	assert.ok(Buffer.byteLength(read(path).split("\n## Report")[0]) <= 4096);
	assert.ok(read(path).length > 4096);
	memoryContract(store, () => openPresetStore(repo, leases));
	assert.match(read("planning/decisions.md"), /Native decision prose\.[\s\S]*User words:.*approved/);
	assert.match(read("planning/findings.md"), /Native finding prose\.[\s\S]*Tests pass/);
	assert.equal(read("planning/findings.md").match(/pi-factory:generated:start/g)?.length, 1);
});

test("presets reject path escapes before committing mutations", t => {
	const { file, repo, leases } = fixture(t);
	const sqlite = new SqliteGitStore(repo, leases);
	sqlite.init(config("sqlite-git"));
	assert.throws(() => sqlite.saveCheckpoint({ ...checkpoint, flowId: "../escape" }), /Invalid path ID/);
	assert.throws(() => sqlite.upsertTicket(ticket("T-01", { briefPath: "../escape.md" })), /Invalid store path/);
	assert.throws(() => sqlite.upsertTicket(ticket("T-01", { owns: ["../escape.md"] })), /must not contain/);
	mkdirSync(file("outside"));
	symlinkSync(file("outside"), file(".factory/workflows"));
	assert.throws(() => sqlite.saveWorkflowSpec(workflow), /Unsafe store path/);
	rmSync(file(".factory/local.db"));
	symlinkSync(file("outside"), file(".factory/local.db"));
	assert.throws(() => sqlite.loadSnapshot(), /Unsafe store path/);
	const other = fixture(t);
	const tracker = new TrackercheckStore(other.repo, other.leases);
	assert.throws(() => tracker.init({ ...config("trackercheck"), trackerRoot: "../escape" }), /Invalid store path/);
	tracker.init(config("trackercheck"));
	symlinkSync(file("outside"), other.file("work/backlog"));
	assert.throws(() => tracker.upsertTicket(ticket("T-01")), /Unsafe store path/);
	assert.equal(existsSync(file("outside/tickets")), false);
});

test("trackercheck adapter preserves the installed checker's native dialect and passes its real check", t => {
	const { repo, file, write, read, leases } = fixture(t);
	const binary = join(homedir(), ".local/bin/trackercheck");
	if (!existsSync(binary)) {
		assert.doesNotThrow(() => validateWithTrackercheckBin(file("work")));
		return;
	}
	write("work/E1-core/epic.md", nativeEpic);
	const path = "work/E1-core/tickets/01-slug.md";
	write(path, "# 01: Existing\n\n**Status:** ready\n**Blocked by:** none\n**Repo / branch:** local\n**Owns:** src/one.ts\n\n" +
		["What to build", "Decisions already made", "Context card", "Seams & tests", "Done when", "Out of scope / stop rules", "Report", "Review"]
			.map(section => `## ${section}\n\nKeep ${section}.\n`).join("\n"));
	execFileSync(binary, ["roadmap", "--root", repo, "--write"]);
	const store = new TrackercheckStore(repo, leases);
	store.init(config("trackercheck"));
	const before = read(path);
	store.transitionTicket("E1-01", "in_progress");
	assert.equal(read(path), before.replace("**Status:** ready", "**Status:** in-progress"));
	const added = store.upsertTicket(ticket("E1-02", { parentKey: "E1", blockedBy: ["E1-01"] }));
	assert.match(read(added.briefPath!), /## What to build/);
	assert.doesNotThrow(() => validateWithTrackercheckBin(file("work")));
});
