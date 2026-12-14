/**
 * pi-factory — scratch `git worktree` isolation for build_review (Slice 2, Pillar 1).
 *
 * Lifecycle:
 *  1. `createScratchWorktree`: resolve `repoRoot` / `relSubdir` / `baseHead`, capture the live digest + an exact
 *     tree snapshot of the live working tree (dirty + untracked, honouring .gitignore), then
 *     `git worktree add --no-checkout -B pi-factory/<runId>/<laneId> <wtRoot> <baseHead>` +
 *     `read-tree --reset -u <liveBaseTree>` (materialise the live files) + `read-tree <baseHead>` (index = HEAD),
 *     so the scratch checkout starts byte-identical to the live one, with the same dirty-vs-HEAD picture.
 *     `<wtRoot>` lives at `<runDir>/worktrees/<laneId>` (0o700) unless `runDir` is inside `repoRoot`, in which case
 *     a `mkdtemp(os.tmpdir()/pi-factory-wt-)` directory is used — a scratch worktree is never nested in `repoRoot`.
 *  2. Builder / repair / gate / reviewers run in `wtCwd`; `repoRoot` is never touched while the run is in flight.
 *  3. `integrateScratchWorktree` (only on `verified`): drift check (live HEAD === baseHead AND the live digest is
 *     unchanged), fast-forward check (`merge-base --is-ancestor baseHead wtHead`), then the exact file delta
 *     `liveBaseTree → verifiedTree` is validated in full (path containment, no symlinked/file parents, per-path
 *     compare-and-swap against the live bytes) BEFORE any write, applied atomically per file (tmp + rename), and
 *     finally `update-ref HEAD <wtHead> <baseHead>` + `read-tree <wtHead>` when the builder committed.
 *  4. `removeScratchWorktree`: `git worktree remove --force --force` + `git branch -D` (+ rm of a tmpdir root).
 */

import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { type WorkingTreeDigest, captureWorkingTreeDigest, snapshotTree } from "./context.ts";

export type WorktreeIsolation = "worktree" | "inplace";
export const WORKTREE_ISOLATIONS: readonly WorktreeIsolation[] = ["worktree", "inplace"];

const GIT_SAFE = ["--no-optional-locks", "-c", "core.fsmonitor=false"];
/** Plumbing we run against the user's repository never executes repository hooks. */
const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];
/** Inherited git plumbing variables would silently retarget every command (e.g. GIT_INDEX_FILE → live index). */
const SCRUBBED_GIT_ENV = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_PREFIX"];
const GIT_MAX_BUFFER = 256 * 1024 * 1024;

interface GitOut {
	code: number;
	stdout: string;
	stderr: string;
	raw: Buffer;
}

function gitEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
	for (const k of SCRUBBED_GIT_ENV) delete env[k];
	return { ...env, ...extra };
}

function runGit(cwd: string, args: string[], opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): Promise<GitOut> {
	return new Promise((resolve) => {
		execFile(
			"git",
			["-C", cwd, ...GIT_SAFE, ...args],
			{ encoding: "buffer", maxBuffer: GIT_MAX_BUFFER, timeout: opts.timeoutMs ?? 120_000, env: gitEnv(opts.env) },
			(err, stdout, stderr) => {
				const code = err ? (typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 1) : 0;
				const raw = Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout ?? ""));
				resolve({ code, stdout: raw.toString("utf8"), stderr: Buffer.isBuffer(stderr) ? stderr.toString("utf8") : String(stderr ?? ""), raw });
			},
		);
	});
}

async function mustGit(cwd: string, args: string[], what: string, opts: { env?: NodeJS.ProcessEnv } = {}): Promise<GitOut> {
	const r = await runGit(cwd, args, opts);
	if (r.code !== 0) throw new Error(`${what} failed (git ${args.join(" ")}): ${r.stderr.trim() || `exit ${r.code}`}`);
	return r;
}

