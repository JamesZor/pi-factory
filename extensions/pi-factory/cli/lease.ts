/**
 * pi-factory CLI — project-scoped repository lease manager & cross-process prune protection.
 *
 * Invariants:
 * - Pure Node stdlib + `../store.ts` + `./types.ts` (zero Pi SDK / typebox imports).
 * - No `/proc` scanning or SIGKILL reapers; liveness uses `process.kill(pid, 0)`.
 * - `readRepoLease` and `getCrossProcessActiveProtection` are strictly read-only.
 * - Mutating lease operations (`acquireRepoLease`, `update`, `release`) are serialized
 *   cross-process via an atomic directory lock (`.cli-lease.lock.d`) published by
 *   `rename(nonEmptyTmpDir, lockDir)`. Because POSIX `rename` cannot overwrite a non-empty
 *   directory and each holder writes a uniquely named `owner-<pid>-<token>.json` inside the
 *   directory before publishing, concurrent stale-lock reclaimers can never unlink or
 *   overwrite a live replacement lock, and a live holder's lock is never expired.
 * - `cli-lease.json` is published atomically (complete temp file + `linkSync`/`renameSync`)
 *   so no observer ever sees a 0-byte or torn lease.
 * - Unreadable lease/lock files (e.g. EACCES, EIO, EISDIR) fail closed and are NEVER unlinked.
 */

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { isValidRunId, repoSlug, runsRoot, writeFileAtomic } from "../store.ts";
import { CliError, EXIT_CODE, type LeaseRecord } from "./types.ts";

const LEASE_FILENAME = "cli-lease.json";
const LOCK_DIRNAME = ".cli-lease.lock.d";
const LOCK_WAIT_DEADLINE_MS = 2_000;
const LOCK_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

export interface RepoLeaseReadOptions {
	runsRoot?: string;
	isPidAlive?: (pid: number) => boolean;
}

export interface AcquireRepoLeaseOptions {
	repoRoot: string;
	mode: string;
	runId?: string;
	activeWorktreePaths?: string[];
	runsRoot?: string;
	pid?: number;
	now?: () => Date;
	isPidAlive?: (pid: number) => boolean;
}

export interface RepoLeaseHandle {
	readonly path: string;
	readonly record: LeaseRecord;
	update(patch: Partial<Pick<LeaseRecord, "runId" | "activeWorktreePaths">>): LeaseRecord;
	release(): void;
}

type LeaseReadResult =
	| { kind: "missing" }
	| { kind: "ok"; record: LeaseRecord }
	| { kind: "corrupt"; detail: string }
	| { kind: "io_error"; code?: string; message: string };

interface LockOwnerRecord {
	pid: number;
	token: string;
	createdAtMs: number;
}

type LockReadResult =
	| { kind: "missing" }
	| { kind: "ok"; record: LockOwnerRecord }
	| { kind: "corrupt" }
	| { kind: "io_error"; code?: string; message: string };

/** Resolve `<runsRoot>/<repoSlug(repoRoot)>/cli-lease.json` without touching the filesystem. */
export function leaseFilePath(repoRoot: string, opts?: { runsRoot?: string }): string {
	const root = opts?.runsRoot ?? runsRoot();
	return path.join(root, repoSlug(repoRoot), LEASE_FILENAME);
}

/** Check whether a PID is alive using `process.kill(pid, 0)` (EPERM = alive, ESRCH = dead). */
export function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "EPERM") return true;
		return false;
	}
}

function sleepSyncMs(ms: number): void {
	if (ms <= 0) return;
	Atomics.wait(LOCK_SLEEP_BUF, 0, 0, ms);
}

