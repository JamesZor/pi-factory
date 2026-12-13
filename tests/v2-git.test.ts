import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import {
	collidingPaths,
	findCheckedOutWorktree,
	GitRefIntegrator,
	needsIntegrationReReview,
	normalizeBranchRef,
	safeTicketKey,
} from "../extensions/pi-factory/v2/git/index.ts";
import type { LeaseManager, LockHandle } from "../extensions/pi-factory/v2/types.ts";

const SCRUB = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR"];
const gitEnv = (): NodeJS.ProcessEnv => {
	const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" };
	for (const k of SCRUB) delete env[k];
	return env;
};

function g(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: gitEnv(), stdio: ["ignore", "pipe", "pipe"] }).trim();
}

const tmpRoots: string[] = [];
after(() => {
	for (const d of tmpRoots) fs.rmSync(d, { recursive: true, force: true });
});

function write(root: string, rel: string, body: string): void {
	const p = path.join(root, rel);
	fs.mkdirSync(path.dirname(p), { recursive: true });
	fs.writeFileSync(p, body);
}

/** Repo with an initial commit on `main`. */
function makeRepo(files: Record<string, string> = { "README.md": "hello\n", "src/a.ts": "export const a = 1;\n" }): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-v2-git-"));
	tmpRoots.push(dir);
	const root = path.join(dir, "repo");
	fs.mkdirSync(root);
	g(root, "init", "-q", "-b", "main");
	g(root, "config", "user.name", "Test");
	g(root, "config", "user.email", "test@example.com");
	g(root, "config", "commit.gpgsign", "false");
	for (const [rel, body] of Object.entries(files)) write(root, rel, body);
	g(root, "add", "-A");
	g(root, "commit", "-q", "-m", "init");
	return root;
}

/** Commit `files` on top of `parent` directly via plumbing (no checkout touched) and return the sha. */
function commitOnto(root: string, parent: string, files: Record<string, string | null>, msg = "upstream"): string {
	const idx = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pf-v2-idx-")), "index");
	tmpRoots.push(path.dirname(idx));
	const env = { ...gitEnv(), GIT_INDEX_FILE: idx };
	const run = (args: string[], input?: string) =>
		execFileSync("git", ["-C", root, ...args], { encoding: "utf8", env, input, stdio: ["pipe", "pipe", "pipe"] }).trim();
	run(["read-tree", parent]);
	for (const [rel, body] of Object.entries(files)) {
		if (body === null) run(["update-index", "--force-remove", "--", rel]);
		else {
			const blob = run(["hash-object", "-w", "--stdin"], body);
			run(["update-index", "--add", "--cacheinfo", `100644,${blob},${rel}`]);
		}
	}
	const tree = run(["write-tree"]);
	return run(["commit-tree", tree, "-p", parent, "-m", msg]);
}

function addWorktree(root: string, name: string, branch: string, from = "main"): string {
	const wt = path.join(path.dirname(root), name);
	g(root, "worktree", "add", "-q", "-b", branch, wt, from);
	return wt;
}

class FakeLeases implements LeaseManager {
	readonly locksDir = "/nonexistent";
	held = new Set<string>();
	log: string[] = [];
	acquire(name: string): LockHandle {
		if (this.held.has(name)) throw new Error(`lease ${name} busy`);
		this.held.add(name);
		this.log.push(`acquire:${name}`);
		return {
			name,
			token: "t",
			dirPath: "/nonexistent",
			release: () => {
				this.held.delete(name);
				this.log.push(`release:${name}`);
			},
		};
	}
	tryAcquire(name: string): LockHandle | undefined {
		try {
			return this.acquire(name);
		} catch {
			return undefined;
		}
	}
}

function fileBytes(p: string): Buffer {
	return fs.readFileSync(p);
}

function gitDirOf(wt: string): string {
	return path.resolve(wt, g(wt, "rev-parse", "--git-dir"));
}

// --- pure helpers -------------------------------------------------------------------

test("normalizeBranchRef accepts branch names and refs/heads, rejects invalid or foreign refs", () => {
	assert.equal(normalizeBranchRef("factory/v2"), "refs/heads/factory/v2");
	assert.equal(normalizeBranchRef("refs/heads/factory/v2"), "refs/heads/factory/v2");
	assert.equal(normalizeBranchRef("main"), "refs/heads/main");
	for (const bad of [
		"", "refs/tags/v1", "refs/remotes/origin/main", "refs/heads/", "refs/heads", "refs", "a..b", "has space", "a~1", "a^", "a:b",
		"x.lock", "dir/x.lock", "a?b", "a*b", "a[b", "a\\b", "-x", "/x", "x/", "a//b", ".hidden", "dir/.hidden", "x.", "a@{1}", "@", "HEAD", "a\tb", "a\x7fb",
	]) {
		assert.equal(normalizeBranchRef(bad), undefined, `should reject ${JSON.stringify(bad)}`);
	}
});

