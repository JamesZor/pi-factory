/**
 * E5-02 trusted local policy resolution and adapter capability binding.
 *
 * Authority for non-node executables, agent roles, resource capacities, and upper
 * bounds comes strictly from trusted local configuration outside the repository,
 * never from repository-tracked specs.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { canonicalJson, sha256Hex, type AdapterSpec } from "../types.ts";
import {
	DEFAULT_ADAPTER_TIMEOUT_MS,
	DEFAULT_MAX_ARTIFACT_BYTES,
	DEFAULT_MAX_CONCURRENCY,
	DEFAULT_MAX_DEPTH,
	DEFAULT_MAX_PROMPT_BYTES,
	DEFAULT_MAX_STDIO_BYTES,
	DEFAULT_MAX_TOTAL_EXPANSIONS,
	DEFAULT_RESOURCE_CAPACITY,
	MAX_ADAPTER_TIMEOUT_MS,
	MAX_ARTIFACT_BYTES_LIMIT,
	MAX_CONCURRENCY_LIMIT,
	MAX_PROMPT_BYTES_LIMIT,
	MAX_RESOURCE_CAPACITY_LIMIT,
	MAX_STDIO_BYTES_LIMIT,
	MAX_SUBGRAPH_DEPTH,
	MAX_TOTAL_EXPANSIONS_LIMIT,
	RESOURCE_NAME_PATTERN,
	ROLE_NAME_PATTERN,
	RUNTIME_ID_PATTERN,
	isPositiveBoundedInt,
	validateRelativeRepoPath,
	type AdapterResolver,
	type AgentRoleProfile,
	type ExecutablePolicy,
	type ExecutionBundle,
	type ResolvedAdapter,
	type ResolvedAgentAdapter,
	type ResolvedCommandAdapter,
	type ResourceLimitSpec,
	type WorkflowLocalPolicy,
} from "./contracts.ts";

const POLICY_TOP_KEYS = new Set(["version", "allowNodeRuntime", "runtimes", "roles", "resources", "limits", "policySha256"]);
const EXECUTABLE_KEYS = new Set(["id", "executablePath", "allowedExtensions", "allowNonNode"]);
const ROLE_KEYS = new Set(["role", "runner", "model", "binaryPath", "timeoutMs", "maxPromptBytes", "maxOutputBytes", "envAllowlist"]);
const LIMIT_KEYS = new Set([
	"maxConcurrency",
	"maxTotalExpansions",
	"maxDepth",
	"maxArtifactBytes",
	"maxPromptBytes",
	"maxAdapterTimeoutMs",
	"maxStdioBytes",
]);
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ENV_VAR_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEX64_PATTERN = /^[0-9a-f]{64}$/;
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;

/** Default script extensions permitted for the built-in `node` runtime when not overridden. */
export const DEFAULT_NODE_SCRIPT_EXTENSIONS: readonly string[] = Object.freeze([".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Canonicalizes a path through its deepest existing ancestor so symlink escapes cannot fool containment checks. */
export function realpathBestEffort(targetPath: string): string {
	const abs = resolve(targetPath);
	const suffix: string[] = [];
	let cur = abs;
	for (;;) {
		try {
			const real = realpathSync(cur);
			return suffix.length === 0 ? real : join(real, ...suffix.reverse());
		} catch (error) {
			const code = (error as NodeJS.ErrnoException)?.code;
			if (code !== "ENOENT" && code !== "ENOTDIR") return abs;
			const parent = dirname(cur);
			if (parent === cur) return abs;
			suffix.push(cur.slice(parent.length + (parent.endsWith("/") ? 0 : 1)));
			cur = parent;
		}
	}
}

/** True when `candidate` equals `container` or resides inside it (symlink-aware). */
export function isPathInside(candidate: string, container: string): boolean {
	const realCandidate = realpathBestEffort(candidate);
	const realContainer = realpathBestEffort(container);
	const rel = relative(realContainer, realCandidate);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export class PolicyError extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(message);
		this.name = "PolicyError";
		this.code = code;
	}
}

export interface LocalPolicyLimitsInput {
	maxConcurrency?: number;
	maxTotalExpansions?: number;
	maxDepth?: number;
	maxArtifactBytes?: number;
	maxPromptBytes?: number;
	maxAdapterTimeoutMs?: number;
	maxStdioBytes?: number;
}

export interface LocalPolicyOverrides {
	allowNodeRuntime?: boolean;
	runtimes?: Record<string, ExecutablePolicy>;
	roles?: Record<string, AgentRoleProfile>;
	resources?: Record<string, number>;
	limits?: LocalPolicyLimitsInput;
}

export interface PolicyLocationOptions {
	policyPath?: string;
	homeDir?: string;
	env?: NodeJS.ProcessEnv;
}

export function resolvePolicyPath(options: PolicyLocationOptions = {}): string {
	if (options.policyPath) return resolve(options.policyPath);
	const env = options.env ?? process.env;
	if (env.PI_FACTORY_WORKFLOW_POLICY_PATH) return resolve(env.PI_FACTORY_WORKFLOW_POLICY_PATH);
	const xdgConfig = env.XDG_CONFIG_HOME;
	if (xdgConfig && isAbsolute(xdgConfig)) return join(xdgConfig, "pi-factory", "workflow-policy.json");
	const home = options.homeDir ?? homedir();
	return join(home, ".config", "pi-factory", "workflow-policy.json");
}

function stripPolicyHash(policy: WorkflowLocalPolicy): Omit<WorkflowLocalPolicy, "policySha256"> {
	return {
		version: policy.version,
		allowNodeRuntime: policy.allowNodeRuntime,
		runtimes: policy.runtimes,
		roles: policy.roles,
		resources: policy.resources,
		limits: policy.limits,
	};
}

/** Computes the canonical SHA-256 digest of a policy (excluding `policySha256`). */
export function computePolicySha256(policy: WorkflowLocalPolicy): string {
	return sha256Hex(canonicalJson(stripPolicyHash(policy)));
}

function fail(code: string, message: string): { ok: false; code: string; message: string } {
	return { ok: false, code, message };
}

function validateExecutableEntry(key: string, raw: unknown): { ok: true; value: ExecutablePolicy } | { ok: false; code: string; message: string } {
	if (DANGEROUS_KEYS.has(key) || !RUNTIME_ID_PATTERN.test(key)) {
		return fail("invalid_policy", `runtime id '${key}' is invalid`);
	}
	if (!isPlainRecord(raw)) {
		return fail("invalid_policy", `runtime '${key}' must be an object`);
	}
	for (const k of Object.keys(raw)) {
		if (!EXECUTABLE_KEYS.has(k)) return fail("invalid_policy", `runtime '${key}' has unknown field '${k}'`);
	}
	if (raw.id !== key) {
		return fail("invalid_policy", `runtime '${key}' id field must match key '${key}'`);
	}
	if (typeof raw.executablePath !== "string" || raw.executablePath.length === 0 || CONTROL_CHAR_PATTERN.test(raw.executablePath) || !isAbsolute(raw.executablePath)) {
		return fail("invalid_policy", `runtime '${key}' executablePath must be an absolute path without control characters`);
	}
	if (raw.allowNonNode !== undefined && typeof raw.allowNonNode !== "boolean") {
		return fail("invalid_policy", `runtime '${key}' allowNonNode must be a boolean`);
	}
	let allowedExtensions: string[] | undefined;
	if (raw.allowedExtensions !== undefined) {
		if (!Array.isArray(raw.allowedExtensions) || raw.allowedExtensions.length === 0) {
			return fail("invalid_policy", `runtime '${key}' allowedExtensions must be a non-empty string array`);
		}
		allowedExtensions = [];
		for (const ext of raw.allowedExtensions) {
			if (typeof ext !== "string" || !ext.startsWith(".") || ext.length < 2 || /[\/\\]/.test(ext) || CONTROL_CHAR_PATTERN.test(ext)) {
				return fail("invalid_policy", `runtime '${key}' has invalid extension ${JSON.stringify(ext)}`);
			}
			allowedExtensions.push(ext.toLowerCase());
		}
		allowedExtensions = [...new Set(allowedExtensions)].sort();
	}
	const value: ExecutablePolicy = {
		id: key,
		executablePath: resolve(raw.executablePath),
		...(allowedExtensions !== undefined ? { allowedExtensions } : {}),
		...(raw.allowNonNode !== undefined ? { allowNonNode: raw.allowNonNode } : {}),
	};
	return { ok: true, value };
}

function validateRoleEntry(key: string, raw: unknown): { ok: true; value: AgentRoleProfile } | { ok: false; code: string; message: string } {
	if (DANGEROUS_KEYS.has(key) || !ROLE_NAME_PATTERN.test(key)) {
		return fail("invalid_policy", `role name '${key}' is invalid`);
	}
	if (!isPlainRecord(raw)) {
		return fail("invalid_policy", `role '${key}' must be an object`);
	}
	for (const k of Object.keys(raw)) {
		if (!ROLE_KEYS.has(k)) return fail("invalid_policy", `role '${key}' has unknown field '${k}'`);
	}
	if (raw.role !== key) {
		return fail("invalid_policy", `role '${key}' role field must match key '${key}'`);
	}
	if (typeof raw.runner !== "string" || raw.runner.length === 0 || CONTROL_CHAR_PATTERN.test(raw.runner)) {
		return fail("invalid_policy", `role '${key}' runner must be a non-empty string without control characters`);
	}
	if (raw.model !== undefined && (typeof raw.model !== "string" || raw.model.length === 0 || CONTROL_CHAR_PATTERN.test(raw.model))) {
		return fail("invalid_policy", `role '${key}' model must be a non-empty string without control characters`);
	}
	if (raw.binaryPath !== undefined && (typeof raw.binaryPath !== "string" || raw.binaryPath.length === 0 || CONTROL_CHAR_PATTERN.test(raw.binaryPath) || !isAbsolute(raw.binaryPath))) {
		return fail("invalid_policy", `role '${key}' binaryPath must be an absolute path without control characters`);
	}
	if (raw.timeoutMs !== undefined && !isPositiveBoundedInt(raw.timeoutMs, MAX_ADAPTER_TIMEOUT_MS)) {
		return fail("invalid_policy", `role '${key}' timeoutMs must be an integer in [1, ${MAX_ADAPTER_TIMEOUT_MS}]`);
	}
	if (raw.maxPromptBytes !== undefined && !isPositiveBoundedInt(raw.maxPromptBytes, MAX_PROMPT_BYTES_LIMIT)) {
		return fail("invalid_policy", `role '${key}' maxPromptBytes must be an integer in [1, ${MAX_PROMPT_BYTES_LIMIT}]`);
	}
	if (raw.maxOutputBytes !== undefined && !isPositiveBoundedInt(raw.maxOutputBytes, MAX_ARTIFACT_BYTES_LIMIT)) {
		return fail("invalid_policy", `role '${key}' maxOutputBytes must be an integer in [1, ${MAX_ARTIFACT_BYTES_LIMIT}]`);
	}
	let envAllowlist: string[] | undefined;
	if (raw.envAllowlist !== undefined) {
		if (!Array.isArray(raw.envAllowlist)) {
			return fail("invalid_policy", `role '${key}' envAllowlist must be an array of env var names`);
		}
		envAllowlist = [];
		for (const name of raw.envAllowlist) {
			if (typeof name !== "string" || !ENV_VAR_PATTERN.test(name)) {
				return fail("invalid_policy", `role '${key}' envAllowlist entry ${JSON.stringify(name)} is invalid`);
			}
			envAllowlist.push(name);
		}
		envAllowlist = [...new Set(envAllowlist)].sort();
	}
	const value: AgentRoleProfile = {
		role: key,
		runner: raw.runner,
		...(raw.model !== undefined ? { model: raw.model } : {}),
		...(raw.binaryPath !== undefined ? { binaryPath: resolve(raw.binaryPath) } : {}),
		...(raw.timeoutMs !== undefined ? { timeoutMs: raw.timeoutMs } : {}),
		...(raw.maxPromptBytes !== undefined ? { maxPromptBytes: raw.maxPromptBytes } : {}),
		...(raw.maxOutputBytes !== undefined ? { maxOutputBytes: raw.maxOutputBytes } : {}),
		...(envAllowlist !== undefined ? { envAllowlist } : {}),
	};
	return { ok: true, value };
}

/**
 * Strictly validates and normalizes a `WorkflowLocalPolicy`, attaching its canonical `policySha256`.
 * If `raw.policySha256` is already present, it must match the recomputed digest.
 */
export function validateLocalPolicy(raw: unknown): { ok: true; policy: WorkflowLocalPolicy } | { ok: false; code: string; message: string } {
	if (!isPlainRecord(raw)) return fail("invalid_policy", "local policy must be a plain object");
	for (const key of Object.keys(raw)) {
		if (!POLICY_TOP_KEYS.has(key)) return fail("invalid_policy", `local policy has unknown field '${key}'`);
	}
	if (raw.version !== 1) return fail("invalid_policy", "local policy version must be 1");
	if (typeof raw.allowNodeRuntime !== "boolean") {
		return fail("invalid_policy", "local policy allowNodeRuntime must be a boolean");
	}
	if (!isPlainRecord(raw.runtimes)) return fail("invalid_policy", "local policy runtimes must be a plain object");
	if (!isPlainRecord(raw.roles)) return fail("invalid_policy", "local policy roles must be a plain object");
	if (!isPlainRecord(raw.resources)) return fail("invalid_policy", "local policy resources must be a plain object");
	if (!isPlainRecord(raw.limits)) return fail("invalid_policy", "local policy limits must be a plain object");

	const runtimes: Record<string, ExecutablePolicy> = {};
	for (const key of Object.keys(raw.runtimes).sort()) {
		const res = validateExecutableEntry(key, raw.runtimes[key]);
		if (!res.ok) return res;
		runtimes[key] = res.value;
	}

	const roles: Record<string, AgentRoleProfile> = {};
	for (const key of Object.keys(raw.roles).sort()) {
		const res = validateRoleEntry(key, raw.roles[key]);
		if (!res.ok) return res;
		roles[key] = res.value;
	}

	const resources: Record<string, number> = {};
	for (const key of Object.keys(raw.resources).sort()) {
		if (DANGEROUS_KEYS.has(key) || !RESOURCE_NAME_PATTERN.test(key)) {
			return fail("invalid_policy", `resource name '${key}' is invalid`);
		}
		const capacity = raw.resources[key];
		if (!isPositiveBoundedInt(capacity, MAX_RESOURCE_CAPACITY_LIMIT)) {
			return fail("invalid_policy", `resource '${key}' capacity must be an integer in [1, ${MAX_RESOURCE_CAPACITY_LIMIT}]`);
		}
		resources[key] = capacity;
	}

	const rawLimits = raw.limits;
	for (const key of Object.keys(rawLimits)) {
		if (!LIMIT_KEYS.has(key)) return fail("invalid_policy", `local policy limits has unknown field '${key}'`);
	}
	const checkLimit = (key: keyof WorkflowLocalPolicy["limits"], max: number): number | undefined => {
		const value = rawLimits[key as string];
		return isPositiveBoundedInt(value, max) ? value : undefined;
	};
	const maxConcurrency = checkLimit("maxConcurrency", MAX_CONCURRENCY_LIMIT);
	if (maxConcurrency === undefined) return fail("invalid_policy", `limits.maxConcurrency must be an integer in [1, ${MAX_CONCURRENCY_LIMIT}]`);
	const maxTotalExpansions = checkLimit("maxTotalExpansions", MAX_TOTAL_EXPANSIONS_LIMIT);
	if (maxTotalExpansions === undefined) return fail("invalid_policy", `limits.maxTotalExpansions must be an integer in [1, ${MAX_TOTAL_EXPANSIONS_LIMIT}]`);
	const maxDepth = checkLimit("maxDepth", MAX_SUBGRAPH_DEPTH);
	if (maxDepth === undefined) return fail("invalid_policy", `limits.maxDepth must be an integer in [1, ${MAX_SUBGRAPH_DEPTH}]`);
	const maxArtifactBytes = checkLimit("maxArtifactBytes", MAX_ARTIFACT_BYTES_LIMIT);
	if (maxArtifactBytes === undefined) return fail("invalid_policy", `limits.maxArtifactBytes must be an integer in [1, ${MAX_ARTIFACT_BYTES_LIMIT}]`);
	const maxPromptBytes = checkLimit("maxPromptBytes", MAX_PROMPT_BYTES_LIMIT);
	if (maxPromptBytes === undefined) return fail("invalid_policy", `limits.maxPromptBytes must be an integer in [1, ${MAX_PROMPT_BYTES_LIMIT}]`);
	const maxAdapterTimeoutMs = checkLimit("maxAdapterTimeoutMs", MAX_ADAPTER_TIMEOUT_MS);
	if (maxAdapterTimeoutMs === undefined) return fail("invalid_policy", `limits.maxAdapterTimeoutMs must be an integer in [1, ${MAX_ADAPTER_TIMEOUT_MS}]`);
	const maxStdioBytes = checkLimit("maxStdioBytes", MAX_STDIO_BYTES_LIMIT);
	if (maxStdioBytes === undefined) return fail("invalid_policy", `limits.maxStdioBytes must be an integer in [1, ${MAX_STDIO_BYTES_LIMIT}]`);

	const normalized: WorkflowLocalPolicy = {
		version: 1,
		allowNodeRuntime: raw.allowNodeRuntime,
		runtimes,
		roles,
		resources,
		limits: {
			maxConcurrency,
			maxTotalExpansions,
			maxDepth,
			maxArtifactBytes,
			maxPromptBytes,
			maxAdapterTimeoutMs,
			maxStdioBytes,
		},
	};
	const policySha256 = computePolicySha256(normalized);
	if (raw.policySha256 !== undefined) {
		if (typeof raw.policySha256 !== "string" || !HEX64_PATTERN.test(raw.policySha256) || raw.policySha256 !== policySha256) {
			return fail("policy_drift", "local policy policySha256 does not match policy contents");
		}
	}
	return { ok: true, policy: { ...normalized, policySha256 } };
}

/**
 * Returns the default trusted policy: Node only, empty non-node runtimes and roles,
 * default capacity 1, and conservative upper bounds from E5-01 contracts.
 */
export function createDefaultLocalPolicy(overrides: LocalPolicyOverrides = {}): WorkflowLocalPolicy {
	const candidate = {
		version: 1 as const,
		allowNodeRuntime: overrides.allowNodeRuntime ?? true,
		runtimes: overrides.runtimes ?? {},
		roles: overrides.roles ?? {},
		resources: overrides.resources ?? {},
		limits: {
			maxConcurrency: overrides.limits?.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY,
			maxTotalExpansions: overrides.limits?.maxTotalExpansions ?? DEFAULT_MAX_TOTAL_EXPANSIONS,
			maxDepth: overrides.limits?.maxDepth ?? DEFAULT_MAX_DEPTH,
			maxArtifactBytes: overrides.limits?.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES,
			maxPromptBytes: overrides.limits?.maxPromptBytes ?? DEFAULT_MAX_PROMPT_BYTES,
			maxAdapterTimeoutMs: overrides.limits?.maxAdapterTimeoutMs ?? DEFAULT_ADAPTER_TIMEOUT_MS,
			maxStdioBytes: overrides.limits?.maxStdioBytes ?? DEFAULT_MAX_STDIO_BYTES,
		},
	};
	const validated = validateLocalPolicy(candidate);
	if (!validated.ok) throw new PolicyError(validated.code, validated.message);
	return validated.policy;
}

/**
 * Loads and validates the operator's trusted local policy file from outside the repository.
 * Missing policy file falls back to `createDefaultLocalPolicy()` (Node only).
 * Symlinks, non-regular files, group/world-writable files, and paths inside `repoRoot` are rejected.
 */
export function loadLocalPolicy(options: PolicyLocationOptions & { repoRoot?: string } = {}): WorkflowLocalPolicy {
	const policyPath = resolvePolicyPath(options);
	if (options.repoRoot && isPathInside(policyPath, options.repoRoot)) {
		throw new PolicyError("unsafe_path", `trusted local policy path '${policyPath}' must reside outside repository '${options.repoRoot}'`);
	}
	let st;
	try {
		st = lstatSync(policyPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
			return createDefaultLocalPolicy();
		}
		throw new PolicyError("unsafe_path", `failed to stat policy file '${policyPath}': ${(error as Error).message}`);
	}
	if (st.isSymbolicLink() || !st.isFile()) {
		throw new PolicyError("unsafe_path", `local policy path '${policyPath}' must be a regular file (not a symlink)`);
	}
	if ((st.mode & 0o022) !== 0) {
		throw new PolicyError("unsafe_path", `local policy file '${policyPath}' must not be group- or world-writable`);
	}
	let fd: number;
	try {
		fd = openSync(policyPath, constants.O_RDONLY | constants.O_NOFOLLOW);
	} catch (error) {
		throw new PolicyError("unsafe_path", `failed to open local policy file '${policyPath}': ${(error as Error).message}`);
	}
	let rawText: string;
	try {
		const fst = fstatSync(fd);
		if (!fst.isFile()) throw new PolicyError("unsafe_path", `local policy path '${policyPath}' is not a regular file`);
		if ((fst.mode & 0o022) !== 0) {
			throw new PolicyError("unsafe_path", `local policy file '${policyPath}' must not be group- or world-writable`);
		}
		rawText = readFileSync(fd, "utf8");
	} finally {
		closeSync(fd);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawText);
	} catch (error) {
		throw new PolicyError("invalid_policy", `malformed local policy JSON at '${policyPath}': ${(error as Error).message}`);
	}
	const validated = validateLocalPolicy(parsed);
	if (!validated.ok) throw new PolicyError(validated.code, validated.message);
	return validated.policy;
}

