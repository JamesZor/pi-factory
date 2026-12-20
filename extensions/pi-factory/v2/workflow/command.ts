/**
 * E5-05 command adapter runner executing approved scripts from a verified private snapshot.
 *
 * ## Command input / output conventions (for E5-09 mock project & downstream workflows)
 *
 * Each invocation runs in a private, owner-only `attemptDir` (disjoint from both
 * `artifacts.rootDir` and `bundle.snapshotDir`) with `cwd === attemptDir`, `shell: false`,
 * `stdin: "ignore"`, `detached: true` (dedicated process group), and a minimal scrubbed
 * environment (NO inherited `HOME`, `TMPDIR`, `NODE_OPTIONS`, `LD_PRELOAD`, or secrets).
 *
 * ### Argv
 * `[executablePath, <snapshotDir>/<scriptRelPath>, ...spec.args]`
 * All `spec.args` entries are passed verbatim as literal argv tokens with no shell expansion.
 *
 * ### Environment variables supplied to the command
 * - `PI_FACTORY_CHILD="1"`
 * - `PI_FACTORY_FLOW_ID`, `PI_FACTORY_NODE_KEY`, `PI_FACTORY_ATTEMPT_ID`
 * - `PI_FACTORY_ATTEMPT_DIR`: private cwd (`<attemptDir>`)
 * - `PI_FACTORY_INPUT_DIR`: `<attemptDir>/inputs` (populated via `ArtifactStore.stageAttemptInputs`)
 * - `PI_FACTORY_INPUT_MANIFEST`: `<attemptDir>/input-manifest.json`
 * - `PI_FACTORY_OUTPUT_DIR`: `<attemptDir>/out` (writable output directory)
 * - `PI_FACTORY_OUTPUT_MANIFEST`: `<attemptDir>/out/outputs.json`
 * - `PI_FACTORY_SCRIPT_PATH`: absolute path to the verified script inside the private snapshot
 * - `HOME`, `TMPDIR`: `<attemptDir>/tmp` (isolated from user state)
 * - `PATH`: minimal safe default (`/usr/local/bin:/usr/bin:/bin`, overridable via runner options)
 * - `LANG="C.UTF-8"`, `LC_ALL="C.UTF-8"`
 *
 * ### Input manifest (`<attemptDir>/input-manifest.json`)
 * ```json
 * {
 *   "v": 1,
 *   "flowId": "...",
 *   "nodeKey": "...",
 *   "attemptId": "...",
 *   "attemptNumber": 1,
 *   "iteration": 1,
 *   "adapterId": "...",
 *   "inputs": {
 *     "<port>": { "path": "<abs staged path>", "relPath": "inputs/<file>", "kind": "...", "sha256": "...", "bytes": 12 }
 *   },
 *   "inputOutcomes": {
 *     "<presentPort>": { "state": "present", "port": "...", "source": "...", "kind": "...", "sha256": "...", "bytes": 12 },
 *     "<skippedPort>": {
 *       "state": "skipped",
 *       "port": "...",
 *       "source": "...",
 *       "reason": "upstream_skipped",
 *       "verdictHandle": { "id": "...", "kind": "VerdictRef", "sha256": "...", "bytes": 12, "summary": "..." },
 *       "verdict": { "v": 1, "status": "reject", "summary": "...", "code": "...", "reason": "..." }
 *     }
 *   },
 *   "declaredOutputs": { "<port>": "<ArtifactKind>" },
 *   "outputDir": "<attemptDir>/out",
 *   "outputManifestPath": "<attemptDir>/out/outputs.json",
 *   "scriptPath": "<snapshotDir>/<scriptRelPath>"
 * }
 * ```
 * `inputs` contains ONLY genuinely staged present files; skipped ports never have files written
 * to `inputs/`. `inputOutcomes` is included when `req.inputOutcomes` is supplied (no store paths).
 *
 * ### Output manifest (`<attemptDir>/out/outputs.json`)
 * When `declaredOutputs` is non-empty, the script must write a JSON object mapping every
 * declared output port name to its relative POSIX path inside `<attemptDir>`:
 * ```json
 * { "result": "out/result.json", "verdict": "out/verdict.json" }
 * ```
 * Outputs are collected via `ArtifactStore.collectAttemptOutputs` ONLY after the child
 * exits cleanly AND its process group is confirmed dead (never on timeout, abort, crash,
 * stdio overflow, or while an orphan grandchild may still be writing).
 *
 * ### Rejection vs failure
 * - Exit 0 + valid outputs + no rejecting `VerdictRef` -> `status: "done"`
 * - Exit 0 (or code in `spec.rejectExitCodes`) + valid outputs + at least one rejecting `VerdictRef` -> `status: "rejected"`
 * - Exit code in `spec.rejectExitCodes` without a valid rejecting `VerdictRef` -> `status: "failed"`
 * - Any other exit code, signal, stdio overflow, missing/invalid output -> `status: "failed"`
 * - Timeout, abort after spawn, surviving grandchild, or `markChild` failure -> `status: "needs_you"` with `uncertainEffect: true`
 *
 * Pure Node module (no Pi runtime imports).
 */
import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ArtifactTypeSpec, VerdictRef } from "../types.ts";
import {
	DEFAULT_MAX_ARTIFACT_BYTES,
	MAX_ADAPTER_ARGS,
	MAX_ADAPTER_ARG_LENGTH,
	MAX_ADAPTER_TIMEOUT_MS,
	MAX_ARTIFACT_BYTES_LIMIT,
	MAX_STDIO_BYTES_LIMIT,
	isPositiveBoundedInt,
	validateRelativeRepoPath,
	type AdapterExecutionResult,
	type CommandAdapterRunner,
	type CommandRunRequest,
	type ExecutionBundle,
} from "./contracts.ts";
import { verifyAdapterInputOutcomes, type SanitizedInputOutcome } from "./attempts.ts";
import { verifyDispatchedAdapterInputOutcomes } from "./scheduler.ts";
import { isPathInside } from "./policy.ts";
import { isProcessOrGroupAlive } from "./slots.ts";

