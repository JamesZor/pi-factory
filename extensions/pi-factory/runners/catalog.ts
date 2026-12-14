/**
 * pi-factory — user-global model catalog sync, synchronous cache, and trusted user config loader.
 *
 * Pure Node stdlib only (no host `@earendil-works/pi-*` or `typebox` imports).
 *
 * Files (overridable via options or env for tests):
 * - Catalog: `~/.pi/agent/factory-catalog.json` (`PI_FACTORY_CATALOG_PATH`)
 * - User config: `~/.pi/agent/factory-runners.json` (`PI_FACTORY_RUNNERS_CONFIG_PATH`)
 *
 * Security invariant:
 * - User config strictly accepts model references (`roles`, `fallbacks`, `modelNotes`).
 * - Unknown executable fields (`binaryPath`, `command`, `shell`, etc.) are rejected/ignored.
 * - Model strings with control characters, whitespace, leading `-`, or `..` are rejected.
 */

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { sanitizeLine } from "../sanitize.ts";
import type {
	Family,
	ModelInfo,
	ModelInfoSource,
	ModelNote,
	ProbeOptions,
	RunnerUserConfig,
	SeatRole,
} from "../types.ts";
import type { RunnerRegistry } from "./registry.ts";

export const DEFAULT_CATALOG_PATH_ENV = "PI_FACTORY_CATALOG_PATH";
export const DEFAULT_RUNNERS_CONFIG_PATH_ENV = "PI_FACTORY_RUNNERS_CONFIG_PATH";

export const CATALOG_SCHEMA_VERSION = 1 as const;

export type CatalogModelStatus = "active" | "missing";

export interface CatalogModelEntry extends ModelInfo {
	status: CatalogModelStatus;
	firstSeenAt: string;
	lastSeenAt: string;
}

export interface ModelCatalog {
	version: 1;
	syncedAt: string;
	models: CatalogModelEntry[];
}

export interface CatalogSyncDiff {
	added: string[];
	removed: string[];
	staleConfiguredModels: string[];
}

export interface CatalogSyncResult {
	catalog: ModelCatalog;
	diff: CatalogSyncDiff;
}

export interface SyncCatalogOptions {
	catalogPath?: string;
	configPath?: string;
	probeOpts?: ProbeOptions;
	now?: () => number;
	env?: NodeJS.ProcessEnv;
}

export interface SaveModelNoteOptions {
	configPath?: string;
	env?: NodeJS.ProcessEnv;
}

const VALID_SEAT_ROLES = new Set<SeatRole>(["recon", "builder", "gate", "reviewer", "council"]);
const VALID_FAMILIES = new Set<Family>(["anthropic", "openai", "google", "unknown"]);
const VALID_SOURCES = new Set<ModelInfoSource>(["discovered", "static", "inferred"]);
const FORBIDDEN_KEYS = new Set<string>(["__proto__", "constructor", "prototype"]);

/**
 * Strict model reference allowlist:
 * - Must begin with an ASCII alphanumeric character (rejects leading `-`, `.`, `/`, whitespace).
 * - Only allows `A-Za-z0-9._:/@+-` (rejects control chars, whitespace, shell metacharacters).
 * - Bounded length (1..256) and never contains `..`.
 */
const MODEL_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,255}$/;
const ROLE_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const MAX_NOTE_CHARS = 500;

const ROLE_ENV_OVERRIDES: ReadonlyArray<{ envVar: string; role: string }> = [
	{ envVar: "PI_FACTORY_BUILDER_MODEL", role: "builder" },
	{ envVar: "PI_FACTORY_CORRECTNESS_MODEL", role: "correctness" },
	{ envVar: "PI_FACTORY_SECURITY_MODEL", role: "security" },
	{ envVar: "PI_FACTORY_REVIEWER_MODEL", role: "reviewer" },
	{ envVar: "PI_FACTORY_COUNCIL_MODELS", role: "council" },
	{ envVar: "PI_FACTORY_COUNCIL_MODEL", role: "council" },
	{ envVar: "PI_FACTORY_RECON_MODEL", role: "recon" },
];

function isPlainRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function compareAscii(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

/** Validate a strict model reference string (rejects control chars, leading `-`, spaces, shell metachars, `..`). */
export function isValidModelRef(value: unknown): value is string {
	if (typeof value !== "string") return false;
	if (!MODEL_REF_RE.test(value)) return false;
	if (value.includes("..")) return false;
	return true;
}

function isValidRoleKey(value: unknown): value is string {
	if (typeof value !== "string") return false;
	if (FORBIDDEN_KEYS.has(value)) return false;
	return ROLE_KEY_RE.test(value);
}

function isValidSeatRole(value: unknown): value is SeatRole {
	return typeof value === "string" && VALID_SEAT_ROLES.has(value as SeatRole);
}

/** Resolve default catalog path (`$PI_FACTORY_CATALOG_PATH` or `~/.pi/agent/factory-catalog.json`). */
export function defaultCatalogPath(env: NodeJS.ProcessEnv = process.env): string {
	const fromEnv = env[DEFAULT_CATALOG_PATH_ENV]?.trim();
	if (fromEnv) return fromEnv;
	return path.join(os.homedir(), ".pi", "agent", "factory-catalog.json");
}

/** Resolve default user runner config path (`$PI_FACTORY_RUNNERS_CONFIG_PATH` or `~/.pi/agent/factory-runners.json`). */
export function defaultRunnersConfigPath(env: NodeJS.ProcessEnv = process.env): string {
	const fromEnv = env[DEFAULT_RUNNERS_CONFIG_PATH_ENV]?.trim();
	if (fromEnv) return fromEnv;
	return path.join(os.homedir(), ".pi", "agent", "factory-runners.json");
}

function writeFileAtomic(filePath: string, data: string): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
	const tmp = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	fs.writeFileSync(tmp, data, { mode: 0o600, flag: "wx" });
	try {
		fs.chmodSync(tmp, 0o600);
		fs.renameSync(tmp, filePath);
	} catch (err) {
		try {
			fs.unlinkSync(tmp);
		} catch {
			// best effort
		}
		throw err;
	}
}

function sanitizeModelRefList(raw: unknown): string[] {
	if (!Array.isArray(raw)) return [];
	const out: string[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		if (!isValidModelRef(item) || seen.has(item)) continue;
		seen.add(item);
		out.push(item);
	}
	return out;
}

function sanitizeModelNote(raw: unknown): ModelNote | undefined {
	if (!isPlainRecord(raw)) return undefined;
	const out: ModelNote = {};

	if (Array.isArray(raw.avoidRoles)) {
		const roles: SeatRole[] = [];
		const seen = new Set<SeatRole>();
		for (const r of raw.avoidRoles) {
			if (isValidSeatRole(r) && !seen.has(r)) {
				seen.add(r);
				roles.push(r);
			}
		}
		if (roles.length > 0) out.avoidRoles = roles;
	}

	if (typeof raw.note === "string") {
		const cleaned = sanitizeLine(raw.note, MAX_NOTE_CHARS);
		if (cleaned) out.note = cleaned;
	}

	if (!out.avoidRoles && !out.note) return undefined;
	return out;
}

function sanitizeUserConfigObject(raw: unknown): RunnerUserConfig {
	if (!isPlainRecord(raw)) return {};
	const cfg: RunnerUserConfig = {};

	// Strictly allowlist only `roles`, `fallbacks`, and `modelNotes`.
	// Unknown executable fields (e.g. `binaryPath`, `command`, `shell`) are ignored.
	if (isPlainRecord(raw.roles)) {
		const roles: Record<string, string[]> = {};
		for (const [roleKey, list] of Object.entries(raw.roles)) {
			if (!isValidRoleKey(roleKey)) continue;
			const clean = sanitizeModelRefList(list);
			if (clean.length > 0) roles[roleKey] = clean;
		}
		if (Object.keys(roles).length > 0) cfg.roles = roles;
	}

	if (isPlainRecord(raw.fallbacks)) {
		const fallbacks: Record<string, string[]> = {};
		for (const [modelKey, list] of Object.entries(raw.fallbacks)) {
			if (FORBIDDEN_KEYS.has(modelKey) || !isValidModelRef(modelKey)) continue;
			const clean = sanitizeModelRefList(list);
			if (clean.length > 0) fallbacks[modelKey] = clean;
		}
		if (Object.keys(fallbacks).length > 0) cfg.fallbacks = fallbacks;
	}

	if (isPlainRecord(raw.modelNotes)) {
		const modelNotes: Record<string, ModelNote> = {};
		for (const [modelKey, noteVal] of Object.entries(raw.modelNotes)) {
			if (FORBIDDEN_KEYS.has(modelKey) || !isValidModelRef(modelKey)) continue;
			const cleanNote = sanitizeModelNote(noteVal);
			if (cleanNote) modelNotes[modelKey] = cleanNote;
		}
		if (Object.keys(modelNotes).length > 0) cfg.modelNotes = modelNotes;
	}

	return cfg;
}

