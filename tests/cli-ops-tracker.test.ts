import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { ASCII_WIDTH } from "../extensions/pi-factory/cli/ascii.ts";
import {
	executePruneCommand,
	executeRunnersCommand,
} from "../extensions/pi-factory/cli/cmd-ops.ts";
import { executeTrackerCommand } from "../extensions/pi-factory/cli/cmd-tracker.ts";
import { CliError, EXIT_CODE } from "../extensions/pi-factory/cli/types.ts";
import { appendSeatMetric } from "../extensions/pi-factory/runners/metrics.ts";
import { RunnerRegistry } from "../extensions/pi-factory/runners/registry.ts";
import type { ModelInfo, QuotaReport, RegisteredRunner, RunnerResult } from "../extensions/pi-factory/types.ts";
import { createScratchWorktree } from "../extensions/pi-factory/worktree.ts";

const PURE_PRINTABLE_ASCII_RE = /^[\x20-\x7E]*$/;

function assertPureAscii78(text: string, label: string): void {
	const lines = text.split("\n");
	assert.ok(lines.length > 0, `${label}: output should have at least one line`);
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		assert.match(
			line,
			PURE_PRINTABLE_ASCII_RE,
			`${label}: line ${i + 1} contains non-printable/non-ASCII chars: ${JSON.stringify(line)}`,
		);
		assert.ok(
			line.length <= ASCII_WIDTH,
			`${label}: line ${i + 1} exceeds ${ASCII_WIDTH} cols (${line.length}): ${JSON.stringify(line)}`,
		);
	}
}

function makeTempDir(prefix: string): string {
	return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "Test",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test",
			GIT_COMMITTER_EMAIL: "test@example.com",
		},
	}).trim();
}

function initGitRepo(dir: string, opts?: { unborn?: boolean }): void {
	git(dir, ["init", "-q"]);
	git(dir, ["config", "user.name", "Test"]);
	git(dir, ["config", "user.email", "test@example.com"]);
	if (!opts?.unborn) {
		fs.writeFileSync(path.join(dir, "README.md"), "# test\n", "utf8");
		git(dir, ["add", "README.md"]);
		git(dir, ["commit", "-q", "-m", "initial"]);
	}
}

function makeFakeRunner(args: {
	id: string;
	models: ModelInfo[];
	quota: QuotaReport;
}): RegisteredRunner {
	return {
		id: args.id,
		canHandle(model: string): boolean {
			return args.models.some((m) => m.id === model);
		},
		describe(model: string): ModelInfo {
			return (
				args.models.find((m) => m.id === model) ?? {
					id: model,
					runnerId: args.id,
					family: "unknown",
					providerKey: args.id,
					source: "inferred",
				}
			);
		},
		async run(): Promise<RunnerResult> {
			return {
				text: "",
				status: "ok",
				telemetry: {
					turn: 0,
					activity: "",
					inputTokens: 0,
					outputTokens: 0,
					totalTokens: 0,
					cost: 0,
				},
				stderrTail: "",
				exitCode: 0,
				signal: null,
			};
		},
		async listModels(): Promise<ModelInfo[]> {
			return args.models;
		},
		async checkQuota(): Promise<QuotaReport> {
			return args.quota;
		},
	};
}

// --- Ops commands: runners & prune ----------------------------------------------------

