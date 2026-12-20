/**
 * E5-05 durable cross-process, cross-worktree named resource slot manager.
 *
 * Arbitrates scarce shared capacities (default 1 per resource name) across independent
 * manager processes and linked worktrees of the same repository.
 *
 * Safety invariants:
 * - Short-lived `FileLeaseManager` mutexes protect only metadata transitions (never held
 *   while a child process runs).
 * - Durable `slot-<index>.json` records are NEVER auto-reclaimed on owner/manager PID death
 *   alone, age, or child PID absence.
 * - Uncertain leases and leases whose child/process-group may still be alive block release
 *   and keep capacity unavailable until explicitly reconciled by a human operator.
 * - Corrupted, unreadable, or symlinked slot files fail closed (treated as occupied/uncertain).
 *
 * Pure Node module (no Pi runtime imports).
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { homedir, hostname } from "node:os";
import path from "node:path";
import { FileLeaseManager, resolveGitCommonLocksDir } from "../locks.ts";
import { sha256Hex } from "../types.ts";
import {
	DEFAULT_RESOURCE_CAPACITY,
	MAX_RESOURCE_CAPACITY_LIMIT,
	RESOURCE_NAME_PATTERN,
	isPositiveBoundedInt,
	type AttemptSpawnState,
	type ResourceSlotLease,
	type ResourceSlotLeaseInfo,
	type ResourceSlotManager,
} from "./contracts.ts";

const VALID_SPAWN_STATES = new Set<AttemptSpawnState>(["reserved", "dispatch_possible", "child_registered"]);

const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const SLOT_FILE_PATTERN = /^slot-(\d+)\.json$/;
const MAX_PID = 0x7fffffff;
const MAX_SLOT_FILE_BYTES = 64 * 1024;
const DEFAULT_POLL_INTERVAL_MS = 25;
const MIN_POLL_INTERVAL_MS = 5;
const MAX_POLL_INTERVAL_MS = 500;
const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const METADATA_LOCK_NAME = "slot-meta";
const LOCKS_SUBDIR = ".locks";
const RECONCILE_LOG_FILE = "reconciled.jsonl";
const VALID_CONFIRMATIONS = new Set<string>(["child_exited", "never_spawned", "operator_reconciled"]);

export interface ResolveSlotsRootOptions {
	slotsRoot?: string;
	stateDir?: string;
	homeDir?: string;
	env?: NodeJS.ProcessEnv;
}

export interface FileResourceSlotManagerOptions {
	/** Absolute directory storing durable slot state (outside repository working tree). */
	slotsDir: string;
	/** Async retry cadence while `acquire` waits on contention (default 25ms, clamped to [5, 500]). */
	pollIntervalMs?: number;
	/** Timeout for short-lived metadata mutex acquisition (default 5000ms). */
	lockTimeoutMs?: number;
	/** Optional clock override for deterministic timestamps. */
	now?: () => string;
	/** Optional host identity override (defaults to `os.hostname()`). */
	host?: string;
	/** Optional owner PID override (defaults to `process.pid`). */
	ownerPid?: number;
}

export interface SlotReconciliationRecord {
	v: 1;
	kind?: "human_reconcile" | "terminal_lease_recovery";
	leaseId: string;
	repoId: string;
	resourceName: string;
	slotIndex: number;
	flowId: string;
	attemptId: string;
	ownerPid: number;
	ownerHost: string;
	spawnState?: AttemptSpawnState;
	childPid?: number;
	childPgid?: number;
	uncertain?: boolean;
	reason?: string;
	by: "human" | "system";
	note: string;
	at: string;
}

class SlotError extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(message);
		this.name = "SlotError";
		this.code = code;
	}
}

function makeAbortError(message: string): Error {
	const err = new Error(message);
	err.name = "AbortError";
	(err as NodeJS.ErrnoException).code = "ABORT_ERR";
	return err;
}

