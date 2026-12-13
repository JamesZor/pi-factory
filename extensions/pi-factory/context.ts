/**
 * pi-factory — dirty-tree-safe working-tree digest guard + mechanical gate.
 *
 * The digest records, for every path `git status` reports (including both rename sides),
 * its status code and an `lstat`-based fingerprint (missing / symlink+target / file+mode+sha256 /
 * nested-repo/other). Comparing two digests detects any mutation of an already-dirty tree, new untracked
 * files, deletions and symlink swaps, while an identically-dirty tree compares equal. The git index
 * (`ls-files --stage`) is digested per path too, so staged mutations (`git add` on an `MM`/`AM` file whose
 * worktree bytes were restored) are caught, and nested repositories / gitlinks are fingerprinted by their
 * own HEAD + status + dirty-entry digest rather than as an opaque directory.
 */

import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";

import type { GateResult } from "./types.ts";

export type DigestEntry =
	| { kind: "missing"; xy: string }
	| { kind: "symlink"; xy: string; target: string }
	| { kind: "file"; xy: string; mode: number; size: number; sha256: string }
	| { kind: "repo"; xy: string; head: string; digest: string }
	| { kind: "dir"; xy: string; digest: string }
	| { kind: "other"; xy: string; mode: number };

export interface WorkingTreeDigest {
	/** Repository top-level directory (paths in `entries` are relative to it). */
	root: string;
	/** `HEAD` commit sha, or `"UNBORN"` when the repository has no commits. */
	head: string;
	entries: Record<string, DigestEntry>;
	/** Per-path index entries (`<mode> <object> <stage>` joined per path) from `git ls-files --stage -z`. */
	index: Record<string, string>;
	/** sha256 of the raw `git ls-files --stage -z` output. */
	indexSha: string;
	capturedAt: number;
}

const NESTED_MAX_DEPTH = 3;

const GIT_SAFE = ["--no-optional-locks", "-c", "core.fsmonitor=false"];
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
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

function cleanGitEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
	for (const k of SCRUBBED_GIT_ENV) delete env[k];
	return { ...env, ...extra };
}

export function git(cwd: string, args: string[], opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
	return new Promise((resolve) => {
		execFile(
			"git",
			["-C", cwd, ...GIT_SAFE, ...args],
			{ encoding: "utf8", maxBuffer: GIT_MAX_BUFFER, timeout: opts.timeoutMs ?? 30_000, env: cleanGitEnv(opts.env) },
			(err, stdout, stderr) => {
				const code = err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : 1) : 0;
				resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
			},
		);
	});
}

export async function gitHead(cwd: string): Promise<string> {
	const r = await git(cwd, ["rev-parse", "--verify", "-q", "HEAD"]);
	const sha = r.stdout.trim();
	return r.code === 0 && sha ? sha : "UNBORN";
}

export async function gitTopLevel(cwd: string): Promise<string> {
	const r = await git(cwd, ["rev-parse", "--show-toplevel"]);
	if (r.code !== 0) throw new Error(`not a git repository: ${cwd}: ${r.stderr.trim()}`);
	return r.stdout.trim();
}

/** Parse `git status --porcelain=v1 -z` output into `[xy, path]` pairs (both rename sides included). */
export function parsePorcelainZ(raw: string): Array<{ xy: string; path: string }> {
	const out: Array<{ xy: string; path: string }> = [];
	const parts = raw.split("\0");
	for (let i = 0; i < parts.length; i++) {
		const rec = parts[i];
		if (!rec || rec.length < 4) continue;
		const xy = rec.slice(0, 2);
		const p = rec.slice(3);
		out.push({ xy, path: p });
		if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") {
			const src = parts[i + 1];
			i++;
			if (src) out.push({ xy, path: src });
		}
	}
	return out;
}

async function sha256File(file: string): Promise<string> {
	const h = createHash("sha256");
	await pipeline(fs.createReadStream(file), h);
	return h.digest("hex");
}