describe("E7-04 cmd-ops: runners", () => {
	it("runs status, sync, metrics (omitting role when unfiltered), and note in a non-git dir with strict <=78-col ASCII", async () => {
		const nonGitDir = makeTempDir("pi-factory-ops-nongit-");
		const catalogPath = path.join(nonGitDir, "catalog.json");
		const configPath = path.join(nonGitDir, "runners.json");
		const metricsPath = path.join(nonGitDir, "metrics.jsonl");

		try {
			// Pre-seed user config with stale configured models so sync reports staleConfiguredModels.
			fs.writeFileSync(
				configPath,
				JSON.stringify(
					{
						roles: {
							builder: [
								"provider-alpha/super-long-stale-model-identifier-001",
								"provider-alpha/super-long-stale-model-identifier-002",
							],
						},
					},
					null,
					2,
				),
				"utf8",
			);

			const manyModels: ModelInfo[] = Array.from({ length: 8 }, (_, idx) => ({
				id: `provider-beta/very-long-model-name-for-wrapping-test-00${idx + 1}`,
				runnerId: "pi",
				family: idx % 2 === 0 ? "openai" : "anthropic",
				providerKey: "provider-beta",
				source: "discovered",
			}));

			let currentModels = [...manyModels];
			const registry = new RunnerRegistry();
			registry.register({
				...makeFakeRunner({
					id: "pi",
					models: currentModels,
					quota: {
						runnerId: "pi",
						supported: true,
						authStatus: "ready",
						checkedAt: "2026-12-16T00:00:00.000Z",
						windows: [
							{
								id: "w1",
								window: "5h-rolling-window-with-very-long-descriptive-label-that-must-wrap-cleanly",
								remainingPct: 87,
								status: "ok",
								resetsAt: "2026-12-16T05:00:00.000Z",
							},
						],
						providers: {
							"provider-beta": {
								authStatus: "ready",
								detail: "All systems nominal — verified with Unicode \u2014 and \x1b[32mANSI\x1b[0m text that is quite long",
							},
						},
						diagnostic:
							"Long diagnostic line with \x1b[31mred ANSI\x1b[0m and Unicode \u2014 dashes exceeding seventy-eight columns easily",
					},
				}),
				async listModels() {
					return currentModels;
				},
			});

			// 1. status (before sync)
			const st1 = await executeRunnersCommand(
				{ kind: "runners", cwd: nonGitDir, format: "ascii", action: "status", forceRefresh: true },
				{ registry, catalogPath, configPath, metricsPath },
			);
			assert.equal(st1.exitCode, EXIT_CODE.OK);
			assertPureAscii78(st1.ascii, "runners status");
			const st1Json = st1.json as { ok: boolean; action: string; runners: QuotaReport[]; catalogSyncedAt: string | null; modelCount: number };
			assert.equal(st1Json.ok, true);
			assert.equal(st1Json.action, "status");
			assert.equal(st1Json.runners.length, 1);
			assert.equal(st1Json.catalogSyncedAt, null);
			assert.equal(st1Json.modelCount, 0);

			// 2. sync with many added + stale models
			const sync1 = await executeRunnersCommand(
				{ kind: "runners", cwd: nonGitDir, format: "ascii", action: "sync" },
				{ registry, catalogPath, configPath, metricsPath },
			);
			assert.equal(sync1.exitCode, EXIT_CODE.OK);
			assertPureAscii78(sync1.ascii, "runners sync (initial)");
			const sync1Json = sync1.json as {
				ok: boolean;
				action: string;
				syncedAt: string;
				totalModels: number;
				diff: { added: string[]; removed: string[]; staleConfiguredModels: string[] };
			};
			assert.equal(sync1Json.ok, true);
			assert.equal(sync1Json.action, "sync");
			assert.equal(sync1Json.totalModels, 8);
			assert.equal(sync1Json.diff.added.length, 8);
			assert.equal(sync1Json.diff.staleConfiguredModels.length, 2);

			// Second sync after removing 4 models to exercise long removed list wrapping
			currentModels = manyModels.slice(0, 4);
			const sync2 = await executeRunnersCommand(
				{ kind: "runners", cwd: nonGitDir, format: "ascii", action: "sync" },
				{ registry, catalogPath, configPath, metricsPath },
			);
			assert.equal(sync2.exitCode, EXIT_CODE.OK);
			assertPureAscii78(sync2.ascii, "runners sync (removed)");
			const sync2Json = sync2.json as { diff: { removed: string[] } };
			assert.equal(sync2Json.diff.removed.length, 4);

			// 3. note: save long note + avoid roles, then read, then clear
			const longModel = "provider-beta/very-long-model-name-for-wrapping-test-001";
			const noteSave = await executeRunnersCommand(
				{
					kind: "runners",
					cwd: nonGitDir,
					format: "ascii",
					action: "note",
					model: longModel,
					avoidRoles: ["reviewer", "council"],
					noteText:
						"Prefer for fast iteration — tends to miss subtle concurrency bugs when reviewing large diffs across multiple worktrees",
				},
				{ registry, catalogPath, configPath, metricsPath },
			);
			assert.equal(noteSave.exitCode, EXIT_CODE.OK);
			assertPureAscii78(noteSave.ascii, "runners note save");

			// 4. metrics (unfiltered: role MUST be omitted, NOT null)
			appendSeatMetric(
				{
					timestamp: "2026-12-16T01:00:00.000Z",
					runId: "run-001",
					model: longModel,
					runnerId: "pi",
					family: "openai",
					role: "builder",
					status: "ok",
					durationMs: 4200,
					turns: 4,
					totalTokens: 12000,
					cost: 0.15,
					gatePassedFirstRound: true,
				},
				{ metricsPath },
			);
			appendSeatMetric(
				{
					timestamp: "2026-12-16T02:00:00.000Z",
					runId: "run-002",
					model: "provider-beta/very-long-model-name-for-wrapping-test-002",
					runnerId: "pi",
					family: "anthropic",
					role: "reviewer",
					status: "ok",
					durationMs: 3100,
					cost: 0.09,
				},
				{ metricsPath },
			);

			const mAll = await executeRunnersCommand(
				{ kind: "runners", cwd: nonGitDir, format: "ascii", action: "metrics" },
				{ registry, catalogPath, configPath, metricsPath },
			);
			assert.equal(mAll.exitCode, EXIT_CODE.OK);
			assertPureAscii78(mAll.ascii, "runners metrics (all)");
			const mAllJson = mAll.json as Record<string, unknown>;
			assert.equal(mAllJson.ok, true);
			assert.equal(mAllJson.action, "metrics");
			assert.equal("role" in mAllJson, false, "role must be omitted when unfiltered (not null)");
			assert.equal((mAllJson.scorecards as unknown[]).length, 2);

			// metrics filtered by role
			const mBuilder = await executeRunnersCommand(
				{ kind: "runners", cwd: nonGitDir, format: "ascii", action: "metrics", role: "builder" },
				{ registry, catalogPath, configPath, metricsPath },
			);
			assert.equal(mBuilder.exitCode, EXIT_CODE.OK);
			assertPureAscii78(mBuilder.ascii, "runners metrics (builder)");
			const mBuilderJson = mBuilder.json as { role?: string; scorecards: unknown[] };
			assert.equal(mBuilderJson.role, "builder");
			assert.equal(mBuilderJson.scorecards.length, 1);

			// note clear
			const noteClear = await executeRunnersCommand(
				{
					kind: "runners",
					cwd: nonGitDir,
					format: "ascii",
					action: "note",
					model: longModel,
					clear: true,
				},
				{ registry, catalogPath, configPath, metricsPath },
			);
			assert.equal(noteClear.exitCode, EXIT_CODE.OK);
			assertPureAscii78(noteClear.ascii, "runners note clear");

			// Invalid role & invalid model map to EXIT_CODE.USAGE
			await assert.rejects(
				() =>
					executeRunnersCommand(
						{ kind: "runners", cwd: nonGitDir, format: "ascii", action: "metrics", role: "not_a_role" },
						{ registry, catalogPath, configPath, metricsPath },
					),
				(err: unknown) => err instanceof CliError && err.exitCode === EXIT_CODE.USAGE,
			);
			await assert.rejects(
				() =>
					executeRunnersCommand(
						{ kind: "runners", cwd: nonGitDir, format: "ascii", action: "note", model: "-bad model" },
						{ registry, catalogPath, configPath, metricsPath },
					),
				(err: unknown) => err instanceof CliError && err.exitCode === EXIT_CODE.USAGE,
			);
			await assert.rejects(
				() =>
					executeRunnersCommand(
						{
							kind: "runners",
							cwd: nonGitDir,
							format: "ascii",
							action: "note",
							model: longModel,
							avoidRoles: ["invalid_role"],
						},
						{ registry, catalogPath, configPath, metricsPath },
					),
				(err: unknown) => err instanceof CliError && err.exitCode === EXIT_CODE.USAGE,
			);
		} finally {
			fs.rmSync(nonGitDir, { recursive: true, force: true });
		}
	});
});