function errnoCode(error: unknown): string | undefined {
	return (error as NodeJS.ErrnoException)?.code;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidPid(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= MAX_PID;
}

function validateNonEmptyField(name: string, value: unknown): string {
	if (typeof value !== "string" || value.length === 0 || CONTROL_CHAR_PATTERN.test(value)) {
		throw new SlotError("invalid_input", `${name} must be a non-empty string without control characters`);
	}
	return value;
}

function validateResourceName(name: unknown): string {
	if (typeof name !== "string" || !RESOURCE_NAME_PATTERN.test(name)) {
		throw new SlotError("invalid_resource", `resourceName '${String(name)}' does not match ${RESOURCE_NAME_PATTERN}`);
	}
	return name;
}

function validateCapacity(capacity: unknown): number {
	const effective = capacity === undefined ? DEFAULT_RESOURCE_CAPACITY : capacity;
	if (!isPositiveBoundedInt(effective, MAX_RESOURCE_CAPACITY_LIMIT)) {
		throw new SlotError(
			"invalid_capacity",
			`resource capacity must be an integer in [1, ${MAX_RESOURCE_CAPACITY_LIMIT}]`,
		);
	}
	return effective;
}

/**
 * Resolves the default workflow slots root outside any repository working tree.
 * Mirrors `resolveSnapshotsRoot` in `bundle.ts`.
 */
export function resolveSlotsRoot(options: ResolveSlotsRootOptions = {}): string {
	if (options.slotsRoot) return path.resolve(options.slotsRoot);
	const env = options.env ?? process.env;
	if (env.PI_FACTORY_WORKFLOW_SLOTS_DIR) return path.resolve(env.PI_FACTORY_WORKFLOW_SLOTS_DIR);
	if (options.stateDir) return path.join(path.resolve(options.stateDir), "slots");
	if (env.PI_FACTORY_WORKFLOW_STATE_DIR) return path.join(path.resolve(env.PI_FACTORY_WORKFLOW_STATE_DIR), "slots");
	if (env.XDG_STATE_HOME && path.isAbsolute(env.XDG_STATE_HOME)) {
		return path.join(env.XDG_STATE_HOME, "pi-factory", "workflow-slots");
	}
	const home = options.homeDir ?? homedir();
	return path.join(home, ".local", "state", "pi-factory", "workflow-slots");
}

/**
 * Resolves the shared durable slot directory anchored to the canonical Git common directory,
 * matching `resolveGitCommonLocksDir` in `v2/locks.ts`. Linked worktrees of one repository
 * resolve to the exact same path without extra environment configuration.
 */
export function resolveRepoSlotsDir(repoRoot: string): string {
	const commonDir = path.dirname(resolveGitCommonLocksDir(repoRoot));
	let canonical = path.resolve(commonDir);
	try {
		canonical = fs.realpathSync(canonical);
	} catch {
		// Fall back to resolved path when realpath is unavailable.
	}
	return path.join(canonical, "pi-factory-workflow-slots");
}

function signalZeroStatus(targetPid: number): "alive" | "dead" | "unknown" {
	try {
		process.kill(targetPid, 0);
		return "alive";
	} catch (error) {
		const code = errnoCode(error);
		if (code === "ESRCH") return "dead";
		if (code === "EPERM") return "alive";
		return "unknown";
	}
}

export type ProcessLivenessStatus = "alive" | "dead" | "unknown";

/**
 * Probes whether a child process or its process group is alive, confirmed dead (ESRCH),
 * or unknown (remote host, EPERM, unexpected error, or no PID/PGID recorded).
 * Strictly read-only; never infers exit from missing identity.
 */
export function probeProcessOrGroupLiveness(
	pid?: number,
	pgid?: number,
	ownerHost?: string,
	currentHost: string = hostname(),
): ProcessLivenessStatus {
	if (ownerHost !== undefined && ownerHost !== currentHost) return "unknown";
	const hasPgid = isValidPid(pgid);
	const hasPid = isValidPid(pid);
	if (!hasPgid && !hasPid) return "unknown";
	let sawUnknown = false;
	if (hasPgid) {
		const grp = signalZeroStatus(-pgid);
		if (grp === "alive") return "alive";
		if (grp === "unknown") sawUnknown = true;
	}
	if (hasPid) {
		const proc = signalZeroStatus(pid);
		if (proc === "alive") return "alive";
		if (proc === "unknown") sawUnknown = true;
	}
	return sawUnknown ? "unknown" : "dead";
}

/**
 * Checks whether a child process or its process group may still be alive.
 * Fails closed (`true`) when owned by a different host, when either PID or PGID responds
 * to signal 0, on `EPERM`, or on any unexpected error. Returns `false` only when every
 * recorded local target explicitly reports `ESRCH`.
 */
export function isProcessOrGroupAlive(
	pid?: number,
	pgid?: number,
	ownerHost?: string,
	currentHost: string = hostname(),
): boolean {
	if (ownerHost !== undefined && ownerHost !== currentHost) return true;
	const hasPgid = isValidPid(pgid);
	const hasPid = isValidPid(pid);
	if (!hasPgid && !hasPid) return false;
	if (hasPgid) {
		const grp = signalZeroStatus(-pgid);
		if (grp !== "dead") return true;
	}
	if (hasPid) {
		const proc = signalZeroStatus(pid);
		if (proc !== "dead") return true;
	}
	return false;
}

function fsyncDirBestEffort(dirPath: string): void {
	let fd: number | undefined;
	try {
		fd = fs.openSync(dirPath, fs.constants.O_RDONLY);
		fs.fsyncSync(fd);
	} catch {
		// Best effort on filesystems that disallow directory fsync.
	} finally {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				// ignore
			}
		}
	}
}

function ensurePrivateDir(dirPath: string): void {
	const existing = fs.lstatSync(dirPath, { throwIfNoEntry: false });
	if (existing) {
		if (existing.isSymbolicLink()) {
			throw new SlotError("unsafe_path", `slot directory '${dirPath}' must not be a symlink`);
		}
		if (!existing.isDirectory()) {
			throw new SlotError("unsafe_path", `slot directory '${dirPath}' is not a directory`);
		}
		if ((existing.mode & 0o022) !== 0) {
			throw new SlotError("unsafe_path", `slot directory '${dirPath}' must not be group- or world-writable`);
		}
		return;
	}
	const parent = path.dirname(dirPath);
	if (parent !== dirPath && !fs.existsSync(parent)) {
		ensurePrivateDir(parent);
	}
	try {
		fs.mkdirSync(dirPath, { mode: 0o700 });
		fsyncDirBestEffort(parent);
	} catch (error) {
		if (errnoCode(error) !== "EEXIST") throw error;
		ensurePrivateDir(dirPath);
	}
}

function inspectExistingDir(dirPath: string): "missing" | "ok" {
	const st = fs.lstatSync(dirPath, { throwIfNoEntry: false });
	if (!st) return "missing";
	if (st.isSymbolicLink()) {
		throw new SlotError("unsafe_path", `slot directory '${dirPath}' must not be a symlink`);
	}
	if (!st.isDirectory()) {
		throw new SlotError("unsafe_path", `slot directory '${dirPath}' is not a directory`);
	}
	if ((st.mode & 0o022) !== 0) {
		throw new SlotError("unsafe_path", `slot directory '${dirPath}' must not be group- or world-writable`);
	}
	return "ok";
}

