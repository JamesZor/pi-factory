import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

import { inspectRun, resolveInspectRoot } from "../extensions/pi-factory/cli/inspect.ts";
import {
	acquireRepoLease,
	getCrossProcessActiveProtection,
	isPidAlive,
	leaseFilePath,
	readRepoLease,
} from "../extensions/pi-factory/cli/lease.ts";
import { CliError, EXIT_CODE, type LeaseRecord } from "../extensions/pi-factory/cli/types.ts";
import { repoSlug } from "../extensions/pi-factory/store.ts";

function makeTempDir(prefix: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir: string): void {
	fs.rmSync(dir, { recursive: true, force: true });
}

async function expectCliErrorAsync(
	fn: () => Promise<unknown>,
	exitCode: number,
	code?: string,
): Promise<CliError> {
	let caught: unknown;
	try {
		await fn();
	} catch (err) {
		caught = err;
	}
	assert.ok(caught instanceof CliError, `Expected CliError, got ${String(caught)}`);
	assert.equal(caught.exitCode, exitCode, `Expected exitCode ${exitCode}, got ${caught.exitCode} (${caught.code}: ${caught.message})`);
	if (code !== undefined) {
		assert.equal(caught.code, code, `Expected code ${code}, got ${caught.code}: ${caught.message}`);
	}
	return caught;
}

function expectCliErrorSync(fn: () => unknown, exitCode: number, code?: string): CliError {
	let caught: unknown;
	try {
		fn();
	} catch (err) {
		caught = err;
	}
	assert.ok(caught instanceof CliError, `Expected CliError, got ${String(caught)}`);
	assert.equal(caught.exitCode, exitCode, `Expected exitCode ${exitCode}, got ${caught.exitCode} (${caught.code}: ${caught.message})`);
	if (code !== undefined) {
		assert.equal(caught.code, code, `Expected code ${code}, got ${caught.code}: ${caught.message}`);
	}
	return caught;
}

function writeRunState(
	runsDir: string,
	targetRoot: string,
	runId: string,
	state: Record<string, unknown>,
	opts?: { councilReport?: string },
): string {
	const slug = repoSlug(targetRoot);
	const runDir = path.join(runsDir, slug, runId);
	fs.mkdirSync(runDir, { recursive: true });
	fs.writeFileSync(path.join(runDir, "state.json"), `${JSON.stringify(state, null, 2)}\n`, "utf8");
	if (opts?.councilReport !== undefined) {
		fs.writeFileSync(path.join(runDir, "council-report.md"), opts.councilReport, "utf8");
	}
	return runDir;
}

