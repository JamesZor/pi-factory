/**
 * E5-02 committed execution bundle preview and private snapshot builder.
 *
 * Resolves a project-local `read_research` workflow and all reachable subgraphs,
 * adapters, scripts, prompts, and declared data files from a single Git commit.
 * Rejects dirty referenced paths, traversal, symlinks, submodules, and shadowing.
 * Never executes any child adapter during preview.
 */
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	chmodSync,
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { git, gitTopLevel, parsePorcelainZ } from "../../context.ts";
import { specSha256 } from "../graph/executor.ts";
import { BUILTIN_SUBGRAPHS, BUILTIN_WORKFLOWS, deepFreeze, frozenMap } from "../graph/presets.ts";
import { SPEC_ID_PATTERN, referencedSubgraphIds, validateWorkflowSpec } from "../graph/validator.ts";
import { resolveGitCommonLocksDir } from "../locks.ts";
import {
	canonicalJson,
	sha256Hex,
	type AdapterSpec,
	type GraphLimits,
	type SubGraphSpec,
	type WorkflowSpec,
} from "../types.ts";
import {
	DEFAULT_MAX_CONCURRENCY,
	validateRelativeRepoPath,
	type BundleAdapterSummary,
	type BundleFileEntry,
	type BundlePreviewBuilder,
	type BundleSpecEntry,
	type ExecutionBundle,
	type ExecutionBundleManifest,
	type ResolvedAdapter,
	type WorkflowLocalPolicy,
} from "./contracts.ts";
import {
	PolicyError,
	isPathInside,
	resolveAllowedRuntimes,
	resolveCommandExecutable,
	resolveResourceLimit,
	validateLocalPolicy,
} from "./policy.ts";

const GIT_SAFE = ["--no-optional-locks", "-c", "core.fsmonitor=false"];
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const COMMIT_SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SCRUBBED_GIT_ENV = [
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_COMMON_DIR",
	"GIT_NAMESPACE",
	"GIT_PREFIX",
];

function cleanGitEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
	for (const key of SCRUBBED_GIT_ENV) delete env[key];
	return env;
}

function gitBytes(cwd: string, args: string[], timeoutMs = 30_000): Promise<{ code: number; stdout: Buffer; stderr: string }> {
	return new Promise((resolvePromise) => {
		execFile(
			"git",
			["-C", cwd, ...GIT_SAFE, ...args],
			{ encoding: "buffer", maxBuffer: GIT_MAX_BUFFER, timeout: timeoutMs, env: cleanGitEnv() },
			(err, stdout, stderr) => {
				const code = err ? (typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 1) : 0;
				resolvePromise({
					code,
					stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? ""),
					stderr: Buffer.isBuffer(stderr) ? stderr.toString("utf8") : String(stderr ?? ""),
				});
			},
		);
	});
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type BundleErrorCode =
	| "invalid_revision"
	| "invalid_spec"
	| "invalid_policy"
	| "policy_drift"
	| "workflow_not_found"
	| "subgraph_not_found"
	| "missing_file"
	| "dirty_input"
	| "unsafe_path"
	| "symlink"
	| "submodule"
	| "shadowing"
	| "ambiguous_adapter"
	| "isolation_violation"
	| "size_exceeded"
	| "bundle_tampered"
	| "runtime_forbidden"
	| "runtime_extension_forbidden"
	| "role_unconfigured"
	| "unsafe_limit";

export class BundleError extends Error {
	readonly code: BundleErrorCode | string;
	readonly relPath?: string;
	constructor(code: BundleErrorCode | string, message: string, relPath?: string) {
		super(message);
		this.name = "BundleError";
		this.code = code;
		this.relPath = relPath;
	}
}

/** Resolves the repository identity hash from the canonical Git common directory (shared across linked worktrees). */
export function resolveRepoId(repoRoot: string): string {
	const commonDir = dirname(resolveGitCommonLocksDir(repoRoot));
	let canonical = resolve(commonDir);
	try {
		canonical = realpathSync(canonical);
	} catch {
		// Fall back to resolved path when realpath is unavailable.
	}
	return sha256Hex(canonical);
}

/** Resolves the default private bundle snapshots directory outside the repository. */
export function resolveSnapshotsRoot(options: { snapshotsRoot?: string; stateDir?: string; homeDir?: string; env?: NodeJS.ProcessEnv } = {}): string {
	if (options.snapshotsRoot) return resolve(options.snapshotsRoot);
	const env = options.env ?? process.env;
	if (env.PI_FACTORY_WORKFLOW_SNAPSHOTS_DIR) return resolve(env.PI_FACTORY_WORKFLOW_SNAPSHOTS_DIR);
	if (options.stateDir) return join(resolve(options.stateDir), "bundles");
	if (env.PI_FACTORY_WORKFLOW_STATE_DIR) return join(resolve(env.PI_FACTORY_WORKFLOW_STATE_DIR), "bundles");
	if (env.XDG_STATE_HOME && isAbsolute(env.XDG_STATE_HOME)) return join(env.XDG_STATE_HOME, "pi-factory", "workflow-bundles");
	const home = options.homeDir ?? homedir();
	return join(home, ".local", "state", "pi-factory", "workflow-bundles");
}

