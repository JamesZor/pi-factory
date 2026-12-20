/**
 * pi-factory CLI — Wave 0 Foundation Contract: strict argument & `--spec` parser,
 * Pattern 6 verbatim task preservation, canonical plan hashing, recursion depth guard,
 * and EPIPE guard.
 *
 * Pure Node stdlib only; never imports `@earendil-works/pi-*` or `typebox`.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { type ParseArgsConfig, parseArgs } from "node:util";

import {
	CliError,
	EXIT_CODE,
	type OutputFormat,
	type ParsedCliCommand,
	type ParsedInspectCommand,
	type ParsedPruneCommand,
	type ParsedRunCommand,
	type ParsedRunnersCommand,
	type ParsedTrackerCommand,
	type ParsedWorkflowCommand,
	type RunMode,
	type RunSpecLane,
	type RunSpecV1,
	type TrackerDecisionStatus,
	type TrackerPreset,
	type TrackerReReviewPolicy,
	type TrackerSprintStatus,
	type TrackerTicketKind,
	type TrackerTicketStatus,
	type WorkflowCancelReason,
	type WorkflowReconcileAction,
} from "./types.ts";

// --- Constants ------------------------------------------------------------------------

const RUN_MODES: ReadonlySet<RunMode> = new Set(["council", "review_only", "build_review", "parallel_lanes"]);
const OUTPUT_FORMATS: ReadonlySet<OutputFormat> = new Set(["ascii", "json"]);
const ISOLATION_MODES: ReadonlySet<"worktree" | "inplace"> = new Set(["worktree", "inplace"]);
const TRACKER_PRESETS: ReadonlySet<TrackerPreset> = new Set(["git-hybrid", "sqlite-git", "trackercheck"]);
const RE_REVIEW_POLICIES: ReadonlySet<TrackerReReviewPolicy> = new Set(["always", "code_delta"]);
const TICKET_KINDS: ReadonlySet<TrackerTicketKind> = new Set(["epic", "feature", "bug", "research", "chore"]);
const TICKET_STATUSES: ReadonlySet<TrackerTicketStatus> = new Set([
	"draft",
	"ready",
	"in_progress",
	"needs_you",
	"review",
	"done",
]);
const SPRINT_STATUSES: ReadonlySet<TrackerSprintStatus> = new Set(["planned", "active", "completed"]);
const DECISION_STATUSES: ReadonlySet<TrackerDecisionStatus> = new Set(["provisional", "settled", "rejected"]);
const WORKFLOW_CANCEL_REASONS: ReadonlySet<WorkflowCancelReason> = new Set([
	"operator_cancelled",
	"timeout",
	"upstream_failure",
	"shutdown",
]);
const WORKFLOW_RECONCILE_ACTIONS: ReadonlySet<WorkflowReconcileAction> = new Set([
	"mark_failed_safe_to_retry",
	"mark_aborted_safe",
	"keep_blocked",
]);
const WORKFLOW_INPUT_PORT_RE = /^[A-Za-z][A-Za-z0-9_-]{0,127}$/;
const WORKFLOW_SPEC_ID_RE = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;
const WORKFLOW_FLOW_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const WORKFLOW_MAX_CONCURRENCY = 16;
const FORBIDDEN_UNATTENDED_FLAGS: ReadonlySet<string> = new Set([
	"-y",
	"--yes",
	"--force",
	"--approve",
	"--non-interactive",
	"--noninteractive",
	"--auto-approve",
	"--skip-confirm",
	"--bypass",
	"--digest",
]);

const FORBIDDEN_OBJECT_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

const ALLOWED_SPEC_KEYS: ReadonlySet<string> = new Set([
	"version",
	"mode",
	"task",
	"contextCard",
	"autoRecon",
	"checkCommand",
	"builderModel",
	"builderThinking",
	"reviewerThinking",
	"lenses",
	"councilSeats",
	"owns",
	"maxRepairs",
	"allowExplicitFallback",
	"isolation",
	"lanes",
]);

const ALLOWED_LANE_KEYS: ReadonlySet<string> = new Set([
	"id",
	"task",
	"owns",
	"checkCommand",
	"builderModel",
	"lenses",
	"maxRepairs",
]);

const MIN_LANES = 2;
const MAX_LANES = 8;
const DEFAULT_LIVE_INTERVAL_MS = 5000;
const MAX_LIVE_INTERVAL_MS = 600_000;
const DEFAULT_REVIEW_TASK = "Review the current working tree changes.";

const LANE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;
const NON_NEG_INT_RE = /^\d+$/;
// biome-ignore lint: control-char detection is intentional
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;

// --- Hashing --------------------------------------------------------------------------

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

function writeCanonicalJson(value: JsonValue): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(writeCanonicalJson).join(",")}]`;
	const keys = Object.keys(value).sort();
	return `{${keys.map((key) => `${JSON.stringify(key)}:${writeCanonicalJson(value[key])}`).join(",")}}`;
}

/** SHA-256 hex digest of a task string, preserved byte-for-byte (Pattern 6). */
export function computeTaskSha256(task: string): string {
	return createHash("sha256").update(task, "utf8").digest("hex");
}

/** Deterministic sorted-key JSON SHA-256 hex digest for plan preview / `--expect-plan`. */
export function computeCanonicalPlanHash(payload: unknown): string {
	const serialized = JSON.stringify(payload);
	if (serialized === undefined) {
		throw new TypeError("Plan payload has no JSON representation");
	}
	const canonical = writeCanonicalJson(JSON.parse(serialized) as JsonValue);
	return createHash("sha256").update(canonical, "utf8").digest("hex");
}

// --- Recursion depth guard ------------------------------------------------------------

/**
 * Ensures the CLI is not invoked recursively from inside a pi-factory child process.
 * Reads `PI_FACTORY_DEPTH` (default 0). Throws `CliError(REFUSED, 'RECURSION_GUARD')`
 * if the value is non-integer or `>= 1`. Returns `0` when safe.
 */
export function assertNotRecursiveDepth(env: NodeJS.ProcessEnv = process.env): number {
	const raw = env.PI_FACTORY_DEPTH;
	if (raw === undefined) return 0;
	if (!NON_NEG_INT_RE.test(raw)) {
		throw new CliError(
			EXIT_CODE.REFUSED,
			"RECURSION_GUARD",
			`Refused: invalid PI_FACTORY_DEPTH=${JSON.stringify(raw)} (must be a non-negative integer < 1).`,
		);
	}
	const depth = Number(raw);
	if (!Number.isSafeInteger(depth) || depth >= 1) {
		throw new CliError(
			EXIT_CODE.REFUSED,
			"RECURSION_GUARD",
			`Refused: nested pi-factory invocation blocked (PI_FACTORY_DEPTH=${raw}).`,
		);
	}
	return depth;
}

/** Returns a cloned environment with `PI_FACTORY_DEPTH` incremented for child processes. */
export function childEnvForNextDepth(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const depth = assertNotRecursiveDepth(env);
	return {
		...env,
		PI_FACTORY_DEPTH: String(depth + 1),
	};
}

// --- EPIPE guard ----------------------------------------------------------------------

const epipeGuardedStreams = new WeakSet<NodeJS.WritableStream>();

/**
 * Attaches non-fatal `error` listeners that ignore `EPIPE` on stdout/stderr so a closed
 * downstream pipe never aborts an in-flight build. Non-EPIPE errors still propagate if
 * no other listener handles them.
 */
export function installEpipeGuard(
	streams: readonly NodeJS.WritableStream[] = [process.stdout, process.stderr],
): void {
	for (const stream of streams) {
		if (!stream || epipeGuardedStreams.has(stream)) continue;
		epipeGuardedStreams.add(stream);
		stream.on("error", (err: NodeJS.ErrnoException) => {
			if (err && err.code === "EPIPE") return;
			if (stream.listenerCount("error") <= 1) {
				throw err;
			}
		});
	}
}

// --- Strict JSON parser (rejects duplicate keys at any nesting depth) -----------------

/**
 * Scans JSON text for duplicate object keys at any nesting depth before calling `JSON.parse()`.
 * Rejects duplicate keys with `CliError(USAGE, 'DUPLICATE_JSON_KEY')` and malformed JSON with
 * `CliError(USAGE, 'INVALID_JSON')`.
 */
export function parseJsonStrictNoDuplicateKeys(text: string, label = "JSON"): unknown {
	if (typeof text !== "string") {
		throw new CliError(EXIT_CODE.USAGE, "INVALID_JSON", `Invalid ${label}: input must be a string.`);
	}

	const n = text.length;
	let i = 0;

	type Frame = { kind: "obj"; keys: Set<string>; expectingKey: boolean } | { kind: "arr" };
	const stack: Frame[] = [];

	const skipWs = (): void => {
		while (i < n) {
			const c = text.charCodeAt(i);
			if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) {
				i++;
			} else {
				break;
			}
		}
	};

	const readString = (): string => {
		const start = i;
		i++; // consume opening '"'
		while (i < n) {
			const ch = text[i]!;
			if (ch === "\\") {
				i += 2;
				continue;
			}
			if (ch === '"') {
				i++;
				const raw = text.slice(start, i);
				try {
					return JSON.parse(raw) as string;
				} catch (err) {
					throw new CliError(
						EXIT_CODE.USAGE,
						"INVALID_JSON",
						`Invalid JSON string in ${label}: ${(err as Error).message}`,
					);
				}
			}
			i++;
		}
		throw new CliError(EXIT_CODE.USAGE, "INVALID_JSON", `Unterminated JSON string in ${label}.`);
	};

	skipWs();
	while (i < n) {
		const ch = text[i]!;
		if (ch === "{") {
			const parent = stack[stack.length - 1];
			if (parent?.kind === "obj") parent.expectingKey = false;
			stack.push({ kind: "obj", keys: new Set<string>(), expectingKey: true });
			i++;
		} else if (ch === "[") {
			const parent = stack[stack.length - 1];
			if (parent?.kind === "obj") parent.expectingKey = false;
			stack.push({ kind: "arr" });
			i++;
		} else if (ch === "}" || ch === "]") {
			stack.pop();
			const parent = stack[stack.length - 1];
			if (parent?.kind === "obj") parent.expectingKey = false;
			i++;
		} else if (ch === ",") {
			const top = stack[stack.length - 1];
			if (top?.kind === "obj") top.expectingKey = true;
			i++;
		} else if (ch === ":") {
			const top = stack[stack.length - 1];
			if (top?.kind === "obj") top.expectingKey = false;
			i++;
		} else if (ch === '"') {
			const top = stack[stack.length - 1];
			const val = readString();
			if (top?.kind === "obj" && top.expectingKey) {
				if (top.keys.has(val)) {
					throw new CliError(
						EXIT_CODE.USAGE,
						"DUPLICATE_JSON_KEY",
						`Duplicate JSON key ${JSON.stringify(val)} in ${label}.`,
					);
				}
				top.keys.add(val);
				top.expectingKey = false;
			}
		} else {
			i++;
		}
		skipWs();
	}

	try {
		return JSON.parse(text);
	} catch (err) {
		throw new CliError(
			EXIT_CODE.USAGE,
			"INVALID_JSON",
			`Malformed JSON in ${label}: ${(err as Error).message}`,
		);
	}
}

// --- Spec & field validators ----------------------------------------------------------

function specError(message: string): CliError {
	return new CliError(EXIT_CODE.USAGE, "INVALID_SPEC", message);
}

function assertPlainObject(value: unknown, label: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw specError(`${label} must be a plain JSON object.`);
	}
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) {
		throw specError(`${label} must be a plain object (custom prototypes are rejected).`);
	}
	return value as Record<string, unknown>;
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
	return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

function assertAllowedKeys(
	obj: Record<string, unknown>,
	allowed: ReadonlySet<string>,
	label: string,
): void {
	if (Object.getOwnPropertySymbols(obj).length > 0) {
		throw specError(`Symbol keys are not allowed in ${label}.`);
	}
	const ownKeys = new Set<string>([...Object.keys(obj), ...Object.getOwnPropertyNames(obj)]);
	for (const key of ownKeys) {
		if (FORBIDDEN_OBJECT_KEYS.has(key)) {
			throw specError(`Forbidden key ${JSON.stringify(key)} in ${label}.`);
		}
		if (!allowed.has(key)) {
			throw specError(`Unknown key ${JSON.stringify(key)} in ${label}.`);
		}
	}
}

