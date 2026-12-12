/**
 * pi-factory — `<1s` JIT structural recon.
 *
 * Deterministic, read-only, pure-Node: a handful of `--no-optional-locks` git queries (branch, short HEAD,
 * dirty/untracked paths, recent diff paths) plus a line-based signature scanner (TS/JS exports, Python
 * def/class, Go/Rust fn/struct) over ≤12 candidate files. No language grammars, no subprocess per file.
 *
 * Safety: candidates are resolved with `realpath` and must stay inside the repository root (so symlinks —
 * file or parent-directory — that escape the repo are never opened), `node_modules`/`.git` are skipped,
 * files are opened with `O_NOFOLLOW`, re-checked with `fstat` (regular file, ≤256 KB) and NUL-sniffed for
 * binaries. Containment is then re-verified ON THE OPENED HANDLE before a single byte is read (Linux:
 * `/proc/self/fd/<fd>`; everywhere: a post-open `realpath` whose dev/ino must equal the handle's `fstat`),
 * so a concurrent parent-directory swap between the path check and `open` can never leak an outside file.
 * The resulting context card is capped to `maxLines` (default 40) and 3500 chars; formatting is linear.
 */

import fs from "node:fs";
import path from "node:path";

import { git, parsePorcelainZ } from "./context.ts";
import { sanitizeLine } from "./sanitize.ts";
import type { ReconResult, ReconSignature, ReconSkip } from "./types.ts";

export interface StructuralReconOptions {
	cwd: string;
	/** Explicit files to outline (relative to `cwd` or absolute); overrides dirty/changed inference. */
	targetPaths?: string[];
	/** Context card line cap (default 40). */
	maxLines?: number;
	/** Overall time budget in ms (default 1000). */
	timeoutMs?: number;
}

export const RECON_MAX_FILES = 12;
export const RECON_MAX_FILE_BYTES = 256 * 1024;
export const RECON_MAX_CARD_CHARS = 3500;
export const RECON_DEFAULT_MAX_LINES = 40;
const FALLBACK_DIRS = ["extensions", "src", "lib"];
const SKIP_SEGMENTS = new Set(["node_modules", ".git"]);
const SOURCE_EXT = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".rs"]);
const BINARY_EXT = new Set([
	".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".pdf", ".zip", ".gz", ".tgz", ".xz", ".bz2", ".7z",
	".tar", ".jar", ".class", ".o", ".a", ".so", ".dylib", ".dll", ".exe", ".bin", ".wasm", ".woff", ".woff2",
	".ttf", ".otf", ".mp3", ".mp4", ".mov", ".wav", ".flac", ".ogg", ".sqlite", ".db", ".parquet", ".node",
]);
const MAX_LINE_CHARS = 160;
/** Per-file signature cap (bounds memory/formatting for pathological files). */
export const RECON_MAX_SIGNATURES_PER_FILE = 500;

/**
 * Test-only seam: called after the pathname containment check and immediately before `open`, so tests can
 * reproduce a concurrent parent-directory swap deterministically. Never set in production.
 */
export const reconTestHooks: { beforeOpen?: (absPath: string) => void | Promise<void> } = {};

function clean(s: string): string {
	return sanitizeLine(s);
}