/**
 * Returns the sorted list of non-"node" runtime IDs explicitly authorized by `policy`.
 * Non-node runtimes require `allowNonNode === true` in `policy.runtimes[id]`.
 */
export function resolveAllowedRuntimes(policy: WorkflowLocalPolicy): string[] {
	const out: string[] = [];
	for (const id of Object.keys(policy.runtimes).sort()) {
		if (id === "node") continue;
		if (!Object.hasOwn(policy.runtimes, id)) continue;
		const entry = policy.runtimes[id];
		if (entry && entry.allowNonNode === true) {
			out.push(id);
		}
	}
	return out;
}

/** Resolves a resource name to its trusted capacity (defaults to 1 when unspecified). */
export function resolveResourceLimit(name: string | undefined, policy: WorkflowLocalPolicy): ResourceLimitSpec | undefined {
	if (name === undefined) return undefined;
	if (!RESOURCE_NAME_PATTERN.test(name)) {
		throw new PolicyError("invalid_resource", `resource name '${name}' is invalid`);
	}
	const capacity = Object.hasOwn(policy.resources, name) ? policy.resources[name] : DEFAULT_RESOURCE_CAPACITY;
	if (!isPositiveBoundedInt(capacity, MAX_RESOURCE_CAPACITY_LIMIT)) {
		throw new PolicyError("invalid_policy", `resource '${name}' capacity must be an integer in [1, ${MAX_RESOURCE_CAPACITY_LIMIT}]`);
	}
	return { name, capacity };
}