test("needsIntegrationReReview follows base-moved, policy, check-command, and .factory/ rules", () => {
	const code = ["src/a.ts"];
	const meta = [".factory/ops.jsonl", ".factory/memory/STATE.md"];
	assert.equal(needsIntegrationReReview(code, { baseMoved: false, hasCheckCommand: false, policy: "always" }), false);
	assert.equal(needsIntegrationReReview(meta, { baseMoved: true, hasCheckCommand: true, policy: "always" }), true);
	assert.equal(needsIntegrationReReview(meta, { baseMoved: true, hasCheckCommand: false }), true);
	assert.equal(needsIntegrationReReview(meta, { baseMoved: true, hasCheckCommand: true }), false);
	assert.equal(needsIntegrationReReview(meta, { baseMoved: true, hasCheckCommand: true, policy: "code_delta" }), false);
	assert.equal(needsIntegrationReReview([...meta, ...code], { baseMoved: true, hasCheckCommand: true }), true);
	assert.equal(needsIntegrationReReview([".factory"], { baseMoved: true, hasCheckCommand: true }), true);
	assert.equal(needsIntegrationReReview([".factoryx/a"], { baseMoved: true, hasCheckCommand: true }), true);
});

test("collidingPaths detects exact and file-vs-directory prefix overlap but not sibling prefixes", () => {
	assert.deepEqual(collidingPaths(["foo"], ["foo/bar"]), ["foo"]);
	assert.deepEqual(collidingPaths(["foo/bar"], ["foo"]), ["foo/bar"]);
	assert.deepEqual(collidingPaths(["a/b/c"], ["a/b/c"]), ["a/b/c"]);
	assert.deepEqual(collidingPaths(["foo"], ["foobar", "foo.ts", "fo/o"]), []);
	assert.deepEqual(collidingPaths(["a/b"], ["a/c"]), []);
});

test("safeTicketKey keeps plain keys and disambiguates sanitized ones", () => {
	assert.equal(safeTicketKey("E1-04"), "E1-04");
	const a = safeTicketKey("a/b");
	const b = safeTicketKey("a:b");
	assert.match(a, /^[A-Za-z0-9._-]+$/);
	assert.notEqual(a, b);
	assert.ok(!safeTicketKey("../x").includes("/"));
});

// --- worktree discovery & ensureTargetRef --------------------------------------------

test("findCheckedOutWorktree sees main and linked worktrees", async () => {
	const root = makeRepo();
	const wt = addWorktree(root, "wt-feature", "feature/x");
	assert.equal(fs.realpathSync((await findCheckedOutWorktree(root, "refs/heads/main"))!), fs.realpathSync(root));
	assert.equal(fs.realpathSync((await findCheckedOutWorktree(root, "refs/heads/feature/x"))!), fs.realpathSync(wt));
	assert.equal(fs.realpathSync((await findCheckedOutWorktree(wt, "refs/heads/main"))!), fs.realpathSync(root));
	assert.equal(await findCheckedOutWorktree(root, "refs/heads/factory/v2"), undefined);
});

test("ensureTargetRef creates a non-checked-out ref atomically and refuses checked-out or invalid targets", async () => {
	const root = makeRepo();
	const head = g(root, "rev-parse", "HEAD");
	const integ = new GitRefIntegrator({ repoRoot: root });

	const created = await integ.ensureTargetRef("factory/v2");
	assert.deepEqual(created, { ok: true, targetRef: "refs/heads/factory/v2", head, created: true });
	assert.equal(g(root, "rev-parse", "refs/heads/factory/v2"), head);

	const next = commitOnto(root, head, { "x.txt": "x\n" });
	g(root, "update-ref", "refs/heads/factory/v2", next);
	const again = await integ.ensureTargetRef("refs/heads/factory/v2");
	assert.deepEqual(again, { ok: true, targetRef: "refs/heads/factory/v2", head: next, created: false });

	const fromRev = await integ.ensureTargetRef("factory/other", next);
	assert.ok(fromRev.ok && fromRev.created && fromRev.head === next);

	const co = await integ.ensureTargetRef("main");
	assert.equal(co.ok, false);
	assert.equal(!co.ok && co.code, "target_checked_out");

	addWorktree(root, "wt-linked", "linked");
	const linked = await integ.ensureTargetRef("refs/heads/linked");
	assert.equal(!linked.ok && linked.code, "target_checked_out");

	const bad = await integ.ensureTargetRef("refs/tags/v1");
	assert.equal(!bad.ok && bad.code, "invalid_ref");
	const badRev = await integ.ensureTargetRef("factory/nope", "does-not-exist");
	assert.equal(badRev.ok, false);
	assert.equal(g(root, "for-each-ref", "--format=%(refname)", "refs/heads/factory/nope"), "");

	// Concurrent creation of the same ref resolves to a single winner without errors.
	const results = await Promise.all([integ.ensureTargetRef("factory/race"), integ.ensureTargetRef("factory/race"), integ.ensureTargetRef("factory/race")]);
	assert.ok(results.every((r) => r.ok && r.head === head));
});