function parseLeaseRecord(raw: string): LeaseRecord | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
	const obj = parsed as Record<string, unknown>;
	if (obj.version !== 1) return undefined;
	if (typeof obj.repoRoot !== "string" || obj.repoRoot.length === 0) return undefined;
	if (typeof obj.repoSlug !== "string" || obj.repoSlug.length === 0) return undefined;
	if (typeof obj.pid !== "number" || !Number.isInteger(obj.pid) || obj.pid <= 0) return undefined;
	if (typeof obj.startedAt !== "string" || obj.startedAt.length === 0) return undefined;
	if (typeof obj.mode !== "string" || obj.mode.length === 0) return undefined;

	const record: LeaseRecord = {
		version: 1,
		repoRoot: obj.repoRoot,
		repoSlug: obj.repoSlug,
		pid: obj.pid,
		startedAt: obj.startedAt,
		mode: obj.mode,
	};

	if (obj.runId !== undefined) {
		if (typeof obj.runId !== "string" || obj.runId.length === 0) return undefined;
		record.runId = obj.runId;
	}
	if (obj.activeWorktreePaths !== undefined) {
		if (!Array.isArray(obj.activeWorktreePaths) || !obj.activeWorktreePaths.every((p) => typeof p === "string")) {
			return undefined;
		}
		record.activeWorktreePaths = [...obj.activeWorktreePaths];
	}
	return record;
}

function cloneLeaseRecord(rec: LeaseRecord): LeaseRecord {
	const out: LeaseRecord = {
		version: rec.version,
		repoRoot: rec.repoRoot,
		repoSlug: rec.repoSlug,
		pid: rec.pid,
		startedAt: rec.startedAt,
		mode: rec.mode,
	};
	if (rec.runId !== undefined) out.runId = rec.runId;
	if (rec.activeWorktreePaths !== undefined) out.activeWorktreePaths = [...rec.activeWorktreePaths];
	return out;
}

function readLeaseFileSync(filePath: string): LeaseReadResult {
	let raw: string;
	try {
		raw = fs.readFileSync(filePath, "utf8");
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
		return { kind: "io_error", code, message: (err as Error)?.message ?? String(err) };
	}
	const record = parseLeaseRecord(raw);
	if (!record) return { kind: "corrupt", detail: `invalid lease JSON in ${filePath}` };
	return { kind: "ok", record };
}

