/**
 * pi-factory — Slice 3 `parallel_lanes` (Pattern 2: disjoint lanes).
 *
 *  - `validateDisjointLanes`: freeze-time structural validation + an exact product-automaton proof that no two
 *    lanes' `Owns:` languages intersect (`L(A) ∩ L(B) = ∅`) AND that no path owned by one lane is a directory
 *    ancestor of a path owned by another (git blob-vs-tree collision: `p ∈ L(A)`, `p/q ∈ L(B)`), returning a
 *    concrete witness path on violation.
 *  - Staging helpers used by the engine after all lanes verify: per-lane tree deltas, runtime delta collision
 *    re-check, combined tree construction via a throwaway index, materialisation into the staging worktree,
 *    and the optional combined commit (only union-changed paths are staged; ignored files never are).
 *
 * The automaton over-approximates each pattern the same way (or more broadly than) the runtime Owns gate
 * (`context.ts#matchesOwns`) interprets it, so a disjointness proof here is sound for the gate.
 */

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { LaneSpec } from "./types.ts";
import { type DeltaEntry, parseDiffTreeZ, validateDeltaPath } from "./worktree.ts";

export const MIN_LANES = 2;
export const MAX_LANES = 8;
export const LANE_ID_RE = /^[A-Za-z0-9._-]+$/;
export const RESERVED_LANE_IDS: readonly string[] = ["staging", "build"];

// --- Owns pattern normalisation ----------------------------------------------------------

export class LaneConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "LaneConfigError";
	}
}