/** True when `child` equals or lies under `root` (both absolute, normalised). */
export function isInsideDir(root: string, child: string): boolean {
	const rel = path.relative(root, child);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function realOrResolved(p: string): string {
	const abs = path.resolve(p);
	try {
		return fs.realpathSync(abs);
	} catch {
		// Not created yet: resolve the deepest existing ancestor so symlinked parents are still honoured.
		const parent = path.dirname(abs);
		if (parent === abs) return abs;
		return path.join(realOrResolved(parent), path.basename(abs));
	}
}

function toPosix(rel: string): string {
	return rel.split(path.sep).join("/");
}

// --- probe ---------------------------------------------------------------------------

export type WorktreeProbe =
	| { ok: true; repoRoot: string; baseHead: string }
	| { ok: false; reason: "not_git" | "unborn" | "sparse"; detail: string };

/** Can `cwd` host a scratch worktree? Requires a git work tree with a valid `HEAD^{commit}` and no sparse checkout. */
export async function probeWorktreeSupport(cwd: string): Promise<WorktreeProbe> {
	try {
		if (!fs.statSync(cwd).isDirectory()) return { ok: false, reason: "not_git", detail: `${cwd} is not a directory` };
	} catch {
		return { ok: false, reason: "not_git", detail: `${cwd} does not exist` };
	}
	const top = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
	if (top.code !== 0 || !top.stdout.trim()) return { ok: false, reason: "not_git", detail: `not a git work tree: ${cwd}` };
	const repoRoot = realOrResolved(top.stdout.trim());
	const head = await runGit(repoRoot, ["rev-parse", "--verify", "-q", "HEAD^{commit}"]);
	const baseHead = head.stdout.trim();
	if (head.code !== 0 || !/^[0-9a-f]{40,64}$/.test(baseHead)) return { ok: false, reason: "unborn", detail: `HEAD has no commit yet in ${repoRoot}` };
	const sparse = await runGit(repoRoot, ["config", "--bool", "core.sparseCheckout"]);
	if (sparse.code === 0 && sparse.stdout.trim() === "true") return { ok: false, reason: "sparse", detail: `sparse checkouts are not supported by pi-factory (${repoRoot})` };
	return { ok: true, repoRoot, baseHead };
}

export class WorktreeUnavailableError extends Error {
	readonly reason: "not_git" | "unborn" | "sparse" | "setup";
	constructor(reason: "not_git" | "unborn" | "sparse" | "setup", message: string) {
		super(message);
		this.name = "WorktreeUnavailableError";
		this.reason = reason;
	}
}

// --- digests -------------------------------------------------------------------------

function underPrefix(rel: string, prefixes: readonly string[]): boolean {
	return prefixes.some((p) => rel === p || rel.startsWith(`${p}/`));
}

/**
 * Paths whose recorded state differs between two digests of the same repository (`"HEAD"` when HEAD moved,
 * `".git/index"` when the raw index changed without a per-path difference). Paths under `ignorePrefixes`
 * (e.g. a run directory that lives inside the repository) are excluded.
 */
export function diffWorkingTreeDigests(a: WorkingTreeDigest, b: WorkingTreeDigest, ignorePrefixes: readonly string[] = []): string[] {
	const out = new Set<string>();
	if (a.head !== b.head) out.add("HEAD");
	for (const rel of new Set([...Object.keys(a.entries), ...Object.keys(b.entries)])) {
		if (underPrefix(rel, ignorePrefixes)) continue;
		if (JSON.stringify(a.entries[rel] ?? null) !== JSON.stringify(b.entries[rel] ?? null)) out.add(rel);
	}
	let anyIndexDiff = false;
	for (const rel of new Set([...Object.keys(a.index), ...Object.keys(b.index)])) {
		if (a.index[rel] === b.index[rel]) continue;
		anyIndexDiff = true;
		if (!underPrefix(rel, ignorePrefixes)) out.add(rel);
	}
	if (a.indexSha !== b.indexSha && !anyIndexDiff) out.add(".git/index");
	return [...out].sort();
}

// --- create --------------------------------------------------------------------------

export interface ScratchWorktree {
	/** Live repository top level (realpath). */
	repoRoot: string;
	/** `path.relative(repoRoot, realpath(cwd))` — "" at the top level. */
	relSubdir: string;
	baseHead: string;
	/** Symbolic ref of live HEAD at setup (e.g. `"refs/heads/main"`, or `""` when detached). */
	baseSymbolicRef: string;
	liveBaselineDigest: WorkingTreeDigest;
	/** True when the live git index had staged changes differing from `baseHead` at setup time. */
	liveHasStagedChanges: boolean;
	/** Tree of the live working tree at setup (run dir excluded). */
	liveBaseTree: string;
	/** Exact tree snapshot of the scratch worktree immediately after setup (delta baseline for integration & resumed review). */
	scratchBaseTree: string;
	/** Working-tree digest of the scratch worktree immediately after setup (Owns baseline across pause/resume). */
	scratchBaselineDigest: WorkingTreeDigest;
	wtRoot: string;
	wtCwd: string;
	branch: string;
	laneId: string;
	/** `wtRoot` came from `mkdtemp(os.tmpdir())` because the run dir lies inside `repoRoot`. */
	tmpRoot: boolean;
	/** Repo-relative prefixes excluded from live drift checks (the run dir when it lives inside `repoRoot`). */
	ignorePrefixes: string[];
}

const META_FILENAME = "pi-factory-meta.json";
const HEX_SHA_RE = /^[0-9a-f]{40,64}$/;
const SCRATCH_BRANCH_RE = /^pi-factory\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

export interface CreateScratchWorktreeOptions {
	cwd: string;
	runDir: string;
	runId: string;
	laneId?: string;
	/** Scratch dir for temporary index files (inside the run dir). */
	tmpDir: string;
}

const LANE_RE = /^[A-Za-z0-9._-]+$/;

/** Compare two tree objects after stripping any in-repo `ignorePrefixes` (such as an in-repo `runsRoot`). */
export async function treesMatchModuloPrefixes(repoRoot: string, treeA: string, treeB: string, prefixes: string[], tmpDir: string): Promise<boolean> {
	if (!treeA || !treeB) return treeA === treeB;
	if (treeA === treeB) return true;
	if (prefixes.length === 0) return false;
	const [fa, fb] = await Promise.all([filterTree(repoRoot, treeA, prefixes, tmpDir), filterTree(repoRoot, treeB, prefixes, tmpDir)]);
	return fa === fb;
}
/** Remove `prefixes` from a tree object via a throwaway index (the real index is never touched). */
async function filterTree(repoRoot: string, tree: string, prefixes: string[], tmpDir: string): Promise<string> {
	fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
	const idx = path.join(tmpDir, `filter-${process.pid}-${randomBytes(4).toString("hex")}.index`);
	const env = { GIT_INDEX_FILE: idx };
	try {
		await mustGit(repoRoot, ["read-tree", tree], "filter read-tree", { env });
		await mustGit(repoRoot, ["--literal-pathspecs", "rm", "--cached", "-r", "-q", "--ignore-unmatch", "--", ...prefixes], "filter rm", { env });
		const wt = await mustGit(repoRoot, ["write-tree"], "filter write-tree", { env });
		return wt.stdout.trim();
	} finally {
		for (const f of [idx, `${idx}.lock`]) fs.rmSync(f, { force: true });
	}
}

export async function createScratchWorktree(o: CreateScratchWorktreeOptions): Promise<ScratchWorktree> {
	const probe = await probeWorktreeSupport(o.cwd);
	if (!probe.ok) throw new WorktreeUnavailableError(probe.reason, probe.detail);
	const { repoRoot, baseHead } = probe;
	const realCwd = realOrResolved(o.cwd);
	const relSubdir = path.relative(repoRoot, realCwd);
	if (!isInsideDir(repoRoot, realCwd)) throw new WorktreeUnavailableError("setup", `cwd ${realCwd} is outside repository ${repoRoot}`);
	const laneId = o.laneId ?? "build";
	if (!LANE_RE.test(laneId) || laneId === "." || laneId === "..") throw new WorktreeUnavailableError("setup", `invalid lane id ${JSON.stringify(laneId)}`);
	const branch = `pi-factory/${o.runId}/${laneId}`;
	const fmt = await runGit(repoRoot, ["check-ref-format", "--branch", branch]);
	if (fmt.code !== 0) throw new WorktreeUnavailableError("setup", `invalid scratch branch name ${JSON.stringify(branch)}`);
	const exists = await runGit(repoRoot, ["rev-parse", "--verify", "-q", `refs/heads/${branch}`]);
	if (exists.code === 0) throw new WorktreeUnavailableError("setup", `scratch branch ${branch} already exists; refusing to reset it`);

	const runDirReal = realOrResolved(o.runDir);
	const runInside = isInsideDir(repoRoot, runDirReal);
	if (runInside && runDirReal === repoRoot) throw new WorktreeUnavailableError("setup", "run directory equals the repository root");
	const ignorePrefixes = runInside ? [toPosix(path.relative(repoRoot, runDirReal))] : [];

	const liveBaselineDigest = await captureWorkingTreeDigest(repoRoot);
	if (liveBaselineDigest.head !== baseHead) throw new WorktreeUnavailableError("setup", "HEAD moved while capturing the live baseline");
	const symOut = await runGit(repoRoot, ["symbolic-ref", "-q", "HEAD"]);
	const baseSymbolicRef = symOut.code === 0 ? symOut.stdout.trim() : "";
	const stagedProbe = await runGit(repoRoot, ["diff-index", "--cached", "--quiet", baseHead, "--"]);
	const liveHasStagedChanges = stagedProbe.code !== 0;
	let liveBaseTree = await snapshotTree(repoRoot, o.tmpDir);
	if (ignorePrefixes.length > 0) liveBaseTree = await filterTree(repoRoot, liveBaseTree, ignorePrefixes, o.tmpDir);

	let wtRoot: string;
	let tmpRoot: boolean;
	if (runInside) {
		wtRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-factory-wt-")));
		tmpRoot = true;
	} else {
		const parent = path.join(runDirReal, "worktrees");
		fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
		wtRoot = path.join(parent, laneId);
		if (fs.existsSync(wtRoot)) throw new WorktreeUnavailableError("setup", `scratch worktree path already exists: ${wtRoot}`);
		fs.mkdirSync(wtRoot, { mode: 0o700 });
		tmpRoot = false;
	}
	fs.chmodSync(wtRoot, 0o700);
	if (isInsideDir(repoRoot, wtRoot)) throw new WorktreeUnavailableError("setup", `scratch worktree ${wtRoot} would be nested in ${repoRoot}`);

	const wtCwd = relSubdir ? path.join(wtRoot, relSubdir) : wtRoot;
	const wt: ScratchWorktree = {
		repoRoot,
		relSubdir,
		baseHead,
		baseSymbolicRef,
		liveBaselineDigest,
		liveHasStagedChanges,
		liveBaseTree,
		scratchBaseTree: liveBaseTree,
		scratchBaselineDigest: liveBaselineDigest,
		wtRoot,
		wtCwd,
		branch,
		laneId,
		tmpRoot,
		ignorePrefixes,
	};
	try {
		await mustGit(repoRoot, [...NO_HOOKS, "worktree", "add", "--no-checkout", "-B", branch, wtRoot, baseHead], "git worktree add");
		await mustGit(wtRoot, ["read-tree", "--reset", "-u", liveBaseTree], "worktree read-tree --reset -u");
		// Copy the live index file into the scratch worktree's private gitdir so force-staged ignored files
		// (`git add -f`) remain tracked inside the scratch worktree and are never treated as deleted on no-op builds.
		const liveIdxOut = await mustGit(repoRoot, ["rev-parse", "--git-path", "index"], "resolve live index");
		const wtIdxOut = await mustGit(wtRoot, ["rev-parse", "--git-path", "index"], "resolve scratch index");
		const wtGitDirOut = await mustGit(wtRoot, ["rev-parse", "--git-dir"], "resolve scratch gitdir");
		const liveIdxPath = path.resolve(repoRoot, liveIdxOut.stdout.trim());
		const wtIdxPath = path.resolve(wtRoot, wtIdxOut.stdout.trim());
		const wtGitDir = path.resolve(wtRoot, wtGitDirOut.stdout.trim());
		if (fs.existsSync(liveIdxPath)) {
			fs.copyFileSync(liveIdxPath, wtIdxPath);
			if (ignorePrefixes.length > 0) {
				await mustGit(wtRoot, ["--literal-pathspecs", "rm", "--cached", "-r", "-q", "--ignore-unmatch", "--", ...ignorePrefixes], "scrub runDir from scratch index");
			}
		} else {
			await mustGit(wtRoot, ["read-tree", baseHead], "worktree read-tree <baseHead>");
		}
		// Cache stat info in the SCRATCH index only (exit 1 just means "files differ from HEAD").
		await runGit(wtRoot, ["update-index", "-q", "--refresh"]);
		fs.mkdirSync(wtCwd, { recursive: true });
		const st = fs.lstatSync(wtCwd);
		if (!st.isDirectory() || !isInsideDir(wtRoot, fs.realpathSync(wtCwd))) throw new Error(`scratch cwd ${wtCwd} is not a directory inside ${wtRoot}`);
		wt.scratchBaseTree = await snapshotTree(wtRoot, o.tmpDir);
		wt.scratchBaselineDigest = await captureWorkingTreeDigest(wtRoot);
		// Store metadata inside the worktree's private gitdir (<repo>/.git/worktrees/<name>/pi-factory-meta.json):
		// never in world-writable /tmp, invisible to git status/snapshotTree, and auto-cleaned on `git worktree remove`.
		fs.writeFileSync(path.join(wtGitDir, META_FILENAME), `${JSON.stringify(wt, null, 2)}\n`, { mode: 0o600 });
	} catch (err) {
		await removeScratchWorktree(wt);
		throw err instanceof WorktreeUnavailableError ? err : new WorktreeUnavailableError("setup", (err as Error)?.message ?? String(err));
	}
	return wt;
}

function isDigestObject(v: unknown): v is WorkingTreeDigest {
	if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
	const d = v as Record<string, unknown>;
	return typeof d.head === "string" && typeof d.indexSha === "string" && typeof d.entries === "object" && d.entries !== null && typeof d.index === "object" && d.index !== null;
}

/** Reattach to a preserved scratch worktree from an earlier paused run so prior edits & commits survive resume. */
export async function reattachScratchWorktree(wtRootInput: string, expectedLiveCwd: string): Promise<ScratchWorktree> {
	const probe = await probeWorktreeSupport(expectedLiveCwd);
	if (!probe.ok) throw new WorktreeUnavailableError(probe.reason, probe.detail);
	let wtRoot: string;
	try {
		wtRoot = fs.realpathSync(path.resolve(wtRootInput));
	} catch {
		throw new WorktreeUnavailableError("setup", `preserved worktree does not exist: ${wtRootInput}`);
	}
	if (isInsideDir(probe.repoRoot, wtRoot)) {
		throw new WorktreeUnavailableError("setup", `refusing to reattach path inside live repository: ${wtRoot}`);
	}
	const [top, wtGitDirOut, wtCommonOut, liveCommonOut] = await Promise.all([
		runGit(wtRoot, ["rev-parse", "--show-toplevel"]),
		runGit(wtRoot, ["rev-parse", "--git-dir"]),
		runGit(wtRoot, ["rev-parse", "--git-common-dir"]),
		runGit(probe.repoRoot, ["rev-parse", "--git-common-dir"]),
	]);
	if (top.code !== 0 || realOrResolved(top.stdout.trim()) !== wtRoot) {
		throw new WorktreeUnavailableError("setup", `${wtRoot} is no longer an active git worktree`);
	}
	if (wtGitDirOut.code !== 0 || wtCommonOut.code !== 0 || liveCommonOut.code !== 0) {
		throw new WorktreeUnavailableError("setup", `failed to verify git worktree linkage for ${wtRoot}`);
	}
	const wtGitDir = realOrResolved(path.resolve(wtRoot, wtGitDirOut.stdout.trim()));
	const wtCommonDir = realOrResolved(path.resolve(wtRoot, wtCommonOut.stdout.trim()));
	const liveCommonDir = realOrResolved(path.resolve(probe.repoRoot, liveCommonOut.stdout.trim()));
	if (wtCommonDir !== liveCommonDir || wtGitDir === wtCommonDir) {
		throw new WorktreeUnavailableError("setup", `${wtRoot} is not a linked scratch worktree of ${probe.repoRoot}`);
	}
	const metaFile = path.join(wtGitDir, META_FILENAME);
	let raw: unknown;
	try {
		raw = JSON.parse(fs.readFileSync(metaFile, "utf8"));
	} catch {
		throw new WorktreeUnavailableError("setup", `missing or corrupt worktree metadata at ${metaFile}`);
	}
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		throw new WorktreeUnavailableError("setup", "invalid worktree metadata format");
	}
	const meta = raw as ScratchWorktree;
	if (
		meta.repoRoot !== probe.repoRoot ||
		typeof meta.branch !== "string" ||
		!SCRATCH_BRANCH_RE.test(meta.branch) ||
		typeof meta.baseHead !== "string" ||
		!HEX_SHA_RE.test(meta.baseHead) ||
		typeof meta.liveBaseTree !== "string" ||
		!HEX_SHA_RE.test(meta.liveBaseTree) ||
		typeof meta.scratchBaseTree !== "string" ||
		!HEX_SHA_RE.test(meta.scratchBaseTree) ||
		typeof meta.relSubdir !== "string" ||
		typeof meta.baseSymbolicRef !== "string" ||
		typeof meta.liveHasStagedChanges !== "boolean" ||
		!Array.isArray(meta.ignorePrefixes) ||
		!meta.ignorePrefixes.every((p) => typeof p === "string") ||
		!isDigestObject(meta.liveBaselineDigest) ||
		!isDigestObject(meta.scratchBaselineDigest)
	) {
		throw new WorktreeUnavailableError("setup", "worktree metadata failed schema or ownership validation");
	}
	const wtCwd = meta.relSubdir ? path.resolve(wtRoot, meta.relSubdir) : wtRoot;
	const st = lstatOrNull(wtCwd);
	if (!st || !st.isDirectory() || !isInsideDir(wtRoot, realOrResolved(wtCwd))) {
		throw new WorktreeUnavailableError("setup", `worktree relSubdir escapes scratch root: ${JSON.stringify(meta.relSubdir)}`);
	}
	return { ...meta, wtRoot, wtCwd };
}

export interface FactoryWriteRecord {
	path: string;
	sha256: string;
	size: number;
	mode?: number;
	bytes?: Buffer;
	pre?: { existed: boolean; sha256?: string; size?: number; mode?: number };
}

