/**
 * E5-06: Trusted agent-role adapter runner (`AgentAdapterRunner`) routed through E6 `RunnerRegistry`.
 *
 * Pure Node stdlib + existing E5/E6 pure-Node modules (no host `@earendil-works/pi-*` or `typebox` imports).
 *
 * Construction for E5-07 integration:
 * ```ts
 * import { createAgentAdapterRunner } from "./agent.ts";
 * const agentRunner = createAgentAdapterRunner({ policy, repoRoot, snapshotsRoot });
 * ```
 *
 * Fake-executable fixture recipe for E5-09:
 * - Configure an operator local policy role with `runner: "cli:agy"` (or `"cli:claude"`),
 *   explicit `model: "cli:agy/<slug>"` (or `"cli:claude/<slug>"`), absolute `binaryPath` pointing
 *   to an owner-only/non-writable `.mjs` executable outside the repo, and explicit `envAllowlist`
 *   for any deterministic fixture control variables.
 * - `AgyRunner` / `ClaudeCliRunner` invoke the `.mjs` executable via `process.execPath` with no shell.
 * - The runner sets `cwd: req.attemptDir`, `readOnly: true`, `TMPDIR: <attemptDir>/tmp`,
 *   `PI_FACTORY_DEPTH: <depth + 1>`, and `PI_FACTORY_CHILD: "1"`, scrubbing ambient `process.env`.
 * - Approved prompt bytes are read from `bundle.snapshotDir` and framed with `[E5-AGENT-CONTRACT v1]`
 *   listing genuinely staged present input paths (`inputs={...}`), optional canonical
 *   `inputOutcomes={...}` (when supplied, sanitized with no artifact store paths), and declared output ports.
 * - The fake executable emits `{"v":1,"outputs":{"<port>":<value>}}` as the CLI result text:
 *   - For `cli:agy`: NDJSON `{"event":"result","result":{"conversation_id":"...","result":"<json>","status":"SUCCESS"}}`
 *   - For `cli:claude`: JSON `{"type":"result","session_id":"...","result":"<json>","is_error":false}`
 *
 * Trust and recovery invariants:
 * - Only approved roles from trusted local policy may run; forged `roleProfile`s, unknown roles,
 *   repo-supplied model/binary/runner/flag/env overrides, and unapproved substitutions fail closed before spawn.
 * - Enforces `PI_FACTORY_DEPTH` recursion guard, bounded prompt, bounded raw result, bounded per-port
 *   output, and bounded wall-clock timeout.
 * - Re-verifies bundle snapshot integrity and reads prompt bytes from `bundle.snapshotDir` with `O_NOFOLLOW`.
 * - Stages inputs and collects outputs atomically via the real `ArtifactStore` inside the caller-provided
 *   disjoint `req.attemptDir` (never inside `artifacts.rootDir`).
 * - Records child ownership via `req.lease.markChild(pid, pgid)`; never calls `req.lease.release`.
 * - Every invocation constructs a fresh `RunnerRegistry` via `createRegistry` (default: `createDefaultRunnerRegistry`)
 *   so scrubbed `env`, `PI_FACTORY_DEPTH`, `TMPDIR`, `binaryPath`, and `onSpawn` (for `lease.markChild`
 *   and exit verification) can never be bypassed by a pre-built registry.
 * - Never auto-retries; reports `timeout_uncertain`, `abort_uncertain`, `effect_uncertain`, and
 *   `orphan_child` with `uncertainEffect: true` so the scheduler holds leases until reconciled.
 */
import type { ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { parseCliModel } from "../../runners/external-cli.ts";
import { signalGroup } from "../../runners/pi-rpc.ts";
import { createDefaultRunnerRegistry, type DefaultRunnerRegistryOptions } from "../../runners/planner.ts";
import { RunnerRegistry, RunnerRegistryError, reservedNamespaceOf, sanitizeDiagnostic } from "../../runners/registry.ts";
import type { RegisteredRunner, RunnerResult } from "../../types.ts";
import { canonicalJson, type ArtifactFormat, type ArtifactTypeSpec, type SubGraphSpec } from "../types.ts";
import { verifyAdapterInputOutcomes, type SanitizedInputOutcome } from "./attempts.ts";
import { verifyDispatchedAdapterInputOutcomes } from "./scheduler.ts";
import { verifySnapshotDir } from "./bundle.ts";
import {
	MAX_ARTIFACT_BYTES_LIMIT,
	isPositiveBoundedInt,
	isVerdictRef,
	validateRelativeRepoPath,
	type AdapterExecutionResult,
	type AgentAdapterRunner,
	type AgentRunRequest,
	type ArtifactKind,
	type ExecutionBundle,
	type ResolvedAgentAdapter,
	type VerdictRef,
	type WorkflowLocalPolicy,
} from "./contracts.ts";
import { PolicyError, createAdapterResolver, isPathInside, validateLocalPolicy } from "./policy.ts";

export const AGENT_DEPTH_ENV_VAR = "PI_FACTORY_DEPTH";
export const AGENT_OUTPUT_FORMAT_VERSION = 1;
export const DEFAULT_MAX_RECURSION_DEPTH = 1;
export const MAX_RECURSION_DEPTH_LIMIT = 8;
export const DEFAULT_MAX_AGENT_RESULT_BYTES = 4 * 1024 * 1024;
export const MAX_AGENT_RESULT_BYTES_LIMIT = 16 * 1024 * 1024;
export const DEFAULT_AGENT_KILL_GRACE_MS = 1000;

const ALLOWED_AGENT_SPEC_KEYS = new Set([
	"id",
	"kind",
	"role",
	"prompt",
	"inputs",
	"outputs",
	"resource",
	"timeoutMs",
	"maxPromptBytes",
	"maxOutputBytes",
	"readOnly",
	"replayPolicy",
	"description",
]);

const FORBIDDEN_NODE_CONFIG_KEYS = new Set([
	"model",
	"binaryPath",
	"binary",
	"bin",
	"executable",
	"executablePath",
	"runner",
	"runnerId",
	"args",
	"extraArgs",
	"flags",
	"cliFlags",
	"env",
	"envAllowlist",
	"fallback",
	"fallbacks",
	"allowFallback",
	"provider",
	"prompt",
	"promptPath",
	"role",
	"roleProfile",
	"readOnly",
	"replayPolicy",
	"timeoutMs",
	"maxPromptBytes",
	"maxOutputBytes",
	"sessionFile",
	"thinking",
]);

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ENV_OVERRIDE_DENYLIST = new Set([
	AGENT_DEPTH_ENV_VAR,
	"PI_FACTORY_CHILD",
	"PI_FACTORY_AGY_BIN",
	"PI_FACTORY_CLAUDE_BIN",
	"PI_FACTORY_CODEX_BIN",
	"PI_FACTORY_PI_BIN",
	"TMPDIR",
]);
const SAFE_BASELINE_ENV_KEYS = ["PATH", "HOME", "LANG", "LC_ALL"] as const;
const NON_NEG_INT_RE = /^\d+$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const READ_CHUNK_BYTES = 64 * 1024;
const DEFAULT_BUILTIN_RUNNERS = new Set(["cli:agy", "cli:claude", "cli:codex", "pi"]);

const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0;
const OPEN_READ_FLAGS = fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK;
const OPEN_WRITE_NEW_FLAGS = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW;

const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });

export interface AgentRunnerOutputEnvelope {
	v: 1;
	outputs: Record<string, unknown>;
}