/** Computes the canonical SHA-256 hash of a bundle manifest (excluding `bundleSha256`). */
export function computeBundleSha256(manifest: Omit<ExecutionBundleManifest, "bundleSha256"> | ExecutionBundleManifest): string {
	const rest = {
		version: manifest.version,
		repoId: manifest.repoId,
		commitSha: manifest.commitSha,
		workflowId: manifest.workflowId,
		workflowSha256: manifest.workflowSha256,
		isolation: manifest.isolation,
		specs: manifest.specs,
		adapters: manifest.adapters,
		files: manifest.files,
		policySha256: manifest.policySha256,
		effectiveLimits: manifest.effectiveLimits,
	};
	return sha256Hex(canonicalJson(rest));
}

interface TreeEntry {
	mode: string;
	type: string;
	oid: string;
	name: string;
}

function parseLsTreeZ(buf: Buffer): TreeEntry[] {
	const out: TreeEntry[] = [];
	let start = 0;
	while (start < buf.length) {
		const nul = buf.indexOf(0, start);
		const end = nul === -1 ? buf.length : nul;
		if (end > start) {
			const record = buf.subarray(start, end);
			const tab = record.indexOf(0x09);
			if (tab === -1) throw new BundleError("invalid_revision", "malformed git ls-tree record");
			const header = record.subarray(0, tab).toString("utf8");
			const name = record.subarray(tab + 1).toString("utf8");
			const parts = header.split(" ");
			if (parts.length !== 3) throw new BundleError("invalid_revision", "malformed git ls-tree header");
			out.push({ mode: parts[0], type: parts[1], oid: parts[2], name });
		}
		if (nul === -1) break;
		start = nul + 1;
	}
	return out;
}

class CommitTreeReader {
	private readonly repoRoot: string;
	private readonly rootTreeOid: string;
	private readonly treeCache = new Map<string, TreeEntry[]>();

	constructor(repoRoot: string, rootTreeOid: string) {
		this.repoRoot = repoRoot;
		this.rootTreeOid = rootTreeOid;
	}

	private async listTree(treeOid: string): Promise<TreeEntry[]> {
		const cached = this.treeCache.get(treeOid);
		if (cached) return cached;
		const res = await gitBytes(this.repoRoot, ["ls-tree", "-z", treeOid]);
		if (res.code !== 0) {
			throw new BundleError("invalid_revision", `failed to read git tree ${treeOid}: ${res.stderr.trim()}`);
		}
		const entries = parseLsTreeZ(res.stdout);
		this.treeCache.set(treeOid, entries);
		return entries;
	}

	async resolveRegularFile(relPath: string, maxBytes?: number): Promise<{ mode: number; oid: string; bytes: Buffer } | undefined> {
		const pathErr = validateRelativeRepoPath(relPath);
		if (pathErr) throw new BundleError("unsafe_path", `invalid repository path '${relPath}': ${pathErr}`, relPath);

		const segments = relPath.split("/");
		let curTree = this.rootTreeOid;
		for (let i = 0; i < segments.length; i++) {
			const seg = segments[i];
			const entries = await this.listTree(curTree);
			const lower = seg.toLowerCase();
			let exact: TreeEntry | undefined;
			for (const entry of entries) {
				if (entry.name === seg) {
					exact = entry;
				} else if (entry.name.toLowerCase() === lower) {
					throw new BundleError(
						"shadowing",
						`case-insensitive path collision at '${relPath}': '${entry.name}' shadows '${seg}'`,
						relPath,
					);
				}
			}
			if (!exact) return undefined;

			if (exact.mode === "120000") {
				throw new BundleError("symlink", `symlink rejected at '${segments.slice(0, i + 1).join("/")}'`, relPath);
			}
			if (exact.mode === "160000") {
				throw new BundleError("submodule", `submodule/gitlink rejected at '${segments.slice(0, i + 1).join("/")}'`, relPath);
			}

			if (i < segments.length - 1) {
				if (exact.mode !== "040000" || exact.type !== "tree") {
					throw new BundleError("unsafe_path", `expected directory at '${segments.slice(0, i + 1).join("/")}'`, relPath);
				}
				curTree = exact.oid;
			} else {
				if ((exact.mode !== "100644" && exact.mode !== "100755") || exact.type !== "blob") {
					throw new BundleError("unsafe_path", `expected regular file at '${relPath}' (mode ${exact.mode})`, relPath);
				}
				if (maxBytes !== undefined) {
					const sizeRes = await git(this.repoRoot, ["cat-file", "-s", exact.oid]);
					if (sizeRes.code !== 0) {
						throw new BundleError("invalid_revision", `failed to inspect blob size for '${relPath}': ${sizeRes.stderr.trim()}`, relPath);
					}
					const declaredSize = Number(sizeRes.stdout.trim());
					if (!Number.isSafeInteger(declaredSize) || declaredSize < 0) {
						throw new BundleError("invalid_revision", `invalid blob size for '${relPath}'`, relPath);
					}
					if (declaredSize > maxBytes) {
						throw new BundleError("size_exceeded", `file '${relPath}' (${declaredSize} bytes) exceeds limit ${maxBytes} bytes`, relPath);
					}
				}
				const blobRes = await gitBytes(this.repoRoot, ["cat-file", "blob", exact.oid]);
				if (blobRes.code !== 0) {
					throw new BundleError("invalid_revision", `failed to read blob for '${relPath}': ${blobRes.stderr.trim()}`, relPath);
				}
				if (maxBytes !== undefined && blobRes.stdout.byteLength > maxBytes) {
					throw new BundleError("size_exceeded", `file '${relPath}' (${blobRes.stdout.byteLength} bytes) exceeds limit ${maxBytes} bytes`, relPath);
				}
				return { mode: parseInt(exact.mode, 8), oid: exact.oid, bytes: blobRes.stdout };
			}
		}
		return undefined;
	}
}