/**
 * Record files the FACTORY itself wrote into the live checkout after a run settled (opt-in tracker sync) into a
 * preserved worktree's live baseline, so a later resume does not mistake them for user drift.
 *
 * Pre-write AND post-write fingerprints (including file mode) are checked:
 *  - Pre-write must match the preserved worktree's saved live baseline (`liveBaselineDigest` / `liveBaseTree`),
 *    so a user edit made to `DECISIONS.md` or `STATE.md` *before* tracker sync ran is NEVER absorbed.
 *  - Post-write must match both disk (`lstat` mode/size + sha256) and the newly captured digest entry `v`,
 *    so a user `chmod` or byte edit *after* tracker sync ran stays visible as drift.
 *  - `meta.liveBaseTree` is updated ONLY for accepted non-ignored paths via a throwaway index.
 */
export async function recordFactoryLiveWrites(wtRoot: string, outputs: ReadonlyArray<FactoryWriteRecord>, tmpDir?: string): Promise<string[]> {
	try {
		const [gd, wtCommonOut] = await Promise.all([runGit(wtRoot, ["rev-parse", "--git-dir"]), runGit(wtRoot, ["rev-parse", "--git-common-dir"])]);
		if (gd.code !== 0 || wtCommonOut.code !== 0) return [];
		const wtGitDir = realOrResolved(path.resolve(wtRoot, gd.stdout.trim()));
		const wtCommonDir = realOrResolved(path.resolve(wtRoot, wtCommonOut.stdout.trim()));
		if (wtGitDir === wtCommonDir) return []; // refuse main checkout
		const metaFile = path.join(wtGitDir, META_FILENAME);
		const metaSt = lstatOrNull(metaFile);
		if (!metaSt || metaSt.isSymbolicLink() || !metaSt.isFile()) return [];
		const meta = JSON.parse(fs.readFileSync(metaFile, "utf8")) as ScratchWorktree;
		if (!isDigestObject(meta.liveBaselineDigest) || typeof meta.repoRoot !== "string" || typeof meta.liveBaseTree !== "string") return [];
		const root = meta.repoRoot;
		const liveCommonOut = await runGit(root, ["rev-parse", "--git-common-dir"]);
		if (liveCommonOut.code !== 0 || realOrResolved(path.resolve(root, liveCommonOut.stdout.trim())) !== wtCommonDir) return [];

		const preMatchesBaseline = async (rel: string, pre: FactoryWriteRecord["pre"]): Promise<boolean> => {
			if (!pre) return true;
			const baseEntry = meta.liveBaselineDigest.entries[rel];
			if (baseEntry) {
				if (baseEntry.kind === "missing") return !pre.existed;
				if (baseEntry.kind === "file") {
					return Boolean(pre.existed && pre.sha256 === baseEntry.sha256 && pre.size === baseEntry.size && (pre.mode === undefined || pre.mode === baseEntry.mode));
				}
				return false;
			}
			// Check whether `rel` existed in `meta.liveBaseTree` (covers clean tracked files & collapsed untracked dirs).
			const ls = await runGit(root, ["ls-tree", "-z", "--full-tree", meta.liveBaseTree, "--", rel]);
			const rec = ls.code === 0 ? ls.stdout.split("\0").find(Boolean) : undefined;
			if (!rec) {
				// Absent from `liveBaseTree`: either genuinely did not exist, or was `.gitignore`d at baseline.
				if (!pre.existed) return true;
				const ign = await runGit(root, ["check-ignore", "-q", "--", rel]);
				// An unignored file that wasn't in `liveBaseTree` was created by the user after baseline capture!
				return ign.code === 0;
			}
			if (!pre.existed) return false;
			const m = /^(\d{6}) blob ([0-9a-f]+)\t/s.exec(rec);
			if (!m) return false;
			const gitExecBit = m[1] === "100755";
			if (pre.mode !== undefined && Boolean(pre.mode & 0o111) !== gitExecBit) return false;
			const blob = await runGit(root, ["cat-file", "blob", m[2]!]);
			if (blob.code !== 0) return false;
			return blob.raw.length === pre.size && createHash("sha256").update(blob.raw).digest("hex") === pre.sha256;
		};

		const ours = new Map<string, FactoryWriteRecord>();
		for (const o of outputs) {
			const abs = realOrResolved(o.path);
			if (!isInsideDir(root, abs) || abs === root) continue;
			const rel = toPosix(path.relative(root, abs));
			if (await preMatchesBaseline(rel, o.pre)) {
				ours.set(rel, o);
			}
		}
		if (ours.size === 0) return [];

		const matchesPost = (rel: string, digestEntry?: { kind: string; sha256?: string; size?: number; mode?: number }): boolean => {
			const want = ours.get(rel);
			if (!want) return false;
			try {
				const st = fs.lstatSync(path.join(root, rel));
				if (!st.isFile() || st.size !== want.size) return false;
				if (want.mode !== undefined && (st.mode & 0o7777) !== (want.mode & 0o7777)) return false;
				const diskSha = createHash("sha256").update(fs.readFileSync(path.join(root, rel))).digest("hex");
				if (diskSha !== want.sha256) return false;
				if (digestEntry && digestEntry.kind === "file") {
					if (digestEntry.size !== want.size || digestEntry.sha256 !== want.sha256) return false;
					if (want.mode !== undefined && digestEntry.mode !== undefined && (digestEntry.mode & 0o7777) !== (want.mode & 0o7777)) return false;
				}
				return true;
			} catch {
				return false;
			}
		};
		const now = await captureWorkingTreeDigest(root);
		const entries = { ...meta.liveBaselineDigest.entries };
		const accepted: string[] = [];
		for (const [k, v] of Object.entries(now.entries)) {
			if (ours.has(k)) {
				if (v.kind === "file" && matchesPost(k, v)) {
					entries[k] = v;
					accepted.push(k);
				}
				continue;
			}
			if (v.kind === "dir" && !meta.liveBaselineDigest.entries[k]) {
				let files: string[];
				try {
					files = (fs.readdirSync(path.join(root, k), { recursive: true, withFileTypes: true }) as fs.Dirent[])
						.filter((d) => !d.isDirectory())
						.map((d) => toPosix(path.relative(root, path.join(d.parentPath, d.name))));
				} catch {
					continue;
				}
				if (files.length > 0 && files.every((f) => matchesPost(f))) {
					entries[k] = v;
					accepted.push(...files);
				}
			}
		}
		// Tracked tracker files restored to their committed bytes leave `git status`: drop a stale baseline entry only when ours.
		for (const rel of ours.keys()) if (!now.entries[rel] && entries[rel] && matchesPost(rel)) {
			delete entries[rel];
			accepted.push(rel);
		}
		if (accepted.length === 0) return [];
		const uniqueAccepted = [...new Set(accepted)];

		// Advance `meta.liveBaseTree` for ONLY the accepted non-ignored tracker outputs via a throwaway index.
		const scratchIdxDir = tmpDir ?? os.tmpdir();
		fs.mkdirSync(scratchIdxDir, { recursive: true, mode: 0o700 });
		const idx = path.join(scratchIdxDir, `rebase-${process.pid}-${randomBytes(4).toString("hex")}.index`);
		const env = { GIT_INDEX_FILE: idx };
		try {
			await mustGit(root, ["read-tree", meta.liveBaseTree], "rebase read-tree", { env });
			for (const rel of uniqueAccepted) {
				const rec = ours.get(rel);
				if (!rec) continue;
				// Check whether `rel` is already in `liveBaseTree` or unignored.
				const inTree = (await runGit(root, ["ls-tree", "-z", "--full-tree", meta.liveBaseTree, "--", rel])).stdout.trim().length > 0;
				const ignored = !inTree && (await runGit(root, ["check-ignore", "-q", "--", rel])).code === 0;
				if (ignored) continue;
				const bytes = rec.bytes ?? fs.readFileSync(path.join(root, rel));
				const tmpBlob = path.join(scratchIdxDir, `blob-${process.pid}-${randomBytes(4).toString("hex")}`);
				let blobSha: string;
				try {
					fs.writeFileSync(tmpBlob, bytes, { mode: 0o600, flag: "wx" });
					blobSha = (await mustGit(root, ["hash-object", "-w", "--path", rel, "--", tmpBlob], "rebase hash-object")).stdout.trim();
				} finally {
					fs.rmSync(tmpBlob, { force: true });
				}
				const gitMode = rec.mode !== undefined && (rec.mode & 0o111) ? "100755" : "100644";
				await mustGit(root, ["update-index", "--add", "--cacheinfo", `${gitMode},${blobSha},${rel}`], "rebase update-index", { env });
			}
			meta.liveBaseTree = (await mustGit(root, ["write-tree"], "rebase write-tree", { env })).stdout.trim();
		} finally {
			fs.rmSync(idx, { force: true });
		}

		meta.liveBaselineDigest = { ...meta.liveBaselineDigest, entries };
		fs.writeFileSync(metaFile, `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
		return uniqueAccepted;
	} catch {
		return [];
	}
}

/** Best-effort removal of the scratch worktree directory, metadata, and branch. Never touches the live working tree. */
export async function removeScratchWorktree(wt: Pick<ScratchWorktree, "repoRoot" | "wtRoot" | "branch">): Promise<void> {
	if (!SCRATCH_BRANCH_RE.test(wt.branch)) throw new Error(`refusing to delete non-scratch branch ${JSON.stringify(wt.branch)}`);
	await runGit(wt.repoRoot, [...NO_HOOKS, "worktree", "remove", "--force", "--force", wt.wtRoot]);
	if (!isInsideDir(wt.repoRoot, wt.wtRoot)) {
		try {
			fs.rmSync(wt.wtRoot, { recursive: true, force: true });
		} catch {
			// ignore
		}
	}
	await runGit(wt.repoRoot, ["worktree", "prune"]);
	await runGit(wt.repoRoot, [...NO_HOOKS, "branch", "-D", wt.branch]);
}

/** Current HEAD of the scratch worktree. */
export async function worktreeHead(wtRoot: string): Promise<string> {
	const r = await runGit(wtRoot, ["rev-parse", "--verify", "-q", "HEAD^{commit}"]);
	return r.code === 0 ? r.stdout.trim() : "";
}

/**
 * The launcher anchors subdirectory checks as `cd '<repoRoot>' && …`; inside the scratch worktree that prefix must
 * point at `<wtRoot>` instead, or the gate would test (and possibly mutate) the live checkout.
 */
export function rewriteCheckCommandForWorktree(cmd: string | undefined, repoRoot: string, wtRoot: string): string | undefined {
	if (!cmd) return cmd;
	const q = (s: string) => `'${s.split("'").join(`'\\''`)}'`;
	for (const root of new Set([repoRoot, path.resolve(repoRoot)])) {
		const prefix = `cd ${q(root)} && `;
		if (cmd.startsWith(prefix)) return `cd ${q(wtRoot)} && ${cmd.slice(prefix.length)}`;
	}
	return cmd;
}

// --- integrate -----------------------------------------------------------------------

export interface DeltaEntry {
	srcMode: string;
	dstMode: string;
	srcSha: string;
	dstSha: string;
	status: string;
	path: string;
}

/** Parse `git diff-tree -r --no-renames -z` output. */
export function parseDiffTreeZ(raw: string): DeltaEntry[] {
	const parts = raw.split("\0");
	const out: DeltaEntry[] = [];
	for (let i = 0; i + 1 < parts.length; i += 2) {
		const meta = parts[i];
		const p = parts[i + 1];
		if (!meta) break;
		const m = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])\d*$/.exec(meta);
		if (!m) throw new Error(`unparseable diff-tree record: ${JSON.stringify(meta)}`);
		out.push({ srcMode: m[1], dstMode: m[2], srcSha: m[3], dstSha: m[4], status: m[5], path: p });
	}
	return out;
}