function loadRunnerUserConfigFileOnlySync(filePath: string): RunnerUserConfig {
	try {
		const raw = fs.readFileSync(filePath, "utf8");
		return sanitizeUserConfigObject(JSON.parse(raw));
	} catch {
		return {};
	}
}

function loadRunnerUserConfigForSaveSync(filePath: string): RunnerUserConfig {
	let raw: string;
	try {
		raw = fs.readFileSync(filePath, "utf8");
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | undefined)?.code;
		if (code === "ENOENT") return {};
		throw err;
	}
	const parsed: unknown = JSON.parse(raw);
	if (!isPlainRecord(parsed)) {
		throw new Error(`Existing runner config at ${filePath} is not a JSON object.`);
	}
	return sanitizeUserConfigObject(parsed);
}

function parseEnvModelList(raw: string | undefined): string[] {
	if (!raw) return [];
	const parts = raw.split(",");
	const out: string[] = [];
	const seen = new Set<string>();
	for (const part of parts) {
		const trimmed = part.trim();
		if (!isValidModelRef(trimmed) || seen.has(trimmed)) continue;
		seen.add(trimmed);
		out.push(trimmed);
	}
	return out;
}

/**
 * Synchronously load trusted user-global runner config (`~/.pi/agent/factory-runners.json`)
 * merged with optional environment overrides (`PI_FACTORY_BUILDER_MODEL`,
 * `PI_FACTORY_CORRECTNESS_MODEL`, `PI_FACTORY_SECURITY_MODEL`, etc.).
 *
 * Security invariant: strictly validates model refs only; ignores unknown executable fields
 * (`binaryPath`, `command`, `shell`, etc.) and rejects model strings with control characters
 * or leading `-`. Fail-open to `{}` on missing or corrupt files (never throws).
 */
export function loadRunnerUserConfigSync(
	configPath?: string,
	env: NodeJS.ProcessEnv = process.env,
): RunnerUserConfig {
	const resolvedPath = configPath || defaultRunnersConfigPath(env);
	const cfg = loadRunnerUserConfigFileOnlySync(resolvedPath);

	for (const { envVar, role } of ROLE_ENV_OVERRIDES) {
		const raw = env[envVar];
		if (raw === undefined) continue;
		const models = parseEnvModelList(raw);
		if (models.length === 0) continue;
		if (!cfg.roles) cfg.roles = {};
		cfg.roles[role] = models;
	}

	return cfg;
}

/**
 * Atomically update `modelNotes[model]` in `~/.pi/agent/factory-runners.json`.
 * Passing `null` removes the note for `model`.
 * Rejects invalid model references (control chars, leading `-`, etc.).
 */
export function saveModelNote(
	model: string,
	note: ModelNote | null,
	opts: SaveModelNoteOptions = {},
): RunnerUserConfig {
	if (!isValidModelRef(model)) {
		throw new Error(`Invalid model reference for saveModelNote: ${JSON.stringify(model)}`);
	}
	const resolvedPath = opts.configPath || defaultRunnersConfigPath(opts.env);
	const cfg = loadRunnerUserConfigForSaveSync(resolvedPath);

	if (note === null) {
		if (cfg.modelNotes && Object.prototype.hasOwnProperty.call(cfg.modelNotes, model)) {
			delete cfg.modelNotes[model];
			if (Object.keys(cfg.modelNotes).length === 0) {
				delete cfg.modelNotes;
			}
		}
	} else {
		const cleanNote = sanitizeModelNote(note);
		if (!cleanNote) {
			if (cfg.modelNotes && Object.prototype.hasOwnProperty.call(cfg.modelNotes, model)) {
				delete cfg.modelNotes[model];
				if (Object.keys(cfg.modelNotes).length === 0) {
					delete cfg.modelNotes;
				}
			}
		} else {
			if (!cfg.modelNotes) cfg.modelNotes = {};
			cfg.modelNotes[model] = cleanNote;
		}
	}

	writeFileAtomic(resolvedPath, `${JSON.stringify(cfg, null, 2)}\n`);
	return cfg;
}

