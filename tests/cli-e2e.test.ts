/**
 * E7-06 — Standalone CLI E2E, `runCli` router, and package manifest isolation tests.
 *
 * CRITICAL: Standalone subprocess tests spawn `process.execPath` directly on
 * `bin/pi-factory.mjs` WITHOUT `--import ./tests/_pi-loader.mjs` and with
 * `NODE_OPTIONS` stripped to prove zero runtime dependency on `@earendil-works/pi-*`
 * or `typebox`.
 */

import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";

import { ASCII_WIDTH } from "../extensions/pi-factory/cli/ascii.ts";
import { acquireRepoLease } from "../extensions/pi-factory/cli/lease.ts";
import { runCli } from "../extensions/pi-factory/cli/main.ts";
import { CliError, EXIT_CODE } from "../extensions/pi-factory/cli/types.ts";
import { repoSlug } from "../extensions/pi-factory/store.ts";
import { createScratchWorktree } from "../extensions/pi-factory/worktree.ts";

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const BIN_PATH = path.join(REPO_ROOT, "bin", "pi-factory.mjs");
const PKG_PATH = path.join(REPO_ROOT, "package.json");
const CLI_DIR = path.join(REPO_ROOT, "extensions", "pi-factory", "cli");

const PURE_PRINTABLE_ASCII_RE = /^[\x20-\x7E]*$/;

function assertPureAscii78(text: string, label: string): void {
	const lines = text.replace(/\n$/, "").split("\n");
	assert.ok(lines.length > 0, `${label}: expected non-empty output`);
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		assert.match(
			line,
			PURE_PRINTABLE_ASCII_RE,
			`${label} line ${i + 1} contains non-ASCII or control chars: ${JSON.stringify(line)}`,
		);
		assert.ok(
			line.length <= ASCII_WIDTH,
			`${label} line ${i + 1} exceeds ${ASCII_WIDTH} cols (${line.length}): ${JSON.stringify(line)}`,
		);
	}
}

function makeCleanEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env };
	delete env.NODE_OPTIONS;
	delete env.PI_FACTORY_DEPTH;
	delete env.PI_FACTORY_RUNS_DIR;
	for (const k of [
		"GIT_DIR",
		"GIT_WORK_TREE",
		"GIT_INDEX_FILE",
		"GIT_OBJECT_DIRECTORY",
		"GIT_ALTERNATE_OBJECT_DIRECTORIES",
		"GIT_COMMON_DIR",
		"GIT_NAMESPACE",
		"GIT_PREFIX",
	]) {
		delete env[k];
	}
	return { ...env, ...overrides };
}

interface SpawnResult {
	code: number;
	stdout: string;
	stderr: string;
}

async function spawnStandaloneCli(
	args: readonly string[],
	opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; binPath?: string } = {},
): Promise<SpawnResult> {
	try {
		const { stdout, stderr } = await execFileAsync(process.execPath, [opts.binPath ?? BIN_PATH, ...args], {
			cwd: opts.cwd ?? REPO_ROOT,
			env: makeCleanEnv(opts.env),
			timeout: opts.timeoutMs ?? 15_000,
			encoding: "utf8",
		});
		return { code: 0, stdout, stderr };
	} catch (err) {
		const e = err as NodeJS.ErrnoException & {
			code?: number | string;
			signal?: NodeJS.Signals | null;
			stdout?: string;
			stderr?: string;
		};
		if (e.signal || typeof e.code !== "number") {
			throw new Error(
				`Subprocess failed abnormally (code=${String(e.code)}, signal=${String(e.signal)}): ${e.message}\nstderr: ${e.stderr ?? ""}`,
			);
		}
		return {
			code: e.code,
			stdout: typeof e.stdout === "string" ? e.stdout : "",
			stderr: typeof e.stderr === "string" ? e.stderr : "",
		};
	}
}

function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	return Promise.resolve()
		.then(() => fn(dir))
		.finally(() => {
			fs.rmSync(dir, { recursive: true, force: true });
		});
}

