/**
 * E5-07 pure Node workflow manager integrating E5-02..E5-06 for artifact-only
 * `read_research` workflows.
 *
 * Responsibilities:
 * - Preview committed snapshot bundles with trusted local policy and pinned agent roles.
 * - Re-verify all reachable spec approvals (`store.isSpecApproved`), outside-repo human
 *   receipts, live policy hash, and snapshot integrity before launch or resume.
 * - Persist private owner-only state (`0o700` dirs, `0o600` files) outside the checkout,
 *   linked worktrees, and Git metadata, keeping artifact roots and scheduler-created
 *   attempt paths as disjoint siblings.
 * - Coordinate same-flow exclusivity across processes via `FileLeaseManager` without
 *   blocking distinct flows, and share named resource slots across linked worktrees.
 * - Support cross-process cancellation from a second controller and explicit human
 *   reconciliation of uncertain attempts (including orphaned slot leases matched by
 *   `(flowId, attemptId)` when a crash occurred before `resourceLeaseId` persistence).
 *
 * Zero Pi runtime imports, zero target refs, zero checkout writes, no unattended approval,
 * no untrusted runner overrides, and no production bypass flags.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { homedir, hostname } from "node:os";
import path from "node:path";

import { specSha256 } from "../graph/executor.ts";
import { FileLeaseManager, resolveGitCommonLocksDir } from "../locks.ts";
import { openPresetStore } from "../presets/index.ts";
import {
	canonicalJson,
	type ArtifactFormat,
	type ArtifactHandle,
	type ArtifactKind,
	type AttemptRecord,
	type AttemptSpawnState,
	type FlowCheckpoint,
	type FlowStatus,
	type GraphValidationIssue,
	type ProjectStore,
	type SubGraphSpec,
	type WorkflowCancellationReason,
	type WorkflowCancellationState,
	type WorkflowSpec,
} from "../types.ts";
import { createAgentAdapterRunner } from "./agent.ts";
import {
	createFileArtifactStore,
	isValidArtifactKind,
	readBoundedExternalFile,
	validateArtifactPayload,
	type FileArtifactStore,
} from "./artifacts.ts";
import {
	CheckpointAttemptLedger,
	isOpenAttemptStatus,
	reconcileAttempt,
	validateAttemptRecord,
} from "./attempts.ts";
import { BundleError, buildExecutionBundle, resolveRepoId, resolveSnapshotsRoot } from "./bundle.ts";
import { createCommandAdapterRunner } from "./command.ts";
import {
	MAX_ARTIFACT_BYTES_LIMIT,
	MAX_CONCURRENCY_LIMIT,
	isPositiveBoundedInt,
	type BundleAdapterSummary,
	type BundleSpecEntry,
	type ExecutionBundle,
	type ExecutionBundleManifest,
	type ReconciliationAction,
	type ResourceSlotLeaseInfo,
	type TrustVerificationResult,
	type WorkflowCancellationHandle,
	type WorkflowLocalPolicy,
} from "./contracts.ts";
import { PolicyError, isPathInside, loadLocalPolicy, realpathBestEffort, resolvePolicyPath } from "./policy.ts";
import {
	WorkflowScheduler,
	checkBoundCheckpointCompatibility,
	computeInputHashes,
	createCancellationHandle,
	createWorkflowCheckpoint,
} from "./scheduler.ts";
import {
	createFileResourceSlotManager,
	isProcessOrGroupAlive,
	probeProcessOrGroupLiveness,
	resolveSlotsRoot,
} from "./slots.ts";
import { resolveReceiptsDir, createTrustStore, verifyBundleAuthorization } from "./trust.ts";

const SAFE_FLOW_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_SPEC_ID_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;
const HEX64_PATTERN = /^[a-f0-9]{64}$/;
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const CANCEL_POLL_INTERVAL_MS = 50;
const CHECKPOINT_FILE_NAME = "checkpoint.json";
const CANCEL_FILE_NAME = "cancel.json";
const ARTIFACTS_DIR_NAME = "artifacts";

const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0;
const OPEN_READ_FLAGS = fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK;
const OPEN_WRITE_NEW_FLAGS = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW;

const VALID_CANCEL_REASONS = new Set<WorkflowCancellationReason>(["operator_cancelled", "timeout", "upstream_failure", "shutdown"]);
const VALID_RECONCILE_ACTIONS = new Set<ReconciliationAction>(["mark_failed_safe_to_retry", "mark_aborted_safe", "keep_blocked"]);

class IncompleteCompletedFlowError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "IncompleteCompletedFlowError";
	}
}

export class WorkflowManagerError extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(message);
		this.name = "WorkflowManagerError";
		this.code = code;
	}
}

export interface WorkflowLocationOptions {
	/** Optional private state directory outside the repository (holds flows, locks, bundles, receipts, slots). */
	stateDir?: string;
	/** Optional override for immutable bundle snapshots directory. */
	snapshotsRoot?: string;
	/** Optional override for outside-repo human approval receipts directory. */
	receiptsDir?: string;
	/** Optional override for shared resource slots directory. */
	slotsRoot?: string;
	/** Optional override for trusted local policy JSON path (must reside outside repository). */
	policyPath?: string;
	/** Optional isolated HOME directory override. */
	homeDir?: string;
	/** Optional environment source (read-only; never mutates `process.env`). */
	env?: NodeJS.ProcessEnv;
}

export interface WorkflowManagerOptions extends WorkflowLocationOptions {
	/** Optional already-open project store used strictly read-only for `isSpecApproved` checks. */
	store?: Pick<ProjectStore, "isSpecApproved">;
	/** Optional clock override returning ISO timestamps. */
	now?: () => string;
}

export interface WorkflowManagerPaths {
	stateDir: string;
	snapshotsRoot: string;
	receiptsDir: string;
	slotsDir: string;
	flowsRoot: string;
	locksRoot: string;
	repoFlowsDir: string;
	repoLocksDir: string;
	policyPath: string;
}

export interface WorkflowFlowPaths {
	flowDir: string;
	artifactsDir: string;
	checkpointPath: string;
	cancelPath: string;
}

export interface WorkflowPreviewInput {
	workflowId: string;
	rev?: string;
	declaredFiles?: readonly string[];
}

export interface WorkflowPreview {
	repoId: string;
	repoRoot: string;
	workflowId: string;
	commitSha: string;
	policyPath: string;
	policySha256: string;
	manifest: ExecutionBundleManifest;
	bundle: ExecutionBundle;
	/** Snapshot of current approval status (informational only; re-checked before launch/resume). */
	authorization: TrustVerificationResult;
	effectiveLimits: ExecutionBundleManifest["effectiveLimits"];
	requiredSpecApprovals: readonly BundleSpecEntry[];
	adapters: readonly BundleAdapterSummary[];
	pinnedAgentBinaries: Readonly<Record<string, string>>;
}

export interface WorkflowRunInput {
	flowId?: string;
	workflowId: string;
	rev?: string;
	/** Pre-published flow-bound artifact handles keyed by declared workflow input port. */
	inputs?: Readonly<Record<string, ArtifactHandle>>;
	/**
	 * Bounded local input files keyed by declared workflow input port (for `--input port=file`).
	 * Safely read and published as private flow-bound copies only AFTER authorization.
	 * Must not overlap ports supplied in `inputs`. Raw source paths are never persisted.
	 */
	inputFiles?: Readonly<Record<string, string>>;
	/** Optional preview-bound SHA-256 guards; mismatch rejects with zero launches. */
	expectedBundleSha256?: string;
	expectedPolicySha256?: string;
	maxConcurrency?: number;
	declaredFiles?: readonly string[];
}

export interface WorkflowResumeInput {
	flowId: string;
	workflowId?: string;
	rev?: string;
	/** Optional caller-supplied handles; must match persisted handles when present (required for legacy input checkpoints). */
	inputs?: Readonly<Record<string, ArtifactHandle>>;
	/** Optional caller-supplied input files validated against persisted input handles on resume (never republishes or mutates). */
	inputFiles?: Readonly<Record<string, string>>;
	expectedBundleSha256?: string;
	expectedPolicySha256?: string;
	maxConcurrency?: number;
	declaredFiles?: readonly string[];
}

export interface WorkflowRunResult {
	flowId: string;
	repoId: string;
	workflowId: string;
	commitSha: string;
	bundleSha256: string;
	policySha256: string;
	receiptDigest: string;
	status: FlowStatus;
	checkpoint: FlowCheckpoint;
	outputs: Record<string, ArtifactHandle>;
	issues: GraphValidationIssue[];
	error?: string;
	artifactsDir: string;
	checkpointPath: string;
}

export type WorkflowEffectiveStatus =
	| "pending"
	| "running"
	| "orphaned"
	| "ownership_unknown"
	| "needs_you"
	| "cancelling"
	| "paused"
	| "completed_verified"
	| "completed_unverified"
	| "completed_corrupt"
	| "failed"
	| "aborted";

export type WorkflowChildLiveness = "alive" | "exited" | "never_spawned" | "unresolved" | "unknown";

export interface WorkflowOwnershipStatus {
	state: "none" | "live" | "orphaned" | "unknown";
	lockPath: string;
	isCurrentProcess: boolean;
	pid?: number;
	host?: string;
	createdAt?: string;
	reason?: string;
}

export interface WorkflowTeardownStatus {
	requested: boolean;
	state: "not_requested" | "in_progress" | "unconfirmed" | "confirmed_stopped";
	reason?: WorkflowCancellationReason;
	requestedAt?: string;
	requestedBy?: string;
	unconfirmedReasons: string[];
}

export interface WorkflowArtifactIssue {
	scope: "input" | "output" | "checkpoint";
	name: string;
	code: string;
	message: string;
}

export interface WorkflowArtifactIntegrityStatus {
	/**
	 * - `"verified"`: all recorded inputs (or no-input flow) and outputs verified against disk bytes and manifests.
	 * - `"unverified"`: no corruption found, but full verification was impossible (e.g. legacy input checkpoint without persisted handles).
	 * - `"failed"`: at least one recorded input/output failed integrity, type, port, flow-binding, manifest, or VerdictRef checks.
	 */
	state: "verified" | "unverified" | "failed";
	checkedInputs: number;
	verifiedInputs: number;
	checkedOutputs: number;
	verifiedOutputs: number;
	issues: WorkflowArtifactIssue[];
	unverifiedReasons: string[];
}

export interface WorkflowRetainedLeaseSummary {
	leaseId: string;
	resourceName: string;
	slotIndex: number;
	capacity: number;
	attemptId: string;
	ownerPid: number;
	ownerHost: string;
	spawnState?: AttemptSpawnState;
	childPid?: number;
	childPgid?: number;
	uncertain: boolean;
	reason?: string;
	liveness: WorkflowChildLiveness;
	/** True when matched attempt is already succeeded/rejected (stranded terminal lease). */
	terminalAttempt: boolean;
}

export interface WorkflowRetainedCapacityStatus {
	count: number;
	resources: string[];
	uncertainCount: number;
	unresolvedCount: number;
	liveCount: number;
	exitedTerminalCount: number;
	leases: WorkflowRetainedLeaseSummary[];
}

export interface WorkflowProcessIdentityEntry {
	source: "attempt" | "lease";
	attemptId: string;
	nodeKey?: string;
	leaseId?: string;
	resourceName?: string;
	spawnState?: AttemptSpawnState;
	pid?: number;
	pgid?: number;
	ownerHost?: string;
	liveness: WorkflowChildLiveness;
	reason?: string;
}

export interface WorkflowProcessIdentityStatus {
	unresolvedCount: number;
	liveCount: number;
	unknownCount: number;
	exitedCount: number;
	entries: WorkflowProcessIdentityEntry[];
}

export interface WorkflowStatusResult {
	flowId: string;
	repoId: string;
	workflowId: string;
	/** Raw `checkpoint.status` preserved for backward compatibility. Prefer `recordedStatus` and `effectiveStatus`. */
	status: FlowStatus;
	/** Raw status persisted in `checkpoint.json` (never inferred as healthy or verified). */
	recordedStatus: FlowStatus;
	/** Derived read-only recovery status combining ownership, cancellation, uncertainty, retained capacity, and artifact integrity. */
	effectiveStatus: WorkflowEffectiveStatus;
	/** Read-only flow lock ownership observation without acquiring, reclaiming, or modifying the lock. */
	ownership: WorkflowOwnershipStatus;
	/** Cancellation requested vs confirmed teardown state. */
	teardown: WorkflowTeardownStatus;
	/** Read-only integrity verification of persisted input handles and recorded output artifacts. */
	artifacts: WorkflowArtifactIntegrityStatus;
	/** Retained shared resource slot leases (including `dispatch_possible` and unresolved child liveness). */
	retainedCapacity: WorkflowRetainedCapacityStatus;
	/** Spawn provenance and child process liveness across open/uncertain attempts and retained leases. */
	processIdentity: WorkflowProcessIdentityStatus;
	checkpoint: FlowCheckpoint;
	artifactsDir: string;
	checkpointPath: string;
	cancellation: WorkflowCancellationState;
	activeLeases: ResourceSlotLeaseInfo[];
	openAttempts: AttemptRecord[];
	uncertainAttempts: AttemptRecord[];
}

export interface WorkflowCancelInput {
	flowId: string;
	reason?: WorkflowCancellationReason;
	requestedBy?: string;
}

export type WorkflowCancelResult =
	| {
			ok: true;
			flowId: string;
			repoId: string;
			alreadyCancelled: boolean;
			activeOwnerDetected: boolean;
			cancellation: WorkflowCancellationState;
	  }
	| {
			ok: false;
			code: "flow_not_found" | "checkpoint_mismatch" | "unsafe_path";
			message: string;
	  };

export interface WorkflowReconcileInput {
	flowId: string;
	nodeKey: string;
	attemptId: string;
	action: ReconciliationAction;
	by: "human";
	note: string;
	at?: string;
}

export interface WorkflowReconcileResult {
	attempt: AttemptRecord;
	reconciledLeaseIds: string[];
	checkpoint: FlowCheckpoint;
}

interface CancelFileRecord {
	v: 1;
	flowId: string;
	repoId: string;
	reason: WorkflowCancellationReason;
	requestedAt: string;
	requestedBy?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function errnoCode(error: unknown): string | undefined {
	return error && typeof error === "object" ? (error as NodeJS.ErrnoException).code : undefined;
}

function rethrowSlotError(error: unknown): never {
	if (error instanceof WorkflowManagerError) throw error;
	const code = (error as { code?: unknown })?.code;
	if (
		code === "child_still_alive" ||
		code === "child_liveness_unknown" ||
		code === "identity_mismatch" ||
		code === "lease_uncertain" ||
		code === "lease_still_active"
	) {
		throw new WorkflowManagerError(code, errorMessage(error));
	}
	throw error;
}

function hasOwn(obj: object, key: string): boolean {
	return Object.prototype.hasOwnProperty.call(obj, key);
}

function validateFlowId(flowId: unknown): string {
	if (typeof flowId !== "string" || !SAFE_FLOW_ID_PATTERN.test(flowId) || flowId.includes("..")) {
		throw new WorkflowManagerError("invalid_flow_id", `invalid flowId '${String(flowId)}'`);
	}
	return flowId;
}

function validateWorkflowId(workflowId: unknown): string {
	if (typeof workflowId !== "string" || !SAFE_SPEC_ID_PATTERN.test(workflowId)) {
		throw new WorkflowManagerError("invalid_workflow_id", `invalid workflowId '${String(workflowId)}'`);
	}
	return workflowId;
}

function pathsOverlap(a: string, b: string): boolean {
	return isPathInside(a, b) || isPathInside(b, a);
}

function cleanGitEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
	for (const key of [
		"GIT_DIR",
		"GIT_WORK_TREE",
		"GIT_INDEX_FILE",
		"GIT_OBJECT_DIRECTORY",
		"GIT_ALTERNATE_OBJECT_DIRECTORIES",
		"GIT_COMMON_DIR",
		"GIT_NAMESPACE",
		"GIT_PREFIX",
	]) {
		delete env[key];
	}
	return env;
}

function resolveRepoForbiddenRootsSync(repoRoot: string): { repoTop: string; forbiddenRoots: string[]; gitMetaRoots: string[] } {
	const env = cleanGitEnv();
	const runGit = (args: string[]): string =>
		execFileSync("git", args, {
			cwd: repoRoot,
			env,
			encoding: "utf8",
			timeout: 5_000,
		}).replace(/\r?\n$/, "");

	let repoTop: string;
	try {
		repoTop = path.resolve(runGit(["rev-parse", "--show-toplevel"]));
	} catch (error) {
		throw new WorkflowManagerError("invalid_repo", `failed to resolve Git repository for '${repoRoot}': ${errorMessage(error)}`);
	}

	const rawRoots = new Set<string>([repoTop, path.resolve(repoRoot)]);
	const rawGitMeta = new Set<string>();
	for (const flag of ["--git-dir", "--git-common-dir"] as const) {
		const raw = runGit(["rev-parse", flag]);
		if (raw.length === 0) {
			throw new WorkflowManagerError("unsafe_path", `git rev-parse ${flag} returned empty path for '${repoTop}'`);
		}
		const resolvedDir = path.resolve(repoTop, raw);
		rawRoots.add(resolvedDir);
		rawGitMeta.add(resolvedDir);
		if (flag === "--git-common-dir" && path.basename(resolvedDir) === ".git") {
			rawRoots.add(path.dirname(resolvedDir));
		}
	}

	const wtOut = execFileSync("git", ["worktree", "list", "--porcelain", "-z"], {
		cwd: repoTop,
		env,
		encoding: "utf8",
		timeout: 5_000,
	});
	for (const record of wtOut.split("\0")) {
		if (record.startsWith("worktree ")) {
			const wtPath = record.slice("worktree ".length);
			if (wtPath.length > 0) rawRoots.add(path.resolve(wtPath));
		}
	}

	const allRoots = new Set<string>();
	for (const r of rawRoots) {
		allRoots.add(r);
		allRoots.add(realpathBestEffort(r));
	}
	const gitMetaRoots = new Set<string>();
	for (const r of rawGitMeta) {
		gitMetaRoots.add(r);
		gitMetaRoots.add(realpathBestEffort(r));
	}
	return { repoTop, forbiddenRoots: [...allRoots], gitMetaRoots: [...gitMetaRoots] };
}

function assertDisjointFromRoots(candidate: string, label: string, forbiddenRoots: readonly string[]): void {
	if (typeof candidate !== "string" || candidate.length === 0 || candidate.includes("\0") || !path.isAbsolute(candidate)) {
		throw new WorkflowManagerError("unsafe_path", `${label} must be an absolute path without NUL bytes`);
	}
	const resolved = path.resolve(candidate);
	const canonical = realpathBestEffort(resolved);
	for (const root of forbiddenRoots) {
		if (pathsOverlap(resolved, root) || pathsOverlap(canonical, root)) {
			throw new WorkflowManagerError("unsafe_path", `${label} '${resolved}' must not overlap '${root}'`);
		}
	}
}

