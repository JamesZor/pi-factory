/**
 * pi-factory CLI — strictly read-only run inspector.
 *
 * Invariants:
 * - NEVER imports or constructs `FactoryEngine` or `RunStore`.
 * - NEVER creates directories or modifies files under `runsRoot` or `cwd`.
 * - Zero Pi SDK / typebox imports.
 * - Works in both git repositories and non-git directories.
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import { isValidRunId, repoSlug, runsRoot } from "../store.ts";
import { probeWorktreeSupport } from "../worktree.ts";
import { readRepoLease } from "./lease.ts";
import {
	CliError,
	EXIT_CODE,
	type InspectFinding,
	type InspectLaneSummary,
	type InspectResult,
	type InspectSeatSummary,
} from "./types.ts";

const execFileAsync = promisify(execFile);

export interface InspectRunOptions {
	cwd: string;
	runId?: string;
	runsRoot?: string;
	isPidAlive?: (pid: number) => boolean;
}

async function resolveGitTopLevel(cwd: string): Promise<string | undefined> {
	try {
		const { stdout } = await execFileAsync(
			"git",
			["--no-optional-locks", "-c", "core.fsmonitor=false", "rev-parse", "--show-toplevel"],
			{ cwd, timeout: 5000 },
		);
		const raw = stdout.trim();
		if (!raw) return undefined;
		try {
			return fs.realpathSync(raw);
		} catch {
			return path.resolve(raw);
		}
	} catch {
		return undefined;
	}
}

/**
 * Resolve `repoRoot` for inspection using `probeWorktreeSupport(cwd)`.
 * Preserves Git-root resolution for unborn/sparse repos and falls back cleanly
 * to `path.resolve(cwd)` in non-git directories.
 */
export async function resolveInspectRoot(cwd: string): Promise<{ cwd: string; repoRoot: string; isGit: boolean }> {
	const resolvedCwd = path.resolve(cwd);
	const probe = await probeWorktreeSupport(resolvedCwd);
	if (probe.ok) {
		return { cwd: resolvedCwd, repoRoot: probe.repoRoot, isGit: true };
	}
	if (probe.reason === "unborn" || probe.reason === "sparse") {
		const topLevel = await resolveGitTopLevel(resolvedCwd);
		if (topLevel) {
			return { cwd: resolvedCwd, repoRoot: topLevel, isGit: true };
		}
	}
	return { cwd: resolvedCwd, repoRoot: resolvedCwd, isGit: false };
}

function isExistingFile(filePath: string): boolean {
	try {
		return fs.statSync(filePath).isFile();
	} catch {
		return false;
	}
}

function isPathInside(base: string, target: string): boolean {
	const rel = path.relative(base, target);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

const MAX_SYMLINK_HOPS = 40;

function canonicalizePath(p: string, hops = 0): string | undefined {
	if (hops > MAX_SYMLINK_HOPS) return undefined;
	const abs = path.resolve(p);
	try {
		return fs.realpathSync(abs);
	} catch {
		// Distinguish dangling symlinks from genuinely missing ordinary subdirectories.
		try {
			const st = fs.lstatSync(abs);
			if (st.isSymbolicLink()) {
				const target = fs.readlinkSync(abs);
				const resolvedTarget = path.resolve(path.dirname(abs), target);
				return canonicalizePath(resolvedTarget, hops + 1);
			}
			// Exists as a non-symlink yet realpath failed (e.g. permission error): fail closed.
			return undefined;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code !== "ENOENT" && code !== "ENOTDIR") {
				return undefined;
			}
		}
		const parent = path.dirname(abs);
		if (parent === abs) return abs;
		const canonicalParent = canonicalizePath(parent, hops);
		if (canonicalParent === undefined) return undefined;
		return path.join(canonicalParent, path.basename(abs));
	}
}

function isCanonicalInside(base: string, target: string): boolean {
	const canonicalBase = canonicalizePath(base);
	const canonicalTarget = canonicalizePath(target);
	if (canonicalBase === undefined || canonicalTarget === undefined) return false;
	return isPathInside(canonicalBase, canonicalTarget);
}

function isInsideRepoDir(repoDir: string, candidate: string): boolean {
	const base = canonicalizePath(repoDir);
	const resolved = canonicalizePath(candidate);
	if (base === undefined || resolved === undefined) return false;
	return resolved.startsWith(`${base}${path.sep}`);
}

function findLatestRunInRepoDir(repoDir: string): { runId: string; runDir: string } | undefined {
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(repoDir, { withFileTypes: true });
	} catch {
		return undefined;
	}
	const candidates = entries
		.filter((e) => e.isDirectory() && isValidRunId(e.name))
		.map((e) => e.name)
		.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));

	for (const name of candidates) {
		const runDir = path.join(repoDir, name);
		if (!isInsideRepoDir(repoDir, runDir)) continue;
		if (isExistingFile(path.join(runDir, "state.json"))) {
			return { runId: name, runDir };
		}
	}
	return undefined;
}