function validateModelRef(value: unknown, field: string): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw specError(`${field} must be a non-empty model reference string.`);
	}
	if (value.startsWith("-")) {
		throw specError(`${field} must not start with '-': ${JSON.stringify(value)}.`);
	}
	if (CONTROL_CHAR_RE.test(value) || /\s/.test(value)) {
		throw specError(`${field} must not contain whitespace or control characters: ${JSON.stringify(value)}.`);
	}
	return value;
}

function validateIdentifierToken(value: unknown, field: string): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw specError(`${field} must be a non-empty string.`);
	}
	if (value.startsWith("-")) {
		throw specError(`${field} must not start with '-': ${JSON.stringify(value)}.`);
	}
	if (CONTROL_CHAR_RE.test(value)) {
		throw specError(`${field} must not contain control characters: ${JSON.stringify(value)}.`);
	}
	return value;
}

function validateOwnsPath(value: unknown, field: string): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw specError(`${field} must be a non-empty relative path string.`);
	}
	if (CONTROL_CHAR_RE.test(value)) {
		throw specError(`${field} must not contain NUL or control characters: ${JSON.stringify(value)}.`);
	}
	if (value.startsWith("/")) {
		throw specError(`${field} must be a relative path (no leading '/'): ${JSON.stringify(value)}.`);
	}
	if (value.includes("\\")) {
		throw specError(`${field} must use POSIX '/' separators: ${JSON.stringify(value)}.`);
	}
	if (WINDOWS_DRIVE_RE.test(value)) {
		throw specError(`${field} must be a relative path (no drive prefix): ${JSON.stringify(value)}.`);
	}
	const segs = value.split("/");
	for (let i = 0; i < segs.length; i++) {
		const seg = segs[i]!;
		if (seg === "..") {
			throw specError(`${field} must not contain '..' traversal segments: ${JSON.stringify(value)}.`);
		}
		if (seg === ".") {
			throw specError(`${field} must not contain '.' segments: ${JSON.stringify(value)}.`);
		}
		if (seg === "" && i !== segs.length - 1) {
			throw specError(`${field} contains an empty path segment: ${JSON.stringify(value)}.`);
		}
	}
	return value;
}

function validateStringArray(
	value: unknown,
	field: string,
	itemValidator: (item: unknown, itemField: string) => string,
	opts?: { requireNonEmpty?: boolean },
): string[] {
	if (!Array.isArray(value)) {
		throw specError(`${field} must be an array of strings.`);
	}
	if (opts?.requireNonEmpty && value.length === 0) {
		throw specError(`${field} must be a non-empty array.`);
	}
	return value.map((item, idx) => itemValidator(item, `${field}[${idx}]`));
}

function validateNonNegativeIntField(value: unknown, field: string): number {
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
		throw specError(`${field} must be a non-negative integer.`);
	}
	return value;
}

function validateCheckCommand(value: unknown, field: string): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw specError(`${field} must be a non-empty string.`);
	}
	if (value.includes("\0")) {
		throw specError(`${field} must not contain NUL bytes.`);
	}
	return value;
}

function validateLane(raw: unknown, index: number, seenIds: Set<string>): RunSpecLane {
	const label = `lanes[${index}]`;
	const obj = assertPlainObject(raw, label);
	assertAllowedKeys(obj, ALLOWED_LANE_KEYS, label);

	const idVal = ownProp(obj, "id");
	if (typeof idVal !== "string" || !LANE_ID_RE.test(idVal)) {
		throw specError(
			`${label}.id must match ${LANE_ID_RE.source}: got ${JSON.stringify(idVal)}.`,
		);
	}
	if (seenIds.has(idVal)) {
		throw specError(`Duplicate lane id ${JSON.stringify(idVal)} in lanes.`);
	}
	seenIds.add(idVal);

	// Pattern 6: preserve lane task byte-for-byte (never trim).
	const taskVal = ownProp(obj, "task");
	if (typeof taskVal !== "string" || taskVal.trim().length === 0) {
		throw specError(`${label}.task must be a non-empty string.`);
	}

	const owns = validateStringArray(ownProp(obj, "owns"), `${label}.owns`, validateOwnsPath, {
		requireNonEmpty: true,
	});

	const lane: RunSpecLane = {
		id: idVal,
		task: taskVal,
		owns,
	};

	const checkCommand = ownProp(obj, "checkCommand");
	if (checkCommand !== undefined) {
		lane.checkCommand = validateCheckCommand(checkCommand, `${label}.checkCommand`);
	}
	const builderModel = ownProp(obj, "builderModel");
	if (builderModel !== undefined) {
		lane.builderModel = validateModelRef(builderModel, `${label}.builderModel`);
	}
	const lenses = ownProp(obj, "lenses");
	if (lenses !== undefined) {
		lane.lenses = validateStringArray(lenses, `${label}.lenses`, validateIdentifierToken);
	}
	const maxRepairs = ownProp(obj, "maxRepairs");
	if (maxRepairs !== undefined) {
		lane.maxRepairs = validateNonNegativeIntField(maxRepairs, `${label}.maxRepairs`);
	}

	return lane;
}

/**
 * Strictly validates a v1 run spec object.
 * - Preserves `task`, `contextCard`, and lane `task` strings byte-for-byte (Pattern 6).
 * - Rejects unknown keys, custom prototypes, and prototype-pollution keys at top level and inside every lane.
 * - Enforces `2..8` lanes for `parallel_lanes` and disallows `lanes` on other modes.
 */
export function validateRunSpec(raw: unknown, opts?: { expectedMode?: RunMode }): RunSpecV1 {
	const obj = assertPlainObject(raw, "spec");
	assertAllowedKeys(obj, ALLOWED_SPEC_KEYS, "spec");

	const versionVal = ownProp(obj, "version");
	if (versionVal !== 1) {
		throw specError(`spec.version must be 1 (got ${JSON.stringify(versionVal)}).`);
	}

	const modeVal = ownProp(obj, "mode");
	if (typeof modeVal !== "string" || !RUN_MODES.has(modeVal as RunMode)) {
		throw specError(
			`spec.mode must be one of council, review_only, build_review, parallel_lanes (got ${JSON.stringify(modeVal)}).`,
		);
	}
	const mode = modeVal as RunMode;

	if (opts?.expectedMode && mode !== opts.expectedMode) {
		throw specError(
			`spec.mode is ${JSON.stringify(mode)}, which conflicts with command mode ${JSON.stringify(opts.expectedMode)}.`,
		);
	}

	// Pattern 6: preserve task byte-for-byte (never trim).
	const taskVal = ownProp(obj, "task");
	if (typeof taskVal !== "string" || taskVal.trim().length === 0) {
		throw specError("spec.task must be a non-empty string.");
	}

	const spec: RunSpecV1 = {
		version: 1,
		mode,
		task: taskVal,
	};

	const contextCard = ownProp(obj, "contextCard");
	if (contextCard !== undefined) {
		// Pattern 6: preserve contextCard byte-for-byte (never trim).
		if (typeof contextCard !== "string") {
			throw specError("spec.contextCard must be a string.");
		}
		spec.contextCard = contextCard;
	}

	const autoRecon = ownProp(obj, "autoRecon");
	if (autoRecon !== undefined) {
		if (typeof autoRecon !== "boolean") {
			throw specError("spec.autoRecon must be a boolean.");
		}
		spec.autoRecon = autoRecon;
	}

	const checkCommand = ownProp(obj, "checkCommand");
	if (checkCommand !== undefined) {
		spec.checkCommand = validateCheckCommand(checkCommand, "spec.checkCommand");
	}

	const builderModel = ownProp(obj, "builderModel");
	if (builderModel !== undefined) {
		spec.builderModel = validateModelRef(builderModel, "spec.builderModel");
	}

	const builderThinking = ownProp(obj, "builderThinking");
	if (builderThinking !== undefined) {
		spec.builderThinking = validateIdentifierToken(builderThinking, "spec.builderThinking");
	}

	const reviewerThinking = ownProp(obj, "reviewerThinking");
	if (reviewerThinking !== undefined) {
		spec.reviewerThinking = validateIdentifierToken(reviewerThinking, "spec.reviewerThinking");
	}

	const lenses = ownProp(obj, "lenses");
	if (lenses !== undefined) {
		spec.lenses = validateStringArray(lenses, "spec.lenses", validateIdentifierToken);
	}

	const councilSeats = ownProp(obj, "councilSeats");
	if (councilSeats !== undefined) {
		spec.councilSeats = validateStringArray(councilSeats, "spec.councilSeats", validateModelRef);
	}

	const owns = ownProp(obj, "owns");
	if (owns !== undefined) {
		spec.owns = validateStringArray(owns, "spec.owns", validateOwnsPath);
	}

	const maxRepairs = ownProp(obj, "maxRepairs");
	if (maxRepairs !== undefined) {
		spec.maxRepairs = validateNonNegativeIntField(maxRepairs, "spec.maxRepairs");
	}

	const allowExplicitFallback = ownProp(obj, "allowExplicitFallback");
	if (allowExplicitFallback !== undefined) {
		if (typeof allowExplicitFallback !== "boolean") {
			throw specError("spec.allowExplicitFallback must be a boolean.");
		}
		spec.allowExplicitFallback = allowExplicitFallback;
	}

	const isolation = ownProp(obj, "isolation");
	if (isolation !== undefined) {
		if (typeof isolation !== "string" || !ISOLATION_MODES.has(isolation as "worktree" | "inplace")) {
			throw specError(`spec.isolation must be 'worktree' or 'inplace' (got ${JSON.stringify(isolation)}).`);
		}
		spec.isolation = isolation as "worktree" | "inplace";
	}

	const lanesVal = ownProp(obj, "lanes");
	if (mode === "parallel_lanes") {
		if (!Array.isArray(lanesVal)) {
			throw specError("spec.lanes is required for mode 'parallel_lanes' (use --spec with 2..8 lanes).");
		}
		if (lanesVal.length < MIN_LANES || lanesVal.length > MAX_LANES) {
			throw specError(
				`spec.lanes must contain between ${MIN_LANES} and ${MAX_LANES} lanes (got ${lanesVal.length}).`,
			);
		}
		const seenIds = new Set<string>();
		spec.lanes = lanesVal.map((lane, idx) => validateLane(lane, idx, seenIds));
	} else if (lanesVal !== undefined) {
		throw specError(`spec.lanes is only valid for mode 'parallel_lanes' (not ${JSON.stringify(mode)}).`);
	}

	return spec;
}

// --- CLI argument parsing helpers -----------------------------------------------------

export interface ParseCliOptions {
	cwd?: string;
	readFile?: (filePath: string) => string;
	readStdin?: () => string;
}

interface CommonFlags {
	cwd: string;
	format: OutputFormat;
	outPath?: string;
}

function runParseArgs<const T extends ParseArgsConfig>(
	config: T,
): ReturnType<typeof parseArgs<T>> {
	try {
		return parseArgs(config);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		throw new CliError(EXIT_CODE.USAGE, "INVALID_ARGS", message);
	}
}

function parseCommonFlags(
	values: Record<string, unknown>,
	baseCwd: string,
): CommonFlags {
	let cwd = baseCwd;
	if (values.cwd !== undefined) {
		const rawCwd = String(values.cwd);
		if (rawCwd.trim().length === 0 || rawCwd.includes("\0")) {
			throw new CliError(EXIT_CODE.USAGE, "INVALID_CWD", "--cwd must be a non-empty path without NUL bytes.");
		}
		cwd = path.resolve(baseCwd, rawCwd);
	}

	let format: OutputFormat = "ascii";
	if (values.format !== undefined) {
		const rawFormat = String(values.format);
		if (!OUTPUT_FORMATS.has(rawFormat as OutputFormat)) {
			throw new CliError(
				EXIT_CODE.USAGE,
				"INVALID_FORMAT",
				`Invalid --format ${JSON.stringify(rawFormat)} (expected 'ascii' or 'json').`,
			);
		}
		format = rawFormat as OutputFormat;
	}

	let outPath: string | undefined;
	if (values.out !== undefined) {
		const rawOut = String(values.out);
		if (rawOut.trim().length === 0 || rawOut.includes("\0") || CONTROL_CHAR_RE.test(rawOut)) {
			throw new CliError(
				EXIT_CODE.USAGE,
				"INVALID_OUT_PATH",
				"--out must be a non-empty path without NUL or control characters.",
			);
		}
		const resolvedOut = path.resolve(cwd, rawOut);
		try {
			const stat = fs.lstatSync(resolvedOut);
			if (stat.isSymbolicLink()) {
				throw new CliError(
					EXIT_CODE.REFUSED,
					"UNSAFE_OUT_PATH",
					`Refused: --out target is an existing symlink (${resolvedOut}).`,
				);
			}
		} catch (err) {
			if (err instanceof CliError) throw err;
			// ENOENT or inaccessible parent is fine at parse time; checked on write.
		}
		outPath = resolvedOut;
	}

	return outPath !== undefined ? { cwd, format, outPath } : { cwd, format };
}