function assertExistingDirSafe(dirPath: string, label: string, requireOwnerOnly: boolean): boolean {
	let st: fs.Stats | undefined;
	try {
		st = fs.lstatSync(dirPath, { throwIfNoEntry: false });
	} catch (error) {
		throw new WorkflowManagerError("unsafe_path", `failed to inspect ${label} '${dirPath}': ${errorMessage(error)}`);
	}
	if (!st) return false;
	if (st.isSymbolicLink()) {
		throw new WorkflowManagerError("unsafe_path", `${label} '${dirPath}' must not be a symlink`);
	}
	if (!st.isDirectory()) {
		throw new WorkflowManagerError("unsafe_path", `${label} '${dirPath}' must be a directory`);
	}
	if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
		throw new WorkflowManagerError("unsafe_path", `${label} '${dirPath}' is not owned by the current user`);
	}
	if ((st.mode & 0o002) !== 0) {
		throw new WorkflowManagerError("unsafe_path", `${label} '${dirPath}' must not be world-writable`);
	}
	if (requireOwnerOnly && (st.mode & 0o077) !== 0) {
		throw new WorkflowManagerError("unsafe_path", `${label} '${dirPath}' must be owner-only (no group/world permissions)`);
	}
	return true;
}

function ensurePrivateDir(dirPath: string, label: string): void {
	const abs = path.resolve(dirPath);
	const existed = assertExistingDirSafe(abs, label, true);
	if (!existed) {
		fs.mkdirSync(abs, { recursive: true, mode: 0o700 });
		// Guard against umask or unexpected creation modes.
		fs.chmodSync(abs, 0o700);
		assertExistingDirSafe(abs, label, true);
	}
}