function writeAtomicPrivateJson(filePath: string, data: unknown): void {
	const dir = path.dirname(filePath);
	const tmp = path.join(dir, `.tmp-${process.pid}-${randomUUID()}.tmp`);
	const buf = Buffer.from(JSON.stringify(data), "utf8");
	let fd: number | undefined;
	try {
		fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
		fs.writeFileSync(fd, buf);
		fs.fsyncSync(fd);
		fs.closeSync(fd);
		fd = undefined;
		fs.renameSync(tmp, filePath);
		fsyncDirBestEffort(dir);
	} catch (error) {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				// ignore
			}
		}
		try {
			fs.rmSync(tmp, { force: true });
		} catch {
			// ignore
		}
		throw error;
	}
}

function appendAuditLine(resourceDir: string, record: SlotReconciliationRecord): void {
	const logPath = path.join(resourceDir, RECONCILE_LOG_FILE);
	const st = fs.lstatSync(logPath, { throwIfNoEntry: false });
	if (st && (st.isSymbolicLink() || !st.isFile())) {
		throw new SlotError("unsafe_path", `reconciliation log '${logPath}' must be a regular non-symlink file`);
	}
	const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW;
	const fd = fs.openSync(logPath, flags, 0o600);
	try {
		fs.writeFileSync(fd, `${JSON.stringify(record)}\n`, "utf8");
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
	fsyncDirBestEffort(resourceDir);
}

interface ParsedSlotEntry {
	slotIndex: number;
	fileName: string;
	filePath: string;
	corrupt: boolean;
	info: ResourceSlotLeaseInfo;
}

function isValidLeaseInfo(raw: unknown, expectedSlotIndex: number): raw is ResourceSlotLeaseInfo {
	if (!isPlainRecord(raw)) return false;
	if (typeof raw.leaseId !== "string" || raw.leaseId.length === 0 || CONTROL_CHAR_PATTERN.test(raw.leaseId)) return false;
	if (typeof raw.repoId !== "string" || raw.repoId.length === 0 || CONTROL_CHAR_PATTERN.test(raw.repoId)) return false;
	if (typeof raw.resourceName !== "string" || !RESOURCE_NAME_PATTERN.test(raw.resourceName)) return false;
	if (!Number.isSafeInteger(raw.slotIndex) || raw.slotIndex !== expectedSlotIndex) return false;
	if (!isPositiveBoundedInt(raw.capacity, MAX_RESOURCE_CAPACITY_LIMIT)) return false;
	if (typeof raw.flowId !== "string" || raw.flowId.length === 0 || CONTROL_CHAR_PATTERN.test(raw.flowId)) return false;
	if (typeof raw.attemptId !== "string" || raw.attemptId.length === 0 || CONTROL_CHAR_PATTERN.test(raw.attemptId)) return false;
	if (!isValidPid(raw.ownerPid)) return false;
	if (typeof raw.ownerHost !== "string" || raw.ownerHost.length === 0) return false;
	if (typeof raw.acquiredAt !== "string" || raw.acquiredAt.length === 0) return false;
	if (raw.spawnState !== undefined && (typeof raw.spawnState !== "string" || !VALID_SPAWN_STATES.has(raw.spawnState as AttemptSpawnState))) return false;
	if (raw.childPid !== undefined && !isValidPid(raw.childPid)) return false;
	if (raw.childPgid !== undefined && !isValidPid(raw.childPgid)) return false;
	if (raw.uncertain !== undefined && typeof raw.uncertain !== "boolean") return false;
	if (raw.reason !== undefined && typeof raw.reason !== "string") return false;
	return true;
}

/**
 * Classifies durable spawn provenance conservatively:
 * - Any recorded PID/PGID means `child_registered` (liveness must be verified).
 * - Explicit `reserved` without PID/PGID proves no dispatch started.
 * - `dispatch_possible`, `child_registered` without PID/PGID, or legacy missing `spawnState`
 *   all resolve to unresolved liveness (`dispatch_possible` / `unknown`).
 */
function effectiveSpawnState(info: ResourceSlotLeaseInfo): AttemptSpawnState | "unknown" {
	if (info.childPid !== undefined || info.childPgid !== undefined) {
		return "child_registered";
	}
	if (info.spawnState === "reserved") return "reserved";
	if (info.spawnState === "dispatch_possible") return "dispatch_possible";
	return "unknown";
}

function makeCorruptEntry(
	repoHash: string,
	resourceName: string,
	slotIndex: number,
	fileName: string,
	filePath: string,
	reason: string,
): ParsedSlotEntry {
	return {
		slotIndex,
		fileName,
		filePath,
		corrupt: true,
		info: {
			leaseId: `corrupt:${repoHash}:${resourceName}:${fileName}`,
			repoId: repoHash,
			resourceName,
			slotIndex,
			capacity: 1,
			flowId: "unknown",
			attemptId: "unknown",
			ownerPid: 0,
			ownerHost: "unknown",
			uncertain: true,
			reason,
			acquiredAt: "",
		},
	};
}

function readSlotEntries(resourceDir: string, repoHash: string, resourceName: string): ParsedSlotEntry[] {
	const entries: ParsedSlotEntry[] = [];
	let names: string[];
	try {
		names = fs.readdirSync(resourceDir);
	} catch (error) {
		if (errnoCode(error) === "ENOENT") return [];
		throw error;
	}
	for (const fileName of names) {
		const match = SLOT_FILE_PATTERN.exec(fileName);
		if (!match) continue;
		const slotIndex = Number(match[1]);
		if (!Number.isSafeInteger(slotIndex) || slotIndex < 0) continue;
		const filePath = path.join(resourceDir, fileName);
		let st: fs.Stats;
		try {
			st = fs.lstatSync(filePath);
		} catch (error) {
			if (errnoCode(error) === "ENOENT") continue;
			entries.push(makeCorruptEntry(repoHash, resourceName, slotIndex, fileName, filePath, `unreadable_slot_file: ${String(error)}`));
			continue;
		}
		if (st.isSymbolicLink() || !st.isFile()) {
			entries.push(makeCorruptEntry(repoHash, resourceName, slotIndex, fileName, filePath, "slot_file_not_regular_or_symlink"));
			continue;
		}
		if (st.size > MAX_SLOT_FILE_BYTES) {
			entries.push(makeCorruptEntry(repoHash, resourceName, slotIndex, fileName, filePath, "slot_file_exceeds_max_bytes"));
			continue;
		}
		let fd: number | undefined;
		try {
			fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
			const fst = fs.fstatSync(fd);
			if (!fst.isFile() || fst.size > MAX_SLOT_FILE_BYTES) {
				entries.push(makeCorruptEntry(repoHash, resourceName, slotIndex, fileName, filePath, "slot_file_invalid_after_open"));
				continue;
			}
			const raw = fs.readFileSync(fd, "utf8");
			const parsed: unknown = JSON.parse(raw);
			if (!isValidLeaseInfo(parsed, slotIndex)) {
				entries.push(makeCorruptEntry(repoHash, resourceName, slotIndex, fileName, filePath, "malformed_lease_record"));
				continue;
			}
			entries.push({
				slotIndex,
				fileName,
				filePath,
				corrupt: false,
				info: { ...parsed },
			});
		} catch (error) {
			if (errnoCode(error) === "ENOENT") continue;
			entries.push(makeCorruptEntry(repoHash, resourceName, slotIndex, fileName, filePath, `corrupt_lease_record: ${(error as Error).message}`));
		} finally {
			if (fd !== undefined) {
				try {
					fs.closeSync(fd);
				} catch {
					// ignore
				}
			}
		}
	}
	entries.sort((a, b) => a.slotIndex - b.slotIndex || a.fileName.localeCompare(b.fileName));
	return entries;
}

function cloneInfo(info: ResourceSlotLeaseInfo): ResourceSlotLeaseInfo {
	return {
		leaseId: info.leaseId,
		repoId: info.repoId,
		resourceName: info.resourceName,
		slotIndex: info.slotIndex,
		capacity: info.capacity,
		flowId: info.flowId,
		attemptId: info.attemptId,
		ownerPid: info.ownerPid,
		ownerHost: info.ownerHost,
		...(info.spawnState !== undefined ? { spawnState: info.spawnState } : {}),
		...(info.childPid !== undefined ? { childPid: info.childPid } : {}),
		...(info.childPgid !== undefined ? { childPgid: info.childPgid } : {}),
		...(info.uncertain !== undefined ? { uncertain: info.uncertain } : {}),
		...(info.reason !== undefined ? { reason: info.reason } : {}),
		acquiredAt: info.acquiredAt,
	};
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.reject(makeAbortError("aborted while waiting for resource slot"));
	return new Promise((resolvePromise, rejectPromise) => {
		const timer = setTimeout(() => {
			if (signal) signal.removeEventListener("abort", onAbort);
			resolvePromise();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			rejectPromise(makeAbortError("aborted while waiting for resource slot"));
		};
		if (signal) signal.addEventListener("abort", onAbort, { once: true });
	});
}

export class FileResourceSlotManager implements ResourceSlotManager {
	readonly slotsDir: string;
	private readonly pollIntervalMs: number;
	private readonly lockTimeoutMs: number;
	private readonly now: () => string;
	private readonly host: string;
	private readonly ownerPid: number;

	constructor(options: FileResourceSlotManagerOptions | string) {
		const opts: FileResourceSlotManagerOptions = typeof options === "string" ? { slotsDir: options } : options;
		if (typeof opts.slotsDir !== "string" || opts.slotsDir.length === 0 || opts.slotsDir.includes("\0") || !path.isAbsolute(opts.slotsDir)) {
			throw new SlotError("unsafe_path", "slotsDir must be an absolute non-empty path without NUL bytes");
		}
		this.slotsDir = path.resolve(opts.slotsDir);
		const rawPoll = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
		this.pollIntervalMs = Number.isFinite(rawPoll)
			? Math.min(MAX_POLL_INTERVAL_MS, Math.max(MIN_POLL_INTERVAL_MS, Math.floor(rawPoll)))
			: DEFAULT_POLL_INTERVAL_MS;
		const rawLockTimeout = opts.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
		if (!Number.isFinite(rawLockTimeout) || rawLockTimeout < 0) {
			throw new SlotError("invalid_input", "lockTimeoutMs must be a non-negative finite number");
		}
		this.lockTimeoutMs = rawLockTimeout;
		this.now = opts.now ?? (() => new Date().toISOString());
		this.host = opts.host ?? hostname();
		this.ownerPid = opts.ownerPid ?? process.pid;
		if (!isValidPid(this.ownerPid)) {
			throw new SlotError("invalid_input", `invalid ownerPid: ${String(this.ownerPid)}`);
		}
	}

	private repoDir(repoId: string): { repoHash: string; dirPath: string } {
		validateNonEmptyField("repoId", repoId);
		const repoHash = sha256Hex(repoId);
		return { repoHash, dirPath: path.join(this.slotsDir, repoHash) };
	}

	private resourceDir(repoId: string, resourceName: string): { repoHash: string; dirPath: string } {
		validateResourceName(resourceName);
		const repo = this.repoDir(repoId);
		return { repoHash: repo.repoHash, dirPath: path.join(repo.dirPath, resourceName) };
	}

	private withResourceLock<T>(resourceDir: string, createDirs: boolean, fn: () => T): T {
		if (createDirs) {
			ensurePrivateDir(this.slotsDir);
			ensurePrivateDir(path.dirname(resourceDir));
			ensurePrivateDir(resourceDir);
		} else {
			if (inspectExistingDir(this.slotsDir) === "missing") {
				return fn();
			}
			if (inspectExistingDir(path.dirname(resourceDir)) === "missing") {
				return fn();
			}
			if (inspectExistingDir(resourceDir) === "missing") {
				return fn();
			}
		}
		const locksDir = path.join(resourceDir, LOCKS_SUBDIR);
		if (createDirs) ensurePrivateDir(locksDir);
		else if (inspectExistingDir(locksDir) === "missing") ensurePrivateDir(locksDir);
		const locks = new FileLeaseManager(locksDir, { acquireTimeoutMs: this.lockTimeoutMs });
		const handle = locks.acquire(METADATA_LOCK_NAME);
		try {
			return fn();
		} finally {
			handle.release();
		}
	}

	private createLeaseHandle(
		initial: ResourceSlotLeaseInfo,
		repoHash: string,
		resourceDir: string,
		filePath: string,
	): ResourceSlotLease {
		const self = this;
		let released = false;

		const lease: ResourceSlotLease = {
			...cloneInfo(initial),

			async markDispatchPossible(): Promise<void> {
				if (released) {
					throw new SlotError("lease_released", `cannot markDispatchPossible on released lease '${lease.leaseId}'`);
				}
				self.withResourceLock(resourceDir, false, () => {
					const entries = readSlotEntries(resourceDir, repoHash, lease.resourceName);
					const current = entries.find((e) => !e.corrupt && e.filePath === filePath && e.info.leaseId === lease.leaseId);
					if (!current) {
						throw new SlotError("lease_lost", `lease '${lease.leaseId}' is no longer active`);
					}
					if (
						current.info.spawnState === "child_registered" ||
						current.info.childPid !== undefined ||
						current.info.childPgid !== undefined
					) {
						lease.spawnState = "child_registered";
						return;
					}
					if (current.info.spawnState === "dispatch_possible") {
						lease.spawnState = "dispatch_possible";
						return;
					}
					const updated: ResourceSlotLeaseInfo = {
						...cloneInfo(current.info),
						spawnState: "dispatch_possible",
					};
					writeAtomicPrivateJson(filePath, updated);
					lease.spawnState = "dispatch_possible";
				});
			},

			async markChild(pid: number, pgid?: number): Promise<void> {
				if (!isValidPid(pid)) {
					throw new SlotError("invalid_pid", `child pid must be an integer in [1, ${MAX_PID}]`);
				}
				const effectivePgid = pgid === undefined ? pid : pgid;
				if (!isValidPid(effectivePgid)) {
					throw new SlotError("invalid_pid", `child pgid must be an integer in [1, ${MAX_PID}]`);
				}
				if (released) {
					throw new SlotError("lease_released", `cannot markChild on released lease '${lease.leaseId}'`);
				}
				self.withResourceLock(resourceDir, false, () => {
					const entries = readSlotEntries(resourceDir, repoHash, lease.resourceName);
					const current = entries.find((e) => !e.corrupt && e.filePath === filePath && e.info.leaseId === lease.leaseId);
					if (!current) {
						throw new SlotError("lease_lost", `lease '${lease.leaseId}' is no longer active`);
					}
					const updated: ResourceSlotLeaseInfo = {
						...cloneInfo(current.info),
						spawnState: "child_registered",
						childPid: pid,
						childPgid: effectivePgid,
					};
					writeAtomicPrivateJson(filePath, updated);
					lease.spawnState = "child_registered";
					lease.childPid = pid;
					lease.childPgid = effectivePgid;
				});
			},

			async markUncertain(reason: string): Promise<void> {
				const cleanReason = validateNonEmptyField("reason", reason);
				if (released) {
					throw new SlotError("lease_released", `cannot markUncertain on released lease '${lease.leaseId}'`);
				}
				self.withResourceLock(resourceDir, false, () => {
					const entries = readSlotEntries(resourceDir, repoHash, lease.resourceName);
					const current = entries.find((e) => !e.corrupt && e.filePath === filePath && e.info.leaseId === lease.leaseId);
					if (!current) {
						throw new SlotError("lease_lost", `lease '${lease.leaseId}' is no longer active`);
					}
					const updated: ResourceSlotLeaseInfo = {
						...cloneInfo(current.info),
						uncertain: true,
						reason: cleanReason,
					};
					writeAtomicPrivateJson(filePath, updated);
					lease.uncertain = true;
					lease.reason = cleanReason;
				});
			},

			async release(confirmation: "child_exited" | "never_spawned" | "operator_reconciled"): Promise<void> {
				if (!VALID_CONFIRMATIONS.has(confirmation)) {
					throw new SlotError("invalid_confirmation", `invalid release confirmation '${String(confirmation)}'`);
				}
				if (released) return;
				self.withResourceLock(resourceDir, false, () => {
					const entries = readSlotEntries(resourceDir, repoHash, initial.resourceName);
					const current = entries.find((e) => !e.corrupt && e.filePath === filePath && e.info.leaseId === initial.leaseId);
					if (!current) {
						// Already removed or replaced by a different lease: never touch another holder's file.
						released = true;
						return;
					}
					if (current.info.ownerHost !== self.host) {
						throw new SlotError(
							"child_still_alive",
							`cannot release lease '${current.info.leaseId}' owned by remote host '${current.info.ownerHost}'`,
						);
					}
					if (current.info.uncertain === true && confirmation !== "operator_reconciled") {
						throw new SlotError(
							"lease_uncertain",
							`cannot release uncertain lease '${current.info.leaseId}' with confirmation '${confirmation}'; explicit human reconciliation required`,
						);
					}
					const spawnState = effectiveSpawnState(current.info);
					if (confirmation === "never_spawned") {
						if (spawnState === "child_registered") {
							throw new SlotError(
								"child_registered",
								`cannot release lease '${current.info.leaseId}' with confirmation 'never_spawned': child ${current.info.childPid ?? "?"} (pgid ${current.info.childPgid ?? "?"}) was already registered`,
							);
						}
						if (spawnState !== "reserved") {
							throw new SlotError(
								"child_liveness_unknown",
								`cannot release lease '${current.info.leaseId}' with confirmation 'never_spawned': spawnState '${spawnState}' cannot prove no child was spawned`,
							);
						}
					} else if (confirmation === "child_exited") {
						if (spawnState === "reserved") {
							throw new SlotError(
								"child_not_registered",
								`cannot release lease '${current.info.leaseId}' with confirmation 'child_exited': lease is still reserved without a registered child`,
							);
						}
						if (spawnState !== "child_registered") {
							throw new SlotError(
								"child_liveness_unknown",
								`cannot release lease '${current.info.leaseId}' with confirmation 'child_exited': spawnState '${spawnState}' has no recorded child identity`,
							);
						}
						if (isProcessOrGroupAlive(current.info.childPid, current.info.childPgid, current.info.ownerHost, self.host)) {
							throw new SlotError(
								"child_still_alive",
								`cannot release lease '${current.info.leaseId}' with confirmation 'child_exited': child ${current.info.childPid ?? "?"} (pgid ${current.info.childPgid ?? "?"}) may still be alive`,
							);
						}
					} else if (confirmation === "operator_reconciled") {
						if (spawnState === "child_registered") {
							if (isProcessOrGroupAlive(current.info.childPid, current.info.childPgid, current.info.ownerHost, self.host)) {
								throw new SlotError(
									"child_still_alive",
									`cannot release lease '${current.info.leaseId}' with confirmation 'operator_reconciled': child ${current.info.childPid ?? "?"} (pgid ${current.info.childPgid ?? "?"}) may still be alive`,
								);
							}
						} else if (spawnState !== "reserved") {
							throw new SlotError(
								"child_liveness_unknown",
								`cannot release lease '${current.info.leaseId}' with confirmation 'operator_reconciled': spawnState '${spawnState}' has unresolved child liveness`,
							);
						}
					}
					try {
						fs.unlinkSync(filePath);
					} catch (error) {
						if (errnoCode(error) !== "ENOENT") throw error;
					}
					fsyncDirBestEffort(resourceDir);
					released = true;
				});
			},
		};

		return lease;
	}

	private tryAcquireInternal(
		input: {
			repoId: string;
			resourceName: string;
			capacity: number;
			flowId: string;
			attemptId: string;
		},
		signal?: AbortSignal,
	): ResourceSlotLease | undefined {
		const repoId = validateNonEmptyField("repoId", input.repoId);
		const resourceName = validateResourceName(input.resourceName);
		const requestedCapacity = validateCapacity(input.capacity);
		const flowId = validateNonEmptyField("flowId", input.flowId);
		const attemptId = validateNonEmptyField("attemptId", input.attemptId);

		const { repoHash, dirPath: resourceDir } = this.resourceDir(repoId, resourceName);

		return this.withResourceLock(resourceDir, true, () => {
			if (signal?.aborted) {
				throw makeAbortError("aborted before committing resource slot lease");
			}
			const existing = readSlotEntries(resourceDir, repoHash, resourceName);
			for (const entry of existing) {
				if (!entry.corrupt && entry.info.flowId === flowId && entry.info.attemptId === attemptId) {
					throw new SlotError(
						"duplicate_lease",
						`duplicate lease request for flow '${flowId}' attempt '${attemptId}' on resource '${resourceName}'`,
					);
				}
			}

			// Fail closed: effective capacity cannot exceed the strictest active lease's capacity.
			let effectiveCapacity = requestedCapacity;
			for (const entry of existing) {
				effectiveCapacity = Math.min(effectiveCapacity, entry.info.capacity);
			}
			if (existing.length >= effectiveCapacity) {
				return undefined;
			}

			const usedIndices = new Set(existing.map((e) => e.slotIndex));
			let slotIndex = -1;
			for (let i = 0; i < effectiveCapacity; i++) {
				if (!usedIndices.has(i)) {
					slotIndex = i;
					break;
				}
			}
			if (slotIndex < 0) return undefined;

			const filePath = path.join(resourceDir, `slot-${slotIndex}.json`);
			const info: ResourceSlotLeaseInfo = {
				leaseId: `lease-${randomUUID()}`,
				repoId,
				resourceName,
				slotIndex,
				capacity: requestedCapacity,
				flowId,
				attemptId,
				ownerPid: this.ownerPid,
				ownerHost: this.host,
				spawnState: "reserved",
				acquiredAt: this.now(),
			};
			writeAtomicPrivateJson(filePath, info);
			return this.createLeaseHandle(info, repoHash, resourceDir, filePath);
		});
	}

	async tryAcquire(input: {
		repoId: string;
		resourceName: string;
		capacity: number;
		flowId: string;
		attemptId: string;
	}): Promise<ResourceSlotLease | undefined> {
		return this.tryAcquireInternal(input);
	}

	async acquire(input: {
		repoId: string;
		resourceName: string;
		capacity: number;
		flowId: string;
		attemptId: string;
		signal?: AbortSignal;
	}): Promise<ResourceSlotLease> {
		// Validate inputs up front even if signal is already aborted? Check abort first so
		// cancellation short-circuits promptly without touching disk.
		if (input.signal?.aborted) {
			throw makeAbortError("aborted before acquiring resource slot");
		}
		for (;;) {
			const lease = this.tryAcquireInternal(input, input.signal);
			if (lease) return lease;
			await sleepAbortable(this.pollIntervalMs, input.signal);
		}
	}

	async listLeases(repoId: string, resourceName?: string): Promise<ResourceSlotLeaseInfo[]> {
		const { repoHash, dirPath: repoDirPath } = this.repoDir(repoId);
		if (resourceName !== undefined) validateResourceName(resourceName);

		if (inspectExistingDir(this.slotsDir) === "missing") return [];
		if (inspectExistingDir(repoDirPath) === "missing") return [];

		let resourceNames: string[];
		if (resourceName !== undefined) {
			resourceNames = [resourceName];
		} else {
			resourceNames = [];
			for (const entry of fs.readdirSync(repoDirPath, { withFileTypes: true })) {
				if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
				if (!RESOURCE_NAME_PATTERN.test(entry.name)) continue;
				resourceNames.push(entry.name);
			}
		}

		const out: ResourceSlotLeaseInfo[] = [];
		for (const name of resourceNames.sort()) {
			const resDir = path.join(repoDirPath, name);
			if (inspectExistingDir(resDir) === "missing") continue;
			const entries = readSlotEntries(resDir, repoHash, name);
			for (const entry of entries) {
				out.push(cloneInfo(entry.info));
			}
		}
		out.sort(
			(a, b) =>
				a.resourceName.localeCompare(b.resourceName) ||
				a.slotIndex - b.slotIndex ||
				a.acquiredAt.localeCompare(b.acquiredAt),
		);
		return out;
	}

	async reconcileLease(input: {
		leaseId: string;
		by: "human";
		note: string;
		at: string;
		expectedRepoId?: string;
		expectedFlowId?: string;
		expectedAttemptId?: string;
	}): Promise<boolean> {
		if (input.by !== "human") {
			throw new SlotError("reconciliation_unauthorized", "lease reconciliation must be performed by 'human'");
		}
		const leaseId = validateNonEmptyField("leaseId", input.leaseId);
		if (typeof input.note !== "string" || input.note.trim().length === 0) {
			throw new SlotError("invalid_reconciliation", "reconciliation note must be non-empty");
		}
		const at = validateNonEmptyField("at", input.at);
		const expectedRepoId = input.expectedRepoId !== undefined ? validateNonEmptyField("expectedRepoId", input.expectedRepoId) : undefined;
		const expectedFlowId = input.expectedFlowId !== undefined ? validateNonEmptyField("expectedFlowId", input.expectedFlowId) : undefined;
		const expectedAttemptId = input.expectedAttemptId !== undefined ? validateNonEmptyField("expectedAttemptId", input.expectedAttemptId) : undefined;
		const onlyRepoHash = expectedRepoId !== undefined ? sha256Hex(expectedRepoId) : undefined;

		if (inspectExistingDir(this.slotsDir) === "missing") return false;

		for (const repoEntry of fs.readdirSync(this.slotsDir, { withFileTypes: true })) {
			if (repoEntry.isSymbolicLink() || !repoEntry.isDirectory()) continue;
			const repoHash = repoEntry.name;
			if (onlyRepoHash !== undefined && repoHash !== onlyRepoHash) continue;
			const repoDirPath = path.join(this.slotsDir, repoHash);
			if (inspectExistingDir(repoDirPath) === "missing") continue;

			for (const resEntry of fs.readdirSync(repoDirPath, { withFileTypes: true })) {
				if (resEntry.isSymbolicLink() || !resEntry.isDirectory()) continue;
				if (!RESOURCE_NAME_PATTERN.test(resEntry.name)) continue;
				const resourceName = resEntry.name;
				const resourceDir = path.join(repoDirPath, resourceName);

				const matched = this.withResourceLock(resourceDir, false, () => {
					const entries = readSlotEntries(resourceDir, repoHash, resourceName);
					const target = entries.find((e) => e.info.leaseId === leaseId);
					if (!target) return false;
					if (target.corrupt) {
						throw new SlotError(
							"child_liveness_unknown",
							`cannot reconcile corrupt slot lease '${target.info.leaseId}': liveness is unknown`,
						);
					}
					if (
						(expectedRepoId !== undefined && target.info.repoId !== expectedRepoId) ||
						(expectedFlowId !== undefined && target.info.flowId !== expectedFlowId) ||
						(expectedAttemptId !== undefined && target.info.attemptId !== expectedAttemptId)
					) {
						throw new SlotError(
							"identity_mismatch",
							`lease '${target.info.leaseId}' does not match expected identity`,
						);
					}
					if (target.info.ownerHost !== this.host) {
						throw new SlotError(
							"child_still_alive",
							`cannot reconcile lease '${target.info.leaseId}' owned by remote host '${target.info.ownerHost}'`,
						);
					}
					const spawnState = effectiveSpawnState(target.info);
					if (spawnState === "child_registered") {
						if (isProcessOrGroupAlive(target.info.childPid, target.info.childPgid, target.info.ownerHost, this.host)) {
							throw new SlotError(
								"child_still_alive",
								`cannot reconcile lease '${target.info.leaseId}': child ${target.info.childPid ?? "?"} (pgid ${target.info.childPgid ?? "?"}) may still be alive`,
							);
						}
					} else if (spawnState !== "reserved") {
						throw new SlotError(
							"child_liveness_unknown",
							`cannot reconcile lease '${target.info.leaseId}': spawnState '${spawnState}' has unresolved child liveness`,
						);
					}
					const audit: SlotReconciliationRecord = {
						v: 1,
						kind: "human_reconcile",
						leaseId: target.info.leaseId,
						repoId: target.info.repoId,
						resourceName: target.info.resourceName,
						slotIndex: target.info.slotIndex,
						flowId: target.info.flowId,
						attemptId: target.info.attemptId,
						ownerPid: target.info.ownerPid,
						ownerHost: target.info.ownerHost,
						...(target.info.spawnState !== undefined ? { spawnState: target.info.spawnState } : {}),
						...(target.info.childPid !== undefined ? { childPid: target.info.childPid } : {}),
						...(target.info.childPgid !== undefined ? { childPgid: target.info.childPgid } : {}),
						...(target.info.uncertain !== undefined ? { uncertain: target.info.uncertain } : {}),
						...(target.info.reason !== undefined ? { reason: target.info.reason } : {}),
						by: "human",
						note: input.note,
						at,
					};
					appendAuditLine(resourceDir, audit);
					try {
						fs.unlinkSync(target.filePath);
					} catch (error) {
						if (errnoCode(error) !== "ENOENT") throw error;
					}
					fsyncDirBestEffort(resourceDir);
					return true;
				});
				if (matched) return true;
			}
		}
		return false;
	}

	async releaseExitedLease(input: {
		leaseId: string;
		expectedRepoId: string;
		expectedFlowId: string;
		expectedAttemptId: string;
		expectedResourceName?: string;
		note: string;
		at: string;
	}): Promise<boolean> {
		const leaseId = validateNonEmptyField("leaseId", input.leaseId);
		const expectedRepoId = validateNonEmptyField("expectedRepoId", input.expectedRepoId);
		const expectedFlowId = validateNonEmptyField("expectedFlowId", input.expectedFlowId);
		const expectedAttemptId = validateNonEmptyField("expectedAttemptId", input.expectedAttemptId);
		const expectedResourceName =
			input.expectedResourceName !== undefined ? validateResourceName(input.expectedResourceName) : undefined;
		if (typeof input.note !== "string" || input.note.trim().length === 0) {
			throw new SlotError("invalid_reconciliation", "recovery note must be non-empty");
		}
		const at = validateNonEmptyField("at", input.at);

		const { repoHash, dirPath: repoDirPath } = this.repoDir(expectedRepoId);
		if (inspectExistingDir(this.slotsDir) === "missing") return false;
		if (inspectExistingDir(repoDirPath) === "missing") return false;

		const resourceNames: string[] = [];
		if (expectedResourceName !== undefined) {
			resourceNames.push(expectedResourceName);
		} else {
			for (const resEntry of fs.readdirSync(repoDirPath, { withFileTypes: true })) {
				if (resEntry.isSymbolicLink() || !resEntry.isDirectory()) continue;
				if (!RESOURCE_NAME_PATTERN.test(resEntry.name)) continue;
				resourceNames.push(resEntry.name);
			}
		}

		for (const resourceName of resourceNames.sort()) {
			const resourceDir = path.join(repoDirPath, resourceName);
			if (inspectExistingDir(resourceDir) === "missing") continue;
			const matched = this.withResourceLock(resourceDir, false, () => {
				const entries = readSlotEntries(resourceDir, repoHash, resourceName);
				const target = entries.find((e) => e.info.leaseId === leaseId);
				if (!target) return false;
				if (target.corrupt) {
					throw new SlotError(
						"child_liveness_unknown",
						`cannot recover corrupt slot lease '${target.info.leaseId}': liveness is unknown`,
					);
				}
				if (
					target.info.repoId !== expectedRepoId ||
					target.info.flowId !== expectedFlowId ||
					target.info.attemptId !== expectedAttemptId ||
					(expectedResourceName !== undefined && target.info.resourceName !== expectedResourceName)
				) {
					throw new SlotError(
						"identity_mismatch",
						`lease '${target.info.leaseId}' does not match expected terminal attempt identity`,
					);
				}
				if (target.info.uncertain === true) {
					throw new SlotError(
						"lease_uncertain",
						`cannot automatically recover uncertain lease '${target.info.leaseId}'; explicit human reconciliation required`,
					);
				}
				if (target.info.ownerHost !== this.host) {
					throw new SlotError(
						"child_still_alive",
						`cannot automatically recover lease '${target.info.leaseId}' owned by remote host '${target.info.ownerHost}'`,
					);
				}
				const spawnState = effectiveSpawnState(target.info);
				if (spawnState !== "child_registered") {
					throw new SlotError(
						"child_liveness_unknown",
						`cannot automatically recover lease '${target.info.leaseId}': spawnState '${spawnState}' has no confirmed child exit`,
					);
				}
				if (isProcessOrGroupAlive(target.info.childPid, target.info.childPgid, target.info.ownerHost, this.host)) {
					throw new SlotError(
						"child_still_alive",
						`cannot automatically recover lease '${target.info.leaseId}': child ${target.info.childPid ?? "?"} (pgid ${target.info.childPgid ?? "?"}) may still be alive`,
					);
				}
				const audit: SlotReconciliationRecord = {
					v: 1,
					kind: "terminal_lease_recovery",
					leaseId: target.info.leaseId,
					repoId: target.info.repoId,
					resourceName: target.info.resourceName,
					slotIndex: target.info.slotIndex,
					flowId: target.info.flowId,
					attemptId: target.info.attemptId,
					ownerPid: target.info.ownerPid,
					ownerHost: target.info.ownerHost,
					...(target.info.spawnState !== undefined ? { spawnState: target.info.spawnState } : {}),
					...(target.info.childPid !== undefined ? { childPid: target.info.childPid } : {}),
					...(target.info.childPgid !== undefined ? { childPgid: target.info.childPgid } : {}),
					...(target.info.uncertain !== undefined ? { uncertain: target.info.uncertain } : {}),
					...(target.info.reason !== undefined ? { reason: target.info.reason } : {}),
					by: "system",
					note: input.note,
					at,
				};
				appendAuditLine(resourceDir, audit);
				try {
					fs.unlinkSync(target.filePath);
				} catch (error) {
					if (errnoCode(error) !== "ENOENT") throw error;
				}
				fsyncDirBestEffort(resourceDir);
				return true;
			});
			if (matched) return true;
		}
		return false;
	}
}

export function createFileResourceSlotManager(
	options: FileResourceSlotManagerOptions | string,
): FileResourceSlotManager {
	return new FileResourceSlotManager(options);
}
