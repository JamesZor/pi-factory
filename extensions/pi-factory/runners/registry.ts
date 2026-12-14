/**
 * pi-factory — RunnerRegistry: strict runner registration, unambiguous dispatch,
 * provider-scoped quota cooldown tracking, and bounded parallel fail-open probing.
 *
 * Pure Node stdlib only (no host `@earendil-works/pi-*` or `typebox` imports).
 */

import type {
	AgentRunner,
	ModelInfo,
	ProbeOptions,
	ProviderQuotaStatus,
	QuotaReport,
	RegisteredRunner,
	RunOptions,
	RunnerResult,
} from "../types.ts";

export const RESERVED_NAMESPACES = ["cli:", "api:", "local:"] as const;
export type ReservedNamespace = (typeof RESERVED_NAMESPACES)[number];

export const DEFAULT_RUNNER_ID = "pi";
export const DEFAULT_PROBE_TTL_MS = 60_000;
export const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
export const DEFAULT_PROBE_CONCURRENCY = 4;
export const DEFAULT_COOLDOWN_TTL_MS = 5 * 60_000;
export const MAX_DIAGNOSTIC_CHARS = 300;
const MAX_RESET_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export type RunnerRegistryErrorCode = "DUPLICATE_RUNNER" | "AMBIGUOUS_MODEL" | "UNCLAIMED_NAMESPACE" | "NO_RUNNER";

export class RunnerRegistryError extends Error {
	readonly code: RunnerRegistryErrorCode;
	constructor(code: RunnerRegistryErrorCode, message: string) {
		super(message);
		this.name = "RunnerRegistryError";
		this.code = code;
	}
}

export interface RunnerRegistryOptions {
	/** Default runner ID used when `model` is omitted (default `"pi"`). */
	defaultRunnerId?: string;
	/** Cache TTL in ms for `probeAll()` and `listAllModels()` (default 60_000). */
	cacheTtlMs?: number;
	/** Default per-runner timeout in ms when `opts.timeoutMs` is omitted (default 5_000). */
	defaultProbeTimeoutMs?: number;
	/** Maximum concurrent runner probes in `probeAll()` / `listAllModels()` (default 4). */
	maxProbeConcurrency?: number;
	/** Fallback cooldown duration in ms when `quota_paused` carries no parseable reset time (default 300_000). */
	defaultCooldownMs?: number;
	/** Injectable clock for deterministic tests (default `() => Date.now()`). */
	now?: () => number;
}

export interface CooldownRecord {
	key: string;
	runnerId: string;
	providerKey?: string;
	untilMs: number;
	untilIso: string;
	detail?: string;
}

interface CacheEntry<T> {
	value: T;
	expiresAt: number;
}

