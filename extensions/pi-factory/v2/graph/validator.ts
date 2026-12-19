/** E1-02 / E5-01 static, fail-closed graph validation for V2 sub-graphs and workflows. */
import {
	canonicalJson,
	type AdapterSpec,
	type AgentNodeImpl,
	type ArtifactKind,
	type ArtifactTypeSpec,
	type BuiltinArtifactKind,
	type GraphEdge,
	type GraphEdgeOptions,
	type GraphLimits,
	type GraphValidationIssue,
	type GraphValidationResult,
	type LoopOver,
	type NodePortMap,
	type NodeSpec,
	type RepeatSpec,
	type SubGraphSpec,
	type WorkflowSpec,
} from "../types.ts";
import {
	ADAPTER_ID_PATTERN,
	DEFAULT_MAX_DEPTH,
	DEFAULT_MAX_TOTAL_EXPANSIONS,
	MAX_ADAPTER_ARG_LENGTH,
	MAX_ADAPTER_ARGS,
	MAX_ADAPTER_TIMEOUT_MS,
	MAX_ARTIFACT_BYTES_LIMIT,
	MAX_CONCURRENCY_LIMIT,
	MAX_PROMPT_BYTES_LIMIT,
	MAX_REPEAT_ITERATIONS,
	MAX_SUBGRAPH_DEPTH,
	MAX_TOTAL_EXPANSIONS_LIMIT,
	RESOURCE_NAME_PATTERN,
	ROLE_NAME_PATTERN,
	RUNTIME_ID_PATTERN,
	computeWorkflowExpansion,
	isCustomArtifactKind,
	isPositiveBoundedInt,
	validateRelativeRepoPath,
	type GraphValidationOptions,
} from "../workflow/contracts.ts";

export type { GraphValidationOptions };

export const SPEC_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
/** Node IDs and port names are addressed as `nodeId.port`, so neither may contain `.` or `/`. */
export const NODE_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
export const PORT_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

export const ARTIFACT_KINDS: readonly BuiltinArtifactKind[] = Object.freeze([
	"SpecRef",
	"TicketBatch",
	"WorktreeRef",
	"VerdictRef",
	"DecisionRef",
	"MemoryPatch",
]);
export const NODE_KINDS = Object.freeze(["agent", "gate", "loop", "memory"] as const);
export const AGENT_IMPLS: readonly AgentNodeImpl[] = Object.freeze([
	"review_only",
	"build_review",
	"council",
	"parallel_lanes",
	"tmux_ticket",
	"recon",
	"ticketizer",
	"adapter",
]);
/** Agent impls that are read-only by nature when `readOnly` is omitted. */
export const READ_ONLY_AGENT_IMPLS: readonly AgentNodeImpl[] = Object.freeze(["review_only", "council", "recon"]);
/** Agent impls that inherently mutate a worktree/branch; never allowed in `read_research`, even if flagged readOnly. */
export const BRANCH_MUTATING_AGENT_IMPLS: readonly AgentNodeImpl[] = Object.freeze(["build_review", "parallel_lanes", "tmux_ticket"]);
const GATE_VIAS = Object.freeze(["cmd", "route", "human", "mockup"]);
const LOOP_OVERS: readonly LoopOver[] = Object.freeze(["once", "tickets", "repeat"]);
const LOOP_MODES = Object.freeze(["sequential", "disjoint_parallel", "sprint_filter"]);
const MEMORY_OPS = Object.freeze(["read", "write"]);
const MEMORY_TIERS = Object.freeze(["state", "finding", "decision"]);
const ISOLATIONS = Object.freeze(["read_research", "branch_build"]);
const ARTIFACT_FORMATS = Object.freeze(["json", "text", "binary"]);
const EDGE_CONDITIONS = Object.freeze(["always", "verdict_pass", "verdict_reject"]);
const SKIPPED_INPUT_POLICIES = Object.freeze(["skip", "pass_outcome"]);
const REPLAY_POLICIES = Object.freeze(["never", "idempotent_only", "operator_only"]);

