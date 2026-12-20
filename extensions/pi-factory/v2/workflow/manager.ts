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
import { homedir } from "node:os";
import path from "node:path";

import { FileLeaseManager, resolveGitCommonLocksDir } from "../locks.ts";
import { openPresetStore } from "../presets/index.ts";
import type {
	ArtifactHandle,
	AttemptRecord,
	FlowCheckpoint,
	FlowStatus,
	GraphValidationIssue,
	ProjectStore,
	SubGraphSpec,
	WorkflowCancellationReason,
	WorkflowCancellationState,
	WorkflowSpec,
} from "../types.ts";
import { createAgentAdapterRunner } from "./agent.ts";
import { createFileArtifactStore, type FileArtifactStore } from "./artifacts.ts";
import { CheckpointAttemptLedger, isOpenAttemptStatus, reconcileAttempt } from "./attempts.ts";
import { BundleError, buildExecutionBundle, resolveRepoId, resolveSnapshotsRoot } from "./bundle.ts";
import { createCommandAdapterRunner } from "./command.ts";
import {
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
import { createFileResourceSlotManager, isProcessOrGroupAlive, resolveSlotsRoot } from "./slots.ts";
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
	inputs?: Readonly<Record<string, ArtifactHandle>>;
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
	inputs?: Readonly<Record<string, ArtifactHandle>>;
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

export interface WorkflowStatusResult {
	flowId: string;
	repoId: string;
	workflowId: string;
	status: FlowStatus;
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

function resolveRepoForbiddenRootsSync(repoRoot: string): { repoTop: string; forbiddenRoots: string[] } {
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
	for (const flag of ["--git-dir", "--git-common-dir"] as const) {
		const raw = runGit(["rev-parse", flag]);
		if (raw.length === 0) {
			throw new WorkflowManagerError("unsafe_path", `git rev-parse ${flag} returned empty path for '${repoTop}'`);
		}
		const resolvedDir = path.resolve(repoTop, raw);
		rawRoots.add(resolvedDir);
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
	return { repoTop, forbiddenRoots: [...allRoots] };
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

		const { repoTop, forbiddenRoots } = resolveRepoForbiddenRootsSync(path.resolve(repoRoot));
		this.repoRoot = repoTop;
		this.repoId = resolveRepoId(repoTop);
		this.forbiddenRoots = forbiddenRoots;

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

	/**
	 * Launches a new approved `read_research` workflow run.
	 * Rebuilds the bundle, re-verifies all reachable spec approvals, matching outside-repo
	 * receipt, live policy hash, and pinned agent binaries before creating a checkpoint or
	 * launching any adapter.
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
			const inputs = input.inputs ?? {};
			const inputHashes = computeInputHashes(inputs);
			const cancelRecord = this.readCancelRecord(fp.cancelPath, flowId);
			const initialCancel = cancelRecord ? cancelRecordToState(cancelRecord) : undefined;

			// Authorization succeeded; now create private owner-only flow & artifact directories.
			this.ensureFlowDir(flowId);
			const checkpoint = createWorkflowCheckpoint({
				flowId,
				bundle,
				receiptDigest: auth.receipt.digest,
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
	 * spec approvals, receipt, live policy, pinned binaries, and strict bound compatibility
	 * before dispatching any node.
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
			const inputs = input.inputs ?? {};
			const inputHashes = computeInputHashes(inputs);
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

			const limits = this.resolveEffectiveLimits(bundle, policy, input.maxConcurrency);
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
				if (verified.kind === "completed" || verified.kind === "other") {
					return verified.result;
				}
				// Incomplete checkpoint claiming "completed": re-read cancel state and fall through
				// to executeWithScheduler() (which aborts immediately if cancelled).
				const freshCancel = this.readCancelRecord(fp.cancelPath, flowId);
				const effectiveCancel = freshCancel ? cancelRecordToState(freshCancel) : initialCancel;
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
					initialCancel: effectiveCancel,
				});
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
		| { kind: "incomplete" }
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
				return { kind: "incomplete" };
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

	/** Read-only status view for a single flow, including active slot leases and uncertain attempts. */
	async status(flowId: string): Promise<WorkflowStatusResult | undefined> {
		const fp = this.flowPaths(flowId);
		const checkpoint = this.readCheckpoint(fp.checkpointPath, flowId);
		if (!checkpoint) return undefined;
		const cancelRecord = this.readCancelRecord(fp.cancelPath, flowId);
		const cancellation = cancelRecord
			? cancelRecordToState(cancelRecord)
			: checkpoint.workflowMeta?.cancellation ?? { cancelled: false };
		const slots = this.openSlots();
		const activeLeases = (await slots.listLeases(this.repoId)).filter((lease) => lease.flowId === flowId);
		const allAttempts = collectAttemptsFromCheckpoint(checkpoint);
		const openAttempts = allAttempts.filter((a) => isOpenAttemptStatus(a.status));
		const uncertainAttempts = allAttempts.filter((a) => a.status === "uncertain" || a.effectUncertain === true);
		return {
			flowId,
			repoId: this.repoId,
			workflowId: checkpoint.workflowId,
			status: checkpoint.status,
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