function parseNonNegIntArg(raw: string, flagName: string): number {
	if (!NON_NEG_INT_RE.test(raw)) {
		throw new CliError(EXIT_CODE.USAGE, "INVALID_INT", `${flagName} must be a non-negative integer (got ${JSON.stringify(raw)}).`);
	}
	const n = Number(raw);
	if (!Number.isSafeInteger(n)) {
		throw new CliError(EXIT_CODE.USAGE, "INVALID_INT", `${flagName} is out of safe integer range.`);
	}
	return n;
}

function parsePositiveIntArg(raw: string, flagName: string, maxValue?: number): number {
	const n = parseNonNegIntArg(raw, flagName);
	if (n <= 0) {
		throw new CliError(EXIT_CODE.USAGE, "INVALID_INT", `${flagName} must be a positive integer (got ${JSON.stringify(raw)}).`);
	}
	return maxValue !== undefined ? Math.min(n, maxValue) : n;
}

function readTextFileStrict(
	filePath: string,
	cwd: string,
	readFile: (p: string) => string,
	flagName: string,
): string {
	if (filePath.trim().length === 0 || filePath.includes("\0")) {
		throw new CliError(EXIT_CODE.USAGE, "INVALID_PATH", `${flagName} must be a non-empty path without NUL bytes.`);
	}
	const resolved = path.resolve(cwd, filePath);
	try {
		return readFile(resolved);
	} catch (err) {
		const errno = err as NodeJS.ErrnoException;
		if (errno && errno.code === "ENOENT") {
			throw new CliError(EXIT_CODE.NOT_FOUND, "FILE_NOT_FOUND", `${flagName} not found: ${resolved}`);
		}
		throw new CliError(
			EXIT_CODE.USAGE,
			"FILE_READ_ERROR",
			`Failed to read ${flagName} (${resolved}): ${errno?.message ?? String(err)}`,
		);
	}
}

function parseCsvOrRepeated(values: readonly string[] | undefined): string[] | undefined {
	if (!values || values.length === 0) return undefined;
	const out: string[] = [];
	for (const entry of values) {
		for (const part of entry.split(",")) {
			const trimmed = part.trim();
			if (trimmed.length > 0) out.push(trimmed);
		}
	}
	return out;
}

function parseTicketStatus(raw: string, flagName = "--status"): TrackerTicketStatus {
	if (!TICKET_STATUSES.has(raw as TrackerTicketStatus)) {
		throw new CliError(
			EXIT_CODE.USAGE,
			"INVALID_TICKET_STATUS",
			`Invalid ${flagName} ${JSON.stringify(raw)} (expected one of: draft, ready, in_progress, needs_you, review, done).`,
		);
	}
	return raw as TrackerTicketStatus;
}

function parseSprintStatus(raw: string): TrackerSprintStatus {
	if (raw === "closed") {
		throw new CliError(
			EXIT_CODE.USAGE,
			"INVALID_SPRINT_STATUS",
			"Invalid sprint status 'closed'. Use 'completed' instead.",
		);
	}
	if (!SPRINT_STATUSES.has(raw as TrackerSprintStatus)) {
		throw new CliError(
			EXIT_CODE.USAGE,
			"INVALID_SPRINT_STATUS",
			`Invalid --status ${JSON.stringify(raw)} (expected one of: planned, active, completed).`,
		);
	}
	return raw as TrackerSprintStatus;
}

function parseDecisionStatus(raw: string): TrackerDecisionStatus {
	if (!DECISION_STATUSES.has(raw as TrackerDecisionStatus)) {
		throw new CliError(
			EXIT_CODE.USAGE,
			"INVALID_DECISION_STATUS",
			`Invalid --status ${JSON.stringify(raw)} (expected one of: provisional, settled, rejected).`,
		);
	}
	return raw as TrackerDecisionStatus;
}

// --- Subcommand parsers ---------------------------------------------------------------

const ORCHESTRATION_MODE_MAP: Readonly<Record<string, RunMode>> = {
	council: "council",
	review: "review_only",
	build: "build_review",
	lanes: "parallel_lanes",
};

const INLINE_ORCHESTRATION_FLAGS = [
	"mode",
	"task",
	"task-file",
	"context-card",
	"context-card-file",
	"builder",
	"lens",
	"seat",
	"thinking",
	"builder-thinking",
	"reviewer-thinking",
	"check",
	"owns",
	"max-repairs",
	"allow-fallback",
	"no-recon",
	"isolation",
] as const;

function parseRunCommand(
	cmdName: string,
	rest: readonly string[],
	baseCwd: string,
	readFile: (p: string) => string,
	readStdin: () => string,
): ParsedRunCommand | { kind: "help"; topic: string } {
	const fixedMode: RunMode | undefined = ORCHESTRATION_MODE_MAP[cmdName];

	const parsed = runParseArgs({
		args: [...rest],
		strict: true,
		allowPositionals: true,
		options: {
			help: { type: "boolean", short: "h" },
			cwd: { type: "string" },
			format: { type: "string" },
			out: { type: "string" },
			preview: { type: "boolean" },
			"dry-run": { type: "boolean" },
			"expect-plan": { type: "string" },
			"live-interval-ms": { type: "string" },
			spec: { type: "string" },
			mode: { type: "string" },
			task: { type: "string" },
			"task-file": { type: "string" },
			"context-card": { type: "string" },
			"context-card-file": { type: "string" },
			builder: { type: "string" },
			lens: { type: "string", multiple: true },
			seat: { type: "string", multiple: true },
			thinking: { type: "string" },
			"builder-thinking": { type: "string" },
			"reviewer-thinking": { type: "string" },
			check: { type: "string" },
			owns: { type: "string", multiple: true },
			"max-repairs": { type: "string" },
			"allow-fallback": { type: "boolean" },
			"no-recon": { type: "boolean" },
			isolation: { type: "string" },
		},
	});

	if (parsed.values.help) {
		return { kind: "help", topic: cmdName };
	}

	if (parsed.positionals.length > 0) {
		throw new CliError(
			EXIT_CODE.USAGE,
			"UNEXPECTED_POSITIONAL",
			`Unexpected positional argument(s) on '${cmdName}': ${parsed.positionals.map((p) => JSON.stringify(p)).join(", ")}. Pass task via --task, --task-file, or --spec.`,
		);
	}

	const common = parseCommonFlags(parsed.values, baseCwd);
	const preview = Boolean(parsed.values.preview || parsed.values["dry-run"]);

	let expectPlan: string | undefined;
	if (parsed.values["expect-plan"] !== undefined) {
		const rawHash = parsed.values["expect-plan"];
		if (!SHA256_HEX_RE.test(rawHash)) {
			throw new CliError(
				EXIT_CODE.USAGE,
				"INVALID_EXPECT_PLAN",
				`--expect-plan must be a 64-character hex SHA-256 hash (got ${JSON.stringify(rawHash)}).`,
			);
		}
		expectPlan = rawHash.toLowerCase();
	}

	const liveIntervalMs =
		parsed.values["live-interval-ms"] !== undefined
			? parsePositiveIntArg(parsed.values["live-interval-ms"], "--live-interval-ms", MAX_LIVE_INTERVAL_MS)
			: DEFAULT_LIVE_INTERVAL_MS;

	const specArg = parsed.values.spec;
	let spec: RunSpecV1;

	if (specArg !== undefined) {
		// Fail closed if ANY inline orchestration flag is combined with --spec.
		const conflicts: string[] = [];
		for (const flag of INLINE_ORCHESTRATION_FLAGS) {
			const val = parsed.values[flag];
			if (val !== undefined && (!Array.isArray(val) || val.length > 0)) {
				conflicts.push(`--${flag}`);
			}
		}
		if (conflicts.length > 0) {
			throw new CliError(
				EXIT_CODE.USAGE,
				"SPEC_FLAG_CONFLICT",
				`Cannot combine --spec with inline orchestration flag(s): ${conflicts.join(", ")}.`,
			);
		}

		let rawText: string;
		let label: string;
		if (specArg === "-") {
			label = "stdin (--spec -)";
			try {
				rawText = readStdin();
			} catch (err) {
				throw new CliError(
					EXIT_CODE.USAGE,
					"SPEC_READ_ERROR",
					`Failed to read --spec from stdin: ${(err as Error).message}`,
				);
			}
		} else {
			label = specArg;
			rawText = readTextFileStrict(specArg, common.cwd, readFile, "--spec");
		}

		const parsedJson = parseJsonStrictNoDuplicateKeys(rawText, label);
		spec = validateRunSpec(parsedJson, fixedMode ? { expectedMode: fixedMode } : undefined);
	} else {
		// Inline mode
		let mode: RunMode;
		if (fixedMode) {
			if (parsed.values.mode !== undefined && parsed.values.mode !== fixedMode) {
				throw new CliError(
					EXIT_CODE.USAGE,
					"MODE_CONFLICT",
					`Command '${cmdName}' implies mode '${fixedMode}', which conflicts with --mode ${JSON.stringify(parsed.values.mode)}.`,
				);
			}
			mode = fixedMode;
		} else {
			if (parsed.values.mode === undefined) {
				throw new CliError(
					EXIT_CODE.USAGE,
					"MISSING_MODE",
					"Command 'run' requires --mode <council|review_only|build_review|parallel_lanes> or --spec <path|->.",
				);
			}
			if (!RUN_MODES.has(parsed.values.mode as RunMode)) {
				throw new CliError(
					EXIT_CODE.USAGE,
					"INVALID_MODE",
					`Invalid --mode ${JSON.stringify(parsed.values.mode)} (expected council, review_only, build_review, or parallel_lanes).`,
				);
			}
			mode = parsed.values.mode as RunMode;
		}

		if (parsed.values.task !== undefined && parsed.values["task-file"] !== undefined) {
			throw new CliError(
				EXIT_CODE.USAGE,
				"CONFLICTING_FLAGS",
				"Cannot specify both --task and --task-file.",
			);
		}
		if (parsed.values["context-card"] !== undefined && parsed.values["context-card-file"] !== undefined) {
			throw new CliError(
				EXIT_CODE.USAGE,
				"CONFLICTING_FLAGS",
				"Cannot specify both --context-card and --context-card-file.",
			);
		}

		// Pattern 6: preserve task & contextCard byte-for-byte (never trim!).
		let task: string | undefined;
		if (parsed.values.task !== undefined) {
			task = parsed.values.task;
		} else if (parsed.values["task-file"] !== undefined) {
			task = readTextFileStrict(parsed.values["task-file"], common.cwd, readFile, "--task-file");
		} else if (mode === "review_only") {
			task = DEFAULT_REVIEW_TASK;
		}

		if (task === undefined) {
			throw new CliError(
				EXIT_CODE.USAGE,
				"MISSING_TASK",
				`Command '${cmdName}' requires --task <text>, --task-file <path>, or --spec <path|->.`,
			);
		}

		let contextCard: string | undefined;
		if (parsed.values["context-card"] !== undefined) {
			contextCard = parsed.values["context-card"];
		} else if (parsed.values["context-card-file"] !== undefined) {
			contextCard = readTextFileStrict(
				parsed.values["context-card-file"],
				common.cwd,
				readFile,
				"--context-card-file",
			);
		}

		const rawSpec: Record<string, unknown> = {
			version: 1,
			mode,
			task,
		};

		if (contextCard !== undefined) rawSpec.contextCard = contextCard;
		if (parsed.values["no-recon"]) rawSpec.autoRecon = false;
		if (parsed.values.check !== undefined) rawSpec.checkCommand = parsed.values.check;
		if (parsed.values.builder !== undefined) rawSpec.builderModel = parsed.values.builder;

		const builderThinking = parsed.values["builder-thinking"] ?? parsed.values.thinking;
		const reviewerThinking = parsed.values["reviewer-thinking"] ?? parsed.values.thinking;
		if (builderThinking !== undefined) rawSpec.builderThinking = builderThinking;
		if (reviewerThinking !== undefined) rawSpec.reviewerThinking = reviewerThinking;

		if (parsed.values.lens && parsed.values.lens.length > 0) {
			rawSpec.lenses = parsed.values.lens;
		}
		if (parsed.values.seat && parsed.values.seat.length > 0) {
			rawSpec.councilSeats = parsed.values.seat;
		}
		if (parsed.values.owns && parsed.values.owns.length > 0) {
			rawSpec.owns = parsed.values.owns;
		}
		if (parsed.values["max-repairs"] !== undefined) {
			rawSpec.maxRepairs = parseNonNegIntArg(parsed.values["max-repairs"], "--max-repairs");
		}
		if (parsed.values["allow-fallback"]) {
			rawSpec.allowExplicitFallback = true;
		}
		if (parsed.values.isolation !== undefined) {
			rawSpec.isolation = parsed.values.isolation;
		}

		spec = validateRunSpec(rawSpec, { expectedMode: mode });
	}

	const result: ParsedRunCommand = {
		kind: "run",
		mode: spec.mode,
		cwd: common.cwd,
		format: common.format,
		preview,
		liveIntervalMs,
		spec,
	};
	if (common.outPath !== undefined) result.outPath = common.outPath;
	if (expectPlan !== undefined) result.expectPlan = expectPlan;
	return result;
}