function normalizeCatalogEntry(raw: unknown): CatalogModelEntry | undefined {
	if (!isPlainRecord(raw)) return undefined;
	if (typeof raw.id !== "string" || !raw.id) return undefined;
	if (typeof raw.runnerId !== "string" || !raw.runnerId) return undefined;
	if (typeof raw.providerKey !== "string" || !raw.providerKey) return undefined;
	if (typeof raw.firstSeenAt !== "string" || !raw.firstSeenAt || !Number.isFinite(Date.parse(raw.firstSeenAt))) return undefined;
	if (typeof raw.lastSeenAt !== "string" || !raw.lastSeenAt || !Number.isFinite(Date.parse(raw.lastSeenAt))) return undefined;
	if (raw.status !== "active" && raw.status !== "missing") return undefined;
	if (typeof raw.family !== "string" || !VALID_FAMILIES.has(raw.family as Family)) return undefined;
	if (typeof raw.source !== "string" || !VALID_SOURCES.has(raw.source as ModelInfoSource)) return undefined;

	const entry: CatalogModelEntry = {
		id: raw.id,
		runnerId: raw.runnerId,
		family: raw.family as Family,
		providerKey: raw.providerKey,
		source: raw.source as ModelInfoSource,
		status: raw.status,
		firstSeenAt: raw.firstSeenAt,
		lastSeenAt: raw.lastSeenAt,
	};

	if (raw.displayName !== undefined) {
		if (typeof raw.displayName !== "string") return undefined;
		entry.displayName = raw.displayName;
	}
	if (raw.contextWindow !== undefined) {
		if (typeof raw.contextWindow !== "number" || !Number.isFinite(raw.contextWindow) || raw.contextWindow < 0) return undefined;
		entry.contextWindow = raw.contextWindow;
	}
	if (raw.maxOutputTokens !== undefined) {
		if (typeof raw.maxOutputTokens !== "number" || !Number.isFinite(raw.maxOutputTokens) || raw.maxOutputTokens < 0) return undefined;
		entry.maxOutputTokens = raw.maxOutputTokens;
	}
	if (raw.thinking !== undefined) {
		if (typeof raw.thinking !== "boolean") return undefined;
		entry.thinking = raw.thinking;
	}
	if (raw.images !== undefined) {
		if (typeof raw.images !== "boolean") return undefined;
		entry.images = raw.images;
	}
	if (raw.pinnedModel !== undefined) {
		if (typeof raw.pinnedModel !== "string") return undefined;
		entry.pinnedModel = raw.pinnedModel;
	}

	return entry;
}

/**
 * Synchronous, `<5ms` read of the cached model catalog (`~/.pi/agent/factory-catalog.json`).
 * Fail-open: returns `undefined` on missing or corrupt files (including any schema-invalid entry); never throws.
 */
export function loadCachedCatalogSync(
	catalogPath?: string,
	env: NodeJS.ProcessEnv = process.env,
): ModelCatalog | undefined {
	const resolvedPath = catalogPath || defaultCatalogPath(env);
	try {
		const raw = fs.readFileSync(resolvedPath, "utf8");
		const parsed: unknown = JSON.parse(raw);
		if (!isPlainRecord(parsed)) return undefined;
		if (parsed.version !== CATALOG_SCHEMA_VERSION) return undefined;
		if (typeof parsed.syncedAt !== "string" || !parsed.syncedAt || !Number.isFinite(Date.parse(parsed.syncedAt))) return undefined;
		if (!Array.isArray(parsed.models)) return undefined;

		const models: CatalogModelEntry[] = [];
		for (const item of parsed.models) {
			const entry = normalizeCatalogEntry(item);
			if (!entry) return undefined;
			models.push(entry);
		}
		return {
			version: CATALOG_SCHEMA_VERSION,
			syncedAt: parsed.syncedAt,
			models,
		};
	} catch {
		return undefined;
	}
}

function buildActiveEntry(model: ModelInfo, firstSeenAt: string, lastSeenAt: string): CatalogModelEntry {
	const entry: CatalogModelEntry = {
		id: model.id,
		runnerId: model.runnerId,
		family: VALID_FAMILIES.has(model.family) ? model.family : "unknown",
		providerKey: model.providerKey,
		source: VALID_SOURCES.has(model.source) ? model.source : "inferred",
		status: "active",
		firstSeenAt,
		lastSeenAt,
	};
	if (model.displayName !== undefined) entry.displayName = model.displayName;
	if (model.contextWindow !== undefined && Number.isFinite(model.contextWindow)) entry.contextWindow = model.contextWindow;
	if (model.maxOutputTokens !== undefined && Number.isFinite(model.maxOutputTokens)) entry.maxOutputTokens = model.maxOutputTokens;
	if (model.thinking !== undefined) entry.thinking = model.thinking;
	if (model.images !== undefined) entry.images = model.images;
	if (model.pinnedModel !== undefined) entry.pinnedModel = model.pinnedModel;
	return entry;
}