function fsyncDirBestEffort(dirPath: string): void {
	let fd: number | undefined;
	try {
		fd = fs.openSync(dirPath, fs.constants.O_RDONLY);
		fs.fsyncSync(fd);
	} catch {
		// Some filesystems do not support fsync on directories.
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

function writeAtomicPrivateJson(filePath: string, value: unknown): void {
	const parentDir = path.dirname(filePath);
	assertExistingDirSafe(parentDir, `parent directory of '${path.basename(filePath)}'`, true);
	const existing = fs.lstatSync(filePath, { throwIfNoEntry: false });
	if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
		throw new WorkflowManagerError("unsafe_path", `refusing to overwrite non-regular file '${filePath}'`);
	}
	if (existing && typeof process.getuid === "function" && existing.uid !== process.getuid()) {
		throw new WorkflowManagerError("unsafe_path", `file '${filePath}' is not owned by the current user`);
	}
	const payload = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
	const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
	let renamed = false;
	try {
		const fd = fs.openSync(tmpPath, OPEN_WRITE_NEW_FLAGS, 0o600);
		try {
			fs.writeFileSync(fd, payload);
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		fs.renameSync(tmpPath, filePath);
		renamed = true;
		fsyncDirBestEffort(parentDir);
	} finally {
		if (!renamed) {
			fs.rmSync(tmpPath, { force: true });
		}
	}
}

/**
 * Atomically publishes a private JSON file without overwriting any existing entry.
 * Returns `true` when this call created `filePath`, or `false` if another writer won (`EEXIST`).
 */
function writeAtomicExclusivePrivateJson(filePath: string, value: unknown): boolean {
	const parentDir = path.dirname(filePath);
	assertExistingDirSafe(parentDir, `parent directory of '${path.basename(filePath)}'`, true);
	const payload = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
	const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
	try {
		const fd = fs.openSync(tmpPath, OPEN_WRITE_NEW_FLAGS, 0o600);
		try {
			fs.writeFileSync(fd, payload);
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		try {
			fs.linkSync(tmpPath, filePath);
			fsyncDirBestEffort(parentDir);
			return true;
		} catch (error) {
			if (errnoCode(error) === "EEXIST") {
				return false;
			}
			throw error;
		}
	} finally {
		fs.rmSync(tmpPath, { force: true });
	}
}

function readPrivateJsonFile(filePath: string, label: string): unknown | undefined {
	let st: fs.Stats | undefined;
	try {
		st = fs.lstatSync(filePath, { throwIfNoEntry: false });
	} catch (error) {
		throw new WorkflowManagerError("unsafe_path", `failed to inspect ${label} '${filePath}': ${errorMessage(error)}`);
	}
	if (!st) return undefined;
	if (st.isSymbolicLink() || !st.isFile()) {
		throw new WorkflowManagerError("unsafe_path", `${label} '${filePath}' must be a regular file (not a symlink)`);
	}
	if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
		throw new WorkflowManagerError("unsafe_path", `${label} '${filePath}' is not owned by the current user`);
	}
	if ((st.mode & 0o077) !== 0) {
		throw new WorkflowManagerError("unsafe_path", `${label} '${filePath}' must be owner-only (no group/world permissions)`);
	}
	let raw: string;
	let fd: number;
	try {
		fd = fs.openSync(filePath, OPEN_READ_FLAGS);
	} catch (error) {
		throw new WorkflowManagerError("unsafe_path", `failed to open ${label} '${filePath}': ${errorMessage(error)}`);
	}
	try {
		const fst = fs.fstatSync(fd);
		if (!fst.isFile()) {
			throw new WorkflowManagerError("unsafe_path", `${label} '${filePath}' is not a regular file`);
		}
		if (typeof process.getuid === "function" && fst.uid !== process.getuid()) {
			throw new WorkflowManagerError("unsafe_path", `${label} '${filePath}' is not owned by the current user`);
		}
		if ((fst.mode & 0o077) !== 0) {
			throw new WorkflowManagerError("unsafe_path", `${label} '${filePath}' must be owner-only (no group/world permissions)`);
		}
		raw = fs.readFileSync(fd, "utf8");
	} finally {
		fs.closeSync(fd);
	}
	try {
		return JSON.parse(raw) as unknown;
	} catch (error) {
		throw new WorkflowManagerError("checkpoint_mismatch", `malformed JSON in ${label} '${filePath}': ${errorMessage(error)}`);
	}
}

function validateCheckpointIdentity(raw: unknown, expectedFlowId: string, expectedRepoId: string): FlowCheckpoint {
	if (!isPlainRecord(raw)) {
		throw new WorkflowManagerError("checkpoint_mismatch", "checkpoint must be a JSON object");
	}
	if (raw.version !== 1) {
		throw new WorkflowManagerError("checkpoint_mismatch", `unsupported checkpoint version: ${String(raw.version)}`);
	}
	if (raw.flowId !== expectedFlowId) {
		throw new WorkflowManagerError("checkpoint_mismatch", `checkpoint flowId '${String(raw.flowId)}' does not match '${expectedFlowId}'`);
	}
	if (raw.isolation !== "read_research") {
		throw new WorkflowManagerError("checkpoint_mismatch", `checkpoint isolation '${String(raw.isolation)}' must be 'read_research'`);
	}
	const meta = raw.workflowMeta;
	if (!isPlainRecord(meta) || meta.repoId !== expectedRepoId) {
		throw new WorkflowManagerError("checkpoint_mismatch", "checkpoint repoId does not match repository identity");
	}
	if (typeof raw.workflowId !== "string" || !SAFE_SPEC_ID_PATTERN.test(raw.workflowId)) {
		throw new WorkflowManagerError("checkpoint_mismatch", "checkpoint workflowId is invalid");
	}
	if (typeof raw.workflowSha256 !== "string" || !HEX64_PATTERN.test(raw.workflowSha256)) {
		throw new WorkflowManagerError("checkpoint_mismatch", "checkpoint workflowSha256 is invalid");
	}
	return raw as unknown as FlowCheckpoint;
}

function validateCancelRecord(raw: unknown, expectedFlowId: string, expectedRepoId: string): CancelFileRecord {
	if (!isPlainRecord(raw) || raw.v !== 1) {
		throw new WorkflowManagerError("checkpoint_mismatch", "invalid cancel record version");
	}
	if (raw.flowId !== expectedFlowId || raw.repoId !== expectedRepoId) {
		throw new WorkflowManagerError("checkpoint_mismatch", "cancel record identity mismatch");
	}
	const reason = raw.reason;
	if (typeof reason !== "string" || !VALID_CANCEL_REASONS.has(reason as WorkflowCancellationReason)) {
		throw new WorkflowManagerError("checkpoint_mismatch", `invalid cancel reason: ${String(reason)}`);
	}
	if (typeof raw.requestedAt !== "string" || raw.requestedAt.length === 0) {
		throw new WorkflowManagerError("checkpoint_mismatch", "cancel record requestedAt must be a non-empty string");
	}
	if (raw.requestedBy !== undefined && typeof raw.requestedBy !== "string") {
		throw new WorkflowManagerError("checkpoint_mismatch", "cancel record requestedBy must be a string");
	}
	return {
		v: 1,
		flowId: expectedFlowId,
		repoId: expectedRepoId,
		reason: reason as WorkflowCancellationReason,
		requestedAt: raw.requestedAt,
		...(raw.requestedBy !== undefined ? { requestedBy: raw.requestedBy } : {}),
	};
}

function cancelRecordToState(record: CancelFileRecord): WorkflowCancellationState {
	return {
		cancelled: true,
		reason: record.reason,
		requestedAt: record.requestedAt,
		...(record.requestedBy !== undefined ? { requestedBy: record.requestedBy } : {}),
	};
}

function validateBinaryPin(
	role: string,
	binaryPath: string | undefined,
	forbiddenRoots: readonly string[],
): string {
	if (binaryPath === undefined) {
		throw new WorkflowManagerError(
			"role_binary_unbound",
			`reachable agent role '${role}' must explicitly pin an absolute binaryPath in trusted local policy`,
		);
	}
	if (typeof binaryPath !== "string" || binaryPath.length === 0 || !path.isAbsolute(binaryPath) || CONTROL_CHAR_PATTERN.test(binaryPath)) {
		throw new WorkflowManagerError(
			"unsafe_path",
			`reachable agent role '${role}' binaryPath '${String(binaryPath)}' must be an absolute path without control characters`,
		);
	}
	for (const root of forbiddenRoots) {
		if (isPathInside(binaryPath, root)) {
			throw new WorkflowManagerError(
				"unsafe_path",
				`reachable agent role '${role}' binaryPath '${binaryPath}' must reside outside '${root}'`,
			);
		}
	}
	let lst: fs.Stats;
	try {
		lst = fs.lstatSync(binaryPath);
	} catch (error) {
		throw new WorkflowManagerError(
			"binary_missing",
			`reachable agent role '${role}' binaryPath '${binaryPath}' is unavailable: ${errorMessage(error)}`,
		);
	}
	let realBin: string;
	try {
		realBin = fs.realpathSync(binaryPath);
	} catch (error) {
		throw new WorkflowManagerError(
			"unsafe_path",
			`failed to resolve reachable agent role '${role}' binaryPath '${binaryPath}': ${errorMessage(error)}`,
		);
	}
	for (const root of forbiddenRoots) {
		if (isPathInside(realBin, root)) {
			throw new WorkflowManagerError(
				"unsafe_path",
				`resolved binaryPath '${realBin}' for role '${role}' must reside outside '${root}'`,
			);
		}
	}
	let st: fs.Stats;
	try {
		st = lst.isSymbolicLink() ? fs.statSync(realBin) : lst;
	} catch (error) {
		throw new WorkflowManagerError(
			"binary_missing",
			`failed to stat binaryPath '${binaryPath}' for role '${role}': ${errorMessage(error)}`,
		);
	}
	if (!st.isFile()) {
		throw new WorkflowManagerError("unsafe_path", `binaryPath '${binaryPath}' for role '${role}' must be a regular file`);
	}
	if ((st.mode & 0o022) !== 0) {
		throw new WorkflowManagerError(
			"unsafe_path",
			`binaryPath '${binaryPath}' for role '${role}' must not be group- or world-writable`,
		);
	}
	if (!/\.(?:m?js)$/i.test(realBin)) {
		try {
			fs.accessSync(realBin, fs.constants.X_OK);
		} catch {
			throw new WorkflowManagerError("unsafe_path", `binaryPath '${binaryPath}' for role '${role}' is not executable`);
		}
	}
	return path.resolve(binaryPath);
}

function assertReachableAgentRolesPinned(
	bundle: ExecutionBundle,
	policy: WorkflowLocalPolicy,
	forbiddenRoots: readonly string[],
): Record<string, string> {
	const pinned: Record<string, string> = {};
	const inspectGraph = (graph: SubGraphSpec | WorkflowSpec): void => {
		for (const node of graph.nodes) {
			if (node.kind !== "agent" || !node.adapter) continue;
			const resolved = bundle.adapters.get(node.adapter);
			if (!resolved || resolved.kind !== "agent") {
				throw new WorkflowManagerError(
					"invalid_spec",
					`agent node '${node.id}' in '${graph.id}' references missing or non-agent adapter '${node.adapter}'`,
				);
			}
			const role = resolved.spec.role;
			const liveRole = hasOwn(policy.roles, role) ? policy.roles[role] : undefined;
			if (!liveRole) {
				throw new WorkflowManagerError("policy_drift", `trusted local policy is missing role '${role}' required by adapter '${node.adapter}'`);
			}
			if (liveRole.binaryPath === undefined || resolved.roleProfile.binaryPath === undefined) {
				throw new WorkflowManagerError(
					"role_binary_unbound",
					`reachable agent role '${role}' must explicitly pin an absolute binaryPath in trusted local policy`,
				);
			}
			if (path.resolve(liveRole.binaryPath) !== path.resolve(resolved.roleProfile.binaryPath)) {
				throw new WorkflowManagerError(
					"policy_drift",
					`reachable agent role '${role}' binaryPath disagrees with trusted local policy`,
				);
			}
			const checked = validateBinaryPin(role, liveRole.binaryPath, [...forbiddenRoots, bundle.snapshotDir]);
			pinned[role] = checked;
		}
	};

	inspectGraph(bundle.workflow);
	for (const sg of bundle.subgraphs.values()) {
		inspectGraph(sg);
	}
	return pinned;
}

/** Resolves the private workflow manager state root outside any repository working tree. */
export function resolveWorkflowStateDir(options: WorkflowLocationOptions = {}): string {
	if (options.stateDir) return path.resolve(options.stateDir);
	const env = options.env ?? process.env;
	if (env.PI_FACTORY_WORKFLOW_STATE_DIR) return path.resolve(env.PI_FACTORY_WORKFLOW_STATE_DIR);
	if (env.XDG_STATE_HOME && path.isAbsolute(env.XDG_STATE_HOME)) {
		return path.join(env.XDG_STATE_HOME, "pi-factory", "workflow");
	}
	const home = options.homeDir ?? homedir();
	return path.join(home, ".local", "state", "pi-factory", "workflow");
}

const VALID_SKIP_REASONS = new Set(["verdict_reject", "verdict_pass", "upstream_skipped"]);

function canonicalHandleMapForCompare(handles: Record<string, unknown>): string {
	const normalized: Record<string, unknown> = {};
	for (const port of Object.keys(handles).sort()) {
		const raw = handles[port];
		normalized[port] = isPlainRecord(raw) && typeof raw.sha256 === "string" && typeof raw.kind === "string" && typeof raw.id === "string"
			? {
				kind: raw.kind,
				id: raw.id,
				path: typeof raw.path === "string" ? raw.path : null,
				sha256: raw.sha256,
				bytes: raw.bytes ?? null,
				summary: hasOwn(raw, "summary") && raw.summary !== undefined ? raw.summary : null,
			}
			: raw;
	}
	return canonicalJson(normalized);
}

/**
 * Shared read-only consistency and completeness check for workflow checkpoint evidence.
 * Used by both `status()` (strictly read-only, zero bundle/git/policy/scheduler calls) and
 * `resume()` (before entering `verifyCompletedCheckpoint()` or `executeWithScheduler()`).
 */
function validateCheckpointEvidence(
	checkpoint: FlowCheckpoint,
	expectedRepoId: string,
	options?: { enforceCompletedCompleteness?: boolean },
): { issues: WorkflowArtifactIssue[]; unverifiedReasons: string[] } {
	const issues: WorkflowArtifactIssue[] = [];
	const unverifiedReasons: string[] = [];
	const checkCompleted = options?.enforceCompletedCompleteness ?? checkpoint.status === "completed";
	const meta = checkpoint.workflowMeta;

	if (!isPlainRecord(meta)) {
		issues.push({
			scope: "checkpoint",
			name: "workflowMeta",
			code: "checkpoint_mismatch",
			message: "checkpoint workflowMeta is missing or invalid",
		});
		return { issues, unverifiedReasons };
	}

	if (meta.repoId !== expectedRepoId) {
		issues.push({
			scope: "checkpoint",
			name: "workflowMeta.repoId",
			code: "checkpoint_mismatch",
			message: "checkpoint workflowMeta.repoId does not match repository identity",
		});
	}
	if (typeof meta.commitSha !== "string" || meta.commitSha.length === 0) {
		issues.push({
			scope: "checkpoint",
			name: "workflowMeta.commitSha",
			code: "checkpoint_mismatch",
			message: "checkpoint workflowMeta.commitSha is missing or invalid",
		});
	}
	if (typeof meta.bundleSha256 !== "string" || !HEX64_PATTERN.test(meta.bundleSha256)) {
		issues.push({
			scope: "checkpoint",
			name: "workflowMeta.bundleSha256",
			code: "checkpoint_mismatch",
			message: "checkpoint workflowMeta.bundleSha256 is missing or invalid",
		});
	}
	if (typeof meta.policySha256 !== "string" || !HEX64_PATTERN.test(meta.policySha256)) {
		issues.push({
			scope: "checkpoint",
			name: "workflowMeta.policySha256",
			code: "checkpoint_mismatch",
			message: "checkpoint workflowMeta.policySha256 is missing or invalid",
		});
	}
	if (typeof meta.receiptDigest !== "string" || meta.receiptDigest.length === 0) {
		issues.push({
			scope: "checkpoint",
			name: "workflowMeta.receiptDigest",
			code: "checkpoint_mismatch",
			message: "checkpoint workflowMeta.receiptDigest is missing or invalid",
		});
	}

	// inputHashes: undefined is unverified (legacy/incomplete); null/non-object/non-hex is corrupt.
	if (meta.inputHashes !== undefined) {
		if (!isPlainRecord(meta.inputHashes)) {
			issues.push({
				scope: "input",
				name: "workflowMeta.inputHashes",
				code: "checkpoint_mismatch",
				message: "checkpoint workflowMeta.inputHashes must be a plain object",
			});
		} else {
			for (const port of Object.keys(meta.inputHashes).sort()) {
				const hashVal = meta.inputHashes[port];
				if (typeof hashVal !== "string" || !HEX64_PATTERN.test(hashVal)) {
					issues.push({
						scope: "input",
						name: `workflowMeta.inputHashes.${port}`,
						code: "checkpoint_mismatch",
						message: `checkpoint inputHashes['${port}'] must be a 64-char hex sha256`,
					});
				}
			}
		}
	}

	// skippedNodes shape validation when present.
	let skippedNodesMap: Record<string, unknown> | undefined;
	if (meta.skippedNodes !== undefined) {
		if (!isPlainRecord(meta.skippedNodes)) {
			issues.push({
				scope: "checkpoint",
				name: "workflowMeta.skippedNodes",
				code: "checkpoint_mismatch",
				message: "checkpoint workflowMeta.skippedNodes must be a plain object",
			});
		} else {
			skippedNodesMap = meta.skippedNodes;
			for (const key of Object.keys(skippedNodesMap).sort()) {
				const rec = skippedNodesMap[key];
				if (
					!isPlainRecord(rec) ||
					typeof rec.reason !== "string" ||
					!VALID_SKIP_REASONS.has(rec.reason) ||
					typeof rec.sourceNodeId !== "string" ||
					rec.sourceNodeId.length === 0 ||
					typeof rec.at !== "string" ||
					rec.at.length === 0
				) {
					issues.push({
						scope: "checkpoint",
						name: `skippedNodes.${key}`,
						code: "checkpoint_mismatch",
						message: `checkpoint skippedNodes['${key}'] record is malformed`,
					});
				}
			}
		}
	}

	// attempts validation (including deterministic attemptId binding to inputDigest).
	const attemptsByNode = new Map<string, AttemptRecord[]>();
	const allKeysForContainer = new Set<string>();
	const expectedBundleSha = typeof meta.bundleSha256 === "string" && HEX64_PATTERN.test(meta.bundleSha256) ? meta.bundleSha256 : undefined;
	const expectedPolicySha = typeof meta.policySha256 === "string" && HEX64_PATTERN.test(meta.policySha256) ? meta.policySha256 : undefined;
	const expectedReceiptDigest = typeof meta.receiptDigest === "string" && meta.receiptDigest.length > 0 ? meta.receiptDigest : undefined;

	if (meta.attempts === undefined) {
		if (checkCompleted) {
			issues.push({
				scope: "checkpoint",
				name: "workflowMeta.attempts",
				code: "checkpoint_mismatch",
				message: "completed checkpoint is missing workflowMeta.attempts",
			});
		}
	} else if (!isPlainRecord(meta.attempts)) {
		issues.push({
			scope: "checkpoint",
			name: "workflowMeta.attempts",
			code: "checkpoint_mismatch",
			message: "checkpoint workflowMeta.attempts must be a plain object",
		});
	} else {
		for (const attemptKey of Object.keys(meta.attempts).sort()) {
			const rawAtt = meta.attempts[attemptKey];
			const check = validateAttemptRecord(rawAtt, {
				recordKey: attemptKey,
				flowId: checkpoint.flowId,
				bundleSha256: expectedBundleSha,
				policySha256: expectedPolicySha,
				receiptDigest: expectedReceiptDigest,
				verifyDeterministicId: true,
			});
			if (!check.ok) {
				issues.push({
					scope: "checkpoint",
					name: attemptKey,
					code: check.code,
					message: check.message,
				});
				continue;
			}
			const att = check.record;
			allKeysForContainer.add(att.identity.nodeKey);
			let list = attemptsByNode.get(att.identity.nodeKey);
			if (!list) {
				list = [];
				attemptsByNode.set(att.identity.nodeKey, list);
			}
			list.push(att);
			if ((att.status === "succeeded" || att.status === "rejected") && !isPlainRecord(att.outputs)) {
				issues.push({
					scope: "output",
					name: `${att.identity.nodeKey}[${att.identity.attemptId}]`,
					code: "missing_output",
					message: `terminal attempt '${att.identity.attemptId}' is missing its outputs map`,
				});
			}
		}
	}

	if (!isPlainRecord(checkpoint.nodes)) {
		issues.push({
			scope: "checkpoint",
			name: "nodes",
			code: "checkpoint_mismatch",
			message: "checkpoint nodes must be a plain object",
		});
		return { issues, unverifiedReasons };
	}

	const nodeKeys = Object.keys(checkpoint.nodes).sort();
	for (const k of nodeKeys) allKeysForContainer.add(k);
	const isContainerKey = (nodeId: string): boolean => {
		const slashPrefix = `${nodeId}/`;
		const hashPrefix = `${nodeId}#`;
		for (const candidate of allKeysForContainer) {
			if (candidate.startsWith(slashPrefix) || candidate.startsWith(hashPrefix)) return true;
		}
		return false;
	};

	const VALID_NODE_STATUSES = new Set(["pending", "running", "needs_you", "done", "failed", "skipped"]);
	for (const nodeId of nodeKeys) {
		const rawNode = checkpoint.nodes[nodeId];
		if (!isPlainRecord(rawNode) || rawNode.nodeId !== nodeId || typeof rawNode.status !== "string" || !VALID_NODE_STATUSES.has(rawNode.status)) {
			issues.push({
				scope: "checkpoint",
				name: `nodes.${nodeId}`,
				code: "checkpoint_mismatch",
				message: `checkpoint node '${nodeId}' record is malformed`,
			});
			continue;
		}
		if (rawNode.outputs !== undefined && !isPlainRecord(rawNode.outputs)) {
			issues.push({
				scope: "output",
				name: nodeId,
				code: "checkpoint_mismatch",
				message: `checkpoint node '${nodeId}' outputs must be a plain object`,
			});
		}

		if (!checkCompleted) continue;

		if (rawNode.status !== "done" && rawNode.status !== "skipped") {
			issues.push({
				scope: "checkpoint",
				name: nodeId,
				code: "incomplete_node",
				message: `completed checkpoint node '${nodeId}' has non-terminal status '${rawNode.status}'`,
			});
			continue;
		}

		if (rawNode.status === "skipped") {
			if (skippedNodesMap === undefined) {
				unverifiedReasons.push("skipped_nodes_missing");
			} else if (!hasOwn(skippedNodesMap, nodeId)) {
				issues.push({
					scope: "checkpoint",
					name: nodeId,
					code: "checkpoint_mismatch",
					message: `skipped node '${nodeId}' is missing its skippedNodes record`,
				});
			}
			continue;
		}

		// status === "done"
		if (!isPlainRecord(rawNode.outputs)) {
			issues.push({
				scope: "output",
				name: nodeId,
				code: "missing_output",
				message: `completed node '${nodeId}' is missing its outputs map`,
			});
		}

		if (isContainerKey(nodeId)) continue;

		// Leaf node: must have matching terminal attempt record(s) and consistent outputs/digest.
		const nodeAttempts = attemptsByNode.get(nodeId) ?? [];
		if (nodeAttempts.length === 0) {
			issues.push({
				scope: "checkpoint",
				name: nodeId,
				code: "missing_attempt",
				message: `completed node '${nodeId}' is missing its attempt record`,
			});
			continue;
		}
		const hasOpenOrUncertain = nodeAttempts.some((a) => isOpenAttemptStatus(a.status) || a.status === "uncertain" || a.effectUncertain === true);
		if (hasOpenOrUncertain) {
			issues.push({
				scope: "checkpoint",
				name: nodeId,
				code: "incomplete_attempt",
				message: `completed node '${nodeId}' still has open or uncertain attempt records`,
			});
		}
		const terminalCandidates = nodeAttempts
			.filter((a) => a.status === "succeeded" || a.status === "rejected")
			.sort((a, b) => b.identity.attemptNumber - a.identity.attemptNumber);
		const terminalAtt = terminalCandidates[0];
		if (!terminalAtt) {
			issues.push({
				scope: "checkpoint",
				name: nodeId,
				code: "missing_terminal_attempt",
				message: `completed node '${nodeId}' has no succeeded or rejected attempt record`,
			});
			continue;
		}
		if (isPlainRecord(rawNode.outputs) && isPlainRecord(terminalAtt.outputs)) {
			if (canonicalHandleMapForCompare(rawNode.outputs) !== canonicalHandleMapForCompare(terminalAtt.outputs)) {
				issues.push({
					scope: "output",
					name: nodeId,
					code: "checkpoint_mismatch",
					message: `completed node '${nodeId}' outputs do not match terminal attempt '${terminalAtt.identity.attemptId}'`,
				});
			}
		}
		if (hasOwn(rawNode, "inputDigest") && rawNode.inputDigest !== undefined && rawNode.inputDigest !== terminalAtt.identity.inputDigest) {
			issues.push({
				scope: "checkpoint",
				name: nodeId,
				code: "identity_mismatch",
				message: `completed node '${nodeId}' inputDigest does not match terminal attempt '${terminalAtt.identity.attemptId}'`,
			});
		}
	}

	if (checkCompleted) {
		// Reverse check: every terminal leaf attempt must correspond to a done node record.
		for (const [nodeKey, nodeAttempts] of attemptsByNode.entries()) {
			const hasTerminal = nodeAttempts.some((a) => a.status === "succeeded" || a.status === "rejected");
			if (!hasTerminal) continue;
			const nodeRec = hasOwn(checkpoint.nodes, nodeKey) ? checkpoint.nodes[nodeKey] : undefined;
			if (!isPlainRecord(nodeRec) || nodeRec.status !== "done") {
				issues.push({
					scope: "checkpoint",
					name: nodeKey,
					code: "checkpoint_mismatch",
					message: `terminal attempt for '${nodeKey}' has no matching done node record in completed checkpoint`,
				});
			}
		}
	}

	return { issues, unverifiedReasons };
}

const MAX_SNAPSHOT_SPEC_BYTES = 1024 * 1024;
const MAX_SNAPSHOT_SUBGRAPH_VISITS = 64;

function inspectSnapshotDirSafe(dirPath: string): "ok" | "missing" | "unsafe" {
	let st: fs.Stats | undefined;
	try {
		st = fs.lstatSync(dirPath, { throwIfNoEntry: false });
	} catch {
		return "unsafe";
	}
	if (!st) return "missing";
	if (st.isSymbolicLink() || !st.isDirectory()) return "unsafe";
	if (typeof process.getuid === "function" && st.uid !== process.getuid()) return "unsafe";
	if ((st.mode & 0o022) !== 0) return "unsafe";
	return "ok";
}

function readSnapshotSpecJsonReadOnly(
	snapshotDir: string,
	relPath: string,
): { ok: true; value: Record<string, unknown> } | { ok: false; kind: "missing" | "corrupt"; message: string } {
	const read = readBoundedExternalFile({
		filePath: path.join(snapshotDir, relPath),
		maxBytes: MAX_SNAPSHOT_SPEC_BYTES,
		forbiddenRoots: [],
	});
	if (!read.ok) {
		if (read.code === "missing_output") {
			return { ok: false, kind: "missing", message: `snapshot spec '${relPath}' is missing` };
		}
		return { ok: false, kind: "corrupt", message: `snapshot spec '${relPath}' rejected (${read.code}): ${read.message}` };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(Buffer.from(read.bytes).toString("utf8")) as unknown;
	} catch (error) {
		return { ok: false, kind: "corrupt", message: `snapshot spec '${relPath}' is malformed JSON: ${errorMessage(error)}` };
	}
	if (!isPlainRecord(parsed)) {
		return { ok: false, kind: "corrupt", message: `snapshot spec '${relPath}' must be a JSON object` };
	}
	return { ok: true, value: parsed };
}

/**
 * Strictly read-only verification of a completed checkpoint against its stored immutable
 * bundle snapshot specs (declared workflow inputs, reachable nodes, declared output ports
 * and kinds, including nested subgraphs and executed repeat iterations).
 * Never mutates disk, spawns git/subprocesses, loads policy, or invokes the scheduler.
 */
function verifyCompletedCheckpointAgainstSnapshot(
	snapshotsRoot: string,
	repoId: string,
	checkpoint: FlowCheckpoint,
): { issues: WorkflowArtifactIssue[]; unverifiedReasons: string[] } {
	const issues: WorkflowArtifactIssue[] = [];
	const unverifiedReasons: string[] = [];
	const meta = checkpoint.workflowMeta;
	if (!isPlainRecord(meta) || typeof meta.bundleSha256 !== "string" || !HEX64_PATTERN.test(meta.bundleSha256)) {
		unverifiedReasons.push("bundle_snapshot_unavailable");
		return { issues, unverifiedReasons };
	}
	if (!SAFE_SPEC_ID_PATTERN.test(checkpoint.workflowId)) {
		issues.push({
			scope: "checkpoint",
			name: "bundle_snapshot",
			code: "checkpoint_mismatch",
			message: `invalid workflowId '${String(checkpoint.workflowId)}'`,
		});
		return { issues, unverifiedReasons };
	}

	const repoSnapDir = path.join(snapshotsRoot, repoId);
	const snapshotDir = path.join(repoSnapDir, meta.bundleSha256);
	for (const candidate of [snapshotsRoot, repoSnapDir, snapshotDir]) {
		const check = inspectSnapshotDirSafe(candidate);
		if (check === "missing") {
			unverifiedReasons.push("bundle_snapshot_unavailable");
			return { issues, unverifiedReasons };
		}
		if (check === "unsafe") {
			issues.push({
				scope: "checkpoint",
				name: "bundle_snapshot",
				code: "unsafe_path",
				message: "stored bundle snapshot directory is unsafe or symlinked",
			});
			return { issues, unverifiedReasons };
		}
	}

	const wfRelPath = `.factory/workflows/${checkpoint.workflowId}.json`;
	const wfRes = readSnapshotSpecJsonReadOnly(snapshotDir, wfRelPath);
	if (!wfRes.ok) {
		if (wfRes.kind === "missing") unverifiedReasons.push("bundle_snapshot_unavailable");
		else issues.push({ scope: "checkpoint", name: "bundle_snapshot", code: "checkpoint_mismatch", message: wfRes.message });
		return { issues, unverifiedReasons };
	}
	const workflow = wfRes.value as unknown as WorkflowSpec;
	if (workflow.id !== checkpoint.workflowId || !Array.isArray(workflow.nodes) || !isPlainRecord(workflow.inputs)) {
		issues.push({
			scope: "checkpoint",
			name: "bundle_snapshot",
			code: "checkpoint_mismatch",
			message: "stored workflow snapshot spec does not match checkpoint workflowId or schema",
		});
		return { issues, unverifiedReasons };
	}
	let computedWfSha: string;
	try {
		computedWfSha = specSha256(workflow);
	} catch {
		issues.push({
			scope: "checkpoint",
			name: "bundle_snapshot",
			code: "checkpoint_mismatch",
			message: "stored workflow snapshot spec failed canonical hashing",
		});
		return { issues, unverifiedReasons };
	}
	if (computedWfSha !== checkpoint.workflowSha256) {
		issues.push({
			scope: "checkpoint",
			name: "bundle_snapshot",
			code: "checkpoint_mismatch",
			message: "stored workflow snapshot spec sha256 does not match checkpoint workflowSha256",
		});
		return { issues, unverifiedReasons };
	}

	// Load reachable subgraph specs from the same immutable snapshot directory.
	const subgraphs = new Map<string, SubGraphSpec>();
	const queue: string[] = [];
	const queued = new Set<string>();
	const enqueueFrom = (spec: { nodes: unknown }): void => {
		if (!Array.isArray(spec.nodes)) return;
		for (const rawNode of spec.nodes) {
			if (!isPlainRecord(rawNode)) continue;
			if (rawNode.kind === "loop" && typeof rawNode.subgraph === "string") {
				if (!queued.has(rawNode.subgraph)) {
					queued.add(rawNode.subgraph);
					queue.push(rawNode.subgraph);
				}
			}
		}
	};
	enqueueFrom(workflow);

	while (queue.length > 0) {
		if (subgraphs.size >= MAX_SNAPSHOT_SUBGRAPH_VISITS) {
			unverifiedReasons.push("bundle_snapshot_incomplete");
			return { issues, unverifiedReasons };
		}
		const sgId = queue.shift()!;
		if (!SAFE_SPEC_ID_PATTERN.test(sgId)) {
			issues.push({
				scope: "checkpoint",
				name: `bundle_snapshot.${sgId}`,
				code: "checkpoint_mismatch",
				message: `invalid subgraph id '${sgId}' in workflow snapshot`,
			});
			return { issues, unverifiedReasons };
		}
		const sgRes = readSnapshotSpecJsonReadOnly(snapshotDir, `.factory/subgraphs/${sgId}.json`);
		if (!sgRes.ok) {
			if (sgRes.kind === "missing") unverifiedReasons.push("bundle_snapshot_incomplete");
			else issues.push({ scope: "checkpoint", name: `bundle_snapshot.${sgId}`, code: "checkpoint_mismatch", message: sgRes.message });
			return { issues, unverifiedReasons };
		}
		const sg = sgRes.value as unknown as SubGraphSpec;
		if (sg.id !== sgId || !Array.isArray(sg.nodes)) {
			issues.push({
				scope: "checkpoint",
				name: `bundle_snapshot.${sgId}`,
				code: "checkpoint_mismatch",
				message: `stored subgraph snapshot '${sgId}' is mismatched or malformed`,
			});
			return { issues, unverifiedReasons };
		}
		subgraphs.set(sgId, sg);
		enqueueFrom(sg);
	}

	// 1. Validate declared workflow input ports against persisted inputs and inputHashes.
	const declaredInputs = workflow.inputs;
	if (isPlainRecord(meta.inputs)) {
		for (const port of Object.keys(declaredInputs).sort()) {
			const expectedKind = declaredInputs[port]!;
			if (!hasOwn(meta.inputs, port)) {
				issues.push({
					scope: "input",
					name: port,
					code: "missing_input",
					message: `completed checkpoint workflowMeta.inputs is missing declared input port '${port}'`,
				});
			} else {
				const rawHandle = meta.inputs[port];
				if (!isPlainRecord(rawHandle) || rawHandle.kind !== expectedKind) {
					issues.push({
						scope: "input",
						name: port,
						code: "bad_kind",
						message: `persisted input port '${port}' kind does not match declared '${expectedKind}'`,
					});
				}
			}
		}
		for (const port of Object.keys(meta.inputs).sort()) {
			if (!hasOwn(declaredInputs, port)) {
				issues.push({
					scope: "input",
					name: port,
					code: "checkpoint_mismatch",
					message: `completed checkpoint workflowMeta.inputs contains undeclared input port '${port}'`,
				});
			}
		}
	}
	if (isPlainRecord(meta.inputHashes)) {
		for (const port of Object.keys(declaredInputs).sort()) {
			if (!hasOwn(meta.inputHashes, port)) {
				issues.push({
					scope: "input",
					name: port,
					code: "missing_input",
					message: `completed checkpoint workflowMeta.inputHashes is missing declared input port '${port}'`,
				});
			}
		}
		for (const port of Object.keys(meta.inputHashes).sort()) {
			if (!hasOwn(declaredInputs, port)) {
				issues.push({
					scope: "input",
					name: port,
					code: "checkpoint_mismatch",
					message: `completed checkpoint workflowMeta.inputHashes contains undeclared input port '${port}'`,
				});
			}
		}
	}

	// 2. Validate every reachable node exists and every done node carries exact declared output ports/kinds.
	if (!isPlainRecord(checkpoint.nodes)) return { issues, unverifiedReasons };
	const cpNodeKeys = Object.keys(checkpoint.nodes);

	const walkGraph = (spec: WorkflowSpec | SubGraphSpec, prefix: string, depth: number): void => {
		if (depth > 16) {
			unverifiedReasons.push("bundle_snapshot_incomplete");
			return;
		}
		for (const node of spec.nodes) {
			const key = prefix + node.id;
			const nodeRec = hasOwn(checkpoint.nodes, key) ? checkpoint.nodes[key] : undefined;
			if (!isPlainRecord(nodeRec)) {
				issues.push({
					scope: "checkpoint",
					name: key,
					code: "missing_node",
					message: `completed checkpoint is missing declared node '${key}'`,
				});
				continue;
			}
			if (nodeRec.status === "skipped") continue;
			if (nodeRec.status !== "done") continue;

			const declaredOutputs = isPlainRecord(node.outputs) ? node.outputs : {};
			const actualOutputs = isPlainRecord(nodeRec.outputs) ? nodeRec.outputs : {};
			for (const port of Object.keys(declaredOutputs).sort()) {
				const expectedKind = declaredOutputs[port]!;
				if (!hasOwn(actualOutputs, port)) {
					issues.push({
						scope: "output",
						name: `${key}.${port}`,
						code: "missing_output",
						message: `completed node '${key}' is missing declared output port '${port}'`,
					});
				} else {
					const rawHandle = actualOutputs[port];
					if (!isPlainRecord(rawHandle) || rawHandle.kind !== expectedKind) {
						issues.push({
							scope: "output",
							name: `${key}.${port}`,
							code: "bad_kind",
							message: `completed node '${key}' output port '${port}' kind '${String(isPlainRecord(rawHandle) ? rawHandle.kind : undefined)}' does not match declared '${expectedKind}'`,
						});
					}
				}
			}
			for (const port of Object.keys(actualOutputs).sort()) {
				if (!hasOwn(declaredOutputs, port)) {
					issues.push({
						scope: "output",
						name: `${key}.${port}`,
						code: "extra_output",
						message: `completed node '${key}' contains undeclared output port '${port}'`,
					});
				}
			}

			if (node.kind === "loop" && node.over === "once") {
				const child = subgraphs.get(node.subgraph);
				if (child) walkGraph(child, `${key}/`, depth + 1);
			} else if (node.kind === "loop" && node.over === "repeat") {
				const child = subgraphs.get(node.subgraph);
				if (!child) continue;
				const iterPrefix = `${key}#`;
				const iterations = new Set<number>();
				for (const existingKey of cpNodeKeys) {
					if (!existingKey.startsWith(iterPrefix)) continue;
					const rest = existingKey.slice(iterPrefix.length);
					const match = /^([1-9][0-9]*)\//.exec(rest);
					if (match) iterations.add(Number(match[1]));
				}
				if (iterations.size === 0) {
					issues.push({
						scope: "checkpoint",
						name: key,
						code: "missing_node",
						message: `completed repeat loop '${key}' is missing iteration node records`,
					});
				} else {
					for (const iter of [...iterations].sort((a, b) => a - b)) {
						walkGraph(child, `${key}#${iter}/`, depth + 1);
					}
				}
			}
		}
	};

	walkGraph(workflow, "", 0);
	return { issues, unverifiedReasons };
}

function collectAttemptsFromCheckpoint(cp: FlowCheckpoint): AttemptRecord[] {
	const attempts = cp.workflowMeta?.attempts;
	if (!isPlainRecord(attempts)) return [];
	const out: AttemptRecord[] = [];
	for (const key of Object.keys(attempts).sort()) {
		const rec = attempts[key];
		if (isPlainRecord(rec) && isPlainRecord(rec.identity) && typeof rec.status === "string") {
			out.push(rec as unknown as AttemptRecord);
		}
	}
	return out;
}

const SAFE_INPUT_PORT_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,127}$/;

function canonicalHandleIdentity(h: ArtifactHandle): string {
	return canonicalJson({
		kind: h.kind,
		id: h.id,
		path: h.path ?? null,
		sha256: h.sha256,
		bytes: h.bytes ?? null,
		summary: hasOwn(h, "summary") && h.summary !== undefined ? h.summary : null,
	});
}

function assertHandlePortBinding(handle: ArtifactHandle, expectedFlowId: string, expectedPort: string): void {
	if (!isPlainRecord(handle) || typeof handle.path !== "string" || handle.path.length === 0) {
		throw new WorkflowManagerError("invalid_input", `input port '${expectedPort}' handle is missing path`);
	}
	const parts = handle.path.split("/");
	if (parts.length !== 5 || parts[0] !== expectedFlowId || parts[1] !== "published" || parts[3] !== "payload") {
		throw new WorkflowManagerError(
			"invalid_input",
			`input port '${expectedPort}' handle path is not bound to flow '${expectedFlowId}'`,
		);
	}
	if (parts[4] !== expectedPort) {
		throw new WorkflowManagerError(
			"invalid_input",
			`input port '${expectedPort}' handle was published for port '${parts[4]}'`,
		);
	}
}

function handlePathMatchesPort(handle: unknown, expectedFlowId: string, expectedPort: string): boolean {
	if (!isPlainRecord(handle) || typeof handle.path !== "string" || handle.path.length === 0) return false;
	const parts = handle.path.split("/");
	return parts.length === 5 && parts[0] === expectedFlowId && parts[1] === "published" && parts[3] === "payload" && parts[4] === expectedPort;
}

function resolveWorkflowInputSpec(
	workflow: WorkflowSpec,
	kind: ArtifactKind,
	limitsMaxArtifactBytes: number,
): { maxBytes: number; format?: ArtifactFormat } {
	const declared = isPlainRecord(workflow.artifacts) && hasOwn(workflow.artifacts, kind) ? workflow.artifacts[kind] : undefined;
	const maxBytes = declared?.maxBytes !== undefined ? Math.min(declared.maxBytes, limitsMaxArtifactBytes) : limitsMaxArtifactBytes;
	return { maxBytes, ...(declared?.format !== undefined ? { format: declared.format } : {}) };
}

function validateDeclaredInputArgs(
	declaredInputs: Readonly<Record<string, ArtifactKind>>,
	callerHandles: Readonly<Record<string, ArtifactHandle>> | undefined,
	callerFiles: Readonly<Record<string, string>> | undefined,
): void {
	if (callerHandles !== undefined && !isPlainRecord(callerHandles)) {
		throw new WorkflowManagerError("invalid_input", "inputs must be a plain object keyed by declared input port");
	}
	if (callerFiles !== undefined && !isPlainRecord(callerFiles)) {
		throw new WorkflowManagerError("invalid_input", "inputFiles must be a plain object keyed by declared input port");
	}
	if (callerHandles) {
		for (const port of Object.keys(callerHandles)) {
			if (!SAFE_INPUT_PORT_PATTERN.test(port)) {
				throw new WorkflowManagerError("invalid_input", `invalid input port name '${port}'`);
			}
			if (!hasOwn(declaredInputs, port)) {
				throw new WorkflowManagerError("invalid_input", `undeclared workflow input port '${port}' in inputs`);
			}
			if (!isPlainRecord(callerHandles[port])) {
				throw new WorkflowManagerError("invalid_input", `input port '${port}' handle must be a plain object`);
			}
		}
	}
	if (callerFiles) {
		for (const port of Object.keys(callerFiles)) {
			if (!SAFE_INPUT_PORT_PATTERN.test(port)) {
				throw new WorkflowManagerError("invalid_input", `invalid input port name '${port}'`);
			}
			if (!hasOwn(declaredInputs, port)) {
				throw new WorkflowManagerError("invalid_input", `undeclared workflow input port '${port}' in inputFiles`);
			}
			const filePath = callerFiles[port];
			if (typeof filePath !== "string" || filePath.length === 0 || CONTROL_CHAR_PATTERN.test(filePath)) {
				throw new WorkflowManagerError("invalid_input", `inputFiles['${port}'] must be a non-empty file path without control characters`);
			}
			if (callerHandles && hasOwn(callerHandles, port)) {
				throw new WorkflowManagerError("invalid_input", `input port '${port}' cannot be supplied in both inputs and inputFiles`);
			}
		}
	}
}

function classifyEntityLiveness(
	pid: number | undefined,
	pgid: number | undefined,
	ownerHost: string | undefined,
	spawnState: AttemptSpawnState | undefined,
	currentHost: string,
): WorkflowChildLiveness {
	if (ownerHost !== undefined && ownerHost !== currentHost) return "unknown";
	if (pid !== undefined || pgid !== undefined) {
		const probed = probeProcessOrGroupLiveness(pid, pgid, ownerHost, currentHost);
		if (probed === "alive") return "alive";
		if (probed === "dead") return "exited";
		return "unknown";
	}
	if (spawnState === "reserved") return "never_spawned";
	return "unresolved";
}

function readFlowOwnershipReadOnly(lockPath: string): WorkflowOwnershipStatus {
	const currentHost = hostname();
	const parentDir = path.dirname(lockPath);
	let parentSt: fs.Stats | undefined;
	try {
		parentSt = fs.lstatSync(parentDir, { throwIfNoEntry: false });
	} catch {
		return { state: "unknown", lockPath, isCurrentProcess: false, reason: "lock_parent_unreadable" };
	}
	if (!parentSt) return { state: "none", lockPath, isCurrentProcess: false };
	if (parentSt.isSymbolicLink() || !parentSt.isDirectory()) {
		return { state: "unknown", lockPath, isCurrentProcess: false, reason: "unsafe_lock_dir" };
	}

	let lockSt: fs.Stats | undefined;
	try {
		lockSt = fs.lstatSync(lockPath, { throwIfNoEntry: false });
	} catch {
		return { state: "unknown", lockPath, isCurrentProcess: false, reason: "lock_entry_unreadable" };
	}
	if (!lockSt) return { state: "none", lockPath, isCurrentProcess: false };
	if (lockSt.isSymbolicLink() || !lockSt.isDirectory()) {
		return { state: "unknown", lockPath, isCurrentProcess: false, reason: "unsafe_lock_entry" };
	}

	const ownerPath = path.join(lockPath, "owner.json");
	let ownerSt: fs.Stats | undefined;
	try {
		ownerSt = fs.lstatSync(ownerPath, { throwIfNoEntry: false });
	} catch {
		return { state: "unknown", lockPath, isCurrentProcess: false, reason: "owner_record_unreadable" };
	}
	if (!ownerSt) {
		return { state: "unknown", lockPath, isCurrentProcess: false, reason: "owner_record_missing" };
	}
	if (ownerSt.isSymbolicLink() || !ownerSt.isFile()) {
		return { state: "unknown", lockPath, isCurrentProcess: false, reason: "owner_record_not_regular" };
	}

	let rawOwner: unknown;
	let fd: number | undefined;
	try {
		fd = fs.openSync(ownerPath, OPEN_READ_FLAGS);
		const fst = fs.fstatSync(fd);
		if (!fst.isFile() || fst.dev !== ownerSt.dev || fst.ino !== ownerSt.ino) {
			return { state: "unknown", lockPath, isCurrentProcess: false, reason: "owner_record_changed" };
		}
		rawOwner = JSON.parse(fs.readFileSync(fd, "utf8")) as unknown;
	} catch {
		return { state: "unknown", lockPath, isCurrentProcess: false, reason: "owner_record_invalid" };
	} finally {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				// ignore
			}
		}
	}

	if (
		!isPlainRecord(rawOwner) ||
		typeof rawOwner.pid !== "number" ||
		!Number.isSafeInteger(rawOwner.pid) ||
		rawOwner.pid <= 0 ||
		rawOwner.pid > 0x7fffffff ||
		typeof rawOwner.host !== "string" ||
		typeof rawOwner.createdAt !== "string" ||
		typeof rawOwner.token !== "string" ||
		rawOwner.token.length === 0
	) {
		return { state: "unknown", lockPath, isCurrentProcess: false, reason: "owner_record_invalid" };
	}

	const pid = rawOwner.pid;
	const host = rawOwner.host;
	const createdAt = rawOwner.createdAt;
	if (host !== currentHost) {
		return { state: "unknown", lockPath, pid, host, createdAt, isCurrentProcess: false, reason: "remote_host" };
	}
	try {
		process.kill(pid, 0);
		return { state: "live", lockPath, pid, host, createdAt, isCurrentProcess: pid === process.pid };
	} catch (error) {
		const code = errnoCode(error);
		if (code === "ESRCH") {
			return { state: "orphaned", lockPath, pid, host, createdAt, isCurrentProcess: false, reason: "owner_process_dead" };
		}
		return {
			state: "unknown",
			lockPath,
			pid,
			host,
			createdAt,
			isCurrentProcess: false,
			reason: code === "EPERM" ? "permission_denied" : "signal_probe_error",
		};
	}
}