// biome-ignore lint: control-char detection is the point
const CONTROL_RE = /[\x00-\x1f\x7f-\x9f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/;

/** Strip leading `./` and `/`, reject empty / control chars / backslashes / `..` segments. Throws LaneConfigError. */
export function normalizeOwnsPattern(raw: string): string {
	if (typeof raw !== "string") throw new LaneConfigError(`Owns pattern must be a string: ${JSON.stringify(raw)}`);
	if (CONTROL_RE.test(raw)) throw new LaneConfigError(`Owns pattern contains control characters: ${JSON.stringify(raw)}`);
	let p = raw.trim();
	for (;;) {
		if (p.startsWith("./")) p = p.slice(2);
		else if (p.startsWith("/")) p = p.slice(1);
		else break;
	}
	if (!p || p === ".") throw new LaneConfigError(`empty Owns pattern: ${JSON.stringify(raw)}`);
	if (p.includes("\\")) throw new LaneConfigError(`Owns pattern must use POSIX separators: ${JSON.stringify(raw)}`);
	const segs = p.split("/");
	for (let i = 0; i < segs.length; i++) {
		const s = segs[i]!;
		if (s === "..") throw new LaneConfigError(`Owns pattern must not contain '..' segments: ${JSON.stringify(raw)}`);
		if (s === "." ) throw new LaneConfigError(`Owns pattern must not contain '.' segments: ${JSON.stringify(raw)}`);
		if (s === "" && i !== segs.length - 1) throw new LaneConfigError(`Owns pattern has an empty segment: ${JSON.stringify(raw)}`);
	}
	return p;
}

// --- NFA compilation -----------------------------------------------------------------------

type Tok = { k: "lit"; c: string } | { k: "q" } | { k: "star" } | { k: "dstar" };
type Seq = Tok[];

/** Max `**` + `/` groups expanded per pattern (2^k alternatives). */
const MAX_DSTAR_SLASH = 6;

/**
 * Character model: UTF-16 CODE UNITS, exactly like the runtime Owns gate (`globToRegExp` builds a non-unicode
 * RegExp, so `?`/`*` consume code units and `rel === p` compares code units). Never iterate by code point here.
 */
export function codeUnits(s: string): string[] {
	const out: string[] = [];
	for (let i = 0; i < s.length; i++) out.push(s[i]!);
	return out;
}

function lits(s: string): Tok[] {
	return codeUnits(s).map((c) => ({ k: "lit", c }) as Tok);
}

/**
 * Compile a normalized pattern into alternatives of token sequences:
 *  - `*` / `**` alone → everything; `dir/` → `dir` ∪ `dir/**`; exact `p` (no glob) → `p` ∪ `p/**` (as the gate);
 *  - glob: `*` → `[^/]*`, `?` → `[^/]`, `**` followed by `/` → `(?:.*\/)?`, other `**` → `.*`.
 */
export function compileOwns(pattern: string): Seq[] {
	if (pattern === "*" || pattern === "**") return [[{ k: "dstar" }]];
	if (pattern.endsWith("/")) {
		const base = pattern.slice(0, -1);
		return [...compileGlob(base), ...compileGlob(base).map((s) => [...s, { k: "lit", c: "/" } as Tok, { k: "dstar" } as Tok])];
	}
	if (!/[*?]/.test(pattern)) return [lits(pattern), [...lits(pattern), { k: "lit", c: "/" }, { k: "dstar" }]];
	return compileGlob(pattern);
}

function compileGlob(glob: string): Seq[] {
	let alts: Seq[] = [[]];
	let groups = 0;
	for (let i = 0; i < glob.length; i++) {
		const c = glob[i]!;
		if (c === "*") {
			if (glob[i + 1] === "*") {
				i++;
				if (glob[i + 1] === "/") {
					i++;
					if (++groups > MAX_DSTAR_SLASH) throw new LaneConfigError(`Owns pattern has too many '**/' groups: ${JSON.stringify(glob)}`);
					// (?:.*/)?  → either nothing, or any chars followed by '/'.
					alts = alts.flatMap((a) => [a, [...a, { k: "dstar" } as Tok, { k: "lit", c: "/" } as Tok]]);
				} else {
					alts = alts.map((a) => [...a, { k: "dstar" }]);
				}
			} else {
				alts = alts.map((a) => [...a, { k: "star" }]);
			}
		} else if (c === "?") {
			alts = alts.map((a) => [...a, { k: "q" }]);
		} else {
			alts = alts.map((a) => [...a, { k: "lit", c }]);
		}
	}
	return alts;
}

/** NFA over (alternative, position) states. `"T"` marks the "ancestor tail" mode used by the prefix check. */
class Nfa {
	readonly alts: Seq[];
	constructor(alts: Seq[]) {
		this.alts = alts;
	}

	/** Epsilon closure: star/dstar may match zero characters. */
	closure(states: Iterable<string>): Set<string> {
		const out = new Set<string>();
		const stack = [...states];
		while (stack.length) {
			const s = stack.pop()!;
			if (out.has(s)) continue;
			out.add(s);
			if (s === "T") continue;
			const [a, p] = s.split(":").map(Number) as [number, number];
			const t = this.alts[a]![p];
			if (t && (t.k === "star" || t.k === "dstar")) stack.push(`${a}:${p + 1}`);
		}
		return out;
	}

	start(): Set<string> {
		return this.closure(this.alts.map((_, i) => `${i}:0`));
	}

	accepts(set: Set<string>): boolean {
		for (const s of set) {
			if (s === "T") continue;
			const [a, p] = s.split(":").map(Number) as [number, number];
			if (p === this.alts[a]!.length) return true;
		}
		return false;
	}

	step(set: Set<string>, ch: string, withTail: boolean): Set<string> {
		const next: string[] = [];
		for (const s of set) {
			if (s === "T") {
				next.push("T");
				continue;
			}
			const [a, p] = s.split(":").map(Number) as [number, number];
			const t = this.alts[a]![p];
			if (!t) continue;
			if (t.k === "lit" && t.c === ch) next.push(`${a}:${p + 1}`);
			else if (t.k === "q" && ch !== "/") next.push(`${a}:${p + 1}`);
			else if (t.k === "star" && ch !== "/") next.push(`${a}:${p}`);
			else if (t.k === "dstar") next.push(`${a}:${p}`);
		}
		// Ancestor mode: once the consumed prefix is itself an accepted path, '/' + any continuation is a descendant.
		if (withTail && ch === "/" && this.accepts(set)) next.push("T");
		return this.closure(next);
	}
}

function alphabetFor(a: Seq[], b: Seq[]): string[] {
	const set = new Set<string>(["/"]);
	for (const seq of [...a, ...b]) for (const t of seq) if (t.k === "lit") set.add(t.c);
	// One representative UTF-16 code unit for "any other non-'/' character" (globs treat all of them identically).
	const cands = "xqzw_0123456789abcdefghijklmnopuvyQWERTYUIOPASDFGHJKLZXCVBNM-~";
	for (let i = 0; i < cands.length; i++) {
		const cand = cands[i]!;
		if (!set.has(cand)) {
			set.add(cand);
			break;
		}
	}
	return [...set];
}

function key(set: Set<string>): string {
	return [...set].sort().join(",");
}

/**
 * Shortest witness accepted by the product of `a` and `b`, where every witness is a VALID repo path
 * (non-empty, no leading/trailing '/', no empty segments).
 *  - `mode: "overlap"`: p ∈ L(a) ∩ L(b).
 *  - `mode: "ancestor"`: p ∈ L(b) and p = q/r with q ∈ L(a) (a owns a directory ancestor of b's path).
 */
export function productWitness(a: Seq[], b: Seq[], mode: "overlap" | "ancestor"): string | undefined {
	const A = new Nfa(a);
	const B = new Nfa(b);
	const sigma = alphabetFor(a, b);
	const tail = mode === "ancestor";
	type Node = { sa: Set<string>; sb: Set<string>; v: 0 | 1; w: string };
	const startA = A.start();
	const startB = B.start();
	const queue: Node[] = [{ sa: startA, sb: startB, v: 0, w: "" }];
	const seen = new Set<string>([`${key(startA)}|${key(startB)}|0`]);
	const MAX_NODES = 200_000;
	let head = 0;
	while (head < queue.length) {
		const n = queue[head++]!;
		for (const ch of sigma) {
			// validity DFA: v=0 at start/after '/', v=1 inside a segment.
			if (ch === "/" && n.v === 0) continue;
			const v: 0 | 1 = ch === "/" ? 0 : 1;
			const sa = A.step(n.sa, ch, tail);
			const sb = B.step(n.sb, ch, false);
			if (sa.size === 0 || sb.size === 0) continue;
			const w = n.w + ch;
			if (v === 1 && B.accepts(sb) && (tail ? sa.has("T") : A.accepts(sa))) return w;
			const k = `${key(sa)}|${key(sb)}|${v}`;
			if (seen.has(k)) continue;
			seen.add(k);
			if (seen.size > MAX_NODES) throw new LaneConfigError("Owns disjointness proof exceeded its state budget; simplify the patterns");
			queue.push({ sa, sb, v, w });
		}
	}
	return undefined;
}

// --- lane validation -----------------------------------------------------------------------

export interface LaneOverlap {
	laneA: string;
	patternA: string;
	laneB: string;
	patternB: string;
	kind: "overlap" | "ancestor";
	witness: string;
	/** For `ancestor`: the ancestor path owned by laneA. */
	ancestor?: string;
}

export type LaneValidation =
	| { ok: true; lanes: LaneSpec[] }
	| { ok: false; kind: "invalid"; message: string }
	| { ok: false; kind: "overlap"; message: string; overlap: LaneOverlap; lanes: LaneSpec[] };

/** Structural validation only (throws LaneConfigError); returns lanes with normalized Owns. */
export function normalizeLanes(lanes: unknown): LaneSpec[] {
	if (!Array.isArray(lanes)) throw new LaneConfigError("parallel_lanes requires a `lanes` array");
	if (lanes.length < MIN_LANES || lanes.length > MAX_LANES) {
		throw new LaneConfigError(`parallel_lanes requires ${MIN_LANES}..${MAX_LANES} lanes (got ${lanes.length})`);
	}
	const seen = new Set<string>();
	return lanes.map((raw, i) => {
		if (typeof raw !== "object" || raw === null) throw new LaneConfigError(`lane #${i + 1} is not an object`);
		const l = raw as Partial<LaneSpec>;
		const id = typeof l.id === "string" ? l.id : "";
		if (!LANE_ID_RE.test(id) || id === "." || id === ".." || id.length > 64) throw new LaneConfigError(`lane #${i + 1} has an invalid id ${JSON.stringify(l.id)} (must match ${LANE_ID_RE})`);
		if (RESERVED_LANE_IDS.includes(id.toLowerCase())) throw new LaneConfigError(`lane id ${JSON.stringify(id)} is reserved`);
		const folded = id.toLowerCase();
		if (seen.has(folded)) throw new LaneConfigError(`duplicate lane id ${JSON.stringify(id)}`);
		seen.add(folded);
		if (typeof l.task !== "string" || !l.task.trim()) throw new LaneConfigError(`lane ${id} has an empty task`);
		if (!Array.isArray(l.owns) || l.owns.length === 0) throw new LaneConfigError(`lane ${id} must declare a non-empty owns list`);
		const owns = l.owns.map((p) => normalizeOwnsPattern(p));
		for (const field of ["builderModel", "checkCommand"] as const) {
			const v = l[field];
			if (v !== undefined && (typeof v !== "string" || CONTROL_RE.test(v))) throw new LaneConfigError(`lane ${id} has an invalid ${field}`);
		}
		if (l.lenses !== undefined && (!Array.isArray(l.lenses) || l.lenses.some((x) => typeof x !== "string" || CONTROL_RE.test(x)))) {
			throw new LaneConfigError(`lane ${id} has invalid lenses`);
		}
		const out: LaneSpec = { id, task: l.task, owns };
		if (l.builderModel) out.builderModel = l.builderModel;
		if (l.checkCommand) out.checkCommand = l.checkCommand;
		if (l.lenses && l.lenses.length) out.lenses = [...l.lenses];
		return out;
	});
}

/** First overlap / blob-vs-tree collision between two lanes' Owns, or undefined when provably disjoint. */
export function findLaneOverlap(a: LaneSpec, b: LaneSpec): LaneOverlap | undefined {
	for (const pa of a.owns) {
		const ca = compileOwns(pa);
		for (const pb of b.owns) {
			const cb = compileOwns(pb);
			const w = productWitness(ca, cb, "overlap");
			if (w !== undefined) return { laneA: a.id, patternA: pa, laneB: b.id, patternB: pb, kind: "overlap", witness: w };
			const wab = productWitness(ca, cb, "ancestor");
			if (wab !== undefined) return { laneA: a.id, patternA: pa, laneB: b.id, patternB: pb, kind: "ancestor", witness: wab, ancestor: ancestorOf(ca, wab) };
			const wba = productWitness(cb, ca, "ancestor");
			if (wba !== undefined) return { laneA: b.id, patternA: pb, laneB: a.id, patternB: pa, kind: "ancestor", witness: wba, ancestor: ancestorOf(cb, wba) };
		}
	}
	return undefined;
}

function ancestorOf(owner: Seq[], witness: string): string | undefined {
	const nfa = new Nfa(owner);
	const segs = witness.split("/");
	for (let i = 1; i < segs.length; i++) {
		const prefix = segs.slice(0, i).join("/");
		let st = nfa.start();
		for (const ch of codeUnits(prefix)) st = nfa.step(st, ch, false);
		if (nfa.accepts(st)) return prefix;
	}
	return undefined;
}

export function describeOverlap(o: LaneOverlap): string {
	if (o.kind === "overlap") {
		return `lanes ${o.laneA} (${o.patternA}) and ${o.laneB} (${o.patternB}) both own ${JSON.stringify(o.witness)}`;
	}
	return `blob-vs-tree collision: lane ${o.laneA} (${o.patternA}) owns ${JSON.stringify(o.ancestor ?? "?")}, a directory ancestor of ${JSON.stringify(o.witness)} owned by lane ${o.laneB} (${o.patternB})`;
}

/** Full freeze-time validation: structure, then pairwise exact disjointness. Never throws. */
export function validateDisjointLanes(lanes: unknown): LaneValidation {
	let norm: LaneSpec[];
	try {
		norm = normalizeLanes(lanes);
	} catch (err) {
		return { ok: false, kind: "invalid", message: (err as Error).message };
	}
	try {
		for (let i = 0; i < norm.length; i++) {
			for (let j = i + 1; j < norm.length; j++) {
				const o = findLaneOverlap(norm[i]!, norm[j]!);
				if (o) return { ok: false, kind: "overlap", message: `Owns overlap: ${describeOverlap(o)}`, overlap: o, lanes: norm };
			}
		}
	} catch (err) {
		return { ok: false, kind: "invalid", message: (err as Error).message };
	}
	return { ok: true, lanes: norm };
}

// --- runtime delta collision re-check -------------------------------------------------------

export interface LaneDelta {
	laneId: string;
	entries: DeltaEntry[];
}

export interface DeltaCollision {
	laneA: string;
	laneB: string;
	pathA: string;
	pathB: string;
	kind: "same_path" | "ancestor";
}

/** Exact runtime check over the verified lane deltas: no shared path and no path that is a directory prefix of another lane's path. */
export function findDeltaCollision(deltas: LaneDelta[]): DeltaCollision | undefined {
	const owner = new Map<string, string>();
	for (const d of deltas) {
		for (const e of d.entries) {
			const prev = owner.get(e.path);
			if (prev !== undefined && prev !== d.laneId) return { laneA: prev, laneB: d.laneId, pathA: e.path, pathB: e.path, kind: "same_path" };
			owner.set(e.path, d.laneId);
		}
	}
	for (const [p, lane] of owner) {
		const segs = p.split("/");
		for (let i = 1; i < segs.length; i++) {
			const anc = segs.slice(0, i).join("/");
			const other = owner.get(anc);
			if (other !== undefined && other !== lane) return { laneA: other, laneB: lane, pathA: anc, pathB: p, kind: "ancestor" };
		}
	}
	return undefined;
}

// --- git helpers (staging) --------------------------------------------------------------------

const GIT_SAFE = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];
const SCRUBBED_GIT_ENV = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_PREFIX"];

