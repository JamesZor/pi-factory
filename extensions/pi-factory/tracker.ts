/**
 * pi-factory — Slice 3 opt-in repo work-tracker sync.
 *
 * Zero ceremony by default: when `packet.trackDir` is omitted/empty nothing is written inside the repository.
 * When supplied, `syncRepoTracker` (called only AFTER `FactoryEngine.run()` has settled into a terminal state —
 * never during a digest-guarded phase) confines `trackDir` lexically AND by realpath inside the repository root
 * and atomically writes `<trackDir>/STATE.md` (latest run snapshot) and `<trackDir>/DECISIONS.md` (append-only
 * run log, one entry per run id; re-syncing the same run replaces its entry).
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { sanitizeLine } from "./sanitize.ts";
import { writeFileAtomic } from "./store.ts";
import type { FactoryState, RunPacket, RunStatus } from "./types.ts";

export class TrackerPathError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "TrackerPathError";
	}
}

const TERMINAL: readonly RunStatus[] = ["verified", "needs_you", "failed", "aborted"];
// biome-ignore lint: control-char detection is the point
const CONTROL_RE = /[\x00-\x1f\x7f-\x9f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/;

function inside(root: string, child: string): boolean {
	const rel = path.relative(root, child);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** Repository top level (realpath) when `cwd` is in a git work tree, else `realpath(cwd)`. */