function collectConfiguredModels(cfg: RunnerUserConfig): string[] {
	const refs = new Set<string>();
	if (cfg.roles) {
		for (const list of Object.values(cfg.roles)) {
			for (const m of list) refs.add(m);
		}
	}
	if (cfg.fallbacks) {
		for (const [key, list] of Object.entries(cfg.fallbacks)) {
			refs.add(key);
			for (const m of list) refs.add(m);
		}
	}
	return Array.from(refs).sort(compareAscii);
}

function throwIfAborted(signal: AbortSignal | undefined): void {
	if (!signal?.aborted) return;
	const reason = signal.reason;
	if (reason instanceof Error) throw reason;
	const err = new Error(typeof reason === "string" && reason ? reason : "Catalog sync aborted");
	err.name = "AbortError";
	throw err;
}

/**
 * Query `registry.listAllModels({ forceRefresh: true, ... })`, merge with any prior catalog
 * (marking previously active models absent from discovery as `status: "missing"` without losing
 * history, and reactivating them if they reappear), write atomically (0o600, dir 0o700), and
 * compute `{ added, removed, staleConfiguredModels }` against trusted user config.
 *
 * If `opts.probeOpts?.signal` is aborted before or during discovery, throws without modifying
 * the existing on-disk catalog.
 */
export async function syncCatalog(
	registry: RunnerRegistry,
	opts: SyncCatalogOptions = {},
): Promise<CatalogSyncResult> {
	throwIfAborted(opts.probeOpts?.signal);

	const env = opts.env ?? process.env;
	const catalogPath = opts.catalogPath || defaultCatalogPath(env);
	const configPath = opts.configPath || defaultRunnersConfigPath(env);
	const nowMs = (opts.now ?? Date.now)();
	const nowIso = new Date(nowMs).toISOString();

	const prior = loadCachedCatalogSync(catalogPath, env);
	const priorMap = new Map<string, CatalogModelEntry>();
	if (prior) {
		for (const entry of prior.models) {
			priorMap.set(entry.id, entry);
		}
	}

	const discovered = await registry.listAllModels({ ...opts.probeOpts, forceRefresh: true });
	throwIfAborted(opts.probeOpts?.signal);
	const discoveredMap = new Map<string, ModelInfo>();
	for (const m of discovered) {
		if (!m || typeof m.id !== "string" || !m.id.trim()) continue;
		if (!discoveredMap.has(m.id)) {
			discoveredMap.set(m.id, m);
		}
	}

	const added: string[] = [];
	const removed: string[] = [];
	const merged: CatalogModelEntry[] = [];
	const activeIds = new Set<string>();

	for (const [id, model] of discoveredMap.entries()) {
		const prev = priorMap.get(id);
		if (!prev) {
			added.push(id);
			merged.push(buildActiveEntry(model, nowIso, nowIso));
		} else {
			if (prev.status === "missing") {
				added.push(id);
			}
			merged.push(buildActiveEntry(model, prev.firstSeenAt, nowIso));
		}
		activeIds.add(id);
	}

	for (const [id, prev] of priorMap.entries()) {
		if (discoveredMap.has(id)) continue;
		if (prev.status === "active") {
			removed.push(id);
		}
		merged.push({
			...prev,
			status: "missing",
		});
	}

	merged.sort((a, b) => compareAscii(a.id, b.id));
	added.sort(compareAscii);
	removed.sort(compareAscii);

	const userCfg = loadRunnerUserConfigSync(configPath, env);
	const staleConfiguredModels = collectConfiguredModels(userCfg).filter((ref) => !activeIds.has(ref));

	const catalog: ModelCatalog = {
		version: CATALOG_SCHEMA_VERSION,
		syncedAt: nowIso,
		models: merged,
	};

	writeFileAtomic(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`);

	return {
		catalog,
		diff: {
			added,
			removed,
			staleConfiguredModels,
		},
	};
}