/** Parse `git ls-files --stage -z` into path → entry (multiple stages joined). */
export function parseLsFilesStage(raw: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const rec of raw.split("\0")) {
		if (!rec) continue;
		const tab = rec.indexOf("\t");
		if (tab < 0) continue;
		const p = rec.slice(tab + 1);
		const meta = rec.slice(0, tab);
		out[p] = out[p] ? `${out[p]};${meta}` : meta;
	}
	return out;
}

async function isRepoRoot(abs: string): Promise<boolean> {
	try {
		await fs.promises.lstat(path.join(abs, ".git"));
	} catch {
		return false;
	}
	const r = await git(abs, ["rev-parse", "--show-toplevel"]);
	return r.code === 0 && path.resolve(r.stdout.trim()) === path.resolve(abs);
}

/** Bounded recursive digest of a plain (non-repo) directory. */
async function digestDir(abs: string, depth: number): Promise<string> {
	const h = createHash("sha256");
	const walk = async (dir: string, rel: string, d: number): Promise<void> => {
		let names: string[];
		try {
			names = (await fs.promises.readdir(dir)).sort();
		} catch {
			h.update(`!unreadable ${rel}\n`);
			return;
		}
		for (const n of names) {
			const childRel = rel ? `${rel}/${n}` : n;
			const e = await fingerprintPath(dir, n, "", d + 1);
			h.update(`${childRel}\0${JSON.stringify(e)}\n`);
		}
	};
	await walk(abs, "", depth);
	return h.digest("hex");
}

export async function fingerprintPath(root: string, rel: string, xy: string, depth = 0): Promise<DigestEntry> {
	const abs = path.join(root, rel);
	let st: fs.Stats;
	try {
		st = await fs.promises.lstat(abs);
	} catch {
		return { kind: "missing", xy };
	}
	if (st.isSymbolicLink()) {
		let target = "";
		try {
			target = await fs.promises.readlink(abs);
		} catch {
			target = "<unreadable>";
		}
		return { kind: "symlink", xy, target };
	}
	if (st.isFile()) {
		let sha256: string;
		try {
			sha256 = await sha256File(abs);
		} catch {
			sha256 = "<unreadable>";
		}
		return { kind: "file", xy, mode: st.mode, size: st.size, sha256 };
	}
	if (st.isDirectory()) {
		if (depth >= NESTED_MAX_DEPTH) return { kind: "dir", xy, digest: `depth-limit:${st.mtimeMs}` };
		if (await isRepoRoot(abs)) {
			const nested = await digestRoot(abs, depth + 1);
			const digest = createHash("sha256").update(JSON.stringify({ e: nested.entries, i: nested.indexSha })).digest("hex");
			return { kind: "repo", xy, head: nested.head, digest };
		}
		return { kind: "dir", xy, digest: await digestDir(abs, depth) };
	}
	return { kind: "other", xy, mode: st.mode };
}

async function digestRoot(root: string, depth: number): Promise<WorkingTreeDigest> {
	const [status, head, ls] = await Promise.all([
		git(root, ["status", "--porcelain=v1", "-z", "-uall"]),
		gitHead(root),
		git(root, ["ls-files", "--stage", "-z"]),
	]);
	if (status.code !== 0) throw new Error(`git status failed in ${root}: ${status.stderr.trim()}`);
	const entries: Record<string, DigestEntry> = {};
	for (const { xy, path: rel } of parsePorcelainZ(status.stdout)) {
		const clean = rel.endsWith("/") ? rel.slice(0, -1) : rel;
		entries[clean] = await fingerprintPath(root, clean, xy, depth);
	}
	const index = ls.code === 0 ? parseLsFilesStage(ls.stdout) : {};
	const indexSha = createHash("sha256").update(ls.stdout).digest("hex");
	return { root, head, entries, index, indexSha, capturedAt: Date.now() };
}

async function assertNotSparseCheckout(root: string): Promise<void> {
	const sparse = await git(root, ["config", "--bool", "core.sparseCheckout"]);
	if (sparse.code === 0 && sparse.stdout.trim() === "true") {
		throw new Error(`sparse checkouts are not supported by pi-factory (${root})`);
	}
}

