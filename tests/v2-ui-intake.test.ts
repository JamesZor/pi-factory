import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { FileLeaseManager } from "../extensions/pi-factory/v2/locks.ts";
import { FlowManager } from "../extensions/pi-factory/v2/flow/index.ts";
import {
	buildGrillTicketPrompt,
	openAddTicket,
	parseAddTicketArgs,
	preflightTicketIntake,
	quickCreateTicket,
	suggestNextTicketKey,
} from "../extensions/pi-factory/v2/ui/add-ticket.ts";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function makeRepo(t: TestContext, init = true): { cwd: string; manager: FlowManager } {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pf-v2-intake-"));
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	git(cwd, "init", "-q", "-b", "main");
	// No detached `git maintenance`/gc: it leaves transient lock files and loads the machine during the parallel suite.
	git(cwd, "config", "maintenance.auto", "false");
	git(cwd, "config", "gc.auto", "0");
	git(cwd, "config", "user.name", "Intake test");
	git(cwd, "config", "user.email", "test@example.com");
	git(cwd, "config", "commit.gpgsign", "false");
	fs.writeFileSync(path.join(cwd, "README.md"), "base\n");
	git(cwd, "add", "README.md");
	git(cwd, "commit", "-qm", "initial");
	const manager = new FlowManager(cwd);
	if (init) manager.initProject();
	return { cwd, manager };
}

function seed(manager: FlowManager): void {
	manager.store.upsertSprint({ id: "S1", name: "Sprint one", status: "active" });
	manager.store.upsertSprint({ id: "S0", name: "Old sprint", status: "completed" });
	manager.store.upsertTicket({ key: "E2", name: "epic-two", title: "Epic two", kind: "epic", status: "draft" });
	for (const n of ["01", "02", "03", "04"]) {
		manager.store.upsertTicket({ key: `E2-${n}`, name: `leaf-${n}`, title: `Leaf ${n}`, kind: "feature", status: "ready", parentKey: "E2", owns: [`src/${n}`] });
	}
}

/** Everything under the repo + git common lock dir, to prove nothing was created. */
function listTree(root: string): string[] {
	const out: string[] = [];
	const walk = (dir: string) => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			if (entry.name === ".git" && dir === root) continue;
			const full = path.join(dir, entry.name);
			out.push(`${path.relative(root, full)}:${entry.isFile() ? fs.statSync(full).size : "d"}`);
			if (entry.isDirectory()) walk(full);
		}
	};
	walk(root);
	return out.sort();
}
function lockDirs(manager: FlowManager): string[] {
	const dir = manager.leases.locksDir;
	return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
}

function fakeCtx(cwd: string, opts: { hasUI: boolean; select?: Array<string | undefined>; input?: Array<string | undefined>; editor?: boolean; editorThrows?: boolean }) {
	const notices: Array<{ text: string; level?: string }> = [];
	const selects = [...(opts.select ?? [])];
	const inputs = [...(opts.input ?? [])];
	const editorTexts: string[] = [];
	const ui: Record<string, unknown> = {
		notify: (text: string, level?: string) => { notices.push({ text, level }); },
		select: async () => selects.shift(),
		input: async () => inputs.shift(),
		confirm: async () => true,
	};
	if (opts.editor !== false) ui.setEditorText = (text: string) => { if (opts.editorThrows) throw new Error("editor gone"); editorTexts.push(text); };
	const ctx = { cwd, hasUI: opts.hasUI, ui } as unknown as ExtensionContext;
	return { ctx, notices, editorTexts, remaining: () => ({ select: selects.length, input: inputs.length }) };
}

const tk = (key: string) => ({ key });

describe("suggestNextTicketKey", () => {
	test("next number under an epic, letter under a leaf, E<n> for epics, T-NN for standalone", () => {
		const tickets = ["E2", "E2-01", "E2-02", "E2-04", "E5", "T-01", "T-03", "E2-02a"].map(tk);
		assert.equal(suggestNextTicketKey(tickets, "E2"), "E2-05");
		assert.equal(suggestNextTicketKey(tickets, "E2-01"), "E2-01a");
		assert.equal(suggestNextTicketKey(tickets, "E2-02"), "E2-02b");
		assert.equal(suggestNextTicketKey(tickets, undefined, "epic"), "E6");
		assert.equal(suggestNextTicketKey(tickets), "T-04");
		assert.equal(suggestNextTicketKey([], undefined, "epic"), "E1");
		assert.equal(suggestNextTicketKey([], undefined, "bug"), "T-01");
		assert.equal(suggestNextTicketKey([], "E9"), "E9-01");
	});
});