export interface AgentAdapterRunnerOptions {
	/** Trusted local policy loaded outside the repository (authoritative for roles, models, binaries, limits). */
	policy: WorkflowLocalPolicy;
	/** Optional repository root path to ensure binaries and attempt directories stay outside the checkout. */
	repoRoot?: string;
	/** Optional trusted private snapshots root passed to `verifySnapshotDir`. */
	snapshotsRoot?: string;
	/** Optional parent env source used for `PI_FACTORY_DEPTH` and `roleProfile.envAllowlist` (defaults to `process.env`). */
	env?: NodeJS.ProcessEnv;
	/** Maximum allowed `PI_FACTORY_DEPTH` before rejecting (default 1; integer in [1, 8]). */
	maxRecursionDepth?: number;
	/** Upper bound on raw agent response text bytes before JSON parsing (default 4 MiB, max 16 MiB). */
	maxResultBytes?: number;
	/** SIGTERM -> SIGKILL grace period in ms when tearing down timed-out/aborted runner children (default 1000). */
	killGraceMs?: number;
	/** Optional artifact type specifications merged strictly with bundle workflow/subgraph definitions. */
	artifactTypes?: Readonly<Record<string, ArtifactTypeSpec>>;
	/** Optional callback invoked when a runner spawns a child process (in addition to `req.lease.markChild`). */
	onSpawn?: (child: ChildProcess) => void;
	/** Optional injectable monotonic/epoch clock returning ms (defaults to `() => Date.now()`). */
	nowMs?: () => number;
	/**
	 * Optional injectable `RunnerRegistry` factory (defaults to `createDefaultRunnerRegistry`).
	 * Called per invocation with scrubbed `env` (`TMPDIR`, `PI_FACTORY_DEPTH`, `PI_FACTORY_CHILD`),
	 * trusted `binaryPath`, bounded timeouts, and `onSpawn` (for `lease.markChild` and exit checks).
	 * Pre-built registries are rejected so those invariants cannot be bypassed.
	 */
	createRegistry?: (opts: DefaultRunnerRegistryOptions) => RunnerRegistry;
}

export interface AgentAdapterRunnerInstance extends AgentAdapterRunner {
	run(req: AgentRunRequest): Promise<AdapterExecutionResult>;
}

function hasOwn(obj: object, key: string): boolean {
	return Object.prototype.hasOwnProperty.call(obj, key);
}

function setOwn<V>(obj: Record<string, V>, key: string, value: V): void {
	Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function errnoCode(error: unknown): string | undefined {
	return error && typeof error === "object" ? (error as NodeJS.ErrnoException).code : undefined;
}

function failed(code: string, error: string, durationMs: number, extra?: { exitCode?: number; stdoutBytes?: number; stderrBytes?: number }): AdapterExecutionResult {
	return {
		status: "failed",
		code,
		error: sanitizeDiagnostic(error, 600),
		...(extra?.exitCode !== undefined ? { exitCode: extra.exitCode } : {}),
		...(extra?.stdoutBytes !== undefined ? { stdoutBytes: extra.stdoutBytes } : {}),
		...(extra?.stderrBytes !== undefined ? { stderrBytes: extra.stderrBytes } : {}),
		durationMs: Math.max(0, durationMs),
	};
}

function needsYou(
	code: "quota_paused" | "effect_uncertain" | "timeout_uncertain" | "abort_uncertain" | "orphan_child",
	reason: string,
	uncertainEffect: boolean,
	durationMs: number,
	exitCode?: number,
): AdapterExecutionResult {
	return {
		status: "needs_you",
		code,
		reason: sanitizeDiagnostic(reason, 600),
		uncertainEffect,
		...(exitCode !== undefined ? { exitCode } : {}),
		durationMs: Math.max(0, durationMs),
	};
}

function isProcessGroupAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(-pid, 0);
		return true;
	} catch (error) {
		const code = errnoCode(error);
		if (code === "EPERM") return true;
	}
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return errnoCode(error) === "EPERM";
	}
}

async function waitForProcessGroupExit(pid: number, maxWaitMs: number): Promise<boolean> {
	const deadline = Date.now() + Math.max(0, maxWaitMs);
	while (isProcessGroupAlive(pid)) {
		if (Date.now() >= deadline) return false;
		await new Promise((r) => setTimeout(r, 20));
	}
	return true;
}

function checkRecursionDepth(env: NodeJS.ProcessEnv, maxDepth: number): { ok: true; depth: number } | { ok: false; message: string } {
	const raw = env[AGENT_DEPTH_ENV_VAR];
	if (raw === undefined) return { ok: true, depth: 0 };
	if (!NON_NEG_INT_RE.test(raw)) {
		return { ok: false, message: `invalid ${AGENT_DEPTH_ENV_VAR}=${JSON.stringify(raw)} (must be a non-negative integer < ${maxDepth})` };
	}
	const depth = Number(raw);
	if (!Number.isSafeInteger(depth) || depth >= maxDepth) {
		return { ok: false, message: `nested agent execution blocked (${AGENT_DEPTH_ENV_VAR}=${raw}, max=${maxDepth})` };
	}
	return { ok: true, depth };
}

function checkNoRepoOverrides(adapter: ResolvedAgentAdapter, bundle: ExecutionBundle): { ok: true } | { ok: false; code: string; message: string } {
	const spec = adapter.spec as unknown as Record<string, unknown>;
	if (!isPlainRecord(spec)) {
		return { ok: false, code: "invalid_adapter", message: "agent adapter spec must be a plain object" };
	}
	for (const key of Object.keys(spec)) {
		if (!ALLOWED_AGENT_SPEC_KEYS.has(key)) {
			return {
				ok: false,
				code: "repo_override_forbidden",
				message: `agent adapter '${adapter.adapterId}' contains forbidden override field '${key}'`,
			};
		}
	}
	if (spec.readOnly !== true) {
		return { ok: false, code: "read_only_required", message: `agent adapter '${adapter.adapterId}' must declare readOnly: true` };
	}
	if (spec.replayPolicy === "idempotent_only" || adapter.replayPolicy === ("idempotent_only" as string)) {
		return {
			ok: false,
			code: "replay_policy_forbidden",
			message: `agent adapter '${adapter.adapterId}' must not declare replayPolicy 'idempotent_only'`,
		};
	}

	const graphs: SubGraphSpec[] = [bundle.workflow, ...bundle.subgraphs.values()];
	for (const graph of graphs) {
		for (const node of graph.nodes) {
			if (node.kind !== "agent") continue;
			if (node.adapter !== adapter.adapterId) continue;
			if (node.readOnly === false) {
				return {
					ok: false,
					code: "read_only_required",
					message: `agent node '${node.id}' bound to adapter '${adapter.adapterId}' must remain readOnly`,
				};
			}
			if (isPlainRecord(node.config)) {
				for (const key of Object.keys(node.config)) {
					if (FORBIDDEN_NODE_CONFIG_KEYS.has(key)) {
						return {
							ok: false,
							code: "repo_override_forbidden",
							message: `agent node '${node.id}' config contains forbidden override field '${key}'`,
						};
					}
				}
			}
		}
	}
	return { ok: true };
}

function mergeArtifactTypes(
	bundle: ExecutionBundle,
	adapterId: string,
	overrideTypes: Readonly<Record<string, ArtifactTypeSpec>> | undefined,
): { ok: true; types: Record<string, ArtifactTypeSpec> } | { ok: false; code: string; message: string } {
	const merged: Record<string, ArtifactTypeSpec> = {};
	const apply = (source: Readonly<Record<string, ArtifactTypeSpec>> | undefined, label: string): { ok: true } | { ok: false; code: string; message: string } => {
		if (!source) return { ok: true };
		for (const [kind, spec] of Object.entries(source)) {
			if (!isPlainRecord(spec) || !isPositiveBoundedInt(spec.maxBytes, MAX_ARTIFACT_BYTES_LIMIT)) {
				return { ok: false, code: "invalid_artifact_type", message: `${label} defines invalid ArtifactTypeSpec for '${kind}'` };
			}
			const existing = hasOwn(merged, kind) ? merged[kind] : undefined;
			if (existing) {
				if (existing.format !== undefined && spec.format !== undefined && existing.format !== spec.format) {
					return { ok: false, code: "invalid_artifact_type", message: `conflicting format declarations for '${kind}'` };
				}
				setOwn(merged, kind, {
					...existing,
					...spec,
					maxBytes: Math.min(existing.maxBytes, spec.maxBytes),
					format: existing.format ?? spec.format,
				});
			} else {
				setOwn(merged, kind, { ...spec });
			}
		}
		return { ok: true };
	};

	const r1 = apply(bundle.workflow.artifacts, `workflow '${bundle.workflow.id}'`);
	if (!r1.ok) return r1;
	for (const sg of bundle.subgraphs.values()) {
		if (sg.adapters && hasOwn(sg.adapters, adapterId)) {
			const r2 = apply(sg.artifacts, `subgraph '${sg.id}'`);
			if (!r2.ok) return r2;
		}
	}
	const r3 = apply(overrideTypes, "options.artifactTypes");
	if (!r3.ok) return r3;
	return { ok: true, types: merged };
}