/**
 * Shared pure Node manager for approved, artifact-only `read_research` workflows.
 *
 * Does not route experiments through ticket publication, never creates target refs,
 * never mutates the live checkout, and never trusts a checkpoint or preview as authority.
 */
export class WorkflowManager {
	readonly repoRoot: string;
	readonly repoId: string;
	readonly paths: WorkflowManagerPaths;
	private readonly forbiddenRoots: readonly string[];
	private readonly gitMetaRoots: readonly string[];
	private readonly options: WorkflowManagerOptions;
	private readonly env: NodeJS.ProcessEnv;
	private readonly now: () => string;
	private readonly leases: FileLeaseManager;
	private storeLeases?: FileLeaseManager;
	private readonly storeOverride?: Pick<ProjectStore, "isSpecApproved">;
	private readonly activeCancellations = new Map<string, WorkflowCancellationHandle>();

	constructor(repoRoot: string, options: WorkflowManagerOptions = {}) {
		this.options = options;
		this.env = options.env ?? process.env;
		this.now = options.now ?? (() => new Date().toISOString());
		this.storeOverride = options.store;

		const { repoTop, forbiddenRoots, gitMetaRoots } = resolveRepoForbiddenRootsSync(path.resolve(repoRoot));
		this.repoRoot = repoTop;
		this.repoId = resolveRepoId(repoTop);
		this.forbiddenRoots = forbiddenRoots;
		this.gitMetaRoots = gitMetaRoots;

		const stateDir = resolveWorkflowStateDir(options);
		const snapshotsRoot = resolveSnapshotsRoot({
			snapshotsRoot: options.snapshotsRoot,
			stateDir: options.stateDir,
			homeDir: options.homeDir,
			env: this.env,
		});
		const receiptsDir = resolveReceiptsDir({
			receiptsDir: options.receiptsDir,
			stateDir: options.stateDir,
			homeDir: options.homeDir,
			env: this.env,
		});
		const slotsDir = resolveSlotsRoot({
			slotsRoot: options.slotsRoot,
			stateDir: options.stateDir,
			homeDir: options.homeDir,
			env: this.env,
		});
		const policyPath = resolvePolicyPath({
			policyPath: options.policyPath,
			homeDir: options.homeDir,
			env: this.env,
		});
		const flowsRoot = path.join(stateDir, "flows");
		const locksRoot = path.join(stateDir, "locks");
		const repoFlowsDir = path.join(flowsRoot, this.repoId);
		const repoLocksDir = path.join(locksRoot, this.repoId);

		for (const [label, p] of [
			["stateDir", stateDir],
			["snapshotsRoot", snapshotsRoot],
			["receiptsDir", receiptsDir],
			["slotsDir", slotsDir],
			["policyPath", policyPath],
			["flowsRoot", flowsRoot],
			["locksRoot", locksRoot],
			["repoFlowsDir", repoFlowsDir],
			["repoLocksDir", repoLocksDir],
		] as const) {
			assertDisjointFromRoots(p, label, this.forbiddenRoots);
		}
		for (const [label, p] of [
			["snapshotsRoot", snapshotsRoot],
			["receiptsDir", receiptsDir],
			["slotsDir", slotsDir],
			["locksRoot", locksRoot],
		] as const) {
			if (pathsOverlap(flowsRoot, p)) {
				throw new WorkflowManagerError("unsafe_path", `flowsRoot '${flowsRoot}' must not overlap ${label} '${p}'`);
			}
		}

		// Refuse pre-existing unsafe directories without creating anything during construction.
		assertExistingDirSafe(stateDir, "stateDir", false);
		assertExistingDirSafe(flowsRoot, "flowsRoot", true);
		assertExistingDirSafe(locksRoot, "locksRoot", true);
		assertExistingDirSafe(repoFlowsDir, "repoFlowsDir", true);
		assertExistingDirSafe(repoLocksDir, "repoLocksDir", true);

		this.paths = Object.freeze({
			stateDir,
			snapshotsRoot,
			receiptsDir,
			slotsDir,
			flowsRoot,
			locksRoot,
			repoFlowsDir,
			repoLocksDir,
			policyPath,
		});
		this.leases = new FileLeaseManager(repoLocksDir);
	}

	/** Computes and validates flow-scoped private paths without creating directories. */
	flowPaths(flowId: string): WorkflowFlowPaths {
		const id = validateFlowId(flowId);
		const flowDir = path.join(this.paths.repoFlowsDir, id);
		const artifactsDir = path.join(flowDir, ARTIFACTS_DIR_NAME);
		const checkpointPath = path.join(flowDir, CHECKPOINT_FILE_NAME);
		const cancelPath = path.join(flowDir, CANCEL_FILE_NAME);

		for (const [label, p] of [
			["flowDir", flowDir],
			["artifactsDir", artifactsDir],
			["checkpointPath", checkpointPath],
			["cancelPath", cancelPath],
		] as const) {
			assertDisjointFromRoots(p, label, this.forbiddenRoots);
		}
		for (const [label, p] of [
			["snapshotsRoot", this.paths.snapshotsRoot],
			["receiptsDir", this.paths.receiptsDir],
			["slotsDir", this.paths.slotsDir],
			["locksRoot", this.paths.locksRoot],
		] as const) {
			if (pathsOverlap(flowDir, p)) {
				throw new WorkflowManagerError("unsafe_path", `flowDir '${flowDir}' must not overlap ${label} '${p}'`);
			}
		}
		assertExistingDirSafe(flowDir, "flowDir", true);
		assertExistingDirSafe(artifactsDir, "artifactsDir", true);
		return { flowDir, artifactsDir, checkpointPath, cancelPath };
	}

	/**
	 * Ensures private owner-only `flowDir` and `artifactsDir` exist outside the checkout
	 * and returns a flow-scoped `FileArtifactStore`.
	 */
	openArtifactStore(flowId: string, maxArtifactBytes?: number): FileArtifactStore {
		const fp = this.flowPaths(flowId);
		ensurePrivateDir(this.paths.stateDir, "stateDir");
		ensurePrivateDir(this.paths.flowsRoot, "flowsRoot");
		ensurePrivateDir(this.paths.repoFlowsDir, "repoFlowsDir");
		ensurePrivateDir(fp.flowDir, "flowDir");
		ensurePrivateDir(fp.artifactsDir, "artifactsDir");
		return createFileArtifactStore({
			flowId,
			rootDir: fp.artifactsDir,
			maxArtifactBytes,
			now: this.now,
		});
	}