// --- snapshot -----------------------------------------------------------------------

test("snapshotWorktreeTree captures staged + unstaged + untracked + deletions without touching the worker index", async () => {
	const root = makeRepo({ "README.md": "hello\n", "src/a.ts": "a1\n", "src/b.ts": "b1\n", "src/gone.ts": "gone\n", ".gitignore": "*.log\n" });
	const wt = addWorktree(root, "wt-e103", "ticket/E1-03");
	write(wt, "src/a.ts", "a-staged\n");
	g(wt, "add", "src/a.ts");
	write(wt, "src/a.ts", "a-staged-then-edited\n");
	write(wt, "src/b.ts", "b-unstaged\n");
	fs.rmSync(path.join(wt, "src/gone.ts"));
	write(wt, "src/new.ts", "untracked\n");
	write(wt, "debug.log", "ignored\n");

	const indexPath = path.join(gitDirOf(wt), "index");
	const indexBefore = fileBytes(indexPath);
	const statusBefore = g(wt, "status", "--porcelain=v1", "-z");
	const filesBefore = ["src/a.ts", "src/b.ts", "src/new.ts", "debug.log"].map((f) => fileBytes(path.join(wt, f)));

	const integ = new GitRefIntegrator({ repoRoot: root });
	const tree = await integ.snapshotWorktreeTree(wt);

	assert.ok(fileBytes(indexPath).equals(indexBefore), "worker .git/index must be byte-for-byte untouched");
	assert.equal(g(wt, "status", "--porcelain=v1", "-z"), statusBefore);
	["src/a.ts", "src/b.ts", "src/new.ts", "debug.log"].forEach((f, i) => assert.ok(fileBytes(path.join(wt, f)).equals(filesBefore[i])));
	assert.equal(fs.existsSync(path.join(wt, "src/gone.ts")), false);

	assert.equal(g(root, "show", `${tree}:src/a.ts`), "a-staged-then-edited");
	assert.equal(g(root, "show", `${tree}:src/b.ts`), "b-unstaged");
	assert.equal(g(root, "show", `${tree}:src/new.ts`), "untracked");
	assert.equal(g(root, "show", `${tree}:README.md`), "hello");
	const names = g(root, "ls-tree", "-r", "--name-only", tree).split("\n");
	assert.ok(!names.includes("src/gone.ts"));
	assert.ok(!names.includes("debug.log"));

	// Clean worktree snapshots to HEAD's tree.
	const clean = addWorktree(root, "wt-clean", "ticket/clean");
	assert.equal(await integ.snapshotWorktreeTree(clean), g(root, "rev-parse", "HEAD^{tree}"));
});

// --- non-blocking HITL scenario -----------------------------------------------------