export class IntegrationConflict extends Error {
	readonly paths: string[];
	constructor(message: string, paths: string[] = []) {
		super(message);
		this.name = "IntegrationConflict";
		this.paths = paths;
	}
}

const NULL_MODE = "000000";
const FILE_MODES = new Set(["100644", "100755"]);
const LINK_MODE = "120000";

/** Reject absolute paths, `.`/`..`/empty segments, `.git` segments (any case), NUL and backslashes. */
export function validateDeltaPath(rel: string): void {
	if (!rel || rel.includes("\0") || rel.includes("\\") || rel.startsWith("/")) throw new IntegrationConflict(`unsafe path in delta: ${JSON.stringify(rel)}`, [rel]);
	for (const seg of rel.split("/")) {
		if (seg === "" || seg === "." || seg === ".." || seg.toLowerCase() === ".git") throw new IntegrationConflict(`unsafe path in delta: ${JSON.stringify(rel)}`, [rel]);
	}
}

function lstatOrNull(p: string): fs.Stats | null {
	try {
		return fs.lstatSync(p);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT" || (err as NodeJS.ErrnoException).code === "ENOTDIR") return null;
		throw err;
	}
}

async function blobBuffer(repoRoot: string, sha: string): Promise<Buffer> {
	return (await mustGit(repoRoot, ["cat-file", "blob", sha], "cat-file blob")).raw;
}

/** Live bytes still equal the delta's source side (compare-and-swap guard against overwriting user data). */
async function liveMatchesSource(repoRoot: string, e: DeltaEntry): Promise<boolean> {
	const abs = path.join(repoRoot, e.path);
	const st = lstatOrNull(abs);
	if (!st) return false;
	if (e.srcMode === LINK_MODE) {
		if (!st.isSymbolicLink()) return false;
		return fs.readlinkSync(abs) === (await blobBuffer(repoRoot, e.srcSha)).toString("utf8");
	}
	if (!FILE_MODES.has(e.srcMode) || !st.isFile()) return false;
	const h = await runGit(repoRoot, ["hash-object", "-t", "blob", `--path=${e.path}`, "--", abs]);
	return h.code === 0 && h.stdout.trim() === e.srcSha;
}

type LiveEntrySnapshot =
	| { kind: "absent" }
	| { kind: "link"; target: string }
	| { kind: "file"; bytes: Buffer; mode: number };

type StagedWritePayload =
	| { kind: "link"; target: string }
	| { kind: "file"; bytes: Buffer; mode: number };

interface PlannedDelta {
	/** True deletions ONLY (`srcMode !== "000000" && dstMode === "000000"`). */
	deletes: DeltaEntry[];
	/** Additions, modifications, and file↔symlink replacements (`dstMode !== "000000"`), replaced atomically via rename. */
	writes: DeltaEntry[];
	expectedLive: Map<string, LiveEntrySnapshot>;
	payloads: Map<string, StagedWritePayload>;
}

function captureLiveEntrySync(abs: string): LiveEntrySnapshot | "other" {
	const st = lstatOrNull(abs);
	if (!st) return { kind: "absent" };
	if (st.isSymbolicLink()) return { kind: "link", target: fs.readlinkSync(abs) };
	if (st.isFile()) return { kind: "file", bytes: fs.readFileSync(abs), mode: st.mode & 0o777 };
	return "other";
}

function matchesLiveSnapshotSync(abs: string, expected: LiveEntrySnapshot): boolean {
	const cur = captureLiveEntrySync(abs);
	if (cur === "other" || cur.kind !== expected.kind) return false;
	if (cur.kind === "absent") return true;
	if (cur.kind === "link" && expected.kind === "link") return cur.target === expected.target;
	if (cur.kind === "file" && expected.kind === "file") return Buffer.compare(cur.bytes, expected.bytes) === 0;
	return false;
}

/** Validate every delta entry and pre-load all replacement blobs (using scratch's reviewed .gitattributes) BEFORE anything in `repoRoot` is touched. */
async function planDelta(repoRoot: string, entries: DeltaEntry[], filterCwd: string): Promise<PlannedDelta> {
	const deletes: DeltaEntry[] = [];
	const writes: DeltaEntry[] = [];
	for (const e of entries) {
		validateDeltaPath(e.path);
		for (const mode of [e.srcMode, e.dstMode]) {
			if (mode !== NULL_MODE && mode !== LINK_MODE && !FILE_MODES.has(mode)) {
				throw new IntegrationConflict(`unsupported entry mode ${mode} (gitlink/submodule?) at ${e.path}`, [e.path]);
			}
		}
		if (e.srcMode !== NULL_MODE && e.dstMode === NULL_MODE) deletes.push(e);
		if (e.dstMode !== NULL_MODE) writes.push(e);
	}
	// Paths whose current live file/symlink entry is deleted so a directory can take its place.
	const trueDeleted = new Set(deletes.map((e) => e.path));
	const expectedLive = new Map<string, LiveEntrySnapshot>();
	const payloads = new Map<string, StagedWritePayload>();
	const conflicts: string[] = [];
	const reasons: string[] = [];
	const conflict = (p: string, why: string) => {
		conflicts.push(p);
		reasons.push(`${p}: ${why}`);
	};
	for (const e of entries) {
		const segs = e.path.split("/");
		let parentOk = true;
		for (let i = 0; i < segs.length - 1; i++) {
			const relParent = segs.slice(0, i + 1).join("/");
			const st = lstatOrNull(path.join(repoRoot, relParent));
			if (!st) break;
			if (st.isDirectory()) continue;
			if (e.dstMode !== NULL_MODE && e.srcMode === NULL_MODE && trueDeleted.has(relParent)) break;
			conflict(e.path, st.isSymbolicLink() ? `traverses symlinked parent ${relParent}` : `parent ${relParent} is not a directory`);
			parentOk = false;
			break;
		}
		if (!parentOk) continue;
		const abs = path.join(repoRoot, e.path);
		if (e.srcMode === NULL_MODE) {
			const snap = captureLiveEntrySync(abs);
			if (snap !== "other" && snap.kind === "absent") expectedLive.set(e.path, snap);
			else conflict(e.path, "already exists in the live checkout");
		} else {
			if (!(await liveMatchesSource(repoRoot, e))) {
				conflict(e.path, "live content differs from the reviewed baseline");
			} else {
				const snap = captureLiveEntrySync(abs);
				if (snap === "other" || snap.kind === "absent") conflict(e.path, "live entry changed type during preflight");
				else expectedLive.set(e.path, snap);
			}
		}
	}
	if (conflicts.length > 0) throw new IntegrationConflict(`integration refused: ${reasons.join("; ")}`, conflicts);

	// Pre-stage all replacement bytes/symlinks from git object storage BEFORE mutating the live checkout.
	for (const e of writes) {
		if (e.dstMode === LINK_MODE) {
			payloads.set(e.path, { kind: "link", target: (await blobBuffer(filterCwd, e.dstSha)).toString("utf8") });
		} else {
			const bytes = (await mustGit(filterCwd, ["cat-file", "--filters", `--path=${e.path}`, e.dstSha], "cat-file --filters")).raw;
			payloads.set(e.path, { kind: "file", bytes, mode: e.dstMode === "100755" ? 0o755 : 0o644 });
		}
	}
	return { deletes, writes, expectedLive, payloads };
}

function tmpSibling(abs: string): string {
	return path.join(path.dirname(abs), `.${path.basename(abs).slice(0, 64)}.pi-factory-${randomBytes(6).toString("hex")}.tmp`);
}

function checkAncestorsRealDirsSync(repoRoot: string, relPath: string, pendingDeletes?: ReadonlySet<string>): void {
	const segs = relPath.split("/");
	let cur = repoRoot;
	for (let i = 0; i < segs.length - 1; i++) {
		const prefix = segs.slice(0, i + 1).join("/");
		cur = path.join(cur, segs[i]!);
		const st = lstatOrNull(cur);
		if (!st) break;
		if (st.isDirectory()) continue;
		if (pendingDeletes?.has(prefix)) break;
		throw new IntegrationConflict(`concurrent parent replacement detected at ${prefix}`, [relPath]);
	}
}

/** mkdir -p below `repoRoot`, recording newly created dirs for rollback and refusing non-directory ancestors. */
function ensureDirInsideSync(repoRoot: string, relDir: string, createdDirs: string[]): void {
	if (!relDir) return;
	let cur = repoRoot;
	for (const seg of relDir.split("/")) {
		cur = path.join(cur, seg);
		const st = lstatOrNull(cur);
		if (!st) {
			fs.mkdirSync(cur, { mode: 0o755 });
			createdDirs.push(cur);
			continue;
		}
		if (st.isSymbolicLink() || !st.isDirectory()) throw new IntegrationConflict(`refusing to write through ${path.relative(repoRoot, cur)} (not a real directory)`, [relDir]);
	}
}

function pruneEmptyParentsSync(repoRoot: string, rel: string, prunedDirs: string[]): void {
	let dir = path.dirname(path.join(repoRoot, rel));
	while (dir !== repoRoot && isInsideDir(repoRoot, dir)) {
		try {
			fs.rmdirSync(dir);
			prunedDirs.push(dir);
		} catch {
			return;
		}
		dir = path.dirname(dir);
	}
}

interface RollbackJournal {
	restores: Array<{ rel: string; prev: LiveEntrySnapshot }>;
	createdDirs: string[];
	prunedDirs: string[];
}

function restoreJournalSync(repoRoot: string, journal: RollbackJournal): void {
	const reversedRestores = [...journal.restores].reverse();
	// 1. Remove newly added entries (`prev.kind === "absent"`) FIRST so newly created parent dirs become empty.
	for (const item of reversedRestores) {
		if (item.prev.kind !== "absent") continue;
		try {
			fs.rmSync(path.join(repoRoot, item.rel), { force: true });
		} catch {
			// best effort
		}
	}
	// 2. Remove newly created directories (essential before restoring a file that was replaced by a directory!).
	for (const dir of [...journal.createdDirs].reverse()) {
		try {
			fs.rmdirSync(dir);
		} catch {
			// not empty
		}
	}
	// 3. Recreate any pruned parent dirs.
	for (const dir of [...journal.prunedDirs].reverse()) {
		try {
			fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
		} catch {
			// best effort
		}
	}
	// 4. Restore overwritten or deleted files/symlinks (`prev.kind !== "absent"`).
	for (const item of reversedRestores) {
		if (item.prev.kind === "absent") continue;
		const abs = path.join(repoRoot, item.rel);
		try {
			fs.mkdirSync(path.dirname(abs), { recursive: true, mode: 0o755 });
			const tmp = tmpSibling(abs);
			if (item.prev.kind === "link") {
				fs.symlinkSync(item.prev.target, tmp);
			} else {
				fs.writeFileSync(tmp, item.prev.bytes, { mode: item.prev.mode, flag: "wx" });
				fs.chmodSync(tmp, item.prev.mode);
			}
			fs.renameSync(tmp, abs);
		} catch {
			// best effort
		}
	}
}