	private specStore(): Pick<ProjectStore, "isSpecApproved"> {
		if (this.storeOverride) return this.storeOverride;
		if (!this.storeLeases) {
			this.storeLeases = new FileLeaseManager(resolveGitCommonLocksDir(this.repoRoot));
		}
		return openPresetStore(this.repoRoot, this.storeLeases);
	}

	private openTrustStore() {
		return createTrustStore({
			receiptsDir: this.paths.receiptsDir,
			repoRoot: this.repoRoot,
		});
	}

	private openSlots() {
		return createFileResourceSlotManager({
			slotsDir: this.paths.slotsDir,
			now: this.now,
		});
	}

	private ensureLocksDir(): void {
		ensurePrivateDir(this.paths.stateDir, "stateDir");
		ensurePrivateDir(this.paths.locksRoot, "locksRoot");
		ensurePrivateDir(this.paths.repoLocksDir, "repoLocksDir");
	}

	private ensureFlowDir(flowId: string): WorkflowFlowPaths {
		const fp = this.flowPaths(flowId);
		ensurePrivateDir(this.paths.stateDir, "stateDir");
		ensurePrivateDir(this.paths.flowsRoot, "flowsRoot");
		ensurePrivateDir(this.paths.repoFlowsDir, "repoFlowsDir");
		ensurePrivateDir(fp.flowDir, "flowDir");
		ensurePrivateDir(fp.artifactsDir, "artifactsDir");
		return fp;
	}

	private loadLivePolicy(): WorkflowLocalPolicy {
		try {
			return loadLocalPolicy({
				policyPath: this.paths.policyPath,
				homeDir: this.options.homeDir,
				env: this.env,
				repoRoot: this.repoRoot,
			});
		} catch (error) {
			if (error instanceof PolicyError) {
				throw new WorkflowManagerError(error.code, error.message);
			}
			throw error;
		}
	}

	private async buildAndCheckBundle(input: {
		workflowId: string;
		rev?: string;
		declaredFiles?: readonly string[];
		policy: WorkflowLocalPolicy;
		extraForbiddenBinRoots?: readonly string[];
	}): Promise<{ bundle: ExecutionBundle; pinnedAgentBinaries: Record<string, string> }> {
		let bundle: ExecutionBundle;
		try {
			bundle = await buildExecutionBundle({
				repoRoot: this.repoRoot,
				workflowId: input.workflowId,
				rev: input.rev,
				policy: input.policy,
				declaredFiles: input.declaredFiles,
				snapshotsRoot: this.paths.snapshotsRoot,
				stateDir: this.options.stateDir,
				homeDir: this.options.homeDir,
				env: this.env,
			});
		} catch (error) {
			if (error instanceof BundleError) {
				throw new WorkflowManagerError(error.code, error.message);
			}
			throw error;
		}
		if (bundle.manifest.isolation !== "read_research") {
			throw new WorkflowManagerError(
				"invalid_isolation",
				`workflow '${input.workflowId}' isolation must be 'read_research', got '${String(bundle.manifest.isolation)}'`,
			);
		}
		if (bundle.manifest.repoId !== this.repoId) {
			throw new WorkflowManagerError("repo_mismatch", "built bundle repoId does not match repository identity");
		}
		const forbiddenBinRoots = [...this.forbiddenRoots, ...(input.extraForbiddenBinRoots ?? [])];
		const pinnedAgentBinaries = assertReachableAgentRolesPinned(bundle, input.policy, forbiddenBinRoots);
		return { bundle, pinnedAgentBinaries };
	}

	private verifyAuthorizationOrThrow(
		bundle: ExecutionBundle,
		policy: WorkflowLocalPolicy,
		expectedBundleSha256?: string,
		expectedPolicySha256?: string,
	) {
		if (expectedPolicySha256 !== undefined && bundle.manifest.policySha256 !== expectedPolicySha256) {
			throw new WorkflowManagerError("policy_drift", "live local policy does not match expectedPolicySha256");
		}
		if (expectedBundleSha256 !== undefined && bundle.manifest.bundleSha256 !== expectedBundleSha256) {
			throw new WorkflowManagerError("bundle_drift", "committed workflow bundle does not match expectedBundleSha256");
		}
		const store = this.specStore();
		const trustStore = this.openTrustStore();
		const auth = verifyBundleAuthorization({
			bundle,
			trustStore,
			isSpecApproved: (specId, sha256) => store.isSpecApproved(specId, sha256),
			policy,
			now: this.now(),
		});
		if (!auth.ok) {
			throw new WorkflowManagerError(auth.code, auth.message);
		}
		return auth;
	}

	private readCancelRecord(cancelPath: string, flowId: string): CancelFileRecord | undefined {
		const raw = readPrivateJsonFile(cancelPath, "cancel record");
		if (raw === undefined) return undefined;
		return validateCancelRecord(raw, flowId, this.repoId);
	}

	private readCheckpoint(checkpointPath: string, flowId: string): FlowCheckpoint | undefined {
		const raw = readPrivateJsonFile(checkpointPath, "checkpoint");
		if (raw === undefined) return undefined;
		return validateCheckpointIdentity(raw, flowId, this.repoId);
	}

	private resolveEffectiveLimits(
		bundle: ExecutionBundle,
		policy: WorkflowLocalPolicy,
		requestedMaxConcurrency?: number,
	): { maxConcurrency: number; maxTotalExpansions: number; maxDepth: number; maxArtifactBytes: number } {
		const lim = bundle.manifest.effectiveLimits;
		const bundleConcurrency = lim.maxConcurrency ?? 1;
		if (requestedMaxConcurrency !== undefined && !isPositiveBoundedInt(requestedMaxConcurrency, MAX_CONCURRENCY_LIMIT)) {
			throw new WorkflowManagerError("unsafe_limit", `maxConcurrency must be an integer in [1, ${MAX_CONCURRENCY_LIMIT}]`);
		}
		const maxConcurrency = Math.min(
			requestedMaxConcurrency ?? bundleConcurrency,
			bundleConcurrency,
			policy.limits.maxConcurrency,
		);
		const maxTotalExpansions = Math.min(lim.maxTotalExpansions ?? policy.limits.maxTotalExpansions, policy.limits.maxTotalExpansions);
		const maxDepth = Math.min(lim.maxDepth ?? policy.limits.maxDepth, policy.limits.maxDepth);
		const maxArtifactBytes = Math.min(lim.maxArtifactBytes ?? policy.limits.maxArtifactBytes, policy.limits.maxArtifactBytes);
		return { maxConcurrency, maxTotalExpansions, maxDepth, maxArtifactBytes };
	}

	/**
	 * Builds a freshly checked preview manifest and private snapshot from one committed revision.
	 * Refuses missing `binaryPath` pins on reachable agent roles. Never launches any adapter.
	 */
	async preview(input: WorkflowPreviewInput): Promise<WorkflowPreview> {
		const workflowId = validateWorkflowId(input.workflowId);
		const policy = this.loadLivePolicy();
		const { bundle, pinnedAgentBinaries } = await this.buildAndCheckBundle({
			workflowId,
			rev: input.rev,
			declaredFiles: input.declaredFiles,
			policy,
		});
		const store = this.specStore();
		const trustStore = this.openTrustStore();
		const authorization = verifyBundleAuthorization({
			bundle,
			trustStore,
			isSpecApproved: (specId, sha256) => store.isSpecApproved(specId, sha256),
			policy,
			now: this.now(),
		});
		return {
			repoId: this.repoId,
			repoRoot: this.repoRoot,
			workflowId: bundle.manifest.workflowId,
			commitSha: bundle.manifest.commitSha,
			policyPath: this.paths.policyPath,
			policySha256: bundle.manifest.policySha256,
			manifest: bundle.manifest,
			bundle,
			authorization,
			effectiveLimits: bundle.manifest.effectiveLimits,
			requiredSpecApprovals: bundle.manifest.specs,
			adapters: bundle.manifest.adapters,
			pinnedAgentBinaries,
		};
	}

	private inputForbiddenRoots(): string[] {
		return [
			this.paths.stateDir,
			this.paths.snapshotsRoot,
			this.paths.receiptsDir,
			this.paths.slotsDir,
			this.paths.locksRoot,
			this.paths.flowsRoot,
			this.paths.policyPath,
			...this.gitMetaRoots,
		];
	}

	private async resolveRunInputs(
		flowId: string,
		fp: WorkflowFlowPaths,
		bundle: ExecutionBundle,
		limits: { maxArtifactBytes: number },
		input: WorkflowRunInput,
	): Promise<{ inputs: Record<string, ArtifactHandle>; inputHashes: Record<string, string> }> {
		const declaredInputs = bundle.workflow.inputs;
		validateDeclaredInputArgs(declaredInputs, input.inputs, input.inputFiles);

		const declaredPorts = Object.keys(declaredInputs).sort();
		const pendingFiles: Array<{ port: string; kind: ArtifactKind; bytes: Uint8Array }> = [];
		const verifiedHandles: Record<string, ArtifactHandle> = {};

		// Read-only ArtifactStore instance for pre-verifying caller handles without creating directories.
		const readOnlyArtifacts = createFileArtifactStore({
			flowId,
			rootDir: fp.artifactsDir,
			maxArtifactBytes: limits.maxArtifactBytes,
			now: this.now,
		});
		const forbiddenRoots = this.inputForbiddenRoots();

		for (const port of declaredPorts) {
			const kind = declaredInputs[port]!;
			const hasHandle = input.inputs !== undefined && hasOwn(input.inputs, port);
			const hasFile = input.inputFiles !== undefined && hasOwn(input.inputFiles, port);
			if (!hasHandle && !hasFile) {
				throw new WorkflowManagerError("missing_input", `missing required workflow input port '${port}' (${kind})`);
			}
			const typeSpec = resolveWorkflowInputSpec(bundle.workflow, kind, limits.maxArtifactBytes);
			if (hasFile) {
				const read = readBoundedExternalFile({
					filePath: input.inputFiles![port]!,
					maxBytes: typeSpec.maxBytes,
					port,
					forbiddenRoots,
				});
				if (!read.ok) {
					const code = read.code === "missing_output" ? "missing_input" : "invalid_input";
					throw new WorkflowManagerError(code, `input port '${port}' rejected (${read.code}): ${read.message}`);
				}
				const payloadCheck = validateArtifactPayload({
					bytes: read.bytes,
					kind,
					artifactTypes: bundle.workflow.artifacts,
					defaultMaxBytes: limits.maxArtifactBytes,
					port,
				});
				if (!payloadCheck.ok) {
					throw new WorkflowManagerError("invalid_input", `input port '${port}' rejected (${payloadCheck.code}): ${payloadCheck.message}`);
				}
				pendingFiles.push({ port, kind, bytes: read.bytes });
			} else {
				const handle = input.inputs![port]!;
				assertHandlePortBinding(handle, flowId, port);
				const read = await readOnlyArtifacts.readVerifiedBytes(handle, kind, {
					maxBytes: typeSpec.maxBytes,
					expectedFlowId: flowId,
				});
				if (!read.ok) {
					throw new WorkflowManagerError("invalid_input", `input port '${port}' rejected (${read.code}): ${read.message}`);
				}
				const payloadCheck = validateArtifactPayload({
					bytes: read.bytes,
					kind,
					artifactTypes: bundle.workflow.artifacts,
					defaultMaxBytes: limits.maxArtifactBytes,
					port,
				});
				if (!payloadCheck.ok) {
					throw new WorkflowManagerError("invalid_input", `input port '${port}' rejected (${payloadCheck.code}): ${payloadCheck.message}`);
				}
				verifiedHandles[port] = structuredClone(handle);
			}
		}

		// Publish private copies ONLY after every declared port passed validation.
		if (pendingFiles.length > 0) {
			const writableArtifacts = this.openArtifactStore(flowId, limits.maxArtifactBytes);
			for (const entry of pendingFiles) {
				const pub = await writableArtifacts.publishArtifact({
					port: entry.port,
					kind: entry.kind,
					id: `$in.${entry.port}`,
					data: entry.bytes,
					artifactTypes: bundle.workflow.artifacts,
					defaultMaxBytes: limits.maxArtifactBytes,
					attemptId: "input-seed",
					nodeKey: "$in",
				});
				if (!pub.ok) {
					throw new WorkflowManagerError("invalid_input", `failed to publish input port '${entry.port}' (${pub.code}): ${pub.message}`);
				}
				verifiedHandles[entry.port] = pub.handle;
			}
		}

		return { inputs: verifiedHandles, inputHashes: computeInputHashes(verifiedHandles) };
	}

	private async resolveResumeInputs(
		flowId: string,
		fp: WorkflowFlowPaths,
		bundle: ExecutionBundle,
		limits: { maxArtifactBytes: number },
		checkpoint: FlowCheckpoint,
		input: WorkflowResumeInput,
	): Promise<{ inputs: Record<string, ArtifactHandle>; inputHashes: Record<string, string> }> {
		const declaredInputs = bundle.workflow.inputs;
		validateDeclaredInputArgs(declaredInputs, input.inputs, input.inputFiles);

		const declaredPorts = Object.keys(declaredInputs).sort();
		const readOnlyArtifacts = createFileArtifactStore({
			flowId,
			rootDir: fp.artifactsDir,
			maxArtifactBytes: limits.maxArtifactBytes,
			now: this.now,
		});
		const metaInputsRaw = checkpoint.workflowMeta?.inputs;

		if (metaInputsRaw !== undefined) {
			if (!isPlainRecord(metaInputsRaw)) {
				throw new WorkflowManagerError("checkpoint_mismatch", "checkpoint workflowMeta.inputs must be a plain object");
			}
			for (const port of Object.keys(metaInputsRaw)) {
				if (!hasOwn(declaredInputs, port)) {
					throw new WorkflowManagerError("checkpoint_mismatch", `checkpoint contains undeclared input port '${port}'`);
				}
			}
			const verifiedPersisted: Record<string, ArtifactHandle> = {};
			for (const port of declaredPorts) {
				if (!hasOwn(metaInputsRaw, port)) {
					throw new WorkflowManagerError("checkpoint_mismatch", `checkpoint workflowMeta.inputs is missing declared port '${port}'`);
				}
				const handle = metaInputsRaw[port] as ArtifactHandle;
				if (!isPlainRecord(handle)) {
					throw new WorkflowManagerError("checkpoint_mismatch", `checkpoint workflowMeta.inputs['${port}'] must be a handle object`);
				}
				const kind = declaredInputs[port]!;
				const typeSpec = resolveWorkflowInputSpec(bundle.workflow, kind, limits.maxArtifactBytes);
				assertHandlePortBinding(handle, flowId, port);
				const read = await readOnlyArtifacts.readVerifiedBytes(handle, kind, {
					maxBytes: typeSpec.maxBytes,
					expectedFlowId: flowId,
				});
				if (!read.ok) {
					throw new WorkflowManagerError("invalid_input", `persisted input port '${port}' failed verification (${read.code}): ${read.message}`);
				}
				const payloadCheck = validateArtifactPayload({
					bytes: read.bytes,
					kind,
					artifactTypes: bundle.workflow.artifacts,
					defaultMaxBytes: limits.maxArtifactBytes,
					port,
				});
				if (!payloadCheck.ok) {
					throw new WorkflowManagerError("invalid_input", `persisted input port '${port}' failed payload validation (${payloadCheck.code}): ${payloadCheck.message}`);
				}
				verifiedPersisted[port] = structuredClone(handle);
			}

			const computedHashes = computeInputHashes(verifiedPersisted);
			if (!isPlainRecord(checkpoint.workflowMeta?.inputHashes) || canonicalJson(checkpoint.workflowMeta!.inputHashes) !== canonicalJson(computedHashes)) {
				throw new WorkflowManagerError("checkpoint_mismatch", "checkpoint inputHashes do not match persisted verified input handles");
			}

			// Validate ALL caller-supplied overrides against the verified persisted handles BEFORE any new work.
			if (input.inputs) {
				for (const port of Object.keys(input.inputs)) {
					const supplied = input.inputs[port]!;
					if (canonicalHandleIdentity(supplied) !== canonicalHandleIdentity(verifiedPersisted[port]!)) {
						throw new WorkflowManagerError("checkpoint_mismatch", `caller override inputs['${port}'] does not match persisted verified handle`);
					}
				}
			}
			if (input.inputFiles) {
				const forbiddenRoots = this.inputForbiddenRoots();
				for (const port of Object.keys(input.inputFiles)) {
					const kind = declaredInputs[port]!;
					const typeSpec = resolveWorkflowInputSpec(bundle.workflow, kind, limits.maxArtifactBytes);
					const read = readBoundedExternalFile({
						filePath: input.inputFiles[port]!,
						maxBytes: typeSpec.maxBytes,
						port,
						forbiddenRoots,
					});
					if (!read.ok) {
						const code = read.code === "missing_output" ? "missing_input" : "invalid_input";
						throw new WorkflowManagerError(code, `caller override inputFiles['${port}'] rejected (${read.code}): ${read.message}`);
					}
					const payloadCheck = validateArtifactPayload({
						bytes: read.bytes,
						kind,
						artifactTypes: bundle.workflow.artifacts,
						defaultMaxBytes: limits.maxArtifactBytes,
						port,
					});
					if (!payloadCheck.ok) {
						throw new WorkflowManagerError("invalid_input", `caller override inputFiles['${port}'] rejected (${payloadCheck.code}): ${payloadCheck.message}`);
					}
					const persisted = verifiedPersisted[port]!;
					if (read.sha256 !== persisted.sha256 || (persisted.bytes !== undefined && read.total !== persisted.bytes)) {
						throw new WorkflowManagerError("checkpoint_mismatch", `caller override inputFiles['${port}'] does not match persisted verified input`);
					}
					if (kind === "VerdictRef") {
						const derivedSummary = payloadCheck.verdict && payloadCheck.verdict.summary.length > 0 ? payloadCheck.verdict.summary : undefined;
						if (persisted.summary !== derivedSummary) {
							throw new WorkflowManagerError("checkpoint_mismatch", `caller override inputFiles['${port}'] summary does not match persisted verified input`);
						}
					}
				}
			}

			return { inputs: verifiedPersisted, inputHashes: computedHashes };
		}

		// Legacy checkpoint (no workflowMeta.inputs persisted).
		if (declaredPorts.length === 0) {
			return { inputs: {}, inputHashes: {} };
		}

		const missingPorts: string[] = [];
		const filePortsForLegacy: string[] = [];
		for (const port of declaredPorts) {
			const hasHandle = input.inputs !== undefined && hasOwn(input.inputs, port);
			if (!hasHandle) {
				if (input.inputFiles !== undefined && hasOwn(input.inputFiles, port)) {
					filePortsForLegacy.push(port);
				} else {
					missingPorts.push(port);
				}
			}
		}
		if (filePortsForLegacy.length > 0) {
			throw new WorkflowManagerError(
				"missing_input",
				`legacy checkpoint did not persist flow-bound input handles for port(s) [${filePortsForLegacy.join(", ")}]; supply the original matching 'inputs' handles instead of 'inputFiles' (cannot reconstruct handle identity from a raw file)`,
			);
		}
		if (missingPorts.length > 0) {
			throw new WorkflowManagerError(
				"missing_input",
				`legacy checkpoint did not persist flow-bound input handles for port(s) [${missingPorts.join(", ")}]; supply the original matching 'inputs' handles to resume`,
			);
		}

		const verifiedCaller: Record<string, ArtifactHandle> = {};
		for (const port of declaredPorts) {
			const kind = declaredInputs[port]!;
			const handle = input.inputs![port]!;
			const typeSpec = resolveWorkflowInputSpec(bundle.workflow, kind, limits.maxArtifactBytes);
			assertHandlePortBinding(handle, flowId, port);
			const read = await readOnlyArtifacts.readVerifiedBytes(handle, kind, {
				maxBytes: typeSpec.maxBytes,
				expectedFlowId: flowId,
			});
			if (!read.ok) {
				throw new WorkflowManagerError("invalid_input", `legacy input port '${port}' rejected (${read.code}): ${read.message}`);
			}
			const payloadCheck = validateArtifactPayload({
				bytes: read.bytes,
				kind,
				artifactTypes: bundle.workflow.artifacts,
				defaultMaxBytes: limits.maxArtifactBytes,
				port,
			});
			if (!payloadCheck.ok) {
				throw new WorkflowManagerError("invalid_input", `legacy input port '${port}' rejected (${payloadCheck.code}): ${payloadCheck.message}`);
			}
			verifiedCaller[port] = structuredClone(handle);
		}

		return { inputs: verifiedCaller, inputHashes: computeInputHashes(verifiedCaller) };
	}