describe("E7-03: module hygiene invariants", () => {
	test("lease.ts and inspect.ts have zero Pi SDK / typebox imports, and inspect.ts never imports FactoryEngine or RunStore", () => {
		const leaseSrc = fs.readFileSync(
			path.resolve("extensions/pi-factory/cli/lease.ts"),
			"utf8",
		);
		const inspectSrc = fs.readFileSync(
			path.resolve("extensions/pi-factory/cli/inspect.ts"),
			"utf8",
		);

		const stripComments = (src: string) =>
			src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

		for (const [name, src] of [
			["lease.ts", stripComments(leaseSrc)],
			["inspect.ts", stripComments(inspectSrc)],
		] as const) {
			assert.doesNotMatch(src, /@earendil-works\/pi-/, `${name} must not import Pi SDK`);
			assert.doesNotMatch(src, /["']typebox["']/, `${name} must not import typebox`);
		}
		const inspectCode = stripComments(inspectSrc);
		assert.doesNotMatch(inspectCode, /\bFactoryEngine\b/, "inspect.ts must not reference FactoryEngine");
		assert.doesNotMatch(inspectCode, /\bRunStore\b/, "inspect.ts must not reference RunStore");
		assert.doesNotMatch(inspectCode, /\bisInsideDir\b/, "inspect.ts must not import isInsideDir from worktree.ts");
	});
});

describe("E7-03: repo lease manager (lease.ts)", () => {
	test("isPidAlive returns true for current process and false for invalid PIDs", () => {
		assert.equal(isPidAlive(process.pid), true);
		assert.equal(isPidAlive(0), false);
		assert.equal(isPidAlive(-1), false);
		assert.equal(isPidAlive(1.5), false);
		assert.equal(isPidAlive(Number.NaN), false);
	});

	test("readRepoLease is strictly read-only and handles missing or corrupt files safely", () => {
		const tmp = makeTempDir("e7-03-lease-ro-");
		try {
			const fakeRepo = path.join(tmp, "repo");
			const missingRunsRoot = path.join(tmp, "does-not-exist-runs");
			fs.mkdirSync(fakeRepo, { recursive: true });

			const expectedPath = leaseFilePath(fakeRepo, { runsRoot: missingRunsRoot });
			assert.equal(expectedPath, path.join(missingRunsRoot, repoSlug(fakeRepo), "cli-lease.json"));

			const resMissing = readRepoLease(fakeRepo, { runsRoot: missingRunsRoot });
			assert.deepEqual(resMissing, { stale: false });
			assert.equal(fs.existsSync(missingRunsRoot), false, "readRepoLease must never create runsRoot");

			// Corrupt JSON lease file should not crash readRepoLease
			fs.mkdirSync(path.dirname(expectedPath), { recursive: true });
			fs.writeFileSync(expectedPath, "{not valid json", "utf8");
			const resCorrupt = readRepoLease(fakeRepo, { runsRoot: missingRunsRoot });
			assert.deepEqual(resCorrupt, { stale: false });
		} finally {
			cleanupDir(tmp);
		}
	});

	test("acquireRepoLease creates lease atomically, rejects live conflicts with BUSY, and reclaims dead or corrupt leases", () => {
		const tmp = makeTempDir("e7-03-lease-acq-");
		try {
			const repoDir = path.join(tmp, "repo");
			const runsDir = path.join(tmp, "runs");
			fs.mkdirSync(repoDir, { recursive: true });

			const livePids = new Set<number>([1001, 1002]);
			const checkAlive = (pid: number) => livePids.has(pid);

			const h1 = acquireRepoLease({
				repoRoot: repoDir,
				mode: "build_review",
				runId: "20261216-120000-aaaaaa",
				activeWorktreePaths: ["/tmp/wt-1"],
				runsRoot: runsDir,
				pid: 1001,
				now: () => new Date("2026-12-16T12:00:00.000Z"),
				isPidAlive: checkAlive,
			});

			assert.equal(h1.path, leaseFilePath(repoDir, { runsRoot: runsDir }));
			assert.equal(h1.record.pid, 1001);
			assert.equal(h1.record.mode, "build_review");
			assert.equal(h1.record.runId, "20261216-120000-aaaaaa");
			assert.deepEqual(h1.record.activeWorktreePaths, ["/tmp/wt-1"]);

			// Second live process gets EXIT_CODE.BUSY with owner metadata
			const busyErr = expectCliErrorSync(
				() =>
					acquireRepoLease({
						repoRoot: repoDir,
						mode: "council",
						runsRoot: runsDir,
						pid: 1002,
						now: () => new Date("2026-12-16T12:00:05.000Z"),
						isPidAlive: checkAlive,
					}),
				EXIT_CODE.BUSY,
				"REPO_LEASE_BUSY",
			);
			assert.match(busyErr.message, /1001/);
			assert.match(busyErr.message, /build_review/);
			assert.match(busyErr.message, /20261216-120000-aaaaaa/);
			assert.match(busyErr.message, /2026-12-16T12:00:00\.000Z/);

			// Mark PID 1001 dead -> readRepoLease sees stale: true, and PID 1002 safely reclaims
			livePids.delete(1001);
			const readStale = readRepoLease(repoDir, { runsRoot: runsDir, isPidAlive: checkAlive });
			assert.equal(readStale.stale, true);
			assert.equal(readStale.lease?.pid, 1001);

			const h2 = acquireRepoLease({
				repoRoot: repoDir,
				mode: "council",
				runsRoot: runsDir,
				pid: 1002,
				now: () => new Date("2026-12-16T12:01:00.000Z"),
				isPidAlive: checkAlive,
			});
			assert.equal(h2.record.pid, 1002);
			assert.equal(h2.record.mode, "council");

			// Old handle release() must NOT delete h2's lease!
			h1.release();
			const afterOldRelease = readRepoLease(repoDir, { runsRoot: runsDir, isPidAlive: checkAlive });
			assert.equal(afterOldRelease.stale, false);
			assert.equal(afterOldRelease.lease?.pid, 1002);

			// Corrupt lease file is reclaimed safely
			fs.writeFileSync(h2.path, "<<<corrupt>>>", "utf8");
			const h3 = acquireRepoLease({
				repoRoot: repoDir,
				mode: "review_only",
				runsRoot: runsDir,
				pid: 1002,
				now: () => new Date("2026-12-16T12:02:00.000Z"),
				isPidAlive: checkAlive,
			});
			assert.equal(h3.record.mode, "review_only");
			h3.release();
			assert.equal(fs.existsSync(h3.path), false);
		} finally {
			cleanupDir(tmp);
		}
	});

	test("RepoLeaseHandle.update() and release() enforce ownership and idempotency", () => {
		const tmp = makeTempDir("e7-03-lease-upd-");
		try {
			const repoDir = path.join(tmp, "repo");
			const runsDir = path.join(tmp, "runs");
			fs.mkdirSync(repoDir, { recursive: true });

			const handle = acquireRepoLease({
				repoRoot: repoDir,
				mode: "parallel_lanes",
				runsRoot: runsDir,
				pid: 2001,
				now: () => new Date("2026-12-16T12:10:00.000Z"),
				isPidAlive: (pid) => pid === 2001,
			});

			const updated = handle.update({
				runId: "20261216-121001-bbbbbb",
				activeWorktreePaths: ["/tmp/lane-a", "/tmp/lane-b"],
			});
			assert.equal(updated.runId, "20261216-121001-bbbbbb");
			assert.deepEqual(updated.activeWorktreePaths, ["/tmp/lane-a", "/tmp/lane-b"]);
			assert.equal(handle.record.runId, "20261216-121001-bbbbbb");

			const onDisk = readRepoLease(repoDir, { runsRoot: runsDir, isPidAlive: () => true });
			assert.equal(onDisk.lease?.runId, "20261216-121001-bbbbbb");
			assert.deepEqual(onDisk.lease?.activeWorktreePaths, ["/tmp/lane-a", "/tmp/lane-b"]);

			// Simulate another owner taking over the lease file
			const stolen: LeaseRecord = {
				version: 1,
				repoRoot: path.resolve(repoDir),
				repoSlug: repoSlug(repoDir),
				pid: 9999,
				startedAt: "2026-12-16T12:11:00.000Z",
				mode: "build_review",
			};
			fs.writeFileSync(handle.path, `${JSON.stringify(stolen, null, 2)}\n`, "utf8");

			expectCliErrorSync(
				() => handle.update({ runId: "20261216-121002-cccccc" }),
				EXIT_CODE.BUSY,
				"REPO_LEASE_LOST",
			);

			// release() sees different owner and refuses to unlink
			handle.release();
			assert.equal(fs.existsSync(handle.path), true);
			// Second release() is a safe no-op
			handle.release();
			assert.equal(fs.existsSync(handle.path), true);
		} finally {
			cleanupDir(tmp);
		}
	});

	test("getCrossProcessActiveProtection protects live lease + live state.json worktrees, and returns empty sets for stale/absent leases", () => {
		const tmp = makeTempDir("e7-03-lease-prot-");
		try {
			const repoDir = path.join(tmp, "repo");
			const runsDir = path.join(tmp, "runs");
			fs.mkdirSync(repoDir, { recursive: true });

			// Absent lease + non-existent runsDir -> empty sets, zero FS creation
			const emptyProt = getCrossProcessActiveProtection(repoDir, { runsRoot: runsDir });
			assert.equal(emptyProt.activeRunIds.size, 0);
			assert.equal(emptyProt.activeWorktreePaths.size, 0);
			assert.equal(fs.existsSync(runsDir), false);

			const runId = "20261216-122000-111111";
			writeRunState(runsDir, repoDir, runId, {
				runId,
				repoSlug: repoSlug(repoDir),
				mode: "parallel_lanes",
				cwd: repoDir,
				status: "running",
				phase: "build",
				round: 1,
				worktreePath: "/tmp/wt-main",
				laneStates: [
					{ id: "lane-a", status: "running", phase: "build", round: 1, worktreePath: "/tmp/wt-lane-a", openFindings: [] },
					{ id: "lane-b", status: "running", phase: "review", round: 1, worktreePath: "/tmp/wt-lane-b", openFindings: [] },
				],
				openFindings: [],
				seats: [],
			});

			let alive = true;
			const handle = acquireRepoLease({
				repoRoot: repoDir,
				mode: "parallel_lanes",
				runId,
				activeWorktreePaths: ["/tmp/wt-from-lease"],
				runsRoot: runsDir,
				pid: 3001,
				isPidAlive: () => alive,
			});

			const liveProt = getCrossProcessActiveProtection(repoDir, { runsRoot: runsDir, isPidAlive: () => alive });
			assert.deepEqual([...liveProt.activeRunIds], [runId]);
			assert.deepEqual(
				[...liveProt.activeWorktreePaths].sort(),
				["/tmp/wt-from-lease", "/tmp/wt-lane-a", "/tmp/wt-lane-b", "/tmp/wt-main"],
			);

			// Once owner PID dies, protection drops to empty even though state.json still says status: "running"
			alive = false;
			const staleProt = getCrossProcessActiveProtection(repoDir, { runsRoot: runsDir, isPidAlive: () => alive });
			assert.equal(staleProt.activeRunIds.size, 0);
			assert.equal(staleProt.activeWorktreePaths.size, 0);

			handle.release();
		} finally {
			cleanupDir(tmp);
		}
	});

	test("acquireRepoLease serializes concurrent cross-process reclaimers so exactly one wins", async () => {
		const tmp = makeTempDir("e7-03-lease-race-");
		try {
			const repoDir = path.join(tmp, "repo");
			const runsDir = path.join(tmp, "runs");
			fs.mkdirSync(repoDir, { recursive: true });

			// Obtain a guaranteed-dead PID by spawning a no-op child and waiting for it to exit.
			const deadPid = await new Promise<number>((resolve, reject) => {
				const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
				const pid = child.pid;
				child.on("error", reject);
				child.on("exit", () => resolve(pid!));
			});
			assert.equal(isPidAlive(deadPid), false);

			// Seed a stale lease owned by the dead PID.
			const leasePath = leaseFilePath(repoDir, { runsRoot: runsDir });
			fs.mkdirSync(path.dirname(leasePath), { recursive: true });
			const staleRecord: LeaseRecord = {
				version: 1,
				repoRoot: path.resolve(repoDir),
				repoSlug: repoSlug(repoDir),
				pid: deadPid,
				startedAt: "2026-12-16T10:00:00.000Z",
				mode: "build_review",
				runId: "20261216-100000-stale1",
			};
			fs.writeFileSync(leasePath, `${JSON.stringify(staleRecord, null, 2)}\n`, "utf8");

			const leaseModuleUrl = new URL("../extensions/pi-factory/cli/lease.ts", import.meta.url).href;
			const workerScript = `
				import { acquireRepoLease } from ${JSON.stringify(leaseModuleUrl)};
				const [repoRoot, runsRoot, startAtStr] = process.argv.slice(1);
				const startAt = Number(startAtStr);
				const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
				const waitMs = startAt - Date.now();
				if (waitMs > 0) Atomics.wait(sleepBuf, 0, 0, waitMs);
				try {
					const handle = acquireRepoLease({ repoRoot, mode: "build_review", runsRoot });
					// Stay alive briefly while holding the lease so all concurrent contenders observe live ownership.
					Atomics.wait(sleepBuf, 0, 0, 250);
					process.stdout.write(JSON.stringify({ ok: true, pid: process.pid, recordPid: handle.record.pid }) + "\\n");
					handle.release();
				} catch (err) {
					process.stdout.write(JSON.stringify({
						ok: false,
						pid: process.pid,
						exitCode: err?.exitCode,
						code: err?.code,
						message: err?.message,
					}) + "\\n");
				}
			`;

			const contenders = 6;
			const startAt = Date.now() + 250;
			const results = await Promise.all(
				Array.from({ length: contenders }, () =>
					new Promise<Record<string, unknown>>((resolve, reject) => {
						const child = spawn(
							process.execPath,
							["--input-type=module", "-e", workerScript, repoDir, runsDir, String(startAt)],
							{ stdio: ["ignore", "pipe", "pipe"] },
						);
						let out = "";
						let err = "";
						child.stdout.on("data", (d) => {
							out += String(d);
						});
						child.stderr.on("data", (d) => {
							err += String(d);
						});
						child.on("error", reject);
						child.on("exit", (code) => {
							if (code !== 0) {
								reject(new Error(`contender exited ${code}: ${err}`));
								return;
							}
							try {
								resolve(JSON.parse(out.trim()) as Record<string, unknown>);
							} catch (parseErr) {
								reject(new Error(`invalid contender output ${JSON.stringify(out)} (stderr: ${err}): ${String(parseErr)}`));
							}
						});
					}),
				),
			);

			const winners = results.filter((r) => r.ok === true);
			const losers = results.filter((r) => r.ok === false);
			assert.equal(winners.length, 1, `Expected exactly 1 winner, got ${winners.length}: ${JSON.stringify(results)}`);
			assert.equal(losers.length, contenders - 1);
			for (const loser of losers) {
				assert.equal(loser.exitCode, EXIT_CODE.BUSY);
				assert.equal(loser.code, "REPO_LEASE_BUSY");
			}
			// After winner releases, lease and lock dir are cleaned up.
			assert.equal(fs.existsSync(leasePath), false);
			assert.equal(fs.existsSync(path.join(path.dirname(leasePath), ".cli-lease.lock.d")), false);
		} finally {
			cleanupDir(tmp);
		}
	});

	test("acquireRepoLease serializes concurrent stale-lock + stale-lease reclaimers and never steals a live old lock", async () => {
		const tmp = makeTempDir("e7-03-stale-lock-race-");
		try {
			const repoDir = path.join(tmp, "repo");
			const runsDir = path.join(tmp, "runs");
			fs.mkdirSync(repoDir, { recursive: true });

			const deadPid = await new Promise<number>((resolve, reject) => {
				const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
				const pid = child.pid;
				child.on("error", reject);
				child.on("exit", () => resolve(pid!));
			});
			assert.equal(isPidAlive(deadPid), false);

			const leasePath = leaseFilePath(repoDir, { runsRoot: runsDir });
			const repoRunsDir = path.dirname(leasePath);
			const lockDir = path.join(repoRunsDir, ".cli-lease.lock.d");
			fs.mkdirSync(lockDir, { recursive: true });

			// Seed BOTH a stale lock dir AND a stale lease owned by the dead PID.
			fs.writeFileSync(
				path.join(lockDir, `owner-${deadPid}-deadtoken.json`),
				`${JSON.stringify({ pid: deadPid, token: "deadtoken", createdAtMs: Date.now() - 120_000 })}\n`,
				"utf8",
			);
			const staleRecord: LeaseRecord = {
				version: 1,
				repoRoot: path.resolve(repoDir),
				repoSlug: repoSlug(repoDir),
				pid: deadPid,
				startedAt: "2026-12-16T10:00:00.000Z",
				mode: "build_review",
				runId: "20261216-100000-stale2",
			};
			fs.writeFileSync(leasePath, `${JSON.stringify(staleRecord, null, 2)}\n`, "utf8");

			const leaseModuleUrl = new URL("../extensions/pi-factory/cli/lease.ts", import.meta.url).href;
			const workerScript = `
				import { acquireRepoLease } from ${JSON.stringify(leaseModuleUrl)};
				const [repoRoot, runsRoot, startAtStr] = process.argv.slice(1);
				const startAt = Number(startAtStr);
				const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
				const waitMs = startAt - Date.now();
				if (waitMs > 0) Atomics.wait(sleepBuf, 0, 0, waitMs);
				try {
					const handle = acquireRepoLease({ repoRoot, mode: "build_review", runsRoot });
					Atomics.wait(sleepBuf, 0, 0, 250);
					process.stdout.write(JSON.stringify({ ok: true, pid: process.pid }) + "\\n");
					handle.release();
				} catch (err) {
					process.stdout.write(JSON.stringify({
						ok: false,
						pid: process.pid,
						exitCode: err?.exitCode,
						code: err?.code,
					}) + "\\n");
				}
			`;

			const contenders = 6;
			const startAt = Date.now() + 250;
			const results = await Promise.all(
				Array.from({ length: contenders }, () =>
					new Promise<Record<string, unknown>>((resolve, reject) => {
						const child = spawn(
							process.execPath,
							["--input-type=module", "-e", workerScript, repoDir, runsDir, String(startAt)],
							{ stdio: ["ignore", "pipe", "pipe"] },
						);
						let out = "";
						let err = "";
						child.stdout.on("data", (d) => {
							out += String(d);
						});
						child.stderr.on("data", (d) => {
							err += String(d);
						});
						child.on("error", reject);
						child.on("exit", (code) => {
							if (code !== 0) {
								reject(new Error(`contender exited ${code}: ${err}`));
								return;
							}
							resolve(JSON.parse(out.trim()) as Record<string, unknown>);
						});
					}),
				),
			);

			const winners = results.filter((r) => r.ok === true);
			const losers = results.filter((r) => r.ok === false);
			assert.equal(winners.length, 1, `Expected exactly 1 winner on stale-lock race, got ${winners.length}: ${JSON.stringify(results)}`);
			assert.equal(losers.length, contenders - 1);
			for (const loser of losers) {
				assert.equal(loser.exitCode, EXIT_CODE.BUSY);
				assert.equal(loser.code, "REPO_LEASE_BUSY");
			}
			assert.equal(fs.existsSync(leasePath), false);
			assert.equal(fs.existsSync(lockDir), false);

			// A live holder's lock is NEVER expired/stolen regardless of age (e.g. suspended 10 minutes ago).
			fs.mkdirSync(lockDir, { recursive: true });
			const liveOwnerFile = path.join(lockDir, `owner-${process.pid}-livetoken.json`);
			fs.writeFileSync(
				liveOwnerFile,
				`${JSON.stringify({ pid: process.pid, token: "livetoken", createdAtMs: Date.now() - 600_000 })}\n`,
				"utf8",
			);
			expectCliErrorSync(
				() => acquireRepoLease({ repoRoot: repoDir, mode: "build_review", runsRoot: runsDir }),
				EXIT_CODE.BUSY,
				"REPO_LEASE_BUSY",
			);
			assert.equal(fs.existsSync(liveOwnerFile), true, "live lock holder must never be expired or unlinked");
		} finally {
			cleanupDir(tmp);
		}
	});

	test("acquireRepoLease fails closed on unreadable lease I/O errors without deleting the lease", () => {
		const tmp = makeTempDir("e7-03-lease-ioerr-");
		try {
			// Case 1: EISDIR (works even as root)
			const repoDir1 = path.join(tmp, "repo-eisdir");
			const runsDir1 = path.join(tmp, "runs-eisdir");
			fs.mkdirSync(repoDir1, { recursive: true });
			const leasePath1 = leaseFilePath(repoDir1, { runsRoot: runsDir1 });
			fs.mkdirSync(leasePath1, { recursive: true });

			// Read-only inspection remains defensive
			assert.deepEqual(readRepoLease(repoDir1, { runsRoot: runsDir1 }), { stale: false });

			// Mutating acquisition fails closed and preserves the path
			expectCliErrorSync(
				() => acquireRepoLease({ repoRoot: repoDir1, mode: "build_review", runsRoot: runsDir1 }),
				EXIT_CODE.ERROR,
				"REPO_LEASE_UNREADABLE",
			);
			assert.equal(fs.existsSync(leasePath1), true, "acquireRepoLease must not unlink on EISDIR");

			// Case 2: EACCES (when non-root)
			if (typeof process.getuid === "function" && process.getuid() !== 0) {
				const repoDir2 = path.join(tmp, "repo-eacces");
				const runsDir2 = path.join(tmp, "runs-eacces");
				fs.mkdirSync(repoDir2, { recursive: true });
				const leasePath2 = leaseFilePath(repoDir2, { runsRoot: runsDir2 });
				fs.mkdirSync(path.dirname(leasePath2), { recursive: true });
				const liveLease: LeaseRecord = {
					version: 1,
					repoRoot: path.resolve(repoDir2),
					repoSlug: repoSlug(repoDir2),
					pid: process.pid,
					startedAt: "2026-12-16T12:00:00.000Z",
					mode: "build_review",
				};
				fs.writeFileSync(leasePath2, `${JSON.stringify(liveLease, null, 2)}\n`, "utf8");
				fs.chmodSync(leasePath2, 0o000);
				try {
					assert.deepEqual(readRepoLease(repoDir2, { runsRoot: runsDir2 }), { stale: false });
					expectCliErrorSync(
						() => acquireRepoLease({ repoRoot: repoDir2, mode: "council", runsRoot: runsDir2 }),
						EXIT_CODE.ERROR,
						"REPO_LEASE_UNREADABLE",
					);
					assert.equal(fs.existsSync(leasePath2), true, "acquireRepoLease must not unlink on EACCES");
				} finally {
					fs.chmodSync(leasePath2, 0o600);
				}
			}
		} finally {
			cleanupDir(tmp);
		}
	});
});

describe("E7-03: read-only run inspector (inspect.ts)", () => {
	test("inspectRun does NOT create runsRoot or any subdirectory when none exist", async () => {
		const tmp = makeTempDir("e7-03-inspect-ro-");
		try {
			const nonGitDir = path.join(tmp, "plain-dir");
			const missingRunsRoot = path.join(tmp, "missing-runs-root");
			fs.mkdirSync(nonGitDir, { recursive: true });

			await expectCliErrorAsync(
				() => inspectRun({ cwd: nonGitDir, runsRoot: missingRunsRoot }),
				EXIT_CODE.NOT_FOUND,
				"RUN_NOT_FOUND",
			);
			assert.equal(fs.existsSync(missingRunsRoot), false, "inspectRun must never create runsRoot");

			await expectCliErrorAsync(
				() => inspectRun({ cwd: nonGitDir, runId: "20261216-120000-abcdef", runsRoot: missingRunsRoot }),
				EXIT_CODE.NOT_FOUND,
				"RUN_NOT_FOUND",
			);
			assert.equal(fs.existsSync(missingRunsRoot), false, "inspectRun must never create runsRoot on explicit runId miss");
		} finally {
			cleanupDir(tmp);
		}
	});

	test("inspectRun rejects invalid and path-traversal runIds with EXIT_CODE.USAGE", async () => {
		const tmp = makeTempDir("e7-03-inspect-badid-");
		try {
			for (const badId of ["../etc", "..", ".", "foo/bar", "bad id", ""]) {
				await expectCliErrorAsync(
					() => inspectRun({ cwd: tmp, runId: badId, runsRoot: path.join(tmp, "runs") }),
					EXIT_CODE.USAGE,
					"INVALID_RUN_ID",
				);
			}
		} finally {
			cleanupDir(tmp);
		}
	});

	test("inspectRun works in a non-git dir, picks latest valid run, resolves explicit runId, detects council-report.md, maps seats/findings/lanes, and surfaces staleLease", async () => {
		const tmp = makeTempDir("e7-03-inspect-full-");
		try {
			const nonGitDir = path.join(tmp, "project");
			const runsDir = path.join(tmp, "runs");
			fs.mkdirSync(nonGitDir, { recursive: true });

			const rootInfo = await resolveInspectRoot(nonGitDir);
			assert.equal(rootInfo.isGit, false);
			assert.equal(rootInfo.repoRoot, path.resolve(nonGitDir));

			const olderRunId = "20261216-100000-111111";
			const newerRunId = "20261216-110000-222222";
			const incompleteRunId = "20261216-120000-333333"; // no state.json -> must be skipped

			const olderDir = writeRunState(
				runsDir,
				nonGitDir,
				olderRunId,
				{
					runId: olderRunId,
					repoSlug: repoSlug(nonGitDir),
					mode: "council",
					cwd: nonGitDir,
					status: "verified",
					phase: "done",
					round: 1,
					message: "Council converged",
					openFindings: [],
					seats: [
						{
							id: "council-1",
							label: "Proposer A",
							model: "cpro/claude-opus-5-5",
							status: "done",
							epistemic: "verified",
							activity: "completed",
							turn: 3,
						},
					],
				},
				{ councilReport: "# Council Report\n\nWinner: Option A\n" },
			);

			const newerDir = writeRunState(runsDir, nonGitDir, newerRunId, {
				runId: newerRunId,
				repoSlug: repoSlug(nonGitDir),
				mode: "parallel_lanes",
				cwd: nonGitDir,
				status: "needs_you",
				phase: "review",
				round: 2,
				needsYouReason: "blocking_findings",
				message: "P1 finding open",
				worktreePath: "/tmp/wt-top",
				worktreeBranch: "pi-factory/20261216-110000-222222/build",
				changedPaths: ["src/a.ts"],
				openFindings: [
					{
						severity: "P1",
						title: "Null dereference",
						file: "src/a.ts",
						detail: "Check optional value before access",
						lens: "correctness",
					},
				],
				seats: [
					{
						id: "builder-1",
						label: "Builder",
						model: "openai-codex/gpt-5",
						status: "done",
						epistemic: "verified",
						activity: "idle",
						turn: 5,
						toolName: "edit_file",
					},
				],
				laneStates: [
					{
						id: "lane-a",
						status: "needs_you",
						phase: "review",
						round: 2,
						verdict: "REQUEST_CHANGES",
						needsYouReason: "blocking_findings",
						worktreePath: "/tmp/wt-lane-a",
						worktreeBranch: "pi-factory/20261216-110000-222222/lane-a",
						owns: ["src/a.ts"],
						changedPaths: ["src/a.ts"],
						openFindings: [
							{
								severity: "P1",
								title: "Null dereference",
								file: "src/a.ts",
								lens: "correctness",
							},
						],
					},
				],
			});

			// Directory with newer timestamp but no state.json must be skipped
			fs.mkdirSync(path.join(runsDir, repoSlug(nonGitDir), incompleteRunId), { recursive: true });

			// Write a stale lease (PID 424242 dead)
			const leaseHandle = acquireRepoLease({
				repoRoot: nonGitDir,
				mode: "parallel_lanes",
				runId: newerRunId,
				runsRoot: runsDir,
				pid: 424242,
				now: () => new Date("2026-12-16T11:00:00.000Z"),
				isPidAlive: () => false,
			});

			// 1. Omitted runId picks latest valid run (newerRunId) and surfaces staleLease
			const latest = await inspectRun({
				cwd: nonGitDir,
				runsRoot: runsDir,
				isPidAlive: () => false,
			});
			assert.equal(latest.version, 1);
			assert.equal(latest.runId, newerRunId);
			assert.equal(latest.runDir, newerDir);
			assert.equal(latest.mode, "parallel_lanes");
			assert.equal(latest.status, "needs_you");
			assert.equal(latest.needsYouReason, "blocking_findings");
			assert.equal(latest.councilReportPath, undefined);
			assert.deepEqual(latest.changedPaths, ["src/a.ts"]);
			assert.equal(latest.openFindings.length, 1);
			assert.deepEqual(latest.openFindings[0], {
				severity: "P1",
				title: "Null dereference",
				file: "src/a.ts",
				detail: "Check optional value before access",
				lens: "correctness",
			});
			assert.equal("line" in latest.openFindings[0]!, false);
			assert.equal(latest.seats.length, 1);
			assert.deepEqual(latest.seats[0], {
				id: "builder-1",
				label: "Builder",
				model: "openai-codex/gpt-5",
				status: "done",
				epistemic: "verified",
				activity: "idle",
				turn: 5,
				toolName: "edit_file",
			});
			assert.equal(latest.lanes?.length, 1);
			assert.equal(latest.lanes?.[0]?.id, "lane-a");
			assert.equal(latest.lanes?.[0]?.verdict, "REQUEST_CHANGES");
			assert.deepEqual(latest.lanes?.[0]?.owns, ["src/a.ts"]);
			assert.equal(latest.staleLease?.pid, 424242);

			// If lease PID is alive, staleLease is NOT attached
			const latestLiveLease = await inspectRun({
				cwd: nonGitDir,
				runsRoot: runsDir,
				isPidAlive: () => true,
			});
			assert.equal(latestLiveLease.staleLease, undefined);

			// 2. Explicit runId resolves olderRunId and detects council-report.md
			const explicit = await inspectRun({
				cwd: nonGitDir,
				runId: olderRunId,
				runsRoot: runsDir,
				isPidAlive: () => true,
			});
			assert.equal(explicit.runId, olderRunId);
			assert.equal(explicit.runDir, olderDir);
			assert.equal(explicit.councilReportPath, path.join(olderDir, "council-report.md"));
			assert.equal(explicit.lanes, undefined);

			leaseHandle.release();
		} finally {
			cleanupDir(tmp);
		}
	});

	test("inspectRun resolves repoRoot in a real git repo subdirectory and validates state consistency", async () => {
		const tmp = makeTempDir("e7-03-inspect-git-");
		try {
			const repoDir = path.join(tmp, "repo");
			const subDir = path.join(repoDir, "packages", "sub");
			const runsDir = path.join(tmp, "runs");
			fs.mkdirSync(subDir, { recursive: true });

			execFileSync("git", ["init", "-q"], { cwd: repoDir });
			execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
			execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
			fs.writeFileSync(path.join(repoDir, "README.md"), "hello\n", "utf8");
			execFileSync("git", ["add", "README.md"], { cwd: repoDir });
			execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

			const rootInfo = await resolveInspectRoot(subDir);
			assert.equal(rootInfo.isGit, true);
			assert.equal(rootInfo.repoRoot, fs.realpathSync(repoDir));

			const runId = "20261216-123000-abcdef";
			writeRunState(runsDir, rootInfo.repoRoot, runId, {
				runId,
				repoSlug: repoSlug(rootInfo.repoRoot),
				mode: "review_only",
				cwd: subDir,
				status: "verified",
				phase: "done",
				round: 1,
				openFindings: [],
				seats: [],
			});

			const inspected = await inspectRun({ cwd: subDir, runsRoot: runsDir });
			assert.equal(inspected.runId, runId);
			assert.equal(inspected.repoRoot, rootInfo.repoRoot);
			assert.equal(inspected.cwd, path.resolve(subDir));

			// Mismatched runId inside state.json is rejected
			const badRunId = "20261216-123500-badbad";
			writeRunState(runsDir, rootInfo.repoRoot, badRunId, {
				runId: "20261216-123500-other",
				repoSlug: repoSlug(rootInfo.repoRoot),
				mode: "review_only",
				cwd: subDir,
				status: "verified",
				phase: "done",
				round: 1,
				openFindings: [],
				seats: [],
			});
			await expectCliErrorAsync(
				() => inspectRun({ cwd: subDir, runId: badRunId, runsRoot: runsDir }),
				EXIT_CODE.ERROR,
				"INVALID_RUN_STATE",
			);

			// Mismatched state.cwd (unrelated repository) is rejected even when runId & repoSlug match
			const unrelatedRepo = path.join(tmp, "unrelated-repo");
			fs.mkdirSync(unrelatedRepo, { recursive: true });
			const wrongCwdRunId = "20261216-123600-wrongc";
			writeRunState(runsDir, rootInfo.repoRoot, wrongCwdRunId, {
				runId: wrongCwdRunId,
				repoSlug: repoSlug(rootInfo.repoRoot),
				mode: "review_only",
				cwd: unrelatedRepo,
				status: "verified",
				phase: "done",
				round: 1,
				openFindings: [],
				seats: [],
			});
			await expectCliErrorAsync(
				() => inspectRun({ cwd: subDir, runId: wrongCwdRunId, runsRoot: runsDir }),
				EXIT_CODE.ERROR,
				"INVALID_RUN_STATE",
			);

			// Prefix-trap sibling path (`${repoRoot}-evil`) is also rejected
			const prefixTrapRunId = "20261216-123700-prefix";
			writeRunState(runsDir, rootInfo.repoRoot, prefixTrapRunId, {
				runId: prefixTrapRunId,
				repoSlug: repoSlug(rootInfo.repoRoot),
				mode: "review_only",
				cwd: `${rootInfo.repoRoot}-evil`,
				status: "verified",
				phase: "done",
				round: 1,
				openFindings: [],
				seats: [],
			});
			await expectCliErrorAsync(
				() => inspectRun({ cwd: rootInfo.repoRoot, runId: prefixTrapRunId, runsRoot: runsDir }),
				EXIT_CODE.ERROR,
				"INVALID_RUN_STATE",
			);

			// Missing or relative state.cwd is rejected
			const relativeCwdRunId = "20261216-123800-relcwd";
			writeRunState(runsDir, rootInfo.repoRoot, relativeCwdRunId, {
				runId: relativeCwdRunId,
				repoSlug: repoSlug(rootInfo.repoRoot),
				mode: "review_only",
				cwd: "packages/sub",
				status: "verified",
				phase: "done",
				round: 1,
				openFindings: [],
				seats: [],
			});
			await expectCliErrorAsync(
				() => inspectRun({ cwd: subDir, runId: relativeCwdRunId, runsRoot: runsDir }),
				EXIT_CODE.ERROR,
				"INVALID_RUN_STATE",
			);

			// Cwd-slug fallback accepts runs recorded directly under repoSlug(subDir) with state.cwd === subDir
			const fallbackRunId = "20261216-123900-subfb1";
			writeRunState(runsDir, subDir, fallbackRunId, {
				runId: fallbackRunId,
				repoSlug: repoSlug(subDir),
				mode: "review_only",
				cwd: subDir,
				status: "verified",
				phase: "done",
				round: 1,
				openFindings: [],
				seats: [],
			});
			const inspectedFallback = await inspectRun({ cwd: subDir, runId: fallbackRunId, runsRoot: runsDir });
			assert.equal(inspectedFallback.runId, fallbackRunId);

			// Symlink inside repo pointing to an unrelated directory is rejected (both direct and missing descendant)
			const escapeLink = path.join(repoDir, "escape-link");
			fs.symlinkSync(unrelatedRepo, escapeLink);

			const symlinkDirectRunId = "20261216-124000-symlk1";
			writeRunState(runsDir, rootInfo.repoRoot, symlinkDirectRunId, {
				runId: symlinkDirectRunId,
				repoSlug: repoSlug(rootInfo.repoRoot),
				mode: "review_only",
				cwd: escapeLink,
				status: "verified",
				phase: "done",
				round: 1,
				openFindings: [],
				seats: [],
			});
			await expectCliErrorAsync(
				() => inspectRun({ cwd: rootInfo.repoRoot, runId: symlinkDirectRunId, runsRoot: runsDir }),
				EXIT_CODE.ERROR,
				"INVALID_RUN_STATE",
			);

			const symlinkMissingChildRunId = "20261216-124100-symlk2";
			writeRunState(runsDir, rootInfo.repoRoot, symlinkMissingChildRunId, {
				runId: symlinkMissingChildRunId,
				repoSlug: repoSlug(rootInfo.repoRoot),
				mode: "review_only",
				cwd: path.join(escapeLink, "nonexistent", "deep"),
				status: "verified",
				phase: "done",
				round: 1,
				openFindings: [],
				seats: [],
			});
			await expectCliErrorAsync(
				() => inspectRun({ cwd: rootInfo.repoRoot, runId: symlinkMissingChildRunId, runsRoot: runsDir }),
				EXIT_CODE.ERROR,
				"INVALID_RUN_STATE",
			);

			// Legitimate missing subdirectory inside repo (existing ancestor inside repo) is accepted
			const deletedSubdirRunId = "20261216-124200-delsub";
			writeRunState(runsDir, rootInfo.repoRoot, deletedSubdirRunId, {
				runId: deletedSubdirRunId,
				repoSlug: repoSlug(rootInfo.repoRoot),
				mode: "review_only",
				cwd: path.join(repoDir, "packages", "deleted-subdir"),
				status: "verified",
				phase: "done",
				round: 1,
				openFindings: [],
				seats: [],
			});
			const inspectedDeletedSub = await inspectRun({
				cwd: rootInfo.repoRoot,
				runId: deletedSubdirRunId,
				runsRoot: runsDir,
			});
			assert.equal(inspectedDeletedSub.runId, deletedSubdirRunId);

			// Dangling external symlink (pointing to a deleted external directory) MUST be rejected
			const deletedExternalTarget = path.join(tmp, "deleted-external-dir");
			const danglingEscapeLink = path.join(repoDir, "dangling-escape");
			fs.symlinkSync(deletedExternalTarget, danglingEscapeLink);

			const danglingDirectRunId = "20261216-124300-dangl1";
			writeRunState(runsDir, rootInfo.repoRoot, danglingDirectRunId, {
				runId: danglingDirectRunId,
				repoSlug: repoSlug(rootInfo.repoRoot),
				mode: "review_only",
				cwd: danglingEscapeLink,
				status: "verified",
				phase: "done",
				round: 1,
				openFindings: [],
				seats: [],
			});
			await expectCliErrorAsync(
				() => inspectRun({ cwd: rootInfo.repoRoot, runId: danglingDirectRunId, runsRoot: runsDir }),
				EXIT_CODE.ERROR,
				"INVALID_RUN_STATE",
			);

			const danglingChildRunId = "20261216-124400-dangl2";
			writeRunState(runsDir, rootInfo.repoRoot, danglingChildRunId, {
				runId: danglingChildRunId,
				repoSlug: repoSlug(rootInfo.repoRoot),
				mode: "review_only",
				cwd: path.join(danglingEscapeLink, "sub", "dir"),
				status: "verified",
				phase: "done",
				round: 1,
				openFindings: [],
				seats: [],
			});
			await expectCliErrorAsync(
				() => inspectRun({ cwd: rootInfo.repoRoot, runId: danglingChildRunId, runsRoot: runsDir }),
				EXIT_CODE.ERROR,
				"INVALID_RUN_STATE",
			);
		} finally {
			cleanupDir(tmp);
		}
	});

	test("acquireRepoLease fails closed in bounded time on dangling owner symlink inside lock dir", () => {
		const tmp = makeTempDir("lease-dangling-lock");
		try {
			const repoDir = path.join(tmp, "repo");
			const runsDir = path.join(tmp, "runs");
			fs.mkdirSync(repoDir, { recursive: true });
			const leasePath = leaseFilePath(repoDir, { runsRoot: runsDir });
			const lockDir = path.join(path.dirname(leasePath), ".cli-lease.lock.d");
			fs.mkdirSync(lockDir, { recursive: true });
			fs.symlinkSync(path.join(tmp, "nonexistent-owner-target.json"), path.join(lockDir, "owner-999-dangling.json"));

			const started = Date.now();
			expectCliErrorSync(
				() => acquireRepoLease({ repoRoot: repoDir, mode: "build_review", runsRoot: runsDir }),
				EXIT_CODE.ERROR,
				"REPO_LEASE_UNREADABLE",
			);
			assert.ok(Date.now() - started < 2000, "dangling lock owner symlink should fail closed immediately");
		} finally {
			cleanupDir(tmp);
		}
	});

	test("resolveInspectRoot preserves Git root in unborn repository subdirectories", async () => {
		const tmp = makeTempDir("inspect-unborn");
		try {
			const unbornRepo = path.join(tmp, "unborn-repo");
			const nestedDir = path.join(unbornRepo, "src", "nested");
			fs.mkdirSync(nestedDir, { recursive: true });
			execFileSync("git", ["init", "-q"], { cwd: unbornRepo });

			const rootInfo = await resolveInspectRoot(nestedDir);
			assert.equal(rootInfo.isGit, true);
			assert.equal(fs.realpathSync(rootInfo.repoRoot), fs.realpathSync(unbornRepo));
		} finally {
			cleanupDir(tmp);
		}
	});
});