interface GitBuf {
	code: number;
	stdout: string;
	stderr: string;
	raw: Buffer;
}

function gitBuf(cwd: string, args: string[], env?: NodeJS.ProcessEnv, input?: string): Promise<GitBuf> {
	const base: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
	for (const k of SCRUBBED_GIT_ENV) delete base[k];
	return new Promise((resolve) => {
		const child = execFile(
			"git",
			["-C", cwd, ...GIT_SAFE, ...args],
			{ encoding: "buffer", maxBuffer: 256 * 1024 * 1024, timeout: 120_000, env: { ...base, ...env } },
			(err, stdout, stderr) => {
				const code = err ? (typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 1) : 0;
				const raw = Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout ?? ""));
				resolve({ code, stdout: raw.toString("utf8"), stderr: Buffer.isBuffer(stderr) ? stderr.toString("utf8") : String(stderr ?? ""), raw });
			},
		);
		if (input !== undefined) child.stdin?.end(input);
		else child.stdin?.end();
	});
}

async function mustGit(cwd: string, args: string[], what: string, env?: NodeJS.ProcessEnv, input?: string): Promise<GitBuf> {
	const r = await gitBuf(cwd, args, env, input);
	if (r.code !== 0) throw new Error(`${what} failed (git ${args.join(" ")}): ${r.stderr.trim() || `exit ${r.code}`}`);
	return r;
}