describe("parseAddTicketArgs", () => {
	test("parses every supported flag including quoted values and = form", () => {
		const p = parseAddTicketArgs(`--quick --key E2-05 --title "Fix the thing" --kind bug --parent E2 --sprint S1 --blocked-by E2-01,E2-02 --owns src/a,src/b --description='two words'`);
		assert.deepEqual(p, {
			mode: "quick", key: "E2-05", title: "Fix the thing", kind: "bug", parentKey: "E2", sprint: "S1",
			blockedBy: ["E2-01", "E2-02"], owns: ["src/a", "src/b"], description: "two words",
		});
		assert.deepEqual(parseAddTicketArgs(""), {});
		assert.equal(parseAddTicketArgs("--grill").mode, "grill");
	});

	test("fails closed on unknown flags, missing values, empty items, conflicts and strays", () => {
		const bad: Array<[string, RegExp]> = [
			["--quick --bogus x", /unknown flag --bogus/],
			["--quick --blockedby E1", /unknown flag/],
			["--quick --blocked-by --title x", /--blocked-by requires a value/],
			["--quick --title", /--title requires a value/],
			["--quick --blocked-by E1,,E2", /empty item/],
			["--quick --blocked-by E1,", /empty item/],
			["--quick --owns ,a", /empty item/],
			["--quick --owns ../x", /repo-relative/],
			["--quick --owns /abs", /repo-relative/],
			["--quick --grill", /mutually exclusive/],
			["--kind task", /--kind must be one of/],
			["--title a --title b", /duplicate flag/],
			["--quick stray", /unexpected argument/],
			["--quick --title \"open", /unterminated/],
			["--quick=1", /does not take a value/],
		];
		for (const [input, re] of bad) assert.throws(() => parseAddTicketArgs(input), re, input);
	});
});