/**
 * Purely synchronous compare-and-swap filesystem apply (ZERO `await` yields between per-file verification and
 * atomic `renameSync`/`unlinkSync`), returning a rollback journal so a mid-apply or git-ref failure restores
 * `repoRoot` byte-for-byte.
 */
function applyDeltaSync(repoRoot: string, plan: PlannedDelta): RollbackJournal {
	const journal: RollbackJournal = { restores: [], createdDirs: [], prunedDirs: [] };
	const sortedWrites = [...plan.writes].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	const pendingDeletes = new Set(plan.deletes.map((d) => d.path));
	try {
		// Re-verify ALL target paths and parent directories synchronously right before any mutation starts.
		for (const e of plan.deletes) {
			checkAncestorsRealDirsSync(repoRoot, e.path);
			const expected = plan.expectedLive.get(e.path) ?? { kind: "absent" };
			if (!matchesLiveSnapshotSync(path.join(repoRoot, e.path), expected)) {
				throw new IntegrationConflict(`live checkout changed concurrently at ${e.path}`, [e.path]);
			}
		}
		for (const e of sortedWrites) {
			checkAncestorsRealDirsSync(repoRoot, e.path, pendingDeletes);
			const expected = plan.expectedLive.get(e.path) ?? { kind: "absent" };
			if (!matchesLiveSnapshotSync(path.join(repoRoot, e.path), expected)) {
				throw new IntegrationConflict(`live checkout changed concurrently at ${e.path}`, [e.path]);
			}
		}
		for (const e of plan.deletes) {
			const abs = path.join(repoRoot, e.path);
			const prev = plan.expectedLive.get(e.path) ?? { kind: "absent" };
			journal.restores.push({ rel: e.path, prev });
			try {
				fs.unlinkSync(abs);
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
			}
			pruneEmptyParentsSync(repoRoot, e.path, journal.prunedDirs);
		}
		for (const e of sortedWrites) {
			const abs = path.join(repoRoot, e.path);
			const prev = plan.expectedLive.get(e.path) ?? { kind: "absent" };
			const payload = plan.payloads.get(e.path)!;
			ensureDirInsideSync(repoRoot, path.posix.dirname(e.path) === "." ? "" : path.posix.dirname(e.path), journal.createdDirs);
			if (!matchesLiveSnapshotSync(abs, prev)) {
				throw new IntegrationConflict(`live checkout changed concurrently at ${e.path}`, [e.path]);
			}
			const tmp = tmpSibling(abs);
			try {
				if (payload.kind === "link") {
					fs.symlinkSync(payload.target, tmp);
				} else {
					fs.writeFileSync(tmp, payload.bytes, { mode: payload.mode, flag: "wx" });
					fs.chmodSync(tmp, payload.mode);
				}
				journal.restores.push({ rel: e.path, prev });
				fs.renameSync(tmp, abs);
			} catch (err) {
				fs.rmSync(tmp, { force: true });
				throw err;
			}
		}
		return journal;
	} catch (err) {
		restoreJournalSync(repoRoot, journal);
		throw err;
	}
}

export type IntegrateOutcome =
	| { ok: true; paths: string[]; headAdvanced: boolean; wtHead: string }
	| { ok: false; reason: "drift" | "head_diverged" | "post_review_change" | "unsafe_delta" | "apply_failed"; detail: string; paths: string[] };

/**
 * Integrate the verified scratch tree into the live checkout with transactional rollback:
 *  - Every refusal happens before the first write.
 *  - Modified (`M`/`T`) files are replaced atomically via `renameSync` (never pre-unlinked).
 *  - Replacement blobs are pre-staged before any mutation so the filesystem phase is 100% synchronous with
 *    per-file compare-and-swap checks; any mid-apply or index/ref failure rolls back files, `.git/index`, and `HEAD`.
 */
export async function integrateScratchWorktree(
	wt: ScratchWorktree,
	verifiedTree: string,
	opts: { runId?: string; tmpDir: string; signal?: AbortSignal; expectedWtHead?: string },
): Promise<IntegrateOutcome> {
	if (opts.signal?.aborted) return { ok: false, reason: "drift", detail: "run aborted before integration", paths: [] };
	// 1. Live drift check (digest, symbolic HEAD ref, AND full working-tree snapshot to catch assume-unchanged edits).
	const [liveNow, curSym, liveTreeNow] = await Promise.all([
		captureWorkingTreeDigest(wt.repoRoot),
		runGit(wt.repoRoot, ["symbolic-ref", "-q", "HEAD"]),
		wt.liveBaseTree ? snapshotTree(wt.repoRoot, opts.tmpDir) : Promise.resolve(""),
	]);
	const curSymRef = curSym.code === 0 ? curSym.stdout.trim() : "";
	const drift = diffWorkingTreeDigests(wt.liveBaselineDigest, liveNow, wt.ignorePrefixes);
	const treeMatches = !wt.liveBaseTree || (await treesMatchModuloPrefixes(wt.repoRoot, wt.liveBaseTree, liveTreeNow, wt.ignorePrefixes, opts.tmpDir));
	if (liveNow.head !== wt.baseHead || curSymRef !== (wt.baseSymbolicRef ?? "") || drift.length > 0 || !treeMatches) {
		return {
			ok: false,
			reason: "drift",
			detail: `live checkout changed while the run was in flight: ${drift.join(", ") || (curSymRef !== (wt.baseSymbolicRef ?? "") ? "branch HEAD" : !treeMatches ? "working-tree snapshot" : "HEAD")}`,
			paths: drift.length ? drift : ["HEAD"],
		};
	}
	// 2. The scratch tree must still be exactly what the reviewers approved.
	const [wtNow, wtSym] = await Promise.all([snapshotTree(wt.wtRoot, opts.tmpDir), runGit(wt.wtRoot, ["symbolic-ref", "-q", "HEAD"])]);
	if (wtNow !== verifiedTree) {
		return { ok: false, reason: "post_review_change", detail: `scratch worktree changed after review (${verifiedTree.slice(0, 12)} → ${wtNow.slice(0, 12)})`, paths: [] };
	}
	// 3. Builder commits: fast-forward check + staged-index preservation + committed-vs-reviewed tree consistency.
	const wtHead = await worktreeHead(wt.wtRoot);
	if (!wtHead) return { ok: false, reason: "head_diverged", detail: "scratch worktree HEAD does not resolve", paths: [] };
	if (opts.expectedWtHead !== undefined) {
		const wtSymRef = wtSym.code === 0 ? wtSym.stdout.trim() : "";
		if (wtSymRef !== `refs/heads/${wt.branch}`) {
			return { ok: false, reason: "head_diverged", detail: `scratch symbolic ref redirected to ${wtSymRef || "detached HEAD"} (expected refs/heads/${wt.branch})`, paths: ["HEAD"] };
		}
		if (wtHead !== opts.expectedWtHead) {
			return { ok: false, reason: "head_diverged", detail: `scratch HEAD ${wtHead.slice(0, 12)} differs from pinned commit ${opts.expectedWtHead.slice(0, 12)}`, paths: ["HEAD"] };
		}
	}
	let liveIdxPath: string | undefined;
	let savedIndexBytes: Buffer | null = null;
	if (wtHead !== wt.baseHead) {
		if (wt.liveHasStagedChanges) {
			return {
				ok: false,
				reason: "drift",
				detail: "live checkout has pre-existing staged index changes; refusing to clobber staged index with builder commits",
				paths: [".git/index"],
			};
		}
		const anc = await runGit(wt.repoRoot, ["merge-base", "--is-ancestor", wt.baseHead, wtHead]);
		if (anc.code !== 0) return { ok: false, reason: "head_diverged", detail: `scratch HEAD ${wtHead.slice(0, 12)} does not descend from ${wt.baseHead.slice(0, 12)}`, paths: [] };
		// Every path changed in `baseHead..wtHead` must match `verifiedTree` so unreviewed commit contents can never land in HEAD.
		const baseHeadTree = (await mustGit(wt.repoRoot, ["rev-parse", "--verify", `${wt.baseHead}^{tree}`], "baseHead tree")).stdout.trim();
		const wtHeadTree = (await mustGit(wt.repoRoot, ["rev-parse", "--verify", `${wtHead}^{tree}`], "wtHead tree")).stdout.trim();
		const committedEntries = parseDiffTreeZ((await mustGit(wt.repoRoot, ["diff-tree", "-r", "--no-renames", "-z", baseHeadTree, wtHeadTree], "commit diff-tree")).stdout);
		const committedPaths = new Set(committedEntries.map((e) => e.path));
		const postCommitDiff = parseDiffTreeZ((await mustGit(wt.repoRoot, ["diff-tree", "-r", "--no-renames", "-z", wtHeadTree, verifiedTree], "post-commit diff-tree")).stdout);
		const unreviewedCommitPaths = postCommitDiff.filter((e) => committedPaths.has(e.path)).map((e) => e.path);
		if (unreviewedCommitPaths.length > 0) {
			return {
				ok: false,
				reason: "head_diverged",
				detail: `scratch commit tree differs from reviewed working tree on committed path(s): ${unreviewedCommitPaths.join(", ")}`,
				paths: unreviewedCommitPaths,
			};
		}
		const idxOut = await mustGit(wt.repoRoot, ["rev-parse", "--git-path", "index"], "resolve live index");
		liveIdxPath = path.resolve(wt.repoRoot, idxOut.stdout.trim());
		if (fs.existsSync(`${liveIdxPath}.lock`)) {
			return { ok: false, reason: "apply_failed", detail: `git index is locked (${liveIdxPath}.lock)`, paths: [".git/index"] };
		}
		savedIndexBytes = fs.existsSync(liveIdxPath) ? fs.readFileSync(liveIdxPath) : null;
	}
	// 4. Exact delta against `scratchBaseTree`, fully validated & pre-staged before any write.
	const baseTreeForDelta = wt.scratchBaseTree || wt.liveBaseTree;
	const dt = await mustGit(wt.repoRoot, ["diff-tree", "-r", "--no-renames", "-z", baseTreeForDelta, verifiedTree], "diff-tree");
	let plan: PlannedDelta;
	let entries: DeltaEntry[];
	try {
		entries = parseDiffTreeZ(dt.stdout);
		plan = await planDelta(wt.repoRoot, entries, wt.wtRoot);
	} catch (err) {
		if (err instanceof IntegrationConflict) return { ok: false, reason: "unsafe_delta", detail: err.message, paths: err.paths };
		return { ok: false, reason: "unsafe_delta", detail: (err as Error)?.message ?? String(err), paths: [] };
	}
	if (opts.signal?.aborted) return { ok: false, reason: "drift", detail: "run aborted before integration", paths: [] };
	const paths = entries.map((e) => e.path);
	let journal: RollbackJournal | undefined;
	let headUpdated = false;
	const targetRef = wt.baseSymbolicRef || "HEAD";
	const expectedRawIdxSha = savedIndexBytes ? createHash("sha256").update(savedIndexBytes).digest("hex") : "MISSING";
	try {
		if (wtHead !== wt.baseHead && liveIdxPath) {
			if (fs.existsSync(`${liveIdxPath}.lock`)) throw new IntegrationConflict(`git index is locked (${liveIdxPath}.lock)`, [".git/index"]);
			const curIdxSha = fs.existsSync(liveIdxPath) ? createHash("sha256").update(fs.readFileSync(liveIdxPath)).digest("hex") : "MISSING";
			if (curIdxSha !== expectedRawIdxSha) {
				throw new IntegrationConflict("live git index changed concurrently before integration", [".git/index"]);
			}
		}
		journal = applyDeltaSync(wt.repoRoot, plan);
		if (wtHead !== wt.baseHead) {
			if (liveIdxPath) {
				if (fs.existsSync(`${liveIdxPath}.lock`)) throw new IntegrationConflict(`git index is locked (${liveIdxPath}.lock)`, [".git/index"]);
				const curIdxSha = fs.existsSync(liveIdxPath) ? createHash("sha256").update(fs.readFileSync(liveIdxPath)).digest("hex") : "MISSING";
				if (curIdxSha !== expectedRawIdxSha) {
					throw new IntegrationConflict("live git index changed concurrently during integration", [".git/index"]);
				}
			}
			// Update index BEFORE advancing the pinned symbolic ref/HEAD so an index lock/write failure never leaves HEAD moved!
			await mustGit(wt.repoRoot, ["read-tree", wtHead], "read-tree <wtHead>");
			const symCheck = await runGit(wt.repoRoot, ["symbolic-ref", "-q", "HEAD"]);
			if ((symCheck.code === 0 ? symCheck.stdout.trim() : "") !== (wt.baseSymbolicRef ?? "")) {
				throw new IntegrationConflict("live branch changed concurrently during integration", ["HEAD"]);
			}
			await mustGit(wt.repoRoot, [...NO_HOOKS, "update-ref", "-m", `pi-factory: integrate ${opts.runId ?? wt.branch}`, targetRef, wtHead, wt.baseHead], "update-ref");
			headUpdated = true;
			await runGit(wt.repoRoot, ["update-index", "-q", "--refresh"]);
		}
	} catch (err) {
		if (headUpdated) {
			await runGit(wt.repoRoot, [...NO_HOOKS, "update-ref", targetRef, wt.baseHead, wtHead]);
		}
		if (liveIdxPath) {
			try {
				if (savedIndexBytes) fs.writeFileSync(liveIdxPath, savedIndexBytes, { mode: 0o600 });
				else fs.rmSync(liveIdxPath, { force: true });
			} catch {
				// best effort
			}
		}
		if (journal) restoreJournalSync(wt.repoRoot, journal);
		if (err instanceof IntegrationConflict) return { ok: false, reason: "drift", detail: err.message, paths: err.paths };
		return { ok: false, reason: "apply_failed", detail: `integration failed and was rolled back: ${(err as Error)?.message ?? String(err)}`, paths };
	}
	return { ok: true, paths, headAdvanced: wtHead !== wt.baseHead, wtHead };
}