	/**
	 * Launches a new approved `read_research` workflow run.
	 * Rebuilds the bundle, re-verifies all reachable spec approvals, matching outside-repo
	 * receipt, live policy hash, and pinned agent binaries before ingesting inputs, creating
	 * a checkpoint, or launching any adapter.
	 */
	async run(input: WorkflowRunInput): Promise<WorkflowRunResult> {
		const flowId = input.flowId !== undefined ? validateFlowId(input.flowId) : randomUUID();
		const workflowId = validateWorkflowId(input.workflowId);
		const fp = this.flowPaths(flowId);

		this.ensureLocksDir();
		const lease = this.leases.tryAcquire(`flow-${flowId}`);
		if (!lease) {
			throw new WorkflowManagerError("flow_busy", `flow '${flowId}' is already owned by another controller`);
		}
		try {
			if (fs.lstatSync(fp.checkpointPath, { throwIfNoEntry: false })) {
				throw new WorkflowManagerError("flow_exists", `flow '${flowId}' already has a checkpoint; use resume()`);
			}

			const policy = this.loadLivePolicy();
			const { bundle } = await this.buildAndCheckBundle({
				workflowId,
				rev: input.rev,
				declaredFiles: input.declaredFiles,
				policy,
				extraForbiddenBinRoots: [fp.artifactsDir],
			});
			const auth = this.verifyAuthorizationOrThrow(bundle, policy, input.expectedBundleSha256, input.expectedPolicySha256);
			const limits = this.resolveEffectiveLimits(bundle, policy, input.maxConcurrency);
			const { inputs, inputHashes } = await this.resolveRunInputs(flowId, fp, bundle, limits, input);
			const cancelRecord = this.readCancelRecord(fp.cancelPath, flowId);
			const initialCancel = cancelRecord ? cancelRecordToState(cancelRecord) : undefined;

			// Authorization and input validation succeeded; now create private owner-only flow & artifact directories.
			this.ensureFlowDir(flowId);
			const checkpoint = createWorkflowCheckpoint({
				flowId,
				bundle,
				receiptDigest: auth.receipt.digest,
				inputs,
				inputHashes,
				maxConcurrency: limits.maxConcurrency,
				now: this.now(),
			});
			if (initialCancel) {
				checkpoint.workflowMeta!.cancellation = initialCancel;
			}
			return await this.executeWithScheduler({
				flowId,
				fp,
				bundle,
				policy,
				checkpoint,
				inputs,
				receiptDigest: auth.receipt.digest,
				inputHashes,
				limits,
				initialCancel,
			});
		} finally {
			lease.release();
		}
	}

	/**
	 * Reopens and resumes a durable `read_research` flow from its persisted checkpoint.
	 * Never trusts the checkpoint as authority: rebuilds bundle, re-verifies all reachable
	 * spec approvals, receipt, live policy, pinned binaries, persisted flow-bound input
	 * handles, caller overrides, and strict bound compatibility before dispatching any node.
	 */
	async resume(input: WorkflowResumeInput): Promise<WorkflowRunResult> {
		const flowId = validateFlowId(input.flowId);
		const fp = this.flowPaths(flowId);

		this.ensureLocksDir();
		const lease = this.leases.tryAcquire(`flow-${flowId}`);
		if (!lease) {
			throw new WorkflowManagerError("flow_busy", `flow '${flowId}' is already owned by another controller`);
		}
		try {
			const checkpoint = this.readCheckpoint(fp.checkpointPath, flowId);
			if (!checkpoint) {
				throw new WorkflowManagerError("flow_not_found", `no checkpoint found for flow '${flowId}'`);
			}
			if (input.workflowId !== undefined && input.workflowId !== checkpoint.workflowId) {
				throw new WorkflowManagerError(
					"checkpoint_mismatch",
					`requested workflowId '${input.workflowId}' does not match checkpoint workflowId '${checkpoint.workflowId}'`,
				);
			}
			const workflowId = validateWorkflowId(input.workflowId ?? checkpoint.workflowId);
			const recordedCommitSha = checkpoint.workflowMeta?.commitSha;
			if (typeof recordedCommitSha !== "string" || recordedCommitSha.length === 0) {
				throw new WorkflowManagerError("checkpoint_mismatch", "checkpoint is missing workflowMeta.commitSha");
			}
			const rev = input.rev ?? recordedCommitSha;

			const policy = this.loadLivePolicy();
			const { bundle } = await this.buildAndCheckBundle({
				workflowId,
				rev,
				declaredFiles: input.declaredFiles,
				policy,
				extraForbiddenBinRoots: [fp.artifactsDir],
			});
			const auth = this.verifyAuthorizationOrThrow(bundle, policy, input.expectedBundleSha256, input.expectedPolicySha256);
			const limits = this.resolveEffectiveLimits(bundle, policy, input.maxConcurrency);
			const { inputs, inputHashes } = await this.resolveResumeInputs(flowId, fp, bundle, limits, checkpoint, input);
			const compat = checkBoundCheckpointCompatibility(checkpoint, {
				flowId,
				workflowId: bundle.manifest.workflowId,
				workflowSha256: bundle.manifest.workflowSha256,
				isolation: "read_research",
				repoId: bundle.manifest.repoId,
				commitSha: bundle.manifest.commitSha,
				bundleSha256: bundle.manifest.bundleSha256,
				policySha256: bundle.manifest.policySha256,
				receiptDigest: auth.receipt.digest,
				inputHashes,
			});
			if (!compat.ok) {
				throw new WorkflowManagerError(compat.code, compat.message);
			}

			// Verify deterministic attempt IDs and (when completed) internal evidence completeness/consistency
			// BEFORE creating directories, verifying completed outputs, or dispatching any new work.
			const evidenceCheck = validateCheckpointEvidence(checkpoint, this.repoId, {
				enforceCompletedCompleteness: checkpoint.status === "completed",
			});
			if (evidenceCheck.issues.length > 0) {
				const first = evidenceCheck.issues[0]!;
				throw new WorkflowManagerError("checkpoint_mismatch", `${first.code}: ${first.message}`);
			}
			if (checkpoint.status === "completed") {
				const specCheck = verifyCompletedCheckpointAgainstSnapshot(this.paths.snapshotsRoot, this.repoId, checkpoint);
				if (specCheck.issues.length > 0) {
					const first = specCheck.issues[0]!;
					throw new WorkflowManagerError("checkpoint_mismatch", `${first.code}: ${first.message}`);
				}
			}

			const cancelRecord = this.readCancelRecord(fp.cancelPath, flowId);
			const existingCancel = checkpoint.workflowMeta?.cancellation?.cancelled ? checkpoint.workflowMeta.cancellation : undefined;
			const initialCancel = cancelRecord ? cancelRecordToState(cancelRecord) : existingCancel;

			this.ensureFlowDir(flowId);
			if (checkpoint.status === "completed") {
				const verified = await this.verifyCompletedCheckpoint({
					flowId,
					fp,
					bundle,
					checkpoint,
					inputs,
					receiptDigest: auth.receipt.digest,
					inputHashes,
					limits,
				});
				return verified.result;
			}
			return await this.executeWithScheduler({
				flowId,
				fp,
				bundle,
				policy,
				checkpoint,
				inputs,
				receiptDigest: auth.receipt.digest,
				inputHashes,
				limits,
				initialCancel,
			});
		} finally {
			lease.release();
		}
	}

	/**
	 * Verifies an already-completed checkpoint in read-only, reuse-only mode using the
	 * scheduler's own bundle, graph, input, checkpoint, attempt, and artifact verification.
	 * Prevents late/racing cancel records from aborting or mutating verified completed work
	 * while failing closed on tampered artifacts, forged checkpoints, or incomplete nodes.
	 */
	private async verifyCompletedCheckpoint(args: {
		flowId: string;
		fp: WorkflowFlowPaths;
		bundle: ExecutionBundle;
		checkpoint: FlowCheckpoint;
		inputs: Readonly<Record<string, ArtifactHandle>>;
		receiptDigest: string;
		inputHashes: Readonly<Record<string, string>>;
		limits: { maxConcurrency: number; maxTotalExpansions: number; maxDepth: number; maxArtifactBytes: number };
	}): Promise<
		| { kind: "completed"; result: WorkflowRunResult }
		| { kind: "other"; result: WorkflowRunResult }
	> {
		const { flowId, fp, bundle, checkpoint, inputs, receiptDigest, inputHashes, limits } = args;
		const verifyCp = structuredClone(checkpoint);
		const artifacts = createFileArtifactStore({
			flowId,
			rootDir: fp.artifactsDir,
			maxArtifactBytes: limits.maxArtifactBytes,
			now: this.now,
		});
		const innerLedger = new CheckpointAttemptLedger({
			checkpoint: verifyCp,
			persist: async () => undefined,
			now: this.now,
		});
		const readOnlyAttempts = {
			recordIntent: async () => {
				throw new IncompleteCompletedFlowError("completed checkpoint requires a new attempt");
			},
			updateAttempt: (attemptId: string, patch: Partial<AttemptRecord>) => innerLedger.updateAttempt(attemptId, patch),
			getAttempt: (attemptId: string) => innerLedger.getAttempt(attemptId),
			listNodeAttempts: (fId: string, nodeKey: string) => innerLedger.listNodeAttempts(fId, nodeKey),
			listOpenAttempts: (fId: string) => innerLedger.listOpenAttempts(fId),
		};
		const realSlots = this.openSlots();
		const pendingTerminalReleases: Array<{
			leaseId: string;
			expectedRepoId: string;
			expectedFlowId: string;
			expectedAttemptId: string;
			expectedResourceName?: string;
			note: string;
			at: string;
		}> = [];
		const readOnlySlots = {
			tryAcquire: async () => {
				throw new IncompleteCompletedFlowError("completed checkpoint attempted to acquire a resource slot");
			},
			acquire: async () => {
				throw new IncompleteCompletedFlowError("completed checkpoint attempted to acquire a resource slot");
			},
			listLeases: (repoId: string, resourceName?: string) => realSlots.listLeases(repoId, resourceName),
			reconcileLease: async () => {
				throw new IncompleteCompletedFlowError("completed checkpoint attempted to reconcile a resource slot");
			},
			releaseExitedLease: async (req: {
				leaseId: string;
				expectedRepoId: string;
				expectedFlowId: string;
				expectedAttemptId: string;
				expectedResourceName?: string;
				note: string;
				at: string;
			}) => {
				pendingTerminalReleases.push(req);
				return true;
			},
		};
		const refuseCommand = {
			run: async () => {
				throw new IncompleteCompletedFlowError("completed checkpoint attempted to run a command adapter");
			},
		};
		const refuseAgent = {
			run: async () => {
				throw new IncompleteCompletedFlowError("completed checkpoint attempted to run an agent adapter");
			},
		};
		const scheduler = new WorkflowScheduler({
			maxConcurrency: limits.maxConcurrency,
			maxTotalExpansions: limits.maxTotalExpansions,
			maxDepth: limits.maxDepth,
			bundle,
			artifacts,
			attempts: readOnlyAttempts,
			slots: readOnlySlots,
			cancellation: createCancellationHandle(undefined, this.now),
			commandRunner: refuseCommand,
			agentRunner: refuseAgent,
			now: this.now,
		});

		try {
			const res = await scheduler.run({
				flowId,
				checkpoint: verifyCp,
				inputs,
				receiptDigest,
				inputHashes,
				onCheckpoint: async () => undefined,
			});
			// Only reclaim stranded terminal leases AFTER the entire completed checkpoint verifies cleanly.
			if (res.status === "completed" && pendingTerminalReleases.length > 0) {
				for (const req of pendingTerminalReleases) {
					try {
						await realSlots.releaseExitedLease(req);
					} catch (error) {
						return {
							kind: "other",
							result: {
								flowId,
								repoId: bundle.manifest.repoId,
								workflowId: bundle.manifest.workflowId,
								commitSha: bundle.manifest.commitSha,
								bundleSha256: bundle.manifest.bundleSha256,
								policySha256: bundle.manifest.policySha256,
								receiptDigest,
								status: "needs_you",
								checkpoint,
								outputs: res.outputs,
								issues: res.issues,
								error: `stranded_lease_recovery_failed: ${errorMessage(error)}`,
								artifactsDir: fp.artifactsDir,
								checkpointPath: fp.checkpointPath,
							},
						};
					}
				}
			}
			const wrapped: WorkflowRunResult = {
				flowId,
				repoId: bundle.manifest.repoId,
				workflowId: bundle.manifest.workflowId,
				commitSha: bundle.manifest.commitSha,
				bundleSha256: bundle.manifest.bundleSha256,
				policySha256: bundle.manifest.policySha256,
				receiptDigest,
				status: res.status,
				checkpoint: res.status === "completed" ? checkpoint : res.checkpoint,
				outputs: res.outputs,
				issues: res.issues,
				...(res.error !== undefined ? { error: res.error } : {}),
				artifactsDir: fp.artifactsDir,
				checkpointPath: fp.checkpointPath,
			};
			return res.status === "completed"
				? { kind: "completed", result: wrapped }
				: { kind: "other", result: wrapped };
		} catch (error) {
			if (error instanceof IncompleteCompletedFlowError) {
				throw new WorkflowManagerError(
					"checkpoint_mismatch",
					`completed checkpoint is inconsistent or incomplete and cannot be re-executed: ${error.message}`,
				);
			}
			throw error;
		}
	}

	private async executeWithScheduler(args: {
		flowId: string;
		fp: WorkflowFlowPaths;
		bundle: ExecutionBundle;
		policy: WorkflowLocalPolicy;
		checkpoint: FlowCheckpoint;
		inputs: Readonly<Record<string, ArtifactHandle>>;
		receiptDigest: string;
		inputHashes: Readonly<Record<string, string>>;
		limits: { maxConcurrency: number; maxTotalExpansions: number; maxDepth: number; maxArtifactBytes: number };
		initialCancel?: WorkflowCancellationState;
	}): Promise<WorkflowRunResult> {
		const { flowId, fp, bundle, policy, checkpoint, inputs, receiptDigest, inputHashes, limits, initialCancel } = args;

		const cancellation = createCancellationHandle(initialCancel, this.now);
		this.activeCancellations.set(flowId, cancellation);

		const pollCancel = (): void => {
			if (cancellation.signal.aborted) return;
			try {
				const rec = this.readCancelRecord(fp.cancelPath, flowId);
				if (rec) {
					cancellation.requestCancel(rec.reason, rec.requestedBy);
				}
			} catch {
				// Ignore transient/malformed cancel file during polling without losing lock.
			}
		};
		const timer = setInterval(pollCancel, CANCEL_POLL_INTERVAL_MS);
		timer.unref?.();

		let persistChain = Promise.resolve();
		const runSerialized = <T>(fn: () => Promise<T>): Promise<T> => {
			const next = persistChain.then(fn, fn);
			persistChain = next.then(() => undefined, () => undefined);
			return next;
		};
		const writeCheckpointNow = async (snapshot: FlowCheckpoint): Promise<void> => {
			pollCancel();
			writeAtomicPrivateJson(fp.checkpointPath, snapshot);
		};
		const persistCheckpoint = (_snapshot: FlowCheckpoint): Promise<void> =>
			runSerialized(async () => {
				// Always write the latest serialized in-memory checkpoint so an earlier
				// scheduler clone can never overwrite newer ledger/attempt mutations.
				await writeCheckpointNow(structuredClone(checkpoint));
			});

		try {
			const artifacts = createFileArtifactStore({
				flowId,
				rootDir: fp.artifactsDir,
				maxArtifactBytes: limits.maxArtifactBytes,
				now: this.now,
			});
			const attempts = new CheckpointAttemptLedger({
				checkpoint,
				// Ledger executes flush() while already inside runSerialized; write directly
				// to avoid re-entrant deadlock while preserving strict ordering and atomicity.
				persist: writeCheckpointNow,
				runSerialized,
				now: this.now,
			});
			const slots = this.openSlots();
			const commandRunner = createCommandAdapterRunner({ repoRoot: this.repoRoot });
			// Always use the trusted default runner registry (no createRegistry override, no parent env mutation).
			const agentRunner = createAgentAdapterRunner({
				policy,
				repoRoot: this.repoRoot,
				snapshotsRoot: this.paths.snapshotsRoot,
				env: this.env,
			});

			const scheduler = new WorkflowScheduler({
				maxConcurrency: limits.maxConcurrency,
				maxTotalExpansions: limits.maxTotalExpansions,
				maxDepth: limits.maxDepth,
				bundle,
				artifacts,
				attempts,
				slots,
				cancellation,
				commandRunner,
				agentRunner,
				now: this.now,
			});

			pollCancel();
			const result = await scheduler.run({
				flowId,
				checkpoint,
				inputs,
				receiptDigest,
				inputHashes,
				onCheckpoint: persistCheckpoint,
			});
			await persistChain;
			return {
				flowId,
				repoId: bundle.manifest.repoId,
				workflowId: bundle.manifest.workflowId,
				commitSha: bundle.manifest.commitSha,
				bundleSha256: bundle.manifest.bundleSha256,
				policySha256: bundle.manifest.policySha256,
				receiptDigest,
				status: result.status,
				checkpoint: result.checkpoint,
				outputs: result.outputs,
				issues: result.issues,
				...(result.error !== undefined ? { error: result.error } : {}),
				artifactsDir: fp.artifactsDir,
				checkpointPath: fp.checkpointPath,
			};
		} finally {
			clearInterval(timer);
			this.activeCancellations.delete(flowId);
		}
	}