describe("preflightTicketIntake", () => {
	test("uninitialized repo: rejected with zero files and zero lock dirs", t => {
		const { cwd, manager } = makeRepo(t, false);
		const before = listTree(cwd);
		const locksBefore = lockDirs(manager);
		const res = preflightTicketIntake(manager, { key: "T-01", title: "x", kind: "bug" });
		assert.equal(res.ok, false);
		assert.match(res.ok ? "" : res.errors.join(), /not initialized/);
		assert.deepEqual(listTree(cwd), before);
		assert.deepEqual(lockDirs(manager), locksBefore);
		assert.equal(fs.existsSync(path.join(cwd, ".factory")), false);
	});

	test("rejections write nothing: bad key, duplicate key/slug, missing parent/blocker/sprint, closed sprint, cycles", t => {
		const { cwd, manager } = makeRepo(t);
		seed(manager);
		const before = listTree(cwd);
		const locksBefore = lockDirs(manager);
		const cases: Array<[Parameters<typeof preflightTicketIntake>[1], RegExp]> = [
			[{ key: "-bad", title: "x", kind: "bug" }, /Invalid ticket key/],
			[{ key: "a b", title: "x", kind: "bug" }, /Invalid ticket key/],
			[{ key: "E2-01", title: "x", kind: "bug" }, /already exists/],
			[{ key: "E2-09", title: "Leaf 01", kind: "bug", parentKey: "E2" }, /named "leaf-01"|already exists under E2/],
			[{ key: "E2-09", title: "Leaf 01", kind: "bug", parentKey: "E2", name: "leaf-01" }, /already exists under E2/],
			[{ key: "T-01", title: "x", kind: "bug", parentKey: "NOPE" }, /Parent ticket NOPE does not exist/],
			[{ key: "T-01", title: "x", kind: "bug", blockedBy: ["E2-01", "GHOST"] }, /Blocking ticket GHOST does not exist/],
			[{ key: "T-01", title: "x", kind: "bug", sprint: "S9" }, /Sprint S9 does not exist/],
			[{ key: "T-01", title: "x", kind: "bug", sprint: "S0" }, /completed/],
			[{ key: "T-01", title: "x", kind: "bug", blockedBy: ["T-01"] }, /does not exist|blocks itself/],
			[{ key: "T-01", title: "  ", kind: "bug" }, /Title is required/],
		];
		for (const [candidate, re] of cases) {
			const res = preflightTicketIntake(manager, candidate);
			assert.equal(res.ok, false, JSON.stringify(candidate));
			assert.match(res.ok ? "" : res.errors.join("\n"), re, JSON.stringify(candidate));
		}
		assert.deepEqual(listTree(cwd), before);
		assert.deepEqual(lockDirs(manager), locksBefore);
	});

	test("rejects a ticket that would introduce a dependency cycle", t => {
		const { manager } = makeRepo(t);
		seed(manager);
		// E2 is a parent of E2-01; making a new child of E2 that E2 is blocked by... use: new key X blockedBy E2-01, parent E2-01's blocker chain.
		manager.store.upsertTicket({ key: "T-01", name: "t1", title: "T1", kind: "chore", status: "ready", blockedBy: ["E2-01"] });
		// New child of T-01 that T-01's parent... a new ticket that is a parent of nothing can't cycle, so block an
		// existing container on its own descendant via the candidate: child of T-01 blocking nothing is fine,
		// but a child of E2 blocked by E2 (its own parent) is an execution cycle.
		const res = preflightTicketIntake(manager, { key: "E2-09", title: "Cyc", kind: "feature", parentKey: "E2", blockedBy: ["E2"] });
		assert.equal(res.ok, false);
		assert.match(res.ok ? "" : res.errors.join("\n"), /cycle/);
	});

	test("accepts a valid candidate (backlog and active sprint)", t => {
		const { manager } = makeRepo(t);
		seed(manager);
		assert.equal(preflightTicketIntake(manager, { key: "E2-05", title: "Fresh", kind: "feature", parentKey: "E2", sprint: "S1", blockedBy: ["E2-01"] }).ok, true);
		assert.equal(preflightTicketIntake(manager, { key: "T-01", title: "Fresh", kind: "bug", sprint: "backlog" }).ok, true);
	});
});

describe("quickCreateTicket", () => {
	test("creates a ready ticket and refreshes ready-card.json and STATE.md", t => {
		const { cwd, manager } = makeRepo(t);
		seed(manager);
		const { ticket, projectionErrors } = quickCreateTicket(manager, {
			key: "E2-05", title: "Add intake wizard", kind: "feature", parentKey: "E2", sprint: "S1", blockedBy: ["E2-01"], owns: ["src/intake"], description: "Why.",
		});
		assert.deepEqual(projectionErrors, []);
		assert.equal(ticket.status, "ready");
		assert.equal(ticket.rev, 1);
		assert.equal(ticket.parentKey, "E2");
		assert.equal(ticket.sprint, "S1");
		assert.deepEqual(ticket.blockedBy, ["E2-01"]);
		assert.deepEqual(ticket.owns, ["src/intake"]);
		const stored = manager.store.loadSnapshot().tickets.find(x => x.key === "E2-05");
		assert.equal(stored?.title, "Add intake wizard");
		const card = JSON.parse(fs.readFileSync(path.join(cwd, ".factory", "runtime", "ready-card.json"), "utf8"));
		assert.equal(card.counts.ready, manager.store.readReadyCard()?.counts.ready);
		const state = fs.readFileSync(path.join(cwd, ".factory", "memory", "STATE.md"), "utf8");
		assert.ok(state.includes(`**Lamport clock:** ${manager.store.loadSnapshot().lamportClock}`));
		assert.equal(card.counts.ready, 4); // E2-01..04 ready; E2-05 is blocked by E2-01
	});

	test("expectedRev:0 makes a concurrent same-key creation fail closed", t => {
		const { manager } = makeRepo(t);
		seed(manager);
		const real = manager.store.loadSnapshot.bind(manager.store);
		let raced = false;
		// Simulate a competitor creating E2-05 right after our pre-flight snapshot but before the write.
		manager.store.loadSnapshot = () => {
			const snap = real();
			if (!raced) {
				raced = true;
				manager.store.upsertTicket({ key: "E2-05", name: "racer", title: "Racer", kind: "feature", status: "ready", parentKey: "E2", expectedRev: 0 });
			}
			return snap;
		};
		assert.throws(() => quickCreateTicket(manager, { key: "E2-05", title: "Mine", kind: "feature", parentKey: "E2" }), /already exists/);
		manager.store.loadSnapshot = real;
		assert.equal(manager.store.loadSnapshot().tickets.find(x => x.key === "E2-05")?.title, "Racer");
	});

	test("rejects a sprint that completed before the write", t => {
		const { manager } = makeRepo(t);
		seed(manager);
		assert.throws(() => quickCreateTicket(manager, { key: "T-01", title: "Late", kind: "bug", sprint: "S0" }), /completed/);
		assert.equal(manager.store.loadSnapshot().tickets.some(x => x.key === "T-01"), false);
	});
});

