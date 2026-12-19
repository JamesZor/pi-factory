/**
 * E5-02 repository-scoped local approval receipts and trust verification.
 *
 * A tracked `spec_approve` record is NEVER sufficient proof of local consent.
 * Execution requires BOTH tracked spec approval for every reachable spec AND an
 * intact, private, non-expired local receipt stored outside the repository that
 * matches the exact repository identity, commit, workflow, policy, and bundle hash.
 */
import { randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fchmodSync,
	fstatSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { SPEC_ID_PATTERN } from "../graph/validator.ts";
import { canonicalJson, sha256Hex } from "../types.ts";
import { computeBundleSha256 } from "./bundle.ts";
import type {
	ApprovalReceipt,
	ExecutionBundle,
	ExecutionBundleManifest,
	TrustFailureCode,
	TrustStore,
	TrustVerificationResult,
	WorkflowLocalPolicy,
} from "./contracts.ts";
import { computePolicySha256, isPathInside, validateLocalPolicy } from "./policy.ts";

const RECEIPT_KEYS = new Set([
	"version",
	"receiptId",
	"repoId",
	"commitSha",
	"workflowId",
	"workflowSha256",
	"bundleSha256",
	"policySha256",
	"approvedBy",
	"approvedAt",
	"expiresAt",
	"digest",
]);
const HEX64_PATTERN = /^[0-9a-f]{64}$/;
const COMMIT_SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class TrustError extends Error {
	readonly code: TrustFailureCode;
	constructor(code: TrustFailureCode, message: string) {
		super(message);
		this.name = "TrustError";
		this.code = code;
	}
}

/** Computes the canonical SHA-256 digest of an `ApprovalReceipt` (excluding `digest`). */
export function computeReceiptDigest(receipt: Omit<ApprovalReceipt, "digest"> | ApprovalReceipt): string {
	const rest: Record<string, unknown> = {
		version: receipt.version,
		receiptId: receipt.receiptId,
		repoId: receipt.repoId,
		commitSha: receipt.commitSha,
		workflowId: receipt.workflowId,
		workflowSha256: receipt.workflowSha256,
		bundleSha256: receipt.bundleSha256,
		policySha256: receipt.policySha256,
		approvedBy: receipt.approvedBy,
		approvedAt: receipt.approvedAt,
	};
	if (receipt.expiresAt !== undefined) rest.expiresAt = receipt.expiresAt;
	return sha256Hex(canonicalJson(rest));
}

function isValidIsoTimestamp(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && !CONTROL_CHAR_PATTERN.test(value) && Number.isFinite(Date.parse(value));
}

function validateUnsignedReceipt(raw: unknown): { ok: true; receipt: Omit<ApprovalReceipt, "digest"> } | { ok: false; message: string } {
	if (!isPlainRecord(raw)) return { ok: false, message: "receipt must be a plain object" };
	for (const key of Object.keys(raw)) {
		if (!RECEIPT_KEYS.has(key)) return { ok: false, message: `receipt has unknown field '${key}'` };
	}
	if (raw.version !== 1) return { ok: false, message: "receipt version must be 1" };
	if (typeof raw.receiptId !== "string" || raw.receiptId.length === 0 || CONTROL_CHAR_PATTERN.test(raw.receiptId)) {
		return { ok: false, message: "receipt receiptId must be a non-empty string" };
	}
	if (typeof raw.repoId !== "string" || raw.repoId.length === 0 || CONTROL_CHAR_PATTERN.test(raw.repoId)) {
		return { ok: false, message: "receipt repoId must be a non-empty string" };
	}
	if (typeof raw.commitSha !== "string" || !COMMIT_SHA_PATTERN.test(raw.commitSha)) {
		return { ok: false, message: "receipt commitSha must be a 40- or 64-character lowercase hex SHA" };
	}
	if (typeof raw.workflowId !== "string" || !SPEC_ID_PATTERN.test(raw.workflowId)) {
		return { ok: false, message: "receipt workflowId is invalid" };
	}
	for (const field of ["workflowSha256", "bundleSha256", "policySha256"] as const) {
		if (typeof raw[field] !== "string" || !HEX64_PATTERN.test(raw[field])) {
			return { ok: false, message: `receipt ${field} must be a 64-character lowercase hex SHA-256` };
		}
	}
	if (raw.approvedBy !== "human") {
		return { ok: false, message: "receipt approvedBy must be 'human'" };
	}
	if (!isValidIsoTimestamp(raw.approvedAt)) {
		return { ok: false, message: "receipt approvedAt must be a valid ISO timestamp" };
	}
	if (raw.expiresAt !== undefined && !isValidIsoTimestamp(raw.expiresAt)) {
		return { ok: false, message: "receipt expiresAt must be a valid ISO timestamp" };
	}
	const receipt: Omit<ApprovalReceipt, "digest"> = {
		version: 1,
		receiptId: raw.receiptId,
		repoId: raw.repoId,
		commitSha: raw.commitSha,
		workflowId: raw.workflowId,
		workflowSha256: raw.workflowSha256 as string,
		bundleSha256: raw.bundleSha256 as string,
		policySha256: raw.policySha256 as string,
		approvedBy: "human",
		approvedAt: raw.approvedAt,
		...(raw.expiresAt !== undefined ? { expiresAt: raw.expiresAt as string } : {}),
	};
	return { ok: true, receipt };
}

/** Validates a persisted `ApprovalReceipt` including exact canonical digest verification. */
export function validateApprovalReceipt(raw: unknown): { ok: true; receipt: ApprovalReceipt } | { ok: false; message: string } {
	const unsigned = validateUnsignedReceipt(raw);
	if (!unsigned.ok) return unsigned;
	const rec = raw as Record<string, unknown>;
	if (typeof rec.digest !== "string" || !HEX64_PATTERN.test(rec.digest)) {
		return { ok: false, message: "receipt digest must be a 64-character lowercase hex SHA-256" };
	}
	const expectedDigest = computeReceiptDigest(unsigned.receipt);
	if (rec.digest !== expectedDigest) {
		return { ok: false, message: "receipt digest does not match receipt contents" };
	}
	return { ok: true, receipt: { ...unsigned.receipt, digest: rec.digest } };
}

export interface ReceiptsLocationOptions {
	receiptsDir?: string;
	stateDir?: string;
	homeDir?: string;
	env?: NodeJS.ProcessEnv;
}

/** Resolves the default private receipts directory outside any repository. */
export function resolveReceiptsDir(options: ReceiptsLocationOptions = {}): string {
	if (options.receiptsDir) return resolve(options.receiptsDir);
	const env = options.env ?? process.env;
	if (env.PI_FACTORY_WORKFLOW_RECEIPTS_DIR) return resolve(env.PI_FACTORY_WORKFLOW_RECEIPTS_DIR);
	if (options.stateDir) return join(resolve(options.stateDir), "receipts");
	if (env.PI_FACTORY_WORKFLOW_STATE_DIR) return join(resolve(env.PI_FACTORY_WORKFLOW_STATE_DIR), "receipts");
	if (env.XDG_STATE_HOME && isAbsolute(env.XDG_STATE_HOME)) return join(env.XDG_STATE_HOME, "pi-factory", "workflow-receipts");
	const home = options.homeDir ?? homedir();
	return join(home, ".local", "state", "pi-factory", "workflow-receipts");
}

function validateManifestForTrust(manifest: unknown): { ok: true; manifest: ExecutionBundleManifest } | { ok: false; code: TrustFailureCode; message: string } {
	if (!isPlainRecord(manifest)) return { ok: false, code: "bundle_drift", message: "manifest must be a plain object" };
	if (manifest.version !== 1) return { ok: false, code: "bundle_drift", message: "manifest version must be 1" };
	if (manifest.isolation !== "read_research") {
		return { ok: false, code: "bundle_drift", message: "manifest isolation must be 'read_research'" };
	}
	if (typeof manifest.repoId !== "string" || manifest.repoId.length === 0 || CONTROL_CHAR_PATTERN.test(manifest.repoId)) {
		return { ok: false, code: "bundle_drift", message: "manifest repoId is invalid" };
	}
	if (typeof manifest.commitSha !== "string" || !COMMIT_SHA_PATTERN.test(manifest.commitSha)) {
		return { ok: false, code: "bundle_drift", message: "manifest commitSha is invalid" };
	}
	if (typeof manifest.workflowId !== "string" || !SPEC_ID_PATTERN.test(manifest.workflowId)) {
		return { ok: false, code: "bundle_drift", message: "manifest workflowId is invalid" };
	}
	for (const field of ["workflowSha256", "policySha256", "bundleSha256"] as const) {
		if (typeof manifest[field] !== "string" || !HEX64_PATTERN.test(manifest[field])) {
			return { ok: false, code: "bundle_drift", message: `manifest ${field} is invalid` };
		}
	}
	if (!Array.isArray(manifest.specs) || manifest.specs.length === 0) {
		return { ok: false, code: "bundle_drift", message: "manifest specs must be a non-empty array" };
	}
	const hasRootWorkflow = manifest.specs.some(
		(s) =>
			isPlainRecord(s) &&
			s.kind === "workflow" &&
			s.id === manifest.workflowId &&
			s.sha256 === manifest.workflowSha256,
	);
	if (!hasRootWorkflow) {
		return { ok: false, code: "bundle_drift", message: "manifest specs must include the root workflow entry matching workflowId and workflowSha256" };
	}
	const typed = manifest as unknown as ExecutionBundleManifest;
	let recomputed: string;
	try {
		recomputed = computeBundleSha256(typed);
	} catch (error) {
		return { ok: false, code: "bundle_drift", message: `manifest canonicalization failed: ${(error as Error).message}` };
	}
	if (recomputed !== typed.bundleSha256) {
		return { ok: false, code: "bundle_drift", message: "manifest bundleSha256 does not match manifest contents" };
	}
	return { ok: true, manifest: typed };
}

type DetailedReceiptRead =
	| { status: "missing" }
	| { status: "ok"; receipt: ApprovalReceipt }
	| { status: "error"; code: "malformed_receipt" | "unsafe_path"; message: string };

export interface FileTrustStoreOptions {
	/** Optional repository root guard ensuring receiptsDir stays outside the repository. */
	repoRoot?: string;
}

/**
 * Atomic, owner-private filesystem implementation of `TrustStore`.
 * Receipts are addressed by `(sha256(repoId), sha256(workflowId))` inside `receiptsDir`
 * to prevent path traversal and isolate approvals across repositories.
 */
export class FileTrustStore implements TrustStore {
	readonly receiptsDir: string;
	private readonly repoRoot?: string;

	constructor(receiptsDir: string, options: FileTrustStoreOptions = {}) {
		this.receiptsDir = resolve(receiptsDir);
		this.repoRoot = options.repoRoot ? resolve(options.repoRoot) : undefined;
		if (this.repoRoot && isPathInside(this.receiptsDir, this.repoRoot)) {
			throw new TrustError("unsafe_path", `receiptsDir '${this.receiptsDir}' must reside outside repository '${this.repoRoot}'`);
		}
	}

	private receiptPath(repoId: string, workflowId: string): { repoDir: string; filePath: string } {
		return {
			repoDir: join(this.receiptsDir, sha256Hex(repoId)),
			filePath: join(this.receiptsDir, sha256Hex(repoId), `${sha256Hex(workflowId)}.json`),
		};
	}

	private assertSafeExistingDir(dirPath: string): void {
		let st;
		try {
			st = lstatSync(dirPath);
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return;
			throw new TrustError("unsafe_path", `failed to stat directory '${dirPath}': ${(error as Error).message}`);
		}
		if (st.isSymbolicLink() || !st.isDirectory()) {
			throw new TrustError("unsafe_path", `receipts directory '${dirPath}' must be a regular directory (not a symlink)`);
		}
		if ((st.mode & 0o022) !== 0) {
			throw new TrustError("unsafe_path", `receipts directory '${dirPath}' must not be group- or world-writable`);
		}
	}

	writeReceipt(receiptInput: Omit<ApprovalReceipt, "digest">): ApprovalReceipt {
		if (this.repoRoot && isPathInside(this.receiptsDir, this.repoRoot)) {
			throw new TrustError("unsafe_path", `receiptsDir '${this.receiptsDir}' must reside outside repository '${this.repoRoot}'`);
		}
		const validated = validateUnsignedReceipt(receiptInput);
		if (!validated.ok) throw new TrustError("malformed_receipt", validated.message);
		const unsigned = validated.receipt;
		const receipt: ApprovalReceipt = { ...unsigned, digest: computeReceiptDigest(unsigned) };

		const { repoDir, filePath } = this.receiptPath(receipt.repoId, receipt.workflowId);
		this.assertSafeExistingDir(this.receiptsDir);
		mkdirSync(this.receiptsDir, { recursive: true, mode: 0o700 });
		this.assertSafeExistingDir(this.receiptsDir);
		this.assertSafeExistingDir(repoDir);
		mkdirSync(repoDir, { recursive: true, mode: 0o700 });
		this.assertSafeExistingDir(repoDir);

		const tmpPath = join(repoDir, `.${sha256Hex(receipt.workflowId)}.${randomUUID()}.tmp`);
		const payload = `${JSON.stringify(receipt, null, 2)}\n`;
		let fd: number | undefined;
		try {
			fd = openSync(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
			fchmodSync(fd, 0o600);
			writeFileSync(fd, payload, "utf8");
			fsyncSync(fd);
			closeSync(fd);
			fd = undefined;
			renameSync(tmpPath, filePath);
			// Best-effort directory fsync for crash durability.
			try {
				const dirFd = openSync(repoDir, constants.O_RDONLY);
				try {
					fsyncSync(dirFd);
				} finally {
					closeSync(dirFd);
				}
			} catch {
				// Some filesystems do not support fsync on directories.
			}
		} finally {
			if (fd !== undefined) {
				try {
					closeSync(fd);
				} catch {
					// ignore
				}
			}
			rmSync(tmpPath, { force: true });
		}
		return receipt;
	}

	private readReceiptDetailed(repoId: string, workflowId: string): DetailedReceiptRead {
		if (typeof repoId !== "string" || repoId.length === 0 || CONTROL_CHAR_PATTERN.test(repoId)) {
			return { status: "error", code: "malformed_receipt", message: "invalid repoId" };
		}
		if (typeof workflowId !== "string" || !SPEC_ID_PATTERN.test(workflowId)) {
			return { status: "error", code: "malformed_receipt", message: "invalid workflowId" };
		}
		const { repoDir, filePath } = this.receiptPath(repoId, workflowId);
		try {
			this.assertSafeExistingDir(this.receiptsDir);
			this.assertSafeExistingDir(repoDir);
		} catch (error) {
			return {
				status: "error",
				code: "unsafe_path",
				message: (error as Error).message,
			};
		}

		let st;
		try {
			st = lstatSync(filePath);
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { status: "missing" };
			return { status: "error", code: "unsafe_path", message: `failed to stat receipt '${filePath}': ${(error as Error).message}` };
		}
		if (st.isSymbolicLink() || !st.isFile()) {
			return { status: "error", code: "unsafe_path", message: `receipt path '${filePath}' must be a regular file (not a symlink)` };
		}
		if ((st.mode & 0o077) !== 0) {
			return { status: "error", code: "unsafe_path", message: `receipt file '${filePath}' must have owner-only permissions (0600)` };
		}

		let fd: number;
		try {
			fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
		} catch (error) {
			return { status: "error", code: "unsafe_path", message: `failed to open receipt '${filePath}': ${(error as Error).message}` };
		}
		let rawText: string;
		try {
			const fst = fstatSync(fd);
			if (!fst.isFile()) {
				return { status: "error", code: "unsafe_path", message: `receipt path '${filePath}' is not a regular file` };
			}
			if ((fst.mode & 0o077) !== 0) {
				return { status: "error", code: "unsafe_path", message: `receipt file '${filePath}' must have owner-only permissions (0600)` };
			}
			rawText = readFileSync(fd, "utf8");
		} finally {
			closeSync(fd);
		}

		let parsed: unknown;
		try {
			parsed = JSON.parse(rawText);
		} catch (error) {
			return { status: "error", code: "malformed_receipt", message: `malformed receipt JSON: ${(error as Error).message}` };
		}
		const validated = validateApprovalReceipt(parsed);
		if (!validated.ok) {
			return { status: "error", code: "malformed_receipt", message: validated.message };
		}
		return { status: "ok", receipt: validated.receipt };
	}

	readReceipt(repoId: string, workflowId: string): ApprovalReceipt | undefined {
		const res = this.readReceiptDetailed(repoId, workflowId);
		return res.status === "ok" ? res.receipt : undefined;
	}

	verifyAuthorization(input: {
		manifest: ExecutionBundleManifest;
		isSpecApproved: (specId: string, sha256: string) => boolean;
		now?: string;
	}): TrustVerificationResult {
		const manifestCheck = validateManifestForTrust(input.manifest);
		if (!manifestCheck.ok) return manifestCheck;
		const manifest = manifestCheck.manifest;

		// 1. Tracked spec approval is required for the workflow and every reachable subgraph.
		for (const spec of manifest.specs) {
			if (!isPlainRecord(spec) || typeof spec.id !== "string" || typeof spec.sha256 !== "string" || !HEX64_PATTERN.test(spec.sha256)) {
				return { ok: false, code: "bundle_drift", message: "manifest contains malformed spec entry" };
			}
			if (!input.isSpecApproved(spec.id, spec.sha256)) {
				return {
					ok: false,
					code: "spec_unapproved",
					message: `tracked approval missing or stale for ${spec.kind} '${spec.id}' (${spec.sha256.slice(0, 12)})`,
				};
			}
		}

		// 2. Local human approval receipt outside the repo is ALSO required.
		const receiptRead = this.readReceiptDetailed(manifest.repoId, manifest.workflowId);
		if (receiptRead.status === "missing") {
			return {
				ok: false,
				code: "missing_receipt",
				message: `missing local approval receipt for workflow '${manifest.workflowId}' in repo '${manifest.repoId.slice(0, 12)}'`,
			};
		}
		if (receiptRead.status === "error") {
			return { ok: false, code: receiptRead.code, message: receiptRead.message };
		}
		const receipt = receiptRead.receipt;

		// 3. Exact binding against repo identity, workflow, commit, policy, and bundle hash.
		if (receipt.repoId !== manifest.repoId) {
			return {
				ok: false,
				code: "repo_mismatch",
				message: `receipt repoId '${receipt.repoId.slice(0, 12)}' does not match bundle repoId '${manifest.repoId.slice(0, 12)}'`,
			};
		}
		if (receipt.workflowId !== manifest.workflowId) {
			return {
				ok: false,
				code: "workflow_mismatch",
				message: `receipt workflowId '${receipt.workflowId}' does not match bundle workflowId '${manifest.workflowId}'`,
			};
		}
		if (receipt.commitSha !== manifest.commitSha) {
			return {
				ok: false,
				code: "commit_mismatch",
				message: `receipt commitSha '${receipt.commitSha.slice(0, 12)}' does not match bundle commitSha '${manifest.commitSha.slice(0, 12)}'`,
			};
		}
		if (receipt.workflowSha256 !== manifest.workflowSha256) {
			return {
				ok: false,
				code: "bundle_drift",
				message: "receipt workflowSha256 does not match bundle workflowSha256",
			};
		}
		if (receipt.policySha256 !== manifest.policySha256) {
			return {
				ok: false,
				code: "policy_drift",
				message: "receipt policySha256 does not match bundle policySha256",
			};
		}
		if (receipt.bundleSha256 !== manifest.bundleSha256) {
			return {
				ok: false,
				code: "bundle_drift",
				message: "receipt bundleSha256 does not match bundle bundleSha256",
			};
		}

		// 4. Expiry check.
		if (receipt.expiresAt !== undefined) {
			const nowMs = input.now !== undefined ? Date.parse(input.now) : Date.now();
			if (!Number.isFinite(nowMs)) {
				return { ok: false, code: "malformed_receipt", message: `invalid verification timestamp '${input.now}'` };
			}
			const expMs = Date.parse(receipt.expiresAt);
			if (!Number.isFinite(expMs)) {
				return { ok: false, code: "malformed_receipt", message: `invalid receipt expiresAt '${receipt.expiresAt}'` };
			}
			if (nowMs >= expMs) {
				return { ok: false, code: "expired", message: `approval receipt '${receipt.receiptId}' expired at ${receipt.expiresAt}` };
			}
		}

		return { ok: true, receipt };
	}

	revokeReceipt(repoId: string, workflowId: string): boolean {
		const { repoDir, filePath } = this.receiptPath(repoId, workflowId);
		this.assertSafeExistingDir(this.receiptsDir);
		this.assertSafeExistingDir(repoDir);
		let st;
		try {
			st = lstatSync(filePath);
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return false;
			throw new TrustError("unsafe_path", `failed to stat receipt '${filePath}': ${(error as Error).message}`);
		}
		if (st.isSymbolicLink() || !st.isFile()) {
			throw new TrustError("unsafe_path", `refusing to revoke non-regular receipt path '${filePath}'`);
		}
		unlinkSync(filePath);
		return true;
	}
}

/** Creates a `FileTrustStore` backed by an isolated receipts directory outside the repository. */
export function createTrustStore(options: ReceiptsLocationOptions & FileTrustStoreOptions = {}): FileTrustStore {
	return new FileTrustStore(resolveReceiptsDir(options), { repoRoot: options.repoRoot });
}

/**
 * Verifies full launch/resume authorization for a prepared `ExecutionBundle`:
 * optional live policy equality check, private snapshot integrity check, tracked
 * spec approvals, and local receipt verification.
 */
export function verifyBundleAuthorization(input: {
	bundle: ExecutionBundle;
	trustStore: TrustStore;
	isSpecApproved: (specId: string, sha256: string) => boolean;
	policy?: WorkflowLocalPolicy;
	now?: string;
}): TrustVerificationResult {
	if (input.policy !== undefined) {
		const validated = validateLocalPolicy(input.policy);
		if (!validated.ok) {
			return { ok: false, code: "policy_drift", message: `invalid live local policy: ${validated.message}` };
		}
		const liveHash = computePolicySha256(validated.policy);
		if (liveHash !== input.bundle.manifest.policySha256) {
			return {
				ok: false,
				code: "policy_drift",
				message: "live local policy does not match bundle policySha256",
			};
		}
	}
	const intact = input.bundle.verifyIntact();
	if (!intact.ok) {
		return { ok: false, code: "bundle_drift", message: `snapshot integrity check failed: ${intact.message}` };
	}
	return input.trustStore.verifyAuthorization({
		manifest: input.bundle.manifest,
		isSpecApproved: input.isSpecApproved,
		now: input.now,
	});
}