test("non-blocking HITL: E1-03 on H0 replays onto sibling-published H1 and CAS-publishes C", async () => {
	const root = makeRepo({ "README.md": "hello\n", "src/memory/a.ts": "m1\n", "src/git/b.ts": "g1\n", ".factory/ops.jsonl": "{}\n" });
	const leases = new FakeLeases();
	const intentsDir = path.join(path.dirname(root), "intents");
	const integ = new GitRefIntegrator({ repoRoot: root, leases, intentsDir });
	const ensured = await integ.ensureTargetRef("factory/v2");
	assert.ok(ensured.ok);
	const targetRef = ensured.targetRef;
	const h0 = ensured.head;

	// E1-03 worker paused in its own worktree on H0 with uncommitted work.
	const wt = addWorktree(root, "wt-e103", "ticket/E1-03", h0);
	write(wt, "src/memory/a.ts", "m2\n");
	write(wt, "src/memory/new.ts", "fresh\n");
	const workerIndex = fileBytes(path.join(gitDirOf(wt), "index"));
	const workerHead = g(wt, "rev-parse", "HEAD");

	// Sibling E1-04 publishes H1 (code change) to the integration ref.
	const s1 = commitOnto(root, h0, { "src/git/b.ts": "g2\n" }, "E1-04 work");
	const tree1 = g(root, "rev-parse", `${s1}^{tree}`);
	const rep1 = await integ.replayCandidate({ ticketKey: "E1-04", baseHead: h0, snapshotTree: tree1, targetHead: h0, owns: ["src/git/"] });
	assert.ok(rep1.ok, JSON.stringify(rep1));
	assert.equal(rep1.candidateTree, tree1, "H0 === H1 means candidateTree equals snapshot");
	assert.deepEqual(rep1.upstreamPaths, []);
	const pub1 = await integ.publishCandidate({ ...rep1.intent, targetRef });
	assert.deepEqual(pub1, { ok: true, commit: rep1.intent.candidate, alreadyPublished: false });
	const h1 = g(root, "rev-parse", targetRef);
	assert.equal(h1, rep1.intent.candidate);

	// E1-03 hands off: snapshot + replay onto H1 without touching its worktree.
	const snap = await integ.snapshotWorktreeTree(wt);
	const rep = await integ.replayCandidate({ ticketKey: "E1-03", baseHead: h0, snapshotTree: snap, targetHead: h1, owns: ["src/memory/"] });
	assert.ok(rep.ok, JSON.stringify(rep));
	assert.deepEqual(rep.changedPaths.sort(), ["src/memory/a.ts", "src/memory/new.ts"]);
	assert.deepEqual(rep.upstreamPaths, ["src/git/b.ts"]);
	assert.equal(rep.intent.expectedOld, h1);
	const c = rep.intent.candidate;
	assert.equal(g(root, "rev-list", "--parents", "-n", "1", c), `${c} ${h1}`, "sole parent is H1");
	assert.equal(g(root, "log", "-1", "--format=%s", c), "pi-factory(E1-03): verified candidate");
	assert.equal(g(root, "rev-parse", `${c}^{tree}`), rep.candidateTree);
	assert.equal(g(root, "show", `${c}:src/memory/a.ts`), "m2");
	assert.equal(g(root, "show", `${c}:src/memory/new.ts`), "fresh");
	assert.equal(g(root, "show", `${c}:src/git/b.ts`), "g2", "upstream change preserved");
	assert.ok(fileBytes(path.join(gitDirOf(wt), "index")).equals(workerIndex));
	assert.equal(g(wt, "rev-parse", "HEAD"), workerHead);
	assert.equal(fs.readFileSync(path.join(wt, "src/memory/a.ts"), "utf8"), "m2\n");

	// Re-review policy: code upstream vs .factory-only upstream.
	assert.equal(needsIntegrationReReview(rep.upstreamPaths, { baseMoved: h0 !== h1, hasCheckCommand: true }), true);
	const metaOnly = commitOnto(root, h0, { ".factory/ops.jsonl": "{}\n{\"op\":1}\n" }, "meta");
	const repMeta = await integ.replayCandidate({ ticketKey: "E1-03", baseHead: h0, snapshotTree: snap, targetHead: metaOnly, owns: ["src/memory/"] });
	assert.ok(repMeta.ok, JSON.stringify(repMeta));
	assert.deepEqual(repMeta.upstreamPaths, [".factory/ops.jsonl"]);
	assert.equal(needsIntegrationReReview(repMeta.upstreamPaths, { baseMoved: true, hasCheckCommand: true }), false);
	assert.equal(needsIntegrationReReview(repMeta.upstreamPaths, { baseMoved: true, hasCheckCommand: false }), true);

	// Intent persisted before lease, removed after successful CAS publish H1 -> C.
	leases.log.length = 0;
	const intentFile = integ.intentPath("E1-03")!;
	const realAcquire = leases.acquire.bind(leases);
	let intentSeenAtLease: unknown;
	leases.acquire = (name: string) => {
		intentSeenAtLease = fs.existsSync(intentFile) ? JSON.parse(fs.readFileSync(intentFile, "utf8")) : undefined;
		return realAcquire(name);
	};
	const pub = await integ.publishCandidate({ ...rep.intent, targetRef });
	assert.deepEqual(pub, { ok: true, commit: c, alreadyPublished: false });
	assert.deepEqual(leases.log, ["acquire:publish", "release:publish"]);
	assert.equal(leases.held.size, 0);
	assert.ok(intentSeenAtLease && typeof intentSeenAtLease === "object");
	assert.equal((intentSeenAtLease as { candidate: string }).candidate, c);
	assert.equal((intentSeenAtLease as { expectedOld: string }).expectedOld, h1);
	assert.equal(fs.existsSync(intentFile), false);
	assert.equal(g(root, "rev-parse", targetRef), c);
	assert.match(g(root, "reflog", "-1", "--format=%gs", targetRef), /pi-factory\(E1-03\): publish/);
	// The user's checkout and branch were never touched.
	assert.equal(g(root, "rev-parse", "HEAD"), h0);
	assert.equal(g(root, "status", "--porcelain"), "");
});

