import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import type { LeaseManager, LockHandle, LockOwner } from "./types.ts";

export function resolveGitCommonLocksDir(repoRoot: string): string {
	// context.ts's cleanGitEnv is private (its public git helper is async).
	// Mirror that scrub for this synchronous store boundary.
	const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
	for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
		"GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_PREFIX"]) delete env[key];
	const commonDir = execFileSync("git", ["rev-parse", "--git-common-dir"], {
		cwd: repoRoot, env, encoding: "utf8", timeout: 2_500,
	}).replace(/\r?\n$/, "");
	return resolve(repoRoot, commonDir, "pi-factory-locks");
}

function errorCode(error: unknown): string | undefined {
	return (error as NodeJS.ErrnoException)?.code;
}

// Never interpret unreadable or invalid owner files as a missing owner.
function readOwner(dir: string): LockOwner | null | undefined {
	try {
		const file = join(dir, "owner.json");
		if (!lstatSync(file).isFile()) return null;
		const owner = JSON.parse(readFileSync(file, "utf8")) as Partial<LockOwner> | null;
		if (owner && Number.isSafeInteger(owner.pid) && owner.pid! > 0 && owner.pid! <= 0x7fffffff &&
			typeof owner.host === "string" && typeof owner.createdAt === "string" &&
			typeof owner.token === "string" && owner.token.length > 0 && typeof owner.name === "string") return owner as LockOwner;
	} catch (error) {
		if (errorCode(error) === "ENOENT") return undefined;
	}
	return null;
}

function deadLocalPid(pid: unknown, ownerHost: unknown, host: string): boolean {
	if (ownerHost !== host || typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
	try {
		process.kill(pid, 0);
		return false;
	} catch (error) {
		return errorCode(error) === "ESRCH";
	}
}

function reclaimable(owner: ReturnType<typeof readOwner>, host: string, mtimeMs: bigint): boolean {
	return owner === undefined ? Date.now() - Number(mtimeMs) > 30_000 : !!owner && deadLocalPid(owner.pid, owner.host, host);
}

function identity(info: BigIntStats): string {
	return `${info.dev}-${info.ino}-${info.birthtimeNs}`;
}

function claimPath(dir: string, inode: string, generation: number): string {
	return join(dir, `.reaping-${inode}-${generation}`);
}

const waitCell = new Int32Array(new SharedArrayBuffer(4));

export class FileLeaseManager implements LeaseManager {
	readonly locksDir: string;
	readonly acquireTimeoutMs: number;
	private readonly host = hostname();

	constructor(locksDir: string, options: { acquireTimeoutMs?: number } | number = {}) {
		this.locksDir = resolve(locksDir);
		this.acquireTimeoutMs = typeof options === "number" ? options : options.acquireTimeoutMs ?? 2_500;
		if (!Number.isFinite(this.acquireTimeoutMs) || this.acquireTimeoutMs < 0) throw new Error("Invalid lease acquireTimeoutMs");
	}

	private reclaim(dir: string): boolean {
		let observed: BigIntStats;
		let claim: string;
		try {
			observed = lstatSync(dir, { bigint: true });
			if (!observed.isDirectory() || !reclaimable(readOwner(dir), this.host, observed.mtimeMs)) return false;
			const inode = identity(observed);
			// Claims are inode-scoped and atomically publish the reaper's PID.
			// Skip a dead reaper without unlinking its claim, so two contenders
			// can never both consider themselves the current reaper.
			for (let generation = 0; ; generation++) {
				claim = claimPath(dir, inode, generation);
				try {
					symlinkSync(JSON.stringify({ pid: process.pid, host: this.host }), claim);
					break;
				} catch (error) {
					if (errorCode(error) !== "EEXIST") throw error;
					try {
						const prior = JSON.parse(readlinkSync(claim, "utf8"));
						if (!deadLocalPid(prior?.pid, prior?.host, this.host)) return false;
					} catch { return false; }
				}
			}
		} catch (error) {
			if (errorCode(error) === "ENOENT") return true; // release raced this check
			if (errorCode(error) === "ENOTDIR") return false;
			throw error;
		}
		let moved = false;
		let scratch: string | undefined;
		try {
			const current = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
			if (!current) return true;
			if (identity(current) !== identity(observed) || !reclaimable(readOwner(dir), this.host, observed.mtimeMs)) return false;
			scratch = mkdtempSync(join(this.locksDir, ".reaped-"));
			try {
				renameSync(dir, join(scratch, "lock"));
			} catch (error) {
				if (errorCode(error) === "ENOENT") return true;
				throw error;
			}
			moved = true;
			return true;
		} finally {
			if (!moved) rmSync(claim, { force: true });
			if (scratch) rmSync(scratch, { recursive: true, force: true });
		}
	}

	tryAcquire(name: string): LockHandle | undefined {
		if (!/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(name)) throw new Error(`Invalid lease name: ${name}`);
		const dirPath = join(this.locksDir, `${name}.lock`);
		mkdirSync(this.locksDir, { recursive: true });
		for (let attempt = 0; ; attempt++) {
			try {
				mkdirSync(dirPath, { mode: 0o700 });
				break;
			} catch (error) {
				if (errorCode(error) !== "EEXIST") throw error;
				if (attempt || !this.reclaim(dirPath)) return undefined;
			}
		}
		const observed = lstatSync(dirPath, { bigint: true, throwIfNoEntry: false });
		if (!observed?.isDirectory()) return undefined;
		const inode = identity(observed);
		const claim = claimPath(dirPath, inode, 0);
		// Synchronize initialization with reclaim even if the process was
		// suspended between mkdir and publication for longer than the grace period.
		try { symlinkSync(JSON.stringify({ pid: process.pid, host: this.host }), claim); }
		catch (error) {
			if (errorCode(error) === "EEXIST" || errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return undefined;
			throw error;
		}
		const token = randomUUID();
		const owner: LockOwner = { pid: process.pid, host: this.host, createdAt: new Date().toISOString(), token, name };
		const tmp = join(dirPath, `${token}.tmp`);
		try {
			const current = lstatSync(dirPath, { bigint: true, throwIfNoEntry: false });
			if (!current || identity(current) !== inode || readOwner(dirPath) !== undefined) return undefined;
			writeFileSync(tmp, JSON.stringify(owner), { flag: "wx", mode: 0o600 });
			linkSync(tmp, join(dirPath, "owner.json")); // atomically publish, never overwrite
		} finally {
			rmSync(tmp, { force: true });
			rmSync(claim, { force: true });
		}
		let released = false;
		return { name, token, dirPath, release: () => {
			if (released || readOwner(dirPath)?.token !== token) return;
			// Detach atomically; never expose an ownerless directory while deleting it.
			const scratch = mkdtempSync(join(this.locksDir, ".released-"));
			try {
				try {
					renameSync(dirPath, join(scratch, "lock"));
				} catch (error) {
					if (errorCode(error) !== "ENOENT") throw error;
				}
				released = true;
			} finally {
				rmSync(scratch, { recursive: true, force: true });
			}
		} };
	}

	acquire(name: string): LockHandle {
		const deadline = performance.now() + this.acquireTimeoutMs;
		for (;;) {
			const handle = this.tryAcquire(name);
			if (handle) return handle;
			const remaining = deadline - performance.now();
			if (remaining <= 0) throw new Error(`Timed out acquiring lease ${name} in ${this.locksDir} after ${this.acquireTimeoutMs}ms (lock held)`);
			Atomics.wait(waitCell, 0, 0, Math.min(20, remaining));
		}
	}
}
