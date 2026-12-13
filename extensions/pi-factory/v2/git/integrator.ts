/**
 * E1-04 — lazy rebase & CAS git ref integrator.
 *
 * Every git subprocess goes through `git()` from `../../context.ts`, which scrubs repository-redirecting
 * variables via that module's `cleanGitEnv()` (GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, ...) and runs with
 * `--no-optional-locks`. Throwaway indexes are passed explicitly as `GIT_INDEX_FILE` overrides, so a worker's
 * live `.git/index` and working files are never mutated by snapshotting or candidate replay.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { git, gitTopLevel, matchesOwns } from "../../context.ts";
import type {
	CandidateReplayInput,
	CandidateReplayResult,
	LandFlowInput,
	LandFlowResult,
	LeaseManager,
	LockHandle,
	PublishCandidateInput,
	PublishResult,
	RefIntegrator,
} from "../types.ts";

const HEADS = "refs/heads/";
const ZERO_OID_RE = /^0+$/;
const GITLINK_MODE = "160000";
const ARG_CHUNK = 200;

type Failure = { ok: false; code: string; message: string; paths?: string[] };

function fail(code: string, message: string, paths?: string[]): Failure {
	return paths && paths.length > 0 ? { ok: false, code, message, paths } : { ok: false, code, message };
}

// --- Pure helpers -------------------------------------------------------------------

/**
 * Normalize a branch name or fully-qualified branch ref to `refs/heads/<name>`.
 * Returns `undefined` for anything outside `refs/heads/` or not a valid git ref name
 * (per `git check-ref-format --branch` rules).
 */
