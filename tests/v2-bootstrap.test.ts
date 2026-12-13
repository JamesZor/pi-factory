import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import piFactory from "../extensions/pi-factory/index.ts";
import { createV2Controller, FlowManager, V2_WIDGET_KEY } from "../extensions/pi-factory/v2/index.ts";
import { GitRefIntegrator, parseWorktreeListPorcelainZ } from "../extensions/pi-factory/v2/git/index.ts";
import type { TicketExecutor } from "../extensions/pi-factory/v2/flow/index.ts";
import type { PublishCandidateInput } from "../extensions/pi-factory/v2/types.ts";

// Do not inherit the guard used when this suite runs in a factory agent.
delete process.env.PI_FACTORY_CHILD;
const target = "refs/heads/factory/test-sprint";
const flowId = "test-sprint";

function g(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function makeRepo(t: TestContext): string {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pf-v2-bootstrap-"));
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
	g(cwd, "config", "user.name", "Bootstrap test");
	g(cwd, "config", "user.email", "test@example.com");
	g(cwd, "config", "commit.gpgsign", "false");
	// Keep Manager metadata local in this fixture so main is clean at land time.
	fs.appendFileSync(path.join(cwd, ".git/info/exclude"), "\n/.factory/\n");
	fs.writeFileSync(path.join(cwd, "README.md"), "base\n");
	g(cwd, "add", "README.md");
	g(cwd, "commit", "-qm", "initial");
	return cwd;
}

function ui(cwd: string) {
	const widgets: Array<{ key: string; value: unknown }> = [];
	const notices: string[] = [];
	const ctx = { cwd, hasUI: true, ui: {
		setWidget: (key: string, value: unknown) => widgets.push({ key, value }),
		notify: (text: string) => notices.push(text),
	} } as unknown as ExtensionContext;
	return { ctx, widgets, notices };
}

const ticket = (key: string, blockedBy: string[] = []) => ({ key, name: key.toLowerCase(), title: `Build ${key}`, kind: "feature",
	status: "ready", blockedBy, owns: [`${key}.txt`], sprint: "s1" });
const jsonl = (...tickets: ReturnType<typeof ticket>[]) => tickets.map(t => JSON.stringify(t)).join("\n");

function builder(manager: FlowManager, seen: string[]): TicketExecutor {
	return (t, head, dir) => {
		seen.push(t.key);
		assert.equal(t.status, "in_progress");
		assert.equal(t.worktreePath, dir);
		assert.equal(g(dir, "rev-parse", "HEAD"), head);
		assert.equal(g(dir, "branch", "--show-current"), "");
		assert.notEqual(dir, manager.repoRoot);
		assertIdleShortLeases(manager);
		assert.ok(fs.existsSync(path.join(manager.leases.locksDir, `flow-${flowId}.lock`)));
		for (const key of t.blockedBy) assert.ok(fs.existsSync(path.join(dir, `${key}.txt`)));
		fs.writeFileSync(path.join(dir, `${t.key}.txt`), `${t.key}\n`);
	};
}

function assertIdleShortLeases(manager: FlowManager) {
	for (const lease of ["store", "publish"]) assert.equal(fs.existsSync(path.join(manager.leases.locksDir, `${lease}.lock`)), false);
}

function checkCommand(cwd: string, manager: FlowManager): string {
	return `test ! -d '${manager.leases.locksDir}/store.lock' && test ! -d '${manager.leases.locksDir}/publish.lock' && ` +
		`test -z "$(git branch --show-current)" && git rev-parse HEAD >> '${path.join(cwd, ".git/checks")}'`;
}

function checked(cwd: string): string[] {
	return fs.readFileSync(path.join(cwd, ".git/checks"), "utf8").trim().split("\n");
}

test("uninitialized startup never opens a manager, writes files, or installs widgets", t => {
	const cwd = makeRepo(t);
	const { ctx, widgets, notices } = ui(cwd);
	const before = fs.readdirSync(cwd, { recursive: true }).sort();
	let opens = 0;
	const controller = createV2Controller({ openManager: () => { opens++; throw new Error("unexpected startup manager"); } });
	controller.onSessionStart(ctx);
	controller.onSessionShutdown();
	assert.equal(opens, 0);
	assert.deepEqual(fs.readdirSync(cwd, { recursive: true }).sort(), before);
	assert.deepEqual(widgets, []);
	assert.deepEqual(notices, []);
});

test("/factory cutover initializes/imports, renders a ready card, builds a DAG off main, and lands", async t => {
	const cwd = makeRepo(t);
	const { ctx, widgets, notices } = ui(cwd);
	let command!: (args: string, context: ExtensionContext) => Promise<void>;
	let start!: (event: unknown, context: ExtensionContext) => void;
	let shutdown!: () => void;
	piFactory({ on: (event: string, callback: typeof start) => {
		if (event === "session_start") start = callback;
		if (event === "session_shutdown") shutdown = () => callback({}, ctx);
	}, registerCommand: (_name: string, registration: { handler: typeof command }) => { command = registration.handler; },
	registerShortcut() {}, registerTool() {} } as unknown as ExtensionAPI);
	start({}, ctx);
	assert.equal(widgets.length, 0);
	await command("init --preset git-hybrid", ctx);
	assert.match(notices.at(-1)!, /initialized \(git-hybrid\)/);
	for (const file of ["STATE", "DECISIONS", "FINDINGS"]) assert.ok(fs.existsSync(path.join(cwd, `.factory/memory/${file}.md`)));
	fs.writeFileSync(path.join(cwd, ".git/tickets.jsonl"), jsonl(ticket("T-03"), ticket("T-01"), ticket("T-02", ["T-01"])));
	await command("import .git/tickets.jsonl", ctx);
	assert.match(notices.at(-1)!, /imported 3/);
	const widget = widgets.at(-1)!;
	assert.equal(widget.key, V2_WIDGET_KEY);
	const render = (widget.value as () => { render(width: number): string[] })().render;
	assert.equal(render(80).length, 3);
	assert.match(render(80).join("\n"), /2 ready[^\n]*\nNext: T-03/);
	assert.match(fs.readFileSync(path.join(cwd, ".factory/memory/STATE.md"), "utf8"), /Total: \*\*3\*\*/);
	await command("board", ctx);
	assert.match(notices.at(-1)!, /T-02 \[ready\]/);
	await command("memory", ctx);
	assert.match(notices.at(-1)!, /0 findings/);

	const manager = new FlowManager(cwd);
	const original = g(cwd, "rev-parse", "HEAD");
	const index = fs.readFileSync(path.join(cwd, ".git/index"));
	const seen: string[] = [];
	const cp = await manager.runTicketFlow({ flowId, targetBranch: target, sprint: "s1", executeTicket: builder(manager, seen), checkCommand: checkCommand(cwd, manager) });
	assert.equal(cp.status, "completed", cp.lastError);
	assert.equal(cp.targetRef, target);
	assert.deepEqual(seen, ["T-01", "T-03", "T-02"]);
	assert.deepEqual(checked(cwd), seen.map(key => cp.tickets[key].publishedCommit));
	assert.deepEqual(g(cwd, "rev-list", "--reverse", `${original}..${target}`).split("\n"), checked(cwd));
	assert.ok(manager.store.loadSnapshot().tickets.every(t => t.status === "done" && t.publishedCommit === cp.tickets[t.key].publishedCommit));
	assert.deepEqual(fs.readFileSync(path.join(cwd, ".git/index")), index);
	assert.equal(g(cwd, "rev-parse", "HEAD"), original);
	assert.equal(fs.existsSync(path.join(cwd, "T-01.txt")), false);
	assert.equal(parseWorktreeListPorcelainZ(g(cwd, "worktree", "list", "--porcelain", "-z")).length, 1);
	assert.equal(fs.existsSync(path.join(manager.leases.locksDir, `flow-${flowId}.lock`)), false);
	await command("manager", ctx);
	assert.match(notices.at(-1)!, /test-sprint \[completed\]/);

	assert.equal(g(cwd, "status", "--porcelain"), "");
	await command("land", ctx);
	assert.match(notices.at(-1)!, /landed test-sprint/);
	assert.equal(g(cwd, "rev-parse", "refs/heads/main"), g(cwd, "rev-parse", target));
	assert.equal(fs.readFileSync(path.join(cwd, "T-02.txt"), "utf8"), "T-02\n");
	shutdown();
	assert.deepEqual(widgets.at(-1), { key: V2_WIDGET_KEY, value: undefined });
});

test("recovers after CAS but before store finalization without rebuilding", async t => {
	const cwd = makeRepo(t);
	const setup = new FlowManager(cwd);
	setup.initProject({ defaultTargetBranch: target });
	assert.deepEqual(setup.importTicketsJsonl(jsonl(ticket("T-01"), ticket("T-02", ["T-01"]))), { imported: 2, keys: ["T-01", "T-02"] });
	const calls: boolean[] = [];
	class CrashAfterPublish extends GitRefIntegrator {
		override async publishCandidate(input: PublishCandidateInput) {
			const saved = setup.store.loadCheckpoint(flowId)?.tickets[input.ticketKey];
			assert.equal(saved?.publishIntent?.candidate, input.candidate, "intent must be saved before CAS");
			const result = await super.publishCandidate(input);
			assert.ok(result.ok);
			calls.push(result.alreadyPublished);
			if (calls.length === 1) throw new Error("interrupted after CAS");
			return result;
		}
	}
	const integrator = new CrashAfterPublish({ repoRoot: cwd, leases: setup.leases });
	const manager = new FlowManager(cwd, { integrator });
	const seen: string[] = [];
	const opts = { flowId, executeTicket: builder(manager, seen), checkCommand: checkCommand(cwd, manager) };
	const interrupted = await manager.runTicketFlow(opts);
	assert.equal(interrupted.status, "failed");
	assert.match(interrupted.lastError!, /interrupted after CAS/);
	assert.equal(manager.store.loadSnapshot().tickets.find(t => t.key === "T-01")?.status, "in_progress");
	const candidate = interrupted.tickets["T-01"].publishIntent?.candidate;
	assert.equal(candidate, g(cwd, "rev-parse", target));
	const recovered = await new FlowManager(cwd, { integrator }).runTicketFlow(opts);
	assert.equal(recovered.status, "completed", recovered.lastError);
	assert.deepEqual(calls, [false, true, false]);
	assert.deepEqual(seen, ["T-01", "T-02"]);
	assert.deepEqual(checked(cwd), [candidate, recovered.tickets["T-02"].publishedCommit]);
	assert.equal(recovered.tickets["T-01"].publishedCommit, candidate);
	assert.equal(recovered.tickets["T-01"].publishIntent, undefined);
	assert.equal(manager.store.loadSnapshot().tickets.find(t => t.key === "T-02")?.status, "done");
});

test("a CAS race replays, mechanically checks and reviews the new candidate without rebuilding", async t => {
	const cwd = makeRepo(t);
	const setup = new FlowManager(cwd);
	setup.initProject();
	setup.importTicketsJsonl(jsonl(ticket("T-01")));
	const reviews: boolean[] = [];
	let upstream: string | undefined;
	const manager = new FlowManager(cwd);
	const seen: string[] = [];
	const cp = await manager.runTicketFlow({ flowId, targetBranch: target, executeTicket: builder(manager, seen), checkCommand: checkCommand(cwd, manager),
		reviewCandidate: ({ worktreePath, integrationReReview, intent, upstreamPaths }) => {
			assertIdleShortLeases(manager);
			assert.equal(g(worktreePath, "rev-parse", "HEAD"), intent.candidate);
			reviews.push(integrationReReview);
			if (!upstream) {
				const wt = path.join(cwd, ".git/upstream-worktree");
				g(cwd, "worktree", "add", "--detach", wt, intent.expectedOld);
				fs.writeFileSync(path.join(wt, "upstream.txt"), "concurrent code\n");
				g(wt, "add", "upstream.txt");
				g(wt, "commit", "-qm", "concurrent change");
				upstream = g(wt, "rev-parse", "HEAD");
				g(cwd, "worktree", "remove", wt);
				g(cwd, "update-ref", target, upstream, intent.expectedOld);
			} else {
				assert.deepEqual(upstreamPaths, ["upstream.txt"]);
				assert.equal(intent.expectedOld, upstream);
			}
			return { ok: true };
		} });
	assert.equal(cp.status, "completed", cp.lastError);
	assert.deepEqual(seen, ["T-01"]);
	assert.deepEqual(reviews, [false, true]);
	assert.equal(checked(cwd).length, 2);
	assert.equal(checked(cwd)[1], g(cwd, "rev-parse", target));
	assert.equal(g(cwd, "rev-parse", `${target}^`), upstream);
});

test("a modifying check cannot publish and preserves only the paused builder worktree", async t => {
	const cwd = makeRepo(t);
	const manager = new FlowManager(cwd);
	manager.initProject();
	manager.importTicketsJsonl(jsonl(ticket("T-01"), ticket("T-02", ["T-01"])));
	const seen: string[] = [];
	const cp = await manager.runTicketFlow({ flowId, targetBranch: target, executeTicket: builder(manager, seen), checkCommand: "echo changed > T-01.txt" });
	assert.equal(cp.status, "needs_you");
	assert.match(cp.lastError!, /changed candidate HEAD, index or tree/);
	assert.deepEqual(seen, ["T-01"]);
	assert.equal(g(cwd, "rev-parse", target), g(cwd, "rev-parse", "main"));
	assert.equal(fs.readFileSync(path.join(cp.tickets["T-01"].worktreePath!, "T-01.txt"), "utf8"), "T-01\n");
	assert.equal(parseWorktreeListPorcelainZ(g(cwd, "worktree", "list", "--porcelain", "-z")).length, 2);
	assert.equal(fs.existsSync(path.join(manager.leases.locksDir, `flow-${flowId}.lock`)), false);
});