// --- replay rejection paths ---------------------------------------------------------

test("upstream path overlap and file-vs-directory prefix collisions are rejected without touching the worker", async () => {
	const root = makeRepo({ "README.md": "r\n", "foo": "file\n", "lib/x.ts": "x\n", "shared.ts": "s\n" });
	const integ = new GitRefIntegrator({ repoRoot: root });
	const h0 = g(root, "rev-parse", "HEAD");

	// Exact overlap: worker and upstream both change shared.ts.
	const wt = addWorktree(root, "wt-overlap", "ticket/overlap", h0);
	write(wt, "shared.ts", "worker\n");
	const idx = fileBytes(path.join(gitDirOf(wt), "index"));
	const snap = await integ.snapshotWorktreeTree(wt);
	const h1 = commitOnto(root, h0, { "shared.ts": "upstream\n" });
	const r1 = await integ.replayCandidate({ ticketKey: "T-1", baseHead: h0, snapshotTree: snap, targetHead: h1, owns: ["*"] });
	assert.equal(r1.ok, false);
	assert.equal(!r1.ok && r1.code, "upstream_conflict");
	assert.deepEqual(!r1.ok && r1.paths, ["shared.ts"]);
	assert.ok(fileBytes(path.join(gitDirOf(wt), "index")).equals(idx));
	assert.equal(fs.readFileSync(path.join(wt, "shared.ts"), "utf8"), "worker\n");

	// Upstream replaces file `foo` with directory `foo/bar`; worker edits `foo`.
	const wt2 = addWorktree(root, "wt-prefix", "ticket/prefix", h0);
	write(wt2, "foo", "worker-edit\n");
	const snap2 = await integ.snapshotWorktreeTree(wt2);
	const h1b = commitOnto(root, h0, { foo: null, "foo/bar": "dir now\n" });
	const r2 = await integ.replayCandidate({ ticketKey: "T-2", baseHead: h0, snapshotTree: snap2, targetHead: h1b, owns: ["*"] });
	assert.equal(!r2.ok && r2.code, "upstream_conflict");
	assert.deepEqual(!r2.ok && r2.paths, ["foo"]);

	// Reverse prefix: worker adds `newdir/a.ts` while upstream adds a file named `newdir`.
	const wt3 = addWorktree(root, "wt-prefix2", "ticket/prefix2", h0);
	write(wt3, "newdir/a.ts", "a\n");
	const snap3 = await integ.snapshotWorktreeTree(wt3);
	const h1c = commitOnto(root, h0, { newdir: "file\n" });
	const r3 = await integ.replayCandidate({ ticketKey: "T-3", baseHead: h0, snapshotTree: snap3, targetHead: h1c, owns: ["*"] });
	assert.equal(!r3.ok && r3.code, "upstream_conflict");
	assert.deepEqual(!r3.ok && r3.paths, ["newdir/a.ts"]);

	// Disjoint upstream change replays fine.
	const h1d = commitOnto(root, h0, { "lib/x.ts": "x2\n" });
	const r4 = await integ.replayCandidate({ ticketKey: "T-4", baseHead: h0, snapshotTree: snap, targetHead: h1d, owns: ["shared.ts"] });
	assert.ok(r4.ok, JSON.stringify(r4));
	assert.equal(g(root, "show", `${r4.intent.candidate}:lib/x.ts`), "x2");
	assert.equal(g(root, "show", `${r4.intent.candidate}:shared.ts`), "worker");
});