export function normalizeBranchRef(branchOrRef: string): string | undefined {
	if (typeof branchOrRef !== "string") return undefined;
	const raw = branchOrRef;
	let name: string;
	if (raw.startsWith(HEADS)) name = raw.slice(HEADS.length);
	else if (raw === "refs" || raw.startsWith("refs/")) return undefined;
	else name = raw;
	if (!name || name === "HEAD" || name === "@") return undefined;
	if (name.startsWith("-") || name.startsWith("/") || name.endsWith("/") || name.endsWith(".")) return undefined;
	if (name.includes("..") || name.includes("//") || name.includes("@{")) return undefined;
	// Control characters, DEL, space, and the git-reserved punctuation.
	if (/[\x00-\x20\x7f~^:?*[\\]/.test(name)) return undefined;
	for (const component of name.split("/")) {
		if (!component || component.startsWith(".") || component.endsWith(".lock")) return undefined;
	}
	return `${HEADS}${name}`;
}

/** Parse `git worktree list --porcelain -z` into `{ path, branch? }` records. */
export function parseWorktreeListPorcelainZ(raw: string): Array<{ path: string; branch?: string; bare: boolean; detached: boolean }> {
	const out: Array<{ path: string; branch?: string; bare: boolean; detached: boolean }> = [];
	let cur: { path: string; branch?: string; bare: boolean; detached: boolean } | undefined;
	for (const field of raw.split("\0")) {
		if (field === "") {
			if (cur) out.push(cur);
			cur = undefined;
			continue;
		}
		if (field.startsWith("worktree ")) {
			if (cur) out.push(cur);
			cur = { path: field.slice("worktree ".length), bare: false, detached: false };
		} else if (cur && field.startsWith("branch ")) {
			cur.branch = field.slice("branch ".length);
		} else if (cur && field === "bare") {
			cur.bare = true;
		} else if (cur && field === "detached") {
			cur.detached = true;
		}
	}
	if (cur) out.push(cur);
	return out;
}

/**
 * Path of the (main or linked) worktree that has `targetRef` checked out, or `undefined`.
 * Throws when the worktree list cannot be read (callers fail closed).
 */
export async function findCheckedOutWorktree(repoRoot: string, targetRef: string): Promise<string | undefined> {
	const ref = normalizeBranchRef(targetRef) ?? targetRef;
	const r = await git(repoRoot, ["worktree", "list", "--porcelain", "-z"]);
	if (r.code !== 0) throw new Error(`git worktree list failed: ${r.stderr.trim()}`);
	for (const wt of parseWorktreeListPorcelainZ(r.stdout)) {
		if (!wt.bare && wt.branch === ref) return wt.path;
	}
	return undefined;
}

/**
 * Whether a candidate replayed onto a moved base needs a cross-family integration re-review.
 * Skips re-review only when the base did not move, or (code_delta policy with a check command)
 * every upstream path is `.factory/` metadata.
 */
export function needsIntegrationReReview(
	upstreamPaths: readonly string[],
	opts: { baseMoved: boolean; hasCheckCommand: boolean; policy?: "always" | "code_delta" },
): boolean {
	if (!opts.baseMoved) return false;
	if (opts.policy === "always" || !opts.hasCheckCommand) return true;
	return upstreamPaths.some((p) => !p.startsWith(".factory/"));
}

/** Filesystem-safe intent filename stem; a hash suffix keeps distinct keys from colliding. */
export function safeTicketKey(ticketKey: string): string {
	const cleaned = ticketKey.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_").slice(0, 80) || "_";
	if (cleaned === ticketKey) return cleaned;
	let h = 0x811c9dc5;
	for (let i = 0; i < ticketKey.length; i++) {
		h ^= ticketKey.charCodeAt(i);
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return `${cleaned}-${h.toString(16).padStart(8, "0")}`;
}

/** Ticket key safe to embed in a single-line commit / reflog message. */
function messageKey(ticketKey: string): string {
	return ticketKey.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 120);
}

function splitZ(raw: string): string[] {
	return raw.split("\0").filter((s) => s !== "");
}

interface DeltaEntry {
	srcMode: string;
	dstMode: string;
	srcSha: string;
	dstSha: string;
	status: string;
	path: string;
}

/** Parse `git diff-tree -r --no-renames -z <a> <b>` raw output. */
export function parseDiffTreeRawZ(raw: string): DeltaEntry[] {
	const fields = raw.split("\0");
	const out: DeltaEntry[] = [];
	for (let i = 0; i < fields.length; i++) {
		const meta = fields[i];
		if (!meta) continue;
		if (!meta.startsWith(":")) throw new Error(`unexpected diff-tree field: ${JSON.stringify(meta)}`);
		const parts = meta.slice(1).split(" ");
		if (parts.length < 5) throw new Error(`malformed diff-tree entry: ${JSON.stringify(meta)}`);
		const p = fields[++i];
		if (p === undefined || p === "") throw new Error(`diff-tree entry without path: ${JSON.stringify(meta)}`);
		out.push({ srcMode: parts[0], dstMode: parts[1], srcSha: parts[2], dstSha: parts[3], status: parts[4], path: p });
	}
	return out;
}

/** Paths that collide with upstream changes: exact equality or file-vs-directory prefix (`a` vs `a/b`). */
export function collidingPaths(changedPaths: readonly string[], upstreamPaths: readonly string[]): string[] {
	const upstream = new Set(upstreamPaths);
	const upstreamDirs = new Set<string>();
	for (const u of upstreamPaths) {
		for (let i = u.indexOf("/"); i !== -1; i = u.indexOf("/", i + 1)) upstreamDirs.add(u.slice(0, i));
	}
	const hits = new Set<string>();
	for (const c of changedPaths) {
		if (upstream.has(c) || upstreamDirs.has(c)) hits.add(c);
		for (let i = c.indexOf("/"); i !== -1; i = c.indexOf("/", i + 1)) {
			if (upstream.has(c.slice(0, i))) hits.add(c);
		}
	}
	return [...hits].sort();
}

// --- Git helpers --------------------------------------------------------------------

async function resolveObject(cwd: string, rev: string, peel: "commit" | "tree"): Promise<string | undefined> {
	if (typeof rev !== "string" || !rev || rev.startsWith("-") || /[\x00-\x1f]/.test(rev)) return undefined;
	const r = await git(cwd, ["rev-parse", "--verify", "-q", "--end-of-options", `${rev}^{${peel}}`]);
	const sha = r.stdout.trim();
	return r.code === 0 && /^[0-9a-f]{40,64}$/.test(sha) ? sha : undefined;
}

/** Current commit at a fully-qualified ref, or undefined when the ref does not exist. */
async function refTip(cwd: string, ref: string): Promise<string | undefined> {
	const r = await git(cwd, ["rev-parse", "--verify", "-q", "--end-of-options", `${ref}^{commit}`]);
	const sha = r.stdout.trim();
	return r.code === 0 && sha ? sha : undefined;
}

/** True / false for ancestry; throws on git errors (exit codes other than 0/1). */
async function isAncestor(cwd: string, ancestor: string, descendant: string): Promise<boolean> {
	const r = await git(cwd, ["merge-base", "--is-ancestor", ancestor, descendant]);
	if (r.code === 0) return true;
	if (r.code === 1) return false;
	throw new Error(`git merge-base --is-ancestor failed: ${r.stderr.trim()}`);
}

async function withTempIndex<T>(fn: (env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-v2-index-"));
	try {
		return await fn({ GIT_INDEX_FILE: path.join(dir, "index") });
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

function realpathOrSelf(p: string): string {
	try {
		return fs.realpathSync(p);
	} catch {
		return path.resolve(p);
	}
}

// --- Integrator ---------------------------------------------------------------------

export interface GitRefIntegratorOptions {
	repoRoot: string;
	leases?: LeaseManager;
	intentsDir?: string;
}

export class GitRefIntegrator implements RefIntegrator {
	readonly repoRoot: string;
	readonly leases: LeaseManager | undefined;
	readonly intentsDir: string | undefined;

	constructor(opts: GitRefIntegratorOptions) {
		if (!opts || typeof opts.repoRoot !== "string" || !opts.repoRoot) throw new Error("GitRefIntegrator requires repoRoot");
		this.repoRoot = path.resolve(opts.repoRoot);
		this.leases = opts.leases;
		this.intentsDir = opts.intentsDir;
	}

	async ensureTargetRef(targetBranch: string, fromRev = "HEAD"): Promise<
		{ ok: true; targetRef: string; head: string; created: boolean } | { ok: false; code: string; message: string }
	> {
		const targetRef = normalizeBranchRef(targetBranch);
		if (!targetRef) return fail("invalid_ref", `invalid target branch ${JSON.stringify(targetBranch)} (must be a valid refs/heads/ name)`);
		const checkedOut = await this.checkedOutOrError(targetRef);
		if (typeof checkedOut === "object") return checkedOut;
		if (checkedOut) return fail("target_checked_out", `${targetRef} is checked out in worktree ${checkedOut}; refusing to manage it`);
		const existing = await refTip(this.repoRoot, targetRef);
		if (existing) return { ok: true, targetRef, head: existing, created: false };
		const from = await resolveObject(this.repoRoot, fromRev, "commit");
		if (!from) return fail("invalid_rev", `${JSON.stringify(fromRev)} does not resolve to a commit`);
		const u = await git(this.repoRoot, ["update-ref", "-m", `pi-factory: create ${targetRef}`, targetRef, from, ""]);
		if (u.code !== 0) {
			// A concurrent creator may have won the race; accept whatever it created.
			const raced = await refTip(this.repoRoot, targetRef);
			if (raced) return { ok: true, targetRef, head: raced, created: false };
			return fail("update_ref_failed", `could not create ${targetRef}: ${u.stderr.trim()}`);
		}
		return { ok: true, targetRef, head: from, created: true };
	}

	async snapshotWorktreeTree(worktreePath: string): Promise<string> {
		const root = await gitTopLevel(worktreePath);
		// A fresh index has no skip-worktree bits, so sparse-excluded files would be recorded as deletions.
		const sparse = await git(root, ["config", "--type=bool", "--get", "core.sparseCheckout"]);
		if (sparse.code === 0 && sparse.stdout.trim() === "true") throw new Error(`sparse checkout is not supported for snapshots: ${root}`);
		return withTempIndex(async (env) => {
			const head = await resolveObject(root, "HEAD", "commit");
			if (head) {
				const rt = await git(root, ["read-tree", head], { env });
				if (rt.code !== 0) throw new Error(`snapshot read-tree failed: ${rt.stderr.trim()}`);
			}
			const add = await git(root, ["add", "-A", "--", "."], { env, timeoutMs: 120_000 });
			if (add.code !== 0) throw new Error(`snapshot git add failed: ${add.stderr.trim()}`);
			// Files tracked by the live index (read-only listing) but matching ignore rules still belong to the tree.
			const ign = await git(root, ["ls-files", "-z", "-c", "-i", "--exclude-standard"]);
			if (ign.code !== 0) throw new Error(`snapshot ls-files failed: ${ign.stderr.trim()}`);
			const present: string[] = [];
			for (const rel of new Set(splitZ(ign.stdout))) {
				try {
					fs.lstatSync(path.join(root, rel));
					present.push(rel);
				} catch {
					// deleted in the worktree: correctly absent
				}
			}
			for (let i = 0; i < present.length; i += ARG_CHUNK) {
				const f = await git(root, ["--literal-pathspecs", "add", "-f", "--", ...present.slice(i, i + ARG_CHUNK)], { env, timeoutMs: 120_000 });
				if (f.code !== 0) throw new Error(`snapshot forced add failed: ${f.stderr.trim()}`);
			}
			const wt = await git(root, ["write-tree"], { env });
			const tree = wt.stdout.trim();
			if (wt.code !== 0 || !tree) throw new Error(`snapshot write-tree failed: ${wt.stderr.trim()}`);
			return tree;
		});
	}

	async replayCandidate(input: CandidateReplayInput): Promise<CandidateReplayResult> {
		try {
			return await this.replayCandidateUnsafe(input);
		} catch (err) {
			return fail("git_error", `candidate replay failed: ${(err as Error).message}`);
		}
	}

	private async replayCandidateUnsafe(input: CandidateReplayInput): Promise<CandidateReplayResult> {
		const cwd = this.repoRoot;
		if (!input || typeof input.ticketKey !== "string" || !input.ticketKey.trim()) return fail("invalid_input", "ticketKey is required");
		if (!Array.isArray(input.owns)) return fail("invalid_input", "owns must be an array");
		const h0 = await resolveObject(cwd, input.baseHead, "commit");
		if (!h0) return fail("invalid_commit", `baseHead ${JSON.stringify(input.baseHead)} is not a commit`);
		const h1 = await resolveObject(cwd, input.targetHead, "commit");
		if (!h1) return fail("invalid_commit", `targetHead ${JSON.stringify(input.targetHead)} is not a commit`);
		const snapshot = await resolveObject(cwd, input.snapshotTree, "tree");
		if (!snapshot) return fail("invalid_tree", `snapshotTree ${JSON.stringify(input.snapshotTree)} is not a tree`);
		if (!(await isAncestor(cwd, h0, h1))) return fail("non_ancestor_base", `base ${h0} is not an ancestor of target ${h1}`);

		// 1. Exact worker delta H0 -> S.
		const d = await git(cwd, ["diff-tree", "-r", "--no-renames", "--no-commit-id", "-z", h0, snapshot]);
		if (d.code !== 0) throw new Error(`diff-tree H0..S failed: ${d.stderr.trim()}`);
		const delta = parseDiffTreeRawZ(d.stdout);
		if (delta.length === 0) return fail("empty_delta", `snapshot ${snapshot} has no changes against ${h0}`);
		const changedPaths = delta.map((e) => e.path);
		const gitlinks = delta.filter((e) => e.srcMode === GITLINK_MODE || e.dstMode === GITLINK_MODE).map((e) => e.path);
		if (gitlinks.length > 0) return fail("unsupported_mode", "submodule/gitlink entries cannot be replayed", gitlinks);
		const owns = input.owns.filter((o) => typeof o === "string" && o.trim());
		const violations = changedPaths.filter((p) => !owns.some((o) => matchesOwns(p, o)));
		if (violations.length > 0) {
			return fail("owns_violation", `${violations.length} changed path(s) outside owns [${owns.join(", ")}]`, violations);
		}

		// 2. Upstream H0 -> H1 must not collide with the delta.
		let upstreamPaths: string[] = [];
		if (h0 !== h1) {
			const u = await git(cwd, ["diff-tree", "-r", "--no-renames", "--no-commit-id", "--name-only", "-z", h0, h1]);
			if (u.code !== 0) throw new Error(`diff-tree H0..H1 failed: ${u.stderr.trim()}`);
			upstreamPaths = splitZ(u.stdout);
			const collisions = collidingPaths(changedPaths, upstreamPaths);
			if (collisions.length > 0) {
				return fail("upstream_conflict", `${collisions.length} changed path(s) overlap upstream changes ${h0.slice(0, 12)}..${h1.slice(0, 12)}`, collisions);
			}
			// Defence in depth: H1 must still hold exactly H0's source entry for every delta path.
			const ls = await git(cwd, ["ls-tree", "-r", "-z", "--full-tree", h1]);
			if (ls.code !== 0) throw new Error(`ls-tree H1 failed: ${ls.stderr.trim()}`);
			const h1Entries = new Map<string, { mode: string; sha: string }>();
			for (const rec of splitZ(ls.stdout)) {
				const tab = rec.indexOf("\t");
				const [mode, , sha] = rec.slice(0, tab).split(" ");
				h1Entries.set(rec.slice(tab + 1), { mode, sha });
			}
			const drift: string[] = [];
			for (const e of delta) {
				const at = h1Entries.get(e.path);
				const absentAtH0 = ZERO_OID_RE.test(e.srcMode) || ZERO_OID_RE.test(e.srcSha);
				if (absentAtH0 ? at !== undefined : !at || at.mode !== e.srcMode || at.sha !== e.srcSha) drift.push(e.path);
			}
			if (drift.length > 0) return fail("upstream_conflict", "target no longer matches the base source entries", drift);
		}

		// 3. Candidate tree = H1 + delta, built in a throwaway index.
		let candidateTree = snapshot;
		if (h0 !== h1) {
			candidateTree = await withTempIndex(async (env) => {
				const rt = await git(cwd, ["read-tree", h1], { env });
				if (rt.code !== 0) throw new Error(`read-tree H1 failed: ${rt.stderr.trim()}`);
				const removals = delta.filter((e) => ZERO_OID_RE.test(e.dstMode)).map((e) => e.path);
				for (let i = 0; i < removals.length; i += ARG_CHUNK) {
					const r = await git(cwd, ["update-index", "--force-remove", "--", ...removals.slice(i, i + ARG_CHUNK)], { env });
					if (r.code !== 0) throw new Error(`update-index remove failed: ${r.stderr.trim()}`);
				}
				const upserts = delta.filter((e) => !ZERO_OID_RE.test(e.dstMode));
				for (let i = 0; i < upserts.length; i += ARG_CHUNK) {
					const args = ["update-index", "--add"];
					for (const e of upserts.slice(i, i + ARG_CHUNK)) args.push("--cacheinfo", `${e.dstMode},${e.dstSha},${e.path}`);
					const r = await git(cwd, args, { env });
					if (r.code !== 0) throw new Error(`update-index add failed: ${r.stderr.trim()}`);
				}
				const wt = await git(cwd, ["write-tree"], { env });
				const tree = wt.stdout.trim();
				if (wt.code !== 0 || !tree) throw new Error(`write-tree candidate failed: ${wt.stderr.trim()}`);
				return tree;
			});
		}

		const ct = await git(cwd, ["commit-tree", candidateTree, "-p", h1, "-m", `pi-factory(${messageKey(input.ticketKey)}): verified candidate`]);
		const candidate = ct.stdout.trim();
		if (ct.code !== 0 || !candidate) return fail("commit_failed", `git commit-tree failed: ${ct.stderr.trim()}`);
		return {
			ok: true,
			intent: { ticketKey: input.ticketKey, expectedOld: h1, candidate },
			candidateTree,
			changedPaths,
			upstreamPaths,
		};
	}

	/** Path of the durable intent file for a ticket (undefined when `intentsDir` is unset). */
	intentPath(ticketKey: string): string | undefined {
		return this.intentsDir ? path.join(this.intentsDir, `${safeTicketKey(ticketKey)}.json`) : undefined;
	}

	async publishCandidate(input: PublishCandidateInput): Promise<PublishResult> {
		if (!input || typeof input.ticketKey !== "string" || !input.ticketKey.trim()) return fail("invalid_input", "ticketKey is required");
		const targetRef = normalizeBranchRef(input.targetRef);
		if (!targetRef) return fail("invalid_ref", `invalid target ref ${JSON.stringify(input.targetRef)}`);
		const intentFile = this.intentPath(input.ticketKey);
		if (intentFile) {
			try {
				this.writeIntent(intentFile, { ticketKey: input.ticketKey, expectedOld: input.expectedOld, candidate: input.candidate, targetRef });
			} catch (err) {
				return fail("intent_write_failed", `could not persist publish intent: ${(err as Error).message}`);
			}
		}
		const lease = this.acquireLease();
		if (!lease.ok) return lease;
		try {
			return await this.publishUnderLease(input, targetRef, intentFile);
		} catch (err) {
			return fail("git_error", `publish failed: ${(err as Error).message}`);
		} finally {
			lease.handle?.release();
		}
	}

	private async publishUnderLease(input: PublishCandidateInput, targetRef: string, intentFile: string | undefined): Promise<PublishResult> {
		const cwd = this.repoRoot;
		const checkedOut = await this.checkedOutOrError(targetRef);
		if (typeof checkedOut === "object") return checkedOut;
		if (checkedOut) return fail("target_checked_out", `${targetRef} is checked out in worktree ${checkedOut}; refusing to publish`);
		const candidate = await resolveObject(cwd, input.candidate, "commit");
		if (!candidate) return fail("invalid_commit", `candidate ${JSON.stringify(input.candidate)} is not a commit`);
		const tip = await refTip(cwd, targetRef);
		if (tip && (await isAncestor(cwd, candidate, tip))) {
			this.removeIntent(intentFile);
			return { ok: true, commit: candidate, alreadyPublished: true };
		}
		const expectedOld = await resolveObject(cwd, input.expectedOld, "commit");
		if (!expectedOld) return fail("invalid_commit", `expectedOld ${JSON.stringify(input.expectedOld)} is not a commit`);
		const pr = await git(cwd, ["rev-list", "--parents", "-n", "1", candidate]);
		if (pr.code !== 0) throw new Error(`rev-list --parents failed: ${pr.stderr.trim()}`);
		const parents = pr.stdout.trim().split(/\s+/).slice(1);
		if (parents.length !== 1 || parents[0] !== expectedOld) {
			return fail("parent_mismatch", `candidate ${candidate} parents [${parents.join(", ")}] != [${expectedOld}]`);
		}
		const u = await git(cwd, ["update-ref", "-m", `pi-factory(${messageKey(input.ticketKey)}): publish`, targetRef, candidate, expectedOld]);
		if (u.code !== 0) {
			const now = await refTip(cwd, targetRef);
			if (now !== expectedOld) {
				return fail("cas_mismatch", `${targetRef} moved from ${expectedOld} to ${now ?? "(missing)"}; intent preserved for reconciliation`);
			}
			return fail("update_ref_failed", `git update-ref failed: ${u.stderr.trim()}`);
		}
		this.removeIntent(intentFile);
		return { ok: true, commit: candidate, alreadyPublished: false };
	}

	async landFlow(input: LandFlowInput): Promise<LandFlowResult> {
		if (!input) return fail("invalid_input", "landFlow input is required");
		const flowRef = normalizeBranchRef(input.flowRef);
		if (!flowRef) return fail("invalid_ref", `invalid flow ref ${JSON.stringify(input.flowRef)}`);
		const targetRef = normalizeBranchRef(input.targetRef);
		if (!targetRef) return fail("invalid_ref", `invalid target ref ${JSON.stringify(input.targetRef)}`);
		if (flowRef === targetRef) return fail("invalid_ref", "flow ref and target ref must differ");
		const lease = this.acquireLease();
		if (!lease.ok) return lease;
		try {
			return await this.landUnderLease(input, flowRef, targetRef);
		} catch (err) {
			return fail("git_error", `land failed: ${(err as Error).message}`);
		} finally {
			lease.handle?.release();
		}
	}

	private async landUnderLease(input: LandFlowInput, flowRef: string, targetRef: string): Promise<LandFlowResult> {
		const cwd = this.repoRoot;
		const flowHead = await resolveObject(cwd, input.flowHead, "commit");
		if (!flowHead) return fail("invalid_commit", `flowHead ${JSON.stringify(input.flowHead)} is not a commit`);
		const expectedOld = await resolveObject(cwd, input.expectedOld, "commit");
		if (!expectedOld) return fail("invalid_commit", `expectedOld ${JSON.stringify(input.expectedOld)} is not a commit`);
		const flowTip = await refTip(cwd, flowRef);
		if (flowTip !== flowHead) return fail("flow_head_mismatch", `${flowRef} is at ${flowTip ?? "(missing)"}, not the confirmed ${flowHead}`);
		const targetTip = await refTip(cwd, targetRef);
		if (targetTip !== expectedOld) return fail("cas_mismatch", `${targetRef} is at ${targetTip ?? "(missing)"}, not the confirmed ${expectedOld}`);
		if (!(await isAncestor(cwd, expectedOld, flowHead))) {
			return fail("non_fast_forward", `${expectedOld} is not an ancestor of ${flowHead}; refusing non-fast-forward land`);
		}
		const d = await git(cwd, ["diff-tree", "-r", "--no-renames", "--no-commit-id", "--name-only", "-z", expectedOld, flowHead]);
		if (d.code !== 0) throw new Error(`diff-tree failed: ${d.stderr.trim()}`);
		const changedPaths = splitZ(d.stdout);

		const checkedOut = await this.checkedOutOrError(targetRef);
		if (typeof checkedOut === "object") return checkedOut;
		if (!checkedOut) {
			const u = await git(cwd, ["update-ref", "-m", `pi-factory: land ${messageKey(input.flowId ?? "")}`, targetRef, flowHead, expectedOld]);
			if (u.code !== 0) {
				const now = await refTip(cwd, targetRef);
				if (now !== expectedOld) return fail("cas_mismatch", `${targetRef} moved from ${expectedOld} to ${now ?? "(missing)"}`);
				return fail("update_ref_failed", `git update-ref failed: ${u.stderr.trim()}`);
			}
			return { ok: true, commit: flowHead, changedPaths };
		}
		const root = realpathOrSelf(await gitTopLevel(cwd));
		if (realpathOrSelf(checkedOut) !== root) {
			return fail("target_checked_out_elsewhere", `${targetRef} is checked out in another worktree ${checkedOut}`);
		}
		const st = await git(root, ["status", "--porcelain", "-uall"]);
		if (st.code !== 0) throw new Error(`git status failed: ${st.stderr.trim()}`);
		if (st.stdout.trim()) return fail("dirty_checkout", `${root} has uncommitted changes; commit or stash before landing`);
		const m = await git(root, ["merge", "--ff-only", flowHead], { timeoutMs: 120_000 });
		if (m.code !== 0) return fail("merge_failed", `git merge --ff-only failed: ${(m.stderr || m.stdout).trim()}`);
		const after = await refTip(cwd, targetRef);
		if (after !== flowHead) return fail("merge_failed", `${targetRef} ended at ${after ?? "(missing)"}, expected ${flowHead}`);
		return { ok: true, commit: flowHead, changedPaths };
	}

	// --- internals ---

	private async checkedOutOrError(targetRef: string): Promise<string | undefined | Failure> {
		try {
			return await findCheckedOutWorktree(this.repoRoot, targetRef);
		} catch (err) {
			return fail("worktree_list_failed", (err as Error).message);
		}
	}

	private acquireLease(): { ok: true; handle?: LockHandle } | Failure {
		if (!this.leases) return { ok: true };
		try {
			return { ok: true, handle: this.leases.acquire("publish") };
		} catch (err) {
			return fail("lease_busy", `could not acquire publish lease: ${(err as Error).message}`);
		}
	}

	private writeIntent(file: string, intent: Record<string, string>): void {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
		const fd = fs.openSync(tmp, "w", 0o600);
		try {
			fs.writeFileSync(fd, `${JSON.stringify({ v: 1, ...intent, savedAt: new Date().toISOString() })}\n`);
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		fs.renameSync(tmp, file);
	}

	private removeIntent(file: string | undefined): void {
		if (!file) return;
		fs.rmSync(file, { force: true });
	}
}