function mapFindings(raw: unknown): InspectFinding[] {
	if (!Array.isArray(raw)) return [];
	const out: InspectFinding[] = [];
	for (const item of raw) {
		if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
		const rec = item as Record<string, unknown>;
		if (typeof rec.severity !== "string" || typeof rec.title !== "string") continue;
		const finding: InspectFinding = {
			severity: rec.severity,
			title: rec.title,
		};
		if (typeof rec.file === "string" && rec.file.length > 0) finding.file = rec.file;
		if (typeof rec.detail === "string" && rec.detail.length > 0) finding.detail = rec.detail;
		if (typeof rec.lens === "string" && rec.lens.length > 0) finding.lens = rec.lens;
		out.push(finding);
	}
	return out;
}

function mapSeats(raw: unknown): InspectSeatSummary[] {
	if (!Array.isArray(raw)) return [];
	const out: InspectSeatSummary[] = [];
	for (const item of raw) {
		if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
		const rec = item as Record<string, unknown>;
		const seat: InspectSeatSummary = {
			id: typeof rec.id === "string" ? rec.id : "",
			label: typeof rec.label === "string" ? rec.label : "",
			model: typeof rec.model === "string" ? rec.model : "",
			status: typeof rec.status === "string" ? rec.status : "",
			epistemic: typeof rec.epistemic === "string" ? rec.epistemic : "",
			activity: typeof rec.activity === "string" ? rec.activity : "",
		};
		if (typeof rec.turn === "number") seat.turn = rec.turn;
		if (typeof rec.toolName === "string" && rec.toolName.length > 0) seat.toolName = rec.toolName;
		out.push(seat);
	}
	return out;
}

function mapLanes(raw: unknown): InspectLaneSummary[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const out: InspectLaneSummary[] = [];
	for (const item of raw) {
		if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
		const rec = item as Record<string, unknown>;
		const lane: InspectLaneSummary = {
			id: typeof rec.id === "string" ? rec.id : "",
			status: typeof rec.status === "string" ? rec.status : "",
			phase: typeof rec.phase === "string" ? rec.phase : "",
			round: typeof rec.round === "number" ? rec.round : 0,
			openFindings: mapFindings(rec.openFindings),
		};
		if (typeof rec.verdict === "string") lane.verdict = rec.verdict;
		if (typeof rec.needsYouReason === "string") lane.needsYouReason = rec.needsYouReason;
		if (typeof rec.worktreePath === "string") lane.worktreePath = rec.worktreePath;
		if (typeof rec.worktreeBranch === "string") lane.worktreeBranch = rec.worktreeBranch;
		if (Array.isArray(rec.owns)) {
			lane.owns = rec.owns.filter((p): p is string => typeof p === "string");
		}
		if (Array.isArray(rec.changedPaths)) {
			lane.changedPaths = rec.changedPaths.filter((p): p is string => typeof p === "string");
		}
		out.push(lane);
	}
	return out;
}

/**
 * Inspect a recorded run's `state.json` strictly read-only.
 * Never creates directories or files under `runsRoot` or `cwd`.
 */