function parseInspectCommand(
	rest: readonly string[],
	baseCwd: string,
): ParsedInspectCommand | { kind: "help"; topic: string } {
	const parsed = runParseArgs({
		args: [...rest],
		strict: true,
		allowPositionals: true,
		options: {
			help: { type: "boolean", short: "h" },
			cwd: { type: "string" },
			format: { type: "string" },
			out: { type: "string" },
			run: { type: "string" },
		},
	});

	if (parsed.values.help) return { kind: "help", topic: "inspect" };

	if (parsed.positionals.length > 1) {
		throw new CliError(
			EXIT_CODE.USAGE,
			"UNEXPECTED_POSITIONAL",
			`inspect accepts at most one [runId] argument (got ${parsed.positionals.length}).`,
		);
	}
	if (parsed.positionals.length === 1 && parsed.values.run !== undefined) {
		throw new CliError(
			EXIT_CODE.USAGE,
			"CONFLICTING_FLAGS",
			"Cannot specify both positional [runId] and --run <id>.",
		);
	}

	const common = parseCommonFlags(parsed.values, baseCwd);
	const rawRunId = parsed.positionals[0] ?? parsed.values.run;
	let runId: string | undefined;
	if (rawRunId !== undefined) {
		if (
			rawRunId.trim().length === 0 ||
			CONTROL_CHAR_RE.test(rawRunId) ||
			rawRunId.includes("/") ||
			rawRunId.includes("\\") ||
			rawRunId.includes("..")
		) {
			throw new CliError(
				EXIT_CODE.USAGE,
				"INVALID_RUN_ID",
				`Invalid runId ${JSON.stringify(rawRunId)}.`,
			);
		}
		runId = rawRunId;
	}

	const cmd: ParsedInspectCommand = {
		kind: "inspect",
		cwd: common.cwd,
		format: common.format,
	};
	if (common.outPath !== undefined) cmd.outPath = common.outPath;
	if (runId !== undefined) cmd.runId = runId;
	return cmd;
}

function parseRunnersCommand(
	rest: readonly string[],
	baseCwd: string,
): ParsedRunnersCommand | { kind: "help"; topic: string } {
	if (rest.length === 0 || rest[0] === "--help" || rest[0] === "-h") {
		if (rest.length > 0) return { kind: "help", topic: "runners" };
		return { kind: "runners", cwd: baseCwd, format: "ascii", action: "status" };
	}

	const first = rest[0]!;
	let action: "status" | "sync" | "metrics" | "note";
	let subRest: readonly string[];

	if (first.startsWith("-")) {
		action = "status";
		subRest = rest;
	} else if (first === "status" || first === "sync" || first === "metrics" || first === "note") {
		action = first;
		subRest = rest.slice(1);
	} else {
		throw new CliError(
			EXIT_CODE.USAGE,
			"UNKNOWN_SUBCOMMAND",
			`Unknown runners action ${JSON.stringify(first)} (expected: status, sync, metrics, note).`,
		);
	}

	if (action === "status") {
		const parsed = runParseArgs({
			args: [...subRest],
			strict: true,
			allowPositionals: true,
			options: {
				help: { type: "boolean", short: "h" },
				cwd: { type: "string" },
				format: { type: "string" },
				out: { type: "string" },
				refresh: { type: "boolean" },
			},
		});
		if (parsed.values.help) return { kind: "help", topic: "runners" };
		if (parsed.positionals.length > 0) {
			throw new CliError(
				EXIT_CODE.USAGE,
				"UNEXPECTED_POSITIONAL",
				`Unexpected positional argument(s) on 'runners status': ${parsed.positionals.join(", ")}.`,
			);
		}
		const common = parseCommonFlags(parsed.values, baseCwd);
		const cmd: ParsedRunnersCommand = {
			kind: "runners",
			cwd: common.cwd,
			format: common.format,
			action: "status",
		};
		if (common.outPath !== undefined) cmd.outPath = common.outPath;
		if (parsed.values.refresh) cmd.forceRefresh = true;
		return cmd;
	}

	if (action === "sync") {
		const parsed = runParseArgs({
			args: [...subRest],
			strict: true,
			allowPositionals: true,
			options: {
				help: { type: "boolean", short: "h" },
				cwd: { type: "string" },
				format: { type: "string" },
				out: { type: "string" },
			},
		});
		if (parsed.values.help) return { kind: "help", topic: "runners" };
		if (parsed.positionals.length > 0) {
			throw new CliError(
				EXIT_CODE.USAGE,
				"UNEXPECTED_POSITIONAL",
				`Unexpected positional argument(s) on 'runners sync': ${parsed.positionals.join(", ")}.`,
			);
		}
		const common = parseCommonFlags(parsed.values, baseCwd);
		const cmd: ParsedRunnersCommand = {
			kind: "runners",
			cwd: common.cwd,
			format: common.format,
			action: "sync",
		};
		if (common.outPath !== undefined) cmd.outPath = common.outPath;
		return cmd;
	}

	if (action === "metrics") {
		const parsed = runParseArgs({
			args: [...subRest],
			strict: true,
			allowPositionals: true,
			options: {
				help: { type: "boolean", short: "h" },
				cwd: { type: "string" },
				format: { type: "string" },
				out: { type: "string" },
				role: { type: "string" },
			},
		});
		if (parsed.values.help) return { kind: "help", topic: "runners" };
		if (parsed.positionals.length > 0) {
			throw new CliError(
				EXIT_CODE.USAGE,
				"UNEXPECTED_POSITIONAL",
				`Unexpected positional argument(s) on 'runners metrics': ${parsed.positionals.join(", ")}.`,
			);
		}
		const common = parseCommonFlags(parsed.values, baseCwd);
		const cmd: ParsedRunnersCommand = {
			kind: "runners",
			cwd: common.cwd,
			format: common.format,
			action: "metrics",
		};
		if (common.outPath !== undefined) cmd.outPath = common.outPath;
		if (parsed.values.role !== undefined) {
			cmd.role = validateIdentifierToken(parsed.values.role, "--role");
		}
		return cmd;
	}

	// action === "note"
	const parsed = runParseArgs({
		args: [...subRest],
		strict: true,
		allowPositionals: true,
		options: {
			help: { type: "boolean", short: "h" },
			cwd: { type: "string" },
			format: { type: "string" },
			out: { type: "string" },
			avoid: { type: "string", multiple: true },
			clear: { type: "boolean" },
			text: { type: "string" },
		},
	});
	if (parsed.values.help) return { kind: "help", topic: "runners" };
	if (parsed.positionals.length !== 1) {
		throw new CliError(
			EXIT_CODE.USAGE,
			"INVALID_ARGS",
			"runners note requires exactly one <model> positional argument.",
		);
	}
	const model = validateModelRef(parsed.positionals[0], "<model>");
	const avoidRoles = parseCsvOrRepeated(parsed.values.avoid);
	const clear = Boolean(parsed.values.clear);
	const noteText = parsed.values.text;

	if (clear && (avoidRoles !== undefined || noteText !== undefined)) {
		throw new CliError(
			EXIT_CODE.USAGE,
			"CONFLICTING_FLAGS",
			"Cannot combine --clear with --avoid or --text on 'runners note'.",
		);
	}

	const common = parseCommonFlags(parsed.values, baseCwd);
	const cmd: ParsedRunnersCommand = {
		kind: "runners",
		cwd: common.cwd,
		format: common.format,
		action: "note",
		model,
	};
	if (common.outPath !== undefined) cmd.outPath = common.outPath;
	if (avoidRoles !== undefined) cmd.avoidRoles = avoidRoles;
	if (clear) cmd.clear = true;
	if (noteText !== undefined) cmd.noteText = noteText;
	return cmd;
}

function parsePruneCommand(
	rest: readonly string[],
	baseCwd: string,
): ParsedPruneCommand | { kind: "help"; topic: string } {
	const parsed = runParseArgs({
		args: [...rest],
		strict: true,
		allowPositionals: true,
		options: {
			help: { type: "boolean", short: "h" },
			cwd: { type: "string" },
			format: { type: "string" },
			out: { type: "string" },
			"dry-run": { type: "boolean", short: "n" },
		},
	});
	if (parsed.values.help) return { kind: "help", topic: "prune" };
	if (parsed.positionals.length > 0) {
		throw new CliError(
			EXIT_CODE.USAGE,
			"UNEXPECTED_POSITIONAL",
			`Unexpected positional argument(s) on 'prune': ${parsed.positionals.join(", ")}.`,
		);
	}
	const common = parseCommonFlags(parsed.values, baseCwd);
	const cmd: ParsedPruneCommand = {
		kind: "prune",
		cwd: common.cwd,
		format: common.format,
		dryRun: Boolean(parsed.values["dry-run"]),
	};
	if (common.outPath !== undefined) cmd.outPath = common.outPath;
	return cmd;
}

function parseTrackerInit(
	rest: readonly string[],
	baseCwd: string,
): ParsedTrackerCommand | { kind: "help"; topic: string } {
	const parsed = runParseArgs({
		args: [...rest],
		strict: true,
		allowPositionals: true,
		options: {
			help: { type: "boolean", short: "h" },
			cwd: { type: "string" },
			format: { type: "string" },
			out: { type: "string" },
			preset: { type: "string" },
			"target-branch": { type: "string" },
			"re-review-policy": { type: "string" },
		},
	});
	if (parsed.values.help) return { kind: "help", topic: "init" };
	if (parsed.positionals.length > 0) {
		throw new CliError(
			EXIT_CODE.USAGE,
			"UNEXPECTED_POSITIONAL",
			`Unexpected positional argument(s) on 'init': ${parsed.positionals.join(", ")}.`,
		);
	}
	const common = parseCommonFlags(parsed.values, baseCwd);
	let preset: TrackerPreset | undefined;
	if (parsed.values.preset !== undefined) {
		if (!TRACKER_PRESETS.has(parsed.values.preset as TrackerPreset)) {
			throw new CliError(
				EXIT_CODE.USAGE,
				"INVALID_PRESET",
				`Invalid --preset ${JSON.stringify(parsed.values.preset)} (expected: git-hybrid, sqlite-git, trackercheck).`,
			);
		}
		preset = parsed.values.preset as TrackerPreset;
	}
	let reReviewPolicy: TrackerReReviewPolicy | undefined;
	if (parsed.values["re-review-policy"] !== undefined) {
		if (!RE_REVIEW_POLICIES.has(parsed.values["re-review-policy"] as TrackerReReviewPolicy)) {
			throw new CliError(
				EXIT_CODE.USAGE,
				"INVALID_POLICY",
				`Invalid --re-review-policy ${JSON.stringify(parsed.values["re-review-policy"])} (expected: always, code_delta).`,
			);
		}
		reReviewPolicy = parsed.values["re-review-policy"] as TrackerReReviewPolicy;
	}
	const cmd: ParsedTrackerCommand = {
		kind: "tracker",
		subcommand: "init",
		cwd: common.cwd,
		format: common.format,
	};
	if (common.outPath !== undefined) cmd.outPath = common.outPath;
	if (preset !== undefined) cmd.preset = preset;
	if (parsed.values["target-branch"] !== undefined) {
		cmd.targetBranch = validateIdentifierToken(parsed.values["target-branch"], "--target-branch");
	}
	if (reReviewPolicy !== undefined) cmd.reReviewPolicy = reReviewPolicy;
	return cmd;
}