function pathsConflict(a: string, b: string): boolean {
	return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function assertNoDirtyReferencedPaths(
	dirtyPaths: readonly string[],
	referencedPaths: readonly string[],
): void {
	for (const ref of referencedPaths) {
		for (const dirty of dirtyPaths) {
			if (pathsConflict(ref, dirty)) {
				throw new BundleError(
					"dirty_input",
					`referenced path '${ref}' is dirty in the working tree or index (conflicts with '${dirty}')`,
					ref,
				);
			}
		}
	}
}

function assertNoCheckoutSymlinks(repoRoot: string, referencedPaths: readonly string[]): void {
	for (const relPath of referencedPaths) {
		const parts = relPath.split("/");
		let cur = repoRoot;
		for (const part of parts) {
			cur = join(cur, part);
			let st;
			try {
				st = lstatSync(cur);
			} catch (error) {
				if ((error as NodeJS.ErrnoException)?.code === "ENOENT") break;
				throw new BundleError("unsafe_path", `failed to stat checkout path '${cur}': ${(error as Error).message}`, relPath);
			}
			if (st.isSymbolicLink()) {
				throw new BundleError("symlink", `live checkout symlink rejected at '${cur}'`, relPath);
			}
		}
	}
}

function snapshotModeForGitMode(gitMode: number): number {
	return (gitMode & 0o111) !== 0 ? 0o700 : 0o600;
}

function assertSafeDir(dirPath: string, stopAt?: string): void {
	const target = resolve(dirPath);
	const boundary = stopAt ? resolve(stopAt) : undefined;
	let cur = target;
	for (;;) {
		let st;
		try {
			st = lstatSync(cur);
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code === "ENOENT") break;
			throw new BundleError("unsafe_path", `failed to stat '${cur}': ${(error as Error).message}`);
		}
		if (st.isSymbolicLink() || !st.isDirectory()) {
			throw new BundleError("symlink", `snapshot directory component '${cur}' must be a regular directory (not a symlink)`);
		}
		if (boundary && cur === boundary) break;
		if (!boundary) break;
		const parent = dirname(cur);
		if (parent === cur) break;
		cur = parent;
	}
}

function collectSnapshotFiles(rootDir: string, relPrefix = ""): { files: string[]; bad?: { code: string; message: string; relPath?: string } } {
	const files: string[] = [];
	const current = relPrefix ? join(rootDir, relPrefix) : rootDir;
	let entries;
	try {
		entries = readdirSync(current, { withFileTypes: true });
	} catch (error) {
		return { files, bad: { code: "bundle_tampered", message: `failed to read snapshot dir '${current}': ${(error as Error).message}` } };
	}
	for (const entry of entries) {
		const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
		const full = join(current, entry.name);
		let st;
		try {
			st = lstatSync(full);
		} catch (error) {
			return { files, bad: { code: "bundle_tampered", message: `failed to stat snapshot entry '${rel}': ${(error as Error).message}`, relPath: rel } };
		}
		if (st.isSymbolicLink()) {
			return { files, bad: { code: "symlink", message: `snapshot contains forbidden symlink '${rel}'`, relPath: rel } };
		}
		if (st.isDirectory()) {
			if ((st.mode & 0o022) !== 0) {
				return { files, bad: { code: "unsafe_path", message: `snapshot directory '${rel}' is group- or world-writable`, relPath: rel } };
			}
			const nested = collectSnapshotFiles(rootDir, rel);
			if (nested.bad) return nested;
			files.push(...nested.files);
		} else if (st.isFile()) {
			files.push(rel);
		} else {
			return { files, bad: { code: "unsafe_path", message: `snapshot contains non-regular file '${rel}'`, relPath: rel } };
		}
	}
	return { files };
}

const SNAPSHOT_VERIFY_CHUNK_BYTES = 64 * 1024;

function hashBoundedFd(
	fd: number,
	expectedBytes: number,
	relPath: string,
): { ok: true; sha256: string } | { ok: false; code: string; message: string; relPath: string } {
	const chunk = Buffer.allocUnsafe(Math.min(SNAPSHOT_VERIFY_CHUNK_BYTES, Math.max(1, expectedBytes + 1)));
	const hash = createHash("sha256");
	let totalRead = 0;
	for (;;) {
		const remainingPlusProbe = expectedBytes - totalRead + 1;
		const toRead = Math.min(chunk.byteLength, remainingPlusProbe);
		let n: number;
		try {
			n = readSync(fd, chunk, 0, toRead, null);
		} catch (error) {
			return {
				ok: false,
				code: "bundle_tampered",
				message: `failed to read snapshot file '${relPath}': ${(error as Error).message}`,
				relPath,
			};
		}
		if (n === 0) break;
		totalRead += n;
		if (totalRead > expectedBytes) {
			return {
				ok: false,
				code: "bundle_tampered",
				message: `snapshot file '${relPath}' size mismatch (exceeds declared ${expectedBytes} bytes while reading)`,
				relPath,
			};
		}
		hash.update(chunk.subarray(0, n));
	}
	if (totalRead !== expectedBytes) {
		return {
			ok: false,
			code: "bundle_tampered",
			message: `snapshot file '${relPath}' size mismatch (${totalRead} !== ${expectedBytes})`,
			relPath,
		};
	}
	return { ok: true, sha256: hash.digest("hex") };
}