export async function inspectRun(opts: InspectRunOptions): Promise<InspectResult> {
	if (opts.runId !== undefined) {
		if (typeof opts.runId !== "string" || !isValidRunId(opts.runId)) {
			throw new CliError(
				EXIT_CODE.USAGE,
				"INVALID_RUN_ID",
				`Invalid runId: ${JSON.stringify(opts.runId)}`,
				"runId must match /^[A-Za-z0-9._-]+$/ (max 128 chars, not '.' or '..')",
			);
		}
	}

	const { cwd, repoRoot } = await resolveInspectRoot(opts.cwd);
	const root = opts.runsRoot ?? runsRoot();

	const primarySlug = repoSlug(repoRoot);
	const primaryRepoDir = path.join(root, primarySlug);
	const candidates: Array<{ rootPath: string; slug: string; repoDir: string }> = [
		{ rootPath: repoRoot, slug: primarySlug, repoDir: primaryRepoDir },
	];

	if (cwd !== repoRoot) {
		const cwdSlug = repoSlug(cwd);
		if (cwdSlug !== primarySlug) {
			candidates.push({ rootPath: cwd, slug: cwdSlug, repoDir: path.join(root, cwdSlug) });
		}
	}

	let matched: { rootPath: string; slug: string; runId: string; runDir: string } | undefined;

	if (opts.runId !== undefined) {
		for (const cand of candidates) {
			const runDir = path.join(cand.repoDir, opts.runId);
			if (!isInsideRepoDir(cand.repoDir, runDir)) continue;
			if (isExistingFile(path.join(runDir, "state.json"))) {
				matched = { rootPath: cand.rootPath, slug: cand.slug, runId: opts.runId, runDir };
				break;
			}
		}
		if (!matched) {
			throw new CliError(
				EXIT_CODE.NOT_FOUND,
				"RUN_NOT_FOUND",
				`Run ${opts.runId} not found`,
				`searched=${candidates.map((c) => c.repoDir).join(", ")}`,
			);
		}
	} else {
		for (const cand of candidates) {
			const latest = findLatestRunInRepoDir(cand.repoDir);
			if (latest) {
				matched = { rootPath: cand.rootPath, slug: cand.slug, runId: latest.runId, runDir: latest.runDir };
				break;
			}
		}
		if (!matched) {
			throw new CliError(
				EXIT_CODE.NOT_FOUND,
				"RUN_NOT_FOUND",
				`No runs found for ${repoRoot}`,
				`searched=${candidates.map((c) => c.repoDir).join(", ")}`,
			);
		}
	}

	const statePath = path.join(matched.runDir, "state.json");
	let parsedState: unknown;
	try {
		parsedState = JSON.parse(fs.readFileSync(statePath, "utf8"));
	} catch (err) {
		throw new CliError(
			EXIT_CODE.ERROR,
			"INVALID_RUN_STATE",
			`Corrupt or unreadable state.json for run ${matched.runId}`,
			`${statePath}: ${(err as Error)?.message ?? String(err)}`,
		);
	}

	if (typeof parsedState !== "object" || parsedState === null || Array.isArray(parsedState)) {
		throw new CliError(EXIT_CODE.ERROR, "INVALID_RUN_STATE", `Invalid state.json structure for run ${matched.runId}`, statePath);
	}
	const state = parsedState as Record<string, unknown>;

	if (state.runId !== matched.runId) {
		throw new CliError(
			EXIT_CODE.ERROR,
			"INVALID_RUN_STATE",
			`state.json runId mismatch: expected ${matched.runId}, got ${String(state.runId)}`,
			statePath,
		);
	}

	if (typeof state.repoSlug === "string" && state.repoSlug.length > 0 && state.repoSlug !== matched.slug) {
		throw new CliError(
			EXIT_CODE.ERROR,
			"INVALID_RUN_STATE",
			`state.json repoSlug mismatch: expected ${matched.slug}, got ${state.repoSlug}`,
			statePath,
		);
	}

	if (typeof state.cwd !== "string" || state.cwd.trim().length === 0 || !path.isAbsolute(state.cwd)) {
		throw new CliError(
			EXIT_CODE.ERROR,
			"INVALID_RUN_STATE",
			`state.json has missing or invalid cwd for run ${matched.runId}`,
			statePath,
		);
	}
	if (!isCanonicalInside(matched.rootPath, state.cwd)) {
		throw new CliError(
			EXIT_CODE.ERROR,
			"INVALID_RUN_STATE",
			`state.json cwd mismatch: ${state.cwd} is outside ${matched.rootPath}`,
			statePath,
		);
	}

	if (
		typeof state.mode !== "string" ||
		typeof state.status !== "string" ||
		typeof state.phase !== "string" ||
		typeof state.round !== "number"
	) {
		throw new CliError(
			EXIT_CODE.ERROR,
			"INVALID_RUN_STATE",
			`state.json missing required fields for run ${matched.runId}`,
			statePath,
		);
	}

	const councilReportCandidate = path.join(matched.runDir, "council-report.md");
	const councilReportPath = isExistingFile(councilReportCandidate) ? councilReportCandidate : undefined;

	const leaseInfo = readRepoLease(matched.rootPath, { runsRoot: root, isPidAlive: opts.isPidAlive });
	const lanes = mapLanes(state.laneStates);

	const result: InspectResult = {
		version: 1,
		cwd,
		repoRoot,
		runId: matched.runId,
		runDir: matched.runDir,
		mode: state.mode,
		status: state.status,
		phase: state.phase,
		round: state.round,
		openFindings: mapFindings(state.openFindings),
		seats: mapSeats(state.seats),
	};

	if (typeof state.needsYouReason === "string") result.needsYouReason = state.needsYouReason;
	if (typeof state.message === "string") result.message = state.message;
	if (councilReportPath !== undefined) result.councilReportPath = councilReportPath;
	if (typeof state.worktreePath === "string") result.worktreePath = state.worktreePath;
	if (typeof state.worktreeBranch === "string") result.worktreeBranch = state.worktreeBranch;
	if (Array.isArray(state.changedPaths)) {
		result.changedPaths = state.changedPaths.filter((p): p is string => typeof p === "string");
	}
	if (lanes !== undefined) result.lanes = lanes;
	if (leaseInfo.stale && leaseInfo.lease) result.staleLease = leaseInfo.lease;

	return result;
}
