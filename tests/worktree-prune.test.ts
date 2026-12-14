import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";

import piFactory, { parsePruneArgs } from "../extensions/pi-factory/index.ts";
import type { AgentRunner, RunOptions, RunnerResult } from "../extensions/pi-factory/types.ts";
import {
	WorktreeUnavailableError,
	createScratchWorktree,
	formatPruneSummary,
	parseWorktreeListPorcelainZ,
	pruneScratchWorktrees,
} from "../extensions/pi-factory/worktree.ts";

// Hermetic: never inherit PI_FACTORY_CHILD from a pi-factory builder running this suite.
delete process.env.PI_FACTORY_CHILD;

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-factory-prune-test-"));
const RUNS = path.join(TMP, "runs");
fs.mkdirSync(RUNS, { recursive: true });

after(() => {
	fs.rmSync(TMP, { recursive: true, force: true });
});

let seq = 0;

function sh(cwd: string, cmd: string, args: string[]): string {
	return execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function makeRepo(files: Record<string, string> = { "README.md": "hello\n", "src/a.ts": "export const a = 1;\n" }): string {
	const dir = path.join(TMP, `repo-${++seq}`);
	fs.mkdirSync(dir, { recursive: true });
	sh(dir, "git", ["init", "-q", "-b", "main"]);
	sh(dir, "git", ["config", "user.email", "test@example.com"]);
	sh(dir, "git", ["config", "user.name", "Test"]);
	sh(dir, "git", ["config", "commit.gpgsign", "false"]);
	for (const [rel, body] of Object.entries(files)) {
		const abs = path.join(dir, rel);
		fs.mkdirSync(path.dirname(abs), { recursive: true });
		fs.writeFileSync(abs, body);
	}
	sh(dir, "git", ["add", "-A"]);
	sh(dir, "git", ["commit", "-q", "-m", "init"]);
	return fs.realpathSync(dir);
}

function listBranches(repo: string): string[] {
	return sh(repo, "git", ["for-each-ref", "--format=%(refname:short)", "refs/heads/"])
		.split("\n")
		.map((s) => s.trim())
		.filter(Boolean)
		.sort();
}

function listWorktreePaths(repo: string): string[] {
	const raw = sh(repo, "git", ["worktree", "list", "--porcelain", "-z"]);
	return parseWorktreeListPorcelainZ(raw).map((e) => e.worktree);
}

describe("pruneScratchWorktrees — core safety & behavior", () => {
	test("dry-run lists preserved pi-factory/* worktrees and orphaned pi-factory/* branches without mutating anything", async () => {
		const repo = makeRepo();
		const runDir = path.join(RUNS, `run-${++seq}`);
		const tmpDir = path.join(runDir, "tmp");
		fs.mkdirSync(tmpDir, { recursive: true });

		const wt = await createScratchWorktree({ cwd: repo, runDir, runId: "run-old-1", laneId: "build", tmpDir });
		sh(repo, "git", ["branch", "pi-factory/run-orphan-1/lane-a"]);

		const branchesBefore = listBranches(repo);
		const worktreesBefore = listWorktreePaths(repo);

		const res = await pruneScratchWorktrees({ cwd: repo, dryRun: true });
		assert.equal(res.dryRun, true);
		assert.equal(res.repoRoot, repo);
		assert.equal(res.errors.length, 0);
		assert.equal(res.skippedActive.length, 0);

		const removedWt = res.removed.find((c) => c.kind === "worktree");
		assert.ok(removedWt, "expected preserved worktree in dry-run removed list");
		assert.equal(removedWt.path, wt.wtRoot);
		assert.equal(removedWt.branch, "pi-factory/run-old-1/build");
		assert.equal(removedWt.runId, "run-old-1");
		assert.equal(removedWt.laneId, "build");

		const removedBr = res.removed.find((c) => c.kind === "branch");
		assert.ok(removedBr, "expected orphaned branch in dry-run removed list");
		assert.equal(removedBr.branch, "pi-factory/run-orphan-1/lane-a");
		assert.equal(removedBr.runId, "run-orphan-1");
		assert.equal(removedBr.laneId, "lane-a");

		// Zero mutations in dry-run mode.
		assert.equal(fs.existsSync(wt.wtRoot), true);
		assert.deepEqual(listBranches(repo), branchesBefore);
		assert.deepEqual(listWorktreePaths(repo), worktreesBefore);
	});

	test("live prune removes preserved scratch worktrees (including tmpdir roots) and orphaned branches cleanly", async () => {
		const repo = makeRepo();
		// 1. Standard external runDir scratch worktree
		const runDir = path.join(RUNS, `run-${++seq}`);
		const tmpDir = path.join(runDir, "tmp");
		fs.mkdirSync(tmpDir, { recursive: true });
		const wt1 = await createScratchWorktree({ cwd: repo, runDir, runId: "run-stale-1", laneId: "build", tmpDir });

		// 2. In-repo runDir triggers mkdtemp(os.tmpdir()/pi-factory-wt-*)
		const inRepoRunDir = path.join(repo, ".factory-runs-tmp", `run-${++seq}`);
		const inRepoTmpDir = path.join(inRepoRunDir, "tmp");
		fs.mkdirSync(inRepoTmpDir, { recursive: true });
		const wt2 = await createScratchWorktree({ cwd: repo, runDir: inRepoRunDir, runId: "run-stale-2", laneId: "lane-b", tmpDir: inRepoTmpDir });
		assert.equal(wt2.tmpRoot, true);
		assert.ok(path.basename(wt2.wtRoot).startsWith("pi-factory-wt-"));

		// 3. Orphaned pi-factory/* branch
		sh(repo, "git", ["branch", "pi-factory/run-orphan-2/staging"]);

		const res = await pruneScratchWorktrees({ cwd: repo, dryRun: false });
		assert.equal(res.dryRun, false);
		assert.equal(res.errors.length, 0);
		assert.equal(res.skippedActive.length, 0);
		assert.equal(res.removed.length, 3);

		assert.equal(fs.existsSync(wt1.wtRoot), false);
		assert.equal(fs.existsSync(wt2.wtRoot), false);
		assert.deepEqual(listBranches(repo), ["main"]);
		assert.deepEqual(listWorktreePaths(repo), [repo]);
	});

	test("active run protection skips worktrees and branches matching activeRunIds or activeWorktreePaths (including symlinks)", async () => {
		const repo = makeRepo();
		const runDir1 = path.join(RUNS, `run-${++seq}`);
		const runDir2 = path.join(RUNS, `run-${++seq}`);
		const runDir3 = path.join(RUNS, `run-${++seq}`);
		const tmpDir = path.join(TMP, `tmp-${++seq}`);
		fs.mkdirSync(tmpDir, { recursive: true });

		const wtActiveById = await createScratchWorktree({ cwd: repo, runDir: runDir1, runId: "run-active-id", laneId: "build", tmpDir });
		const wtActiveByPath = await createScratchWorktree({ cwd: repo, runDir: runDir2, runId: "run-active-path", laneId: "lane-1", tmpDir });
		const wtStale = await createScratchWorktree({ cwd: repo, runDir: runDir3, runId: "run-stale-3", laneId: "build", tmpDir });

		// Orphaned branch belonging to an active runId must also be protected.
		sh(repo, "git", ["branch", "pi-factory/run-active-id/lane-2"]);
		// Stale orphaned branch should be removed.
		sh(repo, "git", ["branch", "pi-factory/run-stale-4/build"]);

		// Symlink pointing to wtActiveByPath to verify canonical realpath matching.
		const wtLink = path.join(TMP, `wt-link-${++seq}`);
		fs.symlinkSync(wtActiveByPath.wtRoot, wtLink);

		const res = await pruneScratchWorktrees({
			cwd: repo,
			dryRun: false,
			activeRunIds: new Set(["run-active-id"]),
			activeWorktreePaths: new Set([wtLink]),
		});

		assert.equal(res.errors.length, 0);
		assert.equal(res.removed.length, 2);
		assert.ok(res.removed.some((c) => c.kind === "worktree" && c.runId === "run-stale-3"));
		assert.ok(res.removed.some((c) => c.kind === "branch" && c.branch === "pi-factory/run-stale-4/build"));

		assert.equal(res.skippedActive.length, 3);
		assert.ok(res.skippedActive.some((c) => c.kind === "worktree" && c.runId === "run-active-id"));
		assert.ok(res.skippedActive.some((c) => c.kind === "worktree" && c.runId === "run-active-path"));
		assert.ok(res.skippedActive.some((c) => c.kind === "branch" && c.branch === "pi-factory/run-active-id/lane-2"));

		// Active worktrees and branches remain intact; stale ones are gone.
		assert.equal(fs.existsSync(wtActiveById.wtRoot), true);
		assert.equal(fs.existsSync(wtActiveByPath.wtRoot), true);
		assert.equal(fs.existsSync(wtStale.wtRoot), false);

		const remaining = listBranches(repo);
		assert.ok(remaining.includes("main"));
		assert.ok(remaining.includes("pi-factory/run-active-id/build"));
		assert.ok(remaining.includes("pi-factory/run-active-id/lane-2"));
		assert.ok(remaining.includes("pi-factory/run-active-path/lane-1"));
		assert.ok(!remaining.includes("pi-factory/run-stale-3/build"));
		assert.ok(!remaining.includes("pi-factory/run-stale-4/build"));
	});

	test("never touches non-factory branches or non-factory linked worktrees", async () => {
		const repo = makeRepo();
		sh(repo, "git", ["branch", "feature/foo"]);
		sh(repo, "git", ["branch", "pi-factory-lookalike"]);

		const userWt = path.join(TMP, `user-wt-${++seq}`);
		sh(repo, "git", ["worktree", "add", "-b", "feature/bar", userWt, "HEAD"]);

		const detachedUserWt = path.join(TMP, `user-detached-wt-${++seq}`);
		sh(repo, "git", ["worktree", "add", "--detach", detachedUserWt, "HEAD"]);

		// Also add one genuine stale scratch branch to prove prune runs normally.
		sh(repo, "git", ["branch", "pi-factory/run-old/build"]);

		const res = await pruneScratchWorktrees({ cwd: repo, dryRun: false });
		assert.equal(res.errors.length, 0);
		assert.equal(res.skippedActive.length, 0);
		assert.equal(res.removed.length, 1);
		assert.equal(res.removed[0]?.branch, "pi-factory/run-old/build");

		assert.equal(fs.existsSync(userWt), true);
		assert.equal(fs.existsSync(detachedUserWt), true);
		const branches = listBranches(repo);
		assert.deepEqual(branches, ["feature/bar", "feature/foo", "main", "pi-factory-lookalike"]);
		const wts = listWorktreePaths(repo).map((p) => fs.realpathSync(p));
		assert.ok(wts.includes(repo));
		assert.ok(wts.includes(fs.realpathSync(userWt)));
		assert.ok(wts.includes(fs.realpathSync(detachedUserWt)));
	});

	test("main checkout safety: skips a pi-factory/* branch if checked out in the main worktree", async () => {
		const repo = makeRepo();
		sh(repo, "git", ["checkout", "-q", "-b", "pi-factory/run-main/build"]);
		sh(repo, "git", ["branch", "pi-factory/run-other/build"]);

		const res = await pruneScratchWorktrees({ cwd: repo, dryRun: false });
		assert.equal(res.errors.length, 0);
		assert.equal(res.removed.length, 1);
		assert.equal(res.removed[0]?.branch, "pi-factory/run-other/build");

		assert.equal(res.skippedActive.length, 1);
		assert.equal(res.skippedActive[0]?.kind, "branch");
		assert.equal(res.skippedActive[0]?.branch, "pi-factory/run-main/build");
		assert.match(res.skippedActive[0]!.reason, /main worktree/i);

		// Main repo still exists and stays on the checked-out branch.
		assert.equal(fs.existsSync(repo), true);
		assert.equal(sh(repo, "git", ["symbolic-ref", "--short", "HEAD"]).trim(), "pi-factory/run-main/build");
		assert.deepEqual(listBranches(repo), ["main", "pi-factory/run-main/build"]);
	});

	test("handles missing/deleted worktree directory (prunable git metadata) cleanly", async () => {
		const repo = makeRepo();
		const runDir = path.join(RUNS, `run-${++seq}`);
		const tmpDir = path.join(runDir, "tmp");
		fs.mkdirSync(tmpDir, { recursive: true });

		const wt = await createScratchWorktree({ cwd: repo, runDir, runId: "run-missing-1", laneId: "build", tmpDir });
		// Simulate manual deletion of the worktree directory leaving stale git metadata.
		fs.rmSync(wt.wtRoot, { recursive: true, force: true });
		assert.equal(fs.existsSync(wt.wtRoot), false);

		// Dry-run sees the prunable worktree and does not prune metadata.
		const dry = await pruneScratchWorktrees({ cwd: repo, dryRun: true });
		assert.equal(dry.errors.length, 0);
		assert.equal(dry.removed.length, 1);
		assert.equal(dry.removed[0]?.kind, "worktree");
		assert.equal(dry.removed[0]?.branch, "pi-factory/run-missing-1/build");
		assert.match(dry.removed[0]!.reason, /prunable/i);
		assert.equal(listWorktreePaths(repo).length, 2);

		// Live prune cleans up stale metadata and deletes the branch.
		const live = await pruneScratchWorktrees({ cwd: repo, dryRun: false });
		assert.equal(live.errors.length, 0);
		assert.equal(live.removed.length, 1);
		assert.deepEqual(listWorktreePaths(repo), [repo]);
		assert.deepEqual(listBranches(repo), ["main"]);
	});

	test("detached scratch worktree is identified via pi-factory-meta.json and pruned cleanly", async () => {
		const repo = makeRepo();
		const runDir = path.join(RUNS, `run-${++seq}`);
		const tmpDir = path.join(runDir, "tmp");
		fs.mkdirSync(tmpDir, { recursive: true });

		const wt = await createScratchWorktree({ cwd: repo, runDir, runId: "run-detached-1", laneId: "build", tmpDir });
		sh(wt.wtRoot, "git", ["checkout", "-q", "--detach", "HEAD"]);

		const res = await pruneScratchWorktrees({ cwd: repo, dryRun: false });
		assert.equal(res.errors.length, 0);
		assert.equal(res.removed.length, 1);
		assert.equal(res.removed[0]?.kind, "worktree");
		assert.equal(res.removed[0]?.runId, "run-detached-1");
		assert.equal(fs.existsSync(wt.wtRoot), false);
		assert.deepEqual(listBranches(repo), ["main"]);
	});

	test("throws WorktreeUnavailableError for non-git directory", async () => {
		const nonGit = path.join(TMP, `non-git-${++seq}`);
		fs.mkdirSync(nonGit, { recursive: true });
		await assert.rejects(
			() => pruneScratchWorktrees({ cwd: nonGit, dryRun: true }),
			(err: unknown) => err instanceof WorktreeUnavailableError && err.reason === "not_git",
		);
	});

	test("formatPruneSummary renders empty, dry-run, live, skipped, and error output cleanly", () => {
		const empty = formatPruneSummary({ repoRoot: "/repo", dryRun: false, removed: [], skippedActive: [], errors: [] });
		assert.equal(empty, "pi-factory prune: nothing to prune.");

		const emptyDry = formatPruneSummary({ repoRoot: "/repo", dryRun: true, removed: [], skippedActive: [], errors: [] });
		assert.equal(emptyDry, "pi-factory prune (dry-run): nothing to prune.");

		const full = formatPruneSummary({
			repoRoot: "/repo",
			dryRun: true,
			removed: [
				{ kind: "worktree", path: "/wt/1", branch: "pi-factory/r1/build", reason: "preserved scratch worktree" },
				{ kind: "branch", branch: "pi-factory/r2/lane-a", reason: "orphaned scratch branch" },
			],
			skippedActive: [{ kind: "worktree", path: "/wt/2", branch: "pi-factory/r3/build", reason: "active run" }],
			errors: [{ candidate: { kind: "branch", branch: "pi-factory/r4/build", reason: "orphaned scratch branch" }, error: "locked" }],
		});
		assert.match(full, /pi-factory prune \(dry-run\) — \/repo/);
		assert.match(full, /Would remove 2 item\(s\):/);
		assert.match(full, /Skipped 1 active\/protected item\(s\):/);
		assert.match(full, /Errors \(1\):/);
	});
});

describe("/factory prune command integration", () => {
	function setupExtension(opts: { runner?: AgentRunner; runsRoot?: string } = {}) {
		const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void>; getArgumentCompletions?: (p: string) => Array<{ value: string }> | null }>();
		const tools = new Map<string, { execute: (...args: unknown[]) => Promise<unknown> }>();
		const handlers = new Map<string, (...args: unknown[]) => unknown>();
		const notifications: Array<{ msg: string; level: string }> = [];

		const pi = {
			registerCommand: (name: string, def: any) => commands.set(name, def),
			registerTool: (def: any) => tools.set(def.name, def),
			registerShortcut: () => {},
			on: (ev: string, fn: any) => handlers.set(ev, fn),
			sendMessage: () => {},
		};
		piFactory(pi as any, { runner: opts.runner, runsRoot: opts.runsRoot ?? RUNS });

		const makeCtx = (cwd: string, hasUI = false) => ({
			cwd,
			hasUI,
			ui: {
				notify: (msg: string, level = "info") => notifications.push({ msg, level }),
				setWidget: () => {},
			},
		});
		return { commands, tools, handlers, notifications, makeCtx };
	}

	test("parsePruneArgs accepts empty, --dry-run, -n and rejects unknown flags", () => {
		assert.deepEqual(parsePruneArgs(""), { ok: true, dryRun: false });
		assert.deepEqual(parsePruneArgs("  --dry-run  "), { ok: true, dryRun: true });
		assert.deepEqual(parsePruneArgs("-n"), { ok: true, dryRun: true });
		assert.deepEqual(parsePruneArgs("--unknown"), { ok: false, error: "Usage: /factory prune [--dry-run]" });
		assert.deepEqual(parsePruneArgs("--dry-run extra"), { ok: false, error: "Usage: /factory prune [--dry-run]" });
	});

	test("command completions include prune; rejects unknown flags; dry-run and live prune notify cleanly", async () => {
		const repo = makeRepo();
		const runDir = path.join(RUNS, `run-${++seq}`);
		const tmpDir = path.join(runDir, "tmp");
		fs.mkdirSync(tmpDir, { recursive: true });
		const wt = await createScratchWorktree({ cwd: repo, runDir, runId: "run-cmd-1", laneId: "build", tmpDir });
		sh(repo, "git", ["branch", "pi-factory/run-cmd-2/lane-x"]);

		const { commands, notifications, makeCtx } = setupExtension();
		const cmd = commands.get("factory")!;
		const comps = (cmd.getArgumentCompletions?.("pr") ?? []).map((c) => c.value);
		assert.deepEqual(comps, ["prune"]);

		const ctx = makeCtx(repo, false);

		// Unknown flag -> usage warning
		await cmd.handler("prune --bogus", ctx);
		assert.equal(notifications.at(-1)?.msg, "Usage: /factory prune [--dry-run]");
		assert.equal(notifications.at(-1)?.level, "warning");

		// --dry-run lists items without deleting
		await cmd.handler("prune --dry-run", ctx);
		assert.match(notifications.at(-1)?.msg ?? "", /dry-run/);
		assert.match(notifications.at(-1)?.msg ?? "", /Would remove 2 item\(s\)/);
		assert.equal(fs.existsSync(wt.wtRoot), true);

		// Live prune removes items
		await cmd.handler("prune", ctx);
		assert.match(notifications.at(-1)?.msg ?? "", /Removed 2 item\(s\)/);
		assert.equal(fs.existsSync(wt.wtRoot), false);
		assert.deepEqual(listBranches(repo), ["main"]);

		// Second prune reports nothing to prune
		await cmd.handler("prune", ctx);
		assert.equal(notifications.at(-1)?.msg, "pi-factory prune: nothing to prune.");
	});

	test("non-git cwd notifies gracefully without throwing", async () => {
		const nonGit = path.join(TMP, `cmd-nongit-${++seq}`);
		fs.mkdirSync(nonGit, { recursive: true });
		const { commands, notifications, makeCtx } = setupExtension();
		await commands.get("factory")!.handler("prune --dry-run", makeCtx(nonGit, false));
		assert.equal(notifications.at(-1)?.level, "warning");
		assert.match(notifications.at(-1)?.msg ?? "", /not a git work tree/i);
	});

	test("in-process active run worktree is protected during /factory prune while stale worktrees are removed", async () => {
		const repo = makeRepo();
		const runDir = path.join(RUNS, `run-${++seq}`);
		const tmpDir = path.join(runDir, "tmp");
		fs.mkdirSync(tmpDir, { recursive: true });
		const staleWt = await createScratchWorktree({ cwd: repo, runDir, runId: "run-stale-active-test", laneId: "build", tmpDir });

		let releaseBuilder!: () => void;
		let builderStarted!: () => void;
		const builderStartedP = new Promise<void>((r) => (builderStarted = r));
		const releaseBuilderP = new Promise<void>((r) => (releaseBuilder = r));

		const runner: AgentRunner = {
			async run(opts: RunOptions): Promise<RunnerResult> {
				if (!opts.readOnly) {
					builderStarted();
					await releaseBuilderP;
				}
				return {
					status: "ok",
					text: '```json\n{"verdict":"APPROVED","findings":[]}\n```',
					sessionId: "sess-1",
					sessionFile: path.join(TMP, "sess-1.jsonl"),
					telemetry: { turn: 1, activity: "done", inputTokens: 1, outputTokens: 1, totalTokens: 2, cost: 0 },
					stderrTail: "",
					exitCode: 0,
					signal: null,
				};
			},
		};

		const { commands, tools, handlers, notifications, makeCtx } = setupExtension({ runner });
		const ctx = makeCtx(repo, false);
		handlers.get("session_start")?.({}, ctx);

		// Start a background build_review run (which creates an active scratch worktree).
		const runTool = tools.get("factory_run")!;
		await runTool.execute(
			"call-1",
			{ mode: "build_review", task: "test active protection", cwd: repo, autoRecon: false, background: true },
			undefined,
			undefined,
			ctx,
		);
		await builderStartedP;

		// Run /factory prune while the build_review run is active!
		await commands.get("factory")!.handler("prune", ctx);
		const summary = notifications.at(-1)?.msg ?? "";
		assert.match(summary, /Removed 1 item\(s\)/);
		assert.match(summary, /Skipped 1 active\/protected item\(s\)/);

		// Stale worktree was removed, active worktree still exists!
		assert.equal(fs.existsSync(staleWt.wtRoot), false);
		assert.equal(listWorktreePaths(repo).length, 2);

		// Let the active run finish and clean up.
		releaseBuilder();
		handlers.get("session_shutdown")?.();
	});

	test("regression (P0): stale worktree metadata never deletes a reused directory or symlink target", async () => {
		const repo = makeRepo();
		const runDir1 = path.join(RUNS, `run-${++seq}`);
		const runDir2 = path.join(RUNS, `run-${++seq}`);
		const tmpDir = path.join(TMP, `tmp-${++seq}`);
		fs.mkdirSync(tmpDir, { recursive: true });

		// 1. Reused directory: .git file removed, unrelated sentinel file written.
		const wtReused = await createScratchWorktree({ cwd: repo, runDir: runDir1, runId: "run-reused", laneId: "build", tmpDir });
		fs.rmSync(path.join(wtReused.wtRoot, ".git"), { force: true });
		const reusedSentinel = path.join(wtReused.wtRoot, "sentinel.txt");
		fs.writeFileSync(reusedSentinel, "KEEP_ME\n");

		// 2. Symlink replacement pointing to an unrelated directory with a sentinel file.
		const wtSymlinked = await createScratchWorktree({ cwd: repo, runDir: runDir2, runId: "run-symlinked", laneId: "build", tmpDir });
		fs.rmSync(wtSymlinked.wtRoot, { recursive: true, force: true });
		const unrelatedTarget = path.join(TMP, `unrelated-target-${++seq}`);
		fs.mkdirSync(unrelatedTarget, { recursive: true });
		const targetSentinel = path.join(unrelatedTarget, "important.txt");
		fs.writeFileSync(targetSentinel, "DO_NOT_DELETE\n");
		fs.symlinkSync(unrelatedTarget, wtSymlinked.wtRoot);

		const res = await pruneScratchWorktrees({ cwd: repo, dryRun: false });
		assert.equal(res.errors.length, 0);
		assert.equal(res.removed.length, 2);

		// Git metadata and scratch branches are cleaned up, while disk data is completely untouched.
		assert.deepEqual(listWorktreePaths(repo), [repo]);
		assert.deepEqual(listBranches(repo), ["main"]);
		assert.equal(fs.readFileSync(reusedSentinel, "utf8"), "KEEP_ME\n");
		assert.equal(fs.readFileSync(targetSentinel, "utf8"), "DO_NOT_DELETE\n");
		assert.equal(fs.lstatSync(wtSymlinked.wtRoot).isSymbolicLink(), true);
	});

	test("regression (P1): targeted metadata cleanup preserves active and non-factory missing worktree registrations", async () => {
		const repo = makeRepo();
		const runDir1 = path.join(RUNS, `run-${++seq}`);
		const runDir2 = path.join(RUNS, `run-${++seq}`);
		const tmpDir = path.join(TMP, `tmp-${++seq}`);
		fs.mkdirSync(tmpDir, { recursive: true });

		const wtEligible = await createScratchWorktree({ cwd: repo, runDir: runDir1, runId: "run-stale-elig", laneId: "build", tmpDir });
		const wtActiveMissing = await createScratchWorktree({ cwd: repo, runDir: runDir2, runId: "run-active-miss", laneId: "build", tmpDir });
		const wtUserMissing = path.join(TMP, `user-missing-${++seq}`);
		sh(repo, "git", ["worktree", "add", "-b", "feature/user-missing", wtUserMissing, "HEAD"]);

		// Delete all three directories so all three are prunable in git.
		fs.rmSync(wtEligible.wtRoot, { recursive: true, force: true });
		fs.rmSync(wtActiveMissing.wtRoot, { recursive: true, force: true });
		fs.rmSync(wtUserMissing, { recursive: true, force: true });

		const res = await pruneScratchWorktrees({
			cwd: repo,
			dryRun: false,
			activeRunIds: new Set(["run-active-miss"]),
		});
		assert.equal(res.errors.length, 0);
		assert.equal(res.removed.length, 1);
		assert.equal(res.removed[0]?.runId, "run-stale-elig");
		assert.equal(res.skippedActive.length, 1);
		assert.equal(res.skippedActive[0]?.runId, "run-active-miss");

		// Eligible registration & branch are gone; active & non-factory registrations & branches survive!
		const remainingWts = listWorktreePaths(repo).map((p) => path.resolve(p));
		assert.ok(!remainingWts.includes(path.resolve(wtEligible.wtRoot)));
		assert.ok(remainingWts.includes(path.resolve(wtActiveMissing.wtRoot)));
		assert.ok(remainingWts.includes(path.resolve(wtUserMissing)));

		const remainingBranches = listBranches(repo);
		assert.ok(!remainingBranches.includes("pi-factory/run-stale-elig/build"));
		assert.ok(remainingBranches.includes("pi-factory/run-active-miss/build"));
		assert.ok(remainingBranches.includes("feature/user-missing"));
	});

	test("regression (P1): nested non-factory or active worktree inside a scratch worktree blocks parent removal", async () => {
		const repo = makeRepo();
		const runDir1 = path.join(RUNS, `run-${++seq}`);
		const runDir2 = path.join(RUNS, `run-${++seq}`);
		const tmpDir = path.join(TMP, `tmp-${++seq}`);
		fs.mkdirSync(tmpDir, { recursive: true });

		// 1. Eligible parent containing a nested non-factory checkout.
		const wtParentUser = await createScratchWorktree({ cwd: repo, runDir: runDir1, runId: "run-parent-user", laneId: "build", tmpDir });
		const nestedUserWt = path.join(wtParentUser.wtRoot, "nested-user");
		sh(repo, "git", ["worktree", "add", "-b", "feature/nested-user", nestedUserWt, "HEAD"]);
		const nestedSentinel = path.join(nestedUserWt, "keep.txt");
		fs.writeFileSync(nestedSentinel, "NESTED_USER\n");

		// 2. Eligible parent containing a nested active scratch worktree.
		const wtParentActive = await createScratchWorktree({ cwd: repo, runDir: runDir2, runId: "run-parent-active", laneId: "build", tmpDir });
		const nestedActiveWt = path.join(wtParentActive.wtRoot, "nested-active");
		sh(repo, "git", ["worktree", "add", "-b", "pi-factory/run-child-active/build", nestedActiveWt, "HEAD"]);

		const dry = await pruneScratchWorktrees({
			cwd: repo,
			dryRun: true,
			activeRunIds: new Set(["run-child-active"]),
		});
		assert.equal(dry.removed.length, 0);
		assert.ok(dry.skippedActive.some((c) => c.runId === "run-parent-user" && /contains protected/i.test(c.reason)));
		assert.ok(dry.skippedActive.some((c) => c.runId === "run-parent-active" && /contains protected/i.test(c.reason)));

		const live = await pruneScratchWorktrees({
			cwd: repo,
			dryRun: false,
			activeRunIds: new Set(["run-child-active"]),
		});
		assert.equal(live.errors.length, 0);
		assert.equal(live.removed.length, 0);
		assert.equal(fs.readFileSync(nestedSentinel, "utf8"), "NESTED_USER\n");
		assert.equal(fs.existsSync(nestedActiveWt), true);
		const branches = listBranches(repo);
		assert.ok(branches.includes("feature/nested-user"));
		assert.ok(branches.includes("pi-factory/run-parent-user/build"));
		assert.ok(branches.includes("pi-factory/run-parent-active/build"));
		assert.ok(branches.includes("pi-factory/run-child-active/build"));
	});

	test("regression (P1): live revalidation hook protects runs that become active mid-prune", async () => {
		const repo = makeRepo();
		const runDir1 = path.join(RUNS, `run-${++seq}`);
		const runDir2 = path.join(RUNS, `run-${++seq}`);
		const tmpDir = path.join(TMP, `tmp-${++seq}`);
		fs.mkdirSync(tmpDir, { recursive: true });

		const wt1 = await createScratchWorktree({ cwd: repo, runDir: runDir1, runId: "run-mid-1", laneId: "build", tmpDir });
		const wt2 = await createScratchWorktree({ cwd: repo, runDir: runDir2, runId: "run-mid-2", laneId: "build", tmpDir });

		let calls = 0;
		const res = await pruneScratchWorktrees({
			cwd: repo,
			dryRun: false,
			getActiveProtection: () => {
				calls++;
				// After initial classification, run-mid-2 becomes active before its removal!
				return calls >= 3 ? { activeRunIds: new Set(["run-mid-2"]) } : {};
			},
		});
		assert.equal(res.errors.length, 0);
		assert.equal(fs.existsSync(wt1.wtRoot), false);
		assert.equal(fs.existsSync(wt2.wtRoot), true);
		assert.ok(res.skippedActive.some((c) => c.runId === "run-mid-2"));
		assert.ok(listBranches(repo).includes("pi-factory/run-mid-2/build"));
	});

	test("regression (P0): --track before or after /factory prune is rejected and never turns dry-run into live deletion", async () => {
		const repo = makeRepo();
		const runDir = path.join(RUNS, `run-${++seq}`);
		const tmpDir = path.join(runDir, "tmp");
		fs.mkdirSync(tmpDir, { recursive: true });
		const wt = await createScratchWorktree({ cwd: repo, runDir, runId: "run-track-guard", laneId: "build", tmpDir });
		sh(repo, "git", ["branch", "pi-factory/run-track-orphan/lane-a"]);

		const { commands, notifications, makeCtx } = setupExtension();
		const cmd = commands.get("factory")!;
		const ctx = makeCtx(repo, false);

		for (const bad of ["prune --track --dry-run", "prune --track foo", "--track foo prune", "--track=foo prune --dry-run"]) {
			await cmd.handler(bad, ctx);
			assert.equal(notifications.at(-1)?.msg, "Usage: /factory prune [--dry-run]", `expected usage error for: ${bad}`);
			assert.equal(notifications.at(-1)?.level, "warning");
		}

		// Neither worktree nor branch was deleted!
		assert.equal(fs.existsSync(wt.wtRoot), true);
		const branches = listBranches(repo);
		assert.ok(branches.includes("pi-factory/run-track-guard/build"));
		assert.ok(branches.includes("pi-factory/run-track-orphan/lane-a"));
	});

	test("regression (P1): live /factory prune mutually excludes concurrent factory_run launches", async () => {
		const repo = makeRepo();
		const runDir = path.join(RUNS, `run-${++seq}`);
		const tmpDir = path.join(runDir, "tmp");
		fs.mkdirSync(tmpDir, { recursive: true });
		await createScratchWorktree({ cwd: repo, runDir, runId: "run-mutex-stale", laneId: "build", tmpDir });

		const dummyRunner: AgentRunner = {
			async run(): Promise<RunnerResult> {
				return {
					status: "ok",
					text: '```json\n{"verdict":"APPROVED","findings":[]}\n```',
					sessionId: "s",
					sessionFile: path.join(TMP, "s.jsonl"),
					telemetry: { turn: 1, activity: "done", inputTokens: 1, outputTokens: 1, totalTokens: 2, cost: 0 },
					stderrTail: "",
					exitCode: 0,
					signal: null,
				};
			},
		};

		const { commands, tools, handlers, makeCtx } = setupExtension({ runner: dummyRunner });
		const ctx = makeCtx(repo, false);
		handlers.get("session_start")?.({}, ctx);

		// Kick off live prune without awaiting yet, then immediately try to launch factory_run.
		const pruneP = commands.get("factory")!.handler("prune", ctx);
		const launchRes = (await tools.get("factory_run")!.execute(
			"call-race",
			{ mode: "build_review", task: "concurrent launch", cwd: repo, autoRecon: false, background: true },
			undefined,
			undefined,
			ctx,
		)) as { content: Array<{ text: string }>; details: { error?: string } };

		assert.equal(launchRes.details.error, "busy");
		assert.match(launchRes.content[0]?.text ?? "", /prune is currently in progress/i);

		await pruneP;
		handlers.get("session_shutdown")?.();
	});

	test("regression (P0): eligible scratch parent is skipped when it contains a reused stale scratch child with sentinel files", async () => {
		const repo = makeRepo();
		const runDir = path.join(RUNS, `run-${++seq}`);
		const tmpDir = path.join(TMP, `tmp-${++seq}`);
		fs.mkdirSync(tmpDir, { recursive: true });

		// Eligible live scratch parent.
		const wtParent = await createScratchWorktree({ cwd: repo, runDir, runId: "run-parent-reused", laneId: "build", tmpDir });
		// Nested scratch child inside parent whose .git file was removed and directory reused.
		const nestedChild = path.join(wtParent.wtRoot, "nested-reused-child");
		sh(repo, "git", ["worktree", "add", "-b", "pi-factory/run-child-reused/build", nestedChild, "HEAD"]);
		fs.rmSync(path.join(nestedChild, ".git"), { force: true });
		const childSentinel = path.join(nestedChild, "unrelated.txt");
		fs.writeFileSync(childSentinel, "KEEP_NESTED_SENTINEL\n");

		const res = await pruneScratchWorktrees({ cwd: repo, dryRun: false });
		assert.equal(res.errors.length, 0);
		// Parent MUST be skipped so it cannot recursively delete the reused child!
		assert.ok(res.skippedActive.some((c) => c.runId === "run-parent-reused" && /contains protected/i.test(c.reason)));
		// Child's registration MUST also be preserved so a subsequent prune never deletes the parent + sentinel!
		assert.ok(res.skippedActive.some((c) => c.runId === "run-child-reused" && /protects parent/i.test(c.reason)));
		assert.equal(res.removed.length, 0);

		// Invoke live prune a SECOND time: sentinel files and both protections MUST survive repeated prunes!
		const res2 = await pruneScratchWorktrees({ cwd: repo, dryRun: false });
		assert.equal(res2.errors.length, 0);
		assert.equal(res2.removed.length, 0);
		assert.ok(res2.skippedActive.some((c) => c.runId === "run-parent-reused" && /contains protected/i.test(c.reason)));
		assert.ok(res2.skippedActive.some((c) => c.runId === "run-child-reused" && /protects parent/i.test(c.reason)));

		// Both the sentinel file and parent directory remain intact after both invocations.
		assert.equal(fs.readFileSync(childSentinel, "utf8"), "KEEP_NESTED_SENTINEL\n");
		assert.equal(fs.existsSync(wtParent.wtRoot), true);
		const branches = listBranches(repo);
		assert.ok(branches.includes("pi-factory/run-parent-reused/build"));
		assert.ok(branches.includes("pi-factory/run-child-reused/build"));
	});

	test("regression (P1): protected checkout becoming missing mid-prune is not pruned by final git worktree prune", async () => {
		const repo = makeRepo();
		const runDir = path.join(RUNS, `run-${++seq}`);
		const tmpDir = path.join(TMP, `tmp-${++seq}`);
		fs.mkdirSync(tmpDir, { recursive: true });

		const wtEligible = await createScratchWorktree({ cwd: repo, runDir, runId: "run-elig-mid-miss", laneId: "build", tmpDir });
		const wtUser = path.join(TMP, `user-mid-miss-${++seq}`);
		sh(repo, "git", ["worktree", "add", "-b", "feature/mid-miss", wtUser, "HEAD"]);

		// Delete wtEligible up front; delete wtUser *mid-prune* during the async loop (after classification!).
		fs.rmSync(wtEligible.wtRoot, { recursive: true, force: true });
		let deletedUserMidPrune = false;
		let cbCalls = 0;

		const res = await pruneScratchWorktrees({
			cwd: repo,
			dryRun: false,
			getActiveProtection: () => {
				cbCalls++;
				// Call 1 happens during Phase 1a classification; call 2+ happens during Phase 1b removal.
				if (cbCalls >= 2 && !deletedUserMidPrune) {
					deletedUserMidPrune = true;
					fs.rmSync(wtUser, { recursive: true, force: true });
				}
				return {};
			},
		});
		assert.equal(deletedUserMidPrune, true);
		assert.equal(res.errors.length, 0);
		assert.equal(res.removed.length, 1);
		assert.equal(res.removed[0]?.runId, "run-elig-mid-miss");

		// wtUser's git registration MUST still exist even though its directory disappeared mid-prune!
		const remainingWts = listWorktreePaths(repo).map((p) => path.resolve(p));
		assert.ok(!remainingWts.includes(path.resolve(wtEligible.wtRoot)));
		assert.ok(remainingWts.includes(path.resolve(wtUser)));
		assert.ok(listBranches(repo).includes("feature/mid-miss"));
	});

	test("regression (P1): live activeRunIds revalidation without paths protects newly active nested child from parent removal", async () => {
		const repo = makeRepo();
		const runDir = path.join(RUNS, `run-${++seq}`);
		const tmpDir = path.join(TMP, `tmp-${++seq}`);
		fs.mkdirSync(tmpDir, { recursive: true });

		const wtParent = await createScratchWorktree({ cwd: repo, runDir, runId: "run-parent-live-id", laneId: "build", tmpDir });
		const nestedChild = path.join(wtParent.wtRoot, "nested-live-child");
		sh(repo, "git", ["worktree", "add", "-b", "pi-factory/run-child-live-id/build", nestedChild, "HEAD"]);
		const childFile = path.join(nestedChild, "active.txt");
		fs.writeFileSync(childFile, "ACTIVE_CHILD\n");

		let calls = 0;
		const res = await pruneScratchWorktrees({
			cwd: repo,
			dryRun: false,
			getActiveProtection: () => {
				calls++;
				// Calls 1..2 are Phase 1a classification (both parent and child look inactive).
				// Call 3+ is Phase 1b before parent removal: child's runId becomes active WITHOUT passing its path!
				return calls >= 3 ? { activeRunIds: new Set(["run-child-live-id"]) } : {};
			},
		});
		assert.equal(res.errors.length, 0);
		assert.equal(res.removed.length, 0);
		assert.ok(res.skippedActive.some((c) => c.runId === "run-parent-live-id" && /contains protected/i.test(c.reason)));
		assert.ok(res.skippedActive.some((c) => c.runId === "run-child-live-id" && /active run/i.test(c.reason)));

		assert.equal(fs.readFileSync(childFile, "utf8"), "ACTIVE_CHILD\n");
		const branches = listBranches(repo);
		assert.ok(branches.includes("pi-factory/run-parent-live-id/build"));
		assert.ok(branches.includes("pi-factory/run-child-live-id/build"));
	});

	test("regression (P1): newly registered nested checkout created during revalidation blocks parent deletion", async () => {
		const repo = makeRepo();
		const runDir = path.join(RUNS, `run-${++seq}`);
		const tmpDir = path.join(TMP, `tmp-${++seq}`);
		fs.mkdirSync(tmpDir, { recursive: true });

		const wtParent = await createScratchWorktree({ cwd: repo, runDir, runId: "run-parent-late-nest", laneId: "build", tmpDir });
		const nestedLate = path.join(wtParent.wtRoot, "late-nested-child");
		const lateSentinel = path.join(nestedLate, "late.txt");

		let created = false;
		let calls = 0;
		const res = await pruneScratchWorktrees({
			cwd: repo,
			dryRun: false,
			getActiveProtection: () => {
				calls++;
				// Call 1 is Phase 1a classification; call 2+ is Phase 1b right before parent removal:
				// create a brand-new nested checkout mid-prune and report only its runId as active!
				if (calls >= 2 && !created) {
					created = true;
					sh(repo, "git", ["worktree", "add", "-b", "pi-factory/run-late-child/build", nestedLate, "HEAD"]);
					fs.writeFileSync(lateSentinel, "LATE_CHILD_ALIVE\n");
				}
				return created ? { activeRunIds: new Set(["run-late-child"]) } : {};
			},
		});
		assert.equal(created, true);
		assert.equal(res.errors.length, 0);
		assert.equal(res.removed.length, 0);
		assert.ok(res.skippedActive.some((c) => c.runId === "run-parent-late-nest" && /contains protected/i.test(c.reason)));
		assert.equal(fs.readFileSync(lateSentinel, "utf8"), "LATE_CHILD_ALIVE\n");
	});

	test("regression (P1): newly registered and deleted non-factory worktree during removal loop survives final cleanup", async () => {
		const repo = makeRepo();
		const runDir = path.join(RUNS, `run-${++seq}`);
		const tmpDir = path.join(TMP, `tmp-${++seq}`);
		fs.mkdirSync(tmpDir, { recursive: true });

		const wtEligible = await createScratchWorktree({ cwd: repo, runDir, runId: "run-elig-late-user", laneId: "build", tmpDir });
		const wtLateUser = path.join(TMP, `late-user-missing-${++seq}`);
		let createdLateUser = false;
		let calls = 0;

		const res = await pruneScratchWorktrees({
			cwd: repo,
			dryRun: false,
			getActiveProtection: () => {
				calls++;
				// After Phase 1a classification (when 0 protected worktrees existed), create & remove a non-factory worktree!
				if (calls >= 2 && !createdLateUser) {
					createdLateUser = true;
					sh(repo, "git", ["worktree", "add", "-b", "feature/late-user-miss", wtLateUser, "HEAD"]);
					fs.rmSync(wtLateUser, { recursive: true, force: true });
				}
				return {};
			},
		});
		assert.equal(createdLateUser, true);
		assert.equal(res.errors.length, 0);
		assert.equal(res.removed.length, 1);
		assert.equal(res.removed[0]?.runId, "run-elig-late-user");

		// The newly registered non-factory worktree registration MUST NOT be wiped by global `git worktree prune`!
		const remainingWts = listWorktreePaths(repo).map((p) => path.resolve(p));
		assert.ok(remainingWts.includes(path.resolve(wtLateUser)));
		assert.ok(listBranches(repo).includes("feature/late-user-miss"));
	});
});