const ANSI_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const CONTROL_AND_WS_RE = /[\x00-\x1f\x7f\s]+/g;
const SECRET_AUTH_SCHEME_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const SECRET_SK_RE = /\bsk-[A-Za-z0-9_-]{8,}/g;
const SECRET_AIZA_RE = /\bAIza[0-9A-Za-z_-]{20,}/g;
const SECRET_GH_RE = /\bgh[pousr]_[A-Za-z0-9_]{16,}/g;
const SECRET_JWT_RE = /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g;
const SECRET_KEY_PREFIX_RE =
	/(?:(?:\\?["'])[a-z0-9_-]*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|token|secret|password|passwd|credential|authorization)(?:\\?["'])|\b[a-z0-9_-]*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|token|secret|password|passwd|credential|authorization))\s*[:=]\s*/gi;
const SECRET_KV_RE =
	/\b([a-z0-9_-]*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|token|secret|password|passwd|credential)\s*[:=]\s*)([^\s,;'"`&}\]]{4,})/gi;

const ISO_TIMESTAMP_RE = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))\b/g;
const RETRY_AFTER_PREFIX_RE = /\bretry[- ]after[ \t]*[:=]?[ \t]*/gi;
const RELATIVE_RESET_PREFIX_RE = /\b(?:resets?|try again|wait|available|cooldown)\b[^.\n]{0,40}?\bin[ \t]+/gi;
const DURATION_PART_RE = /^(\d+)[ \t]*([a-zA-Z]+(?:(?=\d+[a-zA-Z])|[\w/-]*))/;
const DURATION_SEP_RE = /^(?:[ \t]*,[ \t]*(?:and[ \t]+)?|[ \t]+and[ \t]+|[ \t]+|(?=\d))/i;
const BARE_SECONDS_RE = /^(\d+)(?![\w/-])/;
const DURATION_UNIT_MS: Record<string, number> = {
	ms: 1,
	msec: 1,
	msecs: 1,
	millisecond: 1,
	milliseconds: 1,
	s: 1_000,
	sec: 1_000,
	secs: 1_000,
	second: 1_000,
	seconds: 1_000,
	m: 60_000,
	min: 60_000,
	mins: 60_000,
	minute: 60_000,
	minutes: 60_000,
	h: 3_600_000,
	hr: 3_600_000,
	hrs: 3_600_000,
	hour: 3_600_000,
	hours: 3_600_000,
	d: 86_400_000,
	day: 86_400_000,
	days: 86_400_000,
};
const MIN_DIAGNOSTIC_PRETRUNCATE_CHARS = 8192;
const DIAGNOSTIC_PRETRUNCATE_MULTIPLIER = 16;
const TRAILING_AUTH_SCHEME_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+$/i;
const TRAILING_SK_RE = /\bsk-[A-Za-z0-9_-]*$/;
const TRAILING_AIZA_RE = /\bAIza[0-9A-Za-z_-]*$/;
const TRAILING_GH_RE = /\bgh[pousr]_[A-Za-z0-9_]*$/;
const TRAILING_JWT_RE = /\beyJ[A-Za-z0-9_.-]*$/;
const TRAILING_KV_RE =
	/\b([a-z0-9_-]*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|token|secret|password|passwd|credential)\s*[:=]\s*)([^\s,;'"`&}\]]+)$/i;

/** Returns the reserved namespace prefix (`cli:`, `api:`, `local:`) if `model` uses one. */
export function reservedNamespaceOf(model: string): ReservedNamespace | undefined {
	const lower = model.trim().toLowerCase();
	for (const ns of RESERVED_NAMESPACES) {
		if (lower.startsWith(ns)) return ns;
	}
	return undefined;
}

function safeErrorText(input: unknown): string {
	if (input === null || input === undefined) return "";
	if (typeof input === "string") return input;
	if (typeof input === "number" || typeof input === "boolean" || typeof input === "bigint") return String(input);
	if (typeof input === "symbol") return input.toString();
	try {
		if (input instanceof Error) {
			const msg = typeof input.message === "string" ? input.message : "";
			const name = typeof input.name === "string" ? input.name : "Error";
			return msg || name;
		}
	} catch {
		// Fall through to generic conversion.
	}
	try {
		return String(input);
	} catch {
		try {
			return JSON.stringify(input) ?? "[unserializable error]";
		} catch {
			return "[unserializable error]";
		}
	}
}

function countPrecedingBackslashes(text: string, idx: number, start: number): number {
	let n = 0;
	for (let i = idx - 1; i >= start && text[i] === "\\"; i--) n++;
	return n;
}

/**
 * Redact quoted values (single, double, or backslash-escaped quotes) following sensitive keys.
 * Properly matches the opening delimiter and consumes escaped quotes/backslashes so embedded
 * quotes (e.g. `{"password":"ab'SECRET"}`, `{"password":"ab\"SECRET"}`, escaped JSON) never leak.
 */
function redactQuotedSecrets(text: string): string {
	SECRET_KEY_PREFIX_RE.lastIndex = 0;
	let out = "";
	let cursor = 0;
	let match: RegExpExecArray | null;

	while ((match = SECRET_KEY_PREFIX_RE.exec(text)) !== null) {
		const valStart = match.index + match[0].length;
		if (valStart >= text.length) break;

		let escapedDelim = false;
		let quoteChar = "";
		let delimLen = 0;

		if (text[valStart] === '"' || text[valStart] === "'") {
			quoteChar = text[valStart];
			delimLen = 1;
		} else if (text[valStart] === "\\" && (text[valStart + 1] === '"' || text[valStart + 1] === "'")) {
			escapedDelim = true;
			quoteChar = text[valStart + 1];
			delimLen = 2;
		} else {
			continue;
		}

		const contentStart = valStart + delimLen;
		let closeStart = -1;
		let closeEnd = -1;

		for (let i = contentStart; i < text.length; i++) {
			const ch = text[i];
			if (ch === "\r" || ch === "\n") break;
			if (ch !== quoteChar) continue;

			const bs = countPrecedingBackslashes(text, i, contentStart);
			if (!escapedDelim && bs % 2 === 0) {
				closeStart = i;
				closeEnd = i + 1;
				break;
			}
			if (escapedDelim && bs % 4 === 1) {
				closeStart = i - 1;
				closeEnd = i + 1;
				break;
			}
		}

		const openDelim = text.slice(valStart, contentStart);
		if (closeStart >= 0) {
			const content = text.slice(contentStart, closeStart);
			if (content.length === 0) {
				SECRET_KEY_PREFIX_RE.lastIndex = closeEnd;
				continue;
			}
			const closeDelim = text.slice(closeStart, closeEnd);
			out += text.slice(cursor, valStart) + openDelim + "[REDACTED]" + closeDelim;
			cursor = closeEnd;
			SECRET_KEY_PREFIX_RE.lastIndex = closeEnd;
		} else {
			// Truncated quoted secret (no closing delimiter on this line) — redact to end of line/string.
			let lineEnd = text.length;
			for (let i = contentStart; i < text.length; i++) {
				if (text[i] === "\r" || text[i] === "\n") {
					lineEnd = i;
					break;
				}
			}
			out += text.slice(cursor, valStart) + openDelim + "[REDACTED]";
			cursor = lineEnd;
			SECRET_KEY_PREFIX_RE.lastIndex = lineEnd;
		}
	}

	return cursor === 0 ? text : out + text.slice(cursor);
}

/** Sanitize and bound a diagnostic string (exception-safe, strips ANSI/control chars, redacts credentials, caps length). */
export function sanitizeDiagnostic(input: unknown, maxChars: number = MAX_DIAGNOSTIC_CHARS): string {
	const raw = safeErrorText(input);
	const effectiveMax = Number.isFinite(maxChars) ? Math.max(1, Math.floor(maxChars)) : MAX_DIAGNOSTIC_CHARS;
	const preLimit = Math.max(MIN_DIAGNOSTIC_PRETRUNCATE_CHARS, effectiveMax * DIAGNOSTIC_PRETRUNCATE_MULTIPLIER);
	const wasTruncated = raw.length > preLimit;
	const bounded = wasTruncated ? raw.slice(0, preLimit) : raw;

	let redacted = redactQuotedSecrets(
		bounded
			.replace(ANSI_RE, " ")
			.replace(SECRET_AUTH_SCHEME_RE, "$1 [REDACTED]")
			.replace(SECRET_JWT_RE, "[REDACTED_JWT]")
			.replace(SECRET_SK_RE, "sk-[REDACTED]")
			.replace(SECRET_AIZA_RE, "AIza[REDACTED]")
			.replace(SECRET_GH_RE, "gh_[REDACTED]"),
	).replace(SECRET_KV_RE, "$1[REDACTED]");

	if (wasTruncated) {
		// Prevent a secret split across the pre-truncation cut boundary from leaking a short prefix.
		redacted = redacted
			.replace(TRAILING_AUTH_SCHEME_RE, "$1 [REDACTED]")
			.replace(TRAILING_JWT_RE, "[REDACTED_JWT]")
			.replace(TRAILING_SK_RE, "sk-[REDACTED]")
			.replace(TRAILING_AIZA_RE, "AIza[REDACTED]")
			.replace(TRAILING_GH_RE, "gh_[REDACTED]")
			.replace(TRAILING_KV_RE, "$1[REDACTED]");
	}

	const cleaned = redacted.replace(CONTROL_AND_WS_RE, " ").trim();
	if (cleaned.length <= effectiveMax) return cleaned;
	return `${cleaned.slice(0, Math.max(1, effectiveMax - 1))}…`;
}

function parseDurationMs(slice: string, allowBareSeconds: boolean): number | undefined {
	let pos = 0;
	let totalMs = 0;
	let parts = 0;

	while (pos < slice.length) {
		const rest = slice.slice(pos);
		const m = DURATION_PART_RE.exec(rest);
		if (!m) break;
		const unitMs = DURATION_UNIT_MS[m[2].toLowerCase()];
		if (unitMs === undefined) {
			return undefined;
		}
		const amount = Number(m[1]);
		if (!Number.isFinite(amount)) return undefined;
		totalMs += amount * unitMs;
		parts++;
		pos += m[0].length;

		const sep = DURATION_SEP_RE.exec(slice.slice(pos));
		if (!sep) break;
		pos += sep[0].length;
		// Reject any bare or malformed numeric continuation (e.g. "1h 30", "1h, 30", "1h, 30_sec")
		// consistently across all recognized duration separators.
		const nextRest = slice.slice(pos);
		if (!DURATION_PART_RE.test(nextRest) && /^\d/.test(nextRest)) {
			return undefined;
		}
	}

	if (parts > 0) {
		return Number.isFinite(totalMs) && totalMs > 0 && totalMs <= MAX_RESET_WINDOW_MS ? totalMs : undefined;
	}

	if (allowBareSeconds) {
		const bare = BARE_SECONDS_RE.exec(slice);
		if (bare) {
			const amount = Number(bare[1]);
			const delta = amount * 1_000;
			if (Number.isFinite(delta) && delta > 0 && delta <= MAX_RESET_WINDOW_MS) return delta;
		}
	}

	return undefined;
}

/** Extract a future quota reset timestamp (epoch ms) from an error/stderr string, if parseable. */
export function parseResetTimeMs(text: string | undefined, nowMs: number): number | undefined {
	if (!text) return undefined;

	let earliestIso: number | undefined;
	for (const isoMatch of text.matchAll(ISO_TIMESTAMP_RE)) {
		const parsed = Date.parse(isoMatch[1]);
		if (Number.isFinite(parsed) && parsed > nowMs && parsed - nowMs <= MAX_RESET_WINDOW_MS) {
			earliestIso = earliestIso === undefined ? parsed : Math.min(earliestIso, parsed);
		}
	}
	if (earliestIso !== undefined) return earliestIso;

	for (const retryMatch of text.matchAll(RETRY_AFTER_PREFIX_RE)) {
		const start = (retryMatch.index ?? 0) + retryMatch[0].length;
		const delta = parseDurationMs(text.slice(start), true);
		if (delta !== undefined) return nowMs + delta;
	}

	for (const relMatch of text.matchAll(RELATIVE_RESET_PREFIX_RE)) {
		const start = (relMatch.index ?? 0) + relMatch[0].length;
		const delta = parseDurationMs(text.slice(start), false);
		if (delta !== undefined) return nowMs + delta;
	}

	return undefined;
}

function safeDescribe(runner: RegisteredRunner, model: string | undefined): ModelInfo | undefined {
	try {
		return runner.describe(model ?? "");
	} catch {
		return undefined;
	}
}

/**
 * Compute the provider-scoped cooldown key for a `(runner, model)` pair.
 * Examples:
 * - `pi-rpc` + `"cpro/claude-opus-5-5"` -> `"pi-rpc:cpro"`
 * - `pi` + `"openai-codex/gpt-6.2-sol"` -> `"pi:openai-codex"`
 * - `cli:agy` + `"cli:agy/gemini-4-neon"` -> `"cli:agy:google"`
 * - `cli:claude` + `"cli:claude/sonnet"` -> `"cli:claude"`
 */
export function cooldownKeyFor(runner: RegisteredRunner, model?: string): string {
	const runnerId = runner.id;
	const runnerLower = runnerId.toLowerCase();
	const trimmedModel = model?.trim() ?? "";
	const info = safeDescribe(runner, trimmedModel);
	const pk = info?.providerKey?.trim().toLowerCase() ?? "";

	if (pk && pk.startsWith(`${runnerLower}:`)) {
		const sub = pk.slice(runnerLower.length + 1);
		if (sub) return `${runnerId}:${sub}`;
	}

	if (runnerLower === "cli:claude") {
		return runnerId;
	}

	if (runnerLower === "cli:agy") {
		if (pk && pk !== runnerLower) return `${runnerId}:${pk}`;
		if (info?.family && info.family !== "unknown") return `${runnerId}:${info.family}`;
		const slash = trimmedModel.indexOf("/");
		if (slash >= 0) {
			const slug = trimmedModel.slice(slash + 1).trim().toLowerCase();
			if (slug) return `${runnerId}:${slug}`;
		}
		return runnerId;
	}

	if (pk && pk !== runnerLower) {
		return `${runnerId}:${pk}`;
	}
	if (pk === runnerLower) {
		return runnerId;
	}

	if (trimmedModel && !reservedNamespaceOf(trimmedModel)) {
		const slash = trimmedModel.indexOf("/");
		if (slash > 0) {
			return `${runnerId}:${trimmedModel.slice(0, slash).toLowerCase()}`;
		}
	}

	return runnerId;
}

/**
 * Determine the canonical `QuotaReport.providers` key for a `(runner, model)` cooldown.
 * Preserves canonical `ModelInfo.providerKey` (e.g. `"cli:agy:google"` or `"cpro"`) instead of
 * stripping runner prefixes, and returns `undefined` for whole-runner cooldowns (e.g. `"cli:claude"`).
 */
function canonicalProviderKeyFor(runner: RegisteredRunner, model: string | undefined, cooldownKey: string): string | undefined {
	if (cooldownKey === runner.id) return undefined;
	const runnerLower = runner.id.toLowerCase();
	const info = safeDescribe(runner, model?.trim() ?? "");
	const pk = info?.providerKey?.trim() ?? "";

	if (pk && pk.toLowerCase() !== runnerLower) {
		return pk;
	}
	if (runnerLower === "cli:agy" && cooldownKey.startsWith(`${runner.id}:`)) {
		return cooldownKey;
	}
	if (cooldownKey.startsWith(`${runner.id}:`)) {
		return cooldownKey.slice(runner.id.length + 1);
	}
	return undefined;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function normalizeQuotaReport(raw: unknown, fallbackRunnerId: string, nowMs: number): QuotaReport {
	if (!isPlainRecord(raw)) {
		throw new Error("Malformed quota report: expected object");
	}
	const runnerId = typeof raw.runnerId === "string" && raw.runnerId ? raw.runnerId : fallbackRunnerId;
	const supported = typeof raw.supported === "boolean" ? raw.supported : false;
	const authStatus =
		raw.authStatus === "ready" ||
		raw.authStatus === "expiring_soon" ||
		raw.authStatus === "not_ready" ||
		raw.authStatus === "invalid" ||
		raw.authStatus === "unknown"
			? raw.authStatus
			: "unknown";

	if (raw.windows !== undefined && !Array.isArray(raw.windows)) {
		throw new Error("Malformed quota report: windows must be an array");
	}
	const windows: QuotaReport["windows"] = [];
	for (const w of raw.windows ?? []) {
		if (!isPlainRecord(w)) {
			throw new Error("Malformed quota report: window entry must be an object");
		}
		windows.push({
			id: typeof w.id === "string" ? w.id : "",
			window: typeof w.window === "string" ? w.window : "",
			label: typeof w.label === "string" ? w.label : undefined,
			remainingPct: typeof w.remainingPct === "number" && Number.isFinite(w.remainingPct) ? w.remainingPct : undefined,
			remainingFraction:
				typeof w.remainingFraction === "number" && Number.isFinite(w.remainingFraction) ? w.remainingFraction : undefined,
			resetsAt: typeof w.resetsAt === "string" ? w.resetsAt : undefined,
			status: w.status === "ok" || w.status === "low" || w.status === "exhausted" || w.status === "unknown" ? w.status : "unknown",
			appliesTo: Array.isArray(w.appliesTo) ? w.appliesTo.filter((x): x is string => typeof x === "string") : undefined,
		});
	}

	let providers: Record<string, ProviderQuotaStatus> | undefined;
	if (raw.providers !== undefined) {
		if (!isPlainRecord(raw.providers)) {
			throw new Error("Malformed quota report: providers must be an object");
		}
		providers = {};
		for (const [k, v] of Object.entries(raw.providers)) {
			if (!isPlainRecord(v)) {
				throw new Error(`Malformed quota report: provider "${k}" entry must be an object`);
			}
			providers[k] = {
				authStatus:
					v.authStatus === "ready" ||
					v.authStatus === "expiring_soon" ||
					v.authStatus === "not_ready" ||
					v.authStatus === "invalid" ||
					v.authStatus === "unknown"
						? v.authStatus
						: authStatus,
				cooldownUntil: typeof v.cooldownUntil === "string" ? v.cooldownUntil : undefined,
				resetsAt: typeof v.resetsAt === "string" ? v.resetsAt : undefined,
				detail: typeof v.detail === "string" ? sanitizeDiagnostic(v.detail) : undefined,
			};
		}
	}

	return {
		runnerId,
		supported,
		authStatus,
		windows,
		providers,
		cooldownUntil: typeof raw.cooldownUntil === "string" ? raw.cooldownUntil : undefined,
		checkedAt: typeof raw.checkedAt === "string" && raw.checkedAt ? raw.checkedAt : new Date(nowMs).toISOString(),
		diagnostic: raw.diagnostic !== undefined ? sanitizeDiagnostic(raw.diagnostic) : undefined,
	};
}

function normalizeModelList(raw: unknown): ModelInfo[] {
	if (!Array.isArray(raw)) return [];
	const models: ModelInfo[] = [];
	for (const item of raw) {
		if (!isPlainRecord(item) || typeof item.id !== "string" || !item.id) continue;
		models.push({ ...(item as unknown as ModelInfo) });
	}
	return models;
}

function maxIso(a: string | undefined, b: string | undefined): string | undefined {
	if (!a) return b;
	if (!b) return a;
	const am = Date.parse(a);
	const bm = Date.parse(b);
	if (!Number.isFinite(am)) return b;
	if (!Number.isFinite(bm)) return a;
	return bm >= am ? b : a;
}

async function mapBounded<T, R>(items: readonly T[], concurrency: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
	const results = new Array<R>(items.length);
	if (items.length === 0) return results;
	const limit = Math.min(Math.max(1, Math.floor(concurrency)), items.length);
	let next = 0;
	const workers = Array.from({ length: limit }, async () => {
		while (true) {
			const idx = next++;
			if (idx >= items.length) return;
			results[idx] = await fn(items[idx], idx);
		}
	});
	await Promise.all(workers);
	return results;
}

async function runWithProbeTimeout<T>(fn: (signal: AbortSignal) => Promise<T>, timeoutMs: number, parentSignal?: AbortSignal): Promise<T> {
	if (parentSignal?.aborted) {
		throw new Error("probe aborted");
	}
	const ac = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onParentAbort: (() => void) | undefined;

	const timeoutPromise = new Promise<never>((_resolve, reject) => {
		if (parentSignal) {
			onParentAbort = () => {
				ac.abort();
				reject(new Error("probe aborted"));
			};
			parentSignal.addEventListener("abort", onParentAbort, { once: true });
		}
		if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
			timer = setTimeout(() => {
				ac.abort();
				reject(new Error(`probe timed out after ${timeoutMs}ms`));
			}, timeoutMs);
		}
	});

	let taskPromise: Promise<T>;
	try {
		taskPromise = Promise.resolve().then(() => fn(ac.signal));
	} catch (err) {
		if (timer) clearTimeout(timer);
		if (parentSignal && onParentAbort) parentSignal.removeEventListener("abort", onParentAbort);
		throw err;
	}

	// Prevent unhandled rejections if the timeout/abort wins the race.
	taskPromise.catch(() => {});

	try {
		return await Promise.race([taskPromise, timeoutPromise]);
	} finally {
		if (timer) clearTimeout(timer);
		if (parentSignal && onParentAbort) parentSignal.removeEventListener("abort", onParentAbort);
	}
}

export class RunnerRegistry implements AgentRunner {
	private readonly runners = new Map<string, RegisteredRunner>();
	private readonly cooldowns = new Map<string, CooldownRecord>();
	private readonly quotaCache = new Map<string, CacheEntry<QuotaReport>>();
	private readonly modelsCache = new Map<string, CacheEntry<ModelInfo[]>>();
	private registrationGen = 0;

	private readonly defaultRunnerId: string;
	private readonly cacheTtlMs: number;
	private readonly defaultProbeTimeoutMs: number;
	private readonly maxProbeConcurrency: number;
	private readonly defaultCooldownMs: number;
	private readonly now: () => number;

	constructor(opts: RunnerRegistryOptions = {}) {
		this.defaultRunnerId = opts.defaultRunnerId ?? DEFAULT_RUNNER_ID;
		this.cacheTtlMs = opts.cacheTtlMs ?? DEFAULT_PROBE_TTL_MS;
		this.defaultProbeTimeoutMs = opts.defaultProbeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
		this.maxProbeConcurrency = opts.maxProbeConcurrency ?? DEFAULT_PROBE_CONCURRENCY;
		this.defaultCooldownMs = opts.defaultCooldownMs ?? DEFAULT_COOLDOWN_TTL_MS;
		this.now = opts.now ?? (() => Date.now());
	}

	/** Register a `RegisteredRunner`. Rejects empty or duplicate runner IDs. */
	register(runner: RegisteredRunner): this {
		if (!runner.id || !runner.id.trim()) {
			throw new RunnerRegistryError("DUPLICATE_RUNNER", "Runner id must be a non-empty string.");
		}
		if (this.runners.has(runner.id)) {
			throw new RunnerRegistryError("DUPLICATE_RUNNER", `Runner "${runner.id}" is already registered.`);
		}
		this.runners.set(runner.id, runner);
		this.registrationGen++;
		this.invalidateCachesFor(runner.id);
		return this;
	}

	/** Remove a registered runner by ID. Returns true if it was present. */
	unregister(id: string): boolean {
		const removed = this.runners.delete(id);
		if (removed) {
			this.registrationGen++;
			this.invalidateCachesFor(id);
		}
		return removed;
	}

	get(id: string): RegisteredRunner | undefined {
		return this.runners.get(id);
	}

	list(): RegisteredRunner[] {
		return Array.from(this.runners.values());
	}

	/**
	 * Resolve the single `RegisteredRunner` that owns `model`.
	 * - Omitted/empty `model` routes to `defaultRunnerId` (default `"pi"`).
	 * - Reserved explicit namespaces (`cli:*`, `api:*`, `local:*`) never silently fall back to the default runner.
	 * - Overlapping `canHandle(model)` matches throw `AMBIGUOUS_MODEL`.
	 */
	resolve(model?: string): RegisteredRunner {
		const trimmed = model?.trim() ?? "";
		if (!trimmed) {
			const fallback = this.runners.get(this.defaultRunnerId);
			if (!fallback) {
				throw new RunnerRegistryError(
					"NO_RUNNER",
					`No default runner "${this.defaultRunnerId}" is registered for omitted model.`,
				);
			}
			return fallback;
		}

		const ns = reservedNamespaceOf(trimmed);
		const matches: RegisteredRunner[] = [];
		for (const runner of this.runners.values()) {
			// Prevent a permissive default runner (e.g. "pi") from silently swallowing unclaimed reserved namespaces.
			if (ns && runner.id === this.defaultRunnerId && !runner.id.toLowerCase().startsWith(ns)) {
				continue;
			}
			if (runner.canHandle(trimmed)) {
				matches.push(runner);
			}
		}

		if (matches.length === 1) return matches[0];

		if (matches.length > 1) {
			const ids = matches.map((r) => r.id).join(", ");
			throw new RunnerRegistryError(
				"AMBIGUOUS_MODEL",
				`Model "${trimmed}" matched multiple runners (${ids}); runner ownership must be unambiguous.`,
			);
		}

		if (ns) {
			throw new RunnerRegistryError(
				"UNCLAIMED_NAMESPACE",
				`Model "${trimmed}" uses reserved namespace "${ns}" which is not claimed by any registered runner.`,
			);
		}

		throw new RunnerRegistryError("NO_RUNNER", `No registered runner can handle model "${trimmed}".`);
	}

	/** Synchronous, zero-I/O metadata lookup for `model` via its owning runner. */
	describe(model?: string): ModelInfo {
		const runner = this.resolve(model);
		return runner.describe(model?.trim() ?? "");
	}

	/** Dispatch `run(opts)` to the resolved runner and update provider-scoped cooldown state. */
	async run(opts: RunOptions): Promise<RunnerResult> {
		const trimmed = opts.model?.trim();
		const normalizedModel = trimmed ? trimmed : undefined;
		const runner = this.resolve(normalizedModel);
		const dispatchOpts: RunOptions =
			opts.model === normalizedModel ? opts : { ...opts, model: normalizedModel };
		const result = await runner.run(dispatchOpts);
		const key = cooldownKeyFor(runner, normalizedModel);

		if (result.status === "quota_paused") {
			const nowMs = this.now();
			const combined = [result.error, result.stderrTail, result.text].filter(Boolean).join("\n");
			const parsedUntil = parseResetTimeMs(combined, nowMs);
			const untilMs = parsedUntil ?? nowMs + this.defaultCooldownMs;
			const providerKey = canonicalProviderKeyFor(runner, normalizedModel, key);
			const detail = sanitizeDiagnostic(result.error || result.stderrTail || "quota_paused");
			this.cooldowns.set(key, {
				key,
				runnerId: runner.id,
				providerKey,
				untilMs,
				untilIso: new Date(untilMs).toISOString(),
				detail,
			});
		} else if (result.status === "ok") {
			this.cooldowns.delete(key);
		}

		return result;
	}

	/** Inspect an active (non-expired) cooldown by key. */
	getCooldown(key: string): CooldownRecord | undefined {
		this.pruneExpiredCooldowns(this.now());
		const rec = this.cooldowns.get(key);
		return rec ? { ...rec } : undefined;
	}

	/** List all active (non-expired) cooldown records. */
	getActiveCooldowns(): CooldownRecord[] {
		this.pruneExpiredCooldowns(this.now());
		return Array.from(this.cooldowns.values(), (rec) => ({ ...rec }));
	}

	/** Explicitly clear a cooldown key. */
	clearCooldown(key: string): boolean {
		return this.cooldowns.delete(key);
	}

	/** Probe a single registered runner's quota (cached, fail-open, with active cooldowns merged). */
	async checkQuota(runnerId: string, opts: ProbeOptions = {}): Promise<QuotaReport> {
		const gen = this.registrationGen;
		const runner = this.runners.get(runnerId);
		if (!runner) {
			throw new RunnerRegistryError("NO_RUNNER", `Runner "${runnerId}" is not registered.`);
		}
		return this.probeRunnerQuota(runner, opts, gen);
	}

	/**
	 * Bounded-parallel quota probe across all registered runners.
	 * Uses TTL caching (bypassable via `forceRefresh`), fails open with `authStatus: "unknown"` on
	 * errors/timeouts, never throws when a runner fails, and merges active cooldowns on read.
	 */
	async probeAll(opts: ProbeOptions = {}): Promise<QuotaReport[]> {
		const gen = this.registrationGen;
		const runners = this.list();
		return mapBounded(runners, this.maxProbeConcurrency, (runner) => this.probeRunnerQuota(runner, opts, gen));
	}

	/**
	 * Bounded-parallel model discovery across all registered runners.
	 * Uses TTL caching (bypassable via `forceRefresh`) and fails open (`[]`) for any failing runner.
	 */
	async listAllModels(opts: ProbeOptions = {}): Promise<ModelInfo[]> {
		const gen = this.registrationGen;
		const runners = this.list();
		const perRunner = await mapBounded(runners, this.maxProbeConcurrency, (runner) => this.probeRunnerModels(runner, opts, gen));
		return perRunner.flat();
	}

	private cacheKey(runnerId: string, target?: string): string {
		return `${runnerId}\0${target ?? ""}`;
	}

	private invalidateCachesFor(runnerId: string): void {
		const prefix = `${runnerId}\0`;
		for (const key of this.quotaCache.keys()) {
			if (key.startsWith(prefix)) this.quotaCache.delete(key);
		}
		for (const key of this.modelsCache.keys()) {
			if (key.startsWith(prefix)) this.modelsCache.delete(key);
		}
	}

	private pruneExpiredCooldowns(nowMs: number): void {
		for (const [key, rec] of this.cooldowns.entries()) {
			if (rec.untilMs <= nowMs) this.cooldowns.delete(key);
		}
	}

	private mergeActiveCooldowns(report: QuotaReport, nowMs: number, targetKey?: string): QuotaReport {
		this.pruneExpiredCooldowns(nowMs);
		const matching: CooldownRecord[] = [];
		for (const rec of this.cooldowns.values()) {
			if (rec.runnerId === report.runnerId) matching.push(rec);
		}

		const clonedProviders: Record<string, ProviderQuotaStatus> | undefined = report.providers
			? Object.fromEntries(Object.entries(report.providers).map(([k, v]) => [k, { ...v }]))
			: undefined;

		const merged: QuotaReport = {
			...report,
			windows: report.windows.map((w) => ({ ...w, appliesTo: w.appliesTo ? [...w.appliesTo] : undefined })),
			providers: clonedProviders,
			diagnostic: report.diagnostic !== undefined ? sanitizeDiagnostic(report.diagnostic) : undefined,
		};

		if (matching.length === 0) return merged;

		for (const cd of matching) {
			if (cd.providerKey) {
				if (!merged.providers) merged.providers = {};
				const resolvedKey = Object.prototype.hasOwnProperty.call(merged.providers, cd.providerKey)
					? cd.providerKey
					: Object.prototype.hasOwnProperty.call(merged.providers, cd.key)
						? cd.key
						: cd.providerKey;
				const prev = merged.providers[resolvedKey];
				merged.providers[resolvedKey] = {
					...prev,
					authStatus: prev?.authStatus ?? merged.authStatus,
					cooldownUntil: maxIso(prev?.cooldownUntil, cd.untilIso),
					detail: prev?.detail ?? cd.detail,
				};
				if (targetKey && targetKey === cd.key) {
					merged.cooldownUntil = maxIso(merged.cooldownUntil, cd.untilIso);
				}
			} else {
				merged.cooldownUntil = maxIso(merged.cooldownUntil, cd.untilIso);
				if (merged.providers && Object.prototype.hasOwnProperty.call(merged.providers, cd.key)) {
					const prev = merged.providers[cd.key];
					merged.providers[cd.key] = {
						...prev,
						authStatus: prev?.authStatus ?? merged.authStatus,
						cooldownUntil: maxIso(prev?.cooldownUntil, cd.untilIso),
						detail: prev?.detail ?? cd.detail,
					};
				}
			}
		}

		return merged;
	}

	private async probeRunnerQuota(runner: RegisteredRunner, opts: ProbeOptions, gen: number): Promise<QuotaReport> {
		try {
			const nowMs = this.now();
			const cKey = this.cacheKey(runner.id, opts.target);
			const targetKey = opts.target ? cooldownKeyFor(runner, opts.target) : undefined;

			if (!opts.forceRefresh) {
				const cached = this.quotaCache.get(cKey);
				if (cached && cached.expiresAt > nowMs) {
					return this.mergeActiveCooldowns(cached.value, nowMs, targetKey);
				}
			}

			const timeoutMs = opts.timeoutMs ?? this.defaultProbeTimeoutMs;
			let baseReport: QuotaReport;
			try {
				const raw = await runWithProbeTimeout(
					(signal) => runner.checkQuota({ ...opts, timeoutMs, signal }),
					timeoutMs,
					opts.signal,
				);
				baseReport = normalizeQuotaReport(raw, runner.id, this.now());
			} catch (err) {
				baseReport = {
					runnerId: runner.id,
					supported: false,
					authStatus: "unknown",
					windows: [],
					checkedAt: new Date(this.now()).toISOString(),
					diagnostic: sanitizeDiagnostic(err),
				};
			}

			const postNow = this.now();
			if (!opts.signal?.aborted && this.cacheTtlMs > 0 && this.registrationGen === gen) {
				this.quotaCache.set(cKey, { value: baseReport, expiresAt: postNow + this.cacheTtlMs });
			}
			return this.mergeActiveCooldowns(baseReport, postNow, targetKey);
		} catch (err) {
			return {
				runnerId: runner.id,
				supported: false,
				authStatus: "unknown",
				windows: [],
				checkedAt: new Date(this.now()).toISOString(),
				diagnostic: sanitizeDiagnostic(err),
			};
		}
	}

	private async probeRunnerModels(runner: RegisteredRunner, opts: ProbeOptions, gen: number): Promise<ModelInfo[]> {
		try {
			const nowMs = this.now();
			const cKey = this.cacheKey(runner.id, opts.target);

			if (!opts.forceRefresh) {
				const cached = this.modelsCache.get(cKey);
				if (cached && cached.expiresAt > nowMs) {
					return cached.value.map((m) => ({ ...m }));
				}
			}

			const timeoutMs = opts.timeoutMs ?? this.defaultProbeTimeoutMs;
			let models: ModelInfo[];
			try {
				const raw = await runWithProbeTimeout(
					(signal) => runner.listModels({ ...opts, timeoutMs, signal }),
					timeoutMs,
					opts.signal,
				);
				models = normalizeModelList(raw);
			} catch {
				models = [];
			}

			const postNow = this.now();
			if (!opts.signal?.aborted && this.cacheTtlMs > 0 && this.registrationGen === gen) {
				this.modelsCache.set(cKey, { value: models, expiresAt: postNow + this.cacheTtlMs });
			}
			return models.map((m) => ({ ...m }));
		} catch {
			return [];
		}
	}
}