function parseTrackerBoard(
	rest: readonly string[],
	baseCwd: string,
): ParsedTrackerCommand | { kind: "help"; topic: string } {
	const parsed = runParseArgs({
		args: [...rest],
		strict: true,
		allowPositionals: true,
		options: {
			help: { type: "boolean", short: "h" },
			cwd: { type: "string" },
			format: { type: "string" },
			out: { type: "string" },
			sprint: { type: "string" },
			status: { type: "string" },
		},
	});
	if (parsed.values.help) return { kind: "help", topic: "board" };
	if (parsed.positionals.length > 0) {
		throw new CliError(
			EXIT_CODE.USAGE,
			"UNEXPECTED_POSITIONAL",
			`Unexpected positional argument(s) on 'board': ${parsed.positionals.join(", ")}.`,
		);
	}
	const common = parseCommonFlags(parsed.values, baseCwd);
	const cmd: ParsedTrackerCommand = {
		kind: "tracker",
		subcommand: "board",
		cwd: common.cwd,
		format: common.format,
	};
	if (common.outPath !== undefined) cmd.outPath = common.outPath;
	if (parsed.values.sprint !== undefined) {
		cmd.sprint = validateIdentifierToken(parsed.values.sprint, "--sprint");
	}
	if (parsed.values.status !== undefined) {
		cmd.status = parseTicketStatus(parsed.values.status);
	}
	return cmd;
}

function parseTrackerSprint(
	rest: readonly string[],
	baseCwd: string,
): ParsedTrackerCommand | { kind: "help"; topic: string } {
	if (rest.length === 0 || rest[0] === "--help" || rest[0] === "-h") {
		return { kind: "help", topic: "sprint" };
	}
	const action = rest[0]!;
	const subRest = rest.slice(1);

	if (action === "list") {
		const parsed = runParseArgs({
			args: [...subRest],
			strict: true,
			allowPositionals: true,
			options: {
				help: { type: "boolean", short: "h" },
				cwd: { type: "string" },
				format: { type: "string" },
				out: { type: "string" },
			},
		});
		if (parsed.values.help) return { kind: "help", topic: "sprint" };
		if (parsed.positionals.length > 0) {
			throw new CliError(
				EXIT_CODE.USAGE,
				"UNEXPECTED_POSITIONAL",
				`Unexpected positional argument(s) on 'sprint list': ${parsed.positionals.join(", ")}.`,
			);
		}
		const common = parseCommonFlags(parsed.values, baseCwd);
		return {
			kind: "tracker",
			subcommand: "sprint",
			action: "list",
			...common,
		};
	}

	if (action === "upsert") {
		const parsed = runParseArgs({
			args: [...subRest],
			strict: true,
			allowPositionals: true,
			options: {
				help: { type: "boolean", short: "h" },
				cwd: { type: "string" },
				format: { type: "string" },
				out: { type: "string" },
				id: { type: "string" },
				name: { type: "string" },
				goal: { type: "string" },
				status: { type: "string" },
				"target-branch": { type: "string" },
			},
		});
		if (parsed.values.help) return { kind: "help", topic: "sprint" };
		if (parsed.positionals.length > 0) {
			throw new CliError(
				EXIT_CODE.USAGE,
				"UNEXPECTED_POSITIONAL",
				`Unexpected positional argument(s) on 'sprint upsert': ${parsed.positionals.join(", ")}.`,
			);
		}
		if (!parsed.values.id) {
			throw new CliError(EXIT_CODE.USAGE, "MISSING_ARG", "sprint upsert requires --id <id>.");
		}
		if (!parsed.values.name) {
			throw new CliError(EXIT_CODE.USAGE, "MISSING_ARG", "sprint upsert requires --name <name>.");
		}
		const common = parseCommonFlags(parsed.values, baseCwd);
		const id = validateIdentifierToken(parsed.values.id, "--id");
		const name = parsed.values.name;
		if (name.trim().length === 0) {
			throw new CliError(EXIT_CODE.USAGE, "INVALID_ARG", "--name must not be empty.");
		}
		const status = parsed.values.status !== undefined ? parseSprintStatus(parsed.values.status) : undefined;
		const targetBranch =
			parsed.values["target-branch"] !== undefined
				? validateIdentifierToken(parsed.values["target-branch"], "--target-branch")
				: undefined;

		return {
			kind: "tracker",
			subcommand: "sprint",
			action: "upsert",
			...common,
			id,
			name,
			...(parsed.values.goal !== undefined ? { goal: parsed.values.goal } : {}),
			...(status !== undefined ? { status } : {}),
			...(targetBranch !== undefined ? { targetBranch } : {}),
		};
	}

	if (action === "close") {
		const parsed = runParseArgs({
			args: [...subRest],
			strict: true,
			allowPositionals: true,
			options: {
				help: { type: "boolean", short: "h" },
				cwd: { type: "string" },
				format: { type: "string" },
				out: { type: "string" },
				id: { type: "string" },
				"expected-rev": { type: "string" },
			},
		});
		if (parsed.values.help) return { kind: "help", topic: "sprint" };
		if (parsed.positionals.length > 1) {
			throw new CliError(EXIT_CODE.USAGE, "UNEXPECTED_POSITIONAL", "sprint close accepts at most one <id>.");
		}
		if (parsed.positionals.length === 1 && parsed.values.id !== undefined) {
			throw new CliError(EXIT_CODE.USAGE, "CONFLICTING_FLAGS", "Cannot specify both positional <id> and --id.");
		}
		const rawId = parsed.positionals[0] ?? parsed.values.id;
		if (!rawId) {
			throw new CliError(EXIT_CODE.USAGE, "MISSING_ARG", "sprint close requires <id> or --id <id>.");
		}
		const common = parseCommonFlags(parsed.values, baseCwd);
		const expectedRev =
			parsed.values["expected-rev"] !== undefined
				? parseNonNegIntArg(parsed.values["expected-rev"], "--expected-rev")
				: undefined;
		return {
			kind: "tracker",
			subcommand: "sprint",
			action: "close",
			...common,
			id: validateIdentifierToken(rawId, "sprint id"),
			// Existing v2 sprint terminal status is 'completed' (NEVER 'closed').
			status: "completed",
			...(expectedRev !== undefined ? { expectedRev } : {}),
		};
	}

	throw new CliError(
		EXIT_CODE.USAGE,
		"UNKNOWN_SUBCOMMAND",
		`Unknown sprint action ${JSON.stringify(action)} (expected: list, upsert, close).`,
	);
}

function parseTrackerTicket(
	rest: readonly string[],
	baseCwd: string,
): ParsedTrackerCommand | { kind: "help"; topic: string } {
	if (rest.length === 0 || rest[0] === "--help" || rest[0] === "-h") {
		return { kind: "help", topic: "ticket" };
	}
	const action = rest[0]!;
	const subRest = rest.slice(1);

	if (action === "list") {
		const parsed = runParseArgs({
			args: [...subRest],
			strict: true,
			allowPositionals: true,
			options: {
				help: { type: "boolean", short: "h" },
				cwd: { type: "string" },
				format: { type: "string" },
				out: { type: "string" },
				sprint: { type: "string" },
				status: { type: "string" },
			},
		});
		if (parsed.values.help) return { kind: "help", topic: "ticket" };
		if (parsed.positionals.length > 0) {
			throw new CliError(
				EXIT_CODE.USAGE,
				"UNEXPECTED_POSITIONAL",
				`Unexpected positional argument(s) on 'ticket list': ${parsed.positionals.join(", ")}.`,
			);
		}
		const common = parseCommonFlags(parsed.values, baseCwd);
		return {
			kind: "tracker",
			subcommand: "ticket",
			action: "list",
			...common,
			...(parsed.values.sprint !== undefined
				? { sprint: validateIdentifierToken(parsed.values.sprint, "--sprint") }
				: {}),
			...(parsed.values.status !== undefined ? { status: parseTicketStatus(parsed.values.status) } : {}),
		};
	}

	if (action === "show") {
		const parsed = runParseArgs({
			args: [...subRest],
			strict: true,
			allowPositionals: true,
			options: {
				help: { type: "boolean", short: "h" },
				cwd: { type: "string" },
				format: { type: "string" },
				out: { type: "string" },
				key: { type: "string" },
			},
		});
		if (parsed.values.help) return { kind: "help", topic: "ticket" };
		if (parsed.positionals.length > 1) {
			throw new CliError(EXIT_CODE.USAGE, "UNEXPECTED_POSITIONAL", "ticket show accepts at most one <key>.");
		}
		if (parsed.positionals.length === 1 && parsed.values.key !== undefined) {
			throw new CliError(EXIT_CODE.USAGE, "CONFLICTING_FLAGS", "Cannot specify both positional <key> and --key.");
		}
		const rawKey = parsed.positionals[0] ?? parsed.values.key;
		if (!rawKey) {
			throw new CliError(EXIT_CODE.USAGE, "MISSING_ARG", "ticket show requires <key> or --key <key>.");
		}
		const common = parseCommonFlags(parsed.values, baseCwd);
		return {
			kind: "tracker",
			subcommand: "ticket",
			action: "show",
			...common,
			key: validateIdentifierToken(rawKey, "ticket key"),
		};
	}

	if (action === "upsert") {
		const parsed = runParseArgs({
			args: [...subRest],
			strict: true,
			allowPositionals: true,
			options: {
				help: { type: "boolean", short: "h" },
				cwd: { type: "string" },
				format: { type: "string" },
				out: { type: "string" },
				key: { type: "string" },
				name: { type: "string" },
				title: { type: "string" },
				kind: { type: "string" },
				status: { type: "string" },
				parent: { type: "string" },
				"blocked-by": { type: "string", multiple: true },
				sprint: { type: "string" },
				owns: { type: "string", multiple: true },
				subgraph: { type: "string" },
				brief: { type: "string" },
				description: { type: "string" },
				"expected-rev": { type: "string" },
			},
		});
		if (parsed.values.help) return { kind: "help", topic: "ticket" };
		if (parsed.positionals.length > 0) {
			throw new CliError(
				EXIT_CODE.USAGE,
				"UNEXPECTED_POSITIONAL",
				`Unexpected positional argument(s) on 'ticket upsert': ${parsed.positionals.join(", ")}.`,
			);
		}
		if (!parsed.values.key) {
			throw new CliError(EXIT_CODE.USAGE, "MISSING_ARG", "ticket upsert requires --key <key>.");
		}
		if (!parsed.values.name) {
			throw new CliError(EXIT_CODE.USAGE, "MISSING_ARG", "ticket upsert requires --name <name>.");
		}
		if (!parsed.values.title) {
			throw new CliError(EXIT_CODE.USAGE, "MISSING_ARG", "ticket upsert requires --title <title>.");
		}

		let ticketKind: TrackerTicketKind = "feature";
		if (parsed.values.kind !== undefined) {
			if (!TICKET_KINDS.has(parsed.values.kind as TrackerTicketKind)) {
				throw new CliError(
					EXIT_CODE.USAGE,
					"INVALID_TICKET_KIND",
					`Invalid --kind ${JSON.stringify(parsed.values.kind)} (expected: epic, feature, bug, research, chore).`,
				);
			}
			ticketKind = parsed.values.kind as TrackerTicketKind;
		}

		const common = parseCommonFlags(parsed.values, baseCwd);
		const key = validateIdentifierToken(parsed.values.key, "--key");
		const name = validateIdentifierToken(parsed.values.name, "--name");
		const title = parsed.values.title;
		if (title.trim().length === 0) {
			throw new CliError(EXIT_CODE.USAGE, "INVALID_ARG", "--title must not be empty.");
		}
		const status = parsed.values.status !== undefined ? parseTicketStatus(parsed.values.status) : undefined;
		const blockedBy = parseCsvOrRepeated(parsed.values["blocked-by"]);
		const owns =
			parsed.values.owns && parsed.values.owns.length > 0
				? parsed.values.owns.map((p, i) => validateOwnsPath(p, `--owns[${i}]`))
				: undefined;
		const expectedRev =
			parsed.values["expected-rev"] !== undefined
				? parseNonNegIntArg(parsed.values["expected-rev"], "--expected-rev")
				: undefined;

		return {
			kind: "tracker",
			subcommand: "ticket",
			action: "upsert",
			...common,
			key,
			name,
			title,
			ticketKind,
			...(status !== undefined ? { status } : {}),
			...(parsed.values.parent !== undefined
				? { parentKey: validateIdentifierToken(parsed.values.parent, "--parent") }
				: {}),
			...(blockedBy !== undefined ? { blockedBy } : {}),
			...(parsed.values.sprint !== undefined
				? { sprint: validateIdentifierToken(parsed.values.sprint, "--sprint") }
				: {}),
			...(owns !== undefined ? { owns } : {}),
			...(parsed.values.subgraph !== undefined
				? { subgraph: validateIdentifierToken(parsed.values.subgraph, "--subgraph") }
				: {}),
			...(parsed.values.brief !== undefined ? { briefPath: parsed.values.brief } : {}),
			...(parsed.values.description !== undefined ? { description: parsed.values.description } : {}),
			...(expectedRev !== undefined ? { expectedRev } : {}),
		};
	}

	if (action === "move") {
		const parsed = runParseArgs({
			args: [...subRest],
			strict: true,
			allowPositionals: true,
			options: {
				help: { type: "boolean", short: "h" },
				cwd: { type: "string" },
				format: { type: "string" },
				out: { type: "string" },
				key: { type: "string" },
				status: { type: "string" },
				"expected-rev": { type: "string" },
			},
		});
		if (parsed.values.help) return { kind: "help", topic: "ticket" };

		if (parsed.positionals.length > 2) {
			throw new CliError(
				EXIT_CODE.USAGE,
				"UNEXPECTED_POSITIONAL",
				"ticket move accepts at most <key> [status] positional arguments.",
			);
		}
		if (parsed.positionals.length >= 1 && parsed.values.key !== undefined) {
			throw new CliError(EXIT_CODE.USAGE, "CONFLICTING_FLAGS", "Cannot specify both positional <key> and --key.");
		}
		if (parsed.positionals.length === 2 && parsed.values.status !== undefined) {
			throw new CliError(
				EXIT_CODE.USAGE,
				"CONFLICTING_FLAGS",
				"Cannot specify both positional <status> and --status.",
			);
		}

		const rawKey = parsed.positionals[0] ?? parsed.values.key;
		const rawStatus = parsed.positionals[1] ?? parsed.values.status;
		if (!rawKey) {
			throw new CliError(EXIT_CODE.USAGE, "MISSING_ARG", "ticket move requires <key> or --key <key>.");
		}
		if (!rawStatus) {
			throw new CliError(EXIT_CODE.USAGE, "MISSING_ARG", "ticket move requires --status <status>.");
		}

		const common = parseCommonFlags(parsed.values, baseCwd);
		const expectedRev =
			parsed.values["expected-rev"] !== undefined
				? parseNonNegIntArg(parsed.values["expected-rev"], "--expected-rev")
				: undefined;

		return {
			kind: "tracker",
			subcommand: "ticket",
			action: "move",
			...common,
			key: validateIdentifierToken(rawKey, "ticket key"),
			status: parseTicketStatus(rawStatus),
			...(expectedRev !== undefined ? { expectedRev } : {}),
		};
	}

	throw new CliError(
		EXIT_CODE.USAGE,
		"UNKNOWN_SUBCOMMAND",
		`Unknown ticket action ${JSON.stringify(action)} (expected: list, show, upsert, move).`,
	);
}