test("replayCandidate rejects non-ancestor base, empty delta, owns violations, gitlinks, and bad inputs", async () => {
	const root = makeRepo({ "README.md": "r\n", "src/a.ts": "a\n" });
	const integ = new GitRefIntegrator({ repoRoot: root });
	const h0 = g(root, "rev-parse", "HEAD");
	const h0Tree = g(root, "rev-parse", "HEAD^{tree}");

	const side = commitOnto(root, h0, { "side.txt": "s\n" });
	const other = commitOnto(root, h0, { "other.txt": "o\n" });
	const sideTree = g(root, "rev-parse", `${side}^{tree}`);
	const na = await integ.replayCandidate({ ticketKey: "T", baseHead: side, snapshotTree: sideTree, targetHead: other, owns: ["*"] });
	assert.equal(!na.ok && na.code, "non_ancestor_base");

	const empty = await integ.replayCandidate({ ticketKey: "T", baseHead: h0, snapshotTree: h0Tree, targetHead: h0, owns: ["*"] });
	assert.equal(!empty.ok && empty.code, "empty_delta");

	const own = await integ.replayCandidate({ ticketKey: "T", baseHead: h0, snapshotTree: sideTree, targetHead: h0, owns: ["src/"] });
	assert.equal(!own.ok && own.code, "owns_violation");
	assert.deepEqual(!own.ok && own.paths, ["side.txt"]);
	const noOwns = await integ.replayCandidate({ ticketKey: "T", baseHead: h0, snapshotTree: sideTree, targetHead: h0, owns: [] });
	assert.equal(!noOwns.ok && noOwns.code, "owns_violation");

	// Gitlink (submodule) entry.
	const idx = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pf-v2-idx-")), "index");
	tmpRoots.push(path.dirname(idx));
	const env = { ...gitEnv(), GIT_INDEX_FILE: idx };
	execFileSync("git", ["-C", root, "read-tree", h0], { env });
	execFileSync("git", ["-C", root, "update-index", "--add", "--cacheinfo", `160000,${h0},src/sub`], { env });
	const glTree = execFileSync("git", ["-C", root, "write-tree"], { env, encoding: "utf8" }).trim();
	const gl = await integ.replayCandidate({ ticketKey: "T", baseHead: h0, snapshotTree: glTree, targetHead: h0, owns: ["*"] });
	assert.equal(!gl.ok && gl.code, "unsupported_mode");
	assert.deepEqual(!gl.ok && gl.paths, ["src/sub"]);

	const badBase = await integ.replayCandidate({ ticketKey: "T", baseHead: "--output=/tmp/x", snapshotTree: sideTree, targetHead: h0, owns: ["*"] });
	assert.equal(badBase.ok, false);
	const badTree = await integ.replayCandidate({ ticketKey: "T", baseHead: h0, snapshotTree: "deadbeef", targetHead: h0, owns: ["*"] });
	assert.equal(badTree.ok, false);
});

test("replayCandidate verifies H1 still holds H0 source entries and applies deletions", async () => {
	const root = makeRepo({ "README.md": "r\n", "src/a.ts": "a\n", "src/del.ts": "d\n" });
	const integ = new GitRefIntegrator({ repoRoot: root });
	const h0 = g(root, "rev-parse", "HEAD");
	const wt = addWorktree(root, "wt-del", "ticket/del", h0);
	fs.rmSync(path.join(wt, "src/del.ts"));
	write(wt, "src/added.ts", "new\n");
	const snap = await integ.snapshotWorktreeTree(wt);
	const h1 = commitOnto(root, h0, { "README.md": "r2\n" });
	const rep = await integ.replayCandidate({ ticketKey: "T", baseHead: h0, snapshotTree: snap, targetHead: h1, owns: ["src/"] });
	assert.ok(rep.ok, JSON.stringify(rep));
	const names = g(root, "ls-tree", "-r", "--name-only", rep.candidateTree).split("\n").sort();
	assert.deepEqual(names, ["README.md", "src/a.ts", "src/added.ts"]);
	assert.equal(g(root, "show", `${rep.candidateTree}:README.md`), "r2");
});

// --- checked-out targets, land ------------------------------------------------------