/** True when the scratch worktree carries no work: HEAD unchanged and files identical to the starting tree. */
export async function worktreeUnchanged(wt: ScratchWorktree, tmpDir: string): Promise<boolean> {
	try {
		if ((await worktreeHead(wt.wtRoot)) !== wt.baseHead) return false;
		return (await snapshotTree(wt.wtRoot, tmpDir)) === (wt.scratchBaseTree || wt.liveBaseTree);
	} catch {
		return false;
	}
}

// --- prune ---------------------------------------------------------------------------

export interface PruneCandidate {
	kind: "worktree" | "branch";
	path?: string;
	branch?: string;
	runId?: string;
	laneId?: string;
	reason: string;
}

export interface PruneResult {
	repoRoot: string;
	dryRun: boolean;
	removed: PruneCandidate[];
	skippedActive: PruneCandidate[];
	errors: Array<{ candidate: PruneCandidate; error: string }>;
}

export interface PruneOptions {
	cwd: string;
	dryRun?: boolean;
	activeRunIds?: ReadonlySet<string>;
	activeWorktreePaths?: ReadonlySet<string>;
	/** Optional live revalidation hook consulted right before each destructive mutation. */
	getActiveProtection?: () => { activeRunIds?: ReadonlySet<string>; activeWorktreePaths?: ReadonlySet<string> };
}

interface WorktreeListEntry {
	worktree: string;
	head?: string;
	branchRef?: string;
	branch?: string;
	detached: boolean;
	bare: boolean;
	locked: boolean;
	prunable: boolean;
	prunableReason?: string;
}

const SCRATCH_BRANCH_PREFIX = "pi-factory/";

/** Parse `git worktree list --porcelain -z` into structured worktree records. */
export function parseWorktreeListPorcelainZ(raw: string): WorktreeListEntry[] {
	const entries: WorktreeListEntry[] = [];
	let current: WorktreeListEntry | null = null;
	for (const token of raw.split("\0")) {
		if (token === "") {
			if (current) {
				entries.push(current);
				current = null;
			}
			continue;
		}
		if (token.startsWith("worktree ")) {
			if (current) entries.push(current);
			current = {
				worktree: token.slice("worktree ".length),
				detached: false,
				bare: false,
				locked: false,
				prunable: false,
			};
			continue;
		}
		if (!current) continue;
		if (token.startsWith("HEAD ")) {
			current.head = token.slice("HEAD ".length);
		} else if (token.startsWith("branch ")) {
			const ref = token.slice("branch ".length);
			current.branchRef = ref;
			if (ref.startsWith("refs/heads/")) {
				current.branch = ref.slice("refs/heads/".length);
			}
		} else if (token === "detached") {
			current.detached = true;
		} else if (token === "bare") {
			current.bare = true;
		} else if (token === "locked" || token.startsWith("locked ")) {
			current.locked = true;
		} else if (token === "prunable" || token.startsWith("prunable ")) {
			current.prunable = true;
			if (token.startsWith("prunable ")) {
				current.prunableReason = token.slice("prunable ".length);
			}
		}
	}
	if (current) entries.push(current);
	return entries;
}

function parseScratchBranchMeta(branch: string | undefined): { runId?: string; laneId?: string } {
	if (!branch || !branch.startsWith(SCRATCH_BRANCH_PREFIX)) return {};
	const rest = branch.slice(SCRATCH_BRANCH_PREFIX.length);
	const parts = rest.split("/").filter(Boolean);
	return {
		runId: parts[0],
		laneId: parts[1],
	};
}

function isTmpScratchWorktreePath(wtRealPath: string): boolean {
	const tmpRaw = path.resolve(os.tmpdir());
	const tmpReal = realOrResolved(os.tmpdir());
	const parent = path.dirname(wtRealPath);
	const base = path.basename(wtRealPath);
	return base.startsWith("pi-factory-wt-") && (parent === tmpReal || parent === tmpRaw);
}

async function readScratchMetaBranch(wtPath: string): Promise<string | undefined> {
	try {
		const stPath = lstatOrNull(wtPath);
		if (!stPath || stPath.isSymbolicLink() || !stPath.isDirectory()) return undefined;
		const gd = await runGit(wtPath, ["rev-parse", "--git-dir"]);
		if (gd.code !== 0 || !gd.stdout.trim()) return undefined;
		const wtGitDir = realOrResolved(path.resolve(wtPath, gd.stdout.trim()));
		const metaFile = path.join(wtGitDir, META_FILENAME);
		const st = lstatOrNull(metaFile);
		if (!st || st.isSymbolicLink() || !st.isFile()) return undefined;
		const raw = JSON.parse(fs.readFileSync(metaFile, "utf8")) as { branch?: unknown };
		if (typeof raw.branch === "string" && raw.branch.startsWith(SCRATCH_BRANCH_PREFIX)) {
			return raw.branch;
		}
	} catch {
		// ignore unreadable or non-factory metadata
	}
	return undefined;
}

/**
 * Verify that `wtPath` is currently a real (non-symlink) directory whose `.git` file links directly
 * to `repoCommonDir` as a linked worktree. Prevents `git worktree remove` or `fs.rmSync` from ever
 * touching a reused directory, an unrelated repo, or a symlink target.
 */
async function verifyLiveLinkedWorktree(wtPath: string, repoCommonDir: string): Promise<boolean> {
	const st = lstatOrNull(wtPath);
	if (!st || st.isSymbolicLink() || !st.isDirectory()) return false;
	const dotGit = lstatOrNull(path.join(wtPath, ".git"));
	if (!dotGit || dotGit.isSymbolicLink() || !dotGit.isFile()) return false;
	const [top, gd, cd] = await Promise.all([
		runGit(wtPath, ["rev-parse", "--show-toplevel"]),
		runGit(wtPath, ["rev-parse", "--git-dir"]),
		runGit(wtPath, ["rev-parse", "--git-common-dir"]),
	]);
	if (top.code !== 0 || gd.code !== 0 || cd.code !== 0) return false;
	const wtReal = realOrResolved(wtPath);
	if (realOrResolved(top.stdout.trim()) !== wtReal) return false;
	const wtGitDir = realOrResolved(path.resolve(wtPath, gd.stdout.trim()));
	const wtCommonDir = realOrResolved(path.resolve(wtPath, cd.stdout.trim()));
	return wtCommonDir === repoCommonDir && wtGitDir !== wtCommonDir;
}

/**
 * Remove ONLY the git admin directory (`<repoCommonDir>/worktrees/<name>`) registered for a specific
 * stale/prunable worktree path, without running repository-wide `git worktree prune` (which would
 * also delete protected active or non-factory stale worktree registrations) and without touching
 * anything on disk at `entryWorktreePath`.
 */
function removeWorktreeAdminDir(repoCommonDir: string, entryWorktreePath: string): { ok: boolean; error?: string } {
	const worktreesAdminRoot = path.join(repoCommonDir, "worktrees");
	let dirs: fs.Dirent[];
	try {
		dirs = fs.readdirSync(worktreesAdminRoot, { withFileTypes: true });
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return { ok: true };
		return { ok: false, error: (err as Error)?.message ?? String(err) };
	}
	const targetAbs = path.resolve(entryWorktreePath);
	const targetReal = realOrResolved(entryWorktreePath);
	let removedAny = false;
	for (const d of dirs) {
		if (!d.isDirectory()) continue;
		const adminDir = path.join(worktreesAdminRoot, d.name);
		const gitdirFile = path.join(adminDir, "gitdir");
		const st = lstatOrNull(gitdirFile);
		if (!st || st.isSymbolicLink() || !st.isFile()) continue;
		let rawGitdir: string;
		try {
			rawGitdir = fs.readFileSync(gitdirFile, "utf8").trim();
		} catch {
			continue;
		}
		if (!rawGitdir) continue;
		const registeredDotGit = path.isAbsolute(rawGitdir) ? rawGitdir : path.resolve(adminDir, rawGitdir);
		const registeredWt = path.dirname(registeredDotGit);
		if (path.resolve(registeredWt) === targetAbs || realOrResolved(registeredWt) === targetReal) {
			if (!isInsideDir(worktreesAdminRoot, adminDir) || adminDir === worktreesAdminRoot) {
				return { ok: false, error: `refusing to remove admin path outside worktrees dir: ${adminDir}` };
			}
			try {
				fs.rmSync(adminDir, { recursive: true, force: true });
				removedAny = true;
			} catch (err) {
				return { ok: false, error: (err as Error)?.message ?? String(err) };
			}
		}
	}
	return removedAny ? { ok: true } : { ok: false, error: `could not locate git worktree admin metadata for ${entryWorktreePath}` };
}