function initGitRepo(dir: string): void {
	const gitEnv = makeCleanEnv({ GIT_TERMINAL_PROMPT: "0" });
	execFileSync("git", ["init", "-q"], { cwd: dir, env: gitEnv });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, env: gitEnv });
	execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, env: gitEnv });
	fs.writeFileSync(path.join(dir, "README.md"), "# temp repo\n", "utf8");
	execFileSync("git", ["add", "README.md"], { cwd: dir, env: gitEnv });
	execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir, env: gitEnv });
}

function captureStreams() {
	let out = "";
	let err = "";
	return {
		stdout: {
			write(chunk: string) {
				out += chunk;
				return true;
			},
		},
		stderr: {
			write(chunk: string) {
				err += chunk;
				return true;
			},
		},
		getOut: () => out,
		getErr: () => err,
	};
}

// --- 1. Package Manifest & Zero Pi SDK Isolation --------------------------------------

describe("package manifest & standalone CLI isolation", () => {
	it("exposes bin/pi-factory.mjs executable and isolates pi.skills from pi-factory-agy", () => {
		const pkg = JSON.parse(fs.readFileSync(PKG_PATH, "utf8")) as {
			bin?: Record<string, string>;
			dependencies?: Record<string, string>;
			peerDependencies?: Record<string, string>;
			pi?: { skills?: string[] };
		};

		assert.equal(pkg.bin?.["pi-factory"], "./bin/pi-factory.mjs");

		assert.ok(fs.existsSync(BIN_PATH), "bin/pi-factory.mjs must exist");
		const st = fs.statSync(BIN_PATH);
		assert.notEqual(st.mode & 0o111, 0, "bin/pi-factory.mjs must have executable bit set");

		const skills = pkg.pi?.skills ?? [];
		assert.deepEqual(
			[...skills].sort(),
			["./skills/factory", "./skills/mockup"],
			"pi.skills must explicitly enumerate ONLY ./skills/factory and ./skills/mockup (no broad patterns or pi-factory-agy)",
		);

		assert.equal(pkg.dependencies, undefined, "dependencies must stay absent (host packages live in peerDependencies)");
	});

	it("contains ZERO @earendil-works/pi-* or typebox imports across cli/*.ts and bin/pi-factory.mjs", () => {
		const cliFiles = fs
			.readdirSync(CLI_DIR)
			.filter((f) => f.endsWith(".ts"))
			.map((f) => path.join(CLI_DIR, f));
		const targets = [...cliFiles, BIN_PATH];

		assert.ok(cliFiles.length >= 9, `expected at least 9 CLI modules, found ${cliFiles.length}`);

		const forbiddenImportRe =
			/(?:import\s+(?:type\s+)?[\s\S]*?from\s+|import\s*\(\s*|require\s*\(\s*)["'](@earendil-works\/pi-[^"']*|typebox(?:\/[^"']*)?)["']/g;

		for (const filePath of targets) {
			const src = fs.readFileSync(filePath, "utf8");
			const matches = [...src.matchAll(forbiddenImportRe)];
			assert.equal(
				matches.length,
				0,
				`Forbidden Pi SDK / typebox import in ${path.relative(REPO_ROOT, filePath)}: ${matches.map((m) => m[1]).join(", ")}`,
			);
		}
	});
});

// --- 2. Standalone Subprocess E2E (NO _pi-loader.mjs) ---------------------------------

describe("standalone bin/pi-factory.mjs E2E (no Pi loader)", () => {
	it("--help exits 0 and emits pure <=78-col ASCII", async () => {
		const res = await spawnStandaloneCli(["--help"]);
		assert.equal(res.code, EXIT_CODE.OK, `stderr: ${res.stderr}`);
		assert.equal(res.stderr, "");
		assert.match(res.stdout, /pi-factory CLI/);
		assert.match(res.stdout, /Exit codes:/);
		assertPureAscii78(res.stdout, "--help");
	});

	it("PI_FACTORY_DEPTH=1 blocks council --preview with exit 7 RECURSION_GUARD", async () => {
		const res = await spawnStandaloneCli(["council", "--preview", "--task", "hi", "--format", "json"], {
			env: { PI_FACTORY_DEPTH: "1" },
		});
		assert.equal(res.code, EXIT_CODE.REFUSED);
		assert.equal(res.stderr, "");
		const env = JSON.parse(res.stdout) as { ok: boolean; exitCode: number; code: string };
		assert.equal(env.ok, false);
		assert.equal(env.exitCode, EXIT_CODE.REFUSED);
		assert.equal(env.code, "RECURSION_GUARD");
	});

	it("enforces non-git capability matrix, usage errors, and human-only refusal", async () => {
		await withTempDir("pi-factory-nongit-", async (dir) => {
			const runsDir = path.join(dir, "runs");
			const workDir = path.join(dir, "work");
			const fakeHome = path.join(dir, "home");
			fs.mkdirSync(workDir, { recursive: true });
			fs.mkdirSync(fakeHome, { recursive: true });
			const baseEnv = { PI_FACTORY_RUNS_DIR: runsDir, HOME: fakeHome };

			// 1. council --preview in non-git dir is allowed (exits 0 or 4 if quota/auth blocked, never 7 GIT_REQUIRED)
			const councilRes = await spawnStandaloneCli(
				[
					"council",
					"--preview",
					"--task",
					"Test",
					"--seat",
					"openai/gpt-5.4",
					"--seat",
					"anthropic/claude-opus-4-6",
					"--cwd",
					workDir,
					"--format",
					"json",
				],
				{ cwd: workDir, env: baseEnv },
			);
			assert.ok(
				councilRes.code === EXIT_CODE.OK || councilRes.code === EXIT_CODE.QUOTA_BLOCKED,
				`expected exit 0 or 4 for council --preview in non-git dir, got ${councilRes.code}: ${councilRes.stdout} ${councilRes.stderr}`,
			);
			const councilJson = JSON.parse(councilRes.stdout) as {
				mode: string;
				preview: { isGit: boolean; planHash: string };
			};
			assert.equal(councilJson.mode, "council");
			assert.equal(councilJson.preview.isGit, false);
			assert.match(councilJson.preview.planHash, /^[0-9a-f]{64}$/);
			assert.equal(fs.existsSync(runsDir), false, "--preview must not create runsDir");

			// 2. runners status works outside git
			const runnersRes = await spawnStandaloneCli(["runners", "status", "--cwd", workDir, "--format", "json"], {
				cwd: workDir,
				env: baseEnv,
			});
			assert.equal(runnersRes.code, EXIT_CODE.OK, `stderr: ${runnersRes.stderr}`);
			const runnersJson = JSON.parse(runnersRes.stdout) as { ok: boolean; action: string; runners: unknown[] };
			assert.equal(runnersJson.ok, true);
			assert.equal(runnersJson.action, "status");
			assert.ok(Array.isArray(runnersJson.runners));

			// 3. inspect with no runs -> exit 6 RUN_NOT_FOUND
			const inspectRes = await spawnStandaloneCli(["inspect", "--cwd", workDir, "--format", "json"], {
				cwd: workDir,
				env: baseEnv,
			});
			assert.equal(inspectRes.code, EXIT_CODE.NOT_FOUND);
			const inspectErr = JSON.parse(inspectRes.stdout) as { code: string; exitCode: number };
			assert.equal(inspectErr.code, "RUN_NOT_FOUND");
			assert.equal(inspectErr.exitCode, EXIT_CODE.NOT_FOUND);

			// 4. build --preview outside git -> exit 7 GIT_REQUIRED
			const buildRes = await spawnStandaloneCli(
				["build", "--preview", "--task", "hi", "--cwd", workDir, "--format", "json"],
				{ cwd: workDir, env: baseEnv },
			);
			assert.equal(buildRes.code, EXIT_CODE.REFUSED);
			assert.equal((JSON.parse(buildRes.stdout) as { code: string }).code, "GIT_REQUIRED");

			// 5. prune --dry-run outside git -> exit 7 GIT_REQUIRED
			const pruneRes = await spawnStandaloneCli(["prune", "--dry-run", "--cwd", workDir, "--format", "json"], {
				cwd: workDir,
				env: baseEnv,
			});
			assert.equal(pruneRes.code, EXIT_CODE.REFUSED);
			assert.equal((JSON.parse(pruneRes.stdout) as { code: string }).code, "GIT_REQUIRED");

			// 6. init outside git -> exit 7 GIT_REQUIRED
			const initRes = await spawnStandaloneCli(["init", "--cwd", workDir, "--format", "json"], {
				cwd: workDir,
				env: baseEnv,
			});
			assert.equal(initRes.code, EXIT_CODE.REFUSED);
			assert.equal((JSON.parse(initRes.stdout) as { code: string }).code, "GIT_REQUIRED");

			// 7. decision settle -> exit 7 HUMAN_ONLY_SETTLEMENT
			const settleRes = await spawnStandaloneCli(["decision", "settle", "--format", "json"], {
				cwd: workDir,
				env: baseEnv,
			});
			assert.equal(settleRes.code, EXIT_CODE.REFUSED);
			assert.equal((JSON.parse(settleRes.stdout) as { code: string }).code, "HUMAN_ONLY_SETTLEMENT");

			// 8. positional task -> exit 2 USAGE
			const posRes = await spawnStandaloneCli(["council", "positional task", "--format", "json"], {
				cwd: workDir,
				env: baseEnv,
			});
			assert.equal(posRes.code, EXIT_CODE.USAGE);
			assert.equal((JSON.parse(posRes.stdout) as { exitCode: number }).exitCode, EXIT_CODE.USAGE);

			// 9. --spec + --task conflict -> exit 2 SPEC_FLAG_CONFLICT
			const conflictRes = await spawnStandaloneCli(
				["council", "--spec", path.join(workDir, "spec.json"), "--task", "hi", "--format", "json"],
				{ cwd: workDir, env: baseEnv },
			);
			assert.equal(conflictRes.code, EXIT_CODE.USAGE);
			assert.equal((JSON.parse(conflictRes.stdout) as { code: string }).code, "SPEC_FLAG_CONFLICT");
		});
	});

	it("runs full tracker lifecycle, prune --dry-run, atomic --out, and symlink refusal in a temp git repo", async () => {
		await withTempDir("pi-factory-git-e2e-", async (dir) => {
			const repoDir = path.join(dir, "repo");
			const runsDir = path.join(dir, "runs");
			fs.mkdirSync(repoDir, { recursive: true });
			initGitRepo(repoDir);
			const env = { PI_FACTORY_RUNS_DIR: runsDir };

			// 1. init
			const initRes = await spawnStandaloneCli(["init", "--cwd", repoDir, "--format", "json"], { env });
			assert.equal(initRes.code, EXIT_CODE.OK, `init stderr: ${initRes.stderr}`);
			const initJson = JSON.parse(initRes.stdout) as { ok: boolean; initialized: boolean };
			assert.equal(initJson.ok, true);
			assert.equal(initJson.initialized, true);

			// 2. sprint upsert
			const spUpsert = await spawnStandaloneCli(
				[
					"sprint",
					"upsert",
					"--id",
					"S1",
					"--name",
					"Sprint 1",
					"--status",
					"active",
					"--cwd",
					repoDir,
					"--format",
					"json",
				],
				{ env },
			);
			assert.equal(spUpsert.code, EXIT_CODE.OK, `sprint upsert stderr: ${spUpsert.stderr}`);
			assert.equal((JSON.parse(spUpsert.stdout) as { sprint: { id: string } }).sprint.id, "S1");

			// 3. ticket upsert
			const tUpsert = await spawnStandaloneCli(
				[
					"ticket",
					"upsert",
					"--key",
					"T1",
					"--name",
					"first-ticket",
					"--title",
					"First E2E ticket",
					"--kind",
					"feature",
					"--status",
					"ready",
					"--sprint",
					"S1",
					"--cwd",
					repoDir,
					"--format",
					"json",
				],
				{ env },
			);
			assert.equal(tUpsert.code, EXIT_CODE.OK, `ticket upsert stderr: ${tUpsert.stderr}`);
			const createdTicket = (JSON.parse(tUpsert.stdout) as { ticket: { key: string; rev: number } }).ticket;
			assert.equal(createdTicket.key, "T1");

			// 4. ticket move with --expected-rev
			const tMove = await spawnStandaloneCli(
				[
					"ticket",
					"move",
					"T1",
					"--status",
					"in_progress",
					"--expected-rev",
					String(createdTicket.rev),
					"--cwd",
					repoDir,
					"--format",
					"json",
				],
				{ env },
			);
			assert.equal(tMove.code, EXIT_CODE.OK, `ticket move stderr: ${tMove.stderr}`);
			assert.equal((JSON.parse(tMove.stdout) as { ticket: { status: string } }).ticket.status, "in_progress");

			// 5. board --format json + --out atomic write
			const outFile = path.join(dir, "board-out.json");
			const boardRes = await spawnStandaloneCli(
				["board", "--cwd", repoDir, "--format", "json", "--out", outFile],
				{ env },
			);
			assert.equal(boardRes.code, EXIT_CODE.OK, `board stderr: ${boardRes.stderr}`);
			const boardJson = JSON.parse(boardRes.stdout) as {
				ok: boolean;
				counts: { in_progress: number };
				tickets: Array<{ key: string }>;
			};
			assert.equal(boardJson.ok, true);
			assert.equal(boardJson.counts.in_progress, 1);
			assert.equal(boardJson.tickets[0]?.key, "T1");
			assert.equal(fs.readFileSync(outFile, "utf8"), boardRes.stdout);
			assert.equal(fs.statSync(outFile).mode & 0o777, 0o600);

			// 6. --out pointing to a symlink is refused with exit 7 UNSAFE_OUT_PATH
			const realTarget = path.join(dir, "real-target.txt");
			fs.writeFileSync(realTarget, "untouched", "utf8");
			const symLink = path.join(dir, "link-out.json");
			fs.symlinkSync(realTarget, symLink);
			const symRes = await spawnStandaloneCli(
				["board", "--cwd", repoDir, "--format", "json", "--out", symLink],
				{ env },
			);
			assert.equal(symRes.code, EXIT_CODE.REFUSED);
			assert.equal((JSON.parse(symRes.stdout) as { code: string }).code, "UNSAFE_OUT_PATH");
			assert.equal(fs.readFileSync(realTarget, "utf8"), "untouched");

			// 7. decision propose
			const decRes = await spawnStandaloneCli(
				[
					"decision",
					"propose",
					"--title",
					"Standalone CLI",
					"--text",
					"CLI runs without Pi SDK.",
					"--ticket",
					"T1",
					"--cwd",
					repoDir,
					"--format",
					"json",
				],
				{ env },
			);
			assert.equal(decRes.code, EXIT_CODE.OK, `decision propose stderr: ${decRes.stderr}`);
			assert.equal((JSON.parse(decRes.stdout) as { decision: { status: string } }).decision.status, "provisional");

			// 8. sprint close (terminal status is 'completed')
			const spClose = await spawnStandaloneCli(
				["sprint", "close", "S1", "--cwd", repoDir, "--format", "json"],
				{ env },
			);
			assert.equal(spClose.code, EXIT_CODE.OK, `sprint close stderr: ${spClose.stderr}`);
			assert.equal((JSON.parse(spClose.stdout) as { sprint: { status: string } }).sprint.status, "completed");

			// 9. prune --dry-run
			const pruneRes = await spawnStandaloneCli(
				["prune", "--dry-run", "--cwd", repoDir, "--format", "json"],
				{ env },
			);
			assert.equal(pruneRes.code, EXIT_CODE.OK, `prune stderr: ${pruneRes.stderr}`);
			const pruneJson = JSON.parse(pruneRes.stdout) as { ok: boolean; dryRun: boolean };
			assert.equal(pruneJson.ok, true);
			assert.equal(pruneJson.dryRun, true);
		});
	});

	it("inspects a recorded run in both ASCII (<=78-col) and JSON modes, always exiting 0 on read", async () => {
		await withTempDir("pi-factory-inspect-e2e-", async (dir) => {
			const repoDir = path.join(dir, "repo");
			const runsDir = path.join(dir, "runs");
			fs.mkdirSync(repoDir, { recursive: true });
			initGitRepo(repoDir);

			const realRepo = fs.realpathSync(repoDir);
			const slug = repoSlug(realRepo);
			const runId = "20261216-120000-abcdef";
			const runDir = path.join(runsDir, slug, runId);
			fs.mkdirSync(runDir, { recursive: true });
			fs.writeFileSync(
				path.join(runDir, "state.json"),
				JSON.stringify(
					{
						runId,
						repoSlug: slug,
						cwd: realRepo,
						mode: "build_review",
						status: "needs_you",
						phase: "review",
						round: 2,
						needsYouReason: "max_repairs",
						message: "Repair budget exhausted",
						openFindings: [
							{
								severity: "HIGH",
								title: "Missing null check",
								file: "src/app.ts",
								lens: "correctness",
							},
						],
						seats: [
							{
								id: "builder",
								label: "Builder",
								model: "openai/gpt-5.4",
								status: "done",
								epistemic: "claimed",
								activity: "finished",
								turn: 3,
							},
						],
					},
					null,
					2,
				),
				"utf8",
			);

			const env = { PI_FACTORY_RUNS_DIR: runsDir };

			// ASCII mode
			const asciiRes = await spawnStandaloneCli(["inspect", "--cwd", repoDir, "--format", "ascii"], { env });
			assert.equal(asciiRes.code, EXIT_CODE.OK, `inspect ascii stderr: ${asciiRes.stderr}`);
			assert.equal(asciiRes.stderr, "");
			assertPureAscii78(asciiRes.stdout, "inspect ascii");
			assert.match(asciiRes.stdout, new RegExp(runId));
			assert.match(asciiRes.stdout, /NEEDS_YOU/);

			// JSON mode
			const jsonRes = await spawnStandaloneCli(["inspect", runId, "--cwd", repoDir, "--format", "json"], { env });
			assert.equal(jsonRes.code, EXIT_CODE.OK, `inspect json stderr: ${jsonRes.stderr}`);
			assert.equal(jsonRes.stderr, "");
			const parsed = JSON.parse(jsonRes.stdout) as {
				runId: string;
				status: string;
				mode: string;
				openFindings: Array<{ title: string }>;
			};
			assert.equal(parsed.runId, runId);
			assert.equal(parsed.status, "needs_you");
			assert.equal(parsed.mode, "build_review");
			assert.equal(parsed.openFindings[0]?.title, "Missing null check");
		});
	});
});

// --- 3. In-process runCli router tests ------------------------------------------------

describe("runCli in-process routing, cross-process prune protection, and error envelopes", () => {
	it("protects a live leased worktree during prune while removing unprotected stale worktrees", async () => {
		await withTempDir("pi-factory-prune-protect-", async (dir) => {
			const repoDir = path.join(dir, "repo");
			const runsDir = path.join(dir, "runs");
			fs.mkdirSync(repoDir, { recursive: true });
			initGitRepo(repoDir);
			const realRepo = fs.realpathSync(repoDir);
			const slug = repoSlug(realRepo);

			const activeRunId = "20261216-120001-111111";
			const staleRunId = "20261216-120002-222222";
			const activeRunDir = path.join(runsDir, slug, activeRunId);
			const staleRunDir = path.join(runsDir, slug, staleRunId);
			fs.mkdirSync(activeRunDir, { recursive: true });
			fs.mkdirSync(staleRunDir, { recursive: true });

			const activeWt = await createScratchWorktree({
				cwd: realRepo,
				runId: activeRunId,
				runDir: activeRunDir,
				tmpDir: dir,
				laneId: "build",
			});
			const staleWt = await createScratchWorktree({
				cwd: realRepo,
				runId: staleRunId,
				runDir: staleRunDir,
				tmpDir: dir,
				laneId: "build",
			});

			const lease = acquireRepoLease({
				repoRoot: realRepo,
				mode: "build_review",
				runId: activeRunId,
				activeWorktreePaths: [activeWt.wtRoot],
				runsRoot: runsDir,
				isPidAlive: () => true,
			});

			try {
				const io = captureStreams();
				const code = await runCli(["prune", "--cwd", realRepo, "--format", "json"], {
					stdout: io.stdout,
					stderr: io.stderr,
					runsRoot: runsDir,
					isPidAlive: () => true,
					installEpipe: false,
				});
				assert.equal(code, EXIT_CODE.OK, `stderr: ${io.getErr()}`);
				const res = JSON.parse(io.getOut()) as {
					ok: boolean;
					removed: Array<{ kind: string; path?: string }>;
					skippedActive: Array<{ kind: string; path?: string }>;
				};
				assert.equal(res.ok, true);
				assert.ok(
					res.skippedActive.some((w) => w.kind === "worktree" && w.path === activeWt.wtRoot),
					`expected active worktree ${activeWt.wtRoot} to be skipped, got ${JSON.stringify(res)}`,
				);
				assert.ok(
					res.removed.some((w) => w.kind === "worktree" && w.path === staleWt.wtRoot),
					`expected stale worktree ${staleWt.wtRoot} to be removed, got ${JSON.stringify(res)}`,
				);
				assert.equal(fs.existsSync(activeWt.wtRoot), true, "active worktree directory must remain on disk");
				assert.equal(fs.existsSync(staleWt.wtRoot), false, "stale worktree directory must be removed");
			} finally {
				lease.release();
			}
		});
	});

	it("writes JSON error envelope to stdout when --format json is requested", async () => {
		const io = captureStreams();
		const code = await runCli(["unknown-cmd", "--format", "json"], {
			stdout: io.stdout,
			stderr: io.stderr,
			installEpipe: false,
		});
		assert.equal(code, EXIT_CODE.USAGE);
		assert.equal(io.getErr(), "", "stderr must remain empty on --format json error");
		const env = JSON.parse(io.getOut()) as { ok: boolean; exitCode: number; code: string; message: string };
		assert.equal(env.ok, false);
		assert.equal(env.exitCode, EXIT_CODE.USAGE);
		assert.equal(env.code, "UNKNOWN_COMMAND");
		assert.ok(env.message.length > 0);
	});

	it("writes pure <=78-col ASCII error box to stderr when --format ascii (default) is used", async () => {
		const io = captureStreams();
		const code = await runCli(["unknown-cmd"], {
			stdout: io.stdout,
			stderr: io.stderr,
			installEpipe: false,
		});
		assert.equal(code, EXIT_CODE.USAGE);
		assert.equal(io.getOut(), "", "stdout must remain empty on ASCII error");
		assertPureAscii78(io.getErr(), "ascii error box");
		assert.match(io.getErr(), /PI-FACTORY ERROR/);
		assert.match(io.getErr(), /UNKNOWN_COMMAND/);
	});

	it("ignores --format json appearing after a -- separator during error formatting", async () => {
		const io = captureStreams();
		const code = await runCli(["unknown-cmd", "--", "--format", "json"], {
			stdout: io.stdout,
			stderr: io.stderr,
			installEpipe: false,
		});
		assert.equal(code, EXIT_CODE.USAGE);
		assert.equal(io.getOut(), "", "--format json after -- must not trigger JSON stdout error");
		assertPureAscii78(io.getErr(), "ascii error after --");
		assert.match(io.getErr(), /UNKNOWN_COMMAND/);
	});

	it("executes cleanly from an installed node_modules/pi-factory package layout without Pi loader", async () => {
		await withTempDir("pi-factory-e2e-nm-", async (tmp) => {
			const installedPkg = path.join(tmp, "node_modules", "pi-factory");
			fs.mkdirSync(path.join(installedPkg, "bin"), { recursive: true });
			fs.copyFileSync(PKG_PATH, path.join(installedPkg, "package.json"));
			fs.copyFileSync(BIN_PATH, path.join(installedPkg, "bin", "pi-factory.mjs"));
			fs.cpSync(path.join(REPO_ROOT, "extensions", "pi-factory"), path.join(installedPkg, "extensions", "pi-factory"), {
				recursive: true,
			});

			const installedBin = path.join(installedPkg, "bin", "pi-factory.mjs");
			const helpRes = await spawnStandaloneCli(["--help"], { cwd: tmp, binPath: installedBin });
			assert.equal(helpRes.code, EXIT_CODE.OK, `expected installed --help exit 0, stderr: ${helpRes.stderr}`);
			assertPureAscii78(helpRes.stdout, "installed node_modules --help");
			assert.match(helpRes.stdout, /pi-factory/);

			const depthRes = await spawnStandaloneCli(
				["council", "--preview", "--task", "Nested", "--format", "json"],
				{ cwd: tmp, binPath: installedBin, env: { PI_FACTORY_DEPTH: "1" } },
			);
			assert.equal(depthRes.code, EXIT_CODE.REFUSED);
			const env = JSON.parse(depthRes.stdout) as { ok: boolean; code: string };
			assert.equal(env.ok, false);
			assert.equal(env.code, "RECURSION_GUARD");
		});
	});

	it("preflights --out pointing to an existing directory BEFORE running mutating commands", async () => {
		await withTempDir("pi-factory-e2e-out-dir-", async (tmp) => {
			const repoDir = path.join(tmp, "repo");
			const existingDir = path.join(tmp, "out-is-dir");
			fs.mkdirSync(repoDir, { recursive: true });
			fs.mkdirSync(existingDir, { recursive: true });
			initGitRepo(repoDir);

			const io = captureStreams();
			const code = await runCli(["init", "--cwd", repoDir, "--out", existingDir, "--format", "json"], {
				stdout: io.stdout,
				stderr: io.stderr,
				installEpipe: false,
			});
			assert.equal(code, EXIT_CODE.REFUSED);
			assert.equal(fs.existsSync(path.join(repoDir, ".factory")), false, "init must NOT mutate repo when --out preflight fails");
			const env = JSON.parse(io.getOut()) as { ok: boolean; code: string; exitCode: number };
			assert.equal(env.ok, false);
			assert.equal(env.code, "UNSAFE_OUT_PATH");
			assert.equal(env.exitCode, EXIT_CODE.REFUSED);
		});
	});

	it("preserves completed stdout and reports OUT_WRITE_FAILED (not REFUSED) on late --out failure", async () => {
		await withTempDir("pi-factory-e2e-late-out-", async (tmp) => {
			const repoDir = path.join(tmp, "repo");
			fs.mkdirSync(repoDir, { recursive: true });
			initGitRepo(repoDir);

			const io = captureStreams();
			const outTarget = path.join(tmp, "report.json");
			const code = await runCli(["init", "--cwd", repoDir, "--out", outTarget, "--format", "json"], {
				stdout: io.stdout,
				stderr: io.stderr,
				installEpipe: false,
				writeOutFile: () => {
					throw new CliError(EXIT_CODE.REFUSED, "UNSAFE_OUT_PATH", "simulated late swap");
				},
			});
			assert.equal(code, EXIT_CODE.ERROR, "late --out write failure after completed init must return ERROR (1), never REFUSED (7)");
			assert.equal(fs.existsSync(path.join(repoDir, ".factory", "config.json")), true, "init completed");
			const parsed = JSON.parse(io.getOut()) as { ok: boolean; initialized: boolean };
			assert.equal(parsed.ok, true, "completed JSON result must remain intact on stdout");
			assert.equal(parsed.initialized, true);
			assertPureAscii78(io.getErr(), "late OUT_WRITE_FAILED stderr");
			assert.match(io.getErr(), /OUT_WRITE_FAILED/);
		});
	});
});