function validateModelBinding(
	runnerId: string,
	model: string | undefined,
): { ok: true; effectiveModel: string } | { ok: false; code: string; message: string } {
	if (model !== undefined) {
		if (typeof model !== "string" || model.length === 0 || CONTROL_CHAR_RE.test(model) || model.startsWith("-")) {
			return { ok: false, code: "role_model_mismatch", message: `role model ${JSON.stringify(model)} is invalid` };
		}
	}
	if (runnerId === "cli:agy" || runnerId === "cli:claude" || runnerId === "cli:codex") {
		const expectedBackend = runnerId.slice("cli:".length);
		if (model === undefined) {
			return { ok: true, effectiveModel: runnerId };
		}
		const parsed = parseCliModel(model);
		if (!parsed || parsed.backend !== expectedBackend) {
			return {
				ok: false,
				code: "role_model_mismatch",
				message: `role runner '${runnerId}' cannot use model '${model}' (cross-backend substitution forbidden)`,
			};
		}
		if (parsed.model !== undefined && (parsed.model.startsWith("-") || CONTROL_CHAR_RE.test(parsed.model))) {
			return {
				ok: false,
				code: "role_model_mismatch",
				message: `role model slug ${JSON.stringify(parsed.model)} is invalid`,
			};
		}
		return { ok: true, effectiveModel: model };
	}
	if (runnerId === "pi") {
		if (model === undefined) {
			return {
				ok: false,
				code: "role_model_unbound",
				message: "role using runner 'pi' must explicitly pin a model in trusted local policy",
			};
		}
		if (reservedNamespaceOf(model)) {
			return {
				ok: false,
				code: "role_model_mismatch",
				message: `role runner 'pi' cannot use reserved-namespace model '${model}'`,
			};
		}
		return { ok: true, effectiveModel: model };
	}
	if (model === undefined) {
		return {
			ok: false,
			code: "role_model_unbound",
			message: `role runner '${runnerId}' must explicitly pin a model in trusted local policy`,
		};
	}
	return { ok: true, effectiveModel: model };
}

function validateBinaryPath(
	binaryPath: string | undefined,
	forbiddenRoots: readonly string[],
	role?: string,
): { ok: true; binaryPath: string } | { ok: false; code: string; message: string } {
	if (binaryPath === undefined) {
		return {
			ok: false,
			code: "role_binary_unbound",
			message: role
				? `role '${role}' must explicitly pin an absolute binaryPath in trusted local policy`
				: "role must explicitly pin an absolute binaryPath in trusted local policy",
		};
	}
	if (typeof binaryPath !== "string" || binaryPath.length === 0 || !path.isAbsolute(binaryPath) || CONTROL_CHAR_RE.test(binaryPath)) {
		return { ok: false, code: "unsafe_path", message: `role binaryPath '${binaryPath}' must be an absolute path without control characters` };
	}
	for (const root of forbiddenRoots) {
		if (isPathInside(binaryPath, root)) {
			return { ok: false, code: "unsafe_path", message: `role binaryPath '${binaryPath}' must reside outside '${root}'` };
		}
	}
	let lst: fs.Stats;
	try {
		lst = fs.lstatSync(binaryPath);
	} catch (error) {
		return { ok: false, code: "binary_missing", message: `role binaryPath '${binaryPath}' is unavailable: ${errorMessage(error)}` };
	}
	let realBin: string;
	try {
		realBin = fs.realpathSync(binaryPath);
	} catch (error) {
		return { ok: false, code: "unsafe_path", message: `failed to resolve role binaryPath '${binaryPath}': ${errorMessage(error)}` };
	}
	for (const root of forbiddenRoots) {
		if (isPathInside(realBin, root)) {
			return { ok: false, code: "unsafe_path", message: `resolved role binaryPath '${realBin}' must reside outside '${root}'` };
		}
	}
	let st: fs.Stats;
	try {
		st = lst.isSymbolicLink() ? fs.statSync(realBin) : lst;
	} catch (error) {
		return { ok: false, code: "binary_missing", message: `failed to stat role binaryPath '${binaryPath}': ${errorMessage(error)}` };
	}
	if (!st.isFile()) {
		return { ok: false, code: "unsafe_path", message: `role binaryPath '${binaryPath}' must be a regular file` };
	}
	if ((st.mode & 0o022) !== 0) {
		return { ok: false, code: "unsafe_path", message: `role binaryPath '${binaryPath}' must not be group- or world-writable` };
	}
	if (!/\.(?:m?js)$/i.test(realBin)) {
		try {
			fs.accessSync(realBin, fs.constants.X_OK);
		} catch {
			return { ok: false, code: "unsafe_path", message: `role binaryPath '${binaryPath}' is not executable` };
		}
	}
	return { ok: true, binaryPath: path.resolve(binaryPath) };
}

function getRunnerConfiguredBinary(runner: RegisteredRunner): string | undefined {
	const rec = runner as unknown as { binary?: () => string; piBin?: string };
	if (typeof rec.binary === "function") {
		try {
			const b = rec.binary();
			return typeof b === "string" && b.length > 0 ? b : undefined;
		} catch {
			return undefined;
		}
	}
	if (typeof rec.piBin === "string" && rec.piBin.length > 0) {
		return rec.piBin;
	}
	return undefined;
}

function preparePrivateAttemptDir(
	attemptDir: string,
	forbiddenRoots: readonly string[],
): { ok: true; attemptDir: string; tmpDir: string } | { ok: false; code: string; message: string } {
	if (typeof attemptDir !== "string" || attemptDir.length === 0 || !path.isAbsolute(attemptDir) || CONTROL_CHAR_RE.test(attemptDir)) {
		return { ok: false, code: "path_escape", message: "attemptDir must be an absolute non-empty path without control characters" };
	}
	const resolvedAttempt = path.resolve(attemptDir);
	for (const root of forbiddenRoots) {
		const resolvedRoot = path.resolve(root);
		if (isPathInside(resolvedAttempt, resolvedRoot) || isPathInside(resolvedRoot, resolvedAttempt)) {
			return { ok: false, code: "path_escape", message: `attemptDir '${attemptDir}' must not overlap '${root}'` };
		}
	}

	const checkDir = (dirPath: string): { ok: true; exists: boolean } | { ok: false; code: string; message: string } => {
		let st: fs.Stats | undefined;
		try {
			st = fs.lstatSync(dirPath, { throwIfNoEntry: false });
		} catch (error) {
			return { ok: false, code: "unsafe_path", message: `failed to stat '${dirPath}': ${errorMessage(error)}` };
		}
		if (!st) return { ok: true, exists: false };
		if (st.isSymbolicLink() || !st.isDirectory()) {
			return { ok: false, code: "unsafe_path", message: `attempt directory '${dirPath}' must be a regular directory (not a symlink)` };
		}
		if ((st.mode & 0o077) !== 0) {
			return { ok: false, code: "unsafe_path", message: `attempt directory '${dirPath}' must be owner-only (0700)` };
		}
		if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
			return { ok: false, code: "unsafe_path", message: `attempt directory '${dirPath}' must be owned by the current user` };
		}
		return { ok: true, exists: true };
	};

	const existing = checkDir(resolvedAttempt);
	if (!existing.ok) return existing;
	if (!existing.exists) {
		try {
			fs.mkdirSync(resolvedAttempt, { recursive: true, mode: 0o700 });
			fs.chmodSync(resolvedAttempt, 0o700);
		} catch (error) {
			return { ok: false, code: "io_error", message: `failed to create attemptDir '${resolvedAttempt}': ${errorMessage(error)}` };
		}
	}
	const after = checkDir(resolvedAttempt);
	if (!after.ok) return after;

	const tmpDir = path.join(resolvedAttempt, "tmp");
	const tmpExisting = checkDir(tmpDir);
	if (!tmpExisting.ok) return tmpExisting;
	if (!tmpExisting.exists) {
		try {
			fs.mkdirSync(tmpDir, { mode: 0o700 });
			fs.chmodSync(tmpDir, 0o700);
		} catch (error) {
			return { ok: false, code: "io_error", message: `failed to create attempt tmp dir: ${errorMessage(error)}` };
		}
	}
	return { ok: true, attemptDir: resolvedAttempt, tmpDir };
}