	private inspectStatusFlowPaths(flowId: string): { fp: WorkflowFlowPaths; artifactsDirUnsafeMessage?: string } {
		const id = validateFlowId(flowId);
		const flowDir = path.join(this.paths.repoFlowsDir, id);
		const artifactsDir = path.join(flowDir, ARTIFACTS_DIR_NAME);
		const checkpointPath = path.join(flowDir, CHECKPOINT_FILE_NAME);
		const cancelPath = path.join(flowDir, CANCEL_FILE_NAME);

		for (const [label, p] of [
			["flowDir", flowDir],
			["artifactsDir", artifactsDir],
			["checkpointPath", checkpointPath],
			["cancelPath", cancelPath],
		] as const) {
			assertDisjointFromRoots(p, label, this.forbiddenRoots);
		}
		for (const [label, p] of [
			["snapshotsRoot", this.paths.snapshotsRoot],
			["receiptsDir", this.paths.receiptsDir],
			["slotsDir", this.paths.slotsDir],
			["locksRoot", this.paths.locksRoot],
		] as const) {
			if (pathsOverlap(flowDir, p)) {
				throw new WorkflowManagerError("unsafe_path", `flowDir '${flowDir}' must not overlap ${label} '${p}'`);
			}
		}
		assertExistingDirSafe(flowDir, "flowDir", true);
		let artifactsDirUnsafeMessage: string | undefined;
		try {
			assertExistingDirSafe(artifactsDir, "artifactsDir", true);
		} catch (error) {
			artifactsDirUnsafeMessage = errorMessage(error);
		}
		return { fp: { flowDir, artifactsDir, checkpointPath, cancelPath }, artifactsDirUnsafeMessage };
	}

	private verifyStatusArtifactsReadOnly(
		flowId: string,
		artifactsDir: string,
		artifactsDirUnsafeMessage: string | undefined,
		checkpoint: FlowCheckpoint,
		allAttempts: readonly AttemptRecord[],
	): WorkflowArtifactIntegrityStatus {
		const issues: WorkflowArtifactIssue[] = [];
		const unverifiedReasons: string[] = [];
		let checkedInputs = 0;
		let verifiedInputs = 0;
		let checkedOutputs = 0;
		let verifiedOutputs = 0;

		const evidenceCheck = validateCheckpointEvidence(checkpoint, this.repoId, {
			enforceCompletedCompleteness: checkpoint.status === "completed",
		});
		issues.push(...evidenceCheck.issues);
		unverifiedReasons.push(...evidenceCheck.unverifiedReasons);

		if (checkpoint.status === "completed") {
			const specCheck = verifyCompletedCheckpointAgainstSnapshot(this.paths.snapshotsRoot, this.repoId, checkpoint);
			issues.push(...specCheck.issues);
			unverifiedReasons.push(...specCheck.unverifiedReasons);
		}

		if (artifactsDirUnsafeMessage !== undefined) {
			issues.push({ scope: "output", name: "*", code: "unsafe_path", message: artifactsDirUnsafeMessage });
			return { state: "failed", checkedInputs, verifiedInputs, checkedOutputs, verifiedOutputs, issues, unverifiedReasons };
		}

		const artifacts = createFileArtifactStore({
			flowId,
			rootDir: artifactsDir,
			maxArtifactBytes: MAX_ARTIFACT_BYTES_LIMIT,
			now: this.now,
		});

		const verifiedCache = new Map<string, { ok: boolean; code?: string; message?: string; verdict?: unknown }>();
		const checkHandle = (handle: unknown, expectedPort?: string) => {
			if (!isPlainRecord(handle) || !isValidArtifactKind(handle.kind)) {
				return { ok: false, code: "bad_kind", message: "artifact handle has invalid or missing kind" };
			}
			const artHandle = handle as unknown as ArtifactHandle;
			if (expectedPort !== undefined && !handlePathMatchesPort(artHandle, flowId, expectedPort)) {
				return { ok: false, code: "invalid_handle", message: `artifact handle path does not match declared input port '${expectedPort}'` };
			}
			const cacheKey = canonicalHandleIdentity(artHandle);
			const cached = verifiedCache.get(cacheKey);
			if (cached) return cached;
			const res = artifacts.verifyHandle(artHandle, artHandle.kind, { expectedFlowId: flowId });
			const entry = res.ok
				? { ok: true, verdict: res.verdict }
				: { ok: false, code: res.code, message: res.message };
			verifiedCache.set(cacheKey, entry);
			return entry;
		};

		// 1. Verify persisted input handles (or note unverified legacy input checkpoints).
		const metaInputs = checkpoint.workflowMeta?.inputs;
		const metaInputHashes = checkpoint.workflowMeta?.inputHashes;
		if (metaInputs !== undefined) {
			if (!isPlainRecord(metaInputs)) {
				issues.push({ scope: "input", name: "*", code: "invalid_handle", message: "checkpoint workflowMeta.inputs must be a plain object" });
			} else {
				const validInputHandles: Record<string, ArtifactHandle> = {};
				for (const port of Object.keys(metaInputs).sort()) {
					checkedInputs++;
					const rawHandle = metaInputs[port];
					const check = checkHandle(rawHandle, port);
					if (!check.ok) {
						issues.push({ scope: "input", name: port, code: check.code ?? "invalid_handle", message: check.message ?? "input verification failed" });
					} else {
						verifiedInputs++;
						validInputHandles[port] = rawHandle as unknown as ArtifactHandle;
					}
				}
				if (isPlainRecord(metaInputHashes) && Object.keys(validInputHandles).length === Object.keys(metaInputs).length) {
					if (canonicalJson(computeInputHashes(validInputHandles)) !== canonicalJson(metaInputHashes)) {
						issues.push({ scope: "input", name: "*", code: "hash_mismatch", message: "checkpoint inputHashes do not match persisted input handles" });
					}
				} else if (metaInputHashes === undefined) {
					unverifiedReasons.push("input_hashes_missing");
				}
			}
		} else if (isPlainRecord(metaInputHashes) && Object.keys(metaInputHashes).length > 0) {
			unverifiedReasons.push("legacy_inputs_not_persisted");
		} else if (metaInputHashes === undefined) {
			unverifiedReasons.push("input_hashes_missing");
		}

		// 2. Verify recorded node outputs.
		const nodeKeys = isPlainRecord(checkpoint.nodes) ? Object.keys(checkpoint.nodes).sort() : [];
		for (const nodeId of nodeKeys) {
			const nodeState = checkpoint.nodes[nodeId];
			if (!isPlainRecord(nodeState) || !isPlainRecord(nodeState.outputs)) continue;
			for (const port of Object.keys(nodeState.outputs).sort()) {
				checkedOutputs++;
				const check = checkHandle(nodeState.outputs[port]);
				if (!check.ok) {
					issues.push({
						scope: "output",
						name: `${nodeId}.${port}`,
						code: check.code ?? "invalid_handle",
						message: check.message ?? "output verification failed",
					});
				} else {
					verifiedOutputs++;
				}
			}
		}

		// 3. Verify recorded terminal attempt outputs and verdicts.
		for (const att of allAttempts) {
			if (att.status !== "succeeded" && att.status !== "rejected") continue;
			if (!isPlainRecord(att.outputs)) continue;
			for (const port of Object.keys(att.outputs).sort()) {
				checkedOutputs++;
				const rawHandle = att.outputs[port];
				const check = checkHandle(rawHandle);
				if (!check.ok) {
					issues.push({
						scope: "output",
						name: `${att.identity.nodeKey}[${att.identity.attemptId}].${port}`,
						code: check.code ?? "invalid_handle",
						message: check.message ?? "attempt output verification failed",
					});
				} else {
					verifiedOutputs++;
					if (
						att.verdict !== undefined &&
						isPlainRecord(rawHandle) &&
						rawHandle.kind === "VerdictRef" &&
						port === "verdict" &&
						check.verdict !== undefined &&
						canonicalJson(check.verdict) !== canonicalJson(att.verdict)
					) {
						issues.push({
							scope: "output",
							name: `${att.identity.nodeKey}[${att.identity.attemptId}].${port}`,
							code: "invalid_verdict",
							message: "attempt recorded verdict does not match verified VerdictRef artifact",
						});
					}
				}
			}
		}

		if (issues.length > 0) {
			return { state: "failed", checkedInputs, verifiedInputs, checkedOutputs, verifiedOutputs, issues, unverifiedReasons };
		}
		if (checkpoint.status === "completed" && nodeKeys.length === 0 && checkedInputs === 0 && checkedOutputs === 0) {
			unverifiedReasons.push("no_recorded_nodes");
		}
		if (unverifiedReasons.length > 0) {
			return { state: "unverified", checkedInputs, verifiedInputs, checkedOutputs, verifiedOutputs, issues, unverifiedReasons };
		}
		return { state: "verified", checkedInputs, verifiedInputs, checkedOutputs, verifiedOutputs, issues, unverifiedReasons };
	}

	/**
	 * Strictly read-only status view for a single flow.
	 * Distinguishes recorded outcome vs verified artifact integrity/corruption/unverified,
	 * live vs orphaned/unknown ownership, cancellation requested vs confirmed teardown,
	 * unresolved process identity (including `dispatch_possible`), and retained slot leases.
	 * Never executes adapters, stages files, acquires/reclaims locks or leases, persists, or repairs.
	 */
	async status(flowId: string): Promise<WorkflowStatusResult | undefined> {
		const { fp, artifactsDirUnsafeMessage } = this.inspectStatusFlowPaths(flowId);
		const checkpoint = this.readCheckpoint(fp.checkpointPath, flowId);
		if (!checkpoint) return undefined;

		const cancelRecord = this.readCancelRecord(fp.cancelPath, flowId);
		const cancellation = cancelRecord
			? cancelRecordToState(cancelRecord)
			: checkpoint.workflowMeta?.cancellation ?? { cancelled: false };

		const lockPath = path.join(this.paths.repoLocksDir, `flow-${flowId}.lock`);
		const ownership = readFlowOwnershipReadOnly(lockPath);
		const currentHost = hostname();

		const slots = this.openSlots();
		const activeLeases = (await slots.listLeases(this.repoId)).filter((lease) => lease.flowId === flowId);
		const allAttempts = collectAttemptsFromCheckpoint(checkpoint);
		const attemptsById = new Map(allAttempts.map((a) => [a.identity.attemptId, a]));
		const openAttempts = allAttempts.filter((a) => isOpenAttemptStatus(a.status));
		const uncertainAttempts = allAttempts.filter((a) => a.status === "uncertain" || a.effectUncertain === true);

		const identityEntries: WorkflowProcessIdentityEntry[] = [];
		let unresolvedCount = 0;
		let liveCount = 0;
		let unknownCount = 0;
		let exitedCount = 0;
		const countLiveness = (l: WorkflowChildLiveness): void => {
			if (l === "unresolved") unresolvedCount++;
			else if (l === "alive") liveCount++;
			else if (l === "unknown") unknownCount++;
			else if (l === "exited") exitedCount++;
		};

		const trackedAttemptIds = new Set<string>();
		for (const att of allAttempts) {
			const needsCheck = isOpenAttemptStatus(att.status) || att.status === "uncertain" || att.effectUncertain === true;
			if (!needsCheck) continue;
			trackedAttemptIds.add(att.identity.attemptId);
			const liveness = classifyEntityLiveness(att.pid, att.pgid, currentHost, att.spawnState, currentHost);
			countLiveness(liveness);
			identityEntries.push({
				source: "attempt",
				attemptId: att.identity.attemptId,
				nodeKey: att.identity.nodeKey,
				...(att.spawnState !== undefined ? { spawnState: att.spawnState } : {}),
				...(att.pid !== undefined ? { pid: att.pid } : {}),
				...(att.pgid !== undefined ? { pgid: att.pgid } : {}),
				liveness,
				...(att.errorCode !== undefined ? { reason: att.errorCode } : {}),
			});
		}

		const leaseSummaries: WorkflowRetainedLeaseSummary[] = [];
		let leaseUncertainCount = 0;
		let leaseUnresolvedCount = 0;
		let leaseLiveCount = 0;
		let leaseExitedTerminalCount = 0;
		const resourceNames = new Set<string>();

		for (const lease of activeLeases) {
			resourceNames.add(lease.resourceName);
			const matchedAttempt = attemptsById.get(lease.attemptId);
			const terminalAttempt = matchedAttempt !== undefined && (matchedAttempt.status === "succeeded" || matchedAttempt.status === "rejected");
			const liveness = classifyEntityLiveness(lease.childPid, lease.childPgid, lease.ownerHost, lease.spawnState, currentHost);
			if (lease.uncertain === true) leaseUncertainCount++;
			if (liveness === "unresolved" || liveness === "unknown") leaseUnresolvedCount++;
			if (liveness === "alive") leaseLiveCount++;
			if (liveness === "exited" && terminalAttempt && lease.uncertain !== true) leaseExitedTerminalCount++;

			leaseSummaries.push({
				leaseId: lease.leaseId,
				resourceName: lease.resourceName,
				slotIndex: lease.slotIndex,
				capacity: lease.capacity,
				attemptId: lease.attemptId,
				ownerPid: lease.ownerPid,
				ownerHost: lease.ownerHost,
				...(lease.spawnState !== undefined ? { spawnState: lease.spawnState } : {}),
				...(lease.childPid !== undefined ? { childPid: lease.childPid } : {}),
				...(lease.childPgid !== undefined ? { childPgid: lease.childPgid } : {}),
				uncertain: lease.uncertain === true,
				...(lease.reason !== undefined ? { reason: lease.reason } : {}),
				liveness,
				terminalAttempt,
			});

			countLiveness(liveness);
			identityEntries.push({
				source: "lease",
				attemptId: lease.attemptId,
				...(matchedAttempt ? { nodeKey: matchedAttempt.identity.nodeKey } : {}),
				leaseId: lease.leaseId,
				resourceName: lease.resourceName,
				...(lease.spawnState !== undefined ? { spawnState: lease.spawnState } : {}),
				...(lease.childPid !== undefined ? { pid: lease.childPid } : {}),
				...(lease.childPgid !== undefined ? { pgid: lease.childPgid } : {}),
				ownerHost: lease.ownerHost,
				liveness,
				...(lease.reason !== undefined ? { reason: lease.reason } : {}),
			});
		}

		const retainedCapacity: WorkflowRetainedCapacityStatus = {
			count: leaseSummaries.length,
			resources: [...resourceNames].sort(),
			uncertainCount: leaseUncertainCount,
			unresolvedCount: leaseUnresolvedCount,
			liveCount: leaseLiveCount,
			exitedTerminalCount: leaseExitedTerminalCount,
			leases: leaseSummaries,
		};

		const processIdentity: WorkflowProcessIdentityStatus = {
			unresolvedCount,
			liveCount,
			unknownCount,
			exitedCount,
			entries: identityEntries,
		};

		const artifacts = this.verifyStatusArtifactsReadOnly(flowId, fp.artifactsDir, artifactsDirUnsafeMessage, checkpoint, allAttempts);
		const recordedStatus = checkpoint.status;

		// Derive cancellation requested vs confirmed teardown.
		let teardown: WorkflowTeardownStatus;
		if (!cancellation.cancelled) {
			teardown = { requested: false, state: "not_requested", unconfirmedReasons: [] };
		} else {
			const unconfirmedReasons: string[] = [];
			if (ownership.state === "live") unconfirmedReasons.push("owner_still_alive");
			if (ownership.state === "orphaned") unconfirmedReasons.push("owner_dead_lock_retained");
			if (ownership.state === "unknown") unconfirmedReasons.push(ownership.reason ?? "ownership_unknown");
			if (processIdentity.liveCount > 0) unconfirmedReasons.push("child_still_alive");
			if (processIdentity.unknownCount > 0) unconfirmedReasons.push("child_liveness_unknown");
			if (processIdentity.unresolvedCount > 0) unconfirmedReasons.push("child_identity_unresolved");
			if (retainedCapacity.count > 0) unconfirmedReasons.push("retained_slot_lease");
			if (openAttempts.length > 0) unconfirmedReasons.push("open_attempts_present");
			if (uncertainAttempts.length > 0) unconfirmedReasons.push("uncertain_attempts_present");

			let teardownState: WorkflowTeardownStatus["state"];
			if (
				unconfirmedReasons.length === 0 &&
				(recordedStatus === "aborted" || recordedStatus === "completed" || recordedStatus === "failed")
			) {
				teardownState = "confirmed_stopped";
			} else if (
				ownership.state === "live" &&
				processIdentity.unresolvedCount === 0 &&
				processIdentity.unknownCount === 0 &&
				retainedCapacity.uncertainCount === 0
			) {
				teardownState = "in_progress";
			} else {
				teardownState = "unconfirmed";
			}
			teardown = {
				requested: true,
				state: teardownState,
				...(cancellation.reason !== undefined ? { reason: cancellation.reason } : {}),
				...(cancellation.requestedAt !== undefined ? { requestedAt: cancellation.requestedAt } : {}),
				...(cancellation.requestedBy !== undefined ? { requestedBy: cancellation.requestedBy } : {}),
				unconfirmedReasons,
			};
		}

		// Derive effective recovery status (never presents corruption, orphans, or unresolved dispatch as healthy).
		let effectiveStatus: WorkflowEffectiveStatus;
		if (recordedStatus === "completed") {
			if (artifacts.state === "failed") {
				effectiveStatus = "completed_corrupt";
			} else if (
				artifacts.state === "verified" &&
				retainedCapacity.count === 0 &&
				openAttempts.length === 0 &&
				uncertainAttempts.length === 0
			) {
				effectiveStatus = "completed_verified";
			} else {
				effectiveStatus = "completed_unverified";
			}
		} else if (artifacts.state === "failed") {
			if (recordedStatus === "failed") effectiveStatus = "failed";
			else if (ownership.state === "live") effectiveStatus = cancellation.cancelled ? "cancelling" : "running";
			else effectiveStatus = "needs_you";
		} else if (ownership.state === "live") {
			effectiveStatus = cancellation.cancelled ? "cancelling" : "running";
		} else if (
			uncertainAttempts.length > 0 ||
			retainedCapacity.uncertainCount > 0 ||
			retainedCapacity.unresolvedCount > 0 ||
			processIdentity.unresolvedCount > 0 ||
			processIdentity.liveCount > 0 ||
			processIdentity.unknownCount > 0
		) {
			effectiveStatus = "needs_you";
		} else if (cancellation.cancelled) {
			if (teardown.state === "confirmed_stopped" && recordedStatus === "aborted") effectiveStatus = "aborted";
			else if (teardown.state === "unconfirmed") effectiveStatus = "needs_you";
			else effectiveStatus = "cancelling";
		} else if (recordedStatus === "running") {
			effectiveStatus = ownership.state === "unknown" ? "ownership_unknown" : "orphaned";
		} else if (recordedStatus === "needs_you") {
			effectiveStatus = "needs_you";
		} else if (ownership.state === "unknown") {
			effectiveStatus = "ownership_unknown";
		} else if (ownership.state === "orphaned") {
			effectiveStatus = "orphaned";
		} else {
			effectiveStatus = recordedStatus;
		}

		return {
			flowId,
			repoId: this.repoId,
			workflowId: checkpoint.workflowId,
			status: recordedStatus,
			recordedStatus,
			effectiveStatus,
			ownership,
			teardown,
			artifacts,
			retainedCapacity,
			processIdentity,
			checkpoint,
			artifactsDir: fp.artifactsDir,
			checkpointPath: fp.checkpointPath,
			cancellation,
			activeLeases,
			openAttempts,
			uncertainAttempts,
		};
	}