function readLockOwnerSync(ownerPath: string): LockReadResult {
	try {
		const st = fs.lstatSync(ownerPath);
		if (st.isSymbolicLink() || !st.isFile()) {
			return {
				kind: "io_error",
				code: st.isSymbolicLink() ? "ELOOP" : "EISDIR",
				message: `Lock owner entry is not a regular file: ${ownerPath}`,
			};
		}
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
		return { kind: "io_error", code, message: (err as Error)?.message ?? String(err) };
	}
	let raw: string;
	try {
		raw = fs.readFileSync(ownerPath, "utf8");
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
		return { kind: "io_error", code, message: (err as Error)?.message ?? String(err) };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { kind: "corrupt" };
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { kind: "corrupt" };
	const obj = parsed as Record<string, unknown>;
	if (
		typeof obj.pid !== "number" ||
		!Number.isInteger(obj.pid) ||
		obj.pid <= 0 ||
		typeof obj.token !== "string" ||
		obj.token.length === 0 ||
		typeof obj.createdAtMs !== "number" ||
		!Number.isFinite(obj.createdAtMs)
	) {
		return { kind: "corrupt" };
	}
	return { kind: "ok", record: { pid: obj.pid, token: obj.token, createdAtMs: obj.createdAtMs } };
}

/**
 * Write a complete payload to a unique temp file and atomically publish it to `targetPath`
 * via `fs.linkSync` (fails with `EEXIST` if `targetPath` already exists, never exposing a
 * 0-byte or partially written file). Always cleans up the temp file.
 */
function createFileExclusiveAtomic(targetPath: string, data: string, mode = 0o600): boolean {
	const tmp = `${targetPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	fs.writeFileSync(tmp, data, { mode, flag: "wx" });
	try {
		fs.chmodSync(tmp, mode);
		try {
			fs.linkSync(tmp, targetPath);
			return true;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code === "EEXIST") return false;
			throw err;
		}
	} finally {
		try {
			fs.unlinkSync(tmp);
		} catch {
			// best effort
		}
	}
}

/**
 * Cross-process critical section guarding mutations to `cli-lease.json`.
 *
 * Protocol:
 * 1. Prepare a private non-empty temp directory containing `owner-<pid>-<token>.json`.
 * 2. Atomically publish via `fs.renameSync(tmpDir, lockDir)`:
 *    - If `lockDir` does not exist (or is empty), rename succeeds atomically and `lockDir`
 *      is immediately non-empty with our unique owner file.
 *    - If `lockDir` already exists and is non-empty, POSIX `rename` fails atomically with
 *      `ENOTEMPTY` or `EEXIST` without disturbing the current holder.
 * 3. Stale-lock reclamation ONLY unlinks a specific dead/corrupt `owner-*` filename (never
 *    a fixed filename), so at most one contender can unlink a given dead owner entry, and
 *    `fs.rmdirSync(lockDir)` only removes an empty directory (failing with `ENOTEMPTY` if
 *    a new live holder has already renamed its non-empty directory into place).
 * 4. A live holder (`isPidAlive(pid) === true`) is NEVER expired or stolen.
 */
function withLeaseLock<T>(repoDir: string, fn: () => T): T {
	const lockDir = path.join(repoDir, LOCK_DIRNAME);
	const token = randomBytes(8).toString("hex");
	const myOwnerFile = `owner-${process.pid}-${token}.json`;
	const tmpDir = path.join(repoDir, `.cli-lease.lock.${process.pid}.${token}.tmp`);
	const deadline = Date.now() + LOCK_WAIT_DEADLINE_MS;

	fs.mkdirSync(tmpDir, { mode: 0o700 });
	fs.writeFileSync(
		path.join(tmpDir, myOwnerFile),
		`${JSON.stringify({ pid: process.pid, token, createdAtMs: Date.now() })}\n`,
		{ mode: 0o600, flag: "wx" },
	);

	let acquired = false;
	let attempt = 0;
	let timedOutUnresolved = false;

	try {
		while (true) {
			try {
				fs.renameSync(tmpDir, lockDir);
				acquired = true;
				break;
			} catch (err) {
				const code = (err as NodeJS.ErrnoException).code;
				if (code !== "ENOTEMPTY" && code !== "EEXIST") {
					throw new CliError(
						EXIT_CODE.ERROR,
						"REPO_LEASE_UNREADABLE",
						`Cannot acquire repository lease lock (${code ?? "IO_ERROR"}): ${(err as Error)?.message ?? String(err)}`,
						`lock=${lockDir}`,
					);
				}
			}

			let entries: string[];
			try {
				entries = fs.readdirSync(lockDir);
			} catch (err) {
				const code = (err as NodeJS.ErrnoException).code;
				if (code === "ENOENT") {
					if (Date.now() >= deadline) break;
					attempt++;
					sleepSyncMs(Math.min(50, 5 * attempt));
					continue;
				}
				throw new CliError(
					EXIT_CODE.ERROR,
					"REPO_LEASE_UNREADABLE",
					`Cannot inspect repository lease lock (${code ?? "IO_ERROR"}): ${(err as Error)?.message ?? String(err)}`,
					`lock=${lockDir}`,
				);
			}

			if (entries.length === 0) {
				// Empty directory between stale-entry unlink and rmdir/rename; bounded retry.
				if (Date.now() >= deadline) {
					timedOutUnresolved = true;
					break;
				}
				attempt++;
				sleepSyncMs(Math.min(50, 5 * attempt));
				continue;
			}

			let anyLive = false;
			let reclaimedAny = false;
			let anyUnresolved = false;

			for (const entry of entries) {
				const entryPath = path.join(lockDir, entry);
				const res = readLockOwnerSync(entryPath);
				if (res.kind === "missing") {
					anyUnresolved = true;
					continue;
				}
				if (res.kind === "io_error") {
					throw new CliError(
						EXIT_CODE.ERROR,
						"REPO_LEASE_UNREADABLE",
						`Cannot read repository lease lock owner (${res.code ?? "IO_ERROR"}): ${res.message}`,
						`lock=${entryPath}`,
					);
				}
				if (res.kind === "ok" && isPidAlive(res.record.pid)) {
					anyLive = true;
					continue;
				}
				// Dead holder PID or verified corrupt owner file: unlink ONLY this specific unique entry.
				try {
					fs.unlinkSync(entryPath);
					reclaimedAny = true;
				} catch (err) {
					const code = (err as NodeJS.ErrnoException).code;
					if (code !== "ENOENT") {
						throw new CliError(
							EXIT_CODE.ERROR,
							"REPO_LEASE_UNREADABLE",
							`Cannot reclaim stale repository lease lock entry (${code ?? "IO_ERROR"}): ${(err as Error)?.message ?? String(err)}`,
							`lock=${entryPath}`,
						);
					}
				}
			}

			if (reclaimedAny && !anyLive) {
				// Best-effort remove empty dir; fails safely with ENOTEMPTY if a new live holder already moved in.
				try {
					fs.rmdirSync(lockDir);
				} catch (err) {
					const code = (err as NodeJS.ErrnoException).code;
					if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") {
						throw new CliError(
							EXIT_CODE.ERROR,
							"REPO_LEASE_UNREADABLE",
							`Cannot remove empty stale repository lease lock (${code ?? "IO_ERROR"}): ${(err as Error)?.message ?? String(err)}`,
							`lock=${lockDir}`,
						);
					}
				}
				if (Date.now() >= deadline) {
					timedOutUnresolved = anyUnresolved;
					break;
				}
				continue;
			}

			if (Date.now() >= deadline) {
				timedOutUnresolved = !anyLive && anyUnresolved;
				break;
			}
			attempt++;
			const delay = Math.min(50, 5 * attempt);
			sleepSyncMs(delay);
		}
	} finally {
		if (!acquired) {
			try {
				fs.rmSync(tmpDir, { recursive: true, force: true });
			} catch {
				// best effort
			}
		}
	}

	if (!acquired) {
		if (timedOutUnresolved) {
			throw new CliError(
				EXIT_CODE.ERROR,
				"REPO_LEASE_UNREADABLE",
				"Timed out waiting on persistent unresolvable repository lease lock directory",
				`lock=${lockDir}`,
			);
		}
		throw new CliError(
			EXIT_CODE.BUSY,
			"REPO_LEASE_BUSY",
			"Timed out waiting for repository lease lock held by another live process",
			`lock=${lockDir}`,
		);
	}

	try {
		return fn();
	} finally {
		try {
			fs.unlinkSync(path.join(lockDir, myOwnerFile));
		} catch {
			// best effort
		}
		try {
			fs.rmdirSync(lockDir);
		} catch {
			// best effort (fails safely with ENOTEMPTY if another holder already claimed it)
		}
	}
}

function busyLeaseError(existing: LeaseRecord, filePath: string): CliError {
	const runPart = existing.runId ? `, runId: ${existing.runId}` : "";
	const msg = `Repository lease is held by PID ${existing.pid} (mode: ${existing.mode}${runPart}, startedAt: ${existing.startedAt})`;
	const detail = `lease=${filePath} pid=${existing.pid} mode=${existing.mode} startedAt=${existing.startedAt}${existing.runId ? ` runId=${existing.runId}` : ""}`;
	return new CliError(EXIT_CODE.BUSY, "REPO_LEASE_BUSY", msg, detail);
}

function unreadableLeaseError(res: { code?: string; message: string }, filePath: string): CliError {
	return new CliError(
		EXIT_CODE.ERROR,
		"REPO_LEASE_UNREADABLE",
		`Cannot read existing repository lease (${res.code ?? "IO_ERROR"}): ${res.message}`,
		`lease=${filePath}`,
	);
}

/**
 * Strictly read-only inspection of the project-scoped CLI lease.
 * Never creates directories or modifies files.
 */
export function readRepoLease(repoRoot: string, opts?: RepoLeaseReadOptions): { lease?: LeaseRecord; stale: boolean } {
	const filePath = leaseFilePath(repoRoot, opts);
	const res = readLeaseFileSync(filePath);
	if (res.kind !== "ok") return { stale: false };
	const checkAlive = opts?.isPidAlive ?? isPidAlive;
	const alive = checkAlive(res.record.pid);
	return { lease: res.record, stale: !alive };
}

/**
 * Atomically acquire the project-scoped CLI lease.
 * Serialized cross-process via `.cli-lease.lock.d` so concurrent reclaimers can never both win.
 * Publishes `cli-lease.json` atomically (tmp + hardlink/rename) and fails closed on I/O errors.
 */
export function acquireRepoLease(opts: AcquireRepoLeaseOptions): RepoLeaseHandle {
	const resolvedRepoRoot = path.resolve(opts.repoRoot);
	const slug = repoSlug(resolvedRepoRoot);
	const root = opts.runsRoot ?? runsRoot();
	const repoDir = path.join(root, slug);
	const filePath = path.join(repoDir, LEASE_FILENAME);
	const checkAlive = opts.isPidAlive ?? isPidAlive;
	const pid = opts.pid ?? process.pid;
	const startedAt = (opts.now ? opts.now() : new Date()).toISOString();

	fs.mkdirSync(repoDir, { recursive: true, mode: 0o700 });

	let current: LeaseRecord = {
		version: 1,
		repoRoot: resolvedRepoRoot,
		repoSlug: slug,
		pid,
		startedAt,
		mode: opts.mode,
	};
	if (opts.runId !== undefined) current.runId = opts.runId;
	if (opts.activeWorktreePaths !== undefined) current.activeWorktreePaths = [...opts.activeWorktreePaths];

	const payload = `${JSON.stringify(current, null, 2)}\n`;

	withLeaseLock(repoDir, () => {
		if (createFileExclusiveAtomic(filePath, payload, 0o600)) {
			return;
		}

		const existing = readLeaseFileSync(filePath);
		if (existing.kind === "missing") {
			if (createFileExclusiveAtomic(filePath, payload, 0o600)) {
				return;
			}
			throw new CliError(
				EXIT_CODE.BUSY,
				"REPO_LEASE_BUSY",
				"Failed to acquire repository lease due to concurrent contention",
				`lease=${filePath}`,
			);
		}
		if (existing.kind === "io_error") {
			throw unreadableLeaseError(existing, filePath);
		}
		if (existing.kind === "ok" && checkAlive(existing.record.pid)) {
			throw busyLeaseError(existing.record, filePath);
		}

		// Stale (dead PID) or verified corrupt JSON: atomically replace in place under the lock.
		writeFileAtomic(filePath, payload, 0o600);
	});

	let released = false;

	return {
		get path(): string {
			return filePath;
		},
		get record(): LeaseRecord {
			return cloneLeaseRecord(current);
		},
		update(patch: Partial<Pick<LeaseRecord, "runId" | "activeWorktreePaths">>): LeaseRecord {
			if (released) {
				throw new CliError(
					EXIT_CODE.BUSY,
					"REPO_LEASE_LOST",
					"Repository lease is no longer owned by this process",
					`lease=${filePath} pid=${current.pid} startedAt=${current.startedAt}`,
				);
			}
			return withLeaseLock(repoDir, () => {
				const existing = readLeaseFileSync(filePath);
				if (existing.kind === "io_error") {
					throw unreadableLeaseError(existing, filePath);
				}
				if (
					existing.kind !== "ok" ||
					existing.record.pid !== current.pid ||
					existing.record.startedAt !== current.startedAt
				) {
					throw new CliError(
						EXIT_CODE.BUSY,
						"REPO_LEASE_LOST",
						"Repository lease is no longer owned by this process",
						`lease=${filePath} pid=${current.pid} startedAt=${current.startedAt}`,
					);
				}
				const next = cloneLeaseRecord(current);
				if ("runId" in patch) {
					if (patch.runId === undefined) {
						delete next.runId;
					} else {
						next.runId = patch.runId;
					}
				}
				if ("activeWorktreePaths" in patch) {
					if (patch.activeWorktreePaths === undefined) {
						delete next.activeWorktreePaths;
					} else {
						next.activeWorktreePaths = [...patch.activeWorktreePaths];
					}
				}
				writeFileAtomic(filePath, `${JSON.stringify(next, null, 2)}\n`, 0o600);
				current = next;
				return cloneLeaseRecord(current);
			});
		},
		release(): void {
			if (released) return;
			if (!fs.existsSync(repoDir)) {
				released = true;
				return;
			}
			try {
				withLeaseLock(repoDir, () => {
					const existing = readLeaseFileSync(filePath);
					if (
						existing.kind !== "ok" ||
						existing.record.pid !== current.pid ||
						existing.record.startedAt !== current.startedAt
					) {
						released = true;
						return;
					}
					try {
						fs.unlinkSync(filePath);
					} catch (err) {
						if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
					}
					released = true;
				});
			} catch {
				// Leave `released = false` on transient lock/IO errors so callers can retry cleanup.
			}
		},
	};
}

/**
 * Pure read-only helper designed for `PruneOptions.getActiveProtection`.
 * Protects the live lease's `runId`, `activeWorktreePaths`, and any worktree paths
 * recorded in that live run's `state.json` (including `laneStates[*].worktreePath`).
 * Returns empty sets when no lease exists or when the lease is stale.
 */
export function getCrossProcessActiveProtection(
	repoRoot: string,
	opts?: RepoLeaseReadOptions,
): { activeRunIds: Set<string>; activeWorktreePaths: Set<string> } {
	const activeRunIds = new Set<string>();
	const activeWorktreePaths = new Set<string>();

	const { lease, stale } = readRepoLease(repoRoot, opts);
	if (!lease || stale) {
		return { activeRunIds, activeWorktreePaths };
	}

	if (lease.runId) {
		activeRunIds.add(lease.runId);
	}
	if (lease.activeWorktreePaths) {
		for (const wt of lease.activeWorktreePaths) {
			if (wt) activeWorktreePaths.add(wt);
		}
	}

	if (lease.runId && isValidRunId(lease.runId)) {
		const root = opts?.runsRoot ?? runsRoot();
		const statePath = path.join(root, repoSlug(repoRoot), lease.runId, "state.json");
		try {
			const parsed = JSON.parse(fs.readFileSync(statePath, "utf8")) as unknown;
			if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
				const st = parsed as Record<string, unknown>;
				if (typeof st.worktreePath === "string" && st.worktreePath.length > 0) {
					activeWorktreePaths.add(st.worktreePath);
				}
				if (Array.isArray(st.laneStates)) {
					for (const lane of st.laneStates) {
						if (typeof lane === "object" && lane !== null && !Array.isArray(lane)) {
							const wt = (lane as Record<string, unknown>).worktreePath;
							if (typeof wt === "string" && wt.length > 0) {
								activeWorktreePaths.add(wt);
							}
						}
					}
				}
			}
		} catch {
			// Best-effort read-only enrichment; never fail or create files.
		}
	}

	return { activeRunIds, activeWorktreePaths };
}