/**
 * Resolves the trusted executable path and allowed script extensions for a command adapter runtime.
 * Node is permitted by default (`policy.allowNodeRuntime === true`); every other runtime requires an
 * explicit `policy.runtimes[id]` entry with `allowNonNode: true` and an absolute path outside `repoRoot`.
 */
export function resolveCommandExecutable(
	runtimeId: string | undefined,
	scriptRelPath: string,
	policy: WorkflowLocalPolicy,
	repoRoot?: string,
): { runtimeId: string; executablePath: string } {
	const effectiveRuntime = runtimeId ?? "node";
	if (!RUNTIME_ID_PATTERN.test(effectiveRuntime)) {
		throw new PolicyError("runtime_forbidden", `runtime '${effectiveRuntime}' is invalid`);
	}
	const pathError = validateRelativeRepoPath(scriptRelPath);
	if (pathError) {
		throw new PolicyError("unsafe_path", `invalid script path '${scriptRelPath}': ${pathError}`);
	}
	const ext = extname(scriptRelPath).toLowerCase();

	let executablePath: string;
	let allowedExtensions: readonly string[] | undefined;
	if (effectiveRuntime === "node") {
		if (!policy.allowNodeRuntime) {
			throw new PolicyError("runtime_forbidden", "node runtime is disabled by local policy");
		}
		const entry = Object.hasOwn(policy.runtimes, "node") ? policy.runtimes.node : undefined;
		executablePath = entry ? entry.executablePath : process.execPath;
		allowedExtensions = entry?.allowedExtensions ?? DEFAULT_NODE_SCRIPT_EXTENSIONS;
	} else {
		const entry = Object.hasOwn(policy.runtimes, effectiveRuntime) ? policy.runtimes[effectiveRuntime] : undefined;
		if (!entry || entry.allowNonNode !== true) {
			throw new PolicyError(
				"runtime_forbidden",
				`runtime '${effectiveRuntime}' is not authorized by trusted local policy (requires allowNonNode: true)`,
			);
		}
		executablePath = entry.executablePath;
		allowedExtensions = entry.allowedExtensions;
	}

	if (!isAbsolute(executablePath) || CONTROL_CHAR_PATTERN.test(executablePath)) {
		throw new PolicyError("unsafe_path", `resolved executable path '${executablePath}' must be absolute`);
	}
	if (repoRoot && isPathInside(executablePath, repoRoot)) {
		throw new PolicyError("unsafe_path", `resolved executable path '${executablePath}' must reside outside repository '${repoRoot}'`);
	}
	if (allowedExtensions && allowedExtensions.length > 0 && !allowedExtensions.includes(ext)) {
		throw new PolicyError(
			"runtime_extension_forbidden",
			`script '${scriptRelPath}' extension '${ext || "(none)"}' is not allowed for runtime '${effectiveRuntime}'`,
		);
	}
	return { runtimeId: effectiveRuntime, executablePath: resolve(executablePath) };
}