	/** Lists read-only status views for all recorded `read_research` flows in this repository. */
	async listFlows(): Promise<WorkflowStatusResult[]> {
		if (!assertExistingDirSafe(this.paths.repoFlowsDir, "repoFlowsDir", true)) {
			return [];
		}
		const entries = fs.readdirSync(this.paths.repoFlowsDir, { withFileTypes: true });
		const results: WorkflowStatusResult[] = [];
		for (const entry of entries) {
			if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
			if (!SAFE_FLOW_ID_PATTERN.test(entry.name) || entry.name.includes("..")) continue;
			const st = await this.status(entry.name);
			if (st) results.push(st);
		}
		results.sort((a, b) => b.checkpoint.updatedAt.localeCompare(a.checkpoint.updatedAt) || a.flowId.localeCompare(b.flowId));
		return results;
	}

	/**
	 * Requests cancellation for a flow from the same or a second controller/process.
	 * Never forcibly kills unrelated processes or frees unconfirmed/active resource leases.
	 */
	async cancel(input: WorkflowCancelInput): Promise<WorkflowCancelResult> {
		let fp: WorkflowFlowPaths;
		let flowId: string;
		try {
			flowId = validateFlowId(input.flowId);
			fp = this.flowPaths(flowId);
		} catch (error) {
			return {
				ok: false,
				code: "unsafe_path",
				message: errorMessage(error),
			};
		}
		const reason = input.reason ?? "operator_cancelled";
		if (!VALID_CANCEL_REASONS.has(reason)) {
			return { ok: false, code: "checkpoint_mismatch", message: `invalid cancel reason '${String(reason)}'` };
		}

		const publishCancelRecord = (candidate: CancelFileRecord): { record: CancelFileRecord; created: boolean } => {
			this.ensureFlowDir(flowId);
			const created = writeAtomicExclusivePrivateJson(fp.cancelPath, candidate);
			if (created) return { record: candidate, created: true };
			const winner = this.readCancelRecord(fp.cancelPath, flowId);
			if (!winner) {
				throw new WorkflowManagerError("checkpoint_mismatch", "cancel record disappeared during exclusive publish");
			}
			return { record: winner, created: false };
		};

		this.ensureLocksDir();
		const lease = this.leases.tryAcquire(`flow-${flowId}`);
		if (lease) {
			try {
				// Re-read BOTH cancel record and checkpoint strictly AFTER acquiring the flow lock
				// so a run that finished and released the lock before we acquired it is never
				// overwritten with a stale pre-lock checkpoint snapshot.
				let existingCancel: CancelFileRecord | undefined;
				let checkpoint: FlowCheckpoint | undefined;
				try {
					existingCancel = this.readCancelRecord(fp.cancelPath, flowId);
					checkpoint = this.readCheckpoint(fp.checkpointPath, flowId);
				} catch (error) {
					const code = error instanceof WorkflowManagerError && error.code === "unsafe_path" ? "unsafe_path" : "checkpoint_mismatch";
					return { ok: false, code, message: errorMessage(error) };
				}
				if (!checkpoint && !existingCancel) {
					return { ok: false, code: "flow_not_found", message: `no flow found for '${flowId}'` };
				}
				const priorCpCancel = checkpoint?.workflowMeta?.cancellation?.cancelled ? checkpoint.workflowMeta.cancellation : undefined;
				if (checkpoint?.status === "completed") {
					const existingState: WorkflowCancellationState = existingCancel
						? cancelRecordToState(existingCancel)
						: priorCpCancel ?? { cancelled: false };
					return {
						ok: true,
						flowId,
						repoId: this.repoId,
						alreadyCancelled: Boolean(existingCancel || priorCpCancel),
						activeOwnerDetected: false,
						cancellation: existingState,
					};
				}
				const alreadyCancelled = Boolean(existingCancel || priorCpCancel);
				const candidate: CancelFileRecord = existingCancel ?? {
					v: 1,
					flowId,
					repoId: this.repoId,
					reason: priorCpCancel?.reason ?? reason,
					requestedAt: priorCpCancel?.requestedAt ?? this.now(),
					...((priorCpCancel?.requestedBy ?? input.requestedBy) !== undefined
						? { requestedBy: priorCpCancel?.requestedBy ?? input.requestedBy }
						: {}),
				};
				let record = candidate;
				let created = false;
				if (!existingCancel) {
					try {
						const published = publishCancelRecord(candidate);
						record = published.record;
						created = published.created;
					} catch (error) {
						const code = error instanceof WorkflowManagerError && error.code === "unsafe_path" ? "unsafe_path" : "checkpoint_mismatch";
						return { ok: false, code, message: errorMessage(error) };
					}
				}
				const state = cancelRecordToState(record);
				if (checkpoint && !priorCpCancel) {
					checkpoint.workflowMeta = { ...(checkpoint.workflowMeta ?? {}), cancellation: state };
					if (checkpoint.status === "pending") {
						checkpoint.status = "aborted";
					}
					checkpoint.updatedAt = this.now();
					writeAtomicPrivateJson(fp.checkpointPath, checkpoint);
				}
				this.activeCancellations.get(flowId)?.requestCancel(record.reason, record.requestedBy);
				return {
					ok: true,
					flowId,
					repoId: this.repoId,
					alreadyCancelled: alreadyCancelled || (!existingCancel && !created),
					activeOwnerDetected: false,
					cancellation: state,
				};
			} finally {
				lease.release();
			}
		}

		// Live owner holds the flow lock: publish cancel.json exclusively (never overwriting a
		// competing controller's record) and signal any in-process handle on this instance.
		let existingCancel: CancelFileRecord | undefined;
		let alreadyCancelledFromCheckpoint = false;
		try {
			existingCancel = this.readCancelRecord(fp.cancelPath, flowId);
			const cp = this.readCheckpoint(fp.checkpointPath, flowId);
			alreadyCancelledFromCheckpoint = Boolean(cp?.workflowMeta?.cancellation?.cancelled);
		} catch (error) {
			const code = error instanceof WorkflowManagerError && error.code === "unsafe_path" ? "unsafe_path" : "checkpoint_mismatch";
			return { ok: false, code, message: errorMessage(error) };
		}
		const candidate: CancelFileRecord = existingCancel ?? {
			v: 1,
			flowId,
			repoId: this.repoId,
			reason,
			requestedAt: this.now(),
			...(input.requestedBy !== undefined ? { requestedBy: input.requestedBy } : {}),
		};
		let record = candidate;
		let created = false;
		if (!existingCancel) {
			try {
				const published = publishCancelRecord(candidate);
				record = published.record;
				created = published.created;
			} catch (error) {
				const code = error instanceof WorkflowManagerError && error.code === "unsafe_path" ? "unsafe_path" : "checkpoint_mismatch";
				return { ok: false, code, message: errorMessage(error) };
			}
		}
		this.activeCancellations.get(flowId)?.requestCancel(record.reason, record.requestedBy);
		return {
			ok: true,
			flowId,
			repoId: this.repoId,
			alreadyCancelled: Boolean(existingCancel || alreadyCancelledFromCheckpoint || !created),
			activeOwnerDetected: true,
			cancellation: cancelRecordToState(record),
		};
	}

	/**
	 * Explicitly reconciles an interrupted or uncertain attempt as a human operator.
	 * When clearing a block (`mark_failed_safe_to_retry` or `mark_aborted_safe`), also
	 * finds and reconciles any active resource slot leases matched by `resourceLeaseId`
	 * OR by `(flowId, attemptId)` (covering crashes between slot acquire and `leaseId`
	 * persistence) BEFORE marking the attempt safe.
	 */
	async reconcile(input: WorkflowReconcileInput): Promise<WorkflowReconcileResult> {
		if (input.by !== "human") {
			throw new WorkflowManagerError("reconciliation_unauthorized", "reconciliation must be performed by 'human'");
		}
		if (!VALID_RECONCILE_ACTIONS.has(input.action)) {
			throw new WorkflowManagerError("invalid_reconciliation", `unknown reconciliation action '${String(input.action)}'`);
		}
		if (typeof input.note !== "string" || input.note.trim().length === 0) {
			throw new WorkflowManagerError("invalid_reconciliation", "reconciliation note must be non-empty");
		}
		if (typeof input.nodeKey !== "string" || input.nodeKey.length === 0) {
			throw new WorkflowManagerError("invalid_reconciliation", "nodeKey must be a non-empty string");
		}
		if (typeof input.attemptId !== "string" || input.attemptId.length === 0) {
			throw new WorkflowManagerError("invalid_reconciliation", "attemptId must be a non-empty string");
		}
		const flowId = validateFlowId(input.flowId);
		const fp = this.flowPaths(flowId);
		const at = input.at ?? this.now();

		this.ensureLocksDir();
		const lease = this.leases.tryAcquire(`flow-${flowId}`);
		if (!lease) {
			throw new WorkflowManagerError("flow_busy", `flow '${flowId}' is already owned by another controller`);
		}
		try {
			const checkpoint = this.readCheckpoint(fp.checkpointPath, flowId);
			if (!checkpoint) {
				throw new WorkflowManagerError("flow_not_found", `no checkpoint found for flow '${flowId}'`);
			}
			const attemptsMap = checkpoint.workflowMeta?.attempts;
			const attempt = isPlainRecord(attemptsMap) && hasOwn(attemptsMap, input.attemptId)
				? (attemptsMap[input.attemptId] as unknown as AttemptRecord)
				: undefined;
			if (!attempt) {
				throw new WorkflowManagerError("unknown_attempt", `attempt '${input.attemptId}' not found in flow '${flowId}'`);
			}
			if (attempt.identity.flowId !== flowId || attempt.identity.nodeKey !== input.nodeKey) {
				throw new WorkflowManagerError(
					"identity_mismatch",
					`attempt '${input.attemptId}' does not match (${flowId}, ${input.nodeKey})`,
				);
			}
			if (attempt.status === "succeeded" || attempt.status === "rejected" || attempt.status === "reconciled") {
				throw new WorkflowManagerError(
					"invalid_reconciliation",
					`attempt '${input.attemptId}' is already terminal (${attempt.status})`,
				);
			}

			const slots = this.openSlots();
			const reconciledLeaseIds: string[] = [];
			const reconciledLeaseIdSet = new Set<string>();

			if (input.action !== "keep_blocked") {
				// Check attempt's own recorded provenance first (covers unleased attempts and failed lease registration).
				if (attempt.pid !== undefined || attempt.pgid !== undefined) {
					if (isProcessOrGroupAlive(attempt.pid, attempt.pgid)) {
						throw new WorkflowManagerError(
							"child_still_alive",
							`cannot reconcile attempt '${input.attemptId}' while recorded child ${attempt.pid ?? "?"} (pgid ${attempt.pgid ?? "?"}) may still be alive`,
						);
					}
				} else if (attempt.spawnState !== "reserved") {
					throw new WorkflowManagerError(
						"child_liveness_unknown",
						`cannot reconcile attempt '${input.attemptId}': spawnState '${attempt.spawnState ?? "unknown"}' has no confirmed child identity`,
					);
				}
				const leasesBefore = await slots.listLeases(this.repoId);
				const mismatched = leasesBefore.filter(
					(item) =>
						attempt.resourceLeaseId !== undefined &&
						item.leaseId === attempt.resourceLeaseId &&
						(item.flowId !== flowId || item.attemptId !== input.attemptId),
				);
				if (mismatched.length > 0) {
					throw new WorkflowManagerError(
						"identity_mismatch",
						`attempt '${input.attemptId}' resourceLeaseId '${attempt.resourceLeaseId}' does not belong to (${flowId}, ${input.attemptId})`,
					);
				}
				const matching = leasesBefore.filter(
					(item) => item.flowId === flowId && item.attemptId === input.attemptId,
				);
				// Preflight ALL matched leases BEFORE any release or ledger/checkpoint mutation so
				// reconciliation fails closed while live, remote, or unresolved.
				for (const item of matching) {
					if (isProcessOrGroupAlive(item.childPid, item.childPgid, item.ownerHost)) {
						throw new WorkflowManagerError(
							"child_still_alive",
							`cannot reconcile attempt '${input.attemptId}' while lease '${item.leaseId}' child ${item.childPid ?? "?"} (pgid ${item.childPgid ?? "?"}) on host '${item.ownerHost}' may still be alive`,
						);
					}
					if (item.childPid === undefined && item.childPgid === undefined && item.spawnState !== "reserved") {
						throw new WorkflowManagerError(
							"child_liveness_unknown",
							`cannot reconcile attempt '${input.attemptId}' while lease '${item.leaseId}' has unresolved spawnState '${item.spawnState ?? "unknown"}'`,
						);
					}
				}
				for (const item of matching) {
					try {
						const ok = await slots.reconcileLease({
							leaseId: item.leaseId,
							by: "human",
							note: input.note,
							at,
							expectedRepoId: this.repoId,
							expectedFlowId: flowId,
							expectedAttemptId: input.attemptId,
						});
						if (ok) {
							reconciledLeaseIds.push(item.leaseId);
							reconciledLeaseIdSet.add(item.leaseId);
						}
					} catch (error) {
						rethrowSlotError(error);
					}
				}
				const leasesAfter = await slots.listLeases(this.repoId);
				const mismatchedAfter = leasesAfter.filter(
					(item) =>
						attempt.resourceLeaseId !== undefined &&
						item.leaseId === attempt.resourceLeaseId &&
						(item.flowId !== flowId || item.attemptId !== input.attemptId),
				);
				if (mismatchedAfter.length > 0) {
					throw new WorkflowManagerError(
						"identity_mismatch",
						`attempt '${input.attemptId}' resourceLeaseId '${attempt.resourceLeaseId}' does not belong to (${flowId}, ${input.attemptId})`,
					);
				}
				const stillActive = leasesAfter.filter(
					(item) => item.flowId === flowId && item.attemptId === input.attemptId,
				);
				if (stillActive.length > 0) {
					throw new WorkflowManagerError(
						"lease_still_active",
						`failed to reconcile active resource lease(s) for attempt '${input.attemptId}': ${stillActive.map((l) => l.leaseId).join(", ")}`,
					);
				}
			}

			// Guard reconcileAttempt's second lease lookup so it can never scan other repos
			// or release a mismatched/live/unknown lease that raced in after preflight.
			const guardedSlots = {
				tryAcquire: slots.tryAcquire.bind(slots),
				acquire: slots.acquire.bind(slots),
				listLeases: (repoId: string, resourceName?: string) => slots.listLeases(repoId, resourceName),
				reconcileLease: async (req: {
					leaseId: string;
					by: "human";
					note: string;
					at: string;
					expectedRepoId?: string;
					expectedFlowId?: string;
					expectedAttemptId?: string;
				}) => {
					if (reconciledLeaseIdSet.has(req.leaseId)) {
						return false;
					}
					let ok: boolean;
					try {
						ok = await slots.reconcileLease({
							...req,
							expectedRepoId: this.repoId,
							expectedFlowId: flowId,
							expectedAttemptId: input.attemptId,
						});
					} catch (error) {
						rethrowSlotError(error);
					}
					if (ok) {
						reconciledLeaseIds.push(req.leaseId);
						reconciledLeaseIdSet.add(req.leaseId);
					}
					return ok;
				},
			};

			let persistChain = Promise.resolve();
			const runSerialized = <T>(fn: () => Promise<T>): Promise<T> => {
				const next = persistChain.then(fn, fn);
				persistChain = next.then(() => undefined, () => undefined);
				return next;
			};
			const writeCheckpointNow = async (snapshot: FlowCheckpoint): Promise<void> => {
				writeAtomicPrivateJson(fp.checkpointPath, snapshot);
			};

			const ledger = new CheckpointAttemptLedger({
				checkpoint,
				// Ledger executes flush() while already inside runSerialized; write directly
				// to avoid re-entrant deadlock while preserving strict ordering and atomicity.
				persist: writeCheckpointNow,
				runSerialized,
				now: this.now,
			});
			const updated = await reconcileAttempt(
				ledger,
				guardedSlots,
				{
					flowId,
					nodeKey: input.nodeKey,
					attemptId: input.attemptId,
					action: input.action,
					by: "human",
					note: input.note,
					at,
				},
				{ repoId: this.repoId },
			);

			await runSerialized(async () => {
				const nodeAttempts = collectAttemptsFromCheckpoint(checkpoint).filter((a) => a.identity.nodeKey === input.nodeKey);
				const nodeHasOpenOrUncertain = nodeAttempts.some(
					(a) => a.status === "uncertain" || a.effectUncertain === true || isOpenAttemptStatus(a.status),
				);
				if (input.action === "keep_blocked") {
					checkpoint.nodes[input.nodeKey] = {
						nodeId: input.nodeKey,
						status: "needs_you",
						endedAt: at,
						lastError: `blocked pending human reconciliation: ${input.note}`,
					};
					checkpoint.status = "needs_you";
				} else if (!nodeHasOpenOrUncertain) {
					if (input.action === "mark_failed_safe_to_retry") {
						checkpoint.nodes[input.nodeKey] = {
							nodeId: input.nodeKey,
							status: "pending",
							lastError: `reconciled safe to retry: ${input.note}`,
						};
					} else {
						checkpoint.nodes[input.nodeKey] = {
							nodeId: input.nodeKey,
							status: "failed",
							endedAt: at,
							lastError: `reconciled aborted safe: ${input.note}`,
						};
					}
					const anyStillUncertain = collectAttemptsFromCheckpoint(checkpoint).some(
						(a) => a.status === "uncertain" || a.effectUncertain === true,
					);
					if (checkpoint.status === "needs_you" && !anyStillUncertain) {
						checkpoint.status = "paused";
					}
				}
				checkpoint.updatedAt = at;
				await writeCheckpointNow(structuredClone(checkpoint));
			});
			await persistChain;

			return { attempt: updated, reconciledLeaseIds, checkpoint };
		} finally {
			lease.release();
		}
	}
}