function normalizePathSet(paths?: ReadonlySet<string>): Set<string> {
	const out = new Set<string>();
	if (!paths) return out;
	for (const p of paths) {
		if (!p) continue;
		out.add(realOrResolved(p));
		out.add(path.resolve(p));
	}
	return out;
}

/**
 * Safely list (when `dryRun: true`) or remove preserved `pi-factory/*` scratch worktrees and orphaned
 * `pi-factory/*` branches for the repository containing `opts.cwd`.
 *
 * Fail-closed safety invariants:
 *  1. Never removes the main checkout worktree or any branch currently checked out in the main worktree.
 *  2. Never removes any worktree or branch belonging to an active run (`activeRunIds` or `activeWorktreePaths`,
 *     including live revalidation via `getActiveProtection`).
 *  3. Never removes any worktree that contains a protected checkout (main, active, or non-factory nested worktree).
 *  4. Never recursively deletes an existing directory or symlink target for stale/unlinked registrations;
 *     only git admin metadata is removed unless live git linkage to `repoRoot` is verified.
 *  5. Never runs repository-wide `git worktree prune` when protected (active or non-factory) stale entries exist.
 *  6. Never removes any branch that does not strictly start with `pi-factory/`.
 *  7. In `dryRun: true` mode, performs zero git or filesystem mutations.
 *  8. Collects per-candidate errors instead of aborting halfway if one removal fails.
 */