function parseTrackerDecision(
	rest: readonly string[],
	baseCwd: string,
): ParsedTrackerCommand | { kind: "help"; topic: string } {
	if (rest.length === 0 || rest[0] === "--help" || rest[0] === "-h") {
		return { kind: "help", topic: "decision" };
	}
	const action = rest[0]!;
	const subRest = rest.slice(1);

	if (action === "settle" || action === "reject") {
		throw new CliError(
			EXIT_CODE.REFUSED,
			"HUMAN_ONLY_SETTLEMENT",
			"Decision settlement is human-only and not exposed on the agent-facing CLI.",
		);
	}

	if (action === "list") {
		const parsed = runParseArgs({
			args: [...subRest],
			strict: true,
			allowPositionals: true,
			options: {
				help: { type: "boolean", short: "h" },
				cwd: { type: "string" },
				format: { type: "string" },
				out: { type: "string" },
				status: { type: "string" },
			},
		});
		if (parsed.values.help) return { kind: "help", topic: "decision" };
		if (parsed.positionals.length > 0) {
			throw new CliError(
				EXIT_CODE.USAGE,
				"UNEXPECTED_POSITIONAL",
				`Unexpected positional argument(s) on 'decision list': ${parsed.positionals.join(", ")}.`,
			);
		}
		const common = parseCommonFlags(parsed.values, baseCwd);
		return {
			kind: "tracker",
			subcommand: "decision",
			action: "list",
			...common,
			...(parsed.values.status !== undefined ? { status: parseDecisionStatus(parsed.values.status) } : {}),
		};
	}

	if (action === "propose") {
		const parsed = runParseArgs({
			args: [...subRest],
			strict: true,
			allowPositionals: true,
			options: {
				help: { type: "boolean", short: "h" },
				cwd: { type: "string" },
				format: { type: "string" },
				out: { type: "string" },
				title: { type: "string" },
				text: { type: "string" },
				"proposed-by": { type: "string" },
				date: { type: "string" },
				ticket: { type: "string" },
				flow: { type: "string" },
				"artifact-sha256": { type: "string" },
				"spec-tokens": { type: "string" },
			},
		});
		if (parsed.values.help) return { kind: "help", topic: "decision" };
		if (parsed.positionals.length > 0) {
			throw new CliError(
				EXIT_CODE.USAGE,
				"UNEXPECTED_POSITIONAL",
				`Unexpected positional argument(s) on 'decision propose': ${parsed.positionals.join(", ")}.`,
			);
		}
		if (!parsed.values.title || parsed.values.title.trim().length === 0) {
			throw new CliError(EXIT_CODE.USAGE, "MISSING_ARG", "decision propose requires --title <title>.");
		}
		if (!parsed.values.text || parsed.values.text.trim().length === 0) {
			throw new CliError(EXIT_CODE.USAGE, "MISSING_ARG", "decision propose requires --text <text>.");
		}
		let artifactSha256: string | undefined;
		if (parsed.values["artifact-sha256"] !== undefined) {
			if (!SHA256_HEX_RE.test(parsed.values["artifact-sha256"])) {
				throw new CliError(
					EXIT_CODE.USAGE,
					"INVALID_SHA256",
					"--artifact-sha256 must be a 64-character hex SHA-256 hash.",
				);
			}
			artifactSha256 = parsed.values["artifact-sha256"].toLowerCase();
		}

		const common = parseCommonFlags(parsed.values, baseCwd);
		return {
			kind: "tracker",
			subcommand: "decision",
			action: "propose",
			...common,
			title: parsed.values.title,
			text: parsed.values.text,
			...(parsed.values["proposed-by"] !== undefined ? { proposedBy: parsed.values["proposed-by"] } : {}),
			...(parsed.values.date !== undefined ? { date: parsed.values.date } : {}),
			...(parsed.values.ticket !== undefined
				? { ticketKey: validateIdentifierToken(parsed.values.ticket, "--ticket") }
				: {}),
			...(parsed.values.flow !== undefined
				? { flowId: validateIdentifierToken(parsed.values.flow, "--flow") }
				: {}),
			...(artifactSha256 !== undefined ? { artifactSha256 } : {}),
			...(parsed.values["spec-tokens"] !== undefined ? { specTokens: parsed.values["spec-tokens"] } : {}),
		};
	}

	throw new CliError(
		EXIT_CODE.USAGE,
		"UNKNOWN_SUBCOMMAND",
		`Unknown decision action ${JSON.stringify(action)} (expected: list, propose).`,
	);
}

// --- Workflow command parser (E5-08) --------------------------------------------------

function checkForbiddenUnattendedFlags(argv: readonly string[], action: string): void {
	for (const tok of argv) {
		if (tok === "--") break;
		const flag = tok.includes("=") ? tok.slice(0, tok.indexOf("=")) : tok;
		if (FORBIDDEN_UNATTENDED_FLAGS.has(flag)) {
			throw new CliError(
				EXIT_CODE.REFUSED,
				"UNATTENDED_APPROVAL_FORBIDDEN",
				`Refused: flag ${JSON.stringify(flag)} is not supported on 'workflow ${action}'. Approval and reconciliation require explicit interactive human confirmation.`,
			);
		}
	}
}

function parseWorkflowSpecId(raw: string, label: string): string {
	if (raw.length === 0 || !WORKFLOW_SPEC_ID_RE.test(raw) || raw.includes("..")) {
		throw new CliError(EXIT_CODE.USAGE, "INVALID_WORKFLOW_ID", `Invalid ${label}: ${JSON.stringify(raw)}.`);
	}
	return raw;
}

function parseWorkflowFlowId(raw: string, label = "flowId"): string {
	if (raw.length === 0 || !WORKFLOW_FLOW_ID_RE.test(raw) || raw.includes("..")) {
		throw new CliError(EXIT_CODE.USAGE, "INVALID_FLOW_ID", `Invalid ${label}: ${JSON.stringify(raw)}.`);
	}
	return raw;
}

function parseWorkflowRev(raw: string): string {
	if (raw.trim().length === 0 || raw.includes("\0") || CONTROL_CHAR_RE.test(raw) || raw.startsWith("-")) {
		throw new CliError(EXIT_CODE.USAGE, "INVALID_REVISION", `Invalid --rev ${JSON.stringify(raw)}.`);
	}
	return raw;
}

function parseWorkflowSha256(raw: string, flagName: string): string {
	if (!SHA256_HEX_RE.test(raw)) {
		throw new CliError(
			EXIT_CODE.USAGE,
			"INVALID_SHA256",
			`Invalid ${flagName} ${JSON.stringify(raw)} (expected 64-character hex SHA-256).`,
		);
	}
	return raw.toLowerCase();
}

function parseWorkflowInputs(rawList: readonly string[] | undefined, cwd: string): Record<string, string> | undefined {
	if (!rawList || rawList.length === 0) return undefined;
	const out: Record<string, string> = {};
	const seen = new Set<string>();
	for (const raw of rawList) {
		const eqIdx = raw.indexOf("=");
		if (eqIdx <= 0 || eqIdx >= raw.length - 1) {
			throw new CliError(
				EXIT_CODE.USAGE,
				"INVALID_INPUT_FLAG",
				`Invalid --input ${JSON.stringify(raw)} (expected 'port=file').`,
			);
		}
		const port = raw.slice(0, eqIdx);
		const fileRaw = raw.slice(eqIdx + 1);
		if (!WORKFLOW_INPUT_PORT_RE.test(port) || FORBIDDEN_OBJECT_KEYS.has(port)) {
			throw new CliError(
				EXIT_CODE.USAGE,
				"INVALID_INPUT_PORT",
				`Invalid --input port name ${JSON.stringify(port)}.`,
			);
		}
		if (seen.has(port)) {
			throw new CliError(
				EXIT_CODE.USAGE,
				"DUPLICATE_INPUT",
				`Duplicate --input for port ${JSON.stringify(port)}.`,
			);
		}
		if (fileRaw.length === 0 || fileRaw.includes("\0") || CONTROL_CHAR_RE.test(fileRaw)) {
			throw new CliError(
				EXIT_CODE.USAGE,
				"INVALID_INPUT_PATH",
				`Invalid --input file path for port ${JSON.stringify(port)}.`,
			);
		}
		// Reject traversal path segments BEFORE path.resolve() normalizes '..' away.
		if (fileRaw.split(/[\\/]/).some((seg) => seg === "..")) {
			throw new CliError(
				EXIT_CODE.USAGE,
				"INVALID_INPUT_PATH",
				`Invalid --input file path for port ${JSON.stringify(port)}: path traversal ('..') is not allowed.`,
			);
		}
		seen.add(port);
		out[port] = path.resolve(cwd, fileRaw);
	}
	return out;
}