function readApprovedPrompt(
	bundle: ExecutionBundle,
	promptRelPath: string,
	expectedSha256: string,
	maxPromptBytes: number,
): { ok: true; text: string } | { ok: false; code: string; message: string } {
	const pathErr = validateRelativeRepoPath(promptRelPath);
	if (pathErr) {
		return { ok: false, code: "unsafe_path", message: `invalid prompt path '${promptRelPath}': ${pathErr}` };
	}
	const manifestEntry = bundle.manifest.files.find((f) => f.relPath === promptRelPath && f.role === "prompt");
	if (!manifestEntry) {
		return { ok: false, code: "missing_file", message: `prompt '${promptRelPath}' is missing from bundle manifest` };
	}
	if (manifestEntry.sha256 !== expectedSha256) {
		return { ok: false, code: "bundle_tampered", message: `prompt '${promptRelPath}' sha256 disagrees with manifest` };
	}
	if (manifestEntry.bytes > maxPromptBytes) {
		return {
			ok: false,
			code: "prompt_too_large",
			message: `prompt '${promptRelPath}' (${manifestEntry.bytes} bytes) exceeds maxPromptBytes (${maxPromptBytes})`,
		};
	}

	const fullPath = path.join(bundle.snapshotDir, promptRelPath);
	let realExpected: string;
	try {
		realExpected = path.join(fs.realpathSync(bundle.snapshotDir), promptRelPath);
	} catch (error) {
		return { ok: false, code: "bundle_tampered", message: `failed to resolve snapshotDir: ${errorMessage(error)}` };
	}

	let fd: number;
	try {
		fd = fs.openSync(fullPath, OPEN_READ_FLAGS);
	} catch (error) {
		const code = errnoCode(error);
		return {
			ok: false,
			code: code === "ELOOP" ? "symlink" : "bundle_tampered",
			message: `failed to open snapshot prompt '${promptRelPath}': ${errorMessage(error)}`,
		};
	}
	try {
		const fst = fs.fstatSync(fd);
		if (!fst.isFile()) {
			return { ok: false, code: "unsafe_path", message: `snapshot prompt '${promptRelPath}' is not a regular file` };
		}
		if ((fst.mode & 0o077) !== 0) {
			return { ok: false, code: "unsafe_path", message: `snapshot prompt '${promptRelPath}' must have owner-only permissions` };
		}
		if (fst.nlink !== 1) {
			return { ok: false, code: "unsafe_path", message: `snapshot prompt '${promptRelPath}' must not be hard-linked` };
		}
		if (process.platform === "linux") {
			const fdPath = fs.readlinkSync(`/proc/self/fd/${fd}`);
			if (fdPath !== realExpected) {
				return { ok: false, code: "path_escape", message: `snapshot prompt descriptor escaped expected path` };
			}
		}
		if (fst.size > maxPromptBytes) {
			return {
				ok: false,
				code: "prompt_too_large",
				message: `prompt '${promptRelPath}' (${fst.size} bytes) exceeds maxPromptBytes (${maxPromptBytes})`,
			};
		}
		const hash = createHash("sha256");
		const chunks: Buffer[] = [];
		const scratch = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, Math.max(1, maxPromptBytes + 1)));
		let total = 0;
		for (;;) {
			const toRead = Math.min(scratch.byteLength, maxPromptBytes - total + 1);
			const n = fs.readSync(fd, scratch, 0, toRead, null);
			if (n === 0) break;
			total += n;
			if (total > maxPromptBytes) {
				return {
					ok: false,
					code: "prompt_too_large",
					message: `prompt '${promptRelPath}' exceeded maxPromptBytes (${maxPromptBytes}) while reading`,
				};
			}
			const slice = scratch.subarray(0, n);
			hash.update(slice);
			chunks.push(Buffer.from(slice));
		}
		if (total !== manifestEntry.bytes) {
			return { ok: false, code: "bundle_tampered", message: `prompt '${promptRelPath}' size mismatch (${total} !== ${manifestEntry.bytes})` };
		}
		const digest = hash.digest("hex");
		if (digest !== expectedSha256) {
			return { ok: false, code: "hash_mismatch", message: `prompt '${promptRelPath}' sha256 mismatch` };
		}
		const rawBytes = Buffer.concat(chunks, total);
		let text: string;
		try {
			text = utf8FatalDecoder.decode(rawBytes);
		} catch {
			return { ok: false, code: "invalid_prompt", message: `prompt '${promptRelPath}' must be valid UTF-8` };
		}
		if (text.includes("\0")) {
			return { ok: false, code: "invalid_prompt", message: `prompt '${promptRelPath}' must not contain NUL bytes` };
		}
		return { ok: true, text };
	} catch (error) {
		return { ok: false, code: "bundle_tampered", message: `failed reading snapshot prompt '${promptRelPath}': ${errorMessage(error)}` };
	} finally {
		fs.closeSync(fd);
	}
}

function buildScrubbedChildEnv(
	sourceEnv: NodeJS.ProcessEnv,
	envAllowlist: readonly string[] | undefined,
	tmpDir: string,
	nextDepth: number,
): NodeJS.ProcessEnv {
	// Explicitly mask every key in process.env so external-cli.ts/pi-rpc.ts cannot leak ambient vars
	// when spreading `{ ...process.env, ...runnerOpts.env, PI_FACTORY_CHILD: "1" }`.
	const childEnv: NodeJS.ProcessEnv = {};
	for (const key of Object.keys(process.env)) {
		childEnv[key] = undefined;
	}
	for (const key of SAFE_BASELINE_ENV_KEYS) {
		const value = sourceEnv[key];
		if (typeof value === "string") {
			childEnv[key] = value;
		}
	}
	if (envAllowlist) {
		for (const key of envAllowlist) {
			if (ENV_OVERRIDE_DENYLIST.has(key)) continue;
			const value = sourceEnv[key];
			if (typeof value === "string") {
				childEnv[key] = value;
			}
		}
	}
	for (const key of ENV_OVERRIDE_DENYLIST) {
		childEnv[key] = undefined;
	}
	childEnv.TMPDIR = tmpDir;
	childEnv[AGENT_DEPTH_ENV_VAR] = String(nextDepth);
	childEnv.PI_FACTORY_CHILD = "1";
	return childEnv;
}

function buildFramedPrompt(
	approvedPrompt: string,
	attemptId: string,
	stagedPaths: Readonly<Record<string, string>>,
	declaredOutputs: Readonly<Record<string, ArtifactKind>>,
	inputOutcomes?: Readonly<Record<string, SanitizedInputOutcome>>,
): string {
	const lines = [
		approvedPrompt.replace(/\s+$/, ""),
		"",
		`[E5-AGENT-CONTRACT v${AGENT_OUTPUT_FORMAT_VERSION}]`,
		`attempt=${attemptId}`,
		`inputs=${canonicalJson(stagedPaths)}`,
	];
	if (inputOutcomes !== undefined) {
		lines.push(`inputOutcomes=${canonicalJson(inputOutcomes)}`);
	}
	lines.push(
		`outputs=${canonicalJson(declaredOutputs)}`,
		`Return ONLY valid JSON: {"v":${AGENT_OUTPUT_FORMAT_VERSION},"outputs":{...}}`,
	);
	return lines.join("\n");
}