/** Verifies that a private snapshot directory exactly matches `manifest.files` with no symlinks, extras, or byte/mode drift. */
export function verifySnapshotDir(
	snapshotDir: string,
	manifest: ExecutionBundleManifest,
	snapshotsRoot?: string,
): { ok: true } | { ok: false; code: string; message: string; relPath?: string } {
	let rootStat;
	try {
		rootStat = lstatSync(snapshotDir);
	} catch (error) {
		return { ok: false, code: "bundle_tampered", message: `snapshot directory missing or unreadable: ${(error as Error).message}` };
	}
	if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
		return { ok: false, code: "symlink", message: `snapshot directory '${snapshotDir}' must be a regular directory (not a symlink)` };
	}
	if ((rootStat.mode & 0o022) !== 0) {
		return { ok: false, code: "unsafe_path", message: `snapshot directory '${snapshotDir}' must not be group- or world-writable` };
	}
	if (snapshotsRoot) {
		try {
			assertSafeDir(snapshotDir, snapshotsRoot);
		} catch (error) {
			return { ok: false, code: error instanceof BundleError ? error.code : "unsafe_path", message: (error as Error).message };
		}
	}

	const expected = new Map<string, BundleFileEntry>();
	for (const file of manifest.files) expected.set(file.relPath, file);

	const walked = collectSnapshotFiles(snapshotDir);
	if (walked.bad) return { ok: false, ...walked.bad };
	for (const rel of walked.files) {
		if (!expected.has(rel)) {
			return { ok: false, code: "bundle_tampered", message: `snapshot contains unexpected extra file '${rel}'`, relPath: rel };
		}
	}

	for (const entry of manifest.files) {
		const pathErr = validateRelativeRepoPath(entry.relPath);
		if (pathErr) {
			return { ok: false, code: "unsafe_path", message: `manifest contains unsafe path '${entry.relPath}': ${pathErr}`, relPath: entry.relPath };
		}
		const full = join(snapshotDir, entry.relPath);
		let fd: number;
		try {
			fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW);
		} catch (error) {
			return { ok: false, code: "bundle_tampered", message: `snapshot file '${entry.relPath}' missing or symlinked: ${(error as Error).message}`, relPath: entry.relPath };
		}
		try {
			const fst = fstatSync(fd);
			if (!fst.isFile()) {
				return { ok: false, code: "unsafe_path", message: `snapshot entry '${entry.relPath}' is not a regular file`, relPath: entry.relPath };
			}
			if ((fst.mode & 0o077) !== 0) {
				return { ok: false, code: "unsafe_path", message: `snapshot file '${entry.relPath}' permissions must be owner-only (0600/0700)`, relPath: entry.relPath };
			}
			const wantExec = (entry.mode & 0o111) !== 0;
			const hasExec = (fst.mode & 0o100) !== 0;
			if (wantExec !== hasExec) {
				return { ok: false, code: "bundle_tampered", message: `snapshot file '${entry.relPath}' executable bit mismatch`, relPath: entry.relPath };
			}
			if (!Number.isSafeInteger(entry.bytes) || entry.bytes < 0) {
				return { ok: false, code: "bundle_tampered", message: `manifest file '${entry.relPath}' has invalid declared size`, relPath: entry.relPath };
			}
			if (fst.size !== entry.bytes) {
				return { ok: false, code: "bundle_tampered", message: `snapshot file '${entry.relPath}' size mismatch (${fst.size} !== ${entry.bytes})`, relPath: entry.relPath };
			}
			const hashed = hashBoundedFd(fd, entry.bytes, entry.relPath);
			if (!hashed.ok) return hashed;
			if (hashed.sha256 !== entry.sha256) {
				return { ok: false, code: "bundle_tampered", message: `snapshot file '${entry.relPath}' sha256 mismatch`, relPath: entry.relPath };
			}
		} finally {
			closeSync(fd);
		}
	}
	return { ok: true };
}

function writePrivateSnapshot(
	snapshotsRoot: string,
	repoId: string,
	manifest: ExecutionBundleManifest,
	fileBytes: ReadonlyMap<string, Buffer>,
): string {
	mkdirSync(snapshotsRoot, { recursive: true, mode: 0o700 });
	assertSafeDir(snapshotsRoot);
	const repoDir = join(snapshotsRoot, repoId);
	mkdirSync(repoDir, { recursive: true, mode: 0o700 });
	assertSafeDir(repoDir, snapshotsRoot);

	const finalDir = join(repoDir, manifest.bundleSha256);
	let existing;
	try {
		existing = lstatSync(finalDir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
			throw new BundleError("unsafe_path", `failed to stat snapshot dir '${finalDir}': ${(error as Error).message}`);
		}
	}
	if (existing) {
		const check = verifySnapshotDir(finalDir, manifest, snapshotsRoot);
		if (!check.ok) {
			throw new BundleError(check.code, `existing snapshot '${finalDir}' failed integrity check: ${check.message}`, check.relPath);
		}
		return finalDir;
	}

	const stagingDir = join(repoDir, `.staging-${randomUUID()}`);
	mkdirSync(stagingDir, { mode: 0o700 });
	try {
		for (const entry of manifest.files) {
			const bytes = fileBytes.get(entry.relPath);
			if (!bytes) {
				throw new BundleError("missing_file", `internal error: missing snapshot bytes for '${entry.relPath}'`, entry.relPath);
			}
			const dest = join(stagingDir, entry.relPath);
			const parentDir = dirname(dest);
			if (parentDir !== stagingDir) {
				mkdirSync(parentDir, { recursive: true, mode: 0o700 });
				// Ensure intermediate dirs created by mkdirSync are strictly 0o700.
				let cur = parentDir;
				while (cur !== stagingDir && cur.startsWith(stagingDir)) {
					chmodSync(cur, 0o700);
					cur = dirname(cur);
				}
			}
			const mode = snapshotModeForGitMode(entry.mode);
			writeFileSync(dest, bytes, { flag: "wx", mode });
			chmodSync(dest, mode);
		}
		try {
			renameSync(stagingDir, finalDir);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException)?.code;
			if (code === "EEXIST" || code === "ENOTEMPTY") {
				const check = verifySnapshotDir(finalDir, manifest, snapshotsRoot);
				if (!check.ok) {
					throw new BundleError(check.code, `concurrent snapshot '${finalDir}' failed integrity check: ${check.message}`, check.relPath);
				}
			} else {
				throw error;
			}
		}
	} finally {
		rmSync(stagingDir, { recursive: true, force: true });
	}
	return finalDir;
}