const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const DEFAULT_BASE_PATH = "/usr/local/bin:/usr/bin:/bin";
const DEFAULT_KILL_GRACE_MS = 1_000;
const DEFAULT_KILL_CONFIRM_MS = 1_500;
const DEFAULT_ORPHAN_GRACE_MS = 250;
const MAX_DIAG_TAIL_BYTES = 2_048;
const MAX_OUTPUT_MANIFEST_BYTES = 64 * 1024;
const INPUTS_SUBDIR = "inputs";
const OUTPUT_SUBDIR = "out";
const TMP_SUBDIR = "tmp";
const INPUT_MANIFEST_NAME = "input-manifest.json";
const OUTPUT_MANIFEST_NAME = "outputs.json";

export interface CommandAdapterRunnerOptions {
	/** Optional repository root; when provided, executables inside `repoRoot` are refused before spawn. */
	repoRoot?: string;
	/** Minimal PATH passed to child processes (default: `/usr/local/bin:/usr/bin:/bin`). */
	basePath?: string;
	/** SIGTERM -> SIGKILL escalation grace period in ms (default: 1000). */
	killGraceMs?: number;
	/** Time to wait after SIGKILL to confirm process-group termination in ms (default: 1500). */
	killConfirmMs?: number;
	/** Grace window after child exit to confirm stdio close and no surviving grandchild in ms (default: 250). */
	orphanGraceMs?: number;
	/** Optional monotonic/wall clock returning milliseconds for duration reporting. */
	nowMs?: () => number;
}

export interface CommandInputManifest {
	v: 1;
	flowId: string;
	nodeKey: string;
	attemptId: string;
	attemptNumber: number;
	iteration?: number;
	adapterId: string;
	/** Staged present input files ONLY; skipped ports never appear here. */
	inputs: Record<
		string,
		{
			path: string;
			relPath: string;
			kind: string;
			sha256: string;
			bytes?: number;
		}
	>;
	/**
	 * Explicit scheduler-certified per-port branch outcomes (present or skipped),
	 * sanitized to exclude artifact store and host filesystem paths.
	 */
	inputOutcomes?: Record<string, SanitizedInputOutcome>;
	declaredOutputs: Record<string, string>;
	outputDir: string;
	outputManifestPath: string;
	scriptPath: string;
}

class BoundedByteTail {
	private readonly maxBytes: number;
	private chunks: Buffer[] = [];
	private stored = 0;

	constructor(maxBytes: number = MAX_DIAG_TAIL_BYTES) {
		this.maxBytes = maxBytes;
	}

	push(chunk: Buffer): void {
		if (chunk.length === 0 || this.maxBytes <= 0) return;
		if (chunk.length >= this.maxBytes) {
			this.chunks = [chunk.subarray(chunk.length - this.maxBytes)];
			this.stored = this.maxBytes;
			return;
		}
		this.chunks.push(chunk);
		this.stored += chunk.length;
		while (this.stored > this.maxBytes && this.chunks.length > 0) {
			const head = this.chunks[0];
			const excess = this.stored - this.maxBytes;
			if (head.length <= excess) {
				this.chunks.shift();
				this.stored -= head.length;
			} else {
				this.chunks[0] = head.subarray(excess);
				this.stored -= excess;
			}
		}
	}