function resolveSingleTarget(
	positionals: readonly string[],
	flagValue: string | undefined,
	label: string,
	flagName: string,
): string {
	if (positionals.length > 1) {
		throw new CliError(
			EXIT_CODE.USAGE,
			"TOO_MANY_ARGS",
			`Unexpected extra argument ${JSON.stringify(positionals[1])} for workflow command.`,
		);
	}
	const pos = positionals[0];
	if (pos !== undefined && flagValue !== undefined) {
		throw new CliError(
			EXIT_CODE.USAGE,
			"CONFLICTING_ARGS",
			`Specify ${label} either positionally or via ${flagName}, not both.`,
		);
	}
	const resolved = pos ?? flagValue;
	if (resolved === undefined || resolved.length === 0) {
		throw new CliError(
			EXIT_CODE.USAGE,
			"MISSING_ARG",
			`Missing required ${label}. Run 'pi-factory help workflow' for syntax.`,
		);
	}
	return resolved;
}

export function parseWorkflowCommand(
	argv: readonly string[],
	baseCwd: string,
): ParsedWorkflowCommand | { kind: "help"; topic: "workflow" } {
	if (argv.length === 0) {
		return { kind: "help", topic: "workflow" };
	}
	const action = argv[0]!;
	const rest = argv.slice(1);

	if (action === "help" || action === "--help" || action === "-h") {
		return { kind: "help", topic: "workflow" };
	}

	if (action === "list") {
		const parsed = runParseArgs({
			args: [...rest],
			strict: true,
			allowPositionals: true,
			options: {
				cwd: { type: "string" },
				format: { type: "string" },
				out: { type: "string" },
				rev: { type: "string" },
			},
		});
		if (parsed.positionals.length > 0) {
			throw new CliError(
				EXIT_CODE.USAGE,
				"UNEXPECTED_POSITIONAL",
				`Unexpected argument ${JSON.stringify(parsed.positionals[0])} for 'workflow list'.`,
			);
		}
		const common = parseCommonFlags(parsed.values, baseCwd);
		const cmd: ParsedWorkflowCommand = {
			kind: "workflow",
			action: "list",
			...common,
		};
		if (parsed.values.rev !== undefined) cmd.rev = parseWorkflowRev(String(parsed.values.rev));
		return cmd;
	}

	if (action === "preview" || action === "approve") {
		if (action === "approve") {
			checkForbiddenUnattendedFlags(rest, action);
		}
		const parsed = runParseArgs({
			args: [...rest],
			strict: true,
			allowPositionals: true,
			options: {
				cwd: { type: "string" },
				format: { type: "string" },
				out: { type: "string" },
				workflow: { type: "string" },
				rev: { type: "string" },
			},
		});
		const common = parseCommonFlags(parsed.values, baseCwd);
		const rawWf = resolveSingleTarget(
			parsed.positionals,
			parsed.values.workflow !== undefined ? String(parsed.values.workflow) : undefined,
			"workflowId",
			"--workflow",
		);
		const workflowId = parseWorkflowSpecId(rawWf, "workflowId");
		const cmd: ParsedWorkflowCommand =
			action === "preview"
				? { kind: "workflow", action: "preview", workflowId, ...common }
				: { kind: "workflow", action: "approve", workflowId, ...common };
		if (parsed.values.rev !== undefined) cmd.rev = parseWorkflowRev(String(parsed.values.rev));
		return cmd;
	}

	if (action === "run") {
		const parsed = runParseArgs({
			args: [...rest],
			strict: true,
			allowPositionals: true,
			options: {
				cwd: { type: "string" },
				format: { type: "string" },
				out: { type: "string" },
				workflow: { type: "string" },
				flow: { type: "string" },
				rev: { type: "string" },
				input: { type: "string", multiple: true },
				"expect-bundle": { type: "string" },
				"expect-policy": { type: "string" },
				"max-concurrency": { type: "string" },
			},
		});
		const common = parseCommonFlags(parsed.values, baseCwd);
		const rawWf = resolveSingleTarget(
			parsed.positionals,
			parsed.values.workflow !== undefined ? String(parsed.values.workflow) : undefined,
			"workflowId",
			"--workflow",
		);
		const workflowId = parseWorkflowSpecId(rawWf, "workflowId");
		const cmd: ParsedWorkflowCommand = {
			kind: "workflow",
			action: "run",
			workflowId,
			...common,
		};
		if (parsed.values.flow !== undefined) cmd.flowId = parseWorkflowFlowId(String(parsed.values.flow));
		if (parsed.values.rev !== undefined) cmd.rev = parseWorkflowRev(String(parsed.values.rev));
		const inputFiles = parseWorkflowInputs(parsed.values.input as string[] | undefined, common.cwd);
		if (inputFiles) cmd.inputFiles = inputFiles;
		if (parsed.values["expect-bundle"] !== undefined) {
			cmd.expectedBundleSha256 = parseWorkflowSha256(String(parsed.values["expect-bundle"]), "--expect-bundle");
		}
		if (parsed.values["expect-policy"] !== undefined) {
			cmd.expectedPolicySha256 = parseWorkflowSha256(String(parsed.values["expect-policy"]), "--expect-policy");
		}
		if (parsed.values["max-concurrency"] !== undefined) {
			cmd.maxConcurrency = parsePositiveIntArg(
				String(parsed.values["max-concurrency"]),
				"--max-concurrency",
				WORKFLOW_MAX_CONCURRENCY,
			);
		}
		return cmd;
	}

	if (action === "resume") {
		const parsed = runParseArgs({
			args: [...rest],
			strict: true,
			allowPositionals: true,
			options: {
				cwd: { type: "string" },
				format: { type: "string" },
				out: { type: "string" },
				flow: { type: "string" },
				workflow: { type: "string" },
				rev: { type: "string" },
				input: { type: "string", multiple: true },
				"expect-bundle": { type: "string" },
				"expect-policy": { type: "string" },
				"max-concurrency": { type: "string" },
			},
		});
		const common = parseCommonFlags(parsed.values, baseCwd);
		const rawFlow = resolveSingleTarget(
			parsed.positionals,
			parsed.values.flow !== undefined ? String(parsed.values.flow) : undefined,
			"flowId",
			"--flow",
		);
		const flowId = parseWorkflowFlowId(rawFlow);
		const cmd: ParsedWorkflowCommand = {
			kind: "workflow",
			action: "resume",
			flowId,
			...common,
		};
		if (parsed.values.workflow !== undefined) {
			cmd.workflowId = parseWorkflowSpecId(String(parsed.values.workflow), "workflowId");
		}
		if (parsed.values.rev !== undefined) cmd.rev = parseWorkflowRev(String(parsed.values.rev));
		const inputFiles = parseWorkflowInputs(parsed.values.input as string[] | undefined, common.cwd);
		if (inputFiles) cmd.inputFiles = inputFiles;
		if (parsed.values["expect-bundle"] !== undefined) {
			cmd.expectedBundleSha256 = parseWorkflowSha256(String(parsed.values["expect-bundle"]), "--expect-bundle");
		}
		if (parsed.values["expect-policy"] !== undefined) {
			cmd.expectedPolicySha256 = parseWorkflowSha256(String(parsed.values["expect-policy"]), "--expect-policy");
		}
		if (parsed.values["max-concurrency"] !== undefined) {
			cmd.maxConcurrency = parsePositiveIntArg(
				String(parsed.values["max-concurrency"]),
				"--max-concurrency",
				WORKFLOW_MAX_CONCURRENCY,
			);
		}
		return cmd;
	}

	if (action === "status") {
		const parsed = runParseArgs({
			args: [...rest],
			strict: true,
			allowPositionals: true,
			options: {
				cwd: { type: "string" },
				format: { type: "string" },
				out: { type: "string" },
				flow: { type: "string" },
			},
		});
		const common = parseCommonFlags(parsed.values, baseCwd);
		if (parsed.positionals.length > 1) {
			throw new CliError(
				EXIT_CODE.USAGE,
				"TOO_MANY_ARGS",
				`Unexpected extra argument ${JSON.stringify(parsed.positionals[1])} for 'workflow status'.`,
			);
		}
		const pos = parsed.positionals[0];
		const flagFlow = parsed.values.flow !== undefined ? String(parsed.values.flow) : undefined;
		if (pos !== undefined && flagFlow !== undefined) {
			throw new CliError(
				EXIT_CODE.USAGE,
				"CONFLICTING_ARGS",
				"Specify flowId either positionally or via --flow, not both.",
			);
		}
		const rawFlow = pos ?? flagFlow;
		const cmd: ParsedWorkflowCommand = {
			kind: "workflow",
			action: "status",
			...common,
		};
		if (rawFlow !== undefined) cmd.flowId = parseWorkflowFlowId(rawFlow);
		return cmd;
	}

	if (action === "cancel") {
		const parsed = runParseArgs({
			args: [...rest],
			strict: true,
			allowPositionals: true,
			options: {
				cwd: { type: "string" },
				format: { type: "string" },
				out: { type: "string" },
				flow: { type: "string" },
				reason: { type: "string" },
			},
		});
		const common = parseCommonFlags(parsed.values, baseCwd);
		const rawFlow = resolveSingleTarget(
			parsed.positionals,
			parsed.values.flow !== undefined ? String(parsed.values.flow) : undefined,
			"flowId",
			"--flow",
		);
		const flowId = parseWorkflowFlowId(rawFlow);
		const cmd: ParsedWorkflowCommand = {
			kind: "workflow",
			action: "cancel",
			flowId,
			...common,
		};
		if (parsed.values.reason !== undefined) {
			const rawReason = String(parsed.values.reason) as WorkflowCancelReason;
			if (!WORKFLOW_CANCEL_REASONS.has(rawReason)) {
				throw new CliError(
					EXIT_CODE.USAGE,
					"INVALID_CANCEL_REASON",
					`Invalid --reason ${JSON.stringify(rawReason)} (expected: operator_cancelled, timeout, upstream_failure, shutdown).`,
				);
			}
			cmd.reason = rawReason;
		}
		return cmd;
	}

	if (action === "reconcile") {
		checkForbiddenUnattendedFlags(rest, action);
		const parsed = runParseArgs({
			args: [...rest],
			strict: true,
			allowPositionals: true,
			options: {
				cwd: { type: "string" },
				format: { type: "string" },
				out: { type: "string" },
				flow: { type: "string" },
				node: { type: "string" },
				attempt: { type: "string" },
				action: { type: "string" },
				note: { type: "string" },
			},
		});
		const common = parseCommonFlags(parsed.values, baseCwd);
		const rawFlow = resolveSingleTarget(
			parsed.positionals,
			parsed.values.flow !== undefined ? String(parsed.values.flow) : undefined,
			"flowId",
			"--flow",
		);
		const flowId = parseWorkflowFlowId(rawFlow);
		const nodeKey = parsed.values.node !== undefined ? String(parsed.values.node) : "";
		const attemptId = parsed.values.attempt !== undefined ? String(parsed.values.attempt) : "";
		const rawAction = parsed.values.action !== undefined ? String(parsed.values.action) : "";
		const note = parsed.values.note !== undefined ? String(parsed.values.note) : "";

		if (nodeKey.length === 0 || CONTROL_CHAR_RE.test(nodeKey)) {
			throw new CliError(EXIT_CODE.USAGE, "INVALID_NODE_KEY", "Missing or invalid required --node <nodeKey>.");
		}
		if (attemptId.length === 0 || CONTROL_CHAR_RE.test(attemptId)) {
			throw new CliError(EXIT_CODE.USAGE, "INVALID_ATTEMPT_ID", "Missing or invalid required --attempt <attemptId>.");
		}
		if (!WORKFLOW_RECONCILE_ACTIONS.has(rawAction as WorkflowReconcileAction)) {
			throw new CliError(
				EXIT_CODE.USAGE,
				"INVALID_RECONCILE_ACTION",
				`Invalid --action ${JSON.stringify(rawAction)} (expected: mark_failed_safe_to_retry, mark_aborted_safe, keep_blocked).`,
			);
		}
		if (note.trim().length === 0 || CONTROL_CHAR_RE.test(note)) {
			throw new CliError(EXIT_CODE.USAGE, "INVALID_NOTE", "Missing or invalid required non-empty --note <text>.");
		}
		return {
			kind: "workflow",
			action: "reconcile",
			flowId,
			nodeKey,
			attemptId,
			reconcileAction: rawAction as WorkflowReconcileAction,
			note: note.trim(),
			...common,
		};
	}

	throw new CliError(
		EXIT_CODE.USAGE,
		"UNKNOWN_SUBCOMMAND",
		`Unknown workflow action ${JSON.stringify(action)} (expected: list, preview, approve, run, status, cancel, resume, reconcile).`,
	);
}