function parseOutputEnvelope(
	rawText: string,
	declaredOutputs: Readonly<Record<string, ArtifactKind>>,
	artifactTypes: Readonly<Record<string, ArtifactTypeSpec>>,
	effectiveMaxOutputBytes: number,
	maxResultBytes: number,
):
	| { ok: true; serialized: Array<{ port: string; fileName: string; bytes: Buffer; verdict?: VerdictRef }> }
	| { ok: false; code: string; message: string } {
	const rawBytes = Buffer.byteLength(rawText, "utf8");
	if (rawBytes > maxResultBytes) {
		return {
			ok: false,
			code: "result_too_large",
			message: `agent result size (${rawBytes} bytes) exceeds limit (${maxResultBytes} bytes)`,
		};
	}
	const trimmed = rawText.trim();
	if (trimmed.length === 0) {
		return { ok: false, code: "empty_output", message: "agent exited successfully with empty output" };
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch (error) {
		return { ok: false, code: "malformed_output", message: `agent output is not valid JSON: ${errorMessage(error)}` };
	}
	if (!isPlainRecord(parsed)) {
		return { ok: false, code: "malformed_output", message: "agent output must be a JSON object" };
	}
	for (const key of Object.keys(parsed)) {
		if (DANGEROUS_KEYS.has(key) || (key !== "v" && key !== "outputs")) {
			return { ok: false, code: "malformed_output", message: `agent output contains unexpected top-level key '${key}'` };
		}
	}
	if (!hasOwn(parsed, "v") || parsed.v !== AGENT_OUTPUT_FORMAT_VERSION) {
		return { ok: false, code: "malformed_output", message: `agent output 'v' must equal ${AGENT_OUTPUT_FORMAT_VERSION}` };
	}
	if (!hasOwn(parsed, "outputs") || !isPlainRecord(parsed.outputs)) {
		return { ok: false, code: "malformed_output", message: "agent output 'outputs' must be a plain object" };
	}

	const outputsObj = parsed.outputs;
	for (const port of Object.keys(outputsObj)) {
		if (DANGEROUS_KEYS.has(port) || !hasOwn(declaredOutputs, port)) {
			return { ok: false, code: "extra_output", message: `agent output includes undeclared port '${port}'` };
		}
	}

	const serialized: Array<{ port: string; fileName: string; bytes: Buffer; verdict?: VerdictRef }> = [];
	for (const [port, kind] of Object.entries(declaredOutputs)) {
		if (!hasOwn(outputsObj, port) || outputsObj[port] === undefined) {
			return { ok: false, code: "missing_output", message: `agent output is missing declared port '${port}'` };
		}
		const value = outputsObj[port];
		const typeSpec = hasOwn(artifactTypes, kind) ? artifactTypes[kind] : undefined;
		const format: ArtifactFormat | undefined = typeSpec?.format;
		const portMaxBytes = Math.min(effectiveMaxOutputBytes, typeSpec?.maxBytes ?? effectiveMaxOutputBytes);

		let bytes: Buffer;
		let verdict: VerdictRef | undefined;
		let ext: string;

		if (kind === "VerdictRef") {
			if (!isVerdictRef(value)) {
				return { ok: false, code: "invalid_verdict", message: `output port '${port}' failed VerdictRef schema validation` };
			}
			try {
				bytes = Buffer.from(canonicalJson(value), "utf8");
			} catch (error) {
				return { ok: false, code: "invalid_verdict", message: `output port '${port}' VerdictRef is not serializable: ${errorMessage(error)}` };
			}
			verdict = value;
			ext = ".json";
		} else if (format === "text") {
			if (typeof value !== "string") {
				return { ok: false, code: "malformed_output", message: `output port '${port}' (format 'text') must be a string` };
			}
			bytes = Buffer.from(value, "utf8");
			ext = ".txt";
		} else if (format === "binary") {
			if (typeof value !== "string") {
				return { ok: false, code: "malformed_output", message: `output port '${port}' (format 'binary') must be a string` };
			}
			bytes = Buffer.from(value, "utf8");
			ext = ".bin";
		} else if (format === "json") {
			try {
				bytes = Buffer.from(canonicalJson(value), "utf8");
			} catch (error) {
				return { ok: false, code: "malformed_output", message: `output port '${port}' (format 'json') is not valid JSON: ${errorMessage(error)}` };
			}
			ext = ".json";
		} else if (typeof value === "string") {
			bytes = Buffer.from(value, "utf8");
			ext = ".txt";
		} else {
			try {
				bytes = Buffer.from(canonicalJson(value), "utf8");
			} catch (error) {
				return { ok: false, code: "malformed_output", message: `output port '${port}' is not canonically serializable: ${errorMessage(error)}` };
			}
			ext = ".json";
		}

		if (bytes.byteLength > portMaxBytes) {
			return {
				ok: false,
				code: "size_exceeded",
				message: `output port '${port}' (${bytes.byteLength} bytes) exceeds limit (${portMaxBytes} bytes)`,
			};
		}

		serialized.push({ port, fileName: `${port}${ext}`, bytes, verdict });
	}
	return { ok: true, serialized };
}

function writeNewFileSync(filePath: string, data: Buffer): void {
	const fd = fs.openSync(filePath, OPEN_WRITE_NEW_FLAGS, 0o600);
	try {
		let offset = 0;
		while (offset < data.byteLength) {
			const n = fs.writeSync(fd, data, offset, data.byteLength - offset);
			if (n <= 0) throw new Error("short write returned 0 bytes");
			offset += n;
		}
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
}

export class DefaultAgentAdapterRunner implements AgentAdapterRunnerInstance {
	private readonly policy: WorkflowLocalPolicy;
	private readonly repoRoot?: string;
	private readonly snapshotsRoot?: string;
	private readonly envSource?: NodeJS.ProcessEnv;
	private readonly maxRecursionDepth: number;
	private readonly maxResultBytes: number;
	private readonly killGraceMs: number;
	private readonly artifactTypes?: Readonly<Record<string, ArtifactTypeSpec>>;
	private readonly onSpawn?: (child: ChildProcess) => void;
	private readonly nowMs: () => number;
	private readonly createRegistry: (opts: DefaultRunnerRegistryOptions) => RunnerRegistry;
	private readonly hasCustomCreateRegistry: boolean;

	constructor(options: AgentAdapterRunnerOptions) {
		if (hasOwn(options as unknown as object, "registry") && (options as unknown as { registry?: unknown }).registry !== undefined) {
			throw new PolicyError(
				"registry_bypass_forbidden",
				"pre-built 'registry' option is forbidden; use 'createRegistry' so scrubbed env, depth, markChild, and exit checks always apply",
			);
		}
		const validated = validateLocalPolicy(options.policy);
		if (!validated.ok) {
			throw new PolicyError(validated.code, validated.message);
		}
		this.policy = validated.policy;
		this.repoRoot = options.repoRoot ? path.resolve(options.repoRoot) : undefined;
		this.snapshotsRoot = options.snapshotsRoot ? path.resolve(options.snapshotsRoot) : undefined;
		this.envSource = options.env;

		const depth = options.maxRecursionDepth ?? DEFAULT_MAX_RECURSION_DEPTH;
		if (!isPositiveBoundedInt(depth, MAX_RECURSION_DEPTH_LIMIT)) {
			throw new PolicyError("unsafe_limit", `maxRecursionDepth must be an integer in [1, ${MAX_RECURSION_DEPTH_LIMIT}]`);
		}
		this.maxRecursionDepth = depth;

		const resultLimit = options.maxResultBytes ?? DEFAULT_MAX_AGENT_RESULT_BYTES;
		if (!isPositiveBoundedInt(resultLimit, MAX_AGENT_RESULT_BYTES_LIMIT)) {
			throw new PolicyError("unsafe_limit", `maxResultBytes must be an integer in [1, ${MAX_AGENT_RESULT_BYTES_LIMIT}]`);
		}
		this.maxResultBytes = resultLimit;

		const grace = options.killGraceMs ?? DEFAULT_AGENT_KILL_GRACE_MS;
		if (!isPositiveBoundedInt(grace, 60_000)) {
			throw new PolicyError("unsafe_limit", "killGraceMs must be a positive integer in [1, 60000]");
		}
		this.killGraceMs = grace;

		this.artifactTypes = options.artifactTypes;
		this.onSpawn = options.onSpawn;
		this.nowMs = options.nowMs ?? (() => Date.now());
		this.hasCustomCreateRegistry = options.createRegistry !== undefined;
		this.createRegistry = options.createRegistry ?? createDefaultRunnerRegistry;
	}

	async run(req: AgentRunRequest): Promise<AdapterExecutionResult> {
		const startMs = this.nowMs();
		const elapsed = () => Math.max(0, this.nowMs() - startMs);

		// 1. Pre-spawn cancellation check.
		if (req.signal?.aborted) {
			return failed("cancelled_before_spawn", "agent invocation aborted before start", elapsed());
		}

		// 2. Recursion depth guard.
		const sourceEnv = this.envSource ?? process.env;
		const depthCheck = checkRecursionDepth(sourceEnv, this.maxRecursionDepth);
		if (!depthCheck.ok) {
			return failed("recursion_depth_exceeded", depthCheck.message, elapsed());
		}

		// 3. Structural request & identity checks.
		if (!req.adapter || req.adapter.kind !== "agent" || !req.adapter.spec || req.adapter.spec.kind !== "agent") {
			return failed("invalid_adapter", "request adapter must be a resolved agent adapter", elapsed());
		}
		if (!req.bundle || req.bundle.manifest.isolation !== "read_research") {
			return failed("isolation_violation", "agent adapters require a read_research execution bundle", elapsed());
		}
		if (
			!req.identity ||
			req.identity.flowId !== req.artifacts.flowId ||
			req.identity.bundleSha256 !== req.bundle.manifest.bundleSha256 ||
			req.identity.policySha256 !== this.policy.policySha256
		) {
			return failed("identity_mismatch", "attempt identity does not match bundle, policy, or artifact store flowId", elapsed());
		}

		// 4. Reject repository overrides and non-readOnly / auto-replay declarations.
		const overrideCheck = checkNoRepoOverrides(req.adapter, req.bundle);
		if (!overrideCheck.ok) {
			return failed(overrideCheck.code, overrideCheck.message, elapsed());
		}

		// 5. Re-resolve strictly against trusted local policy (no unapproved role/model/binary substitution).
		let fresh: ResolvedAgentAdapter;
		try {
			const resolved = createAdapterResolver(this.policy, this.repoRoot).resolve(req.adapter.spec, req.bundle);
			if (resolved.kind !== "agent") {
				return failed("invalid_adapter", `expected agent adapter for '${req.adapter.adapterId}'`, elapsed());
			}
			fresh = resolved;
		} catch (error) {
			if (error instanceof PolicyError) {
				return failed(error.code, error.message, elapsed());
			}
			return failed("policy_error", errorMessage(error), elapsed());
		}

		if (
			fresh.adapterId !== req.adapter.adapterId ||
			fresh.promptRelPath !== req.adapter.promptRelPath ||
			fresh.promptSha256 !== req.adapter.promptSha256 ||
			canonicalJson(fresh.roleProfile) !== canonicalJson(req.adapter.roleProfile)
		) {
			return failed(
				"role_profile_mismatch",
				`request adapter '${req.adapter.adapterId}' roleProfile or prompt binding does not match trusted local policy`,
				elapsed(),
			);
		}

		const bundleAdapter = req.bundle.adapters.get(req.adapter.adapterId);
		if (!bundleAdapter || bundleAdapter.kind !== "agent") {
			return failed("adapter_not_in_bundle", `agent adapter '${req.adapter.adapterId}' is not present in bundle`, elapsed());
		}
		if (
			bundleAdapter.promptSha256 !== fresh.promptSha256 ||
			bundleAdapter.promptRelPath !== fresh.promptRelPath ||
			canonicalJson(bundleAdapter.spec) !== canonicalJson(fresh.spec) ||
			canonicalJson(bundleAdapter.roleProfile) !== canonicalJson(fresh.roleProfile)
		) {
			return failed("role_profile_mismatch", `bundle adapter '${req.adapter.adapterId}' disagrees with trusted local policy`, elapsed());
		}

		const effectiveTimeoutMs = Math.min(fresh.effectiveTimeoutMs, req.adapter.effectiveTimeoutMs, this.policy.limits.maxAdapterTimeoutMs);
		const effectiveMaxPromptBytes = Math.min(
			fresh.effectiveMaxPromptBytes,
			req.adapter.effectiveMaxPromptBytes,
			this.policy.limits.maxPromptBytes,
		);
		const effectiveMaxOutputBytes = Math.min(
			fresh.effectiveMaxOutputBytes,
			req.adapter.effectiveMaxOutputBytes,
			this.policy.limits.maxArtifactBytes,
		);
		const roleProfile = fresh.roleProfile;

		// 6. Validate runner + model binding (reject cross-backend or unpinned substitutions).
		if (!this.hasCustomCreateRegistry && !DEFAULT_BUILTIN_RUNNERS.has(roleProfile.runner)) {
			return failed(
				"runner_unavailable",
				`role '${roleProfile.role}' requires runner '${roleProfile.runner}' which is not in the default registry`,
				elapsed(),
			);
		}
		const modelCheck = validateModelBinding(roleProfile.runner, roleProfile.model);
		if (!modelCheck.ok) {
			return failed(modelCheck.code, modelCheck.message, elapsed());
		}
		const effectiveModel = modelCheck.effectiveModel;

		// 6b. Verify scheduler-issued dispatch binding BEFORE touching attemptDir, staging, or spawn.
		const requestedAttemptDir = req.attemptDir;
		const dispatchRes = verifyDispatchedAdapterInputOutcomes({
			identity: req.identity,
			adapterKind: "agent",
			adapterId: fresh.adapterId,
			bundle: req.bundle,
			artifacts: req.artifacts,
			attemptDir: requestedAttemptDir,
			inputs: req.inputs,
			inputOutcomes: req.inputOutcomes,
		});
		if (!dispatchRes.ok) {
			return failed(dispatchRes.code, dispatchRes.message, elapsed());
		}
		const verifiedIdentity = dispatchRes.identity;
		const verifiedInputs = dispatchRes.inputs;
		const verifiedInputOutcomes = dispatchRes.inputOutcomes;

		// 7. Verify attemptDir is private and disjoint from store/snapshot/repo.
		const forbiddenAttemptRoots = [req.artifacts.rootDir, req.bundle.snapshotDir, ...(this.repoRoot ? [this.repoRoot] : [])];
		const dirRes = preparePrivateAttemptDir(requestedAttemptDir, forbiddenAttemptRoots);
		if (!dirRes.ok) {
			return failed(dirRes.code, dirRes.message, elapsed());
		}

		// 8. Require and verify pinned role binaryPath is safe and outside repo/snapshot/store/attemptDir.
		const forbiddenBinRoots = [
			req.bundle.snapshotDir,
			req.artifacts.rootDir,
			dirRes.attemptDir,
			...(this.repoRoot ? [this.repoRoot] : []),
		];
		const binCheck = validateBinaryPath(roleProfile.binaryPath, forbiddenBinRoots, roleProfile.role);
		if (!binCheck.ok) {
			return failed(binCheck.code, binCheck.message, elapsed());
		}
		const pinnedBinaryPath = binCheck.binaryPath;

		// 9. Re-verify bundle snapshot integrity before reading prompt or spawning.
		const intact = req.bundle.verifyIntact();
		if (!intact.ok) {
			return failed(intact.code, intact.message, elapsed());
		}
		if (this.snapshotsRoot) {
			const snapCheck = verifySnapshotDir(req.bundle.snapshotDir, req.bundle.manifest, this.snapshotsRoot);
			if (!snapCheck.ok) {
				return failed(snapCheck.code, snapCheck.message, elapsed());
			}
		}

		// 10. Merge ArtifactTypeSpecs strictly (no loosening of limits).
		const mergedTypes = mergeArtifactTypes(req.bundle, fresh.adapterId, this.artifactTypes);
		if (!mergedTypes.ok) {
			return failed(mergedTypes.code, mergedTypes.message, elapsed());
		}
		const artifactTypes = mergedTypes.types;

		// 11. Resolve and strictly verify E6 runner binding BEFORE staging/spawning.
		let spawnedChild: ChildProcess | undefined;
		let spawnedPid: number | undefined;
		let markChildError: Error | undefined;
		const markPromises: Promise<void>[] = [];

		const onSpawnHandler = (child: ChildProcess) => {
			spawnedChild = child;
			if (typeof child.pid === "number" && child.pid > 0) {
				const pid = child.pid;
				spawnedPid = pid;
				// Run lease.markChild first, and always invoke onChildSpawned even if lease registration fails
				// (covering both unleased runs and failed lease registration).
				const p = (async () => {
					let leaseErr: Error | undefined;
					if (req.lease) {
						try {
							await req.lease.markChild(pid, pid);
						} catch (err) {
							leaseErr = err instanceof Error ? err : new Error(String(err));
						}
					}
					let attemptErr: Error | undefined;
					if (req.onChildSpawned) {
						try {
							await req.onChildSpawned(pid, pid);
						} catch (err) {
							attemptErr = err instanceof Error ? err : new Error(String(err));
						}
					}
					if (leaseErr ?? attemptErr) {
						markChildError = markChildError ?? leaseErr ?? attemptErr;
					}
				})();
				markPromises.push(p);
			}
			try {
				this.onSpawn?.(child);
			} catch {
				// Observer errors must not break lifecycle tracking.
			}
		};

		const childEnv = buildScrubbedChildEnv(sourceEnv, roleProfile.envAllowlist, dirRes.tmpDir, depthCheck.depth + 1);
		const cliBinaryPath =
			roleProfile.runner === "cli:agy"
				? { agy: pinnedBinaryPath }
				: roleProfile.runner === "cli:claude"
					? { claude: pinnedBinaryPath }
					: roleProfile.runner === "cli:codex"
						? { codex: pinnedBinaryPath }
						: undefined;
		const registry: RunnerRegistry = this.createRegistry({
			cliOptions: {
				binaryPath: cliBinaryPath,
				env: childEnv,
				defaultTimeoutMs: effectiveTimeoutMs,
				defaultIdleTimeoutMs: effectiveTimeoutMs,
				killGraceMs: this.killGraceMs,
				onSpawn: onSpawnHandler,
			},
			piOptions: {
				...(roleProfile.runner === "pi" ? { piBin: pinnedBinaryPath } : {}),
				env: childEnv,
				defaultTimeoutMs: effectiveTimeoutMs,
				defaultIdleTimeoutMs: effectiveTimeoutMs,
				onSpawn: onSpawnHandler,
			},
		});

		let resolvedRunner: RegisteredRunner;
		try {
			resolvedRunner = registry.resolve(effectiveModel);
		} catch (error) {
			const code = error instanceof RunnerRegistryError ? "runner_mismatch" : "runner_unavailable";
			return failed(code, errorMessage(error), elapsed());
		}
		if (resolvedRunner.id !== roleProfile.runner) {
			return failed(
				"runner_mismatch",
				`model '${effectiveModel}' resolved to runner '${resolvedRunner.id}', expected '${roleProfile.runner}'`,
				elapsed(),
			);
		}
		const configuredBin = getRunnerConfiguredBinary(resolvedRunner);
		if (!configuredBin || !path.isAbsolute(configuredBin) || path.resolve(configuredBin) !== pinnedBinaryPath) {
			return failed(
				"binary_mismatch",
				`runner '${resolvedRunner.id}' binary '${configuredBin ?? "(unreported)"}' does not match role binaryPath '${pinnedBinaryPath}'`,
				elapsed(),
			);
		}

		// 12. Read approved prompt bytes from bundle snapshot (never from working tree).
		const promptRead = readApprovedPrompt(req.bundle, fresh.promptRelPath, fresh.promptSha256, effectiveMaxPromptBytes);
		if (!promptRead.ok) {
			return failed(promptRead.code, promptRead.message, elapsed());
		}

		// 13. Verify optional BranchInputOutcome entries and stage ONLY genuinely present typed inputs.
		const stageMaxBytes = Math.min(
			req.bundle.manifest.effectiveLimits.maxArtifactBytes ?? this.policy.limits.maxArtifactBytes,
			this.policy.limits.maxArtifactBytes,
		);
		const outcomesRes = await verifyAdapterInputOutcomes({
			bundle: req.bundle,
			artifacts: req.artifacts,
			flowId: verifiedIdentity.flowId,
			nodeKey: verifiedIdentity.nodeKey,
			adapterId: fresh.adapterId,
			adapterKind: "agent",
			inputs: verifiedInputs,
			inputOutcomes: verifiedInputOutcomes,
			declaredInputs: fresh.spec.inputs,
			artifactTypes,
			defaultMaxBytes: stageMaxBytes,
		});
		if (!outcomesRes.ok) {
			return failed(outcomesRes.code, outcomesRes.message, elapsed());
		}
		const staged = await req.artifacts.stageAttemptInputs({
			attemptDir: dirRes.attemptDir,
			inputs: verifiedInputs,
			declaredInputs: outcomesRes.presentDeclaredInputs,
			artifactTypes,
			defaultMaxBytes: stageMaxBytes,
		});
		if (!staged.ok) {
			return failed(staged.code, staged.message, elapsed());
		}

		// 14. Build framed prompt and enforce effectiveMaxPromptBytes on the exact payload sent to the runner.
		const fullPrompt = buildFramedPrompt(
			promptRead.text,
			verifiedIdentity.attemptId,
			staged.stagedPaths,
			fresh.spec.outputs,
			outcomesRes.inputOutcomes,
		);
		const fullPromptBytes = Buffer.byteLength(fullPrompt, "utf8");
		if (fullPromptBytes > effectiveMaxPromptBytes) {
			return failed(
				"prompt_too_large",
				`framed prompt (${fullPromptBytes} bytes) exceeds effectiveMaxPromptBytes (${effectiveMaxPromptBytes})`,
				elapsed(),
			);
		}

		// Final pre-spawn abort check.
		if (req.signal?.aborted) {
			return failed("cancelled_before_spawn", "agent invocation aborted before spawn", elapsed());
		}

		// 14b. Durably record dispatch_possible BEFORE invoking the runner.
		if (req.onDispatchPossible) {
			try {
				await req.onDispatchPossible();
			} catch (error) {
				return needsYou(
					"effect_uncertain",
					`failed to record dispatch_possible on attempt: ${errorMessage(error)}`,
					true,
					elapsed(),
				);
			}
		}
		if (req.lease?.markDispatchPossible) {
			try {
				await req.lease.markDispatchPossible();
			} catch (error) {
				return needsYou(
					"effect_uncertain",
					`failed to record dispatch_possible on lease: ${errorMessage(error)}`,
					true,
					elapsed(),
				);
			}
		}

		// 15. Invoke E6 runner strictly ONCE (no blind retries).
		let runnerResult: RunnerResult;
		let thrownError: unknown;
		try {
			runnerResult = await registry.run({
				cwd: dirRes.attemptDir,
				prompt: fullPrompt,
				model: effectiveModel,
				readOnly: true,
				timeoutMs: effectiveTimeoutMs,
				idleTimeoutMs: effectiveTimeoutMs,
				signal: req.signal,
			});
		} catch (error) {
			thrownError = error;
			runnerResult = {
				status: "error",
				text: "",
				telemetry: { turn: 0, activity: "error", inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: 0 },
				stderrTail: "",
				error: errorMessage(error),
				exitCode: null,
				signal: null,
			};
		}

		if (markPromises.length > 0) {
			await Promise.allSettled(markPromises);
		}

		// 16. Verify no spawned child/process-group survives (never report a surviving child as safe).
		// Allow a bounded reap window because SIGKILL issued right before runner resolution finishes
		// asynchronously in the kernel under parallel load.
		let childSurvived = false;
		if (spawnedPid !== undefined && isProcessGroupAlive(spawnedPid)) {
			const reapWaitMs =
				runnerResult.status === "ok"
					? Math.min(this.killGraceMs, 100)
					: Math.min(this.killGraceMs, 500);
			const reaped = await waitForProcessGroupExit(spawnedPid, reapWaitMs);
			if (!reaped) {
				childSurvived = true;
				if (spawnedChild) {
					signalGroup(spawnedChild, "SIGKILL");
				} else {
					try {
						process.kill(-spawnedPid, "SIGKILL");
					} catch {
						// group already exited
					}
				}
				await waitForProcessGroupExit(spawnedPid, Math.min(this.killGraceMs, 500));
			}
		}

		const stdoutBytes = Buffer.byteLength(runnerResult.text ?? "", "utf8");
		const stderrBytes = Buffer.byteLength(runnerResult.stderrTail ?? "", "utf8");

		if (childSurvived) {
			const stillAlive = spawnedPid !== undefined && isProcessGroupAlive(spawnedPid);
			return needsYou(
				"orphan_child",
				stillAlive
					? `agent process group ${spawnedPid} remained alive after teardown`
					: `agent process group ${spawnedPid} was still alive when runner returned`,
				true,
				elapsed(),
				runnerResult.exitCode ?? undefined,
			);
		}
		if (markChildError) {
			return needsYou(
				"effect_uncertain",
				`failed to durably record child ownership on lease: ${markChildError.message}`,
				true,
				elapsed(),
				runnerResult.exitCode ?? undefined,
			);
		}
		if (thrownError !== undefined) {
			return needsYou(
				"effect_uncertain",
				`agent runner threw unexpectedly: ${errorMessage(thrownError)}`,
				true,
				elapsed(),
			);
		}

		// 17. Map runner termination statuses without auto-replay on uncertainty or quota pause.
		if (runnerResult.status === "timeout") {
			return needsYou(
				"timeout_uncertain",
				runnerResult.error ?? `agent timed out after ${effectiveTimeoutMs}ms`,
				true,
				elapsed(),
				runnerResult.exitCode ?? undefined,
			);
		}
		if (runnerResult.status === "aborted") {
			return needsYou(
				"abort_uncertain",
				runnerResult.error ?? "agent invocation aborted after dispatch",
				true,
				elapsed(),
				runnerResult.exitCode ?? undefined,
			);
		}
		if (runnerResult.status === "quota_paused") {
			if (spawnedPid === undefined) {
				return needsYou(
					"effect_uncertain",
					"agent runner reported quota_paused without reporting a spawned child process (markChild and exit verification could not run)",
					true,
					elapsed(),
					runnerResult.exitCode ?? undefined,
				);
			}
			const detail = runnerResult.error || runnerResult.stderrTail || "quota paused";
			return needsYou("quota_paused", detail, false, elapsed(), runnerResult.exitCode ?? undefined);
		}
		if (runnerResult.status !== "ok") {
			if (spawnedPid === undefined) {
				return needsYou(
					"effect_uncertain",
					"agent runner returned error without reporting a spawned child process (child liveness cannot be confirmed)",
					true,
					elapsed(),
					runnerResult.exitCode ?? undefined,
				);
			}
			const detail = runnerResult.error || runnerResult.stderrTail || "agent runner failed";
			return failed("runner_error", detail, elapsed(), {
				exitCode: runnerResult.exitCode ?? undefined,
				stdoutBytes,
				stderrBytes,
			});
		}
		if (spawnedPid === undefined) {
			return needsYou(
				"effect_uncertain",
				"agent runner returned ok without reporting a spawned child process (markChild and exit verification could not run)",
				true,
				elapsed(),
				runnerResult.exitCode ?? undefined,
			);
		}
		if (runnerResult.exitCode !== null && runnerResult.exitCode !== 0) {
			return failed("nonzero_exit", `agent exited with non-zero code ${runnerResult.exitCode}`, elapsed(), {
				exitCode: runnerResult.exitCode,
				stdoutBytes,
				stderrBytes,
			});
		}
		if (req.signal?.aborted) {
			return needsYou(
				"abort_uncertain",
				"cancellation requested before agent output could be committed",
				true,
				elapsed(),
				runnerResult.exitCode ?? undefined,
			);
		}

		// 18. Strictly parse & validate typed output envelope before staging/publishing anything.
		const parsedOut = parseOutputEnvelope(
			runnerResult.text ?? "",
			fresh.spec.outputs,
			artifactTypes,
			effectiveMaxOutputBytes,
			this.maxResultBytes,
		);
		if (!parsedOut.ok) {
			return failed(parsedOut.code, parsedOut.message, elapsed(), {
				exitCode: runnerResult.exitCode ?? 0,
				stdoutBytes,
				stderrBytes,
			});
		}

		// 19. Write all validated candidate outputs into a unique private subdir, then collect atomically.
		const outSubdirName = `out-${randomUUID()}`;
		const outSubdir = path.join(dirRes.attemptDir, outSubdirName);
		const outputPaths: Record<string, string> = {};
		try {
			fs.mkdirSync(outSubdir, { mode: 0o700 });
			fs.chmodSync(outSubdir, 0o700);
			for (const entry of parsedOut.serialized) {
				writeNewFileSync(path.join(outSubdir, entry.fileName), entry.bytes);
				setOwn(outputPaths, entry.port, `${outSubdirName}/${entry.fileName}`);
			}
		} catch (error) {
			return failed("io_error", `failed to stage agent outputs: ${errorMessage(error)}`, elapsed(), {
				exitCode: runnerResult.exitCode ?? 0,
				stdoutBytes,
				stderrBytes,
			});
		}

		const collected = await req.artifacts.collectAttemptOutputs({
			attemptId: req.identity.attemptId,
			nodeKey: req.identity.nodeKey,
			declaredOutputs: fresh.spec.outputs,
			artifactTypes,
			defaultMaxBytes: effectiveMaxOutputBytes,
			attemptDir: dirRes.attemptDir,
			outputPaths,
		});
		if (!collected.ok) {
			return failed(collected.code, collected.message, elapsed(), {
				exitCode: runnerResult.exitCode ?? 0,
				stdoutBytes,
				stderrBytes,
			});
		}

		const rejectVerdict = Object.values(collected.verdicts).find((v) => v.status === "reject");
		if (rejectVerdict) {
			return {
				status: "rejected",
				outputs: collected.handles,
				verdicts: collected.verdicts,
				exitCode: runnerResult.exitCode ?? 0,
				stdoutBytes,
				stderrBytes,
				durationMs: elapsed(),
				reason: sanitizeDiagnostic(rejectVerdict.reason ?? rejectVerdict.summary, 600),
			};
		}

		return {
			status: "done",
			outputs: collected.handles,
			verdicts: collected.verdicts,
			exitCode: runnerResult.exitCode ?? 0,
			stdoutBytes,
			stderrBytes,
			durationMs: elapsed(),
		};
	}
}

/** Factory constructor for E5-07 and tests. */
export function createAgentAdapterRunner(options: AgentAdapterRunnerOptions): AgentAdapterRunnerInstance {
	return new DefaultAgentAdapterRunner(options);
}