	text(): string {
		if (this.chunks.length === 0) return "";
		return Buffer.concat(this.chunks).toString("utf8").replace(CONTROL_CHAR_PATTERN, " ").trim();
	}
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errnoCode(error: unknown): string | undefined {
	return (error as NodeJS.ErrnoException)?.code;
}

function hasSymlinkAlongExistingPath(targetPath: string): string | undefined {
	const abs = path.resolve(targetPath);
	const parts: string[] = [];
	let cur = abs;
	for (;;) {
		parts.push(cur);
		const parent = path.dirname(cur);
		if (parent === cur) break;
		cur = parent;
	}
	parts.reverse();
	for (const seg of parts) {
		const st = fs.lstatSync(seg, { throwIfNoEntry: false });
		if (!st) break;
		if (st.isSymbolicLink()) return seg;
	}
	return undefined;
}

function pathsOverlap(a: string, b: string): boolean {
	return isPathInside(a, b) || isPathInside(b, a);
}

function ensureAttemptDirTree(
	attemptDirRaw: string,
	artifactsRootDir: string,
	snapshotDir: string,
): { ok: true; attemptDir: string; outDir: string; tmpDir: string } | { ok: false; code: string; message: string } {
	if (typeof attemptDirRaw !== "string" || attemptDirRaw.length === 0 || attemptDirRaw.includes("\0") || !path.isAbsolute(attemptDirRaw)) {
		return { ok: false, code: "path_escape", message: "attemptDir must be an absolute non-empty path without NUL bytes" };
	}
	const attemptDir = path.resolve(attemptDirRaw);
	const symlinkSeg = hasSymlinkAlongExistingPath(attemptDir);
	if (symlinkSeg) {
		return { ok: false, code: "symlink", message: `attemptDir path contains symlink component '${symlinkSeg}'` };
	}
	if (pathsOverlap(attemptDir, path.resolve(artifactsRootDir))) {
		return { ok: false, code: "path_escape", message: "attemptDir must not overlap artifact store rootDir" };
	}
	if (pathsOverlap(attemptDir, path.resolve(snapshotDir))) {
		return { ok: false, code: "path_escape", message: "attemptDir must not overlap bundle snapshotDir" };
	}

	const existing = fs.lstatSync(attemptDir, { throwIfNoEntry: false });
	if (existing) {
		if (existing.isSymbolicLink() || !existing.isDirectory()) {
			return { ok: false, code: "unsafe_path", message: "attemptDir must be a regular non-symlink directory" };
		}
		if ((existing.mode & 0o077) !== 0) {
			return { ok: false, code: "unsafe_path", message: "existing attemptDir permissions must be owner-only (0700)" };
		}
	} else {
		fs.mkdirSync(attemptDir, { recursive: true, mode: 0o700 });
		fs.chmodSync(attemptDir, 0o700);
	}

	const outDir = path.join(attemptDir, OUTPUT_SUBDIR);
	const tmpDir = path.join(attemptDir, TMP_SUBDIR);
	for (const sub of [outDir, tmpDir]) {
		const subStat = fs.lstatSync(sub, { throwIfNoEntry: false });
		if (subStat) {
			if (subStat.isSymbolicLink() || !subStat.isDirectory()) {
				return { ok: false, code: "unsafe_path", message: `attempt subdirectory '${sub}' must be a regular directory` };
			}
			if ((subStat.mode & 0o077) !== 0) {
				return { ok: false, code: "unsafe_path", message: `attempt subdirectory '${sub}' must be owner-only (0700)` };
			}
		} else {
			fs.mkdirSync(sub, { mode: 0o700 });
		}
	}
	return { ok: true, attemptDir, outDir, tmpDir };
}

function verifyExecutable(
	executablePath: string,
	snapshotDir: string,
	repoRoot?: string,
): { ok: true; resolved: string } | { ok: false; code: string; message: string } {
	if (typeof executablePath !== "string" || !path.isAbsolute(executablePath) || CONTROL_CHAR_PATTERN.test(executablePath)) {
		return { ok: false, code: "unsafe_path", message: `executablePath '${String(executablePath)}' must be an absolute path without control characters` };
	}
	const resolved = path.resolve(executablePath);
	if (isPathInside(resolved, snapshotDir)) {
		return { ok: false, code: "unsafe_path", message: `executablePath '${resolved}' must not reside inside bundle snapshotDir` };
	}
	if (repoRoot && isPathInside(resolved, repoRoot)) {
		return { ok: false, code: "unsafe_path", message: `executablePath '${resolved}' must not reside inside repository '${repoRoot}'` };
	}
	let st: fs.Stats;
	try {
		st = fs.statSync(resolved);
	} catch (error) {
		return { ok: false, code: "executable_missing", message: `trusted executable '${resolved}' is missing or unreadable: ${(error as Error).message}` };
	}
	if (!st.isFile()) {
		return { ok: false, code: "unsafe_path", message: `trusted executable '${resolved}' is not a regular file` };
	}
	if ((st.mode & 0o022) !== 0) {
		return { ok: false, code: "unsafe_path", message: `trusted executable '${resolved}' must not be group- or world-writable` };
	}
	try {
		fs.accessSync(resolved, fs.constants.X_OK);
	} catch {
		return { ok: false, code: "executable_not_executable", message: `trusted executable '${resolved}' is not executable` };
	}
	return { ok: true, resolved };
}

function verifyScriptFile(
	snapshotDir: string,
	scriptRelPath: string,
	expectedSha256: string,
): { ok: true; scriptPath: string } | { ok: false; code: string; message: string } {
	const pathErr = validateRelativeRepoPath(scriptRelPath);
	if (pathErr) {
		return { ok: false, code: "unsafe_path", message: `invalid scriptRelPath '${scriptRelPath}': ${pathErr}` };
	}
	const scriptPath = path.join(snapshotDir, scriptRelPath);
	if (!isPathInside(scriptPath, snapshotDir)) {
		return { ok: false, code: "path_escape", message: `script path '${scriptRelPath}' escapes snapshotDir` };
	}
	let fd: number;
	try {
		fd = fs.openSync(scriptPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
	} catch (error) {
		return { ok: false, code: "bundle_tampered", message: `snapshot script '${scriptRelPath}' missing or symlinked: ${(error as Error).message}` };
	}
	try {
		const fst = fs.fstatSync(fd);
		if (!fst.isFile()) {
			return { ok: false, code: "unsafe_path", message: `snapshot script '${scriptRelPath}' is not a regular file` };
		}
		if ((fst.mode & 0o077) !== 0) {
			return { ok: false, code: "unsafe_path", message: `snapshot script '${scriptRelPath}' permissions must be owner-only` };
		}
		const hash = createHash("sha256");
		const buf = Buffer.allocUnsafe(64 * 1024);
		for (;;) {
			const n = fs.readSync(fd, buf, 0, buf.length, null);
			if (n === 0) break;
			hash.update(buf.subarray(0, n));
		}
		const digest = hash.digest("hex");
		if (digest !== expectedSha256) {
			return { ok: false, code: "bundle_tampered", message: `snapshot script '${scriptRelPath}' sha256 mismatch` };
		}
	} finally {
		fs.closeSync(fd);
	}
	return { ok: true, scriptPath };
}

function validateArgs(rawArgs: unknown): { ok: true; args: string[] } | { ok: false; code: string; message: string } {
	if (rawArgs === undefined) return { ok: true, args: [] };
	if (!Array.isArray(rawArgs)) {
		return { ok: false, code: "invalid_args", message: "command adapter args must be an array of strings" };
	}
	if (rawArgs.length > MAX_ADAPTER_ARGS) {
		return { ok: false, code: "unsafe_limit", message: `command adapter args length ${rawArgs.length} exceeds limit ${MAX_ADAPTER_ARGS}` };
	}
	const out: string[] = [];
	for (let i = 0; i < rawArgs.length; i++) {
		const token = rawArgs[i];
		if (typeof token !== "string") {
			return { ok: false, code: "invalid_args", message: `command adapter arg[${i}] must be a string` };
		}
		if (token.length > MAX_ADAPTER_ARG_LENGTH) {
			return { ok: false, code: "unsafe_limit", message: `command adapter arg[${i}] exceeds max length ${MAX_ADAPTER_ARG_LENGTH}` };
		}
		if (CONTROL_CHAR_PATTERN.test(token)) {
			return { ok: false, code: "invalid_args", message: `command adapter arg[${i}] must not contain control characters` };
		}
		out.push(token);
	}
	return { ok: true, args: out };
}

function resolveArtifactTypesForAdapter(
	bundle: ExecutionBundle,
	adapterId: string,
): Readonly<Record<string, ArtifactTypeSpec>> | undefined {
	if (bundle.workflow.adapters && Object.hasOwn(bundle.workflow.adapters, adapterId)) {
		return bundle.workflow.artifacts;
	}
	for (const sub of bundle.subgraphs.values()) {
		if (sub.adapters && Object.hasOwn(sub.adapters, adapterId)) {
			return sub.artifacts ?? bundle.workflow.artifacts;
		}
	}
	return bundle.workflow.artifacts;
}

function readOutputManifest(
	attemptDir: string,
	outDir: string,
): { ok: true; outputPaths: Record<string, string> } | { ok: false; code: string; message: string } {
	const manifestPath = path.join(outDir, OUTPUT_MANIFEST_NAME);
	let fd: number;
	try {
		fd = fs.openSync(manifestPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
	} catch (error) {
		const code = errnoCode(error);
		if (code === "ELOOP") {
			return { ok: false, code: "symlink", message: `output manifest '${OUTPUT_SUBDIR}/${OUTPUT_MANIFEST_NAME}' must not be a symlink` };
		}
		return { ok: false, code: "missing_output", message: `missing output manifest '${OUTPUT_SUBDIR}/${OUTPUT_MANIFEST_NAME}'` };
	}
	let raw: string;
	try {
		const fst = fs.fstatSync(fd);
		if (!fst.isFile()) {
			return { ok: false, code: "not_regular_file", message: `output manifest '${OUTPUT_SUBDIR}/${OUTPUT_MANIFEST_NAME}' is not a regular file` };
		}
		if (fst.size > MAX_OUTPUT_MANIFEST_BYTES) {
			return { ok: false, code: "size_exceeded", message: `output manifest exceeds max size ${MAX_OUTPUT_MANIFEST_BYTES} bytes` };
		}
		raw = fs.readFileSync(fd, "utf8");
	} finally {
		fs.closeSync(fd);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		return { ok: false, code: "invalid_output", message: `malformed output manifest JSON: ${(error as Error).message}` };
	}
	if (!isPlainRecord(parsed)) {
		return { ok: false, code: "invalid_output", message: "output manifest must be a plain JSON object mapping port names to relative paths" };
	}
	const outputPaths: Record<string, string> = {};
	for (const key of Object.keys(parsed)) {
		if (DANGEROUS_KEYS.has(key)) {
			return { ok: false, code: "invalid_output", message: `output manifest contains forbidden key '${key}'` };
		}
		const val = parsed[key];
		if (typeof val !== "string" || val.length === 0) {
			return { ok: false, code: "invalid_output", message: `output manifest entry '${key}' must be a non-empty relative path string` };
		}
		const relErr = validateRelativeRepoPath(val);
		if (relErr) {
			return { ok: false, code: "path_escape", message: `output manifest entry '${key}' path '${val}' is unsafe: ${relErr}` };
		}
		const resolved = path.resolve(attemptDir, val);
		if (!isPathInside(resolved, attemptDir)) {
			return { ok: false, code: "path_escape", message: `output manifest entry '${key}' path '${val}' escapes attemptDir` };
		}
		outputPaths[key] = val;
	}
	return { ok: true, outputPaths };
}

function signalProcessGroup(child: ChildProcess, pgid: number, sig: NodeJS.Signals): void {
	try {
		process.kill(-pgid, sig);
		return;
	} catch {
		// fall back to direct child signal
	}
	try {
		child.kill(sig);
	} catch {
		// already exited
	}
}

function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}

async function waitForGroupExit(pid: number, pgid: number, maxWaitMs: number): Promise<boolean> {
	const deadline = Date.now() + maxWaitMs;
	for (;;) {
		if (!isProcessOrGroupAlive(pid, pgid)) return true;
		const remaining = deadline - Date.now();
		if (remaining <= 0) return !isProcessOrGroupAlive(pid, pgid);
		await sleep(Math.min(20, remaining));
	}
}

async function teardownProcessGroup(
	child: ChildProcess,
	pid: number,
	pgid: number,
	killGraceMs: number,
	killConfirmMs: number,
): Promise<boolean> {
	signalProcessGroup(child, pgid, "SIGTERM");
	const deadAfterTerm = await waitForGroupExit(pid, pgid, killGraceMs);
	if (deadAfterTerm) return true;
	signalProcessGroup(child, pgid, "SIGKILL");
	return waitForGroupExit(pid, pgid, killConfirmMs);
}

function firstRejectingVerdict(verdicts: Readonly<Record<string, VerdictRef>>): VerdictRef | undefined {
	for (const verdict of Object.values(verdicts)) {
		if (verdict.status === "reject") return verdict;
	}
	return undefined;
}

export function createCommandAdapterRunner(options: CommandAdapterRunnerOptions = {}): CommandAdapterRunner {
	const repoRoot = options.repoRoot ? path.resolve(options.repoRoot) : undefined;
	const basePath = options.basePath ?? DEFAULT_BASE_PATH;
	const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
	const killConfirmMs = options.killConfirmMs ?? DEFAULT_KILL_CONFIRM_MS;
	const orphanGraceMs = options.orphanGraceMs ?? DEFAULT_ORPHAN_GRACE_MS;
	const nowMs = options.nowMs ?? (() => Date.now());

	return {
		async run(req: CommandRunRequest): Promise<AdapterExecutionResult> {
			const startMs = nowMs();
			const elapsed = () => Math.max(0, nowMs() - startMs);

			// 1. Pre-spawn cancellation check (guaranteed nothing spawned).
			if (req.signal?.aborted) {
				return { status: "failed", code: "cancelled", error: "aborted before spawn", durationMs: elapsed() };
			}

			// 2. Contract & capability validation.
			const adapter = req.adapter;
			if (!adapter || adapter.kind !== "command") {
				return { status: "failed", code: "invalid_adapter", error: "expected resolved command adapter", durationMs: elapsed() };
			}
			if (req.bundle.manifest.isolation !== "read_research") {
				return { status: "failed", code: "isolation_violation", error: "command adapter runner only permits read_research bundles", durationMs: elapsed() };
			}
			if (!isPositiveBoundedInt(adapter.effectiveTimeoutMs, MAX_ADAPTER_TIMEOUT_MS)) {
				return { status: "failed", code: "unsafe_limit", error: `effectiveTimeoutMs must be in [1, ${MAX_ADAPTER_TIMEOUT_MS}]`, durationMs: elapsed() };
			}
			if (!isPositiveBoundedInt(adapter.effectiveMaxOutputBytes, MAX_ARTIFACT_BYTES_LIMIT)) {
				return { status: "failed", code: "unsafe_limit", error: `effectiveMaxOutputBytes must be in [1, ${MAX_ARTIFACT_BYTES_LIMIT}]`, durationMs: elapsed() };
			}
			if (!isPositiveBoundedInt(adapter.effectiveMaxStdioBytes, MAX_STDIO_BYTES_LIMIT)) {
				return { status: "failed", code: "unsafe_limit", error: `effectiveMaxStdioBytes must be in [1, ${MAX_STDIO_BYTES_LIMIT}]`, durationMs: elapsed() };
			}

			const argsRes = validateArgs(adapter.spec.args);
			if (!argsRes.ok) {
				return { status: "failed", code: argsRes.code, error: argsRes.message, durationMs: elapsed() };
			}

			// 3. Recheck bundle snapshot integrity and trusted executable BEFORE spawn.
			const intact = req.bundle.verifyIntact();
			if (!intact.ok) {
				return { status: "failed", code: intact.code, error: intact.message, durationMs: elapsed() };
			}
			const exeRes = verifyExecutable(adapter.executablePath, req.bundle.snapshotDir, repoRoot);
			if (!exeRes.ok) {
				return { status: "failed", code: exeRes.code, error: exeRes.message, durationMs: elapsed() };
			}
			const scriptRes = verifyScriptFile(req.bundle.snapshotDir, adapter.scriptRelPath, adapter.scriptSha256);
			if (!scriptRes.ok) {
				return { status: "failed", code: scriptRes.code, error: scriptRes.message, durationMs: elapsed() };
			}

			// 4. Verify scheduler-issued dispatch binding BEFORE touching attemptDir, staging, or spawn.
			const requestedAttemptDir = req.attemptDir;
			const dispatchRes = verifyDispatchedAdapterInputOutcomes({
				identity: req.identity,
				adapterKind: "command",
				adapterId: adapter.adapterId,
				bundle: req.bundle,
				artifacts: req.artifacts,
				attemptDir: requestedAttemptDir,
				inputs: req.inputs,
				inputOutcomes: req.inputOutcomes,
			});
			if (!dispatchRes.ok) {
				return { status: "failed", code: dispatchRes.code, error: dispatchRes.message, durationMs: elapsed() };
			}
			const verifiedIdentity = dispatchRes.identity;
			const verifiedInputs = dispatchRes.inputs;
			const verifiedInputOutcomes = dispatchRes.inputOutcomes;

			// 5. Validate and prepare private, disjoint attemptDir.
			let dirRes: ReturnType<typeof ensureAttemptDirTree>;
			try {
				dirRes = ensureAttemptDirTree(requestedAttemptDir, req.artifacts.rootDir, req.bundle.snapshotDir);
			} catch (error) {
				return { status: "failed", code: "io_error", error: `failed to prepare attemptDir: ${(error as Error).message}`, durationMs: elapsed() };
			}
			if (!dirRes.ok) {
				return { status: "failed", code: dirRes.code, error: dirRes.message, durationMs: elapsed() };
			}
			const { attemptDir, outDir, tmpDir } = dirRes;

			// 6. Verify optional BranchInputOutcome entries before staging ONLY genuinely present inputs.
			const artifactTypes = resolveArtifactTypesForAdapter(req.bundle, adapter.adapterId);
			const inputMaxBytes = Math.min(
				req.bundle.manifest.effectiveLimits.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES,
				MAX_ARTIFACT_BYTES_LIMIT,
			);
			const declaredInputs = adapter.spec.inputs ?? {};
			const declaredOutputs = adapter.spec.outputs ?? {};
			const outcomesRes = await verifyAdapterInputOutcomes({
				bundle: req.bundle,
				artifacts: req.artifacts,
				flowId: verifiedIdentity.flowId,
				nodeKey: verifiedIdentity.nodeKey,
				adapterId: adapter.adapterId,
				adapterKind: "command",
				inputs: verifiedInputs,
				inputOutcomes: verifiedInputOutcomes,
				declaredInputs,
				artifactTypes,
				defaultMaxBytes: inputMaxBytes,
			});
			if (!outcomesRes.ok) {
				return { status: "failed", code: outcomesRes.code, error: outcomesRes.message, durationMs: elapsed() };
			}
			const stagedRes = await req.artifacts.stageAttemptInputs({
				attemptDir,
				inputs: verifiedInputs,
				declaredInputs: outcomesRes.presentDeclaredInputs,
				artifactTypes,
				defaultMaxBytes: inputMaxBytes,
			});
			if (!stagedRes.ok) {
				return { status: "failed", code: stagedRes.code, error: stagedRes.message, durationMs: elapsed() };
			}

			// 7. Write private input-manifest.json.
			const inputManifestPath = path.join(attemptDir, INPUT_MANIFEST_NAME);
			const outputManifestPath = path.join(outDir, OUTPUT_MANIFEST_NAME);
			const inputDir = path.join(attemptDir, INPUTS_SUBDIR);
			const manifestInputs: CommandInputManifest["inputs"] = {};
			for (const [port, stagedPath] of Object.entries(stagedRes.stagedPaths)) {
				const handle = verifiedInputs[port];
				manifestInputs[port] = {
					path: stagedPath,
					relPath: `${INPUTS_SUBDIR}/${path.basename(stagedPath)}`,
					kind: declaredInputs[port],
					sha256: handle.sha256,
					...(handle.bytes !== undefined ? { bytes: handle.bytes } : {}),
				};
			}
			const inputManifest: CommandInputManifest = {
				v: 1,
				flowId: verifiedIdentity.flowId,
				nodeKey: verifiedIdentity.nodeKey,
				attemptId: verifiedIdentity.attemptId,
				attemptNumber: verifiedIdentity.attemptNumber,
				...(verifiedIdentity.iteration !== undefined ? { iteration: verifiedIdentity.iteration } : {}),
				adapterId: adapter.adapterId,
				inputs: manifestInputs,
				...(outcomesRes.inputOutcomes !== undefined ? { inputOutcomes: outcomesRes.inputOutcomes } : {}),
				declaredOutputs: { ...declaredOutputs },
				outputDir: outDir,
				outputManifestPath,
				scriptPath: scriptRes.scriptPath,
			};
			try {
				fs.writeFileSync(inputManifestPath, JSON.stringify(inputManifest, null, 2), { mode: 0o600, flag: "wx" });
			} catch (error) {
				return { status: "failed", code: "io_error", error: `failed to write input manifest: ${(error as Error).message}`, durationMs: elapsed() };
			}

			// 8. Final cancellation check immediately before spawn.
			if (req.signal?.aborted) {
				return { status: "failed", code: "cancelled", error: "aborted before spawn", durationMs: elapsed() };
			}

			// 9. Build minimal scrubbed environment and explicit literal argv (no shell expansion).
			const minimalEnv: NodeJS.ProcessEnv = {
				PATH: basePath,
				HOME: tmpDir,
				TMPDIR: tmpDir,
				LANG: "C.UTF-8",
				LC_ALL: "C.UTF-8",
				PI_FACTORY_CHILD: "1",
				PI_FACTORY_FLOW_ID: verifiedIdentity.flowId,
				PI_FACTORY_NODE_KEY: verifiedIdentity.nodeKey,
				PI_FACTORY_ATTEMPT_ID: verifiedIdentity.attemptId,
				PI_FACTORY_ATTEMPT_DIR: attemptDir,
				PI_FACTORY_INPUT_DIR: inputDir,
				PI_FACTORY_INPUT_MANIFEST: inputManifestPath,
				PI_FACTORY_OUTPUT_DIR: outDir,
				PI_FACTORY_OUTPUT_MANIFEST: outputManifestPath,
				PI_FACTORY_SCRIPT_PATH: scriptRes.scriptPath,
			};
			const argv = [scriptRes.scriptPath, ...argsRes.args];

			// 8b. Durably persist dispatch_possible BEFORE spawn on attempt and lease.
			if (req.onDispatchPossible) {
				try {
					await req.onDispatchPossible();
				} catch (error) {
					return {
						status: "needs_you",
						code: "effect_uncertain",
						uncertainEffect: true,
						reason: `failed to record dispatch_possible on attempt: ${(error as Error).message}`,
						durationMs: elapsed(),
					};
				}
			}
			if (req.lease?.markDispatchPossible) {
				try {
					await req.lease.markDispatchPossible();
				} catch (error) {
					return {
						status: "needs_you",
						code: "effect_uncertain",
						uncertainEffect: true,
						reason: `failed to record dispatch_possible on lease: ${(error as Error).message}`,
						durationMs: elapsed(),
					};
				}
			}

			// 9. Spawn in isolated process group and manage full lifecycle.
			let child: ChildProcess;
			try {
				child = spawn(exeRes.resolved, argv, {
					cwd: attemptDir,
					env: minimalEnv,
					shell: false,
					detached: true,
					stdio: ["ignore", "pipe", "pipe"],
				});
			} catch (error) {
				return {
					status: "needs_you",
					code: "effect_uncertain",
					uncertainEffect: true,
					reason: `failed to spawn command after marking dispatch_possible: ${(error as Error).message}`,
					durationMs: elapsed(),
				};
			}

			const pid = child.pid;
			if (!pid) {
				const spawnErr = await new Promise<Error | undefined>((resolvePromise) => {
					const timer = setTimeout(() => resolvePromise(undefined), 250);
					child.once("error", (err) => {
						clearTimeout(timer);
						resolvePromise(err);
					});
				});
				return {
					status: "needs_you",
					code: "effect_uncertain",
					uncertainEffect: true,
					reason: spawnErr
						? `failed to spawn command after marking dispatch_possible: ${spawnErr.message}`
						: "spawned process returned no PID after marking dispatch_possible",
					durationMs: elapsed(),
				};
			}
			const pgid = pid;

			// Track lease markChild -> attempt onChildSpawned immediately while attaching listeners synchronously.
			// Running lease.markChild first preserves the worst-case crash window as dispatch_possible without
			// PID, while still recording onChildSpawned provenance even if lease.markChild rejects.
			let markChildError: Error | undefined;
			const markChildPromise: Promise<void> = (async () => {
				let leaseErr: Error | undefined;
				if (req.lease) {
					try {
						await req.lease.markChild(pid, pgid);
					} catch (err) {
						leaseErr = err instanceof Error ? err : new Error(String(err));
					}
				}
				let attemptErr: Error | undefined;
				if (req.onChildSpawned) {
					try {
						await req.onChildSpawned(pid, pgid);
					} catch (err) {
						attemptErr = err instanceof Error ? err : new Error(String(err));
					}
				}
				markChildError = leaseErr ?? attemptErr;
			})();

			let stdoutBytes = 0;
			let stderrBytes = 0;
			const stderrTail = new BoundedByteTail();
			let timedOut = false;
			let aborted = false;
			let stdioExceeded: "stdout" | "stderr" | undefined;
			let spawnError: Error | undefined;
			let exitCode: number | null = null;
			let exitSignal: NodeJS.Signals | null = null;
			let exited = false;
			let closed = false;
			let teardownStarted = false;
			let teardownPromise: Promise<boolean> | undefined;
			let settled = false;

			const maxStdio = adapter.effectiveMaxStdioBytes;
			let resolveDone!: () => void;
			const donePromise = new Promise<void>((r) => {
				resolveDone = r;
			});

			let wallTimer: NodeJS.Timeout | undefined;
			let orphanTimer: NodeJS.Timeout | undefined;

			const cleanupTimers = () => {
				if (wallTimer) {
					clearTimeout(wallTimer);
					wallTimer = undefined;
				}
				if (orphanTimer) {
					clearTimeout(orphanTimer);
					orphanTimer = undefined;
				}
				if (req.signal) req.signal.removeEventListener("abort", onAbort);
			};

			const destroyPipes = () => {
				child.stdout?.destroy();
				child.stderr?.destroy();
			};

			const startTeardown = () => {
				if (teardownStarted) return;
				teardownStarted = true;
				teardownPromise = teardownProcessGroup(child, pid, pgid, killGraceMs, killConfirmMs).finally(() => {
					destroyPipes();
					if (!settled) {
						settled = true;
						resolveDone();
					}
				});
			};

			const onAbort = () => {
				if (exited || teardownStarted) return;
				aborted = true;
				startTeardown();
			};

			wallTimer = setTimeout(() => {
				if (exited || teardownStarted) return;
				timedOut = true;
				startTeardown();
			}, adapter.effectiveTimeoutMs);

			if (req.signal) {
				req.signal.addEventListener("abort", onAbort, { once: true });
				if (req.signal.aborted) {
					onAbort();
				}
			}

			child.stdout?.on("data", (chunk: Buffer) => {
				stdoutBytes += chunk.length;
				if (!stdioExceeded && stdoutBytes > maxStdio) {
					stdioExceeded = "stdout";
					startTeardown();
				}
			});

			child.stderr?.on("data", (chunk: Buffer) => {
				stderrBytes += chunk.length;
				if (!stdioExceeded) {
					stderrTail.push(chunk);
					if (stderrBytes > maxStdio) {
						stdioExceeded = "stderr";
						startTeardown();
					}
				}
			});

			child.once("error", (err) => {
				spawnError = err;
				if (!settled) {
					settled = true;
					resolveDone();
				}
			});

			child.once("close", (code, sig) => {
				closed = true;
				if (!exited) {
					exited = true;
					exitCode = code;
					exitSignal = sig;
				}
				if (!teardownStarted && !settled) {
					if (!isProcessOrGroupAlive(pid, pgid)) {
						settled = true;
						resolveDone();
					}
				}
			});

			child.once("exit", (code, sig) => {
				exited = true;
				exitCode = code;
				exitSignal = sig;
				if (teardownStarted || settled) return;
				if (closed && !isProcessOrGroupAlive(pid, pgid)) {
					settled = true;
					resolveDone();
					return;
				}
				// Wait briefly for inherited stdio EOF and kernel zombie reaping; if a grandchild
				// remains alive past orphanGraceMs, escalate and report orphan_child.
				const pollOrphan = () => {
					const deadline = Date.now() + orphanGraceMs;
					const tick = () => {
						if (settled || teardownStarted) return;
						if (closed && !isProcessOrGroupAlive(pid, pgid)) {
							settled = true;
							resolveDone();
							return;
						}
						if (Date.now() >= deadline) {
							settled = true;
							resolveDone();
							return;
						}
						orphanTimer = setTimeout(tick, 15);
					};
					orphanTimer = setTimeout(tick, 10);
				};
				pollOrphan();
			});

			// Also fail fast if markChild fails while the child is still running.
			void markChildPromise.then(() => {
				if (markChildError && !exited && !teardownStarted) {
					startTeardown();
				}
			});

			await donePromise;
			cleanupTimers();
			await markChildPromise;

			// Wait for any active teardown to complete and check group liveness.
			let groupDead: boolean;
			if (teardownPromise) {
				groupDead = await teardownPromise;
			} else if (spawnError && !exited) {
				groupDead = !isProcessOrGroupAlive(pid, pgid);
			} else {
				groupDead = !isProcessOrGroupAlive(pid, pgid);
			}

			// If markChild failed, we cannot safely confirm lease tracking -> uncertain effect.
			if (markChildError) {
				if (!teardownPromise && !groupDead) {
					groupDead = await teardownProcessGroup(child, pid, pgid, killGraceMs, killConfirmMs);
				}
				destroyPipes();
				return {
					status: "needs_you",
					code: groupDead ? "effect_uncertain" : "orphan_child",
					uncertainEffect: true,
					reason: `failed to record child PID ${pid} on lease: ${markChildError.message}`,
					...(exitCode !== null ? { exitCode } : {}),
					durationMs: elapsed(),
				};
			}

			// Handle timeout / abort (ALWAYS uncertain effects after spawn; orphan_child if group survived).
			if (timedOut) {
				return {
					status: "needs_you",
					code: groupDead ? "timeout_uncertain" : "orphan_child",
					uncertainEffect: true,
					reason: groupDead
						? `command '${adapter.adapterId}' timed out after ${adapter.effectiveTimeoutMs}ms and its process group was terminated`
						: `command '${adapter.adapterId}' timed out after ${adapter.effectiveTimeoutMs}ms and process group ${pgid} may still be alive`,
					...(exitCode !== null ? { exitCode } : {}),
					durationMs: elapsed(),
				};
			}

			if (aborted) {
				return {
					status: "needs_you",
					code: groupDead ? "abort_uncertain" : "orphan_child",
					uncertainEffect: true,
					reason: groupDead
						? `command '${adapter.adapterId}' was aborted and its process group was terminated`
						: `command '${adapter.adapterId}' was aborted and process group ${pgid} may still be alive`,
					...(exitCode !== null ? { exitCode } : {}),
					durationMs: elapsed(),
				};
			}

			// Handle bounded stdio overflow.
			if (stdioExceeded) {
				if (!groupDead) {
					return {
						status: "needs_you",
						code: "orphan_child",
						uncertainEffect: true,
						reason: `command '${adapter.adapterId}' exceeded ${stdioExceeded} limit (${maxStdio} bytes) and process group ${pgid} may still be alive`,
						...(exitCode !== null ? { exitCode } : {}),
						durationMs: elapsed(),
					};
				}
				return {
					status: "failed",
					code: "stdio_limit_exceeded",
					error: `command '${adapter.adapterId}' exceeded max ${stdioExceeded} bytes (${maxStdio})`,
					...(exitCode !== null ? { exitCode } : {}),
					stdoutBytes,
					stderrBytes,
					durationMs: elapsed(),
				};
			}

			// Handle surviving grandchild / unclosed inherited stdio after normal parent exit.
			if (!groupDead || !closed) {
				const orphanKilled = groupDead ? true : await teardownProcessGroup(child, pid, pgid, killGraceMs, killConfirmMs);
				destroyPipes();
				return {
					status: "needs_you",
					code: "orphan_child",
					uncertainEffect: true,
					reason: orphanKilled
						? `command '${adapter.adapterId}' exited while child/grandchild process group ${pgid} remained alive (terminated after grace period; outputs not collected)`
						: `command '${adapter.adapterId}' exited while child/grandchild process group ${pgid} may still be alive (outputs not collected)`,
					...(exitCode !== null ? { exitCode } : {}),
					durationMs: elapsed(),
				};
			}

			// Handle post-spawn error event.
			if (spawnError) {
				return {
					status: "failed",
					code: "spawn_error",
					error: `command '${adapter.adapterId}' process error: ${spawnError.message}`,
					stdoutBytes,
					stderrBytes,
					durationMs: elapsed(),
				};
			}

			// 10. Classify exit status: only exit 0 or declared rejectExitCodes may collect outputs.
			const rejectCodes = new Set(adapter.spec.rejectExitCodes ?? []);
			const isZeroExit = exitCode === 0;
			const isDeclaredRejectExit = exitCode !== null && rejectCodes.has(exitCode);

			if (!isZeroExit && !isDeclaredRejectExit) {
				const tail = stderrTail.text();
				const detail = exitSignal
					? `terminated by signal ${exitSignal}`
					: `exited with code ${exitCode ?? "null"}`;
				return {
					status: "failed",
					code: "command_failed",
					error: `command '${adapter.adapterId}' ${detail}${tail ? `: ${tail}` : ""}`,
					...(exitCode !== null ? { exitCode } : {}),
					stdoutBytes,
					stderrBytes,
					durationMs: elapsed(),
				};
			}

			// 11. Collect typed outputs through the real ArtifactStore (only after child & group confirmed exited).
			let outputPaths: Record<string, string> = {};
			if (Object.keys(declaredOutputs).length > 0) {
				const manifestRes = readOutputManifest(attemptDir, outDir);
				if (!manifestRes.ok) {
					return {
						status: "failed",
						code: manifestRes.code,
						error: manifestRes.message,
						exitCode: exitCode!,
						stdoutBytes,
						stderrBytes,
						durationMs: elapsed(),
					};
				}
				outputPaths = manifestRes.outputPaths;
			}

			const collected = await req.artifacts.collectAttemptOutputs({
				attemptId: req.identity.attemptId,
				nodeKey: req.identity.nodeKey,
				declaredOutputs,
				artifactTypes,
				defaultMaxBytes: adapter.effectiveMaxOutputBytes,
				attemptDir,
				outputPaths,
			});
			if (!collected.ok) {
				return {
					status: "failed",
					code: collected.code,
					error: collected.message,
					exitCode: exitCode!,
					stdoutBytes,
					stderrBytes,
					durationMs: elapsed(),
				};
			}

			const rejecting = firstRejectingVerdict(collected.verdicts);
			if (isDeclaredRejectExit && !rejecting) {
				return {
					status: "failed",
					code: "invalid_verdict",
					error: `command '${adapter.adapterId}' exited with rejectExitCode ${exitCode} without producing a rejecting VerdictRef`,
					exitCode: exitCode!,
					stdoutBytes,
					stderrBytes,
					durationMs: elapsed(),
				};
			}

			if (rejecting) {
				return {
					status: "rejected",
					outputs: collected.handles,
					verdicts: collected.verdicts,
					exitCode: exitCode!,
					stdoutBytes,
					stderrBytes,
					durationMs: elapsed(),
					reason: rejecting.reason ?? rejecting.summary,
				};
			}

			return {
				status: "done",
				outputs: collected.handles,
				verdicts: collected.verdicts,
				exitCode: exitCode!,
				stdoutBytes,
				stderrBytes,
				durationMs: elapsed(),
			};
		},
	};
}