describe("E7-04 cmd-ops: prune", () => {
	it("refuses non-git directory with exit 7 (GIT_REQUIRED)", async () => {
		const nonGitDir = makeTempDir("pi-factory-prune-nongit-");
		try {
			await assert.rejects(
				() =>
					executePruneCommand({
						kind: "prune",
						cwd: nonGitDir,
						format: "ascii",
						dryRun: true,
					}),
				(err: unknown) =>
					err instanceof CliError &&
					err.exitCode === EXIT_CODE.REFUSED &&
					err.code === "GIT_REQUIRED",
			);
		} finally {
			fs.rmSync(nonGitDir, { recursive: true, force: true });
		}
	});

	it("forwards getActiveProtection and dryRun on a real git repo and keeps ASCII <=78 cols", async () => {
		const repoDir = makeTempDir("pi-factory-prune-git-");
		const runsDir = makeTempDir("pi-factory-prune-runs-with-a-very-long-directory-name-segment-");
		try {
			initGitRepo(repoDir);
			const runId = "20261216-120000-abcdef";
			const runDir = path.join(runsDir, runId);
			const tmpDir = path.join(runDir, "tmp");
			fs.mkdirSync(tmpDir, { recursive: true });

			const wt = await createScratchWorktree({
				cwd: repoDir,
				runDir,
				runId,
				laneId: "lane-long-name-01",
				tmpDir,
			});

			// 1. Protected via getActiveProtection -> skipped, not removed
			const protectedRes = await executePruneCommand(
				{ kind: "prune", cwd: repoDir, format: "ascii", dryRun: false },
				{
					getActiveProtection: () => ({
						activeRunIds: new Set([runId]),
						activeWorktreePaths: new Set([wt.wtRoot]),
					}),
				},
			);
			assert.equal(protectedRes.exitCode, EXIT_CODE.OK);
			assertPureAscii78(protectedRes.ascii, "prune protected");
			const protJson = protectedRes.json as { ok: boolean; removed: unknown[]; skippedActive: unknown[] };
			assert.equal(protJson.ok, true);
			assert.equal(protJson.removed.length, 0);
			assert.ok(protJson.skippedActive.length >= 1);
			assert.equal(fs.existsSync(wt.wtRoot), true);

			// 2. Unprotected dry-run -> reports candidate without deleting
			const dryRes = await executePruneCommand({
				kind: "prune",
				cwd: repoDir,
				format: "ascii",
				dryRun: true,
			});
			assert.equal(dryRes.exitCode, EXIT_CODE.OK);
			assertPureAscii78(dryRes.ascii, "prune dry-run");
			const dryJson = dryRes.json as { ok: boolean; dryRun: boolean; removed: unknown[] };
			assert.equal(dryJson.ok, true);
			assert.equal(dryJson.dryRun, true);
			assert.ok(dryJson.removed.length >= 1);
			assert.equal(fs.existsSync(wt.wtRoot), true);

			// 3. Unprotected live prune -> removes worktree & scratch branch
			const liveRes = await executePruneCommand({
				kind: "prune",
				cwd: repoDir,
				format: "ascii",
				dryRun: false,
			});
			assert.equal(liveRes.exitCode, EXIT_CODE.OK);
			assertPureAscii78(liveRes.ascii, "prune live");
			const liveJson = liveRes.json as { ok: boolean; removed: unknown[] };
			assert.equal(liveJson.ok, true);
			assert.ok(liveJson.removed.length >= 1);
			assert.equal(fs.existsSync(wt.wtRoot), false);
		} finally {
			fs.rmSync(repoDir, { recursive: true, force: true });
			fs.rmSync(runsDir, { recursive: true, force: true });
		}
	});
});