test("publishCandidate refuses a checked-out target ref and always releases the lease", async () => {
	const root = makeRepo();
	const leases = new FakeLeases();
	const intentsDir = path.join(path.dirname(root), "intents");
	const integ = new GitRefIntegrator({ repoRoot: root, leases, intentsDir });
	const h0 = g(root, "rev-parse", "HEAD");
	const snapTree = g(root, "rev-parse", `${commitOnto(root, h0, { "src/a.ts": "a2\n" })}^{tree}`);
	const rep = await integ.replayCandidate({ ticketKey: "T-co", baseHead: h0, snapshotTree: snapTree, targetHead: h0, owns: ["src/"] });
	assert.ok(rep.ok);

	const res = await integ.publishCandidate({ ...rep.intent, targetRef: "refs/heads/main" });
	assert.equal(!res.ok && res.code, "target_checked_out");
	assert.equal(g(root, "rev-parse", "main"), h0);
	assert.equal(leases.held.size, 0);
	assert.deepEqual(leases.log, ["acquire:publish", "release:publish"]);

	addWorktree(root, "wt-linked", "linked");
	const res2 = await integ.publishCandidate({ ...rep.intent, targetRef: "linked" });
	assert.equal(!res2.ok && res2.code, "target_checked_out");
	assert.equal(leases.held.size, 0);

	const bad = await integ.publishCandidate({ ...rep.intent, targetRef: "refs/tags/x" });
	assert.equal(!bad.ok && bad.code, "invalid_ref");

	// A held lease fails closed.
	const blocker = leases.acquire("publish");
	g(root, "update-ref", "refs/heads/factory/t", h0);
	const busy = await integ.publishCandidate({ ...rep.intent, targetRef: "factory/t" });
	assert.equal(!busy.ok && busy.code, "lease_busy");
	assert.equal(g(root, "rev-parse", "refs/heads/factory/t"), h0);
	blocker.release();

	// Wrong parent is refused.
	const wrong = await integ.publishCandidate({ ticketKey: "T-co", expectedOld: commitOnto(root, h0, { z: "z\n" }), candidate: rep.intent.candidate, targetRef: "factory/t" });
	assert.equal(!wrong.ok && wrong.code, "parent_mismatch");
	assert.equal(g(root, "rev-parse", "refs/heads/factory/t"), h0);
});

test("landFlow fast-forwards a non-checked-out ref, a clean checked-out branch, and refuses dirty or foreign checkouts", async () => {
	const root = makeRepo({ "README.md": "r\n", "src/a.ts": "a\n" });
	const leases = new FakeLeases();
	const integ = new GitRefIntegrator({ repoRoot: root, leases });
	const h0 = g(root, "rev-parse", "HEAD");
	const f1 = commitOnto(root, h0, { "src/a.ts": "a2\n" });
	const f2 = commitOnto(root, f1, { "src/b.ts": "b\n" });
	g(root, "update-ref", "refs/heads/factory/flow", f2);

	// Non-checked-out target: update-ref CAS.
	g(root, "update-ref", "refs/heads/release", h0);
	const r0 = await integ.landFlow({ flowId: "flow-1", flowRef: "factory/flow", flowHead: f2, targetRef: "release", expectedOld: h0 });
	assert.deepEqual(r0, { ok: true, commit: f2, changedPaths: ["src/a.ts", "src/b.ts"] });
	assert.equal(g(root, "rev-parse", "refs/heads/release"), f2);
	assert.match(g(root, "reflog", "-1", "--format=%gs", "refs/heads/release"), /pi-factory: land flow-1/);

	// Dirty checked-out main is refused.
	write(root, "scratch.txt", "dirty\n");
	const dirty = await integ.landFlow({ flowId: "flow-1", flowRef: "refs/heads/factory/flow", flowHead: f2, targetRef: "refs/heads/main", expectedOld: h0 });
	assert.equal(!dirty.ok && dirty.code, "dirty_checkout");
	assert.equal(g(root, "rev-parse", "main"), h0);
	assert.equal(fs.readFileSync(path.join(root, "scratch.txt"), "utf8"), "dirty\n");
	fs.rmSync(path.join(root, "scratch.txt"));

	// Wrong pins.
	const stale = await integ.landFlow({ flowId: "flow-1", flowRef: "factory/flow", flowHead: f1, targetRef: "main", expectedOld: h0 });
	assert.equal(!stale.ok && stale.code, "flow_head_mismatch");
	const moved = await integ.landFlow({ flowId: "flow-1", flowRef: "factory/flow", flowHead: f2, targetRef: "main", expectedOld: f1 });
	assert.equal(!moved.ok && moved.code, "cas_mismatch");
	assert.equal(g(root, "rev-parse", "main"), h0);

	// Non-fast-forward.
	const diverged = commitOnto(root, h0, { "other.ts": "o\n" });
	g(root, "update-ref", "refs/heads/factory/div", diverged);
	g(root, "update-ref", "refs/heads/release2", f1);
	const nff = await integ.landFlow({ flowId: "flow-2", flowRef: "factory/div", flowHead: diverged, targetRef: "release2", expectedOld: f1 });
	assert.equal(!nff.ok && nff.code, "non_fast_forward");
	assert.equal(g(root, "rev-parse", "refs/heads/release2"), f1);

	// Clean checked-out main fast-forwards via merge --ff-only.
	const ok = await integ.landFlow({ flowId: "flow-1", flowRef: "factory/flow", flowHead: f2, targetRef: "main", expectedOld: h0 });
	assert.deepEqual(ok, { ok: true, commit: f2, changedPaths: ["src/a.ts", "src/b.ts"] });
	assert.equal(g(root, "rev-parse", "HEAD"), f2);
	assert.equal(fs.readFileSync(path.join(root, "src/b.ts"), "utf8"), "b\n");
	assert.equal(g(root, "status", "--porcelain"), "");

	// Target checked out in a different linked worktree.
	const wt = addWorktree(root, "wt-target", "elsewhere", h0);
	const away = await integ.landFlow({ flowId: "flow-3", flowRef: "factory/flow", flowHead: f2, targetRef: "elsewhere", expectedOld: h0 });
	assert.equal(!away.ok && away.code, "target_checked_out_elsewhere");
	assert.equal(g(wt, "rev-parse", "HEAD"), h0);
	assert.equal(leases.held.size, 0);
	assert.ok(leases.log.length > 0 && leases.log.filter((l) => l.startsWith("acquire")).length === leases.log.filter((l) => l.startsWith("release")).length);
});