/** Exact tree delta `fromTree → toTree` (validated paths). */
export async function laneTreeDelta(repoRoot: string, fromTree: string, toTree: string): Promise<DeltaEntry[]> {
	if (fromTree === toTree) return [];
	const r = await mustGit(repoRoot, ["diff-tree", "-r", "--no-renames", "-z", fromTree, toTree], "lane diff-tree");
	const entries = parseDiffTreeZ(r.stdout);
	for (const e of entries) validateDeltaPath(e.path);
	return entries;
}

async function withTmpIndex<T>(tmpDir: string, fn: (env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
	fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
	const idx = path.join(tmpDir, `lanes-${process.pid}-${randomBytes(4).toString("hex")}.index`);
	try {
		return await fn({ GIT_INDEX_FILE: idx });
	} finally {
		for (const f of [idx, `${idx}.lock`]) fs.rmSync(f, { force: true });
	}
}

const NULL_MODE = "000000";
const NULL_SHA_RE = /^0+$/;

/** Apply `entries` onto `baseTree` in a throwaway index and return the resulting tree id. */
export async function applyEntriesToTree(repoRoot: string, baseTree: string, entries: DeltaEntry[], tmpDir: string): Promise<string> {
	return withTmpIndex(tmpDir, async (env) => {
		await mustGit(repoRoot, ["read-tree", baseTree], "staging read-tree", env);
		if (entries.length > 0) {
			const lines = entries
				.map((e) => (e.dstMode === NULL_MODE || NULL_SHA_RE.test(e.dstSha) ? `0 ${"0".repeat(e.dstSha.length || 40)}\t${e.path}` : `${e.dstMode} ${e.dstSha}\t${e.path}`))
				.join("\0");
			await mustGit(repoRoot, ["update-index", "-z", "--index-info"], "staging update-index", env, `${lines}\0`);
		}
		return (await mustGit(repoRoot, ["write-tree"], "staging write-tree", env)).stdout.trim();
	});
}

function insideRoot(root: string, abs: string): boolean {
	const rel = path.relative(root, abs);
	return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function assertRealParents(root: string, rel: string): void {
	const segs = rel.split("/");
	let cur = root;
	for (let i = 0; i < segs.length - 1; i++) {
		cur = path.join(cur, segs[i]!);
		let st: fs.Stats | null = null;
		try {
			st = fs.lstatSync(cur);
		} catch {
			return;
		}
		if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`staging path ${rel} traverses non-directory ${segs.slice(0, i + 1).join("/")}`);
	}
}

/**
 * Materialise lane deltas into the staging worktree's files (bytes from git objects, smudged via each lane's
 * worktree attributes). Only delta paths are touched; deletes first, then writes.
 */
export async function materializeDeltas(stagingRoot: string, deltas: Array<{ filterCwd: string; entries: DeltaEntry[] }>): Promise<void> {
	const all = deltas.flatMap((d) => d.entries.map((e) => ({ e, filterCwd: d.filterCwd })));
	for (const { e } of all) {
		if (e.dstMode !== NULL_MODE) continue;
		assertRealParents(stagingRoot, e.path);
		const abs = path.join(stagingRoot, e.path);
		if (!insideRoot(stagingRoot, abs)) throw new Error(`staging delete escapes root: ${e.path}`);
		fs.rmSync(abs, { force: true });
		// prune now-empty parents
		let dir = path.dirname(abs);
		while (dir !== stagingRoot && insideRoot(stagingRoot, dir)) {
			try {
				fs.rmdirSync(dir);
			} catch {
				break;
			}
			dir = path.dirname(dir);
		}
	}
	for (const { e, filterCwd } of all) {
		if (e.dstMode === NULL_MODE) continue;
		if (e.dstMode !== "100644" && e.dstMode !== "100755" && e.dstMode !== "120000") {
			throw new Error(`unsupported git tree entry mode ${e.dstMode} at ${e.path}`);
		}
		const abs = path.join(stagingRoot, e.path);
		if (!insideRoot(stagingRoot, abs)) throw new Error(`staging write escapes root: ${e.path}`);
		assertRealParents(stagingRoot, e.path);
		// A file the lane replaced with a directory (or vice versa) must be removed first.
		const segs = e.path.split("/");
		for (let i = 1; i < segs.length; i++) {
			const anc = path.join(stagingRoot, ...segs.slice(0, i));
			try {
				const st = fs.lstatSync(anc);
				if (!st.isDirectory()) fs.rmSync(anc, { force: true });
			} catch {
				break;
			}
		}
		fs.mkdirSync(path.dirname(abs), { recursive: true });
		try {
			const st = fs.lstatSync(abs);
			if (st.isDirectory()) fs.rmSync(abs, { recursive: true, force: true });
			else fs.rmSync(abs, { force: true });
		} catch {
			// absent
		}
		if (e.dstMode === "120000") {
			const target = (await mustGit(filterCwd, ["cat-file", "blob", e.dstSha], "cat-file blob")).raw.toString("utf8");
			fs.symlinkSync(target, abs);
		} else {
			const bytes = (await mustGit(filterCwd, ["cat-file", "--filters", `--path=${e.path}`, e.dstSha], "cat-file --filters")).raw;
			fs.writeFileSync(abs, bytes, { mode: e.dstMode === "100755" ? 0o755 : 0o644 });
			fs.chmodSync(abs, e.dstMode === "100755" ? 0o755 : 0o644);
		}
	}
}

/**
 * Combined commit on the staging worktree: tree = `baseHead^{tree}` + ONLY the union-changed paths taken from
 * the verified staging tree (via a throwaway index — untracked/ignored files are never staged). Advances the
 * staging branch from `baseHead` and syncs the staging index to the new commit. Returns the commit id.
 */
export async function commitStagingTree(
	stagingRoot: string,
	expectedBranch: string,
	baseHead: string,
	verifiedStagingTree: string,
	unionPaths: string[],
	message: string,
	tmpDir: string,
): Promise<string> {
	const sym = await gitBuf(stagingRoot, ["symbolic-ref", "-q", "HEAD"]);
	const expectedRef = `refs/heads/${expectedBranch}`;
	const actualRef = sym.code === 0 ? sym.stdout.trim() : "";
	if (actualRef !== expectedRef) {
		throw new Error(`staging symbolic ref was redirected to ${actualRef || "detached HEAD"} (expected ${expectedRef})`);
	}
	const baseTree = (await mustGit(stagingRoot, ["rev-parse", "--verify", `${baseHead}^{tree}`], "baseHead tree")).stdout.trim();
	const entries: DeltaEntry[] = [];
	if (unionPaths.length > 0) {
		const ls = await mustGit(stagingRoot, ["ls-tree", "-r", "-z", "--full-tree", verifiedStagingTree, "--", ...unionPaths.map((p) => `:(literal)${p}`)], "ls-tree staging");
		const present = new Map<string, { mode: string; sha: string }>();
		for (const rec of ls.stdout.split("\0").filter(Boolean)) {
			const m = /^(\d{6}) \w+ ([0-9a-f]+)\t(.*)$/s.exec(rec);
			if (m) present.set(m[3]!, { mode: m[1]!, sha: m[2]! });
		}
		for (const p of unionPaths) {
			const hit = present.get(p);
			entries.push(hit ? { srcMode: "", dstMode: hit.mode, srcSha: "", dstSha: hit.sha, status: "M", path: p } : { srcMode: "", dstMode: NULL_MODE, srcSha: "", dstSha: "0".repeat(baseHead.length), status: "D", path: p });
		}
	}
	const tree = await applyEntriesToTree(stagingRoot, baseTree, entries, tmpDir);
	const ident = await gitBuf(stagingRoot, ["config", "user.name"]);
	const email = await gitBuf(stagingRoot, ["config", "user.email"]);
	const env: NodeJS.ProcessEnv = {};
	if (ident.code !== 0 || !ident.stdout.trim()) {
		env.GIT_AUTHOR_NAME = process.env.GIT_AUTHOR_NAME || "pi-factory";
		env.GIT_COMMITTER_NAME = process.env.GIT_COMMITTER_NAME || "pi-factory";
	}
	if (email.code !== 0 || !email.stdout.trim()) {
		env.GIT_AUTHOR_EMAIL = process.env.GIT_AUTHOR_EMAIL || "pi-factory@localhost";
		env.GIT_COMMITTER_EMAIL = process.env.GIT_COMMITTER_EMAIL || "pi-factory@localhost";
	}
	const commit = (await mustGit(stagingRoot, ["commit-tree", tree, "-p", baseHead, "-F", "-"], "commit-tree", env, message)).stdout.trim();
	await mustGit(stagingRoot, ["update-ref", "-m", "pi-factory: staging combined commit", expectedRef, commit, baseHead], "update-ref staging");
	await mustGit(stagingRoot, ["read-tree", commit], "staging read-tree <commit>");
	await gitBuf(stagingRoot, ["update-index", "-q", "--refresh"]);
	return commit;
}

/** Union of lane Owns patterns (deduplicated, normalized). */
export function unionOwns(lanes: LaneSpec[]): string[] {
	return [...new Set(lanes.flatMap((l) => l.owns))];
}
