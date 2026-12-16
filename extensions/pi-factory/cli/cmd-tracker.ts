/**
 * pi-factory CLI — V2 tracker command executors (`init`, `board`, `sprint`, `ticket`, `decision`) (E7-04).
 *
 * Invariants:
 * - Zero external runtime dependencies; never imports `@earendil-works/pi-*` or `typebox`.
 * - No TypeScript constructor parameter properties (Node v26 type-stripping compatible).
 * - Strict 78-column pure printable ASCII invariant on EVERY output line:
 *   `/^[\x20-\x7E]*$/` and `line.length <= ASCII_WIDTH` (78).
 * - Git root resolution matches `resolveInspectRoot` in `inspect.ts` (handles unborn/sparse repos).
 * - Never auto-creates `.factory/` on non-`init` commands (`EXIT_CODE.NOT_FOUND`).
 * - Symlink-safe, store-lease-serialized atomic refresh of `.factory/memory/{STATE,DECISIONS,FINDINGS}.md`.
 * - Sprint `close` sets terminal status `'completed'` (NEVER `'closed'`).
 * - Decisions are strictly `list` / `propose` (NEVER `settle` / `reject`).
 */

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import { FileLeaseManager, resolveGitCommonLocksDir } from "../v2/locks.ts";
import {
	renderDecisionsMarkdown,
	renderFindingsMarkdown,
	renderStateMarkdown,
} from "../v2/memory/render.ts";
import { eligibleReadyTickets } from "../v2/store/dag.ts";
import { GitHybridStore } from "../v2/store/git-hybrid.ts";
import type {
	DecisionRecord,
	ProjectSnapshot,
	SprintRecord,
	TicketRecord,
	TicketStatus,
	UpsertTicketInput,
} from "../v2/types.ts";
import { probeWorktreeSupport } from "../worktree.ts";
import { ASCII_WIDTH, sanitizeAscii, truncateAscii } from "./ascii.ts";
import {
	CliError,
	EXIT_CODE,
	type ExitCode,
	type ParsedTrackerCommand,
} from "./types.ts";

const execFileAsync = promisify(execFile);

export interface TrackerCommandOutput {
	exitCode: ExitCode;
	json: unknown;
	ascii: string;
}

export interface ExecuteTrackerDeps {
	now?: () => Date;
	/** Optional git top-level resolver override for unborn/sparse repos (primarily for tests). */
	resolveGitTopLevel?: (cwd: string) => Promise<string | undefined>;
	/** Optional override for descriptor anchor root (defaults to `/proc/self/fd` on Linux; `null` forces fail-closed refusal for tests). */
	fdBaseDir?: string | null;
	/** Optional hook invoked inside the store lease after snapshot rendering and before memory writes (primarily for tests). */
	onBeforeMemoryWrite?: () => void;
	/** Optional hook invoked immediately after pre-write directory identity checks to test kernel fd pinning under TOCTOU races (primarily for tests). */
	onAfterMemoryValidation?: () => void;
}

const TICKET_STATUS_ORDER: readonly TicketStatus[] = [
	"draft",
	"ready",
	"in_progress",
	"needs_you",
	"review",
	"done",
];

const MEMORY_FILES = ["STATE.md", "DECISIONS.md", "FINDINGS.md"] as const;

// --- Git root resolution (scrubbed env; fail-closed for unborn/sparse repos) ----------

const SCRUBBED_GIT_ENV = [
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_COMMON_DIR",
	"GIT_NAMESPACE",
	"GIT_PREFIX",
] as const;

function cleanGitEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
	for (const key of SCRUBBED_GIT_ENV) {
		delete env[key];
	}
	return env;
}