// --- V2 Tracker commands --------------------------------------------------------------

describe("E7-04 cmd-tracker: guards, unborn repo root, symlink safety, DAG errors, and full lifecycle", () => {
	it("refuses init outside git (exit 7) and fails with NOT_FOUND (exit 6) without creating .factory/ when uninitialized", async () => {
		const nonGitDir = makeTempDir("pi-factory-tracker-nongit-");
		const uninitGit = makeTempDir("pi-factory-tracker-uninit-");
		try {
			await assert.rejects(
				() =>
					executeTrackerCommand({
						kind: "tracker",
						subcommand: "init",
						cwd: nonGitDir,
						format: "ascii",
					}),
				(err: unknown) =>
					err instanceof CliError &&
					err.exitCode === EXIT_CODE.REFUSED &&
					err.code === "GIT_REQUIRED",
			);
			assert.equal(fs.existsSync(path.join(nonGitDir, ".factory")), false);

			initGitRepo(uninitGit);
			await assert.rejects(
				() =>
					executeTrackerCommand({
						kind: "tracker",
						subcommand: "board",
						cwd: uninitGit,
						format: "ascii",
					}),
				(err: unknown) =>
					err instanceof CliError &&
					err.exitCode === EXIT_CODE.NOT_FOUND &&
					err.code === "TRACKER_NOT_INITIALIZED",
			);
			assert.equal(fs.existsSync(path.join(uninitGit, ".factory")), false);

			// Reject unsupported preset with EXIT_CODE.USAGE
			await assert.rejects(
				() =>
					executeTrackerCommand({
						kind: "tracker",
						subcommand: "init",
						cwd: uninitGit,
						format: "ascii",
						preset: "sqlite-git",
					}),
				(err: unknown) => err instanceof CliError && err.exitCode === EXIT_CODE.USAGE,
			);
			assert.equal(fs.existsSync(path.join(uninitGit, ".factory")), false);
		} finally {
			fs.rmSync(nonGitDir, { recursive: true, force: true });
			fs.rmSync(uninitGit, { recursive: true, force: true });
		}
	});

	it("resolves real git root (not nested subdir) in an unborn git repo for init and board", async () => {
		const repoDir = makeTempDir("pi-factory-tracker-unborn-");
		const nested = path.join(repoDir, "packages", "deep", "subdir");
		try {
			initGitRepo(repoDir, { unborn: true });
			fs.mkdirSync(nested, { recursive: true });

			const initRes = await executeTrackerCommand({
				kind: "tracker",
				subcommand: "init",
				cwd: nested,
				format: "ascii",
			});
			assert.equal(initRes.exitCode, EXIT_CODE.OK);
			assertPureAscii78(initRes.ascii, "tracker init unborn nested");
			const initJson = initRes.json as { repoRoot: string };
			assert.equal(initJson.repoRoot, repoDir);
			assert.equal(fs.existsSync(path.join(repoDir, ".factory", "config.json")), true);
			assert.equal(fs.existsSync(path.join(nested, ".factory")), false);

			const boardRes = await executeTrackerCommand({
				kind: "tracker",
				subcommand: "board",
				cwd: nested,
				format: "ascii",
			});
			assert.equal(boardRes.exitCode, EXIT_CODE.OK);
			assertPureAscii78(boardRes.ascii, "tracker board unborn nested");
			const boardJson = boardRes.json as { repoRoot: string };
			assert.equal(boardJson.repoRoot, repoDir);
		} finally {
			fs.rmSync(repoDir, { recursive: true, force: true });
		}
	});

	it("refuses symlinked .factory/memory without modifying external sentinel files", async () => {
		const repoDir = makeTempDir("pi-factory-tracker-symlink-");
		const externalDir = makeTempDir("pi-factory-tracker-sentinel-");
		const sentinelPath = path.join(externalDir, "STATE.md");
		const sentinelContent = "EXTERNAL SENTINEL DO NOT OVERWRITE\n";

		try {
			initGitRepo(repoDir);
			fs.writeFileSync(sentinelPath, sentinelContent, "utf8");

			await executeTrackerCommand({
				kind: "tracker",
				subcommand: "init",
				cwd: repoDir,
				format: "ascii",
			});

			// Replace .factory/memory with a symlink pointing outside the repo.
			const memoryDir = path.join(repoDir, ".factory", "memory");
			fs.rmSync(memoryDir, { recursive: true, force: true });
			fs.symlinkSync(externalDir, memoryDir);

			await assert.rejects(
				() =>
					executeTrackerCommand({
						kind: "tracker",
						subcommand: "sprint",
						action: "upsert",
						cwd: repoDir,
						format: "ascii",
						id: "S1",
						name: "Sprint 1",
					}),
				(err: unknown) =>
					err instanceof CliError &&
					err.exitCode === EXIT_CODE.REFUSED &&
					err.code === "UNSAFE_MEMORY_PATH",
			);

			assert.equal(fs.readFileSync(sentinelPath, "utf8"), sentinelContent);
		} finally {
			fs.rmSync(repoDir, { recursive: true, force: true });
			fs.rmSync(externalDir, { recursive: true, force: true });
		}
	});

	it("scrubs inherited GIT_DIR/GIT_WORK_TREE and fails closed on unborn git root resolution failure", async () => {
		const unbornRepo = makeTempDir("pi-factory-tracker-unborn-env-");
		const otherRepo = makeTempDir("pi-factory-tracker-other-repo-");
		const nested = path.join(unbornRepo, "nested", "dir");
		const prevGitDir = process.env.GIT_DIR;
		const prevGitWorkTree = process.env.GIT_WORK_TREE;

		try {
			initGitRepo(unbornRepo, { unborn: true });
			initGitRepo(otherRepo);
			fs.mkdirSync(nested, { recursive: true });

			process.env.GIT_DIR = path.join(otherRepo, ".git");
			process.env.GIT_WORK_TREE = otherRepo;

			const initRes = await executeTrackerCommand({
				kind: "tracker",
				subcommand: "init",
				cwd: nested,
				format: "ascii",
			});
			assert.equal(initRes.exitCode, EXIT_CODE.OK);
			assertPureAscii78(initRes.ascii, "tracker init unborn with GIT_DIR set");
			const initJson = initRes.json as { repoRoot: string };
			assert.equal(initJson.repoRoot, unbornRepo);
			assert.equal(fs.existsSync(path.join(unbornRepo, ".factory", "config.json")), true);
			assert.equal(fs.existsSync(path.join(otherRepo, ".factory")), false);

			// Fail closed when fallback root resolver returns undefined for an already-confirmed unborn repo.
			await assert.rejects(
				() =>
					executeTrackerCommand(
						{
							kind: "tracker",
							subcommand: "board",
							cwd: nested,
							format: "ascii",
						},
						{
							resolveGitTopLevel: async () => undefined,
						},
					),
				(err: unknown) =>
					err instanceof CliError &&
					err.exitCode === EXIT_CODE.ERROR &&
					err.code === "GIT_ROOT_RESOLUTION_FAILED",
			);
		} finally {
			if (prevGitDir === undefined) delete process.env.GIT_DIR;
			else process.env.GIT_DIR = prevGitDir;
			if (prevGitWorkTree === undefined) delete process.env.GIT_WORK_TREE;
			else process.env.GIT_WORK_TREE = prevGitWorkTree;
			fs.rmSync(unbornRepo, { recursive: true, force: true });
			fs.rmSync(otherRepo, { recursive: true, force: true });
		}
	});

	it("detects and refuses ancestor symlink replacement (.factory/memory or .factory) occurring mid-refresh without touching external sentinels", async () => {
		const repoDir = makeTempDir("pi-factory-tracker-toctou-");
		const externalDir = makeTempDir("pi-factory-tracker-toctou-sentinel-");
		const sentinelPath = path.join(externalDir, "STATE.md");
		const sentinelContent = "EXTERNAL TOCTOU SENTINEL UNTOUCHED\n";

		try {
			initGitRepo(repoDir);
			fs.writeFileSync(sentinelPath, sentinelContent, "utf8");

			await executeTrackerCommand({
				kind: "tracker",
				subcommand: "init",
				cwd: repoDir,
				format: "ascii",
			});

			// Swap .factory/memory with a symlink AFTER snapshot rendering and BEFORE memory writes.
			const memoryDir = path.join(repoDir, ".factory", "memory");
			await assert.rejects(
				() =>
					executeTrackerCommand(
						{
							kind: "tracker",
							subcommand: "sprint",
							action: "upsert",
							cwd: repoDir,
							format: "ascii",
							id: "S-RACE",
							name: "Sprint Race",
						},
						{
							onBeforeMemoryWrite: () => {
								fs.rmSync(memoryDir, { recursive: true, force: true });
								fs.symlinkSync(externalDir, memoryDir);
							},
						},
					),
				(err: unknown) =>
					err instanceof CliError &&
					err.exitCode === EXIT_CODE.REFUSED &&
					err.code === "UNSAFE_MEMORY_PATH",
			);

			assert.equal(fs.readFileSync(sentinelPath, "utf8"), sentinelContent);
			assert.deepEqual(fs.readdirSync(externalDir), ["STATE.md"]);
		} finally {
			fs.rmSync(repoDir, { recursive: true, force: true });
			fs.rmSync(externalDir, { recursive: true, force: true });
		}
	});

	it("fails closed when descriptor-anchored fd base is unavailable and keeps rename pinned even if .factory/memory is swapped after validation", async () => {
		const repoDir = makeTempDir("pi-factory-tracker-fd-anchor-");
		const externalDir = makeTempDir("pi-factory-tracker-fd-sentinel-");
		const sentinelPath = path.join(externalDir, "STATE.md");
		const sentinelContent = "EXTERNAL PINNED RACE SENTINEL\n";

		try {
			initGitRepo(repoDir);
			fs.writeFileSync(sentinelPath, sentinelContent, "utf8");

			// 0. Unavailable fd anchor base MUST fail closed BEFORE init mutates the repo.
			await assert.rejects(
				() =>
					executeTrackerCommand(
						{
							kind: "tracker",
							subcommand: "init",
							cwd: repoDir,
							format: "ascii",
						},
						{ fdBaseDir: null },
					),
				(err: unknown) =>
					err instanceof CliError &&
					err.exitCode === EXIT_CODE.REFUSED &&
					err.code === "UNSAFE_MEMORY_PATH",
			);
			assert.equal(fs.existsSync(path.join(repoDir, ".factory")), false);

			await executeTrackerCommand({
				kind: "tracker",
				subcommand: "init",
				cwd: repoDir,
				format: "ascii",
			});

			// 1. Unavailable fd anchor base (e.g. non-Linux / missing /proc/self/fd) MUST fail closed
			// BEFORE committing any mutation to the store snapshot.
			const statePath = path.join(repoDir, ".factory", "memory", "STATE.md");
			const stateBefore = fs.readFileSync(statePath, "utf8");
			const boardBefore = await executeTrackerCommand({
				kind: "tracker",
				subcommand: "board",
				cwd: repoDir,
				format: "json",
			});
			await assert.rejects(
				() =>
					executeTrackerCommand(
						{
							kind: "tracker",
							subcommand: "sprint",
							action: "upsert",
							cwd: repoDir,
							format: "ascii",
							id: "S-NOFD",
							name: "No FD Anchor",
						},
						{ fdBaseDir: null },
					),
				(err: unknown) =>
					err instanceof CliError &&
					err.exitCode === EXIT_CODE.REFUSED &&
					err.code === "UNSAFE_MEMORY_PATH",
			);
			assert.equal(fs.readFileSync(statePath, "utf8"), stateBefore);
			const boardAfter = await executeTrackerCommand({
				kind: "tracker",
				subcommand: "board",
				cwd: repoDir,
				format: "json",
			});
			assert.deepEqual(
				(boardAfter.json as { sprints: unknown[] }).sprints,
				(boardBefore.json as { sprints: unknown[] }).sprints,
			);

			// 2. Post-validation race: swap .factory/memory with a symlink AFTER assertPinnedDirUnchanged
			// and immediately BEFORE fs.renameSync. The rename is anchored to /proc/self/fd/<memoryFd>,
			// so it cannot touch externalDir/STATE.md, and the next file check aborts with UNSAFE_MEMORY_PATH.
			const memoryDir = path.join(repoDir, ".factory", "memory");
			let swapped = false;
			await assert.rejects(
				() =>
					executeTrackerCommand(
						{
							kind: "tracker",
							subcommand: "sprint",
							action: "upsert",
							cwd: repoDir,
							format: "ascii",
							id: "S-POSTVAL",
							name: "Post-Validation Race",
						},
						{
							onAfterMemoryValidation: () => {
								if (!swapped) {
									swapped = true;
									fs.rmSync(memoryDir, { recursive: true, force: true });
									fs.symlinkSync(externalDir, memoryDir);
								}
							},
						},
					),
				(err: unknown) =>
					err instanceof CliError &&
					err.exitCode === EXIT_CODE.REFUSED &&
					err.code === "UNSAFE_MEMORY_PATH",
			);
			assert.equal(swapped, true);
			assert.equal(fs.readFileSync(sentinelPath, "utf8"), sentinelContent);
			assert.deepEqual(fs.readdirSync(externalDir), ["STATE.md"]);
		} finally {
			fs.rmSync(repoDir, { recursive: true, force: true });
			fs.rmSync(externalDir, { recursive: true, force: true });
		}
	});

	it("maps DAG validation errors (--blocked-by NOPE, --parent NOPE, self-parent, self-blocker) to EXIT_CODE.USAGE (exit 2)", async () => {
		const repoDir = makeTempDir("pi-factory-tracker-dag-");
		try {
			initGitRepo(repoDir);
			await executeTrackerCommand({
				kind: "tracker",
				subcommand: "init",
				cwd: repoDir,
				format: "ascii",
			});

			// missing blocker
			await assert.rejects(
				() =>
					executeTrackerCommand({
						kind: "tracker",
						subcommand: "ticket",
						action: "upsert",
						cwd: repoDir,
						format: "ascii",
						key: "T-1",
						name: "missing-blocker",
						title: "Missing blocker test",
						ticketKind: "feature",
						blockedBy: ["NOPE"],
					}),
				(err: unknown) =>
					err instanceof CliError &&
					err.exitCode === EXIT_CODE.USAGE &&
					err.code === "INVALID_TRACKER_INPUT",
			);

			// missing parent
			await assert.rejects(
				() =>
					executeTrackerCommand({
						kind: "tracker",
						subcommand: "ticket",
						action: "upsert",
						cwd: repoDir,
						format: "ascii",
						key: "T-2",
						name: "missing-parent",
						title: "Missing parent test",
						ticketKind: "feature",
						parentKey: "NOPE",
					}),
				(err: unknown) =>
					err instanceof CliError &&
					err.exitCode === EXIT_CODE.USAGE &&
					err.code === "INVALID_TRACKER_INPUT",
			);

			// self-parent
			await assert.rejects(
				() =>
					executeTrackerCommand({
						kind: "tracker",
						subcommand: "ticket",
						action: "upsert",
						cwd: repoDir,
						format: "ascii",
						key: "T-3",
						name: "self-parent",
						title: "Self parent test",
						ticketKind: "feature",
						parentKey: "T-3",
					}),
				(err: unknown) =>
					err instanceof CliError &&
					err.exitCode === EXIT_CODE.USAGE &&
					err.code === "INVALID_TRACKER_INPUT",
			);

			// self-blocker
			await assert.rejects(
				() =>
					executeTrackerCommand({
						kind: "tracker",
						subcommand: "ticket",
						action: "upsert",
						cwd: repoDir,
						format: "ascii",
						key: "T-4",
						name: "self-blocker",
						title: "Self blocker test",
						ticketKind: "feature",
						blockedBy: ["T-4"],
					}),
				(err: unknown) =>
					err instanceof CliError &&
					err.exitCode === EXIT_CODE.USAGE &&
					err.code === "INVALID_TRACKER_INPUT",
			);
		} finally {
			fs.rmSync(repoDir, { recursive: true, force: true });
		}
	});

	it("runs full tracker lifecycle with <=78-col ASCII, revision CAS, sprint close='completed', and memory sync", async () => {
		const repoDir = makeTempDir("pi-factory-tracker-lifecycle-");
		const fixedNow = () => new Date("2026-12-16T12:00:00.000Z");
		try {
			initGitRepo(repoDir);

			// 1. init
			const initRes = await executeTrackerCommand(
				{
					kind: "tracker",
					subcommand: "init",
					cwd: repoDir,
					format: "ascii",
					targetBranch: "main",
					reReviewPolicy: "code_delta",
				},
				{ now: fixedNow },
			);
			assert.equal(initRes.exitCode, EXIT_CODE.OK);
			assertPureAscii78(initRes.ascii, "tracker init");
			for (const file of ["STATE.md", "DECISIONS.md", "FINDINGS.md"]) {
				assert.equal(fs.existsSync(path.join(repoDir, ".factory", "memory", file)), true);
			}

			// 2. sprint upsert & list
			const spUpsert = await executeTrackerCommand(
				{
					kind: "tracker",
					subcommand: "sprint",
					action: "upsert",
					cwd: repoDir,
					format: "ascii",
					id: "E7",
					name: "Epic 7 CLI Surface With A Long Descriptive Sprint Name To Exercise Wrapping",
					goal: "Deliver pure-ASCII headless CLI commands with strict 78-column wrapping and full test coverage",
					status: "active",
					targetBranch: "main",
				},
				{ now: fixedNow },
			);
			assert.equal(spUpsert.exitCode, EXIT_CODE.OK);
			assertPureAscii78(spUpsert.ascii, "sprint upsert");

			const spList = await executeTrackerCommand({
				kind: "tracker",
				subcommand: "sprint",
				action: "list",
				cwd: repoDir,
				format: "ascii",
			});
			assert.equal(spList.exitCode, EXIT_CODE.OK);
			assertPureAscii78(spList.ascii, "sprint list");

			// 3. ticket upsert with long title, long owns array, and description
			const tUpsert = await executeTrackerCommand(
				{
					kind: "tracker",
					subcommand: "ticket",
					action: "upsert",
					cwd: repoDir,
					format: "ascii",
					key: "E7-04",
					name: "ops-and-tracker-cli",
					title: "Implement Ops (runners, prune) and V2 Tracker CLI commands with strict 78-column pure ASCII output \u2014 everywhere",
					ticketKind: "feature",
					status: "ready",
					sprint: "E7",
					owns: [
						"extensions/pi-factory/cli/cmd-ops.ts",
						"extensions/pi-factory/cli/cmd-tracker.ts",
						"tests/cli-ops-tracker.test.ts",
					],
					description:
						"Ensure every output path wraps cleanly under 78 columns and refreshes .factory/memory atomically under the store lease.",
				},
				{ now: fixedNow },
			);
			assert.equal(tUpsert.exitCode, EXIT_CODE.OK);
			assertPureAscii78(tUpsert.ascii, "ticket upsert");
			const tUpsertJson = tUpsert.json as { ticket: { key: string; rev: number; status: string } };
			assert.equal(tUpsertJson.ticket.key, "E7-04");
			assert.equal(tUpsertJson.ticket.rev, 1);
			assert.equal(tUpsertJson.ticket.status, "ready");

			// ticket show & list
			const tShow = await executeTrackerCommand({
				kind: "tracker",
				subcommand: "ticket",
				action: "show",
				cwd: repoDir,
				format: "ascii",
				key: "E7-04",
			});
			assert.equal(tShow.exitCode, EXIT_CODE.OK);
			assertPureAscii78(tShow.ascii, "ticket show");

			const tList = await executeTrackerCommand({
				kind: "tracker",
				subcommand: "ticket",
				action: "list",
				cwd: repoDir,
				format: "ascii",
				sprint: "E7",
			});
			assert.equal(tList.exitCode, EXIT_CODE.OK);
			assertPureAscii78(tList.ascii, "ticket list");

			// 4. ticket move with matching expectedRev succeeds
			const tMove = await executeTrackerCommand({
				kind: "tracker",
				subcommand: "ticket",
				action: "move",
				cwd: repoDir,
				format: "ascii",
				key: "E7-04",
				status: "in_progress",
				expectedRev: 1,
			});
			assert.equal(tMove.exitCode, EXIT_CODE.OK);
			assertPureAscii78(tMove.ascii, "ticket move");
			const tMoveJson = tMove.json as { ticket: { rev: number; status: string } };
			assert.equal(tMoveJson.ticket.rev, 2);
			assert.equal(tMoveJson.ticket.status, "in_progress");

			// ticket move with stale expectedRev fails with EXIT_CODE.BUSY (REVISION_CONFLICT)
			await assert.rejects(
				() =>
					executeTrackerCommand({
						kind: "tracker",
						subcommand: "ticket",
						action: "move",
						cwd: repoDir,
						format: "ascii",
						key: "E7-04",
						status: "done",
						expectedRev: 1,
					}),
				(err: unknown) =>
					err instanceof CliError &&
					err.exitCode === EXIT_CODE.BUSY &&
					err.code === "REVISION_CONFLICT",
			);

			// 5. board
			const boardRes = await executeTrackerCommand({
				kind: "tracker",
				subcommand: "board",
				cwd: repoDir,
				format: "ascii",
				sprint: "E7",
			});
			assert.equal(boardRes.exitCode, EXIT_CODE.OK);
			assertPureAscii78(boardRes.ascii, "board");
			const boardJson = boardRes.json as { counts: { in_progress: number }; tickets: unknown[] };
			assert.equal(boardJson.counts.in_progress, 1);
			assert.equal(boardJson.tickets.length, 1);

			// 6. decision propose & list
			const dProp = await executeTrackerCommand(
				{
					kind: "tracker",
					subcommand: "decision",
					action: "propose",
					cwd: repoDir,
					format: "ascii",
					title: "Keep CLI ASCII width strictly bounded at 78 columns across all subcommands",
					text: "Every CLI command must wrap or truncate lines to at most 78 printable ASCII columns so terminal and agent panes never wrap awkwardly.",
					proposedBy: "builder",
					ticketKey: "E7-04",
				},
				{ now: fixedNow },
			);
			assert.equal(dProp.exitCode, EXIT_CODE.OK);
			assertPureAscii78(dProp.ascii, "decision propose");
			const dPropJson = dProp.json as { decision: { status: string; date: string } };
			assert.equal(dPropJson.decision.status, "provisional");
			assert.equal(dPropJson.decision.date, "2026-12-16");

			const dList = await executeTrackerCommand({
				kind: "tracker",
				subcommand: "decision",
				action: "list",
				cwd: repoDir,
				format: "ascii",
				status: "provisional",
			});
			assert.equal(dList.exitCode, EXIT_CODE.OK);
			assertPureAscii78(dList.ascii, "decision list");
			const dListJson = dList.json as { decisions: unknown[] };
			assert.equal(dListJson.decisions.length, 1);

			// 7. sprint close -> sets status === 'completed' (NEVER 'closed')
			const spClose = await executeTrackerCommand({
				kind: "tracker",
				subcommand: "sprint",
				action: "close",
				cwd: repoDir,
				format: "ascii",
				id: "E7",
				status: "completed",
			});
			assert.equal(spClose.exitCode, EXIT_CODE.OK);
			assertPureAscii78(spClose.ascii, "sprint close");
			const spCloseJson = spClose.json as { sprint: { id: string; status: string } };
			assert.equal(spCloseJson.sprint.id, "E7");
			assert.equal(spCloseJson.sprint.status, "completed");

			// 8. Verify .factory/memory files were updated with final state
			const stateMd = fs.readFileSync(path.join(repoDir, ".factory", "memory", "STATE.md"), "utf8");
			const decisionsMd = fs.readFileSync(
				path.join(repoDir, ".factory", "memory", "DECISIONS.md"),
				"utf8",
			);
			assert.match(stateMd, /in_progress \| 1/);
			assert.match(stateMd, /completed/);
			assert.match(decisionsMd, /Keep CLI ASCII width strictly bounded at 78 columns/);
		} finally {
			fs.rmSync(repoDir, { recursive: true, force: true });
		}
	});
});