export interface BuildBundleInput {
	repoRoot: string;
	workflowId: string;
	rev?: string;
	policy: WorkflowLocalPolicy;
	/** Optional additional repository files declared by the caller to pin from the same commit. */
	declaredFiles?: readonly string[];
	/** Optional private directory outside the repository for immutable snapshots. */
	snapshotsRoot?: string;
	stateDir?: string;
	homeDir?: string;
	env?: NodeJS.ProcessEnv;
}

function parseJsonSpec(bytes: Buffer, relPath: string): Record<string, unknown> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(bytes.toString("utf8"));
	} catch (error) {
		throw new BundleError("invalid_spec", `malformed JSON spec at '${relPath}': ${(error as Error).message}`, relPath);
	}
	if (!isPlainRecord(parsed)) {
		throw new BundleError("invalid_spec", `spec at '${relPath}' must be a JSON object`, relPath);
	}
	return parsed;
}

async function resolveRepoForbiddenRoots(repoTop: string): Promise<string[]> {
	const roots = new Set<string>([resolve(repoTop)]);
	for (const flag of ["--git-dir", "--git-common-dir"] as const) {
		const res = await gitBytes(repoTop, ["rev-parse", flag]);
		if (res.code !== 0) {
			throw new BundleError("unsafe_path", `failed to resolve ${flag} for '${repoTop}': ${res.stderr.trim()}`);
		}
		const raw = res.stdout.toString("utf8").replace(/\r?\n$/, "");
		if (raw.length === 0) {
			throw new BundleError("unsafe_path", `git rev-parse ${flag} returned empty path for '${repoTop}'`);
		}
		const resolvedDir = resolve(repoTop, raw);
		roots.add(resolvedDir);
		if (flag === "--git-common-dir" && basename(resolvedDir) === ".git") {
			roots.add(dirname(resolvedDir));
		}
	}
	const wtRes = await gitBytes(repoTop, ["worktree", "list", "--porcelain", "-z"]);
	if (wtRes.code !== 0) {
		throw new BundleError("unsafe_path", `failed to list git worktrees for '${repoTop}': ${wtRes.stderr.trim()}`);
	}
	for (const record of wtRes.stdout.toString("utf8").split("\0")) {
		if (record.startsWith("worktree ")) {
			const wtPath = record.slice("worktree ".length);
			if (wtPath.length > 0) roots.add(resolve(wtPath));
		}
	}
	return [...roots];
}

/**
 * Resolves a reproducible preview manifest and private executable snapshot from one Git commit.
 * Never spawns or executes any adapter script or agent binary.
 */