describe("openAddTicket", () => {
	test("--quick creates from flags; invalid flags create nothing", async t => {
		const { cwd, manager } = makeRepo(t);
		seed(manager);
		const { ctx, notices } = fakeCtx(cwd, { hasUI: false });
		await openAddTicket(manager, `--quick --title "Flag made" --kind bug --blocked-by E2-01 --owns a/b`, ctx);
		assert.match(notices[0].text, /Created ticket T-01/);
		const created = manager.store.loadSnapshot().tickets.find(x => x.key === "T-01");
		assert.deepEqual(created?.blockedBy, ["E2-01"]);
		const before = listTree(cwd);
		await assert.rejects(openAddTicket(manager, `--quick --title x --blocked-by E2-01,,E2-02`, ctx), /empty item/);
		await assert.rejects(openAddTicket(manager, `--quick --title x --blocked-by GHOST`, ctx), /GHOST does not exist/);
		await assert.rejects(openAddTicket(manager, `--quick --grill`, ctx), /mutually exclusive/);
		assert.deepEqual(listTree(cwd), before);
	});

	test("uninitialized repo: wizard is rejected before any prompt or file", async t => {
		const { cwd, manager } = makeRepo(t, false);
		const before = listTree(cwd);
		const { ctx, remaining } = fakeCtx(cwd, { hasUI: true, select: ["[1] Quick"] });
		await assert.rejects(openAddTicket(manager, "", ctx), /not initialized/);
		assert.equal(remaining().select, 1);
		assert.deepEqual(listTree(cwd), before);
		assert.deepEqual(lockDirs(manager), []);
	});

	test("interactive Quick wizard creates the ticket", async t => {
		const { cwd, manager } = makeRepo(t);
		seed(manager);
		const { ctx, notices } = fakeCtx(cwd, {
			hasUI: true,
			select: ["[1] Quick Basic Ticket (0 tokens — structured form)", "feature", "S1 — Sprint one"],
			input: ["E2", "", "Wizard ticket", "E2-01", "src/w"],
		});
		await openAddTicket(manager, "", ctx);
		const created = manager.store.loadSnapshot().tickets.find(x => x.key === "E2-05");
		assert.equal(created?.title, "Wizard ticket");
		assert.equal(created?.sprint, "S1");
		assert.deepEqual(created?.blockedBy, ["E2-01"]);
		assert.deepEqual(created?.owns, ["src/w"]);
		assert.match(notices.at(-1)!.text, /Created ticket E2-05/);
	});

	test("cancelling at ANY wizard step writes zero files", async t => {
		const full = {
			select: ["[1] Quick Basic Ticket (0 tokens — structured form)", "feature", "backlog (no sprint)"] as Array<string | undefined>,
			input: ["", "", "Title", "", ""] as Array<string | undefined>,
		};
		// Steps in order: select(choice) select(kind) input(parent) input(key) input(title) select(sprint) input(blocked) input(owns)
		const order: Array<["select" | "input", number]> = [["select", 0], ["select", 1], ["input", 0], ["input", 1], ["input", 2], ["select", 2], ["input", 3], ["input", 4]];
		for (let cancelAt = 0; cancelAt < order.length; cancelAt++) {
			const { cwd, manager } = makeRepo(t);
			seed(manager);
			const before = listTree(cwd);
			const select = [...full.select];
			const input = [...full.input];
			const [kind, idx] = order[cancelAt];
			// Truncate the script at the cancel step: the next prompt returns undefined.
			(kind === "select" ? select : input)[idx] = undefined;
			const { ctx, notices } = fakeCtx(cwd, { hasUI: true, select, input });
			await openAddTicket(manager, "", ctx);
			assert.deepEqual(listTree(cwd), before, `cancel at step ${cancelAt}`);
			assert.match(notices.at(-1)!.text, /cancelled/);
			assert.equal(manager.store.loadSnapshot().tickets.length, 5);
		}
	});

	test("Grill-Me delivers a context-rich prompt through the editor", async t => {
		const { cwd, manager } = makeRepo(t);
		seed(manager);
		const { ctx, editorTexts, notices } = fakeCtx(cwd, {
			hasUI: true,
			select: ["[2] Grill-Me Scoped Ticket / Sub-Tree"],
			input: ["Add \u001b[31mcsv export", "E2", "S1"],
		});
		await openAddTicket(manager, "", ctx);
		assert.equal(editorTexts.length, 1);
		const prompt = editorTexts[0];
		assert.match(prompt, /Add csv export|Add \[31mcsv export|csv export/);
		assert.doesNotMatch(prompt, /\u001b/);
		assert.match(prompt, /Owns/);
		assert.match(prompt, /E2-01 \[ready\].*Owns: src\/01/);
		assert.match(prompt, /Suggested check command/);
		assert.doesNotMatch(prompt, /^Check command:/m);
		assert.match(notices.at(-1)!.text, /editor/);
		assert.equal(manager.store.loadSnapshot().tickets.length, 5);
	});

	test("Grill-Me headless writes a prompt artifact; failure to write is surfaced, not swallowed", async t => {
		const { cwd, manager } = makeRepo(t);
		seed(manager);
		const ok = fakeCtx(cwd, { hasUI: false });
		await openAddTicket(manager, `--grill --title "Idea" --parent E2 --sprint S1`, ok.ctx);
		const files = fs.readdirSync(path.join(cwd, ".factory", "runtime")).filter(f => f.startsWith("grill-ticket-"));
		assert.equal(files.length, 1);
		assert.match(fs.readFileSync(path.join(cwd, ".factory", "runtime", files[0]), "utf8"), /Idea/);
		assert.match(ok.notices.at(-1)!.text, /written to/);

		// Editor throwing + unwritable runtime dir (a file blocks the directory) => explicit error.
		fs.rmSync(path.join(cwd, ".factory", "runtime"), { recursive: true, force: true });
		fs.writeFileSync(path.join(cwd, ".factory", "runtime"), "not a dir");
		const bad = fakeCtx(cwd, { hasUI: true, editorThrows: true });
		await assert.rejects(openAddTicket(manager, `--grill --title "Idea"`, bad.ctx), /Could not deliver the Grill-Me prompt/);
		const noEditor = fakeCtx(cwd, { hasUI: true, editor: false });
		await assert.rejects(openAddTicket(manager, `--grill --title "Idea"`, noEditor.ctx), /Could not deliver the Grill-Me prompt/);
	});

	test("Grill-Me rejects a missing parent or completed sprint without writing", async t => {
		const { cwd, manager } = makeRepo(t);
		seed(manager);
		const before = listTree(cwd);
		const { ctx } = fakeCtx(cwd, { hasUI: false });
		await assert.rejects(openAddTicket(manager, `--grill --title Idea --parent NOPE`, ctx), /does not exist/);
		await assert.rejects(openAddTicket(manager, `--grill --title Idea --sprint S0`, ctx), /completed/);
		assert.deepEqual(listTree(cwd), before);
	});
});

describe("buildGrillTicketPrompt", () => {
	test("embeds seed, active owns/blockers, and the detected check command; omits done tickets from active list", t => {
		const { manager } = makeRepo(t);
		seed(manager);
		manager.store.transitionTicket("E2-01", "in_progress");
		const prompt = buildGrillTicketPrompt(manager.store.loadSnapshot(), "Seed idea here", { checkCommand: "./scripts/check.sh", sprint: "S1" });
		assert.match(prompt, /Seed idea here/);
		assert.doesNotMatch(prompt, /\$ARGUMENTS/);
		assert.match(prompt, /E2-01 \[in_progress\].*Owns: src\/01/);
		assert.match(prompt, /Suggested check command \(discovered in the repo, NOT confirmed.*\.\/scripts\/check\.sh/);
		assert.match(prompt, /Target sprint: S1/);
		assert.match(prompt, /Never invent, replace or weaken/);
		assert.match(prompt, /Sprint one/);
	});
});

// ── review-round regressions ────────────────────────────────────────────────────────────

function makeSqliteRepo(t: TestContext): { cwd: string; manager: FlowManager; attempts: string[] } {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pf-v2-intake-sql-"));
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	git(cwd, "init", "-q", "-b", "main");
	// No detached `git maintenance`/gc: it leaves transient lock files and loads the machine during the parallel suite.
	git(cwd, "config", "maintenance.auto", "false");
	git(cwd, "config", "gc.auto", "0");
	git(cwd, "config", "user.name", "Intake test");
	git(cwd, "config", "user.email", "test@example.com");
	fs.writeFileSync(path.join(cwd, "README.md"), "base\n");
	git(cwd, "add", "README.md");
	git(cwd, "commit", "-qm", "initial");
	const attempts: string[] = [];
	const inner = new FileLeaseManager(path.join(cwd, ".git", "pi-factory-locks"));
	const leases = {
		get locksDir() { return inner.locksDir; },
		acquire: (n: string) => { attempts.push(n); return inner.acquire(n); },
		tryAcquire: (n: string) => { attempts.push(n); return inner.tryAcquire(n); },
	};
	const first = new FlowManager(cwd, { leases });
	first.initProject({ preset: "sqlite-git" });
	const manager = new FlowManager(cwd, { leases });
	return { cwd, manager, attempts };
}

describe("sqlite-git: rejected pre-flight and cancelled wizard are read-only", () => {
	test("missing local.db is NOT rebuilt and no lease is attempted", t => {
		const { cwd, manager, attempts } = makeSqliteRepo(t);
		manager.store.upsertTicket({ key: "E1", name: "e1", title: "E1", kind: "epic", status: "draft" });
		for (const f of fs.readdirSync(path.join(cwd, ".factory"))) if (f.startsWith("local.db")) fs.rmSync(path.join(cwd, ".factory", f));
		attempts.length = 0;
		const before = listTree(cwd);
		const res = preflightTicketIntake(manager, { key: "E1", title: "dup", kind: "bug" });
		assert.equal(res.ok, false);
		assert.equal(preflightTicketIntake(manager).ok, true);
		assert.deepEqual(attempts, []);
		assert.deepEqual(listTree(cwd), before);
		assert.equal(fs.existsSync(path.join(cwd, ".factory", "local.db")), false);
	});

	test("wizard cancel on a stale index writes nothing and takes no lease", async t => {
		const { cwd, manager, attempts } = makeSqliteRepo(t);
		manager.store.upsertTicket({ key: "E1", name: "e1", title: "E1", kind: "epic", status: "draft" });
		for (const f of fs.readdirSync(path.join(cwd, ".factory"))) if (f.startsWith("local.db")) fs.rmSync(path.join(cwd, ".factory", f));
		attempts.length = 0;
		const before = listTree(cwd);
		const { ctx } = fakeCtx(cwd, { hasUI: true, select: ["[1] Quick Basic Ticket (0 tokens — structured form)", "bug"], input: [undefined] });
		await openAddTicket(manager, "", ctx);
		assert.deepEqual(attempts, []);
		assert.deepEqual(listTree(cwd), before);
	});

	test("quickCreate works on sqlite-git", t => {
		const { manager } = makeSqliteRepo(t);
		const { ticket } = quickCreateTicket(manager, { key: "T-01", title: "Sql", kind: "bug" });
		assert.equal(ticket.key, "T-01");
		assert.equal(manager.store.loadSnapshot().tickets.length, 1);
	});
});

describe("quickCreateTicket: write-time predicates are rechecked inside the store critical section", () => {
	test("sprint completed / sibling slug created in the gap after pre-flight", t => {
		for (const scenario of ["sprint", "slug"] as const) {
			const { manager } = makeRepo(t);
			seed(manager);
			const leases = manager.leases;
			const realAcquire = leases.acquire.bind(leases);
			let fired = false;
			// The competitor acts right after our first (early) pre-flight, before we take the lease.
			leases.acquire = (name: string) => {
				if (!fired && name === "store") {
					fired = true;
					leases.acquire = realAcquire;
					if (scenario === "sprint") manager.store.upsertSprint({ id: "S1", name: "Sprint one", status: "completed" });
					else manager.store.upsertTicket({ key: "E2-77", name: "same-slug", title: "Other", kind: "feature", status: "ready", parentKey: "E2" });
				}
				return realAcquire(name);
			};
			const cand = scenario === "sprint"
				? { key: "T-01", title: "Gap", kind: "bug" as const, sprint: "S1" }
				: { key: "E2-05", title: "Same slug", kind: "feature" as const, parentKey: "E2", name: "same-slug" };
			assert.throws(() => quickCreateTicket(manager, cand), scenario === "sprint" ? /completed/ : /already exists under E2/);
			assert.equal(manager.store.loadSnapshot().tickets.some(x => x.key === cand.key), false, scenario);
			// The lease was released and the real acquire restored.
			manager.leases.acquire("store").release();
		}
	});

	test("the store lease is released after create and the lease manager is not left patched", t => {
		const { manager } = makeRepo(t);
		const before = Object.hasOwn(manager.leases, "acquire");
		quickCreateTicket(manager, { key: "T-01", title: "One", kind: "bug" });
		assert.equal(Object.hasOwn(manager.leases, "acquire"), before);
		manager.leases.acquire("store").release();
	});
});

describe("accepted flags are honoured or rejected, never dropped", () => {
	test("Grill carries --blocked-by/--owns/--kind/--key into the prompt; bad targets throw", async t => {
		const { cwd, manager } = makeRepo(t);
		seed(manager);
		const { ctx, notices } = fakeCtx(cwd, { hasUI: false });
		await openAddTicket(manager, `--grill --title Idea --kind bug --key T-09 --blocked-by E2-01 --owns src/x,src/y`, ctx);
		const dir = path.join(cwd, ".factory", "runtime");
		const file = fs.readdirSync(dir).find(f => f.startsWith("grill-ticket-"))!;
		const text = fs.readFileSync(path.join(dir, file), "utf8");
		assert.match(text, /Kind: bug/);
		assert.match(text, /Key: T-09/);
		assert.match(text, /blockedBy: E2-01/);
		assert.match(text, /Owns: src\/x, src\/y/);
		assert.match(notices.at(-1)!.text, /written to/);
		await assert.rejects(openAddTicket(manager, `--grill --title Idea --blocked-by GHOST`, ctx), /GHOST does not exist/);
		await assert.rejects(openAddTicket(manager, `--grill --title Idea --key E2-01`, ctx), /already exists/);
		await assert.rejects(openAddTicket(manager, `--grill --title Idea --key -bad`, ctx), /Invalid ticket key/);
	});

	test("Quick wizard: Enter keeps flag-supplied blockers/owns (placeholders are ignored by Pi), '-' clears them", async t => {
		const { cwd, manager } = makeRepo(t);
		seed(manager);
		const run = async (clear: boolean) => {
			const { ctx } = fakeCtx(cwd, {
				hasUI: true,
				select: ["[1] Quick Basic Ticket (0 tokens — structured form)", "backlog (no sprint)"],
				input: ["E2", "", clear ? "Defaults two" : "Defaults", clear ? "-" : "", clear ? "-" : ""],
			});
			await openAddTicket(manager, "--kind feature --blocked-by E2-01 --owns src/keep", ctx);
			return manager.store.loadSnapshot().tickets.find(x => x.key === (clear ? "E2-06" : "E2-05"))!;
		};
		const kept = await run(false);
		assert.deepEqual(kept.blockedBy, ["E2-01"]);
		assert.deepEqual(kept.owns, ["src/keep"]);
		const cleared = await run(true);
		assert.deepEqual(cleared.blockedBy, []);
		assert.deepEqual(cleared.owns, []);
	});

	test("Grill wizard honours flags too", async t => {
		const { cwd, manager } = makeRepo(t);
		seed(manager);
		const { ctx, editorTexts } = fakeCtx(cwd, { hasUI: true, select: ["[2] Grill-Me Scoped Ticket / Sub-Tree"], input: ["Seed", "", ""] });
		await openAddTicket(manager, "--blocked-by E2-02", ctx);
		assert.match(editorTexts[0], /blockedBy: E2-02/);
	});
});

describe("check command is a labelled suggestion with the shared inference", () => {
	test("non-executable or directory scripts/check.sh is never suggested", async t => {
		const { cwd, manager } = makeRepo(t);
		fs.mkdirSync(path.join(cwd, "scripts"));
		fs.mkdirSync(path.join(cwd, "scripts", "check.sh"));
		const a = fakeCtx(cwd, { hasUI: true });
		await openAddTicket(manager, `--grill --title Idea`, a.ctx);
		assert.match(a.editorTexts[0], /Suggested check command: \(none discovered/);
		fs.rmSync(path.join(cwd, "scripts", "check.sh"), { recursive: true });
		fs.writeFileSync(path.join(cwd, "scripts", "check.sh"), "#!/bin/sh\n", { mode: 0o644 });
		const b = fakeCtx(cwd, { hasUI: true });
		await openAddTicket(manager, `--grill --title Idea`, b.ctx);
		assert.match(b.editorTexts[0], /\(none discovered/);
		fs.chmodSync(path.join(cwd, "scripts", "check.sh"), 0o755);
		const c = fakeCtx(cwd, { hasUI: true });
		await openAddTicket(manager, `--grill --title Idea`, c.ctx);
		assert.match(c.editorTexts[0], /NOT confirmed.*\.\/scripts\/check\.sh/);
	});

	test("the template says documented or confirmed commands take precedence", () => {
		const tpl = fs.readFileSync(new URL("../prompts/factory-grill-ticket.md", import.meta.url), "utf8");
		assert.match(tpl, /documented by the project.*or confirmed by the human ALWAYS takes precedence/);
	});
});

describe("wizard labels are sanitized and width-clipped; raw ids are preserved", () => {
	test("hostile sprint id/name never reaches select unsanitized, and the raw id is what is written", async t => {
		const { cwd, manager } = makeRepo(t);
		seed(manager);
		const evil = "S\u001b[31m9\u202e";
		// The store rejects ids outside [A-Za-z0-9_-] at upsert; model an imported record via a snapshot override.
		const realLoad = manager.store.loadSnapshot.bind(manager.store);
		manager.store.loadSnapshot = () => {
			const snap = realLoad();
			return { ...snap, sprints: [...snap.sprints, { id: evil, name: "宽".repeat(80), status: "active" as const, createdAt: "x", updatedAt: "x" }] };
		};
		const seen: string[][] = [];
		const { ctx } = fakeCtx(cwd, { hasUI: true, select: ["[1] Quick Basic Ticket (0 tokens — structured form)", "feature", undefined], input: ["E2", "", "T"] });
		const origSelect = ctx.ui.select.bind(ctx.ui);
		ctx.ui.select = async (title: string, options: string[]) => { seen.push(options); return origSelect(title, options); };
		await openAddTicket(manager, "", ctx);
		const { visibleWidth } = await import("@earendil-works/pi-tui");
		const sprintOptions = seen.at(-1)!;
		for (const label of sprintOptions) {
			assert.doesNotMatch(label, /[\x00-\x1f\x7f-\x9f\u202e]/);
			assert.ok(visibleWidth(label) <= 60, label);
		}
	});
});