function clip(s: string, n = MAX_LINE_CHARS): string {
	return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

/** True when `child` (absolute, normalised) equals or lies under `root`. */
export function isInside(root: string, child: string): boolean {
	const rel = path.relative(root, child);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function hasSkippedSegment(rel: string): boolean {
	return rel.split(/[\\/]+/).some((seg) => SKIP_SEGMENTS.has(seg));
}

// --- signature scanner -------------------------------------------------------------------

interface Rule {
	re: RegExp;
	kind: (m: RegExpExecArray) => string;
	name: (m: RegExpExecArray) => string;
}

const TS_RULES: Rule[] = [
	{
		re: /^\s*export\s+(?:declare\s+)?(default\s+)?(?:async\s+)?(abstract\s+class|class|function\*?|interface|type|const|let|var|enum|namespace)\s*([A-Za-z_$][\w$]*)?/,
		kind: (m) => `export ${m[1] ? "default " : ""}${m[2].replace(/\s+/g, " ")}`,
		name: (m) => m[3] ?? "(default)",
	},
	{ re: /^(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/, kind: () => "function", name: (m) => m[1] },
	{ re: /^(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, kind: () => "class", name: (m) => m[1] },
];
const PY_RULES: Rule[] = [
	{ re: /^( {0,4})(?:async\s+)?def\s+([A-Za-z_]\w*)/, kind: (m) => (m[1] ? "method" : "def"), name: (m) => m[2] },
	{ re: /^class\s+([A-Za-z_]\w*)/, kind: () => "class", name: (m) => m[1] },
];
const GO_RULES: Rule[] = [
	{ re: /^func\s+(\([^)]*\)\s*)?([A-Za-z_]\w*)/, kind: (m) => (m[1] ? "method" : "func"), name: (m) => m[2] },
	{ re: /^type\s+([A-Za-z_]\w*)\s+(struct|interface)\b/, kind: (m) => m[2], name: (m) => m[1] },
];
const RS_RULES: Rule[] = [
	{ re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_]\w*)/, kind: () => "fn", name: (m) => m[1] },
	{ re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(struct|enum|trait)\s+([A-Za-z_]\w*)/, kind: (m) => m[1], name: (m) => m[2] },
];

function rulesFor(file: string): Rule[] {
	const ext = path.extname(file).toLowerCase();
	if (ext === ".py") return PY_RULES;
	if (ext === ".go") return GO_RULES;
	if (ext === ".rs") return RS_RULES;
	return TS_RULES;
}

/** Pure, deterministic signature extraction with 1-indexed line numbers. */
export function extractSignatures(file: string, text: string): ReconSignature[] {
	const rules = rulesFor(file);
	const out: ReconSignature[] = [];
	const lines = text.split(/\r\n|\n|\r/);
	for (let i = 0; i < lines.length && out.length < RECON_MAX_SIGNATURES_PER_FILE; i++) {
		const line = lines[i];
		for (const rule of rules) {
			const m = rule.re.exec(line);
			if (!m) continue;
			out.push({ file, line: i + 1, kind: rule.kind(m), name: rule.name(m), text: clip(clean(line), 120) });
			break;
		}
	}
	return out;
}

// --- candidate collection ----------------------------------------------------------------

interface Ctx {
	root: string;
	realRoot: string;
	deadline: number;
	skipped: ReconSkip[];
}

function remaining(c: { deadline: number }): number {
	return Math.max(0, c.deadline - Date.now());
}

async function gitq(c: Ctx, args: string[]): Promise<{ code: number; stdout: string }> {
	const ms = remaining(c);
	if (ms < 20) return { code: 1, stdout: "" };
	return git(c.root, args, { timeoutMs: ms });
}

/** Walk the fallback directories shallow-first, never following symlinked directories. */
async function fallbackCandidates(c: Ctx): Promise<string[]> {
	const out: string[] = [];
	const queue: Array<{ rel: string; depth: number }> = FALLBACK_DIRS.map((d) => ({ rel: d, depth: 0 }));
	while (queue.length && out.length < RECON_MAX_FILES * 2 && remaining(c) > 0) {
		const { rel, depth } = queue.shift() as { rel: string; depth: number };
		let ents: fs.Dirent[];
		try {
			const st = await fs.promises.lstat(path.join(c.root, rel));
			if (!st.isDirectory()) continue; // a symlinked fallback dir is never descended
			ents = await fs.promises.readdir(path.join(c.root, rel), { withFileTypes: true });
		} catch {
			continue;
		}
		ents.sort((a, b) => a.name.localeCompare(b.name));
		for (const e of ents) {
			const childRel = `${rel}/${e.name}`;
			if (SKIP_SEGMENTS.has(e.name)) continue;
			if (e.isDirectory()) {
				if (depth < 3) queue.push({ rel: childRel, depth: depth + 1 });
			} else if ((e.isFile() || e.isSymbolicLink()) && SOURCE_EXT.has(path.extname(e.name).toLowerCase())) {
				out.push(childRel);
			}
		}
	}
	return out;
}

/** Safely read a candidate: containment (realpath), no escapes, regular file ≤256 KB, not binary. */
async function readCandidate(c: Ctx, rel: string): Promise<string | undefined> {
	const skip = (reason: string): undefined => {
		c.skipped.push({ path: rel, reason });
		return undefined;
	};
	if (hasSkippedSegment(rel)) return skip("ignored-dir");
	const abs = path.resolve(c.root, rel);
	if (!isInside(c.root, abs)) return skip("outside-root");
	if (BINARY_EXT.has(path.extname(rel).toLowerCase())) return skip("binary");
	let real: string;
	try {
		await fs.promises.lstat(abs);
		real = await fs.promises.realpath(abs);
	} catch {
		return skip("missing");
	}
	if (!isInside(c.realRoot, real)) return skip("symlink-escape");
	if (hasSkippedSegment(path.relative(c.realRoot, real))) return skip("ignored-dir");
	let fh: fs.promises.FileHandle | undefined;
	try {
		await reconTestHooks.beforeOpen?.(real);
		fh = await fs.promises.open(real, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
		const st = await fh.stat();
		if (!(await handleInsideRoot(c, fh, st, real))) return skip("symlink-escape");
		if (!st.isFile()) return skip("not-a-file");
		if (st.size > RECON_MAX_FILE_BYTES) return skip("too-large");
		const buf = Buffer.alloc(st.size);
		let off = 0;
		while (off < st.size) {
			const { bytesRead } = await fh.read(buf, off, st.size - off, off);
			if (bytesRead === 0) break;
			off += bytesRead;
		}
		const data = buf.subarray(0, off);
		if (data.subarray(0, 8192).includes(0)) return skip("binary");
		return data.toString("utf8");
	} catch {
		return skip("unreadable");
	} finally {
		await fh?.close().catch(() => {});
	}
}

/**
 * Containment of the OPENED handle (not the pathname). Both checks must pass:
 *  1. Linux: `/proc/self/fd/<fd>` names the file the kernel actually opened; it must lie inside the root.
 *  2. Portable: a post-open `realpath(path)` must lie inside the root AND identify the same inode (dev/ino)
 *     as the handle's `fstat`. If a parent was swapped to point outside, either the resolved path is outside
 *     or (after a swap back) it names a different inode than the one we hold.
 */
async function handleInsideRoot(c: Ctx, fh: fs.promises.FileHandle, st: fs.Stats, openedPath: string): Promise<boolean> {
	try {
		const viaProc = await fs.promises.readlink(`/proc/self/fd/${fh.fd}`);
		if (path.isAbsolute(viaProc)) {
			if (!isInside(c.realRoot, viaProc)) return false;
			if (hasSkippedSegment(path.relative(c.realRoot, viaProc))) return false;
		}
	} catch {
		// no procfs (macOS, sandboxed): the portable check below is authoritative
	}
	try {
		const now = await fs.promises.realpath(openedPath);
		if (!isInside(c.realRoot, now)) return false;
		if (hasSkippedSegment(path.relative(c.realRoot, now))) return false;
		const st2 = await fs.promises.stat(now);
		return st2.dev === st.dev && st2.ino === st.ino;
	} catch {
		return false;
	}
}

// --- card formatting ---------------------------------------------------------------------

function listPaths(label: string, paths: string[], max = 6): string | undefined {
	if (paths.length === 0) return undefined;
	const shown = paths.slice(0, max).map((p) => clean(p));
	return clip(`${label}: ${shown.join(", ")}${paths.length > max ? ` (+${paths.length - max} more)` : ""}`);
}

/** Format the context card, hard-capped to `maxLines` lines and `RECON_MAX_CARD_CHARS` chars. */
export function formatReconCard(r: Omit<ReconResult, "contextCard">, maxLines = RECON_DEFAULT_MAX_LINES): string {
	const cap = Number.isFinite(maxLines) ? Math.max(1, Math.floor(maxLines)) : RECON_DEFAULT_MAX_LINES;
	const where = r.isGit ? `branch ${clean(r.branch ?? "?")} @ ${r.head}` : "not a git repository";
	const head = [clip(`JIT recon · ${where} · ${r.dirtyPaths.length} dirty · ${r.changedPaths.length} recent · ${r.durationMs}ms`)];
	const dirty = listPaths("Dirty", r.dirtyPaths);
	if (dirty) head.push(dirty);
	const recent = listPaths(`Recent (HEAD~1..HEAD${r.recentBase ? `, base ${r.recentBase.slice(0, 12)}` : ""})`, r.changedPaths);
	if (recent) head.push(recent);
	const body: string[] = [];
	if (r.signatures.length > 0) {
		body.push("Signatures (file · line · declaration):");
		// Fair-share the remaining line budget across files (exports first) so one large file cannot starve the rest.
		// Linear grouping (push into a per-file bucket; never copy the accumulated array).
		const byFile = new Map<string, ReconSignature[]>();
		for (const s of r.signatures) {
			const bucket = byFile.get(s.file);
			if (bucket) bucket.push(s);
			else byFile.set(s.file, [s]);
		}
		const files = [...byFile.entries()];
		// Round-robin: every file gets one row at a time until the budget (after headers) is spent.
		const slots = files.map(() => 0);
		let budget = Math.max(0, cap - head.length - 1 - files.length);
		for (let progressed = true; budget > 0 && progressed; ) {
			progressed = false;
			for (let i = 0; i < files.length && budget > 0; i++) {
				if (slots[i] < files[i][1].length) {
					slots[i]++;
					budget--;
					progressed = true;
				}
			}
		}
		for (let fi = 0; fi < files.length; fi++) {
			const [file, sigs] = files[fi];
			// A partially shown file spends its last slot on the "… +N more" marker.
			const show = slots[fi] < sigs.length ? Math.max(0, slots[fi] - 1) : slots[fi];
			const ranked = sigs
				.map((s, i) => ({ s, i, p: s.kind.startsWith("export") || s.kind.startsWith("pub") ? 0 : 1 }))
				.sort((a, b) => a.p - b.p || a.i - b.i)
				.slice(0, show)
				.sort((a, b) => a.i - b.i)
				.map((x) => x.s);
			const more = sigs.length - ranked.length;
			body.push(clip(`${clean(file)}${more > 0 ? ` (${sigs.length} signatures)` : ""}`));
			for (const s of ranked) body.push(clip(`  L${s.line} ${s.text}`));
			if (more > 0) body.push(`  … +${more} more`);
		}
	} else {
		body.push(r.files.length ? `Scanned ${r.files.length} file(s): no structural signatures found.` : "No candidate source files.");
	}
	// Single linear pass: take whole lines while both the line cap and the char cap hold, reserving room
	// for one truncation marker line.
	const lines = [...head, ...body];
	const MARKER_ROOM = 48;
	const out: string[] = [];
	let chars = 0;
	let i = 0;
	for (; i < lines.length; i++) {
		const add = lines[i].length + (out.length ? 1 : 0);
		const isLast = i === lines.length - 1;
		const lineRoom = isLast ? cap : cap - 1;
		const charRoom = isLast ? RECON_MAX_CARD_CHARS : RECON_MAX_CARD_CHARS - MARKER_ROOM;
		if (out.length + 1 > lineRoom || chars + add > charRoom) break;
		out.push(lines[i]);
		chars += add;
	}
	if (i < lines.length) {
		const marker = `… (+${lines.length - i} more line(s) truncated)`;
		if (out.length >= cap) out.pop();
		out.push(marker);
	}
	const text = out.join("\n");
	return text.length > RECON_MAX_CARD_CHARS ? text.slice(0, RECON_MAX_CARD_CHARS) : text;
}

// --- entry point -------------------------------------------------------------------------

export async function runStructuralRecon(opts: StructuralReconOptions): Promise<ReconResult> {
	const started = Date.now();
	const deadline = started + Math.max(50, opts.timeoutMs ?? 1000);
	const cwd = path.resolve(opts.cwd);
	let root = cwd;
	let isGit = false;
	const top = await git(cwd, ["rev-parse", "--show-toplevel"], { timeoutMs: Math.max(20, deadline - Date.now()) });
	if (top.code === 0 && top.stdout.trim()) {
		root = path.resolve(top.stdout.trim());
		isGit = true;
	}
	let realRoot = root;
	try {
		realRoot = await fs.promises.realpath(root);
	} catch {
		// keep root
	}
	const c: Ctx = { root, realRoot, deadline, skipped: [] };
	let branch: string | undefined;
	let head = isGit ? "UNBORN" : "";
	let dirtyPaths: string[] = [];
	let changedPaths: string[] = [];
	let recentBase: string | undefined;
	let recentHead: string | undefined;
	let error: string | undefined;

	if (isGit) {
		const [br, hd, st] = await Promise.all([
			gitq(c, ["symbolic-ref", "--short", "-q", "HEAD"]),
			gitq(c, ["rev-parse", "--short", "--verify", "-q", "HEAD"]),
			gitq(c, ["status", "--porcelain=v1", "-z", "-uall"]),
		]);
		branch = br.code === 0 && br.stdout.trim() ? br.stdout.trim() : "DETACHED";
		if (hd.code === 0 && hd.stdout.trim()) head = hd.stdout.trim();
		if (st.code === 0) {
			const seen = new Set<string>();
			for (const { path: p } of parsePorcelainZ(st.stdout)) {
				const rel = p.endsWith("/") ? p.slice(0, -1) : p;
				if (!seen.has(rel)) {
					seen.add(rel);
					dirtyPaths.push(rel);
				}
			}
		} else {
			error = "git status unavailable";
		}
		if (dirtyPaths.length === 0 && head !== "UNBORN") {
			const [prev, curHead] = await Promise.all([
				gitq(c, ["rev-parse", "--verify", "-q", "HEAD~1^{commit}"]),
				gitq(c, ["rev-parse", "--verify", "-q", "HEAD^{commit}"]),
			]);
			const base = prev.stdout.trim();
			const fullHead = curHead.stdout.trim();
			if (prev.code === 0 && curHead.code === 0 && /^[0-9a-f]{40,64}$/.test(base) && /^[0-9a-f]{40,64}$/.test(fullHead)) {
				// Pin the exact base..head commits so downstream review compares precisely what was shown.
				const d = await gitq(c, ["diff", "--name-only", "-z", "--no-renames", base, fullHead]);
				if (d.code === 0) {
					changedPaths = d.stdout.split("\0").filter(Boolean);
					recentBase = base;
					recentHead = fullHead;
				}
			}
		}
	}

	let candidates: string[];
	let explicit = false;
	if (opts.targetPaths && opts.targetPaths.length > 0) {
		explicit = true;
		candidates = opts.targetPaths.map((p) => path.relative(root, path.resolve(cwd, p)) || ".");
	} else {
		const changed = [...dirtyPaths, ...changedPaths].filter((p) => SOURCE_EXT.has(path.extname(p).toLowerCase()));
		candidates = changed.length > 0 ? changed : await fallbackCandidates(c);
	}
	candidates = [...new Set(candidates.map((p) => p.split(path.sep).join("/")))];

	const files: string[] = [];
	const signatures: ReconSignature[] = [];
	for (const rel of candidates) {
		if (files.length >= RECON_MAX_FILES) break;
		if (remaining(c) <= 0) {
			c.skipped.push({ path: rel, reason: "time-budget" });
			continue;
		}
		if (!explicit && !SOURCE_EXT.has(path.extname(rel).toLowerCase())) continue;
		const text = await readCandidate(c, rel);
		if (text === undefined) continue;
		files.push(rel);
		signatures.push(...extractSignatures(rel, text));
	}

	const base = {
		isGit,
		root,
		branch,
		head,
		dirtyPaths,
		changedPaths,
		recentBase,
		recentHead,
		files,
		skipped: c.skipped,
		signatures,
		durationMs: Date.now() - started,
		error,
	};
	const contextCard = formatReconCard(base, opts.maxLines ?? RECON_DEFAULT_MAX_LINES);
	// durationMs covers the WHOLE call including formatting (the card shows the scan time).
	return { ...base, durationMs: Date.now() - started, contextCard };
}