export async function buildExecutionBundle(input: BuildBundleInput): Promise<ExecutionBundle> {
	const validatedPolicy = validateLocalPolicy(input.policy);
	if (!validatedPolicy.ok) {
		throw new BundleError(validatedPolicy.code, validatedPolicy.message);
	}
	const policy = validatedPolicy.policy;
	const policySha256 = policy.policySha256!;

	if (typeof input.workflowId !== "string" || !SPEC_ID_PATTERN.test(input.workflowId)) {
		throw new BundleError("invalid_spec", `invalid workflowId '${input.workflowId}'`);
	}

	const repoTop = await gitTopLevel(resolve(input.repoRoot));
	const snapshotsRoot = resolveSnapshotsRoot({
		snapshotsRoot: input.snapshotsRoot,
		stateDir: input.stateDir,
		homeDir: input.homeDir,
		env: input.env,
	});
	const forbiddenRoots = await resolveRepoForbiddenRoots(repoTop);
	for (const root of forbiddenRoots) {
		if (isPathInside(snapshotsRoot, root)) {
			throw new BundleError("unsafe_path", `snapshotsRoot '${snapshotsRoot}' must reside outside repository path '${root}'`);
		}
	}

	const rev = input.rev ?? "HEAD";
	if (typeof rev !== "string" || rev.length === 0 || rev.startsWith("-") || /[\x00-\x1f\x7f]/.test(rev)) {
		throw new BundleError("invalid_revision", `invalid git revision '${rev}'`);
	}
	const commitRes = await git(repoTop, ["rev-parse", "--verify", "--end-of-options", `${rev}^{commit}`]);
	const commitSha = commitRes.stdout.trim();
	if (commitRes.code !== 0 || !COMMIT_SHA_PATTERN.test(commitSha)) {
		throw new BundleError("invalid_revision", `cannot resolve revision '${rev}' to a commit: ${commitRes.stderr.trim()}`);
	}
	const treeRes = await git(repoTop, ["rev-parse", "--verify", `${commitSha}^{tree}`]);
	const rootTreeOid = treeRes.stdout.trim();
	if (treeRes.code !== 0 || !COMMIT_SHA_PATTERN.test(rootTreeOid)) {
		throw new BundleError("invalid_revision", `cannot resolve tree for commit '${commitSha}': ${treeRes.stderr.trim()}`);
	}
	const headRes = await git(repoTop, ["rev-parse", "--verify", "-q", "HEAD"]);
	const headSha = headRes.code === 0 ? headRes.stdout.trim() : undefined;

	const repoId = resolveRepoId(repoTop);
	const treeReader = new CommitTreeReader(repoTop, rootTreeOid);
	const fileEntries = new Map<string, BundleFileEntry>();
	const fileBytes = new Map<string, Buffer>();
	const maxSpecBytes = policy.limits.maxArtifactBytes;

	const recordFile = async (relPath: string, role: BundleFileEntry["role"], maxBytes: number): Promise<Buffer> => {
		const existing = fileEntries.get(relPath);
		if (existing) {
			const cachedBytes = fileBytes.get(relPath)!;
			if (cachedBytes.byteLength > maxBytes) {
				throw new BundleError(
					"size_exceeded",
					`file '${relPath}' (${cachedBytes.byteLength} bytes) exceeds limit ${maxBytes} bytes`,
					relPath,
				);
			}
			if (existing.role !== role && role !== "data") {
				// Spec/script/prompt take precedence over generic data role if listed twice.
				if (existing.role === "data") {
					fileEntries.set(relPath, { ...existing, role });
				} else {
					throw new BundleError("shadowing", `file '${relPath}' is referenced with conflicting roles '${existing.role}' and '${role}'`, relPath);
				}
			}
			return cachedBytes;
		}
		const resolved = await treeReader.resolveRegularFile(relPath, maxBytes);
		if (!resolved) {
			throw new BundleError("missing_file", `referenced file '${relPath}' does not exist in commit ${commitSha}`, relPath);
		}
		const entry: BundleFileEntry = {
			relPath,
			sha256: sha256Hex(resolved.bytes),
			bytes: resolved.bytes.byteLength,
			mode: resolved.mode,
			role,
		};
		fileEntries.set(relPath, entry);
		fileBytes.set(relPath, resolved.bytes);
		return resolved.bytes;
	};

	// Check built-in workflow shadowing BEFORE loading or even if present in repo.
	const workflowRelPath = `.factory/workflows/${input.workflowId}.json`;
	const wfBytes = await treeReader.resolveRegularFile(workflowRelPath, maxSpecBytes);
	if (!wfBytes) {
		throw new BundleError("workflow_not_found", `workflow '${input.workflowId}' not found at '${workflowRelPath}' in commit ${commitSha}`, workflowRelPath);
	}
	if (BUILTIN_WORKFLOWS.has(input.workflowId)) {
		throw new BundleError("shadowing", `project workflow '${input.workflowId}' shadows built-in workflow`, workflowRelPath);
	}
	fileEntries.set(workflowRelPath, {
		relPath: workflowRelPath,
		sha256: sha256Hex(wfBytes.bytes),
		bytes: wfBytes.bytes.byteLength,
		mode: wfBytes.mode,
		role: "spec",
	});
	fileBytes.set(workflowRelPath, wfBytes.bytes);

	const workflow = parseJsonSpec(wfBytes.bytes, workflowRelPath) as unknown as WorkflowSpec;
	if (workflow.id !== input.workflowId) {
		throw new BundleError("shadowing", `workflow file '${workflowRelPath}' declares mismatched id '${String(workflow.id)}'`, workflowRelPath);
	}
	if (workflow.isolation !== "read_research") {
		throw new BundleError("isolation_violation", `project-local workflow bundles require isolation "read_research" (got ${JSON.stringify(workflow.isolation)})`, workflowRelPath);
	}

	// Collect reachable subgraphs from the same commit.
	const subgraphsMap = new Map<string, SubGraphSpec>();
	const specEntries: BundleSpecEntry[] = [
		{ kind: "workflow", id: workflow.id, relPath: workflowRelPath, sha256: specSha256(workflow) },
	];
	const queued = new Set<string>();
	const queue: string[] = [];
	const enqueueSubgraphs = (graph: SubGraphSpec) => {
		for (const sgId of referencedSubgraphIds(graph)) {
			if (sgId === workflow.id) {
				throw new BundleError("shadowing", `subgraph reference '${sgId}' collides with root workflow id`);
			}
			if (subgraphsMap.has(sgId) || queued.has(sgId)) continue;
			queued.add(sgId);
			queue.push(sgId);
		}
	};
	enqueueSubgraphs(workflow);

	while (queue.length > 0) {
		const sgId = queue.shift()!;
		if (!SPEC_ID_PATTERN.test(sgId)) {
			throw new BundleError("invalid_spec", `invalid subgraph id '${sgId}'`);
		}
		if (BUILTIN_SUBGRAPHS.has(sgId)) {
			throw new BundleError("shadowing", `project workflow references shadowed built-in subgraph '${sgId}'`);
		}
		const sgRelPath = `.factory/subgraphs/${sgId}.json`;
		const sgBytes = await recordFile(sgRelPath, "spec", maxSpecBytes);
		const sg = parseJsonSpec(sgBytes, sgRelPath) as unknown as SubGraphSpec;
		if (sg.id !== sgId) {
			throw new BundleError("shadowing", `subgraph file '${sgRelPath}' declares mismatched id '${String(sg.id)}'`, sgRelPath);
		}
		subgraphsMap.set(sgId, sg);
		specEntries.push({ kind: "subgraph", id: sg.id, relPath: sgRelPath, sha256: specSha256(sg) });
		enqueueSubgraphs(sg);
	}

	// Validate the full reachable workflow against trusted policy limits & runtimes.
	const validation = validateWorkflowSpec(workflow, subgraphsMap, {
		maxConcurrencyLimit: policy.limits.maxConcurrency,
		maxTotalExpansionsLimit: policy.limits.maxTotalExpansions,
		maxDepthLimit: policy.limits.maxDepth,
		maxArtifactBytesLimit: policy.limits.maxArtifactBytes,
		maxAdapterTimeoutMs: policy.limits.maxAdapterTimeoutMs,
		maxPromptBytesLimit: policy.limits.maxPromptBytes,
		allowedRuntimes: resolveAllowedRuntimes(policy),
		allowConditionalEdges: true,
	});
	if (!validation.ok) {
		const first = validation.issues[0];
		throw new BundleError(first?.code ?? "invalid_spec", validation.issues.map((i) => `${i.code}: ${i.message}`).join("; "));
	}

	// Collect declared adapters across workflow and all reachable subgraphs.
	const adapterSpecs = new Map<string, { spec: AdapterSpec; canonical: string; where: string }>();
	const collectAdapters = (graph: SubGraphSpec, where: string) => {
		if (!isPlainRecord(graph.adapters)) return;
		for (const id of Object.keys(graph.adapters).sort()) {
			const adapter = graph.adapters[id];
			const canonical = canonicalJson(adapter);
			const prior = adapterSpecs.get(id);
			if (prior && prior.canonical !== canonical) {
				throw new BundleError("ambiguous_adapter", `adapter '${id}' conflicts between ${prior.where} and ${where}`);
			}
			if (!prior) {
				adapterSpecs.set(id, { spec: adapter, canonical, where });
			}
		}
	};
	collectAdapters(workflow, `workflow '${workflow.id}'`);
	for (const sgId of [...subgraphsMap.keys()].sort()) {
		collectAdapters(subgraphsMap.get(sgId)!, `subgraph '${sgId}'`);
	}

	// Resolve adapter files and trusted capabilities (without executing anything).
	const adapterSummaries: BundleAdapterSummary[] = [];
	const resolvedAdapters = new Map<string, ResolvedAdapter>();

	for (const adapterId of [...adapterSpecs.keys()].sort()) {
		const { spec } = adapterSpecs.get(adapterId)!;
		const adapterDigest = sha256Hex(canonicalJson(spec));

		if (spec.kind === "command") {
			let execInfo: { runtimeId: string; executablePath: string };
			try {
				execInfo = resolveCommandExecutable(spec.runtime, spec.script, policy, repoTop);
			} catch (error) {
				if (error instanceof PolicyError) throw new BundleError(error.code, error.message, spec.script);
				throw error;
			}
			const scriptBytes = await recordFile(spec.script, "script", policy.limits.maxArtifactBytes);
			const scriptSha256 = sha256Hex(scriptBytes);
			let resource;
			try {
				resource = resolveResourceLimit(spec.resource, policy);
			} catch (error) {
				if (error instanceof PolicyError) throw new BundleError(error.code, error.message);
				throw error;
			}
			const effectiveTimeoutMs = Math.min(spec.timeoutMs, policy.limits.maxAdapterTimeoutMs);
			const effectiveMaxOutputBytes = Math.min(spec.maxOutputBytes, policy.limits.maxArtifactBytes);
			const effectiveMaxStdioBytes = policy.limits.maxStdioBytes;
			const replayPolicy = spec.replayPolicy ?? "never";

			resolvedAdapters.set(adapterId, {
				adapterId,
				kind: "command",
				spec,
				executablePath: execInfo.executablePath,
				runtimeId: execInfo.runtimeId,
				scriptRelPath: spec.script,
				scriptSha256,
				...(resource ? { resource } : {}),
				effectiveTimeoutMs,
				effectiveMaxOutputBytes,
				effectiveMaxStdioBytes,
				replayPolicy,
			});
			adapterSummaries.push({
				id: adapterId,
				kind: "command",
				specSha256: adapterDigest,
				executableOrRole: execInfo.executablePath,
				...(resource ? { resource: resource.name, capacity: resource.capacity } : {}),
				timeoutMs: effectiveTimeoutMs,
				maxOutputBytes: effectiveMaxOutputBytes,
				replayPolicy,
			});
		} else {
			const roleProfile = Object.hasOwn(policy.roles, spec.role) ? policy.roles[spec.role] : undefined;
			if (!roleProfile) {
				throw new BundleError(
					"role_unconfigured",
					`agent adapter '${adapterId}' references unconfigured role '${spec.role}' in trusted local policy`,
					spec.prompt,
				);
			}
			if (roleProfile.binaryPath && isPathInside(roleProfile.binaryPath, repoTop)) {
				throw new BundleError("unsafe_path", `role '${spec.role}' binaryPath '${roleProfile.binaryPath}' must reside outside repository '${repoTop}'`);
			}
			const maxPromptBytes = Math.min(spec.maxPromptBytes, policy.limits.maxPromptBytes, roleProfile.maxPromptBytes ?? policy.limits.maxPromptBytes);
			const promptBytes = await recordFile(spec.prompt, "prompt", maxPromptBytes);
			const promptSha256 = sha256Hex(promptBytes);
			let resource;
			try {
				resource = resolveResourceLimit(spec.resource, policy);
			} catch (error) {
				if (error instanceof PolicyError) throw new BundleError(error.code, error.message);
				throw error;
			}
			const effectiveTimeoutMs = Math.min(spec.timeoutMs, policy.limits.maxAdapterTimeoutMs, roleProfile.timeoutMs ?? policy.limits.maxAdapterTimeoutMs);
			const effectiveMaxOutputBytes = Math.min(spec.maxOutputBytes, policy.limits.maxArtifactBytes, roleProfile.maxOutputBytes ?? policy.limits.maxArtifactBytes);
			const replayPolicy = spec.replayPolicy ?? "never";

			resolvedAdapters.set(adapterId, {
				adapterId,
				kind: "agent",
				spec,
				roleProfile,
				promptRelPath: spec.prompt,
				promptSha256,
				...(resource ? { resource } : {}),
				effectiveTimeoutMs,
				effectiveMaxPromptBytes: maxPromptBytes,
				effectiveMaxOutputBytes,
				replayPolicy,
			});
			adapterSummaries.push({
				id: adapterId,
				kind: "agent",
				specSha256: adapterDigest,
				executableOrRole: roleProfile.role,
				...(resource ? { resource: resource.name, capacity: resource.capacity } : {}),
				timeoutMs: effectiveTimeoutMs,
				maxOutputBytes: effectiveMaxOutputBytes,
				maxPromptBytes,
				replayPolicy,
			});
		}
	}

	// Pin optional caller-declared data files from the exact same commit.
	if (input.declaredFiles) {
		for (const relPath of [...new Set(input.declaredFiles)].sort()) {
			await recordFile(relPath, "data", policy.limits.maxArtifactBytes);
		}
	}

	// Reject any dirty referenced path in the working tree or index.
	const referencedPaths = [...fileEntries.keys()].sort();
	const statusRes = await git(repoTop, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
	if (statusRes.code !== 0) {
		throw new BundleError("invalid_revision", `git status failed: ${statusRes.stderr.trim()}`);
	}
	const dirtyPaths = parsePorcelainZ(statusRes.stdout).map((e) => e.path);
	assertNoDirtyReferencedPaths(dirtyPaths, referencedPaths);
	if (headSha && headSha === commitSha) {
		assertNoCheckoutSymlinks(repoTop, referencedPaths);
	}

	// Sort manifest entries canonically for reproducible bundle hashes.
	specEntries.sort((a, b) => (a.kind === b.kind ? a.id.localeCompare(b.id) : a.kind.localeCompare(b.kind)));
	adapterSummaries.sort((a, b) => a.id.localeCompare(b.id));
	const files = referencedPaths.map((p) => fileEntries.get(p)!);

	const effectiveLimits: GraphLimits & { maxStdioBytes: number } = {
		maxConcurrency: Math.min(policy.limits.maxConcurrency, workflow.maxConcurrency ?? workflow.limits?.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY),
		maxTotalExpansions: Math.min(policy.limits.maxTotalExpansions, workflow.limits?.maxTotalExpansions ?? policy.limits.maxTotalExpansions),
		maxDepth: Math.min(policy.limits.maxDepth, workflow.limits?.maxDepth ?? policy.limits.maxDepth),
		maxArtifactBytes: Math.min(policy.limits.maxArtifactBytes, workflow.limits?.maxArtifactBytes ?? policy.limits.maxArtifactBytes),
		maxStdioBytes: policy.limits.maxStdioBytes,
	};

	const unsignedManifest = {
		version: 1 as const,
		repoId,
		commitSha,
		workflowId: workflow.id,
		workflowSha256: specSha256(workflow),
		isolation: "read_research" as const,
		specs: specEntries,
		adapters: adapterSummaries,
		files,
		policySha256,
		effectiveLimits,
	};
	const bundleSha256 = computeBundleSha256(unsignedManifest);
	const manifest: ExecutionBundleManifest = deepFreeze({
		...unsignedManifest,
		bundleSha256,
	});

	const snapshotDir = writePrivateSnapshot(snapshotsRoot, repoId, manifest, fileBytes);
	const frozenWorkflow = deepFreeze(structuredClone(workflow));
	const frozenSubgraphs = frozenMap([...subgraphsMap.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, deepFreeze(structuredClone(v))]));
	const frozenAdapters = frozenMap([...resolvedAdapters.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, deepFreeze(structuredClone(v))]));

	const bundle: ExecutionBundle = {
		manifest,
		snapshotDir,
		workflow: frozenWorkflow,
		subgraphs: frozenSubgraphs,
		adapters: frozenAdapters,
		verifyIntact() {
			return verifySnapshotDir(snapshotDir, manifest, snapshotsRoot);
		},
	};
	return Object.freeze(bundle);
}

/** Creates a `BundlePreviewBuilder` using optional default snapshot location options. */
export function createBundlePreviewBuilder(
	defaults: { snapshotsRoot?: string; stateDir?: string; homeDir?: string; env?: NodeJS.ProcessEnv } = {},
): BundlePreviewBuilder {
	return {
		buildPreview(input) {
			return buildExecutionBundle({
				repoRoot: input.repoRoot,
				workflowId: input.workflowId,
				rev: input.rev,
				policy: input.policy,
				snapshotsRoot: defaults.snapshotsRoot,
				stateDir: defaults.stateDir,
				homeDir: defaults.homeDir,
				env: defaults.env,
			});
		},
	};
}