export async function captureWorkingTreeDigest(cwd: string): Promise<WorkingTreeDigest> {
	const root = await gitTopLevel(cwd);
	await assertNotSparseCheckout(root);
	return digestRoot(root, 0);
}

function entryEqual(a: DigestEntry | undefined, b: DigestEntry | undefined): boolean {
	return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/** Paths touched by commits between two HEADs (used when HEAD moved). */
async function pathsBetweenHeads(root: string, from: string, to: string): Promise<string[]> {
	if (from === to) return [];
	const r =
		from === "UNBORN"
			? await git(root, ["ls-tree", "-r", "-z", "--name-only", to])
			: to === "UNBORN"
				? await git(root, ["ls-tree", "-r", "-z", "--name-only", from])
				: await git(root, ["diff", "--name-only", "-z", "--no-renames", from, to]);
	return r.code === 0 ? r.stdout.split("\0").filter(Boolean) : [];
}

/**
 * Paths whose state differs between `before` and now. Paths that left `git status` are re-fingerprinted
 * from disk (status `""`, i.e. clean), so a reverted dirty file still registers as changed.
 */
export async function changedPathsSince(before: WorkingTreeDigest, after?: WorkingTreeDigest): Promise<{ after: WorkingTreeDigest; changedPaths: string[]; headMoved: boolean }> {
	const now = after ?? (await captureWorkingTreeDigest(before.root));
	const changed = new Set<string>();
	const all = new Set([...Object.keys(before.entries), ...Object.keys(now.entries)]);
	for (const rel of all) {
		const a = before.entries[rel] ?? (await fingerprintPath(now.root, rel, ""));
		const b = now.entries[rel] ?? (await fingerprintPath(now.root, rel, ""));
		if (!entryEqual(a, b)) changed.add(rel);
	}
	if (before.indexSha !== now.indexSha) {
		const idx = new Set([...Object.keys(before.index), ...Object.keys(now.index)]);
		let found = false;
		for (const rel of idx) {
			if (before.index[rel] !== now.index[rel]) {
				changed.add(rel);
				found = true;
			}
		}
		if (!found) changed.add(".git/index");
	}
	const headMoved = before.head !== now.head;
	if (headMoved) for (const p of await pathsBetweenHeads(now.root, before.head, now.head)) changed.add(p);
	return { after: now, changedPaths: [...changed].sort(), headMoved };
}

export async function verifyWorkingTreeUnchanged(cwd: string, before: WorkingTreeDigest): Promise<{ ok: boolean; changedPaths: string[] }> {
	const after = await captureWorkingTreeDigest(cwd);
	const { changedPaths, headMoved } = await changedPathsSince(before, after);
	const paths = headMoved ? ["HEAD", ...changedPaths] : changedPaths;
	return { ok: paths.length === 0, changedPaths: paths };
}

// --- Owns: matching ---------------------------------------------------------------

function globToRegExp(glob: string): RegExp {
	let re = "";
	for (let i = 0; i < glob.length; i++) {
		const c = glob[i];
		if (c === "*") {
			if (glob[i + 1] === "*") {
				i++;
				if (glob[i + 1] === "/") {
					i++;
					re += "(?:.*/)?";
				} else {
					re += ".*";
				}
			} else {
				re += "[^/]*";
			}
		} else if (c === "?") {
			re += "[^/]";
		} else {
			re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
		}
	}
	return new RegExp(`^${re}$`);
}

/** True when `rel` matches an `Owns:` pattern: `"*"`/`"**"` (all), `"dir/"` prefix, exact file, or glob. */
export function matchesOwns(rel: string, pattern: string): boolean {
	const p = pattern.trim().replace(/^\.\//, "");
	if (!p) return false;
	if (p === "*" || p === "**") return true;
	if (p.endsWith("/")) return rel.startsWith(p);
	if (/[*?]/.test(p)) return globToRegExp(p).test(rel);
	return rel === p || rel.startsWith(`${p}/`);
}

/**
 * Paths outside every Owns pattern. `paths` are REAL repository paths (git status / tree deltas): a file
 * literally named `HEAD` is a path like any other and is never exempt. HEAD movement is tracked separately
 * (`changedPathsSince().headMoved`), never as a pseudo-path in this list.
 */
export function ownsViolations(paths: string[], owns: string[]): string[] {
	if (owns.length === 0) return [];
	return paths.filter((p) => !owns.some((o) => matchesOwns(p, o)));
}

// --- Mechanical gate ----------------------------------------------------------------

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

/** ≤maxLines shaped tail: ANSI stripped, trailing blank lines dropped, long lines clipped. */
export function shapeTail(output: string, maxLines = 30, maxCols = 240): string {
	const lines = output.replace(ANSI_RE, "").replace(/\r\n?/g, "\n").split("\n");
	while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
	const tail = lines.slice(-maxLines).map((l) => (l.length > maxCols ? `${l.slice(0, maxCols - 1)}…` : l));
	return tail.join("\n");
}

export interface MechanicalGateOptions {
	cwd: string;
	checkCommand?: string;
	owns: string[];
	baselineDigest: WorkingTreeDigest;
	logPath: string;
	timeoutMs?: number;
	signal?: AbortSignal;
}

export async function runMechanicalGate(opts: MechanicalGateOptions): Promise<GateResult> {
	const started = Date.now();
	const { changedPaths } = await changedPathsSince(opts.baselineDigest);
	const violatingPaths = ownsViolations(changedPaths, opts.owns);
	if (violatingPaths.length > 0) {
		return { ok: false, reason: "owns_violation", changedPaths, violatingPaths, durationMs: Date.now() - started };
	}
	if (!opts.checkCommand) return { ok: true, changedPaths, durationMs: Date.now() - started };
	if (opts.signal?.aborted) {
		return { ok: false, reason: "check_failed", changedPaths, exitCode: null, tail: "aborted before check started", durationMs: Date.now() - started };
	}

	fs.mkdirSync(path.dirname(opts.logPath), { recursive: true, mode: 0o700 });
	const log = fs.createWriteStream(opts.logPath, { flags: "w", mode: 0o600 });
	log.write(`$ ${opts.checkCommand}\n`);
	const TAIL_CAP = 256 * 1024;
	let tailBuf = "";
	const onData = (chunk: Buffer) => {
		log.write(chunk);
		tailBuf += chunk.toString("utf8");
		if (tailBuf.length > TAIL_CAP) tailBuf = tailBuf.slice(-TAIL_CAP);
	};

	const result = await new Promise<{ exitCode: number | null; timedOut: boolean }>((resolve) => {
		const child = spawn("sh", ["-c", opts.checkCommand as string], {
			cwd: opts.cwd,
			stdio: ["ignore", "pipe", "pipe"],
			detached: true,
			env: process.env,
		});
		let timedOut = false;
		let settled = false;
		const killGroup = (sig: NodeJS.Signals) => {
			try {
				if (child.pid) process.kill(-child.pid, sig);
			} catch {
				try {
					child.kill(sig);
				} catch {
					// already gone
				}
			}
		};
		const timer = setTimeout(() => {
			timedOut = true;
			killGroup("SIGTERM");
			setTimeout(() => {
				if (!settled) killGroup("SIGKILL");
			}, 1000).unref();
		}, opts.timeoutMs ?? 10 * 60_000);
		const onAbort = () => {
			killGroup("SIGTERM");
			setTimeout(() => {
				if (!settled) killGroup("SIGKILL");
			}, 1000).unref();
		};
		opts.signal?.addEventListener("abort", onAbort, { once: true });
		child.stdout?.on("data", onData);
		child.stderr?.on("data", onData);
		const finish = (code: number | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			opts.signal?.removeEventListener("abort", onAbort);
			resolve({ exitCode: code, timedOut });
		};
		child.on("error", (err) => {
			onData(Buffer.from(`\n[pi-factory] failed to spawn check: ${err.message}\n`));
			finish(127);
		});
		child.on("close", (code) => finish(code));
	});

	await new Promise<void>((resolve) => log.end(`\n[exit ${result.exitCode}${result.timedOut ? " timeout" : ""}]\n`, () => resolve()));
	const durationMs = Date.now() - started;
	if (result.exitCode === 0 && !result.timedOut) {
		// Re-validate Owns AFTER the check command runs so check-generated out-of-scope files never slip through to review/integration.
		const post = await changedPathsSince(opts.baselineDigest);
		const postViolations = ownsViolations(post.changedPaths, opts.owns);
		if (postViolations.length > 0) {
			return { ok: false, reason: "owns_violation", changedPaths: post.changedPaths, violatingPaths: postViolations, logPath: opts.logPath, durationMs: Date.now() - started };
		}
		return { ok: true, changedPaths: post.changedPaths, exitCode: 0, logPath: opts.logPath, durationMs: Date.now() - started };
	}
	return {
		ok: false,
		reason: result.timedOut ? "check_timeout" : "check_failed",
		changedPaths,
		exitCode: result.exitCode,
		tail: shapeTail(tailBuf, 30),
		logPath: opts.logPath,
		durationMs,
	};
}

// --- Tree snapshots + diff helpers for reviewer scope ------------------------------

const DIFF_CAP = 60_000;

function capText(s: string, cap = DIFF_CAP): string {
	return s.length > cap ? `${s.slice(0, cap)}\n… [diff truncated at ${cap} chars; read the files directly]` : s;
}

/** Tree object of HEAD, or the empty tree when HEAD is unborn. */
export async function headTree(cwd: string): Promise<string> {
	const root = await gitTopLevel(cwd);
	const r = await git(root, ["rev-parse", "--verify", "-q", "HEAD^{tree}"]);
	if (r.code === 0 && r.stdout.trim()) return r.stdout.trim();
	const e = await git(root, ["hash-object", "-t", "tree", "/dev/null"]);
	return e.stdout.trim();
}

/**
 * Snapshot the full working tree (tracked + untracked, honouring .gitignore) as a git tree object WITHOUT
 * touching `.git/index`: a FRESH temporary `GIT_INDEX_FILE` (inside `tmpDir`) is populated with
 * `git add -A`, then `git write-tree`. The real index is never copied, so `assume-unchanged` /
 * `skip-worktree` bits cannot hide modified worktree bytes. Tracked files that match ignore rules are
 * force-added so they are not mistaken for deletions. Only loose objects are written to the object store,
 * which the digest guard does not observe.
 */
export async function snapshotTree(cwd: string, tmpDir: string): Promise<string> {
	const root = await gitTopLevel(cwd);
	await assertNotSparseCheckout(root);
	fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
	const tmpIndex = path.join(tmpDir, `snapshot-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.index`);
	try {
		const env = { GIT_INDEX_FILE: tmpIndex };
		const add = await git(root, ["add", "-A", "--", "."], { env, timeoutMs: 120_000 });
		if (add.code !== 0) throw new Error(`snapshot git add failed: ${add.stderr.trim()}`);
		// Tracked-but-ignored files (listed from the real index, read-only) still belong to the tree.
		const ign = await git(root, ["ls-files", "-z", "-c", "-i", "--exclude-standard"]);
		if (ign.code !== 0) throw new Error(`snapshot ls-files failed: ${ign.stderr.trim()}`);
		const present: string[] = [];
		for (const rel of new Set(ign.stdout.split("\0").filter(Boolean))) {
			try {
				await fs.promises.lstat(path.join(root, rel));
				present.push(rel);
			} catch {
				// deleted in the worktree: correctly absent from the snapshot
			}
		}
		for (let i = 0; i < present.length; i += 200) {
			const f = await git(root, ["--literal-pathspecs", "add", "-f", "--", ...present.slice(i, i + 200)], { env, timeoutMs: 120_000 });
			if (f.code !== 0) throw new Error(`snapshot forced add failed: ${f.stderr.trim()}`);
		}
		const wt = await git(root, ["write-tree"], { env });
		if (wt.code !== 0 || !wt.stdout.trim()) throw new Error(`snapshot write-tree failed: ${wt.stderr.trim()}`);
		return wt.stdout.trim();
	} finally {
		for (const f of [tmpIndex, `${tmpIndex}.lock`]) {
			try {
				fs.unlinkSync(f);
			} catch {
				// absent
			}
		}
	}
}

/** Exact unified patch between two tree snapshots (covers commits, in-place edits, reverts, deletions). */
export async function treeDiff(cwd: string, fromTree: string, toTree: string): Promise<{ diff: string; paths: string[] }> {
	const root = await gitTopLevel(cwd);
	if (fromTree === toTree) return { diff: `$ git diff ${fromTree.slice(0, 12)} ${toTree.slice(0, 12)}\n(empty — tree unchanged)`, paths: [] };
	const [d, n] = await Promise.all([
		git(root, ["diff", "--no-color", "--no-ext-diff", "--no-textconv", fromTree, toTree]),
		git(root, ["diff", "--name-only", "-z", "--no-renames", fromTree, toTree]),
	]);
	if (d.code !== 0 || n.code !== 0) {
		throw new Error(`treeDiff failed (${fromTree.slice(0, 12)}..${toTree.slice(0, 12)}): ${(d.stderr || n.stderr).trim()}`);
	}
	const paths = n.stdout.split("\0").filter(Boolean);
	return { diff: capText(`$ git diff ${fromTree.slice(0, 12)} ${toTree.slice(0, 12)}\n${d.stdout.trim() || "(empty)"}`), paths };
}

/** Tree object of an explicit base commit (fails closed when it does not resolve to a commit). */
export async function commitTree(cwd: string, rev: string): Promise<string> {
	const root = await gitTopLevel(cwd);
	if (!rev || rev.startsWith("-")) throw new Error(`invalid review base: ${JSON.stringify(rev)}`);
	const r = await git(root, ["rev-parse", "--verify", "-q", "--end-of-options", `${rev}^{commit}^{tree}`]);
	if (r.code !== 0 || !r.stdout.trim()) throw new Error(`review base ${JSON.stringify(rev)} does not resolve to a commit`);
	return r.stdout.trim();
}

/**
 * Full-scope snapshot for review_only Round 1: status + exact patch of `<base>` tree → working-tree snapshot.
 * `base` defaults to HEAD; an explicit base (e.g. the HEAD~1 commit confirmed in the launcher on a clean tree)
 * makes the reviewed patch exactly the comparison the user confirmed.
 */
export async function scopeDiff(cwd: string, tmpDir: string, base?: string, target?: string): Promise<{ text: string; tree: string }> {
	const root = await gitTopLevel(cwd);
	const status = await git(root, ["status", "--porcelain=v1", "-uall"]);
	const cleanNow = status.code === 0 && !status.stdout.trim();
	// If review_only runs on a clean checkout without an explicit base, default to HEAD~1 (if present) so the last commit is reviewed instead of an empty diff.
	let effectiveBase = base;
	if (!effectiveBase && !target && cleanNow) {
		const prev = await git(root, ["rev-parse", "--verify", "-q", "HEAD~1^{commit}"]);
		if (prev.code === 0 && /^[0-9a-f]{40,64}$/.test(prev.stdout.trim())) {
			effectiveBase = prev.stdout.trim();
		}
	}
	const baseTree = effectiveBase ? await commitTree(root, effectiveBase) : await headTree(root);
	const tree = target ? await commitTree(root, target) : await snapshotTree(root, tmpDir);
	const { diff } = await treeDiff(root, baseTree, tree);
	const label = effectiveBase
		? `Review base: ${effectiveBase} → ${target ? `pinned commit ${target}` : "working tree (includes commits since the base)"}\n`
		: "";
	return { text: capText(`${label}$ git status --porcelain\n${status.stdout.trim() || "(clean)"}\n\n${diff}`), tree };
}