// --- CAS race & crash recovery -------------------------------------------------------

test("CAS race H1 -> H2 fails closed with cas_mismatch; crash recovery returns alreadyPublished", async () => {
	const root = makeRepo({ "README.md": "r\n", "src/a.ts": "a\n", "docs/x.md": "x\n" });
	const leases = new FakeLeases();
	const intentsDir = path.join(path.dirname(root), "intents");
	const integ = new GitRefIntegrator({ repoRoot: root, leases, intentsDir });
	const ensured = await integ.ensureTargetRef("factory/race");
	assert.ok(ensured.ok);
	const targetRef = ensured.targetRef;
	const h1 = ensured.head;

	const snapTree = g(root, "rev-parse", `${commitOnto(root, h1, { "src/a.ts": "a2\n" })}^{tree}`);
	const rep = await integ.replayCandidate({ ticketKey: "E1-03", baseHead: h1, snapshotTree: snapTree, targetHead: h1, owns: ["src/"] });
	assert.ok(rep.ok);

	// Another publisher moves H1 -> H2 while we re-verify.
	const h2 = commitOnto(root, h1, { "docs/x.md": "x2\n" });
	g(root, "update-ref", targetRef, h2, h1);
	const raced = await integ.publishCandidate({ ...rep.intent, targetRef });
	assert.equal(raced.ok, false);
	assert.equal(!raced.ok && raced.code, "cas_mismatch");
	assert.equal(g(root, "rev-parse", targetRef), h2, "target untouched");
	const intentFile = integ.intentPath("E1-03")!;
	assert.ok(fs.existsSync(intentFile), "intent preserved for reconciliation");
	assert.deepEqual(
		(({ ticketKey, expectedOld, candidate, targetRef: t }) => ({ ticketKey, expectedOld, candidate, targetRef: t }))(JSON.parse(fs.readFileSync(intentFile, "utf8"))),
		{ ...rep.intent, targetRef },
	);
	g(root, "cat-file", "-e", rep.intent.candidate); // candidate object preserved
	assert.equal(leases.held.size, 0);

	// Retry: replay onto H2 and publish.
	const rep2 = await integ.replayCandidate({ ticketKey: "E1-03", baseHead: h1, snapshotTree: snapTree, targetHead: h2, owns: ["src/"] });
	assert.ok(rep2.ok, JSON.stringify(rep2));
	const pub = await integ.publishCandidate({ ...rep2.intent, targetRef });
	assert.deepEqual(pub, { ok: true, commit: rep2.intent.candidate, alreadyPublished: false });
	assert.equal(fs.existsSync(intentFile), false);

	// Crash after update-ref but before intent cleanup / store update: replaying the same publish is idempotent.
	fs.mkdirSync(intentsDir, { recursive: true });
	fs.writeFileSync(intentFile, JSON.stringify({ ...rep2.intent, targetRef }));
	const again = await integ.publishCandidate({ ...rep2.intent, targetRef });
	assert.deepEqual(again, { ok: true, commit: rep2.intent.candidate, alreadyPublished: true });
	assert.equal(fs.existsSync(intentFile), false);

	// Still idempotent after later commits land on top of C.
	const h3 = commitOnto(root, rep2.intent.candidate, { "docs/y.md": "y\n" });
	g(root, "update-ref", targetRef, h3, rep2.intent.candidate);
	const later = await integ.publishCandidate({ ...rep2.intent, targetRef });
	assert.deepEqual(later, { ok: true, commit: rep2.intent.candidate, alreadyPublished: true });
	assert.equal(g(root, "rev-parse", targetRef), h3);
	assert.equal(leases.held.size, 0);
});