export function trackerBaseRoot(cwd: string): string {
	const real = fs.realpathSync(path.resolve(cwd));
	try {
		const env = { ...process.env };
		for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) delete env[k];
		const top = execFileSync("git", ["-C", real, "rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env, timeout: 10_000 }).trim();
		if (top) return fs.realpathSync(top);
	} catch {
		// not a git work tree
	}
	return real;
}

/**
 * Resolve and confine `trackDir`. Rejects control characters, empty values, `..` escapes, absolute paths outside
 * the base root, the base root itself, `.git` segments, and any existing ancestor (or the target) whose realpath
 * leaves the base root (symlink escapes). Returns the absolute (real-parented) target directory.
 */
export function resolveTrackDir(cwd: string, trackDir: string): string {
	if (typeof trackDir !== "string" || !trackDir.trim()) throw new TrackerPathError("trackDir is empty");
	if (CONTROL_RE.test(trackDir)) throw new TrackerPathError(`trackDir contains control characters: ${JSON.stringify(trackDir)}`);
	const baseRoot = trackerBaseRoot(cwd);
	const target = path.resolve(baseRoot, trackDir.trim());
	if (!inside(baseRoot, target) || target === baseRoot) throw new TrackerPathError(`trackDir ${JSON.stringify(trackDir)} must resolve strictly inside ${baseRoot}`);
	const rel = path.relative(baseRoot, target);
	if (rel.split(path.sep).some((s) => s.toLowerCase() === ".git")) throw new TrackerPathError(`trackDir must not live inside .git: ${JSON.stringify(trackDir)}`);
	// Walk every existing component. Symlinks are refused outright (dangling, into .git, onto the root, or out of
	// the repository alike), so the path that is validated is exactly the path that is written.
	let cur = baseRoot;
	for (const seg of rel.split(path.sep)) {
		cur = path.join(cur, seg);
		const shown = JSON.stringify(path.relative(baseRoot, cur));
		let st: fs.Stats;
		try {
			st = fs.lstatSync(cur);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") break; // remaining components are created as real dirs
			throw new TrackerPathError(`cannot inspect trackDir component ${shown}: ${(err as Error).message}`);
		}
		if (st.isSymbolicLink()) throw new TrackerPathError(`trackDir component ${shown} is a symlink; refusing to follow it`);
		if (!st.isDirectory()) throw new TrackerPathError(`trackDir component ${shown} is not a directory`);
		let real: string;
		try {
			real = fs.realpathSync(cur);
		} catch (err) {
			throw new TrackerPathError(`cannot resolve trackDir component ${shown}: ${(err as Error).message}`);
		}
		const realRel = path.relative(baseRoot, real);
		if (!inside(baseRoot, real) || real === baseRoot || realRel.split(path.sep).some((x) => x.toLowerCase() === ".git")) {
			throw new TrackerPathError(`trackDir component ${shown} resolves outside the repository working tree`);
		}
	}
	return target;
}

function mkdirConfined(baseRoot: string, target: string): void {
	const rel = path.relative(baseRoot, target);
	let cur = baseRoot;
	for (const seg of rel.split(path.sep)) {
		cur = path.join(cur, seg);
		try {
			fs.mkdirSync(cur, { mode: 0o755 });
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
		}
		const st = fs.lstatSync(cur);
		if (st.isSymbolicLink() || !st.isDirectory()) throw new TrackerPathError(`trackDir component ${JSON.stringify(path.relative(baseRoot, cur))} is not a real directory`);
	}
}

function md(s: string | undefined, max = 300): string {
	return sanitizeLine(s, max).replace(/([`*_|<>[\]])/g, "\\$1");
}

export function renderTrackerState(packet: RunPacket, state: FactoryState): string {
	const lines: string[] = [];
	lines.push("# pi-factory — latest run state", "");
	lines.push(`- **Run:** \`${md(state.runId, 80)}\``);
	lines.push(`- **Mode:** ${md(state.mode)}`);
	lines.push(`- **Status:** ${md(state.status.toUpperCase())}${state.verdict ? ` · ${md(state.verdict)}` : ""}`);
	if (state.needsYouReason) lines.push(`- **Reason:** ${md(state.needsYouReason)}${state.message ? ` — ${md(state.message.split("\n")[0])}` : ""}`);
	lines.push(`- **Rounds:** ${state.round}/${state.maxRepairs + 1}`);
	lines.push(`- **Started:** ${new Date(state.startedAt).toISOString()}${state.endedAt ? ` · **Ended:** ${new Date(state.endedAt).toISOString()}` : ""}`);
	lines.push(`- **Task:** ${md(packet.verbatimPrompt, 400)}`);
	if (state.laneStates?.length) {
		lines.push("", "## Lanes", "");
		for (const l of state.laneStates) {
			lines.push(`- \`${md(l.id, 64)}\` ${md(l.status)}${l.verdict ? ` · ${md(l.verdict)}` : ""} — owns ${l.owns.map((o) => md(o, 80)).join(", ")}${l.needsYouReason ? ` · ${md(l.needsYouReason)}` : ""}`);
		}
	}
	if (state.openFindings.length) {
		lines.push("", "## Open P0/P1 findings", "");
		for (const f of state.openFindings.slice(0, 30)) lines.push(`- [${f.severity}] ${f.file ? `${md(f.file, 120)} — ` : ""}${md(f.title)}${f.lens ? ` (${md(f.lens, 40)})` : ""}`);
	}
	if (state.notes.length) {
		lines.push("", "## Notes (non-blocking)", "");
		for (const f of state.notes.slice(0, 30)) lines.push(`- [${f.severity}] ${f.file ? `${md(f.file, 120)} — ` : ""}${md(f.title)}`);
	}
	if (state.council?.clashes.length) {
		lines.push("", "## Open architectural clashes", "");
		for (const c of state.council.clashes) lines.push(`- ${md(c.topic)}`);
	}
	if (state.changedPaths?.length) {
		lines.push("", "## Changed files", "");
		for (const p of state.changedPaths.slice(0, 100)) lines.push(`- \`${md(p, 200)}\``);
	}
	lines.push("");
	return lines.join("\n");
}

function escapeRegExp(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const ENTRY_RE = (runId: string) => new RegExp(`<!-- pi-factory:run:${escapeRegExp(runId)} -->[\\s\\S]*?<!-- /pi-factory:run -->\\n?`);

export function renderDecisionEntry(packet: RunPacket, state: FactoryState): string {
	const summary =
		state.mode === "council" && state.council
			? state.council.winner
				? `council winner Proposal ${md(state.council.winner.label, 4)} (${md(state.council.winner.seatLabel, 60)}); ${state.council.clashes.length} clash(es)`
				: `council: no winner; ${state.council.clashes.length} clash(es)`
			: `${md(state.status.toUpperCase())}${state.verdict ? ` · ${md(state.verdict)}` : ""}${state.needsYouReason ? ` · ${md(state.needsYouReason)}` : ""}`;
	return [
		`<!-- pi-factory:run:${state.runId} -->`,
		`## ${new Date(state.endedAt ?? state.startedAt).toISOString()} · ${md(state.mode)} · \`${md(state.runId, 80)}\``,
		"",
		`- **Task:** ${md(packet.verbatimPrompt, 300)}`,
		`- **Outcome:** ${summary}`,
		...(state.message && state.status !== "verified" ? [`- **Detail:** ${md(state.message.split("\n")[0])}`] : []),
		"<!-- /pi-factory:run -->",
		"",
	].join("\n");
}

export interface TrackerPreState {
	existed: boolean;
	sha256?: string;
	size?: number;
	mode?: number;
}

export interface TrackerOutput {
	/** Absolute path written. */
	path: string;
	/** sha256 (hex), size, mode, and exact bytes the tracker wrote, plus pre-write fingerprint. */
	sha256: string;
	size: number;
	mode: number;
	bytes: Buffer;
	pre: TrackerPreState;
}

export interface TrackerSyncResult {
	written: string[];
	outputs?: TrackerOutput[];
	skipped?: "no_track_dir" | "not_terminal";
}

function capturePreState(baseRoot: string, file: string): TrackerPreState {
	try {
		const st = fs.lstatSync(file);
		if (st.isSymbolicLink() || !st.isFile()) throw new TrackerPathError(`${path.relative(baseRoot, file)} is not a regular file`);
		const buf = fs.readFileSync(file);
		return {
			existed: true,
			sha256: createHash("sha256").update(buf).digest("hex"),
			size: st.size,
			mode: st.mode,
		};
	} catch (err) {
		if (err instanceof TrackerPathError) throw err;
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return { existed: false };
		throw new TrackerPathError(`cannot inspect ${path.relative(baseRoot, file)}: ${(err as Error).message}`);
	}
}

/**
 * Post-settlement tracker sync. No-op when `packet.trackDir` is omitted or empty; refuses (no write) when the run
 * is not in a terminal status. Throws TrackerPathError on confinement violations.
 */
export function syncRepoTracker(cwd: string, trackDir: string | undefined, packet: RunPacket, state: FactoryState): TrackerSyncResult {
	if (trackDir === undefined || trackDir === null || !String(trackDir).trim()) return { written: [], skipped: "no_track_dir" };
	if (!TERMINAL.includes(state.status)) return { written: [], skipped: "not_terminal" };
	const target = resolveTrackDir(cwd, trackDir);
	const baseRoot = trackerBaseRoot(cwd);
	try {
		mkdirConfined(baseRoot, target);
	} catch (err) {
		if (err instanceof TrackerPathError) throw err;
		throw new TrackerPathError(`cannot create trackDir: ${(err as Error).message}`);
	}
	// Re-verify after creation (a racing symlink swap must not redirect the write, onto baseRoot, or into .git).
	const realTarget = fs.realpathSync(target);
	const realRel = path.relative(baseRoot, realTarget);
	if (!inside(baseRoot, realTarget) || realTarget === baseRoot || realRel.split(path.sep).some((x) => x.toLowerCase() === ".git")) {
		throw new TrackerPathError(`trackDir escaped ${baseRoot}`);
	}
	const stateFile = path.join(target, "STATE.md");
	const decisionsFile = path.join(target, "DECISIONS.md");
	const preState = capturePreState(baseRoot, stateFile);
	const preDecisions = capturePreState(baseRoot, decisionsFile);
	const stateBody = renderTrackerState(packet, state);
	writeFileAtomic(stateFile, stateBody, 0o644);
	let prev = "";
	if (preDecisions.existed) {
		try {
			prev = fs.readFileSync(decisionsFile, "utf8");
		} catch {
			prev = "";
		}
	}
	const entry = renderDecisionEntry(packet, state);
	const re = ENTRY_RE(state.runId);
	// Function replacement avoids interpreting `$&` / `$'` / `$$` inside task or message strings.
	let next: string;
	if (re.test(prev)) next = prev.replace(re, () => entry);
	else next = `${prev || "# pi-factory — decisions log\n\n"}${prev && !prev.endsWith("\n") ? "\n" : ""}${entry}`;
	writeFileAtomic(decisionsFile, next, 0o644);
	const out = (file: string, body: string, pre: TrackerPreState): TrackerOutput => {
		const buf = Buffer.from(body, "utf8");
		const st = fs.lstatSync(file);
		return { path: file, sha256: createHash("sha256").update(buf).digest("hex"), size: buf.length, mode: st.mode, bytes: buf, pre };
	};
	return { written: [stateFile, decisionsFile], outputs: [out(stateFile, stateBody, preState), out(decisionsFile, next, preDecisions)] };
}