export async function pruneScratchWorktrees(opts: PruneOptions): Promise<PruneResult> {
	const dryRun = Boolean(opts.dryRun);
	try {
		if (!fs.statSync(opts.cwd).isDirectory()) {
			throw new WorktreeUnavailableError("not_git", `${opts.cwd} is not a directory`);
		}
	} catch (err) {
		if (err instanceof WorktreeUnavailableError) throw err;
		throw new WorktreeUnavailableError("not_git", `${opts.cwd} does not exist`);
	}

	const top = await runGit(opts.cwd, ["rev-parse", "--show-toplevel"]);
	if (top.code !== 0 || !top.stdout.trim()) {
		throw new WorktreeUnavailableError("not_git", `not a git work tree: ${opts.cwd}`);
	}
	const currentTop = realOrResolved(top.stdout.trim());

	const wtListOut = await mustGit(currentTop, ["worktree", "list", "--porcelain", "-z"], "git worktree list");
	const entries = parseWorktreeListPorcelainZ(wtListOut.stdout);
	const mainEntry = entries[0];
	const repoRoot = mainEntry ? realOrResolved(mainEntry.worktree) : currentTop;
	const mainBranch = mainEntry?.branch;
	const commonDirOut = await mustGit(repoRoot, ["rev-parse", "--git-common-dir"], "resolve git common dir");
	const repoCommonDir = realOrResolved(path.resolve(repoRoot, commonDirOut.stdout.trim()));

	const activeRunIds = new Set<string>(opts.activeRunIds ?? []);
	const activePaths = normalizePathSet(opts.activeWorktreePaths);

	const removed: PruneCandidate[] = [];
	const skippedActive: PruneCandidate[] = [];
	const errors: Array<{ candidate: PruneCandidate; error: string }> = [];

	// Track branches already handled in the worktree pass or protected because they are checked out elsewhere.
	const handledBranches = new Set<string>();
	const protectedBranches = new Set<string>();
	if (mainBranch) protectedBranches.add(mainBranch);

	// Precompute all protected paths so we never recursively delete a parent containing a protected checkout.
	const protectedPaths = new Set<string>([repoRoot, currentTop, ...activePaths]);
	// Existing unverified/reused directories or symlinks registered as stale worktrees:
	// their own metadata may be cleaned up, but no ancestor worktree may recursively delete them on disk.
	const protectedFilesystemPaths = new Set<string>();
	// True whenever ANY protected (non-factory, active, skipped, or failed) linked worktree registration exists.
	// Suppresses repository-wide `git worktree prune` even if a protected checkout's directory disappears mid-prune.
	let hasProtectedLinkedWorktree = false;

	interface ClassifiedLinkedWorktree {
		entry: WorktreeListEntry;
		wtReal: string;
		wtAbs: string;
		effectiveBranch?: string;
		runId?: string;
		laneId?: string;
		isTmpScratch: boolean;
		isStale: boolean;
		isVerifiedLive: boolean;
		hasExistingUnverifiedPath: boolean;
	}

	const eligibleWorktrees: ClassifiedLinkedWorktree[] = [];
	const initialKnownLinkedPaths = new Set<string>();
	for (const e of entries.slice(1)) {
		initialKnownLinkedPaths.add(realOrResolved(e.worktree));
		initialKnownLinkedPaths.add(path.resolve(e.worktree));
	}

	const readLiveProtection = () => {
		const live = opts.getActiveProtection?.();
		const runIds = new Set<string>(activeRunIds);
		if (live?.activeRunIds) {
			for (const id of live.activeRunIds) runIds.add(id);
		}
		const paths = new Set<string>(activePaths);
		if (live?.activeWorktreePaths) {
			for (const p of normalizePathSet(live.activeWorktreePaths)) paths.add(p);
		}
		// Resolve every live activeRunId to all matching classified worktree paths so ancestor
		// containment checks protect newly active nested children even when only runId is reported.
		for (const item of eligibleWorktrees) {
			if (item.runId && runIds.has(item.runId)) {
				paths.add(item.wtReal);
				paths.add(item.wtAbs);
			}
		}
		return { runIds, paths };
	};

	// 1a. First pass over linked worktrees: classify non-factory, active, and unverified stale entries before any mutation.
	const linkedEntries = entries.slice(1);
	for (const entry of linkedEntries) {
		const wtReal = realOrResolved(entry.worktree);
		const wtAbs = path.resolve(entry.worktree);
		const entrySt = lstatOrNull(entry.worktree);
		const entryIsStale = entry.prunable || !entrySt || entrySt.isSymbolicLink() || !entrySt.isDirectory();

		// Safety invariant 1: never touch the main worktree.
		if (wtReal === repoRoot) {
			protectedPaths.add(wtReal);
			protectedPaths.add(wtAbs);
			if (entry.branch) protectedBranches.add(entry.branch);
			continue;
		}

		const isFactoryBranch = Boolean(entry.branch && entry.branch.startsWith(SCRATCH_BRANCH_PREFIX));
		// Fail-closed: if a linked worktree is checked out on a non-factory branch, never touch it.
		if (entry.branch && !isFactoryBranch) {
			protectedPaths.add(wtReal);
			protectedPaths.add(wtAbs);
			protectedBranches.add(entry.branch);
			hasProtectedLinkedWorktree = true;
			continue;
		}

		// For detached or branchless linked worktrees, require positive pi-factory ownership evidence.
		let metaBranch: string | undefined;
		const isTmpScratch = isTmpScratchWorktreePath(wtReal);
		if (!isFactoryBranch) {
			metaBranch = await readScratchMetaBranch(entry.worktree);
			if (!metaBranch && !isTmpScratch) {
				protectedPaths.add(wtReal);
				protectedPaths.add(wtAbs);
				hasProtectedLinkedWorktree = true;
				continue;
			}
		}

		const effectiveBranch = isFactoryBranch ? entry.branch : metaBranch;
		const { runId, laneId } = parseScratchBranchMeta(effectiveBranch);
		const liveProt = readLiveProtection();
		const isCurrentCwdWt = wtReal === currentTop;
		const isPathActive = liveProt.paths.has(wtReal) || liveProt.paths.has(wtAbs);
		const isRunActive = Boolean(runId && liveProt.runIds.has(runId));

		if (effectiveBranch) handledBranches.add(effectiveBranch);

		if (isCurrentCwdWt || isPathActive || isRunActive) {
			protectedPaths.add(wtReal);
			protectedPaths.add(wtAbs);
			if (effectiveBranch) protectedBranches.add(effectiveBranch);
			hasProtectedLinkedWorktree = true;
			const reason = isCurrentCwdWt ? "current working directory" : "active run";
			skippedActive.push({
				kind: "worktree",
				path: wtReal,
				...(effectiveBranch ? { branch: effectiveBranch } : {}),
				...(runId ? { runId } : {}),
				...(laneId ? { laneId } : {}),
				reason,
			});
			continue;
		}

		const isVerifiedLive = !entryIsStale && (await verifyLiveLinkedWorktree(entry.worktree, repoCommonDir));
		const hasExistingUnverifiedPath = !isVerifiedLive && entrySt !== null;
		if (hasExistingUnverifiedPath) {
			// An existing unverified/reused directory or symlink must never be deleted by an ancestor's recursive removal.
			protectedFilesystemPaths.add(wtAbs);
			protectedFilesystemPaths.add(wtReal);
		}

		eligibleWorktrees.push({
			entry,
			wtReal,
			wtAbs,
			effectiveBranch,
			runId,
			laneId,
			isTmpScratch,
			isStale: entryIsStale,
			isVerifiedLive,
			hasExistingUnverifiedPath,
		});
	}

	const containsAnyProtectedPath = (
		wtReal: string,
		wtAbs: string,
		extraPaths?: ReadonlySet<string>,
		includeUnverifiedFilesystemPaths = true,
	): boolean => {
		for (const p of protectedPaths) {
			if (isInsideDir(wtReal, p) || isInsideDir(wtAbs, p)) return true;
		}
		if (extraPaths) {
			for (const p of extraPaths) {
				if (isInsideDir(wtReal, p) || isInsideDir(wtAbs, p)) return true;
			}
		}
		if (includeUnverifiedFilesystemPaths) {
			for (const p of protectedFilesystemPaths) {
				if (p !== wtReal && p !== wtAbs && (isInsideDir(wtReal, p) || isInsideDir(wtAbs, p))) {
					return true;
				}
			}
		}
		return false;
	};

	// 1b. Second pass: enforce nested-worktree containment protection and perform dry-run or live removal.
	for (const item of eligibleWorktrees) {
		const { entry, wtReal, wtAbs, effectiveBranch, runId, laneId, isTmpScratch, isVerifiedLive, hasExistingUnverifiedPath } = item;
		const metadataOnly = !isVerifiedLive;
		const liveProt = readLiveProtection();
		const becameActive =
			liveProt.paths.has(wtReal) ||
			liveProt.paths.has(wtAbs) ||
			Boolean(runId && liveProt.runIds.has(runId));
		// A metadata-only cleanup never touches disk, so only live (filesystem-deleting) removals are blocked by nested unverified paths.
		const containsProtected = containsAnyProtectedPath(wtReal, wtAbs, liveProt.paths, !metadataOnly);
		// If an unverified/reused path lives inside an eligible live parent worktree, preserve its registration
		// so subsequent prune calls continue to see it and never recursively delete the parent and its sentinel files.
		const protectsEligibleParent =
			hasExistingUnverifiedPath &&
			eligibleWorktrees.some(
				(other) =>
					other !== item &&
					other.isVerifiedLive &&
					other.wtReal !== wtReal &&
					other.wtAbs !== wtAbs &&
					(isInsideDir(other.wtReal, wtReal) || isInsideDir(other.wtAbs, wtAbs)),
			);

		if (becameActive || containsProtected || protectsEligibleParent) {
			protectedPaths.add(wtReal);
			protectedPaths.add(wtAbs);
			if (effectiveBranch) protectedBranches.add(effectiveBranch);
			hasProtectedLinkedWorktree = true;
			skippedActive.push({
				kind: "worktree",
				path: wtReal,
				...(effectiveBranch ? { branch: effectiveBranch } : {}),
				...(runId ? { runId } : {}),
				...(laneId ? { laneId } : {}),
				reason: becameActive
					? "active run"
					: protectsEligibleParent
						? "nested unverified path protects parent worktree"
						: "contains protected worktree",
			});
			continue;
		}

		const reason = metadataOnly
			? "prunable scratch worktree (stale metadata)"
			: isTmpScratch
				? "preserved scratch worktree (tmpdir)"
				: "preserved scratch worktree";
		const candidate: PruneCandidate = {
			kind: "worktree",
			path: metadataOnly ? wtAbs : wtReal,
			...(effectiveBranch ? { branch: effectiveBranch } : {}),
			...(runId ? { runId } : {}),
			...(laneId ? { laneId } : {}),
			reason,
		};

		if (dryRun) {
			removed.push(candidate);
			continue;
		}

		// Live revalidation immediately before destructive removal.
		const recheck = readLiveProtection();
		let freshContainsProtected = false;
		if (!metadataOnly) {
			// Refresh worktree registrations before recursive deletion so newly registered nested worktrees
			// (active by runId/path, non-factory, or previously unseen) are always discovered (fail-closed on git error).
			const freshListOut = await runGit(repoRoot, ["worktree", "list", "--porcelain", "-z"]);
			if (freshListOut.code !== 0) {
				freshContainsProtected = true;
			} else {
				const freshEntries = parseWorktreeListPorcelainZ(freshListOut.stdout).slice(1);
				for (const fresh of freshEntries) {
					const fReal = realOrResolved(fresh.worktree);
					const fAbs = path.resolve(fresh.worktree);
					if (fReal === wtReal || fAbs === wtAbs) continue;
					if (!isInsideDir(wtReal, fReal) && !isInsideDir(wtAbs, fAbs)) continue;

					const freshIsFactory = Boolean(fresh.branch && fresh.branch.startsWith(SCRATCH_BRANCH_PREFIX));
					const freshBranch = freshIsFactory ? fresh.branch : await readScratchMetaBranch(fresh.worktree);
					const freshRunId = parseScratchBranchMeta(freshBranch).runId;
					const freshUnseen = !initialKnownLinkedPaths.has(fReal) && !initialKnownLinkedPaths.has(fAbs);
					const freshActive =
						recheck.paths.has(fReal) ||
						recheck.paths.has(fAbs) ||
						Boolean(freshRunId && recheck.runIds.has(freshRunId));
					if (freshUnseen || freshActive || !freshIsFactory) {
						freshContainsProtected = true;
						break;
					}
				}
			}
		}
		const recheckActive =
			recheck.paths.has(wtReal) ||
			recheck.paths.has(wtAbs) ||
			Boolean(runId && recheck.runIds.has(runId));
		const recheckContainsProtected = freshContainsProtected || containsAnyProtectedPath(wtReal, wtAbs, recheck.paths, !metadataOnly);
		if (recheckActive || recheckContainsProtected) {
			protectedPaths.add(wtReal);
			protectedPaths.add(wtAbs);
			if (effectiveBranch) protectedBranches.add(effectiveBranch);
			hasProtectedLinkedWorktree = true;
			skippedActive.push({
				kind: "worktree",
				path: wtReal,
				...(effectiveBranch ? { branch: effectiveBranch } : {}),
				...(runId ? { runId } : {}),
				...(laneId ? { laneId } : {}),
				reason: recheckActive ? "active run" : "contains protected worktree",
			});
			continue;
		}

		// Live removal of eligible scratch worktree.
		let wtRemoved = false;
		let wtRemoveErr = "";
		if (metadataOnly) {
			// Stale / unlinked / symlink-replaced / reused-directory registration:
			// remove ONLY its git admin metadata; NEVER recursively delete any directory or symlink on disk.
			const adminRes = removeWorktreeAdminDir(repoCommonDir, entry.worktree);
			if (adminRes.ok) {
				wtRemoved = true;
			} else {
				wtRemoveErr = adminRes.error ?? `failed to remove stale worktree metadata for ${entry.worktree}`;
			}
		} else {
			const rm = await runGit(repoRoot, [...NO_HOOKS, "worktree", "remove", "--force", "--force", entry.worktree]);
			if (rm.code === 0) {
				wtRemoved = true;
				// Clean up any leftover real (non-symlink) directory outside repoRoot (e.g. tmpdir pi-factory-wt-*).
				const leftover = lstatOrNull(entry.worktree);
				if (leftover && !leftover.isSymbolicLink() && leftover.isDirectory()) {
					const leftoverReal = realOrResolved(entry.worktree);
					if (!isInsideDir(repoRoot, leftoverReal) && leftoverReal !== currentTop && !containsAnyProtectedPath(leftoverReal, wtAbs, recheck.paths, true)) {
						try {
							fs.rmSync(entry.worktree, { recursive: true, force: true });
						} catch (err) {
							wtRemoved = false;
							wtRemoveErr = (err as Error)?.message ?? String(err);
						}
					}
				}
			} else {
				wtRemoveErr = rm.stderr.trim() || `git worktree remove failed (exit ${rm.code})`;
			}
		}

		if (!wtRemoved) {
			if (effectiveBranch) protectedBranches.add(effectiveBranch);
			hasProtectedLinkedWorktree = true;
			errors.push({ candidate, error: wtRemoveErr });
			continue;
		}

		removed.push(candidate);

		// Delete the worktree's associated scratch branch (strictly pi-factory/* and not protected).
		if (effectiveBranch && effectiveBranch.startsWith(SCRATCH_BRANCH_PREFIX) && !protectedBranches.has(effectiveBranch)) {
			const branchRecheck = readLiveProtection();
			if (runId && branchRecheck.runIds.has(runId)) {
				protectedBranches.add(effectiveBranch);
				continue;
			}
			const exists = await runGit(repoRoot, ["rev-parse", "--verify", "-q", `refs/heads/${effectiveBranch}`]);
			if (exists.code === 0) {
				const del = await runGit(repoRoot, [...NO_HOOKS, "branch", "-D", effectiveBranch]);
				if (del.code !== 0) {
					errors.push({
						candidate: {
							kind: "branch",
							branch: effectiveBranch,
							...(runId ? { runId } : {}),
							...(laneId ? { laneId } : {}),
							reason: "associated scratch branch",
						},
						error: del.stderr.trim() || `git branch -D failed (exit ${del.code})`,
					});
				}
			}
		}
	}

	// 2. Inspect local branches matching refs/heads/pi-factory/*.
	const refsOut = await mustGit(repoRoot, ["for-each-ref", "--format=%(refname:short)", "refs/heads/pi-factory/"], "git for-each-ref");
	const branches = refsOut.stdout
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);

	for (const branch of branches) {
		// Safety invariant 6: never touch any branch that does not strictly start with pi-factory/.
		if (!branch.startsWith(SCRATCH_BRANCH_PREFIX)) continue;
		if (handledBranches.has(branch)) continue;

		const { runId, laneId } = parseScratchBranchMeta(branch);

		// Safety invariant 1: never delete the branch checked out in the main worktree or another worktree.
		if (branch === mainBranch || protectedBranches.has(branch)) {
			skippedActive.push({
				kind: "branch",
				branch,
				...(runId ? { runId } : {}),
				...(laneId ? { laneId } : {}),
				reason: branch === mainBranch ? "checked out in main worktree" : "checked out in another worktree",
			});
			continue;
		}

		// Safety invariant 2: never delete a branch belonging to an active run (including live revalidation).
		const liveProt = readLiveProtection();
		if (runId && liveProt.runIds.has(runId)) {
			skippedActive.push({
				kind: "branch",
				branch,
				runId,
				...(laneId ? { laneId } : {}),
				reason: "active run",
			});
			continue;
		}

		const candidate: PruneCandidate = {
			kind: "branch",
			branch,
			...(runId ? { runId } : {}),
			...(laneId ? { laneId } : {}),
			reason: "orphaned scratch branch",
		};

		if (dryRun) {
			removed.push(candidate);
			continue;
		}

		const del = await runGit(repoRoot, [...NO_HOOKS, "branch", "-D", branch]);
		if (del.code === 0) {
			removed.push(candidate);
		} else {
			errors.push({
				candidate,
				error: del.stderr.trim() || `git branch -D failed (exit ${del.code})`,
			});
		}
	}

	// 3. Final stale worktree metadata prune in live mode ONLY after re-inspecting live registrations
	//    and confirming zero linked worktrees remain (prevents pruning protected or newly registered entries).
	//    (Eligible stale entries were already removed individually via removeWorktreeAdminDir.)
	if (!dryRun && !hasProtectedLinkedWorktree) {
		const finalList = await runGit(repoRoot, ["worktree", "list", "--porcelain", "-z"]);
		const remainingLinked = finalList.code === 0 ? parseWorktreeListPorcelainZ(finalList.stdout).slice(1) : null;
		if (remainingLinked !== null && remainingLinked.length === 0) {
			const pr = await runGit(repoRoot, ["worktree", "prune"]);
			if (pr.code !== 0) {
				errors.push({
					candidate: { kind: "worktree", path: repoRoot, reason: "git worktree prune" },
					error: pr.stderr.trim() || `git worktree prune failed (exit ${pr.code})`,
				});
			}
		}
	}

	return { repoRoot, dryRun, removed, skippedActive, errors };
}

/** Format a human-readable summary of `pruneScratchWorktrees` output for `/factory prune`. */
export function formatPruneSummary(result: PruneResult): string {
	const tag = result.dryRun ? " (dry-run)" : "";
	if (result.removed.length === 0 && result.skippedActive.length === 0 && result.errors.length === 0) {
		return `pi-factory prune${tag}: nothing to prune.`;
	}
	const lines: string[] = [`pi-factory prune${tag} — ${result.repoRoot}`];
	const formatItem = (c: PruneCandidate): string => {
		if (c.kind === "worktree") {
			const br = c.branch ? ` [${c.branch}]` : "";
			return `- worktree ${c.path ?? "(unknown)"}${br} (${c.reason})`;
		}
		return `- branch ${c.branch ?? "(unknown)"} (${c.reason})`;
	};
	if (result.removed.length > 0) {
		const verb = result.dryRun ? "Would remove" : "Removed";
		lines.push(`${verb} ${result.removed.length} item(s):`);
		for (const c of result.removed) lines.push(formatItem(c));
	}
	if (result.skippedActive.length > 0) {
		lines.push(`Skipped ${result.skippedActive.length} active/protected item(s):`);
		for (const c of result.skippedActive) lines.push(formatItem(c));
	}
	if (result.errors.length > 0) {
		lines.push(`Errors (${result.errors.length}):`);
		for (const e of result.errors) {
			const label = e.candidate.path ?? e.candidate.branch ?? "(unknown)";
			lines.push(`- ${e.candidate.kind} ${label}: ${e.error}`);
		}
	}
	return lines.join("\n");
}