// --- Top-level CLI entrypoint parser --------------------------------------------------

export function parseCliArgv(
	argv: readonly string[],
	opts?: ParseCliOptions,
): ParsedCliCommand {
	const baseCwd = opts?.cwd ?? process.cwd();
	const readFile = opts?.readFile ?? ((p: string) => fs.readFileSync(p, "utf8"));
	const readStdin = opts?.readStdin ?? (() => fs.readFileSync(0, "utf8"));

	if (argv.length === 0) {
		return { kind: "help" };
	}

	const cmd = argv[0]!;
	const rest = argv.slice(1);

	if (cmd === "help" || cmd === "--help" || cmd === "-h") {
		const topic = rest.find((a) => !a.startsWith("-"));
		return topic !== undefined ? { kind: "help", topic } : { kind: "help" };
	}

	if (cmd === "council" || cmd === "review" || cmd === "build" || cmd === "lanes" || cmd === "run") {
		return parseRunCommand(cmd, rest, baseCwd, readFile, readStdin);
	}
	if (cmd === "inspect") {
		return parseInspectCommand(rest, baseCwd);
	}
	if (cmd === "runners") {
		return parseRunnersCommand(rest, baseCwd);
	}
	if (cmd === "prune") {
		return parsePruneCommand(rest, baseCwd);
	}
	if (cmd === "init") {
		return parseTrackerInit(rest, baseCwd);
	}
	if (cmd === "board") {
		return parseTrackerBoard(rest, baseCwd);
	}
	if (cmd === "sprint") {
		return parseTrackerSprint(rest, baseCwd);
	}
	if (cmd === "ticket") {
		return parseTrackerTicket(rest, baseCwd);
	}
	if (cmd === "decision") {
		return parseTrackerDecision(rest, baseCwd);
	}
	if (cmd === "workflow") {
		return parseWorkflowCommand(rest, baseCwd);
	}

	throw new CliError(
		EXIT_CODE.USAGE,
		"UNKNOWN_COMMAND",
		`Unknown command ${JSON.stringify(cmd)}. Run 'pi-factory help' for usage.`,
	);
}

// --- Pure-ASCII help text -------------------------------------------------------------

const HELP_GENERAL = [
	"pi-factory CLI",
	"",
	"Usage:",
	"  pi-factory <command> [options]",
	"",
	"Orchestration commands (pass --task, --task-file, or --spec; no positional task):",
	"  council   Run multi-model blind architecture council",
	"  review    Run cross-family review_only on current changes",
	"  build     Run build_review loop with cross-family reviewers",
	"  lanes     Run parallel_lanes (requires --spec with 2..8 disjoint lanes)",
	"  run       Run any mode via --mode <mode> or --spec <path|->",
	"",
	"Inspection & maintenance:",
	"  inspect [runId]          Inspect latest or specified run state",
	"  runners <action>         status [--refresh] | sync | metrics | note <model>",
	"  prune [--dry-run|-n]     Prune stale pi-factory scratch worktrees & branches",
	"",
	"Tracker commands:",
	"  init [--preset <p>]      Initialize .factory/ tracker",
	"  board                    Show ticket board (--sprint, --status)",
	"  sprint <action>          list | upsert | close <id> (sets status=completed)",
	"  ticket <action>          list | show <key> | upsert | move <key> --status <s>",
	"  decision <action>        list | propose (settlement is human-only)",
	"",
	"Project-local workflows (E5):",
	"  workflow <action>        list | preview | approve | run | status |",
	"                           cancel | resume | reconcile",
	"                           (run 'pi-factory help workflow' for examples)",
	"",
	"Common flags:",
	"  --cwd <dir>              Working directory (default: current directory)",
	"  --format <ascii|json>    Output format (default: ascii)",
	"  --out <path>             Write final output to file (refuses symlinks)",
	"  --preview, --dry-run     Preview seat plan & planHash without executing",
	"  --expect-plan <sha256>   Require live planHash to match preview hash",
	"  --live-interval-ms <n>   Progress polling interval in ms (default: 5000)",
	"",
	"Exit codes:",
	"  0    OK (verified / succeeded; inspect always exits 0 on read)",
	"  1    ERROR (unexpected internal/runtime error)",
	"  2    USAGE (invalid CLI flags, --spec validation, or flag conflict)",
	"  3    NEEDS_YOU (triage required: max_repairs, plan_changed, check_failed, ...)",
	"  4    QUOTA_BLOCKED (quota/cooldown block)",
	"  5    BUSY (active repo lease conflict)",
	"  6    NOT_FOUND (missing runId, ticket, file, or uninitialized .factory/)",
	"  7    REFUSED (recursion guard, non-git mutating op, human-only op)",
	"  130  SIGINT",
	"  143  SIGTERM",
].join("\n");

const HELP_TOPICS: Readonly<Record<string, string>> = {
	council: [
		"pi-factory council [options]",
		"",
		"Options:",
		"  --task <text> | --task-file <path>   Task prompt (preserved verbatim)",
		"  --spec <path|->                      JSON v1 RunSpec (cannot mix with inline flags)",
		"  --context-card <text> | --context-card-file <path>",
		"  --seat <model>                       Council seat model (repeatable)",
		"  --thinking <level>                   Thinking level",
		"  --no-recon                           Disable automatic recon",
		"  --allow-fallback                     Allow substituting unhealthy explicit models",
		"  --preview | --dry-run                Preview seat plan & planHash only",
		"  --expect-plan <sha256>               Fail if live planHash differs",
		"  --cwd <dir> --format <ascii|json> --out <path> --live-interval-ms <n>",
	].join("\n"),
	review: [
		"pi-factory review [options]",
		"",
		"Options:",
		"  --task <text> | --task-file <path>   Optional review focus (default: current changes)",
		"  --spec <path|->                      JSON v1 RunSpec (cannot mix with inline flags)",
		"  --lens <name>                        Reviewer lens (repeatable)",
		"  --reviewer-thinking <level>          Reviewer thinking level",
		"  --preview | --dry-run                Preview seat plan & planHash only",
		"  --expect-plan <sha256>               Fail if live planHash differs",
		"  --cwd <dir> --format <ascii|json> --out <path>",
	].join("\n"),
	build: [
		"pi-factory build [options]",
		"",
		"Options:",
		"  --task <text> | --task-file <path>   Task prompt (preserved verbatim)",
		"  --spec <path|->                      JSON v1 RunSpec (cannot mix with inline flags)",
		"  --builder <model>                    Builder model",
		"  --lens <name>                        Reviewer lens (repeatable)",
		"  --owns <path>                        Owned relative path/glob (repeatable)",
		"  --check <cmd>                        Mechanical check command",
		"  --max-repairs <n>                    Maximum repair rounds",
		"  --isolation <worktree|inplace>       Workspace isolation mode",
		"  --preview | --dry-run                Preview seat plan & planHash only",
		"  --expect-plan <sha256>               Fail if live planHash differs",
		"  --cwd <dir> --format <ascii|json> --out <path>",
	].join("\n"),
	lanes: [
		"pi-factory lanes --spec <path|-> [process options]",
		"",
		"Runs parallel_lanes with 2..8 disjoint lanes defined in a JSON v1 RunSpec.",
		"Process options: --cwd, --format, --out, --preview, --dry-run, --expect-plan, --live-interval-ms.",
	].join("\n"),
	run: [
		"pi-factory run --mode <mode> [options]",
		"pi-factory run --spec <path|-> [process options]",
		"",
		"Modes: council, review_only, build_review, parallel_lanes.",
	].join("\n"),
	inspect: [
		"pi-factory inspect [runId] [--run <id>] [--cwd <dir>] [--format <ascii|json>] [--out <path>]",
		"",
		"Inspects the latest or specified run state. Always exits 0 on successful read.",
	].join("\n"),
	runners: [
		"pi-factory runners <status|sync|metrics|note> [options]",
		"",
		"  status [--refresh]                   Show runner & quota status",
		"  sync                                 Refresh cached model catalog",
		"  metrics [--role <r>]                 Show model telemetry scorecard",
		"  note <model> [--avoid r1,r2] [--text <msg>] [--clear]",
	].join("\n"),
	prune: [
		"pi-factory prune [--dry-run|-n] [--cwd <dir>] [--format <ascii|json>] [--out <path>]",
		"",
		"Removes stale pi-factory scratch worktrees and orphaned pi-factory/* branches.",
	].join("\n"),
	init: [
		"pi-factory init [--preset <git-hybrid|sqlite-git|trackercheck>] [--target-branch <b>] [--re-review-policy <always|code_delta>]",
	].join("\n"),
	board: [
		"pi-factory board [--sprint <id>] [--status <draft|ready|in_progress|needs_you|review|done>]",
	].join("\n"),
	sprint: [
		"pi-factory sprint <list|upsert|close> [options]",
		"",
		"  list",
		"  upsert --id <id> --name <name> [--goal <text>] [--status <planned|active|completed>] [--target-branch <b>]",
		"  close <id> [--expected-rev <n>]      Marks sprint as 'completed'",
	].join("\n"),
	ticket: [
		"pi-factory ticket <list|show|upsert|move> [options]",
		"",
		"  list [--sprint <id>] [--status <s>]",
		"  show <key>",
		"  upsert --key <k> --name <n> --title <t> [--kind <k>] [--status <s>] [--expected-rev <n>] ...",
		"  move <key> --status <s> [--expected-rev <n>]",
	].join("\n"),
	decision: [
		"pi-factory decision <list|propose> [options]",
		"",
		"  list [--status <provisional|settled|rejected>]",
		"  propose --title <t> --text <body> [--proposed-by <who>] [--ticket <k>] [--flow <f>]",
		"",
		"Note: 'decision settle' and 'decision reject' are human-only and refused (exit 7).",
	].join("\n"),
	workflow: [
		"pi-factory workflow <action> [options]",
		"",
		"Actions:",
		"  list [--rev <rev>]",
		"    List available project workflows and recorded flow IDs.",
		"  preview <workflowId> [--rev <rev>]",
		"    Show sanitized graph, reachable files, roles, limits, and digest.",
		"  approve <workflowId> [--rev <rev>]",
		"    Interactive human-only approval by exact bundle SHA-256 digest.",
		"    No --yes/--force/--approve flag; refuses non-TTY or nested depth.",
		"  run <workflowId> [--flow <id>] [--rev <rev>] [--input port=file]",
		"      [--expect-bundle <sha>] [--expect-policy <sha>] [--max-concurrency <n>]",
		"  resume <flowId> [--workflow <id>] [--rev <rev>] [--input port=file]",
		"      [--expect-bundle <sha>] [--expect-policy <sha>] [--max-concurrency <n>]",
		"  status [flowId]",
		"    Read-only inspection of effective vs recorded status, liveness,",
		"    retained capacity, teardown, and artifact integrity.",
		"  cancel <flowId> [--reason <operator_cancelled|timeout|upstream_failure|shutdown>]",
		"  reconcile <flowId> --node <k> --attempt <id> --action <a> --note <text>",
		"    Interactive human-only reconciliation (no force release).",
		"    Actions: mark_failed_safe_to_retry | mark_aborted_safe | keep_blocked",
		"",
		"Examples:",
		"  pi-factory workflow list --format json",
		"  pi-factory workflow preview my-wf --rev HEAD",
		"  pi-factory workflow approve my-wf",
		"  pi-factory workflow run my-wf --input \"brief=docs/my brief.md\"",
		"  pi-factory workflow status <flowId>",
		"  pi-factory workflow resume <flowId>",
	].join("\n"),
};

/** Returns concise pure-ASCII help text documenting commands and exit codes. */
export function formatHelpText(topic?: string): string {
	if (topic !== undefined) {
		const normalized = topic.toLowerCase();
		const specific = HELP_TOPICS[normalized];
		if (specific) return specific;
	}
	return HELP_GENERAL;
}
