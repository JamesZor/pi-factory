/**
 * E4-01 — End-to-end V2 chaos, crash-recovery and multi-flow acceptance suite.
 *
 * Scenario 1: H0 -> H1 non-blocking HITL + a path-disjoint semantic regression caught by moved-base re-verification.
 * Scenario 2: dead-PID lease reclaim, checked-out target refusal, crash-after-CAS recovery.
 * Scenario 3: createV2Controller end-to-end across presets, controlled memory, mockup gate and session lifecycle.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createV2Controller, FlowManager } from "../extensions/pi-factory/v2/index.ts";
import { DISJOINT_TICKET_LOOP_WORKFLOW } from "../extensions/pi-factory/v2/flow/manager.ts";
import type { CandidateReviewer, TicketExecutor } from "../extensions/pi-factory/v2/flow/index.ts";
import { GitRefIntegrator, needsIntegrationReReview, parseWorktreeListPorcelainZ } from "../extensions/pi-factory/v2/git/index.ts";
import { FileLeaseManager } from "../extensions/pi-factory/v2/locks.ts";
import { closeActiveMockupServers, getActiveMockupSession } from "../extensions/pi-factory/v2/nodes/mockup-gate.ts";
import type { PublishCandidateInput } from "../extensions/pi-factory/v2/types.ts";

// Do not inherit the guard used when this suite runs inside a factory agent.
delete process.env.PI_FACTORY_CHILD;

function g(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function makeRepo(t: TestContext, files: Record<string, string> = { "README.md": "base\n" }, exclude = ""): string {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pf-v2-acc-"));
	t.after(async () => {
		await closeActiveMockupServers(cwd);
		for (const wt of parseWorktreeListPorcelainZ(g(cwd, "worktree", "list", "--porcelain", "-z"))) {
			if (wt.detached && path.basename(path.dirname(wt.path)).startsWith("pf-v2-worktree-")) {
				g(cwd, "worktree", "remove", "--force", wt.path);
				fs.rmSync(path.dirname(wt.path), { recursive: true, force: true });
			}
		}
		fs.rmSync(cwd, { recursive: true, force: true });
	});
	g(cwd, "init", "-q", "-b", "main");
	g(cwd, "config", "user.name", "Acceptance test");
	g(cwd, "config", "user.email", "test@example.com");
	g(cwd, "config", "commit.gpgsign", "false");
	fs.appendFileSync(path.join(cwd, ".git/info/exclude"), `\n/.factory/\n${exclude}`);
	for (const [file, text] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
		fs.writeFileSync(path.join(cwd, file), text);
	}
	g(cwd, "add", "-A");
	g(cwd, "commit", "-qm", "initial");
	return cwd;
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until(cond: () => boolean, what: string): Promise<void> {
	for (let i = 0; i < 500; i++) { if (cond()) return; await sleep(20); }
	throw new Error(`timed out waiting for ${what}`);
}
const ticketRow = (key: string, owns: string[], blockedBy: string[] = []) => JSON.stringify({
	key, name: key.toLowerCase(), title: `Build ${key}`, kind: "feature", status: "ready", blockedBy, owns, sprint: "s1" });
const status = (manager: FlowManager, key: string) => manager.store.loadSnapshot().tickets.find(t => t.key === key)!;

// ── Scenario 1 ──────────────────────────────────────────────────────────────────────────

const MATH_V0 = "export function compute(x) { return x * 2; }\n";
const MATH_V1 = "export function compute(x, requiredSalt) {\n\tif (requiredSalt === undefined) throw new Error(\"requiredSalt is required\");\n\treturn x * 2 + String(requiredSalt).length;\n}\n";
const USE_IDLE = "import { compute } from \"../callee/math.mjs\";\nconsole.log(typeof compute);\n";
const useCalling = (call: string) => `import { compute } from "../callee/math.mjs";\nconsole.log(${call});\n`;

test("Scenario 1: non-blocking HITL on H0, H1 published by a disjoint ticket, semantic regression caught on the moved base, then H2 lands", async t => {
	const cwd = makeRepo(t, { "README.md": "base\n", "src/callee/math.mjs": MATH_V0, "src/caller/use.mjs": USE_IDLE });
	const flowId = "v2-acc";
	const target = `refs/heads/factory/${flowId}`;
	const manager = new FlowManager(cwd);
	manager.initProject({ defaultTargetBranch: target });
	manager.importTicketsJsonl([ticketRow("E1-03", ["src/caller/"]), ticketRow("E1-04", ["src/callee/"])].join("\n"));
	const h0 = g(cwd, "rev-parse", "main");

	const reviews: Record<string, boolean> = {};
	const reviewCandidate: CandidateReviewer = ({ ticket, integrationReReview }) => { reviews[ticket.key] = integrationReReview; return { ok: true }; };
	const checkCommand = "node src/caller/use.mjs";
	let active = 0, peak = 0;
	const run1: TicketExecutor = async (ticket, head, dir) => {
		assert.equal(head, h0);
		peak = Math.max(peak, ++active);
		try {
			if (ticket.key === "E1-03") {
				fs.writeFileSync(path.join(dir, "src/caller/use.mjs"), useCalling("compute(2)"));
				await until(() => g(cwd, "rev-parse", target) !== h0, "E1-04 to publish H1");
				// The human-in-the-loop pause is non-blocking: this worktree is still pinned to H0, untouched by H1.
				assert.equal(g(dir, "rev-parse", "HEAD"), h0);
				assert.equal(g(dir, "diff", "--name-only"), "src/caller/use.mjs");
				assert.equal(fs.readFileSync(path.join(dir, "src/callee/math.mjs"), "utf8"), MATH_V0);
				return { status: "needs_you", reason: "tmux HITL: confirm the caller API" };
			}
			// Let E1-03 start so the two really overlap in time.
			await until(() => active === 2, "E1-03 to run concurrently");
			fs.writeFileSync(path.join(dir, "src/callee/math.mjs"), MATH_V1);
		} finally { active--; }
	};
	const cp1 = await manager.runTicketFlow({ flowId, workflowId: DISJOINT_TICKET_LOOP_WORKFLOW.id, executeTicket: run1, checkCommand, reviewCandidate });
	assert.equal(cp1.status, "needs_you");
	assert.match(cp1.lastError!, /E1-03: tmux HITL/);
	assert.equal(peak, 2);
	const h1 = g(cwd, "rev-parse", target);
	assert.equal(cp1.tickets["E1-04"].publishedCommit, h1);
	assert.equal(g(cwd, "rev-parse", `${h1}^`), h0);
	assert.equal(status(manager, "E1-04").status, "done");
	assert.equal(status(manager, "E1-03").status, "needs_you");
	assert.deepEqual(reviews, { "E1-04": false });
	const parked = cp1.tickets["E1-03"].worktreePath!;
	assert.equal(g(parked, "rev-parse", "HEAD"), h0, "the parked worktree stays on H0");

	// replayCandidate cleanly replays H0 -> S onto H1: the Owns: are disjoint and src/callee/ is untouched.
	const integrator = new GitRefIntegrator({ repoRoot: cwd, leases: manager.leases });
	const snapshotTree = await integrator.snapshotWorktreeTree(parked);
	const replay = await integrator.replayCandidate({ ticketKey: "E1-03", baseHead: h0, snapshotTree, targetHead: h1, owns: ["src/caller/"] });
	assert.ok(replay.ok, JSON.stringify(replay));
	assert.equal(replay.intent.expectedOld, h1);
	assert.deepEqual(replay.changedPaths, ["src/caller/use.mjs"]);
	assert.deepEqual(replay.upstreamPaths, ["src/callee/math.mjs"]);
	assert.equal(g(cwd, "show", `${replay.intent.candidate}:src/callee/math.mjs`), MATH_V1.trim());
	assert.match(g(cwd, "show", `${replay.intent.candidate}:src/caller/use.mjs`), /compute\(2\)/);
	assert.equal(g(cwd, "rev-parse", target), h1, "replay never moves the target ref");
	// math.mjs is outside .factory/, so a moved base forces integration re-review even with a check command.
	assert.equal(needsIntegrationReReview(replay.upstreamPaths, { baseMoved: true, hasCheckCommand: true }), true);
	assert.equal(needsIntegrationReReview([".factory/memory/STATE.md"], { baseMoved: true, hasCheckCommand: true }), false);

	// Resume E1-03 from its H0 intent (crash after intent save, before CAS). FlowManager must re-verify on H1.
	const intentOnH0 = await integrator.replayCandidate({ ticketKey: "E1-03", baseHead: h0, snapshotTree, targetHead: h0, owns: ["src/caller/"] });
	assert.ok(intentOnH0.ok);
	const e103 = status(manager, "E1-03");
	manager.store.transitionTicket("E1-03", "in_progress", { expectedRev: e103.rev, assignedFlowId: flowId });
	const saved = manager.store.loadCheckpoint(flowId)!;
	Object.assign(saved.tickets["E1-03"], { status: "in_progress", baseHead: h0, snapshotTree, publishIntent: intentOnH0.intent });
	manager.store.saveCheckpoint(saved);
	const reviewed: string[] = [];
	const neverRebuild: TicketExecutor = ticket => { assert.fail(`${ticket.key} must not be re-executed during recovery`); };
	const cp2 = await manager.runTicketFlow({ flowId, workflowId: DISJOINT_TICKET_LOOP_WORKFLOW.id, executeTicket: neverRebuild, checkCommand,
		reviewCandidate: c => { reviewed.push(c.ticket.key); return { ok: true }; } });
	assert.equal(cp2.status, "needs_you");
	assert.match(cp2.lastError!, /E1-03: .*Mechanical check failed/s);
	assert.match(cp2.tickets["E1-03"].lastError!, /requiredSalt is required/);
	assert.equal(g(cwd, "rev-parse", target), h1, "the regression is refused, nothing published");
	assert.equal(cp2.tickets["E1-03"].publishIntent, undefined, "a refused candidate leaves no stale intent");
	assert.deepEqual(reviewed, [], "the mechanical gate rejects before any reviewer runs");
	assert.equal(status(manager, "E1-03").status, "needs_you");

	// Fix the caller (compute(2, "ok")), re-run: publishes H2 cleanly onto the flow ref.
	const stale = status(manager, "E1-03");
	manager.store.transitionTicket("E1-03", "ready", { expectedRev: stale.rev, lastError: undefined });
	const seen: string[] = [];
	const fixed: TicketExecutor = (ticket, head, dir) => {
		seen.push(ticket.key);
		assert.equal(head, h1);
		assert.equal(fs.readFileSync(path.join(dir, "src/callee/math.mjs"), "utf8"), MATH_V1);
		fs.writeFileSync(path.join(dir, "src/caller/use.mjs"), useCalling("compute(2, \"ok\")"));
	};
	const cp3 = await manager.runTicketFlow({ flowId, workflowId: DISJOINT_TICKET_LOOP_WORKFLOW.id, executeTicket: fixed, checkCommand, reviewCandidate });
	assert.equal(cp3.status, "completed", cp3.lastError);
	assert.deepEqual(seen, ["E1-03"]);
	const h2 = g(cwd, "rev-parse", target);
	assert.equal(cp3.tickets["E1-03"].publishedCommit, h2);
	assert.equal(g(cwd, "rev-parse", `${h2}^`), h1);
	assert.equal(status(manager, "E1-03").status, "done");
	assert.match(g(cwd, "show", `${target}:src/caller/use.mjs`), /compute\(2, "ok"\)/);

	// Land: main fast-forwards to H2 and the checkout runs green.
	assert.equal(g(cwd, "rev-parse", "main"), h0);
	const landed = await manager.landFlow(flowId, "main");
	assert.ok(landed.ok, JSON.stringify(landed));
	assert.equal(g(cwd, "rev-parse", "main"), h2);
	assert.equal(execFileSync("node", ["src/caller/use.mjs"], { cwd, encoding: "utf8" }).trim(), "6");
	assert.equal(fs.existsSync(path.join(manager.leases.locksDir, `flow-${flowId}.lock`)), false);
});

// ── Scenario 2 ──────────────────────────────────────────────────────────────────────────

test("Scenario 2a: dead-PID lease dirs are reclaimed; live-PID lease dirs are never stolen", async t => {
	const locksDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-v2-acc-locks-"));
	t.after(() => fs.rmSync(locksDir, { recursive: true, force: true }));
	const leases = new FileLeaseManager(locksDir, { acquireTimeoutMs: 100 });
	const plant = (name: string, pid: number) => {
		const dir = path.join(locksDir, `${name}.lock`);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "owner.json"), JSON.stringify({ pid, host: os.hostname(), createdAt: new Date().toISOString(), token: `tok-${name}`, name }));
		return dir;
	};
	// A real, reaped child PID is guaranteed dead on this host.
	const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
	assert.ok(deadPid > 0);
	plant("dead", deadPid);
	const reclaimed = leases.tryAcquire("dead");
	assert.ok(reclaimed, "a lock owned by a dead local PID is reclaimed");
	assert.equal(JSON.parse(fs.readFileSync(path.join(locksDir, "dead.lock/owner.json"), "utf8")).pid, process.pid);
	reclaimed.release();
	assert.equal(fs.existsSync(path.join(locksDir, "dead.lock")), false);

	const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
	t.after(() => { child.kill("SIGKILL"); });
	assert.ok(child.pid);
	for (const [name, pid] of [["live-child", child.pid], ["live-self", process.pid]] as const) {
		const dir = plant(name, pid);
		assert.equal(leases.tryAcquire(name), undefined, `${name} must not be stolen`);
		assert.throws(() => leases.acquire(name), /Timed out acquiring lease/);
		assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "owner.json"), "utf8")).pid, pid);
	}
	// Once the child dies its lock becomes reclaimable.
	child.kill("SIGKILL");
	await new Promise(resolve => child.once("exit", resolve));
	const afterDeath = leases.tryAcquire("live-child");
	assert.ok(afterDeath);
	afterDeath.release();
});

test("Scenario 2b: ensureTargetRef fails closed when the target branch is checked out", async t => {
	const cwd = makeRepo(t);
	const integrator = new GitRefIntegrator({ repoRoot: cwd });
	const refused = await integrator.ensureTargetRef("main");
	assert.equal(refused.ok, false);
	assert.equal(!refused.ok && refused.code, "target_checked_out");
	const created = await integrator.ensureTargetRef("factory/ok");
	assert.ok(created.ok && created.created);
	// FlowManager surfaces the same refusal rather than building on a checked-out branch.
	const manager = new FlowManager(cwd);
	manager.initProject();
	await assert.rejects(() => manager.runTicketFlow({ flowId: "bad", targetBranch: "main", executeTicket: () => assert.fail("must not run") }), /target_checked_out/);
});

test("Scenario 2c: a crash after the CAS advanced the flow ref reconciles idempotently without re-running the builder", async t => {
	const cwd = makeRepo(t);
	const flowId = "crash-flow";
	const target = `refs/heads/factory/${flowId}`;
	const setup = new FlowManager(cwd);
	setup.initProject({ defaultTargetBranch: target });
	setup.importTicketsJsonl([ticketRow("T-01", ["t-01.txt"]), ticketRow("T-02", ["t-02.txt"], ["T-01"])].join("\n"));
	const results: boolean[] = [];
	class CrashAfterPublish extends GitRefIntegrator {
		override async publishCandidate(input: PublishCandidateInput) {
			const result = await super.publishCandidate(input);
			assert.ok(result.ok);
			results.push(result.alreadyPublished);
			if (results.length === 1) throw new Error("power loss after CAS");
			return result;
		}
	}
	const integrator = new CrashAfterPublish({ repoRoot: cwd, leases: setup.leases });
	const manager = new FlowManager(cwd, { integrator });
	const executed: string[] = [];
	const executeTicket: TicketExecutor = (ticket, _head, dir) => { executed.push(ticket.key); fs.writeFileSync(path.join(dir, `${ticket.key.toLowerCase()}.txt`), `${ticket.key}\n`); };
	const opts = { flowId, executeTicket };

	const crashed = await manager.runTicketFlow(opts);
	assert.equal(crashed.status, "failed");
	assert.match(crashed.lastError!, /power loss after CAS/);
	const candidate = crashed.tickets["T-01"].publishIntent?.candidate;
	assert.ok(candidate, "publishIntent was saved in the checkpoint before the CAS");
	assert.equal(g(cwd, "rev-parse", target), candidate, "the flow ref already advanced");
	assert.equal(status(manager, "T-01").status, "in_progress", "the store never saw the publish");

	const recovered = await new FlowManager(cwd, { integrator }).runTicketFlow(opts);
	assert.equal(recovered.status, "completed", recovered.lastError);
	assert.deepEqual(results.slice(0, 2), [false, true], "recovery observed alreadyPublished: true");
	assert.deepEqual(executed, ["T-01", "T-02"], "T-01 was not rebuilt; dependent T-02 was released");
	assert.equal(recovered.tickets["T-01"].publishedCommit, candidate);
	assert.equal(recovered.tickets["T-01"].publishIntent, undefined);
	assert.equal(status(manager, "T-01").status, "done");
	assert.equal(status(manager, "T-02").status, "done");
	assert.equal(g(cwd, "rev-parse", `${target}^`), candidate);
	assert.equal(g(cwd, "rev-list", "--count", `main..${target}`), "2");
});

// ── Scenario 3 ──────────────────────────────────────────────────────────────────────────

function uiHarness(cwd: string) {
	const widgets: Array<{ key: string; value: unknown }> = [];
	const notices: Array<{ text: string; level?: string }> = [];
	const ctx = { cwd, hasUI: true, ui: {
		setWidget: (key: string, value: unknown) => widgets.push({ key, value }),
		notify: (text: string, level?: string) => notices.push({ text, level }),
	} } as unknown as ExtensionContext;
	const card = () => {
		const last = widgets.at(-1);
		assert.ok(last?.value, "a ready-card widget is installed");
		return (last.value as () => { render(width: number): string[] })().render(120);
	};
	return { ctx, widgets, notices, card };
}
const errors = (notices: Array<{ text: string; level?: string }>) => notices.filter(n => n.level === "error").map(n => n.text);

test("Scenario 3a: git-hybrid controller end-to-end: init, quick ticket, mockup gate, controlled memory, board, manager, land, shutdown", async t => {
	const cwd = makeRepo(t, { "README.md": "base\n" }, "/mockup/\n");
	fs.mkdirSync(path.join(cwd, "mockup"));
	fs.writeFileSync(path.join(cwd, "mockup/demo.html"), "<!doctype html><title>Demo workbench</title><h1>V1 box-swimlanes</h1>\n");
	const { ctx, widgets, notices, card } = uiHarness(cwd);
	const controller = createV2Controller();

	controller.onSessionStart(ctx);
	assert.deepEqual(widgets, [], "uninitialized repos get zero ceremony");
	await controller.handleCommand("init", "--preset git-hybrid", ctx);
	assert.match(notices.at(-1)!.text, /initialized \(git-hybrid\)/);

	// add-ticket refreshes the live card immediately.
	await controller.handleCommand("add-ticket", "--quick --key T-01 --title \"Acceptance ticket\" --owns src/a.mjs", ctx);
	assert.deepEqual(errors(notices), []);
	assert.equal(card().length, 3);
	assert.match(card().join("\n"), /1 ready/);

	// mockup: read-only loopback server, lock settles a human decision and closes the server.
	await controller.handleCommand("mockup", "mockup/demo.html", ctx);
	assert.deepEqual(errors(notices), []);
	const session = getActiveMockupSession(cwd);
	assert.ok(session, "preview server is active");
	const served = await fetch(session.server.url);
	assert.equal(served.status, 200);
	assert.match(await served.text(), /Demo workbench/);
	await controller.handleCommand("mockup", "lock V1:box-swimlanes | V2:split-accordion", ctx);
	assert.deepEqual(errors(notices), []);
	assert.equal(getActiveMockupSession(cwd), undefined, "lock closes the preview");
	const manager = new FlowManager(cwd);
	const locked = manager.store.loadSnapshot().decisions.find(d => d.specTokens === "V1:box-swimlanes | V2:split-accordion");
	assert.equal(locked?.status, "settled");
	assert.equal(locked?.settledBy, "human");

	// Reopen, then session shutdown must deterministically close the loopback server and remove the widget.
	await controller.handleCommand("mockup", "mockup/demo.html", ctx);
	const reopened = getActiveMockupSession(cwd);
	assert.ok(reopened);
	const url = reopened.server.url;
	assert.equal((await fetch(url)).status, 200);
	await controller.onSessionShutdown();
	assert.equal(getActiveMockupSession(cwd), undefined);
	await assert.rejects(() => fetch(url), "the loopback server no longer accepts connections");
	assert.deepEqual(widgets.at(-1), { key: "pi-factory-v2", value: undefined });

	// A new session re-installs the card from the cache; provisional decisions: agents cannot self-settle.
	controller.onSessionStart(ctx);
	const proposal = manager.store.proposeDecision({ date: "2026-12-13", title: "Adopt tri-ledger", text: "Use it.", proposedBy: "agent:builder" });
	assert.equal(proposal.status, "provisional");
	assert.throws(() => manager.store.settleDecision(proposal.id, { outcome: "settled", settledBy: "agent" } as never), /human/i);
	assert.equal(manager.store.loadSnapshot().decisions.find(d => d.id === proposal.id)?.status, "provisional");
	await controller.handleCommand("memory", "", ctx);
	assert.match(card().join("\n"), /1 inbox/);
	await controller.handleCommand("memory", `settle ${proposal.id}`, ctx);
	assert.deepEqual(errors(notices), []);
	const settled = manager.store.loadSnapshot().decisions.find(d => d.id === proposal.id)!;
	assert.equal(settled.status, "settled");
	assert.equal(settled.settledBy, "human");
	assert.doesNotMatch(card().join("\n"), /inbox/);
	assert.match(fs.readFileSync(path.join(cwd, ".factory/memory/DECISIONS.md"), "utf8"), /Adopt tri-ledger/);

	// Run + land through the controller; board/manager render the result; the card shows 1 done after land.
	const flowId = "acc-ui";
	const cp = await manager.runTicketFlow({ flowId, targetBranch: `factory/${flowId}`,
		executeTicket: (_t, _h, dir) => { fs.mkdirSync(path.join(dir, "src"), { recursive: true }); fs.writeFileSync(path.join(dir, "src/a.mjs"), "export const a = 1;\n"); } });
	assert.equal(cp.status, "completed", cp.lastError);
	await controller.handleCommand("board", "", ctx);
	assert.match(notices.at(-1)!.text, /T-01 \[done\]/);
	await controller.handleCommand("manager", "", ctx);
	assert.match(notices.at(-1)!.text, /acc-ui \[completed\]/);
	await controller.handleCommand("land", "", ctx);
	assert.match(notices.at(-1)!.text, /landed acc-ui/);
	assert.equal(g(cwd, "rev-parse", "main"), g(cwd, "rev-parse", `refs/heads/factory/${flowId}`));
	assert.match(card().join("\n"), /1 done/);
	assert.deepEqual(errors(notices), []);
	await controller.onSessionShutdown();
	assert.deepEqual(widgets.at(-1), { key: "pi-factory-v2", value: undefined });
});

test("Scenario 3b: sqlite-git rebuilds its disposable .factory/local.db after deletion", async t => {
	const cwd = makeRepo(t);
	const { ctx, notices, card } = uiHarness(cwd);
	const controller = createV2Controller();
	await controller.handleCommand("init", "--preset sqlite-git", ctx);
	await controller.handleCommand("add-ticket", "--quick --key T-01 --title \"Indexed ticket\"", ctx);
	await controller.handleCommand("add-ticket", "--quick --key T-02 --title \"Second ticket\" --blocked-by T-01", ctx);
	assert.deepEqual(errors(notices), []);
	assert.match(card().join("\n"), /sqlite-git/);
	const db = path.join(cwd, ".factory/local.db");
	assert.ok(fs.existsSync(db));
	fs.rmSync(db, { force: true });
	fs.rmSync(`${db}-wal`, { force: true });
	fs.rmSync(`${db}-shm`, { force: true });
	assert.equal(fs.existsSync(db), false);
	await controller.handleCommand("board", "", ctx);
	assert.deepEqual(errors(notices), []);
	assert.match(notices.at(-1)!.text, /T-02/);
	assert.ok(fs.existsSync(db), "local.db was rebuilt from the canonical export");
	assert.deepEqual(new FlowManager(cwd).store.loadSnapshot().tickets.map(x => x.key).sort(), ["T-01", "T-02"]);
	assert.equal(fs.readFileSync(path.join(cwd, ".factory/.gitignore"), "utf8"), "runtime/\nlocal.db*\n");
});

test("Scenario 3c: trackercheck preserves native '# 01: Title' / '**Status:**' markdown prose", async t => {
	const cwd = makeRepo(t);
	const { ctx, notices } = uiHarness(cwd);
	const controller = createV2Controller();
	await controller.handleCommand("init", "--preset trackercheck", ctx);
	await controller.handleCommand("add-ticket", "--quick --key T-01 --title \"Native ticket\"", ctx);
	assert.deepEqual(errors(notices), []);
	const brief = (fs.readdirSync(cwd, { recursive: true }) as string[]).map(String)
		.find(p => /backlog\/tickets\/01-[^/]+\.md$/.test(p));
	assert.ok(brief, "a native backlog ticket file exists");
	const file = path.join(cwd, brief);
	const original = fs.readFileSync(file, "utf8");
	assert.match(original, /^# 01: Native ticket/);
	assert.match(original, /\*\*Status:\*\* todo/);
	// A human edits the prose; later Factory mutations must not clobber it.
	const edited = original.replace("## Report", "## Report\n\nHuman-authored report that must survive.") ;
	assert.notEqual(edited, original);
	fs.writeFileSync(file, edited);
	const manager = new FlowManager(cwd);
	manager.store.transitionTicket("T-01", "in_progress", { expectedRev: status(manager, "T-01").rev });
	const after = fs.readFileSync(file, "utf8");
	assert.match(after, /^# 01: Native ticket/);
	assert.match(after, /Human-authored report that must survive\./);
	assert.doesNotMatch(after, /\*\*Status:\*\* todo/);
	assert.match(after, /\*\*Status:\*\* \S+/);
	await controller.handleCommand("board", "", ctx);
	assert.deepEqual(errors(notices), []);
});

test("Scenario 4: Alt+I (inspect) and Alt+M (board) SSH/tmux-safe shortcuts register alongside Alt+W and Alt+Shift+W", async t => {
	const mod = (await import("../extensions/pi-factory/index.ts")).default;
	const shortcuts = new Map<string, { description?: string; handler: (ctx: unknown) => Promise<void> | void }>();
	mod({
		on() {},
		registerShortcut(key: string, opts: { description?: string; handler: (ctx: unknown) => Promise<void> | void }) {
			shortcuts.set(key, opts);
		},
		registerCommand() {},
		registerTool() {},
		sendMessage() {},
	} as never);
	assert.ok(shortcuts.has("alt+w"));
	assert.ok(shortcuts.has("alt+i"));
	assert.ok(shortcuts.has("alt+m"));
	assert.ok(shortcuts.has("alt+shift+w"));

	const cwd = makeRepo(t);
	const { ctx, notices } = uiHarness(cwd);
	await shortcuts.get("alt+m")!.handler(ctx);
	assert.match(notices.at(-1)?.text ?? "", /not initialized/i);
	new FlowManager(cwd).initProject({ preset: "git-hybrid" });
	notices.length = 0;
	await shortcuts.get("alt+m")!.handler({ ...ctx, hasUI: false });
	assert.deepEqual(errors(notices), []);
	assert.match(notices.at(-1)?.text ?? "", /no tickets/i);

	// Verify frameModalOverlay draws opaque rounded borders across every column (zero bleed-through)
	const { frameModalOverlay } = await import("../extensions/pi-factory/ui/overlay.ts");
	const { visibleWidth } = await import("@earendil-works/pi-tui");
	const framed = frameModalOverlay(
		(iw) => [`Header (${iw})`, "Short\x1b[0m line", "Footer"],
		60,
		{
			fg: (_c, s) => s,
			bold: (s) => s,
			bg: (_c, s) => `\x1b[48;2;24;26;32m${s}\x1b[49m`,
		},
	);
	assert.ok(framed[0]?.startsWith("╭") && framed[0]?.endsWith("╮"));
	assert.ok(framed.at(-1)?.startsWith("╰") && framed.at(-1)?.endsWith("╯"));
	for (const row of framed) {
		assert.equal(visibleWidth(row), 60, "every modal row spans exact full width so underlying pane text never bleeds through");
	}
	assert.ok(framed[2]?.includes("\x1b[0m\x1b[48;2;24;26;32m"), "background surface fill re-asserts across mid-line SGR resets");
});