/** Creates an `AdapterResolver` bound to a validated trusted local policy. */
export function createAdapterResolver(policyInput: WorkflowLocalPolicy, repoRoot?: string): AdapterResolver {
	const validated = validateLocalPolicy(policyInput);
	if (!validated.ok) throw new PolicyError(validated.code, validated.message);
	const policy = validated.policy;

	return {
		resolve(spec: AdapterSpec, bundle: ExecutionBundle): ResolvedAdapter {
			if (bundle.manifest.policySha256 !== policy.policySha256) {
				throw new PolicyError("policy_drift", "bundle policySha256 does not match resolver policy");
			}
			const fileMap = new Map(bundle.manifest.files.map((f) => [f.relPath, f]));

			if (spec.kind === "command") {
				const { runtimeId, executablePath } = resolveCommandExecutable(spec.runtime, spec.script, policy, repoRoot);
				const file = fileMap.get(spec.script);
				if (!file || file.role !== "script") {
					throw new PolicyError("missing_file", `bundle is missing script file '${spec.script}' for adapter '${spec.id}'`);
				}
				if (spec.timeoutMs > policy.limits.maxAdapterTimeoutMs) {
					throw new PolicyError("unsafe_limit", `command adapter '${spec.id}' timeoutMs (${spec.timeoutMs}) exceeds policy limit (${policy.limits.maxAdapterTimeoutMs})`);
				}
				if (spec.maxOutputBytes > policy.limits.maxArtifactBytes) {
					throw new PolicyError("unsafe_limit", `command adapter '${spec.id}' maxOutputBytes (${spec.maxOutputBytes}) exceeds policy limit (${policy.limits.maxArtifactBytes})`);
				}
				const resolved: ResolvedCommandAdapter = {
					adapterId: spec.id,
					kind: "command",
					spec,
					executablePath,
					runtimeId,
					scriptRelPath: spec.script,
					scriptSha256: file.sha256,
					...(spec.resource !== undefined ? { resource: resolveResourceLimit(spec.resource, policy) } : {}),
					effectiveTimeoutMs: Math.min(spec.timeoutMs, policy.limits.maxAdapterTimeoutMs),
					effectiveMaxOutputBytes: Math.min(spec.maxOutputBytes, policy.limits.maxArtifactBytes),
					effectiveMaxStdioBytes: policy.limits.maxStdioBytes,
					replayPolicy: spec.replayPolicy ?? "never",
				};
				return resolved;
			}

			const roleProfile = Object.hasOwn(policy.roles, spec.role) ? policy.roles[spec.role] : undefined;
			if (!roleProfile) {
				throw new PolicyError("role_unconfigured", `agent adapter '${spec.id}' role '${spec.role}' is not configured in trusted local policy`);
			}
			if (roleProfile.binaryPath && repoRoot && isPathInside(roleProfile.binaryPath, repoRoot)) {
				throw new PolicyError("unsafe_path", `role '${spec.role}' binaryPath '${roleProfile.binaryPath}' must reside outside repository '${repoRoot}'`);
			}
			const file = fileMap.get(spec.prompt);
			if (!file || file.role !== "prompt") {
				throw new PolicyError("missing_file", `bundle is missing prompt file '${spec.prompt}' for adapter '${spec.id}'`);
			}
			if (spec.timeoutMs > policy.limits.maxAdapterTimeoutMs) {
				throw new PolicyError("unsafe_limit", `agent adapter '${spec.id}' timeoutMs (${spec.timeoutMs}) exceeds policy limit (${policy.limits.maxAdapterTimeoutMs})`);
			}
			if (spec.maxPromptBytes > policy.limits.maxPromptBytes) {
				throw new PolicyError("unsafe_limit", `agent adapter '${spec.id}' maxPromptBytes (${spec.maxPromptBytes}) exceeds policy limit (${policy.limits.maxPromptBytes})`);
			}
			if (spec.maxOutputBytes > policy.limits.maxArtifactBytes) {
				throw new PolicyError("unsafe_limit", `agent adapter '${spec.id}' maxOutputBytes (${spec.maxOutputBytes}) exceeds policy limit (${policy.limits.maxArtifactBytes})`);
			}
			const resolved: ResolvedAgentAdapter = {
				adapterId: spec.id,
				kind: "agent",
				spec,
				roleProfile,
				promptRelPath: spec.prompt,
				promptSha256: file.sha256,
				...(spec.resource !== undefined ? { resource: resolveResourceLimit(spec.resource, policy) } : {}),
				effectiveTimeoutMs: Math.min(spec.timeoutMs, policy.limits.maxAdapterTimeoutMs, roleProfile.timeoutMs ?? policy.limits.maxAdapterTimeoutMs),
				effectiveMaxPromptBytes: Math.min(spec.maxPromptBytes, policy.limits.maxPromptBytes, roleProfile.maxPromptBytes ?? policy.limits.maxPromptBytes),
				effectiveMaxOutputBytes: Math.min(spec.maxOutputBytes, policy.limits.maxArtifactBytes, roleProfile.maxOutputBytes ?? policy.limits.maxArtifactBytes),
				replayPolicy: spec.replayPolicy ?? "never",
			};
			return resolved;
		},
	};
}