const ARTIFACT_TYPE_KEYS = new Set(["maxBytes", "mediaType", "format", "description"]);
const GRAPH_LIMIT_KEYS = new Set(["maxConcurrency", "maxTotalExpansions", "maxDepth", "maxArtifactBytes"]);
const EDGE_OPTION_KEYS = new Set(["when", "onSkipped"]);
const REPEAT_KEYS = new Set(["maxIterations", "untilVerdict", "carry", "initialInputs", "finalOutputs"]);
const COMMAND_ADAPTER_KEYS = new Set([
	"id",
	"kind",
	"script",
	"runtime",
	"args",
	"inputs",
	"outputs",
	"resource",
	"timeoutMs",
	"maxOutputBytes",
	"rejectExitCodes",
	"replayPolicy",
	"description",
]);
const AGENT_ADAPTER_KEYS = new Set([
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

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Own-property lookup: inherited members (`constructor`, `toString`, ...) are never ports. */
export function ownPort<V>(map: Readonly<Record<string, V>> | undefined, port: string): V | undefined {
	return map !== undefined && map !== null && Object.prototype.hasOwnProperty.call(map, port) ? map[port] : undefined;
}

function emptyPortMap(): NodePortMap {
	return Object.create(null) as NodePortMap;
}

function includes<T>(list: readonly T[], value: unknown): value is T {
	return (list as readonly unknown[]).includes(value);
}

export type ParsedEndpoint =
	| { scope: "in"; port: string }
	| { scope: "out"; port: string }
	| { scope: "node"; nodeId: string; port: string };

/** Parses `$in.port`, `$out.port`, or `nodeId.port`; returns undefined when malformed. */
export function parseEndpoint(ref: unknown): ParsedEndpoint | undefined {
	if (typeof ref !== "string") return undefined;
	const dot = ref.indexOf(".");
	if (dot <= 0 || dot !== ref.lastIndexOf(".")) return undefined;
	const head = ref.slice(0, dot);
	const port = ref.slice(dot + 1);
	if (!PORT_NAME_PATTERN.test(port)) return undefined;
	if (head === "$in") return { scope: "in", port };
	if (head === "$out") return { scope: "out", port };
	if (!NODE_ID_PATTERN.test(head)) return undefined;
	return { scope: "node", nodeId: head, port };
}

/** Validates a git branch name (short name or `refs/heads/...`). */
export function validateTargetBranch(branch: unknown): string | undefined {
	if (typeof branch !== "string" || branch.length === 0) return "targetBranch must be a non-empty string";
	if (/[\s\x00-\x1f\x7f]/.test(branch)) return "targetBranch must not contain whitespace or control characters";
	if (branch.includes("..")) return "targetBranch must not contain '..'";
	if (/[~^:?*[\\]/.test(branch)) return "targetBranch must not contain ~ ^ : ? * [ or \\";
	if (branch.includes("@{") || branch === "@") return "targetBranch must not contain '@{' or be '@'";
	if (branch.startsWith("-") || branch.startsWith("/") || branch.endsWith("/") || branch.includes("//")) {
		return "targetBranch has an invalid '/' or leading '-'";
	}
	if (branch.endsWith(".") || branch.endsWith(".lock")) return "targetBranch must not end with '.' or '.lock'";
	if (branch.split("/").some((part) => part.startsWith("."))) return "targetBranch components must not start with '.'";
	return undefined;
}

interface EffectiveValidationBounds {
	maxConcurrencyLimit: number;
	maxTotalExpansionsLimit: number;
	maxDepthLimit: number;
	maxArtifactBytesLimit: number;
	maxAdapterTimeoutMs: number;
	maxPromptBytesLimit: number;
	allowedRuntimes: ReadonlySet<string>;
	allowConditionalEdges: boolean;
}

function isMapLike(value: unknown): value is ReadonlyMap<string, AdapterSpec> {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as Record<string, unknown>;
	return (
		typeof candidate.entries === "function" &&
		typeof candidate.get === "function" &&
		typeof candidate.has === "function" &&
		typeof candidate.keys === "function"
	);
}

function effectiveBounds(
	options: GraphValidationOptions | undefined,
	issues: GraphValidationIssue[],
): EffectiveValidationBounds | undefined {
	if (options === undefined) {
		return {
			maxConcurrencyLimit: MAX_CONCURRENCY_LIMIT,
			maxTotalExpansionsLimit: MAX_TOTAL_EXPANSIONS_LIMIT,
			maxDepthLimit: MAX_SUBGRAPH_DEPTH,
			maxArtifactBytesLimit: MAX_ARTIFACT_BYTES_LIMIT,
			maxAdapterTimeoutMs: MAX_ADAPTER_TIMEOUT_MS,
			maxPromptBytesLimit: MAX_PROMPT_BYTES_LIMIT,
			allowedRuntimes: new Set(),
			allowConditionalEdges: false,
		};
	}
	if (!isRecord(options)) {
		issues.push({ code: "invalid_validation_options", message: "validation options must be an object" });
		return undefined;
	}
	let invalid = false;
	const cap = (key: keyof GraphValidationOptions, value: unknown, hardMax: number): number => {
		if (value === undefined) return hardMax;
		if (!isPositiveBoundedInt(value, hardMax)) {
			issues.push({ code: "unsafe_limit", message: `validation option '${String(key)}' must be an integer in [1, ${hardMax}]` });
			invalid = true;
			return 0;
		}
		return value;
	};
	const maxConcurrencyLimit = cap("maxConcurrencyLimit", options.maxConcurrencyLimit, MAX_CONCURRENCY_LIMIT);
	const maxTotalExpansionsLimit = cap("maxTotalExpansionsLimit", options.maxTotalExpansionsLimit, MAX_TOTAL_EXPANSIONS_LIMIT);
	const maxDepthLimit = cap("maxDepthLimit", options.maxDepthLimit, MAX_SUBGRAPH_DEPTH);
	const maxArtifactBytesLimit = cap("maxArtifactBytesLimit", options.maxArtifactBytesLimit, MAX_ARTIFACT_BYTES_LIMIT);
	const maxAdapterTimeoutMs = cap("maxAdapterTimeoutMs", options.maxAdapterTimeoutMs, MAX_ADAPTER_TIMEOUT_MS);
	const maxPromptBytesLimit = cap("maxPromptBytesLimit", options.maxPromptBytesLimit, MAX_PROMPT_BYTES_LIMIT);

	const allowedRuntimes = new Set<string>();
	if (options.allowedRuntimes !== undefined) {
		if (!Array.isArray(options.allowedRuntimes)) {
			issues.push({ code: "invalid_validation_options", message: "validation option 'allowedRuntimes' must be an array of runtime ids" });
			invalid = true;
		} else {
			for (const runtime of options.allowedRuntimes) {
				if (typeof runtime !== "string" || !RUNTIME_ID_PATTERN.test(runtime)) {
					issues.push({ code: "invalid_validation_options", message: `validation option 'allowedRuntimes' contains invalid runtime id ${JSON.stringify(runtime)}` });
					invalid = true;
				} else {
					allowedRuntimes.add(runtime);
				}
			}
		}
	}

	let allowConditionalEdges = false;
	if (options.allowConditionalEdges !== undefined) {
		if (typeof options.allowConditionalEdges !== "boolean") {
			issues.push({ code: "invalid_validation_options", message: "validation option 'allowConditionalEdges' must be a boolean" });
			invalid = true;
		} else {
			allowConditionalEdges = options.allowConditionalEdges;
		}
	}

	if (options.adapters !== undefined && !isMapLike(options.adapters)) {
		issues.push({ code: "invalid_validation_options", message: "validation option 'adapters' must be a ReadonlyMap<string, AdapterSpec>" });
		invalid = true;
	}

	if (invalid) return undefined;
	return {
		maxConcurrencyLimit,
		maxTotalExpansionsLimit,
		maxDepthLimit,
		maxArtifactBytesLimit,
		maxAdapterTimeoutMs,
		maxPromptBytesLimit,
		allowedRuntimes,
		allowConditionalEdges,
	};
}

function hasConditionalOrSkipSemantics(edgeOptions: GraphEdgeOptions | undefined): boolean {
	if (!edgeOptions) return false;
	return (edgeOptions.when !== undefined && edgeOptions.when !== "always") || edgeOptions.onSkipped !== undefined;
}

function referencedAdapterIds(spec: SubGraphSpec): Set<string> {
	const out = new Set<string>();
	if (!Array.isArray(spec.nodes)) return out;
	for (const node of spec.nodes) {
		if (!isRecord(node)) continue;
		if (node.kind === "agent" && node.impl === "adapter" && typeof node.adapter === "string") {
			out.add(node.adapter);
		} else if (node.kind === "gate" && node.via === "cmd" && typeof node.adapter === "string") {
			out.add(node.adapter);
		}
	}
	return out;
}

function usesExpansionSafeguards(spec: SubGraphSpec, options?: GraphValidationOptions): boolean {
	if (spec.limits !== undefined) return true;
	if (isRecord(spec.adapters) && Object.keys(spec.adapters).length > 0) return true;
	if (isRecord(spec.artifacts) && Object.keys(spec.artifacts).length > 0) return true;
	if (options?.maxTotalExpansionsLimit !== undefined || options?.maxDepthLimit !== undefined) return true;
	if (options?.adapters !== undefined && options.adapters.size > 0) return true;
	if (options?.allowConditionalEdges === true) return true;
	for (const node of Array.isArray(spec.nodes) ? spec.nodes : []) {
		if (!isRecord(node)) continue;
		if (node.kind === "loop") return true;
		if (node.kind === "agent" && (node.impl === "adapter" || node.adapter !== undefined)) return true;
		if (node.kind === "gate" && node.adapter !== undefined) return true;
	}
	for (const edge of Array.isArray(spec.edges) ? spec.edges : []) {
		if (Array.isArray(edge) && edge.length === 3) return true;
	}
	return false;
}

function isValidArtifactKindName(kind: unknown): kind is ArtifactKind {
	return includes(ARTIFACT_KINDS, kind) || isCustomArtifactKind(kind);
}

function validateArtifactSpecs(
	map: unknown,
	bounds: EffectiveValidationBounds,
	issues: GraphValidationIssue[],
): Record<string, ArtifactTypeSpec> {
	const out = Object.create(null) as Record<string, ArtifactTypeSpec>;
	if (map === undefined) return out;
	if (!isRecord(map)) {
		issues.push({ code: "invalid_artifacts", message: "spec artifacts must be an object of ArtifactKind -> ArtifactTypeSpec" });
		return out;
	}
	for (const [kind, rawSpec] of Object.entries(map)) {
		if (!isValidArtifactKindName(kind)) {
			issues.push({ code: "invalid_artifact_kind", message: `spec artifacts declares invalid ArtifactKind ${JSON.stringify(kind)}` });
			continue;
		}
		if (!isRecord(rawSpec)) {
			issues.push({ code: "invalid_artifacts", message: `artifact '${kind}' spec must be an object` });
			continue;
		}
		for (const key of Object.keys(rawSpec)) {
			if (!ARTIFACT_TYPE_KEYS.has(key)) {
				issues.push({ code: "invalid_artifacts", message: `artifact '${kind}' has unknown field '${key}'` });
			}
		}
		if (!isPositiveBoundedInt(rawSpec.maxBytes, bounds.maxArtifactBytesLimit)) {
			issues.push({
				code: "unbounded_artifact_size",
				message: `artifact '${kind}' maxBytes must be an integer in [1, ${bounds.maxArtifactBytesLimit}]`,
			});
			continue;
		}
		if (rawSpec.format !== undefined && !includes(ARTIFACT_FORMATS, rawSpec.format)) {
			issues.push({ code: "invalid_artifacts", message: `artifact '${kind}' format must be "json" | "text" | "binary"` });
		}
		if (rawSpec.mediaType !== undefined && (typeof rawSpec.mediaType !== "string" || rawSpec.mediaType.length === 0 || /[\x00-\x1f\x7f]/.test(rawSpec.mediaType))) {
			issues.push({ code: "invalid_artifacts", message: `artifact '${kind}' mediaType must be a non-empty string without control chars` });
		}
		if (rawSpec.description !== undefined && typeof rawSpec.description !== "string") {
			issues.push({ code: "invalid_artifacts", message: `artifact '${kind}' description must be a string` });
		}
		out[kind] = rawSpec as unknown as ArtifactTypeSpec;
	}
	return out;
}

function validatePortMap(
	map: unknown,
	label: string,
	issues: GraphValidationIssue[],
	nodeId?: string,
	declaredArtifacts?: Readonly<Record<string, ArtifactTypeSpec>>,
): NodePortMap {
	if (map === undefined) return emptyPortMap();
	if (!isRecord(map)) {
		issues.push({ code: "invalid_port_map", message: `${label} must be an object of port -> ArtifactKind`, nodeId });
		return emptyPortMap();
	}
	const out = emptyPortMap();
	for (const [port, kind] of Object.entries(map)) {
		if (!PORT_NAME_PATTERN.test(port)) {
			issues.push({ code: "invalid_port_name", message: `${label} port '${port}' must match ${PORT_NAME_PATTERN}`, nodeId });
			continue;
		}
		if (includes(ARTIFACT_KINDS, kind)) {
			out[port] = kind;
			continue;
		}
		if (isCustomArtifactKind(kind)) {
			if (!ownPort(declaredArtifacts, kind)) {
				issues.push({
					code: "undeclared_artifact_kind",
					message: `${label} port '${port}' uses undeclared custom ArtifactKind '${kind}' (declare it in spec.artifacts with maxBytes)`,
					nodeId,
				});
				continue;
			}
			out[port] = kind;
			continue;
		}
		issues.push({ code: "invalid_artifact_kind", message: `${label} port '${port}' has unknown ArtifactKind ${JSON.stringify(kind)}`, nodeId });
	}
	return out;
}

function validateGraphLimits(limits: unknown, bounds: EffectiveValidationBounds, issues: GraphValidationIssue[]): GraphLimits {
	const out: GraphLimits = {};
	if (limits === undefined) return out;
	if (!isRecord(limits)) {
		issues.push({ code: "unsafe_limit", message: "spec limits must be an object" });
		return out;
	}
	for (const key of Object.keys(limits)) {
		if (!GRAPH_LIMIT_KEYS.has(key)) {
			issues.push({ code: "unsafe_limit", message: `spec limits has unknown field '${key}'` });
		}
	}
	const check = (key: keyof GraphLimits, max: number) => {
		const value = limits[key];
		if (value === undefined) return;
		if (!isPositiveBoundedInt(value, max)) {
			issues.push({ code: "unsafe_limit", message: `spec limits.${key} must be an integer in [1, ${max}]` });
		} else {
			out[key] = value;
		}
	};
	check("maxConcurrency", bounds.maxConcurrencyLimit);
	check("maxTotalExpansions", bounds.maxTotalExpansionsLimit);
	check("maxDepth", bounds.maxDepthLimit);
	check("maxArtifactBytes", bounds.maxArtifactBytesLimit);
	return out;
}

function validateStringRecord(
	raw: unknown,
	label: string,
	issues: GraphValidationIssue[],
	nodeId: string,
): Record<string, string> | undefined {
	if (!isRecord(raw)) {
		issues.push({ code: "invalid_repeat_config", message: `${label} must be an object mapping port -> port`, nodeId });
		return undefined;
	}
	const out = Object.create(null) as Record<string, string>;
	for (const [key, value] of Object.entries(raw)) {
		if (!PORT_NAME_PATTERN.test(key) || typeof value !== "string" || !PORT_NAME_PATTERN.test(value)) {
			issues.push({ code: "invalid_repeat_config", message: `${label} entry '${key}' -> ${JSON.stringify(value)} must use valid port names`, nodeId });
			continue;
		}
		out[key] = value;
	}
	return out;
}

function validateRepeatShape(raw: unknown, nodeId: string, issues: GraphValidationIssue[]): RepeatSpec | undefined {
	if (!isRecord(raw)) {
		issues.push({ code: "invalid_repeat_config", message: `loop node '${nodeId}' with over:"repeat" requires a repeat configuration object`, nodeId });
		return undefined;
	}
	for (const key of Object.keys(raw)) {
		if (!REPEAT_KEYS.has(key)) {
			issues.push({ code: "invalid_repeat_config", message: `loop node '${nodeId}' repeat has unknown field '${key}'`, nodeId });
		}
	}
	if (!isPositiveBoundedInt(raw.maxIterations, MAX_REPEAT_ITERATIONS)) {
		issues.push({ code: "unsafe_limit", message: `loop node '${nodeId}' repeat.maxIterations must be an integer in [1, ${MAX_REPEAT_ITERATIONS}]`, nodeId });
	}
	if (typeof raw.untilVerdict !== "string" || !PORT_NAME_PATTERN.test(raw.untilVerdict)) {
		issues.push({ code: "invalid_repeat_until", message: `loop node '${nodeId}' repeat.untilVerdict must be a valid port name`, nodeId });
	}
	const carry = validateStringRecord(raw.carry, `loop node '${nodeId}' repeat.carry`, issues, nodeId);
	if (carry && Object.keys(carry).length === 0) {
		issues.push({ code: "invalid_repeat_config", message: `loop node '${nodeId}' repeat.carry must declare at least one carried port`, nodeId });
	}
	const initialInputs = raw.initialInputs === undefined
		? undefined
		: validateStringRecord(raw.initialInputs, `loop node '${nodeId}' repeat.initialInputs`, issues, nodeId);
	const finalOutputs = raw.finalOutputs === undefined
		? undefined
		: validateStringRecord(raw.finalOutputs, `loop node '${nodeId}' repeat.finalOutputs`, issues, nodeId);
	return {
		maxIterations: raw.maxIterations as number,
		untilVerdict: raw.untilVerdict as string,
		carry: carry ?? {},
		...(initialInputs ? { initialInputs } : {}),
		...(finalOutputs ? { finalOutputs } : {}),
	};
}

function validateEdgeOptions(raw: unknown, edge: GraphEdge, issues: GraphValidationIssue[]): GraphEdgeOptions | undefined {
	if (!isRecord(raw)) {
		issues.push({ code: "invalid_edge_options", message: `edge options must be a plain object: ${JSON.stringify(raw)}`, edge });
		return undefined;
	}
	for (const key of Object.keys(raw)) {
		if (!EDGE_OPTION_KEYS.has(key)) {
			issues.push({ code: "invalid_edge_options", message: `edge options has unknown field '${key}'`, edge });
		}
	}
	if (raw.when !== undefined && !includes(EDGE_CONDITIONS, raw.when)) {
		issues.push({ code: "invalid_edge_condition", message: `edge options.when must be "always" | "verdict_pass" | "verdict_reject"`, edge });
	}
	if (raw.onSkipped !== undefined && !includes(SKIPPED_INPUT_POLICIES, raw.onSkipped)) {
		issues.push({ code: "invalid_edge_options", message: `edge options.onSkipped must be "skip" | "pass_outcome"`, edge });
	}
	return raw as GraphEdgeOptions;
}

function validateSingleAdapter(
	adapterId: string,
	raw: unknown,
	declaredArtifacts: Readonly<Record<string, ArtifactTypeSpec>>,
	bounds: EffectiveValidationBounds,
	issues: GraphValidationIssue[],
	where: string,
): { spec: AdapterSpec; inputs: NodePortMap; outputs: NodePortMap } | undefined {
	if (!ADAPTER_ID_PATTERN.test(adapterId)) {
		issues.push({ code: "invalid_adapter_id", message: `adapter id '${adapterId}'${where} must match ${ADAPTER_ID_PATTERN}` });
		return undefined;
	}
	if (!isRecord(raw)) {
		issues.push({ code: "invalid_adapter", message: `adapter '${adapterId}'${where} must be an object` });
		return undefined;
	}
	if (raw.id !== adapterId) {
		issues.push({ code: "adapter_id_mismatch", message: `adapter key '${adapterId}'${where} does not match adapter.id ${JSON.stringify(raw.id)}` });
	}
	const kind = raw.kind;
	if (kind !== "command" && kind !== "agent") {
		issues.push({ code: "invalid_adapter", message: `adapter '${adapterId}'${where} kind must be "command" | "agent"` });
		return undefined;
	}
	const allowedKeys = kind === "command" ? COMMAND_ADAPTER_KEYS : AGENT_ADAPTER_KEYS;
	for (const key of Object.keys(raw)) {
		if (!allowedKeys.has(key)) {
			issues.push({
				code: "unsafe_adapter_field",
				message: `adapter '${adapterId}'${where} contains disallowed field '${key}' (local policy owns executables, models, env, flags and capacities)`,
			});
		}
	}
	if (raw.description !== undefined && typeof raw.description !== "string") {
		issues.push({ code: "invalid_adapter", message: `adapter '${adapterId}'${where} description must be a string` });
	}
	if (raw.resource !== undefined && (typeof raw.resource !== "string" || !RESOURCE_NAME_PATTERN.test(raw.resource))) {
		issues.push({ code: "invalid_adapter", message: `adapter '${adapterId}'${where} resource must match ${RESOURCE_NAME_PATTERN}` });
	}
	if (!isPositiveBoundedInt(raw.timeoutMs, bounds.maxAdapterTimeoutMs)) {
		issues.push({ code: "unsafe_limit", message: `adapter '${adapterId}'${where} timeoutMs must be an integer in [1, ${bounds.maxAdapterTimeoutMs}]` });
	}
	if (!isPositiveBoundedInt(raw.maxOutputBytes, bounds.maxArtifactBytesLimit)) {
		issues.push({ code: "unsafe_limit", message: `adapter '${adapterId}'${where} maxOutputBytes must be an integer in [1, ${bounds.maxArtifactBytesLimit}]` });
	}
	const inputs = validatePortMap(raw.inputs, `adapter '${adapterId}' inputs`, issues, undefined, declaredArtifacts);
	const outputs = validatePortMap(raw.outputs, `adapter '${adapterId}' outputs`, issues, undefined, declaredArtifacts);
	if (!isRecord(raw.inputs)) issues.push({ code: "invalid_port_map", message: `adapter '${adapterId}'${where} inputs must be declared` });
	if (!isRecord(raw.outputs)) issues.push({ code: "invalid_port_map", message: `adapter '${adapterId}'${where} outputs must be declared` });

	if (kind === "command") {
		const pathErr = validateRelativeRepoPath(raw.script);
		if (pathErr) {
			issues.push({ code: "invalid_adapter", message: `command adapter '${adapterId}'${where} script invalid: ${pathErr}` });
		}
		if (raw.runtime !== undefined) {
			if (typeof raw.runtime !== "string" || !RUNTIME_ID_PATTERN.test(raw.runtime)) {
				issues.push({ code: "invalid_adapter", message: `command adapter '${adapterId}'${where} runtime must match ${RUNTIME_ID_PATTERN}` });
			} else if (raw.runtime !== "node" && !bounds.allowedRuntimes.has(raw.runtime)) {
				issues.push({
					code: "untrusted_runtime",
					message: `command adapter '${adapterId}'${where} runtime '${raw.runtime}' requires trusted local policy opt-in (node only by default)`,
				});
			}
		}
		if (raw.args !== undefined) {
			if (!Array.isArray(raw.args) || raw.args.length > MAX_ADAPTER_ARGS) {
				issues.push({ code: "unsafe_limit", message: `command adapter '${adapterId}'${where} args must be an array of at most ${MAX_ADAPTER_ARGS} strings` });
			} else {
				for (const arg of raw.args) {
					if (typeof arg !== "string" || arg.length > MAX_ADAPTER_ARG_LENGTH || arg.includes("\0")) {
						issues.push({ code: "invalid_adapter", message: `command adapter '${adapterId}'${where} args entries must be strings <= ${MAX_ADAPTER_ARG_LENGTH} chars without NUL` });
						break;
					}
				}
			}
		}
		if (raw.rejectExitCodes !== undefined) {
			if (!Array.isArray(raw.rejectExitCodes)) {
				issues.push({ code: "invalid_adapter", message: `command adapter '${adapterId}'${where} rejectExitCodes must be an array of integers in [1, 255]` });
			} else {
				const seen = new Set<number>();
				for (const code of raw.rejectExitCodes) {
					if (typeof code !== "number" || !Number.isInteger(code) || code < 1 || code > 255 || seen.has(code)) {
						issues.push({ code: "invalid_adapter", message: `command adapter '${adapterId}'${where} rejectExitCodes entries must be unique integers in [1, 255]` });
						break;
					}
					seen.add(code);
				}
				if (raw.rejectExitCodes.length > 0 && !Object.values(outputs).includes("VerdictRef")) {
					issues.push({ code: "invalid_adapter", message: `command adapter '${adapterId}'${where} with rejectExitCodes must declare at least one VerdictRef output` });
				}
			}
		}
		if (raw.replayPolicy !== undefined && !includes(REPLAY_POLICIES, raw.replayPolicy)) {
			issues.push({ code: "unsafe_replay_policy", message: `command adapter '${adapterId}'${where} replayPolicy must be "never" | "idempotent_only" | "operator_only"` });
		}
	} else {
		if (typeof raw.role !== "string" || !ROLE_NAME_PATTERN.test(raw.role)) {
			issues.push({ code: "invalid_adapter", message: `agent adapter '${adapterId}'${where} role must match ${ROLE_NAME_PATTERN}` });
		}
		const pathErr = validateRelativeRepoPath(raw.prompt);
		if (pathErr) {
			issues.push({ code: "invalid_adapter", message: `agent adapter '${adapterId}'${where} prompt invalid: ${pathErr}` });
		}
		if (raw.readOnly !== true) {
			issues.push({ code: "isolation_write_agent", message: `agent adapter '${adapterId}'${where} must declare readOnly: true` });
		}
		if (!isPositiveBoundedInt(raw.maxPromptBytes, bounds.maxPromptBytesLimit)) {
			issues.push({ code: "unsafe_limit", message: `agent adapter '${adapterId}'${where} maxPromptBytes must be an integer in [1, ${bounds.maxPromptBytesLimit}]` });
		}
		if (raw.replayPolicy !== undefined) {
			if (raw.replayPolicy === "idempotent_only" || !includes(REPLAY_POLICIES, raw.replayPolicy)) {
				issues.push({
					code: "unsafe_replay_policy",
					message: `agent adapter '${adapterId}'${where} replayPolicy cannot be "idempotent_only" (use "never" or "operator_only")`,
				});
			}
		}
	}
	return { spec: raw as unknown as AdapterSpec, inputs, outputs };
}

interface ResolvedAdapterEntry {
	spec: AdapterSpec;
	inputs: NodePortMap;
	outputs: NodePortMap;
	source: string;
}

function validateAdapterMap(
	map: unknown,
	declaredArtifacts: Readonly<Record<string, ArtifactTypeSpec>>,
	bounds: EffectiveValidationBounds,
	external: ReadonlyMap<string, AdapterSpec> | undefined,
	referenced: ReadonlySet<string>,
	issues: GraphValidationIssue[],
	where: string,
): { local: Map<string, ResolvedAdapterEntry>; resolved: Map<string, ResolvedAdapterEntry> } {
	const local = new Map<string, ResolvedAdapterEntry>();
	const resolved = new Map<string, ResolvedAdapterEntry>();
	if (map !== undefined && !isRecord(map)) {
		issues.push({ code: "invalid_adapter", message: `spec adapters${where} must be an object of adapterId -> AdapterSpec` });
	} else if (isRecord(map)) {
		for (const [id, raw] of Object.entries(map)) {
			const entry = validateSingleAdapter(id, raw, declaredArtifacts, bounds, issues, where);
			if (entry) {
				const rec = { ...entry, source: where || "spec" };
				local.set(id, rec);
				resolved.set(id, rec);
			}
		}
	}
	if (external) {
		for (const [id, raw] of external.entries()) {
			if (local.has(id)) {
				issues.push({ code: "ambiguous_adapter", message: `adapter '${id}'${where} is declared in both spec.adapters and external adapter registry` });
				continue;
			}
			// Only validate external adapters referenced by this graph so unrelated x-* declarations do not invalidate children.
			if (!referenced.has(id)) continue;
			const entry = validateSingleAdapter(id, raw, declaredArtifacts, bounds, issues, " (external registry)");
			if (entry) resolved.set(id, { ...entry, source: "external" });
		}
	}
	return { local, resolved };
}

function validateNodeShape(node: NodeSpec, issues: GraphValidationIssue[]): void {
	const nodeId = node.id;
	const raw = node as unknown as Record<string, unknown>;
	if (raw.label !== undefined && typeof raw.label !== "string") issues.push({ code: "invalid_node", message: `node '${nodeId}' label must be a string`, nodeId });
	if (raw.config !== undefined && !isRecord(raw.config)) issues.push({ code: "invalid_node", message: `node '${nodeId}' config must be an object`, nodeId });
	switch (node.kind) {
		case "agent":
			if (!includes(AGENT_IMPLS, raw.impl)) issues.push({ code: "invalid_agent_impl", message: `agent node '${nodeId}' has unknown impl ${JSON.stringify(raw.impl)}`, nodeId });
			if (raw.readOnly !== undefined && typeof raw.readOnly !== "boolean") issues.push({ code: "invalid_node", message: `agent node '${nodeId}' readOnly must be boolean`, nodeId });
			if (raw.impl === "adapter") {
				if (raw.adapter === undefined) {
					issues.push({ code: "missing_adapter", message: `agent node '${nodeId}' with impl:"adapter" must specify an adapter id`, nodeId });
				} else if (typeof raw.adapter !== "string" || !ADAPTER_ID_PATTERN.test(raw.adapter)) {
					issues.push({ code: "invalid_adapter_id", message: `agent node '${nodeId}' adapter id ${JSON.stringify(raw.adapter)} must match ${ADAPTER_ID_PATTERN}`, nodeId });
				}
			} else if (raw.adapter !== undefined) {
				issues.push({ code: "invalid_node", message: `agent node '${nodeId}' with built-in impl '${String(raw.impl)}' cannot specify adapter`, nodeId });
			}
			break;
		case "gate":
			if (!includes(GATE_VIAS, raw.via)) issues.push({ code: "invalid_gate_via", message: `gate node '${nodeId}' has unknown via ${JSON.stringify(raw.via)}`, nodeId });
			if (raw.adapter !== undefined) {
				if (raw.via !== "cmd") {
					issues.push({ code: "invalid_node", message: `gate node '${nodeId}' can only bind an adapter when via:"cmd"`, nodeId });
				} else if (typeof raw.adapter !== "string" || !ADAPTER_ID_PATTERN.test(raw.adapter)) {
					issues.push({ code: "invalid_adapter_id", message: `gate node '${nodeId}' adapter id ${JSON.stringify(raw.adapter)} must match ${ADAPTER_ID_PATTERN}`, nodeId });
				}
			}
			break;
		case "loop":
			if (!includes(LOOP_OVERS, raw.over)) issues.push({ code: "invalid_loop_over", message: `loop node '${nodeId}' over must be "once" | "tickets" | "repeat"`, nodeId });
			if (raw.mode !== undefined && !includes(LOOP_MODES, raw.mode)) issues.push({ code: "invalid_loop_mode", message: `loop node '${nodeId}' has unknown mode ${JSON.stringify(raw.mode)}`, nodeId });
			if (raw.sprint !== undefined && typeof raw.sprint !== "string") issues.push({ code: "invalid_node", message: `loop node '${nodeId}' sprint must be a string`, nodeId });
			if (typeof raw.subgraph !== "string" || !SPEC_ID_PATTERN.test(raw.subgraph)) {
				issues.push({ code: "invalid_loop_subgraph", message: `loop node '${nodeId}' must reference a valid subgraph id`, nodeId });
			}
			if (raw.over === "repeat") {
				if (raw.mode !== undefined) {
					issues.push({ code: "invalid_repeat_config", message: `loop node '${nodeId}' cannot set ticket-only field 'mode' when over:"repeat"`, nodeId });
				}
				if (raw.sprint !== undefined) {
					issues.push({ code: "invalid_repeat_config", message: `loop node '${nodeId}' cannot set ticket-only field 'sprint' when over:"repeat"`, nodeId });
				}
				validateRepeatShape(raw.repeat, nodeId, issues);
			} else if (raw.repeat !== undefined) {
				issues.push({ code: "invalid_repeat_config", message: `loop node '${nodeId}' repeat config is only valid when over:"repeat"`, nodeId });
			}
			break;
		case "memory":
			if (!includes(MEMORY_OPS, raw.op)) issues.push({ code: "invalid_memory_op", message: `memory node '${nodeId}' op must be "read" | "write"`, nodeId });
			if (!includes(MEMORY_TIERS, raw.tier)) issues.push({ code: "invalid_memory_tier", message: `memory node '${nodeId}' has unknown tier ${JSON.stringify(raw.tier)}`, nodeId });
			break;
		default:
			issues.push({ code: "invalid_node_kind", message: `node '${nodeId}' has unknown kind ${JSON.stringify(raw.kind)}`, nodeId });
	}
}

/** Node-to-node dependency edges (deduplicated), ignoring `$in` / `$out` and unknown endpoints. */
function nodeDependencies(spec: SubGraphSpec, ids: ReadonlySet<string>): Map<string, Set<string>> {
	const deps = new Map<string, Set<string>>();
	for (const id of ids) deps.set(id, new Set());
	for (const edge of Array.isArray(spec.edges) ? spec.edges : []) {
		if (!Array.isArray(edge)) continue;
		const from = parseEndpoint(edge[0]);
		const to = parseEndpoint(edge[1]);
		if (from?.scope !== "node" || to?.scope !== "node") continue;
		if (!ids.has(from.nodeId) || !ids.has(to.nodeId)) continue;
		deps.get(to.nodeId)!.add(from.nodeId);
	}
	return deps;
}

/** Kahn's algorithm with declaration-order tie-breaking. Returns the order and nodes left on cycles. */
function kahn(spec: SubGraphSpec): { order: string[]; cyclic: string[] } {
	const nodes = Array.isArray(spec.nodes) ? spec.nodes : [];
	const ids: string[] = [];
	const seen = new Set<string>();
	for (const node of nodes) {
		if (isRecord(node) && typeof node.id === "string" && !seen.has(node.id)) {
			seen.add(node.id);
			ids.push(node.id);
		}
	}
	const deps = nodeDependencies(spec, seen);
	const indegree = new Map<string, number>();
	const dependents = new Map<string, string[]>();
	for (const id of ids) {
		indegree.set(id, deps.get(id)!.size);
		dependents.set(id, []);
	}
	for (const id of ids) for (const dep of deps.get(id)!) dependents.get(dep)!.push(id);
	const index = new Map(ids.map((id, i) => [id, i]));
	const ready = ids.filter((id) => indegree.get(id) === 0);
	const order: string[] = [];
	while (ready.length > 0) {
		ready.sort((a, b) => index.get(a)! - index.get(b)!);
		const id = ready.shift()!;
		order.push(id);
		for (const next of dependents.get(id)!) {
			const remaining = indegree.get(next)! - 1;
			indegree.set(next, remaining);
			if (remaining === 0) ready.push(next);
		}
	}
	const placed = new Set(order);
	return { order, cyclic: ids.filter((id) => !placed.has(id)) };
}

/** Deterministic topological node order. Throws on cycles (fail closed). */
export function topologicalOrder(spec: SubGraphSpec): string[] {
	const { order, cyclic } = kahn(spec);
	if (cyclic.length > 0) throw new Error(`graph_cycle: subgraph '${spec.id}' has a cycle through ${cyclic.join(", ")}`);
	return order;
}

/** Subgraph IDs referenced by loop nodes in declaration order (deduplicated). */
export function referencedSubgraphIds(spec: SubGraphSpec): string[] {
	const out: string[] = [];
	for (const node of Array.isArray(spec.nodes) ? spec.nodes : []) {
		if (isRecord(node) && node.kind === "loop" && typeof node.subgraph === "string" && !out.includes(node.subgraph)) out.push(node.subgraph);
	}
	return out;
}

function collectReachableSubgraphEntries(
	spec: SubGraphSpec,
	subgraphs: ReadonlyMap<string, SubGraphSpec>,
): Array<{ key: string; spec: SubGraphSpec }> {
	const out: Array<{ key: string; spec: SubGraphSpec }> = [];
	const visited = new Set<string>();
	const queue = [...referencedSubgraphIds(spec)];
	while (queue.length > 0) {
		const id = queue.shift()!;
		if (visited.has(id)) continue;
		visited.add(id);
		const child = subgraphs.get(id);
		if (!child || !isRecord(child)) continue;
		out.push({ key: id, spec: child });
		queue.push(...referencedSubgraphIds(child));
	}
	return out;
}

/**
 * All subgraphs transitively reachable from `spec` through loop nodes (excluding `spec` itself
 * unless it is reached recursively). Unknown IDs are skipped.
 */
export function collectReachableSubgraphs(spec: SubGraphSpec, subgraphs: ReadonlyMap<string, SubGraphSpec>): SubGraphSpec[] {
	return collectReachableSubgraphEntries(spec, subgraphs).map((entry) => entry.spec);
}

/** Finds a recursive chain reachable from `spec` (e.g. [A, B, A]); undefined if none. */
function findRecursion(spec: SubGraphSpec, subgraphs: ReadonlyMap<string, SubGraphSpec> | undefined): string[] | undefined {
	const stack: string[] = [spec.id];
	const done = new Set<string>();
	const visit = (current: SubGraphSpec): string[] | undefined => {
		for (const ref of referencedSubgraphIds(current)) {
			const at = stack.indexOf(ref);
			if (at >= 0) return [...stack.slice(at), ref];
			if (done.has(ref)) continue;
			const child = ref === spec.id ? spec : subgraphs?.get(ref);
			if (!child || !isRecord(child)) continue;
			stack.push(ref);
			const found = visit(child);
			stack.pop();
			if (found) return found;
			done.add(ref);
		}
		return undefined;
	};
	return visit(spec);
}

function samePortMap(a: NodePortMap, b: NodePortMap): boolean {
	const ak = Object.keys(a).sort();
	const bk = Object.keys(b).sort();
	return ak.length === bk.length && ak.every((key, i) => key === bk[i] && ownPort(a, key) === ownPort(b, key));
}

function validateRepeatBindings(
	nodeId: string,
	repeat: RepeatSpec,
	loopInputs: NodePortMap,
	loopOutputs: NodePortMap,
	child: SubGraphSpec,
	issues: GraphValidationIssue[],
): void {
	const childInputs = (isRecord(child.inputs) ? child.inputs : emptyPortMap()) as NodePortMap;
	const childOutputs = (isRecord(child.outputs) ? child.outputs : emptyPortMap()) as NodePortMap;

	if (typeof repeat.untilVerdict === "string" && PORT_NAME_PATTERN.test(repeat.untilVerdict)) {
		const untilKind = ownPort(childOutputs, repeat.untilVerdict);
		if (untilKind !== "VerdictRef") {
			issues.push({
				code: "invalid_repeat_until",
				message: `loop node '${nodeId}' repeat.untilVerdict '${repeat.untilVerdict}' must be a VerdictRef output of subgraph '${child.id}'`,
				nodeId,
			});
		}
	}

	if (isRecord(repeat.carry)) {
		for (const [childIn, childOut] of Object.entries(repeat.carry)) {
			if (!PORT_NAME_PATTERN.test(childIn) || typeof childOut !== "string" || !PORT_NAME_PATTERN.test(childOut)) continue;
			const inKind = ownPort(childInputs, childIn);
			const outKind = ownPort(childOutputs, childOut);
			if (!inKind) {
				issues.push({ code: "unknown_port", message: `loop node '${nodeId}' repeat.carry input '${childIn}' is not declared on subgraph '${child.id}'`, nodeId });
			} else if (!outKind) {
				issues.push({ code: "unknown_port", message: `loop node '${nodeId}' repeat.carry output '${childOut}' is not declared on subgraph '${child.id}'`, nodeId });
			} else if (inKind !== outKind) {
				issues.push({ code: "repeat_port_mismatch", message: `loop node '${nodeId}' repeat.carry ${childIn} (${inKind}) <- ${childOut} (${outKind}) type mismatch`, nodeId });
			}
		}
	}

	// Iteration 1 inputs (defaults to identity from loop inputs to child inputs).
	const initialMap = repeat.initialInputs !== undefined && isRecord(repeat.initialInputs)
		? repeat.initialInputs
		: Object.fromEntries(Object.keys(loopInputs).map((p) => [p, p]));
	const suppliedChildInputs = new Set<string>();
	for (const [loopIn, childIn] of Object.entries(initialMap)) {
		if (!PORT_NAME_PATTERN.test(loopIn) || typeof childIn !== "string" || !PORT_NAME_PATTERN.test(childIn)) continue;
		const loopKind = ownPort(loopInputs, loopIn);
		const childKind = ownPort(childInputs, childIn);
		if (!loopKind) {
			issues.push({ code: "unknown_port", message: `loop node '${nodeId}' repeat.initialInputs source '${loopIn}' is not a declared loop input`, nodeId });
		} else if (!childKind) {
			issues.push({ code: "unknown_port", message: `loop node '${nodeId}' repeat.initialInputs target '${childIn}' is not a declared input of subgraph '${child.id}'`, nodeId });
		} else if (loopKind !== childKind) {
			issues.push({ code: "repeat_port_mismatch", message: `loop node '${nodeId}' repeat.initialInputs ${loopIn} (${loopKind}) -> ${childIn} (${childKind}) type mismatch`, nodeId });
		}
		if (suppliedChildInputs.has(childIn)) {
			issues.push({ code: "duplicate_input_binding", message: `loop node '${nodeId}' repeat.initialInputs binds child input '${childIn}' more than once`, nodeId });
		}
		suppliedChildInputs.add(childIn);
	}
	for (const loopIn of Object.keys(loopInputs)) {
		if (!ownPort(initialMap, loopIn)) {
			issues.push({ code: "repeat_port_mismatch", message: `loop node '${nodeId}' input '${loopIn}' is not mapped in repeat.initialInputs`, nodeId });
		}
	}
	for (const childIn of Object.keys(childInputs)) {
		if (!suppliedChildInputs.has(childIn)) {
			issues.push({ code: "unbound_input", message: `loop node '${nodeId}' subgraph '${child.id}' input '${childIn}' has no initial input binding`, nodeId });
		}
	}

	// Final outputs (defaults to identity from child outputs to loop outputs).
	const finalMap = repeat.finalOutputs !== undefined && isRecord(repeat.finalOutputs)
		? repeat.finalOutputs
		: Object.fromEntries(Object.keys(loopOutputs).map((p) => [p, p]));
	const boundLoopOutputs = new Set<string>();
	for (const [childOut, loopOut] of Object.entries(finalMap)) {
		if (!PORT_NAME_PATTERN.test(childOut) || typeof loopOut !== "string" || !PORT_NAME_PATTERN.test(loopOut)) continue;
		const childKind = ownPort(childOutputs, childOut);
		const loopKind = ownPort(loopOutputs, loopOut);
		if (!childKind) {
			issues.push({ code: "unknown_port", message: `loop node '${nodeId}' repeat.finalOutputs source '${childOut}' is not a declared output of subgraph '${child.id}'`, nodeId });
		} else if (!loopKind) {
			issues.push({ code: "unknown_port", message: `loop node '${nodeId}' repeat.finalOutputs target '${loopOut}' is not a declared loop output`, nodeId });
		} else if (childKind !== loopKind) {
			issues.push({ code: "repeat_port_mismatch", message: `loop node '${nodeId}' repeat.finalOutputs ${childOut} (${childKind}) -> ${loopOut} (${loopKind}) type mismatch`, nodeId });
		}
		if (boundLoopOutputs.has(loopOut)) {
			issues.push({ code: "duplicate_input_binding", message: `loop node '${nodeId}' repeat.finalOutputs binds loop output '${loopOut}' more than once`, nodeId });
		}
		boundLoopOutputs.add(loopOut);
	}
	for (const loopOut of Object.keys(loopOutputs)) {
		if (!boundLoopOutputs.has(loopOut)) {
			issues.push({ code: "unbound_output", message: `loop node '${nodeId}' output '${loopOut}' is not mapped in repeat.finalOutputs`, nodeId });
		}
	}
}

function validateSubGraphInternal(
	spec: SubGraphSpec,
	subgraphs: ReadonlyMap<string, SubGraphSpec> | undefined,
	bounds: EffectiveValidationBounds,
	options: GraphValidationOptions | undefined,
	ctx: { isRoot: boolean; skipCapabilityEdgeCheck: boolean },
): GraphValidationResult {
	const issues: GraphValidationIssue[] = [];
	if (!isRecord(spec)) {
		return { ok: false, issues: [{ code: "invalid_spec", message: "spec must be an object" }], order: [] };
	}
	if (spec.version !== 1) issues.push({ code: "invalid_version", message: `spec version must be 1 (got ${JSON.stringify(spec.version)})` });
	if (typeof spec.id !== "string" || !SPEC_ID_PATTERN.test(spec.id)) issues.push({ code: "invalid_id", message: `spec id must match ${SPEC_ID_PATTERN}` });
	if (typeof spec.label !== "string") issues.push({ code: "invalid_label", message: "spec label must be a string" });

	const declaredArtifacts = validateArtifactSpecs(spec.artifacts, bounds, issues);
	const limits = validateGraphLimits(spec.limits, bounds, issues);
	const referenced = referencedAdapterIds(spec);
	const { resolved: adapters } = validateAdapterMap(spec.adapters, declaredArtifacts, bounds, options?.adapters, referenced, issues, "");

	const graphInputs = validatePortMap(spec.inputs, "spec inputs", issues, undefined, declaredArtifacts);
	const graphOutputs = validatePortMap(spec.outputs, "spec outputs", issues, undefined, declaredArtifacts);
	if (!isRecord(spec.inputs)) issues.push({ code: "invalid_port_map", message: "spec inputs must be declared" });
	if (!isRecord(spec.outputs)) issues.push({ code: "invalid_port_map", message: "spec outputs must be declared" });

	const nodes = new Map<string, { node: NodeSpec; inputs: NodePortMap; outputs: NodePortMap }>();
	if (!Array.isArray(spec.nodes)) {
		issues.push({ code: "invalid_nodes", message: "spec nodes must be an array" });
	} else {
		for (const node of spec.nodes) {
			if (!isRecord(node)) {
				issues.push({ code: "invalid_node", message: "node must be an object" });
				continue;
			}
			const nodeId = node.id;
			if (typeof nodeId !== "string" || !NODE_ID_PATTERN.test(nodeId)) {
				issues.push({ code: "invalid_node_id", message: `node id ${JSON.stringify(nodeId)} must match ${NODE_ID_PATTERN}` });
				continue;
			}
			if (nodes.has(nodeId)) {
				issues.push({ code: "duplicate_node_id", message: `duplicate node id '${nodeId}'`, nodeId });
				continue;
			}
			validateNodeShape(node, issues);
			const inputs = validatePortMap(node.inputs, `node '${nodeId}' inputs`, issues, nodeId, declaredArtifacts);
			const outputs = validatePortMap(node.outputs, `node '${nodeId}' outputs`, issues, nodeId, declaredArtifacts);
			nodes.set(nodeId, { node, inputs, outputs });

			// Adapter binding checks (existence, kind match, exact port equality).
			const boundAdapterId =
				(node.kind === "agent" && node.impl === "adapter" && typeof node.adapter === "string" && ADAPTER_ID_PATTERN.test(node.adapter)) ||
				(node.kind === "gate" && node.via === "cmd" && typeof node.adapter === "string" && ADAPTER_ID_PATTERN.test(node.adapter))
					? node.adapter
					: undefined;
			if (boundAdapterId) {
				const entry = adapters.get(boundAdapterId);
				if (!entry) {
					if (!options?.adapters?.has(boundAdapterId)) {
						issues.push({ code: "unknown_adapter", message: `node '${nodeId}' references unknown adapter '${boundAdapterId}'`, nodeId });
					}
				} else {
					const expectedKind = node.kind === "agent" ? "agent" : "command";
					if (entry.spec.kind !== expectedKind) {
						issues.push({
							code: "adapter_kind_mismatch",
							message: `node '${nodeId}' (${node.kind}) cannot bind ${entry.spec.kind} adapter '${boundAdapterId}'`,
							nodeId,
						});
					}
					if (!samePortMap(inputs, entry.inputs) || !samePortMap(outputs, entry.outputs)) {
						issues.push({
							code: "adapter_port_mismatch",
							message: `node '${nodeId}' inputs/outputs must match adapter '${boundAdapterId}' declared ports`,
							nodeId,
						});
					}
				}
			}
		}
	}

	// Edges: endpoint direction, declared ports, kind equality, unique target bindings, options.
	const boundTargets = new Map<string, GraphEdge>();
	if (!Array.isArray(spec.edges)) {
		issues.push({ code: "invalid_edges", message: "spec edges must be an array" });
	} else {
		for (const edge of spec.edges) {
			if (!Array.isArray(edge) || (edge.length !== 2 && edge.length !== 3) || typeof edge[0] !== "string" || typeof edge[1] !== "string") {
				issues.push({ code: "invalid_edge", message: `edge must be a [fromPort, toPort] or [fromPort, toPort, options] tuple: ${JSON.stringify(edge)}` });
				continue;
			}
			const edgeOptions = edge.length === 3 ? validateEdgeOptions(edge[2], edge, issues) : undefined;
			const from = parseEndpoint(edge[0]);
			const to = parseEndpoint(edge[1]);
			let fromKind: ArtifactKind | undefined;
			let toKind: ArtifactKind | undefined;
			if (!from) {
				issues.push({ code: "invalid_edge_endpoint", message: `malformed edge source '${edge[0]}'`, edge });
			} else if (from.scope === "out") {
				issues.push({ code: "invalid_edge_direction", message: `'$out.*' may only be an edge target ('${edge[0]}')`, edge });
			} else if (from.scope === "in") {
				fromKind = ownPort(graphInputs, from.port);
				if (!fromKind) issues.push({ code: "unknown_port", message: `edge source '${edge[0]}' is not a declared spec input`, edge });
			} else {
				const entry = nodes.get(from.nodeId);
				if (!entry) issues.push({ code: "unknown_node", message: `edge source references unknown node '${from.nodeId}'`, edge });
				else {
					fromKind = ownPort(entry.outputs, from.port);
					if (!fromKind) issues.push({ code: "unknown_port", message: `edge source '${edge[0]}' is not a declared output of node '${from.nodeId}'`, nodeId: from.nodeId, edge });
				}
			}
			if (!to) {
				issues.push({ code: "invalid_edge_endpoint", message: `malformed edge target '${edge[1]}'`, edge });
			} else if (to.scope === "in") {
				issues.push({ code: "invalid_edge_direction", message: `'$in.*' may only be an edge source ('${edge[1]}')`, edge });
			} else if (to.scope === "out") {
				toKind = ownPort(graphOutputs, to.port);
				if (!toKind) issues.push({ code: "unknown_port", message: `edge target '${edge[1]}' is not a declared spec output`, edge });
			} else {
				const entry = nodes.get(to.nodeId);
				if (!entry) issues.push({ code: "unknown_node", message: `edge target references unknown node '${to.nodeId}'`, edge });
				else {
					toKind = ownPort(entry.inputs, to.port);
					if (!toKind) issues.push({ code: "unknown_port", message: `edge target '${edge[1]}' is not a declared input of node '${to.nodeId}'`, nodeId: to.nodeId, edge });
				}
			}
			if (fromKind && toKind && fromKind !== toKind) {
				issues.push({ code: "port_type_mismatch", message: `edge ${edge[0]} (${fromKind}) -> ${edge[1]} (${toKind}) has mismatched ArtifactKind`, edge });
			}
			if (edgeOptions) {
				if (!ctx.skipCapabilityEdgeCheck && !bounds.allowConditionalEdges && hasConditionalOrSkipSemantics(edgeOptions)) {
					issues.push({
						code: "unsupported_edge_semantics",
						message: `edge ${edge[0]} -> ${edge[1]} uses conditional/skip semantics, which require explicit allowConditionalEdges capability`,
						edge,
					});
				}
				if (edgeOptions.when !== undefined && edgeOptions.when !== "always") {
					if (fromKind && fromKind !== "VerdictRef") {
						issues.push({
							code: "invalid_edge_condition",
							message: `edge ${edge[0]} -> ${edge[1]} condition '${edgeOptions.when}' requires a VerdictRef source (got ${fromKind})`,
							edge,
						});
					}
					if (to && to.scope === "out") {
						issues.push({
							code: "invalid_edge_options",
							message: `conditional edge '${edgeOptions.when}' cannot target spec output '${edge[1]}'`,
							edge,
						});
					}
				}
				if (edgeOptions.onSkipped === "pass_outcome" && to && to.scope === "out") {
					issues.push({
						code: "invalid_edge_options",
						message: `onSkipped:'pass_outcome' cannot target spec output '${edge[1]}'`,
						edge,
					});
				}
			}
			if (to && to.scope !== "in") {
				const prior = boundTargets.get(edge[1]);
				if (prior) issues.push({ code: "duplicate_input_binding", message: `target '${edge[1]}' is bound more than once`, edge });
				else boundTargets.set(edge[1], edge);
			}
		}
	}
	// Every declared node input and spec output must be bound (the executor cannot invent artifacts).
	for (const [nodeId, entry] of nodes) {
		for (const port of Object.keys(entry.inputs)) {
			if (!boundTargets.has(`${nodeId}.${port}`)) issues.push({ code: "unbound_input", message: `input '${nodeId}.${port}' has no incoming edge`, nodeId });
		}
	}
	for (const port of Object.keys(graphOutputs)) {
		if (!boundTargets.has(`$out.${port}`)) issues.push({ code: "unbound_output", message: `spec output '$out.${port}' has no incoming edge` });
	}

	// Loops: subgraph existence, port compatibility for inline/repeat expansion, recursion.
	for (const [nodeId, entry] of nodes) {
		const node = entry.node;
		if (node.kind !== "loop" || typeof node.subgraph !== "string") continue;
		if (node.subgraph === spec.id) continue; // reported below as recursion
		if (!subgraphs) continue;
		const child = subgraphs.get(node.subgraph);
		if (!child) {
			issues.push({ code: "unknown_subgraph", message: `loop node '${nodeId}' references unknown subgraph '${node.subgraph}'`, nodeId });
			continue;
		}
		if (node.over === "once" && isRecord(child.inputs) && isRecord(child.outputs)) {
			if (!samePortMap(entry.inputs, child.inputs)) {
				issues.push({ code: "subgraph_port_mismatch", message: `loop node '${nodeId}' inputs must equal subgraph '${child.id}' inputs`, nodeId });
			}
			for (const [port, kind] of Object.entries(entry.outputs)) {
				if (ownPort(child.outputs as NodePortMap, port) !== kind) {
					issues.push({ code: "subgraph_port_mismatch", message: `loop node '${nodeId}' output '${port}' (${kind}) is not provided by subgraph '${child.id}'`, nodeId });
				}
			}
		} else if (node.over === "repeat" && isRecord(node.repeat) && isRecord(child.inputs) && isRecord(child.outputs)) {
			validateRepeatBindings(nodeId, node.repeat, entry.inputs, entry.outputs, child, issues);
		}
	}

	let hasRecursion = false;
	if (typeof spec.id === "string") {
		const chain = findRecursion(spec, subgraphs);
		if (chain) {
			hasRecursion = true;
			issues.push({ code: "subgraph_recursion", message: `recursive subgraph chain: ${chain.join(" -> ")}` });
		}
	}

	// When invoked as root with a registry, validate each reachable subgraph once (O(V+E), no recursion blowup)
	// and check cross-graph artifact limit & adapter consistency.
	if (ctx.isRoot && subgraphs) {
		const reachableEntries = collectReachableSubgraphEntries(spec, subgraphs);
		const reachableSpecs = reachableEntries.map((entry) => entry.spec);
		for (const { key, spec: child } of reachableEntries) {
			if (key === spec.id || child === spec) continue;
			if (child.id !== key) {
				issues.push({ code: "subgraph_id_mismatch", message: `registry key '${key}' maps to spec id ${JSON.stringify(child.id)}` });
			}
			const childRes = validateSubGraphInternal(child, subgraphs, bounds, options, {
				isRoot: false,
				skipCapabilityEdgeCheck: ctx.skipCapabilityEdgeCheck,
			});
			for (const issue of childRes.issues) {
				issues.push({ ...issue, message: `subgraph '${child.id}': ${issue.message}` });
			}
		}
		checkArtifactConsistencyAcrossReachable(spec, reachableSpecs, issues);
		checkAdapterAmbiguityAcrossReachable(spec, reachableSpecs, options?.adapters, issues);
	}

	if (!hasRecursion && usesExpansionSafeguards(spec, options)) {
		const maxTotalExpansions = Math.min(limits.maxTotalExpansions ?? DEFAULT_MAX_TOTAL_EXPANSIONS, bounds.maxTotalExpansionsLimit);
		const maxDepth = Math.min(limits.maxDepth ?? DEFAULT_MAX_DEPTH, bounds.maxDepthLimit);
		const expansion = computeWorkflowExpansion(spec, subgraphs, { maxTotalExpansions, maxDepth });
		if (!expansion.ok) {
			const duplicateUnsafe = expansion.code === "unsafe_limit" && issues.some((i) => i.code === "unsafe_limit");
			if (!duplicateUnsafe) issues.push({ code: expansion.code, message: expansion.message });
		}
	}

	const { order, cyclic } = kahn(spec);
	if (cyclic.length > 0) {
		for (const nodeId of cyclic) issues.push({ code: "graph_cycle", message: `node '${nodeId}' is on or behind a dependency cycle`, nodeId });
	}
	const ok = issues.length === 0;
	return { ok, issues, order: ok ? order : [] };
}

export function validateSubGraphSpec(
	spec: SubGraphSpec,
	subgraphs?: ReadonlyMap<string, SubGraphSpec>,
	options?: GraphValidationOptions,
): GraphValidationResult {
	const optionIssues: GraphValidationIssue[] = [];
	const bounds = effectiveBounds(options, optionIssues);
	if (!bounds) return { ok: false, issues: optionIssues, order: [] };
	return validateSubGraphInternal(spec, subgraphs, bounds, options, { isRoot: true, skipCapabilityEdgeCheck: false });
}

function isolationIssuesFor(graph: SubGraphSpec, where: string, issues: GraphValidationIssue[]): void {
	for (const node of Array.isArray(graph.nodes) ? graph.nodes : []) {
		if (!isRecord(node) || node.kind !== "agent") continue;
		const readOnlyOk = node.readOnly === true || (node.readOnly === undefined && includes(READ_ONLY_AGENT_IMPLS, node.impl));
		if (!readOnlyOk) {
			issues.push({ code: "isolation_write_agent", message: `read_research forbids write-capable agent '${node.id}' (impl ${node.impl})${where}`, nodeId: node.id });
		} else if (includes(BRANCH_MUTATING_AGENT_IMPLS, node.impl)) {
			issues.push({ code: "isolation_branch_mutation", message: `read_research forbids branch-mutating agent impl '${node.impl}' on '${node.id}'${where}`, nodeId: node.id });
		}
	}
}

function adapterForbiddenIssuesFor(graph: SubGraphSpec, where: string, issues: GraphValidationIssue[]): void {
	if (isRecord(graph.adapters) && Object.keys(graph.adapters).length > 0) {
		issues.push({
			code: "isolation_adapter_forbidden",
			message: `branch_build forbids declarative adapters${where} (project-local adapters are read_research only)`,
		});
	}
	for (const node of Array.isArray(graph.nodes) ? graph.nodes : []) {
		if (!isRecord(node)) continue;
		if ((node.kind === "agent" && (node.impl === "adapter" || node.adapter !== undefined)) || (node.kind === "gate" && node.adapter !== undefined)) {
			issues.push({
				code: "isolation_adapter_forbidden",
				message: `branch_build forbids adapter node '${node.id}'${where} (project-local adapters are read_research only)`,
				nodeId: node.id,
			});
		}
	}
}

function conditionalEdgeForbiddenIssuesFor(graph: SubGraphSpec, where: string, issues: GraphValidationIssue[]): void {
	for (const edge of Array.isArray(graph.edges) ? graph.edges : []) {
		if (!Array.isArray(edge) || edge.length !== 3 || !isRecord(edge[2])) continue;
		if (hasConditionalOrSkipSemantics(edge[2] as GraphEdgeOptions)) {
			issues.push({
				code: "unsupported_edge_semantics",
				message: `branch_build forbids conditional/skip edge semantics on ${String(edge[0])} -> ${String(edge[1])}${where}`,
				edge: edge as GraphEdge,
			});
		}
	}
}

function checkArtifactConsistencyAcrossReachable(
	root: SubGraphSpec,
	reachable: ReadonlyArray<SubGraphSpec>,
	issues: GraphValidationIssue[],
): void {
	const seen = new Map<string, { maxBytes: number; format: string | null; mediaType: string | null; where: string }>();
	const record = (graph: SubGraphSpec, where: string) => {
		if (!isRecord(graph.artifacts)) return;
		for (const [kind, rawSpec] of Object.entries(graph.artifacts)) {
			if (!isValidArtifactKindName(kind) || !isRecord(rawSpec)) continue;
			if (typeof rawSpec.maxBytes !== "number" || !Number.isFinite(rawSpec.maxBytes)) continue;
			const entry = {
				maxBytes: rawSpec.maxBytes,
				format: typeof rawSpec.format === "string" ? rawSpec.format : null,
				mediaType: typeof rawSpec.mediaType === "string" ? rawSpec.mediaType : null,
				where,
			};
			const prior = seen.get(kind);
			if (prior) {
				if (prior.maxBytes !== entry.maxBytes || prior.format !== entry.format || prior.mediaType !== entry.mediaType) {
					const diffs: string[] = [];
					if (prior.maxBytes !== entry.maxBytes) diffs.push(`maxBytes ${prior.maxBytes} vs ${entry.maxBytes}`);
					if (prior.format !== entry.format) diffs.push(`format ${JSON.stringify(prior.format)} vs ${JSON.stringify(entry.format)}`);
					if (prior.mediaType !== entry.mediaType) diffs.push(`mediaType ${JSON.stringify(prior.mediaType)} vs ${JSON.stringify(entry.mediaType)}`);
					issues.push({
						code: "conflicting_artifact_spec",
						message: `artifact '${kind}' has conflicting declarations in ${prior.where} and ${where}: ${diffs.join(", ")}`,
					});
				}
			} else {
				seen.set(kind, entry);
			}
		}
	};
	record(root, `graph '${root.id}'`);
	for (const child of reachable) {
		record(child, `subgraph '${child.id}'`);
	}
}

function checkAdapterAmbiguityAcrossReachable(
	spec: SubGraphSpec,
	reachable: ReadonlyArray<SubGraphSpec>,
	external: ReadonlyMap<string, AdapterSpec> | undefined,
	issues: GraphValidationIssue[],
): void {
	const seen = new Map<string, { canonical: string; where: string }>();
	const record = (graph: SubGraphSpec, where: string) => {
		if (!isRecord(graph.adapters)) return;
		for (const [id, raw] of Object.entries(graph.adapters)) {
			let canonical: string;
			try {
				canonical = canonicalJson(raw);
			} catch {
				continue;
			}
			const prior = seen.get(id);
			if (prior && prior.canonical !== canonical) {
				issues.push({
					code: "ambiguous_adapter",
					message: `adapter '${id}' has conflicting declarations in ${prior.where} and ${where}`,
				});
			} else if (!prior) {
				seen.set(id, { canonical, where });
			}
		}
	};
	record(spec, `graph '${spec.id}'`);
	for (const child of reachable) {
		record(child, `subgraph '${child.id}'`);
	}
	if (external) {
		for (const id of external.keys()) {
			const prior = seen.get(id);
			if (prior && prior.where !== `graph '${spec.id}'`) {
				issues.push({
					code: "ambiguous_adapter",
					message: `adapter '${id}' is declared in both ${prior.where} and external adapter registry`,
				});
			}
		}
	}
}

export function validateWorkflowSpec(
	spec: WorkflowSpec,
	subgraphs?: ReadonlyMap<string, SubGraphSpec>,
	options?: GraphValidationOptions,
): GraphValidationResult {
	const optionIssues: GraphValidationIssue[] = [];
	const bounds = effectiveBounds(options, optionIssues);
	if (!bounds) return { ok: false, issues: optionIssues, order: [] };
	if (!isRecord(spec)) {
		return { ok: false, issues: [{ code: "invalid_spec", message: "spec must be an object" }], order: [] };
	}

	const isBranchBuild = spec.isolation === "branch_build";
	const base = validateSubGraphInternal(spec, subgraphs, bounds, options, {
		isRoot: true,
		skipCapabilityEdgeCheck: isBranchBuild,
	});
	const issues = [...base.issues];

	if (spec.maxConcurrency !== undefined) {
		if (!isPositiveBoundedInt(spec.maxConcurrency, bounds.maxConcurrencyLimit)) {
			issues.push({ code: "unsafe_limit", message: `workflow maxConcurrency must be an integer in [1, ${bounds.maxConcurrencyLimit}]` });
		} else if (isRecord(spec.limits) && spec.limits.maxConcurrency !== undefined && spec.limits.maxConcurrency !== spec.maxConcurrency) {
			issues.push({ code: "unsafe_limit", message: `workflow maxConcurrency (${spec.maxConcurrency}) conflicts with limits.maxConcurrency (${spec.limits.maxConcurrency})` });
		}
	}

	if (!includes(ISOLATIONS, spec.isolation)) {
		issues.push({ code: "invalid_isolation", message: `isolation must be "read_research" | "branch_build" (got ${JSON.stringify(spec.isolation)})` });
	} else if (spec.isolation === "read_research") {
		if (spec.targetBranch !== undefined) {
			issues.push({ code: "isolation_branch_mutation", message: "read_research workflows cannot set targetBranch (branch_build only)" });
		}
		isolationIssuesFor(spec, "", issues);
		for (const node of Array.isArray(spec.nodes) ? spec.nodes : []) {
			if (!isRecord(node) || node.kind !== "loop" || typeof node.subgraph !== "string") continue;
			if (!subgraphs?.has(node.subgraph) && node.subgraph !== spec.id) {
				issues.push({ code: "isolation_unverifiable", message: `read_research cannot verify loop '${node.id}' subgraph '${node.subgraph}' is read-only without a registry`, nodeId: node.id });
			}
		}
		if (subgraphs) {
			for (const child of collectReachableSubgraphs(spec, subgraphs)) isolationIssuesFor(child, ` in subgraph '${child.id}'`, issues);
		}
	} else {
		adapterForbiddenIssuesFor(spec, "", issues);
		conditionalEdgeForbiddenIssuesFor(spec, "", issues);
		if (subgraphs) {
			for (const child of collectReachableSubgraphs(spec, subgraphs)) {
				adapterForbiddenIssuesFor(child, ` in subgraph '${child.id}'`, issues);
				conditionalEdgeForbiddenIssuesFor(child, ` in subgraph '${child.id}'`, issues);
			}
		}
		if (spec.targetBranch !== undefined) {
			const problem = validateTargetBranch(spec.targetBranch);
			if (problem) issues.push({ code: "invalid_target_branch", message: problem });
		}
	}
	const ok = issues.length === 0;
	return { ok, issues, order: ok ? base.order : [] };
}