async function resolveGitTopLevel(cwd: string): Promise<string | undefined> {
	try {
		const { stdout } = await execFileAsync(
			"git",
			["-C", cwd, "--no-optional-locks", "-c", "core.fsmonitor=false", "rev-parse", "--show-toplevel"],
			{ cwd, timeout: 5000, env: cleanGitEnv() },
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

async function resolveTrackerRoot(
	cwd: string,
	deps?: Pick<ExecuteTrackerDeps, "resolveGitTopLevel">,
): Promise<{ cwd: string; repoRoot: string; isGit: boolean }> {
	const resolvedCwd = path.resolve(cwd);
	const probe = await probeWorktreeSupport(resolvedCwd);
	if (probe.ok) {
		return { cwd: resolvedCwd, repoRoot: probe.repoRoot, isGit: true };
	}
	if (probe.reason === "unborn" || probe.reason === "sparse") {
		const resolver = deps?.resolveGitTopLevel ?? resolveGitTopLevel;
		let topLevel: string | undefined;
		try {
			topLevel = await resolver(resolvedCwd);
		} catch (err) {
			const detail = err instanceof Error ? err.message : String(err);
			throw new CliError(
				EXIT_CODE.ERROR,
				"GIT_ROOT_RESOLUTION_FAILED",
				`Failed to resolve git repository root for ${resolvedCwd} (${probe.reason}): ${detail}`,
				probe.detail,
			);
		}
		if (!topLevel || topLevel.trim().length === 0) {
			throw new CliError(
				EXIT_CODE.ERROR,
				"GIT_ROOT_RESOLUTION_FAILED",
				`Failed to resolve git repository root for ${resolvedCwd} (${probe.reason}).`,
				probe.detail,
			);
		}
		return { cwd: resolvedCwd, repoRoot: topLevel, isGit: true };
	}
	return { cwd: resolvedCwd, repoRoot: resolvedCwd, isGit: false };
}

// --- Store error mapping --------------------------------------------------------------

const VALIDATION_ERROR_PATTERNS: readonly RegExp[] = [
	/^self_parent:/,
	/^missing_parent:/,
	/^self_blocker:/,
	/^missing_blocker:/,
	/^parent_cycle:/,
	/^blocked_by_cycle:/,
	/^execution_cycle:/,
	/^cycle:/,
	/^duplicate_key:/,
	/^invalid_op_payload:/,
	/^Invalid path ID:/,
	/^Invalid store path:/,
	/^Invalid ticket\b/i,
	/^Brief path is fixed for ticket\b/,
	/^Brief path already belongs to another ticket:/,
	/^Invalid brief path for\b/,
	/^Cannot transition rollup container\b/,
	/^Expected version 1 git-hybrid project config\b/,
];

function mapStoreError(err: unknown): never {
	if (err instanceof CliError) throw err;
	const message = err instanceof Error ? err.message : String(err);

	if (/^Revision conflict\b/i.test(message) || /^revision_conflict:/i.test(message)) {
		throw new CliError(EXIT_CODE.BUSY, "REVISION_CONFLICT", message);
	}
	if (/^Timed out acquiring lease\b/i.test(message)) {
		throw new CliError(EXIT_CODE.BUSY, "STORE_BUSY", message);
	}
	if (/^Unsafe store path:/i.test(message)) {
		throw new CliError(EXIT_CODE.REFUSED, "UNSAFE_STORE_PATH", message);
	}
	if (/^Only a human may settle a decision/i.test(message)) {
		throw new CliError(EXIT_CODE.REFUSED, "HUMAN_ONLY", message);
	}
	if (/^Unknown ticket:/i.test(message)) {
		throw new CliError(EXIT_CODE.NOT_FOUND, "TICKET_NOT_FOUND", message);
	}
	if (/^Unknown sprint:/i.test(message)) {
		throw new CliError(EXIT_CODE.NOT_FOUND, "SPRINT_NOT_FOUND", message);
	}
	if (/^Factory store is not initialized\b/i.test(message)) {
		throw new CliError(EXIT_CODE.NOT_FOUND, "TRACKER_NOT_INITIALIZED", message);
	}
	for (const re of VALIDATION_ERROR_PATTERNS) {
		if (re.test(message)) {
			throw new CliError(EXIT_CODE.USAGE, "INVALID_TRACKER_INPUT", message);
		}
	}

	throw new CliError(EXIT_CODE.ERROR, "TRACKER_ERROR", message);
}

// --- Symlink-safe, fd-pinned, lease-serialized memory projection refresh --------------

function resolveFdBaseDir(override?: string | null): string {
	const candidate =
		override !== undefined
			? override
			: process.platform === "linux"
				? "/proc/self/fd"
				: null;
	if (!candidate || !fs.existsSync(candidate)) {
		throw new CliError(
			EXIT_CODE.REFUSED,
			"UNSAFE_MEMORY_PATH",
			"Refused: descriptor-anchored directory operations (/proc/self/fd) are unavailable; cannot safely write memory projections.",
		);
	}
	return candidate;
}

function fdAnchorPath(fdBaseDir: string, dirFd: number, entry: string): string {
	return path.join(fdBaseDir, String(dirFd), entry);
}

function lstatOrNull(targetPath: string): fs.Stats | null {
	try {
		return fs.lstatSync(targetPath);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT") return null;
		throw err;
	}
}

function lstatBigIntOrNull(targetPath: string): fs.BigIntStats | null {
	try {
		return fs.lstatSync(targetPath, { bigint: true });
	} catch (err) {
		const code = (err as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT") return null;
		throw err;
	}
}

function openDirNoFollow(dirPath: string, displayPath: string): number {
	try {
		return fs.openSync(
			dirPath,
			fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW,
		);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException)?.code;
		if (code === "ELOOP" || code === "ENOTDIR") {
			throw new CliError(
				EXIT_CODE.REFUSED,
				"UNSAFE_MEMORY_PATH",
				`Refused: unsafe non-directory or symlink at ${displayPath}.`,
			);
		}
		if (code === "ENOENT") {
			throw new CliError(
				EXIT_CODE.REFUSED,
				"UNSAFE_MEMORY_PATH",
				`Refused: expected real directory at ${displayPath}.`,
			);
		}
		throw err;
	}
}

function assertPinnedDirUnchanged(livePath: string, pinnedFd: number): void {
	const pinned = fs.fstatSync(pinnedFd, { bigint: true });
	const live = lstatBigIntOrNull(livePath);
	if (
		!live ||
		live.isSymbolicLink() ||
		!live.isDirectory() ||
		live.dev !== pinned.dev ||
		live.ino !== pinned.ino
	) {
		throw new CliError(
			EXIT_CODE.REFUSED,
			"UNSAFE_MEMORY_PATH",
			`Refused: directory was replaced or symlinked during refresh at ${livePath}.`,
		);
	}
}

function assertRealDir(dirPath: string, allowMissing: boolean): fs.Stats | null {
	const st = lstatOrNull(dirPath);
	if (!st) {
		if (allowMissing) return null;
		throw new CliError(
			EXIT_CODE.REFUSED,
			"UNSAFE_MEMORY_PATH",
			`Refused: expected real directory at ${dirPath}.`,
		);
	}
	if (st.isSymbolicLink() || !st.isDirectory()) {
		throw new CliError(
			EXIT_CODE.REFUSED,
			"UNSAFE_MEMORY_PATH",
			`Refused: unsafe non-directory or symlink at ${dirPath}.`,
		);
	}
	return st;
}

function assertSafeTargetFile(filePath: string, displayPath = filePath): void {
	const st = lstatOrNull(filePath);
	if (!st) return;
	if (st.isSymbolicLink() || !st.isFile()) {
		throw new CliError(
			EXIT_CODE.REFUSED,
			"UNSAFE_MEMORY_PATH",
			`Refused: unsafe non-file or symlink at ${displayPath}.`,
		);
	}
}

function assertSafeMemoryLayout(repoRoot: string): { factoryDir: string; memoryDir: string } {
	const factoryDir = path.join(repoRoot, ".factory");
	const memoryDir = path.join(factoryDir, "memory");

	assertRealDir(factoryDir, false);
	const memStat = assertRealDir(memoryDir, true);
	if (memStat) {
		for (const name of MEMORY_FILES) {
			assertSafeTargetFile(path.join(memoryDir, name));
		}
	}
	return { factoryDir, memoryDir };
}

function writeFileAtomicPinned(args: {
	fdBaseDir: string;
	memoryFd: number;
	memoryDir: string;
	factoryFd: number;
	factoryDir: string;
	fileName: string;
	content: string;
	onAfterMemoryValidation?: () => void;
}): void {
	const {
		fdBaseDir,
		memoryFd,
		memoryDir,
		factoryFd,
		factoryDir,
		fileName,
		content,
		onAfterMemoryValidation,
	} = args;
	const displayPath = path.join(memoryDir, fileName);

	assertPinnedDirUnchanged(factoryDir, factoryFd);
	assertPinnedDirUnchanged(memoryDir, memoryFd);

	const targetPath = fdAnchorPath(fdBaseDir, memoryFd, fileName);
	assertSafeTargetFile(targetPath, displayPath);

	const tmpName = `.${fileName}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
	const tmpPath = fdAnchorPath(fdBaseDir, memoryFd, tmpName);
	let createdTmp = false;
	try {
		const fd = fs.openSync(
			tmpPath,
			fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
			0o600,
		);
		createdTmp = true;
		try {
			fs.writeFileSync(fd, content, { encoding: "utf8" });
		} finally {
			fs.closeSync(fd);
		}
		assertPinnedDirUnchanged(factoryDir, factoryFd);
		assertPinnedDirUnchanged(memoryDir, memoryFd);
		assertSafeTargetFile(targetPath, displayPath);
		onAfterMemoryValidation?.();
		try {
			fs.renameSync(tmpPath, targetPath);
		} catch (err) {
			assertPinnedDirUnchanged(factoryDir, factoryFd);
			assertPinnedDirUnchanged(memoryDir, memoryFd);
			throw err;
		}
		createdTmp = false;
	} finally {
		if (createdTmp) {
			try {
				fs.unlinkSync(tmpPath);
			} catch {
				// best-effort temp cleanup
			}
		}
	}
}

function preflightMemoryWrite(
	repoRoot: string,
	deps?: Pick<ExecuteTrackerDeps, "fdBaseDir">,
): string {
	const fdBaseDir = resolveFdBaseDir(deps?.fdBaseDir);
	assertSafeMemoryLayout(repoRoot);
	return fdBaseDir;
}

function syncMemoryMarkdown(
	repoRoot: string,
	store: GitHybridStore,
	deps?: Pick<ExecuteTrackerDeps, "fdBaseDir" | "onBeforeMemoryWrite" | "onAfterMemoryValidation">,
): string[] {
	// Fail closed immediately if descriptor-anchored directory operations are unavailable
	// or if .factory / .factory/memory are already unsafe.
	const fdBaseDir = preflightMemoryWrite(repoRoot, deps);

	let leaseManager: FileLeaseManager;
	try {
		leaseManager = new FileLeaseManager(resolveGitCommonLocksDir(repoRoot));
	} catch (err) {
		mapStoreError(err);
	}

	let handle;
	try {
		handle = leaseManager.acquire("store");
	} catch (err) {
		mapStoreError(err);
	}

	let repoFd: number | undefined;
	let factoryFd: number | undefined;
	let memoryFd: number | undefined;

	try {
		const { factoryDir, memoryDir } = assertSafeMemoryLayout(repoRoot);

		// Pin repoRoot -> .factory -> memory via O_DIRECTORY | O_NOFOLLOW handles so
		// concurrent ancestor replacement can never redirect writes to a symlink target.
		repoFd = openDirNoFollow(repoRoot, repoRoot);
		factoryFd = openDirNoFollow(fdAnchorPath(fdBaseDir, repoFd, ".factory"), factoryDir);

		const memoryOpenPath = fdAnchorPath(fdBaseDir, factoryFd, "memory");
		try {
			memoryFd = openDirNoFollow(memoryOpenPath, memoryDir);
		} catch (err) {
			if (err instanceof CliError && err.code === "UNSAFE_MEMORY_PATH" && !lstatOrNull(memoryOpenPath)) {
				fs.mkdirSync(memoryOpenPath, { recursive: false });
				memoryFd = openDirNoFollow(memoryOpenPath, memoryDir);
			} else {
				throw err;
			}
		}

		const snapshot = store.loadSnapshot();
		const checkpoints = store.listCheckpoints();

		const rendered: Record<(typeof MEMORY_FILES)[number], string> = {
			"STATE.md": renderStateMarkdown(snapshot, checkpoints),
			"DECISIONS.md": renderDecisionsMarkdown(snapshot.decisions),
			"FINDINGS.md": renderFindingsMarkdown(snapshot.findings),
		};

		deps?.onBeforeMemoryWrite?.();

		const written: string[] = [];
		for (const name of MEMORY_FILES) {
			writeFileAtomicPinned({
				fdBaseDir,
				memoryFd,
				memoryDir,
				factoryFd,
				factoryDir,
				fileName: name,
				content: rendered[name],
				onAfterMemoryValidation: deps?.onAfterMemoryValidation,
			});
			written.push(path.join(".factory", "memory", name));
		}
		return written;
	} catch (err) {
		return mapStoreError(err);
	} finally {
		for (const fd of [memoryFd, factoryFd, repoFd]) {
			if (fd !== undefined) {
				try {
					fs.closeSync(fd);
				} catch {
					// best-effort fd cleanup
				}
			}
		}
		handle.release();
	}
}

// --- Strict 78-col pure ASCII formatting helpers --------------------------------------

function normalizeAsciiText(input: string): string {
	return sanitizeAscii(input.replace(/[\u2013\u2014]/g, "-").replace(/\u2026/g, "..."));
}

function ruleLine(ch = "-", width = ASCII_WIDTH): string {
	return ch.repeat(width);
}

function headerLine(title: string, width = ASCII_WIDTH): string {
	return truncateAscii(normalizeAsciiText(title), width);
}

function wrapAsciiLine(
	out: string[],
	text: string,
	prefix = "",
	contPrefix = "  ",
	width = ASCII_WIDTH,
): void {
	const cleanPrefix = normalizeAsciiText(prefix);
	const rawCont = normalizeAsciiText(contPrefix);
	const cleanText = normalizeAsciiText(text);

	if (cleanPrefix.length + cleanText.length <= width) {
		out.push(`${cleanPrefix}${cleanText}`);
		return;
	}

	const effectiveCont = width - rawCont.length >= 8 ? rawCont : "  ";
	const contLimit = Math.max(1, width - effectiveCont.length);
	const availFirst = width - cleanPrefix.length;

	let rest = cleanText;
	let isFirst = true;

	if (cleanPrefix.trim().length > 0 && availFirst < 8) {
		out.push(truncateAscii(cleanPrefix.trimEnd(), width));
		isFirst = false;
	}

	while (rest.length > 0) {
		const pfx = isFirst ? cleanPrefix : effectiveCont;
		const limit = isFirst ? Math.max(1, availFirst) : contLimit;
		isFirst = false;

		if (rest.length <= limit) {
			out.push(`${pfx}${rest}`);
			break;
		}
		const slice = rest.slice(0, limit + 1);
		let breakAt = slice.lastIndexOf(" ");
		if (breakAt <= 0) {
			const delim = Math.max(
				slice.lastIndexOf("/"),
				slice.lastIndexOf(","),
				slice.lastIndexOf(":"),
			);
			if (delim > 0 && delim < limit) {
				breakAt = delim + 1;
				out.push(`${pfx}${rest.slice(0, breakAt).trimEnd()}`);
				rest = rest.slice(breakAt).trimStart();
				continue;
			}
		}
		if (breakAt > 0) {
			out.push(`${pfx}${rest.slice(0, breakAt).trimEnd()}`);
			rest = rest.slice(breakAt + 1).trimStart();
		} else {
			out.push(`${pfx}${rest.slice(0, limit)}`);
			rest = rest.slice(limit);
		}
	}
}

function pushKv(out: string[], label: string, value: string): void {
	wrapAsciiLine(out, value, `${label}: `, "  ");
}

// --- ASCII renderers for each tracker subcommand --------------------------------------

function formatInitAscii(args: {
	repoRoot: string;
	preset: string;
	alreadyInitialized: boolean;
	targetBranch?: string;
	reReviewPolicy?: string;
	memoryFiles: readonly string[];
}): string {
	const out: string[] = [];
	out.push(ruleLine("="));
	out.push(
		headerLine(
			args.alreadyInitialized
				? "PI-FACTORY TRACKER INIT (ALREADY INITIALIZED)"
				: "PI-FACTORY TRACKER INIT",
		),
	);
	out.push(ruleLine("-"));
	pushKv(out, "repoRoot", args.repoRoot);
	pushKv(out, "preset", args.preset);
	if (args.targetBranch) pushKv(out, "targetBranch", args.targetBranch);
	if (args.reReviewPolicy) pushKv(out, "reReviewPolicy", args.reReviewPolicy);
	pushKv(out, "memoryFiles", args.memoryFiles.join(", "));
	out.push(ruleLine("="));
	return out.join("\n");
}

function formatBoardAscii(args: {
	repoRoot: string;
	sprint?: string;
	status?: TicketStatus;
	counts: Record<TicketStatus, number>;
	eligibleReady: readonly string[];
	tickets: readonly TicketRecord[];
	sprints: readonly SprintRecord[];
	provisionalDecisions: number;
}): string {
	const out: string[] = [];
	out.push(ruleLine("="));
	const filterParts: string[] = [];
	if (args.sprint) filterParts.push(`sprint=${args.sprint}`);
	if (args.status) filterParts.push(`status=${args.status}`);
	const filterTag = filterParts.length > 0 ? ` [${filterParts.join(" ")}]` : "";
	out.push(headerLine(`PI-FACTORY BOARD${filterTag}`));
	out.push(ruleLine("-"));
	pushKv(out, "repoRoot", args.repoRoot);
	const countSummary = TICKET_STATUS_ORDER.map((s) => `${s}=${args.counts[s]}`).join(" ");
	pushKv(out, "counts", countSummary);
	pushKv(
		out,
		"eligibleReady",
		args.eligibleReady.length > 0 ? args.eligibleReady.join(", ") : "none",
	);
	pushKv(out, "provisionalDecisions", String(args.provisionalDecisions));

	const activeSprints = args.sprints.filter((s) => s.status === "active");
	if (activeSprints.length > 0) {
		pushKv(out, "activeSprints", activeSprints.map((s) => `${s.id} (${s.name})`).join(", "));
	}

	out.push(ruleLine("-"));
	if (args.tickets.length === 0) {
		out.push("(no matching tickets)");
	} else {
		for (const status of TICKET_STATUS_ORDER) {
			const group = args.tickets.filter((t) => t.status === status);
			if (group.length === 0) continue;
			out.push(headerLine(`[${status.toUpperCase()}] (${group.length})`));
			for (const t of group) {
				const meta: string[] = [t.kind, `r${t.rev}`];
				if (t.sprint) meta.push(`sprint=${t.sprint}`);
				if (t.parentKey) meta.push(`parent=${t.parentKey}`);
				if (t.blockedBy.length > 0) meta.push(`blocked=${t.blockedBy.join(",")}`);
				wrapAsciiLine(out, `${t.key} ${t.title} (${meta.join(" | ")})`, "- ", "  ");
			}
		}
	}
	out.push(ruleLine("="));
	return out.join("\n");
}

function formatSprintListAscii(sprints: readonly SprintRecord[]): string {
	const out: string[] = [];
	out.push(ruleLine("="));
	out.push(headerLine(`PI-FACTORY SPRINTS (${sprints.length})`));
	out.push(ruleLine("-"));
	if (sprints.length === 0) {
		out.push("(no sprints)");
	} else {
		for (const s of sprints) {
			const parts = [`${s.id} [${s.status}]`, s.name];
			if (s.targetBranch) parts.push(`branch=${s.targetBranch}`);
			wrapAsciiLine(out, parts.join(" | "), "- ", "  ");
			if (s.goal) {
				wrapAsciiLine(out, s.goal, "  goal: ", "    ");
			}
		}
	}
	out.push(ruleLine("="));
	return out.join("\n");
}

function formatSprintConfirmAscii(verb: string, sprint: SprintRecord): string {
	const out: string[] = [];
	out.push(ruleLine("="));
	out.push(headerLine(`PI-FACTORY SPRINT ${verb.toUpperCase()}`));
	out.push(ruleLine("-"));
	pushKv(out, "id", sprint.id);
	pushKv(out, "name", sprint.name);
	pushKv(out, "status", sprint.status);
	if (sprint.targetBranch) pushKv(out, "targetBranch", sprint.targetBranch);
	if (sprint.goal) pushKv(out, "goal", sprint.goal);
	out.push(ruleLine("="));
	return out.join("\n");
}

function formatTicketListAscii(
	tickets: readonly TicketRecord[],
	filters: { sprint?: string; status?: TicketStatus },
): string {
	const out: string[] = [];
	out.push(ruleLine("="));
	const fparts: string[] = [];
	if (filters.sprint) fparts.push(`sprint=${filters.sprint}`);
	if (filters.status) fparts.push(`status=${filters.status}`);
	const ftag = fparts.length > 0 ? ` [${fparts.join(" ")}]` : "";
	out.push(headerLine(`PI-FACTORY TICKETS (${tickets.length})${ftag}`));
	out.push(ruleLine("-"));
	if (tickets.length === 0) {
		out.push("(no tickets)");
	} else {
		for (const t of tickets) {
			const meta: string[] = [t.status, t.kind, `r${t.rev}`];
			if (t.sprint) meta.push(`sprint=${t.sprint}`);
			wrapAsciiLine(out, `${t.key} [${meta.join(" | ")}] ${t.title}`, "- ", "  ");
		}
	}
	out.push(ruleLine("="));
	return out.join("\n");
}

function formatTicketDetailAscii(header: string, t: TicketRecord): string {
	const out: string[] = [];
	out.push(ruleLine("="));
	out.push(headerLine(header));
	out.push(ruleLine("-"));
	pushKv(out, "key", t.key);
	pushKv(out, "name", t.name);
	pushKv(out, "title", t.title);
	pushKv(out, "kind", t.kind);
	pushKv(out, "status", t.status);
	pushKv(out, "rev", String(t.rev));
	if (t.sprint) pushKv(out, "sprint", t.sprint);
	if (t.parentKey) pushKv(out, "parentKey", t.parentKey);
	if (t.blockedBy.length > 0) pushKv(out, "blockedBy", t.blockedBy.join(", "));
	if (t.owns.length > 0) pushKv(out, "owns", t.owns.join(", "));
	if (t.subgraph) pushKv(out, "subgraph", t.subgraph);
	if (t.briefPath) pushKv(out, "briefPath", t.briefPath);
	if (t.description) pushKv(out, "description", t.description);
	out.push(ruleLine("="));
	return out.join("\n");
}

function formatDecisionListAscii(
	decisions: readonly DecisionRecord[],
	statusFilter?: string,
): string {
	const out: string[] = [];
	out.push(ruleLine("="));
	const ftag = statusFilter ? ` [status=${statusFilter}]` : "";
	out.push(headerLine(`PI-FACTORY DECISIONS (${decisions.length})${ftag}`));
	out.push(ruleLine("-"));
	if (decisions.length === 0) {
		out.push("(no decisions)");
	} else {
		for (const d of decisions) {
			const meta = [d.status, d.date, `by=${d.proposedBy}`];
			if (d.ticketKey) meta.push(`ticket=${d.ticketKey}`);
			wrapAsciiLine(out, `${d.id} [${meta.join(" | ")}] ${d.title}`, "- ", "  ");
			wrapAsciiLine(out, d.text, "  ", "  ");
		}
	}
	out.push(ruleLine("="));
	return out.join("\n");
}

function formatDecisionProposedAscii(d: DecisionRecord): string {
	const out: string[] = [];
	out.push(ruleLine("="));
	out.push(headerLine("PI-FACTORY DECISION PROPOSED (PROVISIONAL)"));
	out.push(ruleLine("-"));
	pushKv(out, "id", d.id);
	pushKv(out, "status", d.status);
	pushKv(out, "date", d.date);
	pushKv(out, "proposedBy", d.proposedBy);
	pushKv(out, "title", d.title);
	pushKv(out, "text", d.text);
	if (d.ticketKey) pushKv(out, "ticketKey", d.ticketKey);
	if (d.flowId) pushKv(out, "flowId", d.flowId);
	out.push(ruleLine("="));
	return out.join("\n");
}

// --- Command executor -----------------------------------------------------------------

function requireInitializedStore(repoRoot: string): GitHybridStore {
	const store = new GitHybridStore(repoRoot);
	let initialized: boolean;
	try {
		initialized = store.isInitialized();
	} catch (err) {
		mapStoreError(err);
	}
	if (!initialized) {
		throw new CliError(
			EXIT_CODE.NOT_FOUND,
			"TRACKER_NOT_INITIALIZED",
			`Tracker is not initialized in ${repoRoot}. Run 'pi-factory init' first.`,
		);
	}
	return store;
}

function filterTickets(
	snapshot: ProjectSnapshot,
	opts: { sprint?: string; status?: TicketStatus },
): TicketRecord[] {
	return snapshot.tickets.filter((t) => {
		if (opts.sprint !== undefined && t.sprint !== opts.sprint) return false;
		if (opts.status !== undefined && t.status !== opts.status) return false;
		return true;
	});
}

/**
 * Execute V2 tracker commands (`init`, `board`, `sprint`, `ticket`, `decision`).
 */
export async function executeTrackerCommand(
	cmd: ParsedTrackerCommand,
	deps?: ExecuteTrackerDeps,
): Promise<TrackerCommandOutput> {
	const now = deps?.now ?? (() => new Date());
	const { repoRoot, isGit } = await resolveTrackerRoot(cmd.cwd, deps);

	if (cmd.subcommand === "init") {
		if (!isGit) {
			throw new CliError(
				EXIT_CODE.REFUSED,
				"GIT_REQUIRED",
				`Refused: 'init' requires a git repository (${cmd.cwd}).`,
			);
		}
		const preset = cmd.preset ?? "git-hybrid";
		if (preset !== "git-hybrid") {
			throw new CliError(
				EXIT_CODE.USAGE,
				"UNSUPPORTED_PRESET",
				`Unsupported tracker preset ${JSON.stringify(preset)} (only 'git-hybrid' is supported by CLI init).`,
			);
		}

		// Preflight descriptor availability before `init` mutates the repo; if `.factory`
		// already exists, also verify its layout before writing.
		resolveFdBaseDir(deps?.fdBaseDir);
		if (lstatOrNull(path.join(repoRoot, ".factory")) !== null) {
			assertSafeMemoryLayout(repoRoot);
		}

		const store = new GitHybridStore(repoRoot);
		let alreadyInitialized: boolean;
		try {
			alreadyInitialized = store.isInitialized();
			store.init({
				version: 1,
				preset: "git-hybrid",
				...(cmd.targetBranch !== undefined ? { defaultTargetBranch: cmd.targetBranch } : {}),
				...(cmd.reReviewPolicy !== undefined ? { reReviewPolicy: cmd.reReviewPolicy } : {}),
				createdAt: now().toISOString(),
			});
		} catch (err) {
			mapStoreError(err);
		}

		const memoryFiles = syncMemoryMarkdown(repoRoot, store, deps);
		let snapshot: ProjectSnapshot;
		try {
			snapshot = store.loadSnapshot();
		} catch (err) {
			mapStoreError(err);
		}

		const json = {
			ok: true,
			subcommand: "init" as const,
			repoRoot,
			preset,
			initialized: true,
			alreadyInitialized,
			config: snapshot.config,
			memoryFiles,
		};
		const ascii = formatInitAscii({
			repoRoot,
			preset,
			alreadyInitialized,
			targetBranch: snapshot.config.defaultTargetBranch,
			reReviewPolicy: snapshot.config.reReviewPolicy,
			memoryFiles,
		});
		return { exitCode: EXIT_CODE.OK, json, ascii };
	}

	const store = requireInitializedStore(repoRoot);

	if (cmd.subcommand === "board") {
		let snapshot: ProjectSnapshot;
		try {
			snapshot = store.loadSnapshot();
		} catch (err) {
			mapStoreError(err);
		}

		const tickets = filterTickets(snapshot, { sprint: cmd.sprint, status: cmd.status });
		const counts: Record<TicketStatus, number> = {
			draft: 0,
			ready: 0,
			in_progress: 0,
			needs_you: 0,
			review: 0,
			done: 0,
		};
		for (const t of tickets) {
			if (t.status in counts) counts[t.status]++;
		}
		const eligibleReady = eligibleReadyTickets(
			snapshot,
			cmd.sprint !== undefined ? { sprint: cmd.sprint } : undefined,
		).map((t) => t.key);
		const provisionalDecisions = snapshot.decisions.filter(
			(d) => d.status === "provisional",
		).length;

		const json = {
			ok: true,
			subcommand: "board" as const,
			repoRoot,
			...(cmd.sprint !== undefined ? { sprint: cmd.sprint } : {}),
			...(cmd.status !== undefined ? { status: cmd.status } : {}),
			counts,
			eligibleReady,
			provisionalDecisions,
			sprints: snapshot.sprints,
			tickets,
		};
		const ascii = formatBoardAscii({
			repoRoot,
			sprint: cmd.sprint,
			status: cmd.status,
			counts,
			eligibleReady,
			tickets,
			sprints: snapshot.sprints,
			provisionalDecisions,
		});
		return { exitCode: EXIT_CODE.OK, json, ascii };
	}

	if (cmd.subcommand === "sprint") {
		if (cmd.action === "list") {
			let snapshot: ProjectSnapshot;
			try {
				snapshot = store.loadSnapshot();
			} catch (err) {
				mapStoreError(err);
			}
			const json = {
				ok: true,
				subcommand: "sprint" as const,
				action: "list" as const,
				sprints: snapshot.sprints,
			};
			return {
				exitCode: EXIT_CODE.OK,
				json,
				ascii: formatSprintListAscii(snapshot.sprints),
			};
		}

		if (cmd.action === "upsert") {
			preflightMemoryWrite(repoRoot, deps);
			let sprint: SprintRecord;
			try {
				const existing = store.loadSnapshot().sprints.find((s) => s.id === cmd.id);
				const status = cmd.status ?? existing?.status ?? "planned";
				const goal = cmd.goal !== undefined ? cmd.goal : existing?.goal;
				const targetBranch =
					cmd.targetBranch !== undefined ? cmd.targetBranch : existing?.targetBranch;
				sprint = store.upsertSprint({
					id: cmd.id,
					name: cmd.name,
					status,
					...(goal !== undefined ? { goal } : {}),
					...(targetBranch !== undefined ? { targetBranch } : {}),
				});
			} catch (err) {
				mapStoreError(err);
			}
			syncMemoryMarkdown(repoRoot, store, deps);
			const json = {
				ok: true,
				subcommand: "sprint" as const,
				action: "upsert" as const,
				sprint,
			};
			return {
				exitCode: EXIT_CODE.OK,
				json,
				ascii: formatSprintConfirmAscii("upserted", sprint),
			};
		}

		// action === "close" -> terminal status is ALWAYS 'completed' (NEVER 'closed')
		preflightMemoryWrite(repoRoot, deps);
		let sprint: SprintRecord;
		try {
			const existing = store.loadSnapshot().sprints.find((s) => s.id === cmd.id);
			if (!existing) {
				throw new CliError(
					EXIT_CODE.NOT_FOUND,
					"SPRINT_NOT_FOUND",
					`Sprint ${cmd.id} not found.`,
				);
			}
			sprint = store.upsertSprint({
				id: existing.id,
				name: existing.name,
				status: "completed",
				...(existing.goal !== undefined ? { goal: existing.goal } : {}),
				...(existing.targetBranch !== undefined ? { targetBranch: existing.targetBranch } : {}),
			});
		} catch (err) {
			mapStoreError(err);
		}
		syncMemoryMarkdown(repoRoot, store, deps);
		const json = {
			ok: true,
			subcommand: "sprint" as const,
			action: "close" as const,
			sprint,
		};
		return {
			exitCode: EXIT_CODE.OK,
			json,
			ascii: formatSprintConfirmAscii("closed", sprint),
		};
	}

	if (cmd.subcommand === "ticket") {
		if (cmd.action === "list") {
			let snapshot: ProjectSnapshot;
			try {
				snapshot = store.loadSnapshot();
			} catch (err) {
				mapStoreError(err);
			}
			const tickets = filterTickets(snapshot, { sprint: cmd.sprint, status: cmd.status });
			const json = {
				ok: true,
				subcommand: "ticket" as const,
				action: "list" as const,
				...(cmd.sprint !== undefined ? { sprint: cmd.sprint } : {}),
				...(cmd.status !== undefined ? { status: cmd.status } : {}),
				tickets,
			};
			return {
				exitCode: EXIT_CODE.OK,
				json,
				ascii: formatTicketListAscii(tickets, { sprint: cmd.sprint, status: cmd.status }),
			};
		}

		if (cmd.action === "show") {
			let snapshot: ProjectSnapshot;
			try {
				snapshot = store.loadSnapshot();
			} catch (err) {
				mapStoreError(err);
			}
			const ticket = snapshot.tickets.find((t) => t.key === cmd.key);
			if (!ticket) {
				throw new CliError(
					EXIT_CODE.NOT_FOUND,
					"TICKET_NOT_FOUND",
					`Ticket ${cmd.key} not found.`,
				);
			}
			const json = {
				ok: true,
				subcommand: "ticket" as const,
				action: "show" as const,
				ticket,
			};
			return {
				exitCode: EXIT_CODE.OK,
				json,
				ascii: formatTicketDetailAscii(`PI-FACTORY TICKET ${ticket.key}`, ticket),
			};
		}

		if (cmd.action === "upsert") {
			preflightMemoryWrite(repoRoot, deps);
			const input: UpsertTicketInput = {
				key: cmd.key,
				name: cmd.name,
				title: cmd.title,
				kind: cmd.ticketKind,
			};
			if (cmd.status !== undefined) input.status = cmd.status;
			if (cmd.parentKey !== undefined) input.parentKey = cmd.parentKey;
			if (cmd.blockedBy !== undefined) input.blockedBy = [...cmd.blockedBy];
			if (cmd.sprint !== undefined) input.sprint = cmd.sprint;
			if (cmd.owns !== undefined) input.owns = [...cmd.owns];
			if (cmd.subgraph !== undefined) input.subgraph = cmd.subgraph;
			if (cmd.briefPath !== undefined) input.briefPath = cmd.briefPath;
			if (cmd.description !== undefined) input.description = cmd.description;
			if (cmd.expectedRev !== undefined) input.expectedRev = cmd.expectedRev;

			let ticket: TicketRecord;
			try {
				ticket = store.upsertTicket(input);
			} catch (err) {
				mapStoreError(err);
			}
			syncMemoryMarkdown(repoRoot, store, deps);
			const json = {
				ok: true,
				subcommand: "ticket" as const,
				action: "upsert" as const,
				ticket,
			};
			return {
				exitCode: EXIT_CODE.OK,
				json,
				ascii: formatTicketDetailAscii(`PI-FACTORY TICKET UPSERTED ${ticket.key}`, ticket),
			};
		}

		// action === "move"
		preflightMemoryWrite(repoRoot, deps);
		let ticket: TicketRecord;
		try {
			ticket = store.transitionTicket(
				cmd.key,
				cmd.status,
				cmd.expectedRev !== undefined ? { expectedRev: cmd.expectedRev } : {},
			);
		} catch (err) {
			mapStoreError(err);
		}
		syncMemoryMarkdown(repoRoot, store, deps);
		const json = {
			ok: true,
			subcommand: "ticket" as const,
			action: "move" as const,
			ticket,
		};
		return {
			exitCode: EXIT_CODE.OK,
			json,
			ascii: formatTicketDetailAscii(`PI-FACTORY TICKET MOVED ${ticket.key}`, ticket),
		};
	}

	// subcommand === "decision"
	if (cmd.action === "list") {
		let snapshot: ProjectSnapshot;
		try {
			snapshot = store.loadSnapshot();
		} catch (err) {
			mapStoreError(err);
		}
		const decisions =
			cmd.status !== undefined
				? snapshot.decisions.filter((d) => d.status === cmd.status)
				: snapshot.decisions;
		const json = {
			ok: true,
			subcommand: "decision" as const,
			action: "list" as const,
			...(cmd.status !== undefined ? { status: cmd.status } : {}),
			decisions,
		};
		return {
			exitCode: EXIT_CODE.OK,
			json,
			ascii: formatDecisionListAscii(decisions, cmd.status),
		};
	}

	// action === "propose" (CLI NEVER settles or rejects decisions)
	preflightMemoryWrite(repoRoot, deps);
	let decision: DecisionRecord;
	try {
		decision = store.proposeDecision({
			date: cmd.date ?? now().toISOString().slice(0, 10),
			title: cmd.title,
			text: cmd.text,
			proposedBy: cmd.proposedBy ?? "cli",
			...(cmd.ticketKey !== undefined ? { ticketKey: cmd.ticketKey } : {}),
			...(cmd.flowId !== undefined ? { flowId: cmd.flowId } : {}),
			...(cmd.artifactSha256 !== undefined ? { artifactSha256: cmd.artifactSha256 } : {}),
			...(cmd.specTokens !== undefined ? { specTokens: cmd.specTokens } : {}),
		});
	} catch (err) {
		mapStoreError(err);
	}
	syncMemoryMarkdown(repoRoot, store, deps);
	const json = {
		ok: true,
		subcommand: "decision" as const,
		action: "propose" as const,
		decision,
	};
	return {
		exitCode: EXIT_CODE.OK,
		json,
		ascii: formatDecisionProposedAscii(decision),
	};
}
