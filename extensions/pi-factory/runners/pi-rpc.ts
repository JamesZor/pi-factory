/**
 * pi-factory — PiRpcRunner: one headless `pi --mode rpc` child per agent prompt.
 *
 * Deliberately does NOT use pi-coding-agent's `RpcClient` (it hardcodes `dist/cli.js` and pipes child
 * stderr to `process.stderr`, which corrupts the parent TUI). Instead:
 *  - stdout is split strictly on LF (optional CR stripped) with a streaming UTF-8 TextDecoder
 *    (never `node:readline`: U+2028/U+2029 are legal inside JSON strings);
 *  - child stderr goes to `stderrLogPath` plus a bounded 8 KB in-memory tail, never to the parent;
 *  - blocking `extension_ui_request` dialogs are auto-cancelled so headless runs never deadlock;
 *  - 429 / rate-limit / quota / expired-auth failures classify as `quota_paused` (session preserved,
 *    never a silent model downgrade);
 *  - wall-clock, idle-event and AbortSignal limits; shutdown = end stdin → 1500ms → SIGTERM → 1000ms → SIGKILL.
 */

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type {
	AuthStatus,
	Family,
	ModelInfo,
	ProbeOptions,
	ProviderQuotaStatus,
	QuotaReport,
	RegisteredRunner,
	RunOptions,
	RunnerResult,
	RunnerStatus,
	RunnerTelemetry,
} from "../types.ts";
import { DEFAULT_PROBE_TIMEOUT_MS, reservedNamespaceOf, sanitizeDiagnostic } from "./registry.ts";

export const STDERR_TAIL_BYTES = 8 * 1024;
const MAX_PROBE_STDOUT_BYTES = 4 * 1024 * 1024;
const PROBE_KILL_GRACE_MS = 250;
const PROBE_CONCURRENCY = 4;
/** Default Pi providers probed by `checkQuota()` when neither `opts.target` nor `PiRpcRunnerOptions.providers` is set. */
export const DEFAULT_PI_PROVIDERS = ["cpro", "openai-codex", "google-ai-ultra"] as const;
const THINKING_SUFFIXES = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const ANSI_ESCAPE_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
/** Every headless child: no extension discovery (so pi-factory/host extensions never load recursively). */
export const HEADLESS_ARGS = ["--no-extensions"];
/** Default thinking effort for headless builders (`medium` avoids 2–5m/turn over-deliberation on scouting). */
export const DEFAULT_BUILDER_THINKING = "medium";
/** Default thinking effort for headless read-only verifiers/council when `defaultThinking` is enabled. */
export const DEFAULT_THINKING = "high";
/** Read-only reviewer tool allowlist (combined with HEADLESS_ARGS). */
export const READ_ONLY_ARGS = ["--tools", "read,grep,find,ls,bash", "--exclude-tools", "edit,write"];
const BLOCKING_UI_METHODS = new Set(["select", "confirm", "input", "editor"]);

const QUOTA_RE =
	/\b429\b|too many requests|rate[ _-]?limit|quota|usage limit|insufficient_quota|resource[ _-]?exhausted|(?:oauth|token|credential|session|login)s?\b[^\n]{0,40}\b(?:expired|revoked|invalid)|\bexpired\b[^\n]{0,40}\b(?:oauth|token|credential)|re-?authenticate|please (?:log ?in|login)|\b401\b|unauthori[sz]ed/i;

export function isQuotaError(message: string | undefined | null): boolean {
	return !!message && QUOTA_RE.test(message);
}

/**
 * Environment for a worker process. Runs started inside Pi have no `PI_FACTORY_DEPTH`, so it is set here;
 * without it a worker could start its own factory runs. A depth set by the CLI or a v2 workflow is kept.
 */
export function workerEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env, ...extra, PI_FACTORY_CHILD: "1" };
	if (!env.PI_FACTORY_DEPTH || env.PI_FACTORY_DEPTH === "0") env.PI_FACTORY_DEPTH = "1";
	return env;
}

export function resolvePiBin(explicit?: string): string {
	if (explicit) return explicit;
	if (process.env.PI_FACTORY_PI_BIN) return process.env.PI_FACTORY_PI_BIN;
	const managed = path.join(os.homedir(), ".pi/agent/bin/pi");
	try {
		fs.accessSync(managed, fs.constants.X_OK);
		return managed;
	} catch {
		return "pi";
	}
}

/** `[command, argv]` for spawning `piBin` in RPC mode (`.js`/`.mjs` run through the current node). */
export function buildSpawnCommand(piBin: string, args: string[]): { command: string; argv: string[] } {
	if (/\.(?:m?js)$/i.test(piBin)) return { command: process.execPath, argv: [piBin, "--mode", "rpc", ...args] };
	return { command: piBin, argv: ["--mode", "rpc", ...args] };
}

/** `[command, argv]` for spawning `piBin` for non-RPC probe commands (`--list-models`, `auth check`). */
export function buildProbeSpawnCommand(piBin: string, args: string[]): { command: string; argv: string[] } {
	if (/\.(?:m?js)$/i.test(piBin)) return { command: process.execPath, argv: [piBin, ...args] };
	return { command: piBin, argv: args };
}

/** Derive model family from a Pi provider and model slug. */
export function derivePiModelFamily(provider: string, modelSlug: string): Family {
	const p = provider.toLowerCase();
	const id = modelSlug.toLowerCase();
	if (/^(cpro|anthropic|claude)/.test(p)) return "anthropic";
	if (/^(openai|codex|azure-openai)/.test(p)) return "openai";
	if (/^(google|gemini|vertex)/.test(p)) return "google";
	if (/claude|opus|sonnet|haiku/.test(id)) return "anthropic";
	if (/^gpt|^o\d|codex/.test(id)) return "openai";
	if (/gemini/.test(id)) return "google";
	return "unknown";
}

/** Strip an optional trailing `:<thinking>` suffix from a Pi model reference. */
export function stripThinkingSuffix(model: string): { base: string; thinking?: string } {
	const colon = model.lastIndexOf(":");
	if (colon > 0) {
		const suffix = model.slice(colon + 1).toLowerCase();
		if (THINKING_SUFFIXES.has(suffix)) {
			return { base: model.slice(0, colon), thinking: suffix };
		}
	}
	return { base: model };
}

/** Parse token counts with optional K/M/B units (e.g. `272K` -> `272000`, `1M` -> `1000000`). */
export function parseTokenCount(raw: string | undefined): number | undefined {
	if (!raw) return undefined;
	const m = /^(\d+(?:,\d+)*(?:\.\d+)?)\s*([kmb])?$/i.exec(raw.trim());
	if (!m) return undefined;
	const base = Number(m[1].replace(/,/g, ""));
	if (!Number.isFinite(base) || base <= 0) return undefined;
	const unit = m[2]?.toLowerCase();
	const mult = unit === "k" ? 1_000 : unit === "m" ? 1_000_000 : unit === "b" ? 1_000_000_000 : 1;
	return Math.round(base * mult);
}

function parseYesNo(raw: string | undefined): boolean | undefined {
	if (!raw) return undefined;
	const lower = raw.trim().toLowerCase();
	if (lower === "yes" || lower === "true" || lower === "y" || lower === "1" || lower === "✓") return true;
	if (lower === "no" || lower === "false" || lower === "n" || lower === "0" || lower === "✗") return false;
	return undefined;
}

function isPlaceholderCell(raw: string | undefined): boolean {
	if (!raw) return false;
	const lower = raw.trim().toLowerCase();
	return lower === "-" || lower === "—" || lower === "n/a" || lower === "unknown";
}

const VALID_PROVIDER_TOKEN_RE = /^[a-z0-9][a-z0-9._-]*$/i;
const VALID_MODEL_TOKEN_RE = /^[a-z0-9][a-z0-9._:@/-]*$/i;

/** Parse `pi --list-models` tabular stdout into `ModelInfo[]`. */
export function parsePiListModelsOutput(stdout: string, runnerId = "pi"): ModelInfo[] {
	const cleaned = stdout.replace(ANSI_ESCAPE_RE, "");
	const models: ModelInfo[] = [];
	const seen = new Set<string>();

	for (const rawLine of cleaned.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		if (/^[-=_─━]+$/.test(line)) continue;
		const cols = line.split(/\s+/);
		if (cols.length < 6) continue;

		const provider = cols[0];
		const model = cols[1];
		if (provider.toLowerCase() === "provider" && model.toLowerCase() === "model") continue;
		if (/^[-=_─━]+$/.test(provider)) continue;
		if (!VALID_PROVIDER_TOKEN_RE.test(provider) || !VALID_MODEL_TOKEN_RE.test(model)) continue;

		const contextWindow = parseTokenCount(cols[2]);
		const maxOutputTokens = parseTokenCount(cols[3]);
		const thinking = parseYesNo(cols[4]);
		const images = parseYesNo(cols[5]);

		const validContext = contextWindow !== undefined || isPlaceholderCell(cols[2]);
		const validMaxOut = maxOutputTokens !== undefined || isPlaceholderCell(cols[3]);
		const validThinking = thinking !== undefined || isPlaceholderCell(cols[4]);
		const validImages = images !== undefined || isPlaceholderCell(cols[5]);
		if (!validContext || !validMaxOut || !validThinking || !validImages) continue;

		const id = `${provider}/${model}`;
		if (seen.has(id)) continue;
		seen.add(id);

		const info: ModelInfo = {
			id,
			runnerId,
			family: derivePiModelFamily(provider, model),
			providerKey: provider.toLowerCase(),
			source: "discovered",
		};
		if (contextWindow !== undefined) info.contextWindow = contextWindow;
		if (maxOutputTokens !== undefined) info.maxOutputTokens = maxOutputTokens;
		if (thinking !== undefined) info.thinking = thinking;
		if (images !== undefined) info.images = images;
		models.push(info);
	}

	return models;
}

function mapAuthStatus(raw: unknown): AuthStatus | undefined {
	if (typeof raw !== "string") return undefined;
	const lower = raw.trim().toLowerCase();
	if (lower === "ready" || lower === "ok" || lower === "valid") return "ready";
	if (lower === "expiring_soon" || lower === "expiring") return "expiring_soon";
	if (lower === "not_ready" || lower === "missing" || lower === "unconfigured" || lower === "logged_out") return "not_ready";
	if (lower === "invalid" || lower === "expired" || lower === "revoked" || lower === "unauthorized") return "invalid";
	if (lower === "unknown") return "unknown";
	return undefined;
}

function extractJsonObject(text: string): Json | undefined {
	const trimmed = text.trim();
	if (!trimmed) return undefined;
	try {
		const parsed = JSON.parse(trimmed);
		if (isRecord(parsed)) return parsed;
	} catch {
		// Fall through to line-by-line scan in case of leading log lines.
	}
	const lines = trimmed.split(/\r?\n/);
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i].trim();
		if (!line.startsWith("{") || !line.endsWith("}")) continue;
		try {
			const parsed = JSON.parse(line);
			if (isRecord(parsed)) return parsed;
		} catch {
			// continue scanning
		}
	}
	return undefined;
}

const CLI_FAILURE_RE =
	/\b(?:unknown (?:command|option|flag)|unrecognized (?:option|argument)|invalid option|syntaxerror|referenceerror|typeerror|cannot find module|command not found|enoent)\b|^\s*usage:/i;

function parseAuthCheckResult(
	provider: string,
	res: ProbeSubprocessResult,
): { status: ProviderQuotaStatus; failed: boolean; diagnostic?: string } {
	if (res.timedOut || res.aborted || res.spawnError) {
		const msg = sanitizeDiagnostic(res.error ?? (res.timedOut ? `pi auth check timed out for ${provider}` : `pi auth check failed for ${provider}`));
		return {
			status: { authStatus: "unknown", detail: msg },
			failed: true,
			diagnostic: `${provider}: ${msg}`,
		};
	}

	const parsed = extractJsonObject(res.stdout);
	if (parsed) {
		const mapped = mapAuthStatus(parsed.status);
		if (mapped) {
			const rawDetail =
				typeof parsed.detail === "string"
					? parsed.detail
					: typeof parsed.message === "string"
						? parsed.message
						: typeof parsed.reason === "string"
							? parsed.reason
							: typeof parsed.error === "string"
								? parsed.error
								: undefined;
			const detail = rawDetail ? sanitizeDiagnostic(rawDetail) : undefined;
			const resetsAt =
				typeof parsed.resetsAt === "string" && parsed.resetsAt
					? parsed.resetsAt
					: typeof parsed.expiresAt === "string" && parsed.expiresAt
						? parsed.expiresAt
						: undefined;
			const entry: ProviderQuotaStatus = { authStatus: mapped };
			if (resetsAt) entry.resetsAt = resetsAt;
			if (detail) entry.detail = detail;
			return {
				status: entry,
				failed: false,
				diagnostic: mapped === "invalid" || mapped === "not_ready" ? `${provider}: ${detail ?? mapped}` : undefined,
			};
		}
	}

	// Documented Pi `auth check` exit-code fallback when JSON output is absent or unrecognized:
	//   0 = ready, 1 = not_ready, 2 = invalid; any other code or CLI crash = unknown.
	const combined = [res.stderr, res.stdout].filter(Boolean).join(" ").trim();
	const sanitizedCombined = combined ? sanitizeDiagnostic(combined) : undefined;

	if (res.exitCode === 0) {
		const entry: ProviderQuotaStatus = { authStatus: "ready" };
		if (sanitizedCombined) entry.detail = sanitizedCombined;
		return { status: entry, failed: false };
	}

	if ((res.exitCode === 1 || res.exitCode === 2) && !CLI_FAILURE_RE.test(combined)) {
		const authStatus: AuthStatus = res.exitCode === 1 ? "not_ready" : "invalid";
		const entry: ProviderQuotaStatus = { authStatus };
		if (sanitizedCombined) entry.detail = sanitizedCombined;
		return {
			status: entry,
			failed: false,
			diagnostic: `${provider}: ${sanitizedCombined ?? authStatus}`,
		};
	}

	const detail = sanitizedCombined ?? sanitizeDiagnostic(`pi auth check exited with code ${res.exitCode ?? "null"}`);
	return {
		status: { authStatus: "unknown", detail },
		failed: true,
		diagnostic: `${provider}: ${detail}`,
	};
}

/** Normalize a probe timeout to a strictly positive finite millisecond value. */
export function normalizeProbeTimeoutMs(raw: number | undefined, fallback: number = DEFAULT_PROBE_TIMEOUT_MS): number {
	if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
	if (typeof fallback === "number" && Number.isFinite(fallback) && fallback > 0) return fallback;
	return DEFAULT_PROBE_TIMEOUT_MS;
}

function aggregateAuthStatus(statuses: AuthStatus[]): AuthStatus {
	if (statuses.length === 0) return "unknown";
	if (statuses.includes("ready")) return "ready";
	if (statuses.includes("expiring_soon")) return "expiring_soon";
	if (statuses.includes("invalid")) return "invalid";
	if (statuses.includes("not_ready")) return "not_ready";
	return "unknown";
}

interface ProbeSubprocessResult {
	ok: boolean;
	exitCode: number | null;
	signal: string | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	aborted: boolean;
	spawnError: boolean;
	error?: string;
}

async function runProbeSubprocess(
	command: string,
	argv: string[],
	opts: {
		timeoutMs: number;
		env?: NodeJS.ProcessEnv;
		signal?: AbortSignal;
		onSpawn?: (child: ChildProcess) => void;
	},
): Promise<ProbeSubprocessResult> {
	if (opts.signal?.aborted) {
		return {
			ok: false,
			exitCode: null,
			signal: null,
			stdout: "",
			stderr: "",
			timedOut: false,
			aborted: true,
			spawnError: false,
			error: "probe aborted",
		};
	}

	let child: ChildProcess;
	try {
		child = spawn(command, argv, {
			stdio: ["ignore", "pipe", "pipe"],
			detached: true,
			env: { ...process.env, ...opts.env, PI_FACTORY_CHILD: "1" },
		});
	} catch (err) {
		return {
			ok: false,
			exitCode: null,
			signal: null,
			stdout: "",
			stderr: "",
			timedOut: false,
			aborted: false,
			spawnError: true,
			error: `spawn failed: ${(err as Error).message}`,
		};
	}
	opts.onSpawn?.(child);

	const timeoutMs = normalizeProbeTimeoutMs(opts.timeoutMs);

	const stdoutChunks: Buffer[] = [];
	let stdoutBytes = 0;
	const stderrTail = new ByteTail(STDERR_TAIL_BYTES);
	let exitCode: number | null = null;
	let exitSignal: string | null = null;
	let exited = false;
	let closed = false;
	let timedOut = false;
	let aborted = false;
	let spawnError = false;
	let errorMsg: string | undefined;

	child.stdout?.on("error", () => {});
	child.stderr?.on("error", () => {});
	child.stdout?.on("data", (chunk: Buffer) => {
		if (stdoutBytes >= MAX_PROBE_STDOUT_BYTES) return;
		const remaining = MAX_PROBE_STDOUT_BYTES - stdoutBytes;
		const slice = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
		stdoutChunks.push(slice);
		stdoutBytes += slice.length;
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		stderrTail.push(chunk);
	});

	let resolveExit!: () => void;
	const exitPromise = new Promise<void>((resolve) => {
		resolveExit = resolve;
	});
	let resolveClose!: () => void;
	const closePromise = new Promise<void>((resolve) => {
		resolveClose = resolve;
	});
	let resolveHardStop!: () => void;
	const hardStopPromise = new Promise<void>((resolve) => {
		resolveHardStop = resolve;
	});

	child.on("exit", (code, sig) => {
		exited = true;
		if (exitCode === null) exitCode = code;
		if (exitSignal === null) exitSignal = sig;
		resolveExit();
	});
	child.on("close", (code, sig) => {
		exited = true;
		closed = true;
		if (exitCode === null) exitCode = code;
		if (exitSignal === null) exitSignal = sig;
		resolveExit();
		resolveClose();
	});
	child.on("error", (err) => {
		spawnError = true;
		errorMsg = `spawn error: ${err.message}`;
		exited = true;
		closed = true;
		resolveExit();
		resolveClose();
	});

	let terminatePromise: Promise<void> | undefined;
	const terminateGroup = () => {
		if (terminatePromise || closed) return;
		terminatePromise = (async () => {
			if (!exited) {
				signalGroup(child, "SIGTERM");
				if (!(await waitFor(exitPromise, PROBE_KILL_GRACE_MS))) {
					signalGroup(child, "SIGKILL");
					await waitFor(exitPromise, PROBE_KILL_GRACE_MS);
				}
			}
			// Close local stdio handles so a detached descendant outside the process group
			// retaining inherited stdout/stderr cannot keep `close` pending indefinitely.
			try {
				child.stdout?.destroy();
			} catch {
				// ignore
			}
			try {
				child.stderr?.destroy();
			} catch {
				// ignore
			}
			try {
				child.unref();
			} catch {
				// ignore
			}
			resolveHardStop();
		})();
	};

	const onAbort = () => {
		aborted = true;
		errorMsg = "probe aborted";
		terminateGroup();
	};
	opts.signal?.addEventListener("abort", onAbort, { once: true });

	const timeoutTimer = setTimeout(() => {
		timedOut = true;
		errorMsg = `probe timed out after ${timeoutMs}ms`;
		terminateGroup();
	}, timeoutMs);

	try {
		await Promise.race([closePromise, hardStopPromise]);
		if (terminatePromise) await terminatePromise;
	} finally {
		clearTimeout(timeoutTimer);
		opts.signal?.removeEventListener("abort", onAbort);
		if (!closed) {
			try {
				child.stdout?.destroy();
			} catch {
				// ignore
			}
			try {
				child.stderr?.destroy();
			} catch {
				// ignore
			}
		}
		// Reap any lingering grandchildren in the detached process group.
		try {
			if (child.pid) process.kill(-child.pid, "SIGKILL");
		} catch {
			// process group already gone
		}
	}

	const stdout = Buffer.concat(stdoutChunks).toString("utf8");
	const stderr = stderrTail.toString();
	return {
		ok: !timedOut && !aborted && !spawnError && exitCode === 0,
		exitCode,
		signal: exitSignal,
		stdout,
		stderr,
		timedOut,
		aborted,
		spawnError,
		error: errorMsg,
	};
}

async function mapProbeBounded<T, R>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
	const results = new Array<R>(items.length);
	if (items.length === 0) return results;
	const limit = Math.min(Math.max(1, concurrency), items.length);
	let next = 0;
	const workers = Array.from({ length: limit }, async () => {
		while (true) {
			const idx = next++;
			if (idx >= items.length) return;
			results[idx] = await fn(items[idx]);
		}
	});
	await Promise.all(workers);
	return results;
}

const SAFE_ARG_CONTROL_RE = /[\x00-\x1f\x7f]/;

function assertSafeRpcFlagValue(name: string, value: string | undefined): void {
	if (value === undefined) return;
	if (value === "") throw new Error(`${name} must not be empty`);
	if (value.startsWith("-")) throw new Error(`${name} must not start with "-": ${JSON.stringify(value)}`);
	if (SAFE_ARG_CONTROL_RE.test(value)) throw new Error(`${name} must not contain control characters: ${JSON.stringify(value)}`);
}

export function buildRunArgs(opts: Pick<RunOptions, "model" | "thinking" | "sessionFile" | "readOnly" | "extraArgs">, defaultThinking?: string): string[] {
	assertSafeRpcFlagValue("model", opts.model);
	assertSafeRpcFlagValue("sessionFile", opts.sessionFile);
	const effThinking = opts.thinking ?? defaultThinking;
	assertSafeRpcFlagValue("thinking", effThinking);
	const args: string[] = [...HEADLESS_ARGS];
	if (opts.model) args.push("--model", opts.model);
	if (effThinking && !opts.model?.includes(":") && !(opts.extraArgs ?? []).includes("--thinking")) args.push("--thinking", effThinking);
	if (opts.sessionFile) args.push("--session", opts.sessionFile);
	if (opts.readOnly) args.push(...READ_ONLY_ARGS);
	if (opts.extraArgs) args.push(...opts.extraArgs);
	return args;
}

/**
 * Strict LF JSONL splitter over a byte stream. Feed raw chunks; complete lines (without the LF and
 * an optional trailing CR) are delivered to `onLine`. Multi-byte UTF-8 sequences split across chunks
 * are reassembled by the streaming decoder.
 */
export class JsonlSplitter {
	private decoder = new TextDecoder("utf-8");
	private buffer = "";
	private readonly onLine: (line: string) => void;
	constructor(onLine: (line: string) => void) {
		this.onLine = onLine;
	}

	push(chunk: Uint8Array): void {
		this.buffer += this.decoder.decode(chunk, { stream: true });
		this.drain();
	}

	end(): void {
		this.buffer += this.decoder.decode();
		this.drain();
		if (this.buffer.length > 0) {
			const rest = this.buffer.endsWith("\r") ? this.buffer.slice(0, -1) : this.buffer;
			this.buffer = "";
			if (rest) this.onLine(rest);
		}
	}

	private drain(): void {
		let idx = this.buffer.indexOf("\n");
		while (idx !== -1) {
			let line = this.buffer.slice(0, idx);
			this.buffer = this.buffer.slice(idx + 1);
			if (line.endsWith("\r")) line = line.slice(0, -1);
			if (line) this.onLine(line);
			idx = this.buffer.indexOf("\n");
		}
	}
}

/** Bounded byte tail (keeps the last `cap` bytes, decoded lazily). */
export class ByteTail {
	private chunks: Buffer[] = [];
	private size = 0;
	private readonly cap: number;
	constructor(cap: number = STDERR_TAIL_BYTES) {
		this.cap = cap;
	}
	push(chunk: Buffer): void {
		this.chunks.push(chunk);
		this.size += chunk.length;
		while (this.size > this.cap && this.chunks.length > 0) {
			const over = this.size - this.cap;
			const first = this.chunks[0];
			if (first.length <= over) {
				this.chunks.shift();
				this.size -= first.length;
			} else {
				this.chunks[0] = first.subarray(over);
				this.size -= over;
			}
		}
	}
	get byteLength(): number {
		return this.size;
	}
	toString(): string {
		return Buffer.concat(this.chunks).toString("utf8");
	}
}

type Json = Record<string, unknown>;

function isRecord(v: unknown): v is Json {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function num(v: unknown): number {
	return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function textOfMessage(message: unknown): string {
	if (!isRecord(message)) return "";
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((b): b is Json => isRecord(b) && b.type === "text" && typeof b.text === "string")
		.map((b) => b.text as string)
		.join("");
}

function summarizeArgs(args: unknown): string {
	if (!isRecord(args)) return "";
	const pick = args.command ?? args.path ?? args.file_path ?? args.pattern ?? args.query;
	if (typeof pick !== "string") return "";
	const one = pick.replace(/\s+/g, " ").trim();
	return one.length > 60 ? `${one.slice(0, 59)}…` : one;
}

function cwdStatusFingerprint(cwd: string): string {
	try {
		return execFileSync("git", ["-C", cwd, "--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-uall"], {
			encoding: "utf8",
			timeout: 3000,
			stdio: ["ignore", "pipe", "ignore"],
		});
	} catch {
		return "";
	}
}

/** Control-flow marker: the prompt was handled without an assistant turn (status ok, text ""). */
class HandledNoTurn extends Error {}

class RunFailure extends Error {
	readonly status: RunnerStatus;
	constructor(status: RunnerStatus, message: string) {
		super(message);
		this.status = status;
	}
}

export interface PiRpcRunnerOptions {
	piBin?: string;
	/** Extra args appended to every run (before per-run `extraArgs`). */
	baseArgs?: string[];
	/** Default `--thinking <level>` passed unless `model` carries `:<thinking>` or `extraArgs` passes `--thinking`. */
	defaultThinking?: string;
	env?: NodeJS.ProcessEnv;
	defaultTimeoutMs?: number;
	defaultIdleTimeoutMs?: number;
	/** Default timeout for pre-flight probe subprocesses (`--list-models`, `auth check`). */
	defaultProbeTimeoutMs?: number;
	/** Providers probed by `checkQuota()` when `opts.target` is omitted (default: `DEFAULT_PI_PROVIDERS`). */
	providers?: string[];
	/** Called with every spawned child (for parent-side cleanup on session_shutdown). */
	onSpawn?: (child: ChildProcess) => void;
}

/** Signal a child's whole process group (spawned with `detached: true`), falling back to the child itself. */
export function signalGroup(child: ChildProcess, sig: NodeJS.Signals): void {
	try {
		if (child.pid) {
			process.kill(-child.pid, sig);
			return;
		}
	} catch {
		// group gone or not a group leader; fall back
	}
	try {
		child.kill(sig);
	} catch {
		// already gone
	}
}

/**
 * Attempt-scoped outcome tracker. Only the terminal assistant turn of THIS prompt run decides the result:
 * earlier tool-use turns, recovered retry attempts and prior turns in a resumed session never leak in.
 */
interface Outcome {
	/** Text of the current turn's final assistant message (reset on turn_start / retry). */
	turnText: string;
	/** Last non-empty assistant text produced within THIS prompt run (cleared on retry / terminal error). */
	runText: string;
	/** Did the most recent assistant message_end of this run succeed? undefined = none yet. */
	terminalOk: boolean | undefined;
	/** Error of the current attempt (reset when a retry starts). */
	attemptError?: string;
	attemptQuotaError?: string;
	/** Final retry failure (auto_retry_end success:false). */
	retryFailed?: string;
	aborted: boolean;
}

export class PiRpcRunner implements RegisteredRunner {
	readonly id = "pi";
	readonly piBin: string;
	private readonly options: PiRpcRunnerOptions;
	private readonly discoveredModels = new Map<string, ModelInfo>();
	constructor(options: PiRpcRunnerOptions = {}) {
		this.options = options;
		this.piBin = resolvePiBin(options.piBin);
	}

	canHandle(model: string): boolean {
		const trimmed = model?.trim() ?? "";
		if (!trimmed) return true;
		return !reservedNamespaceOf(trimmed);
	}

	describe(model: string): ModelInfo {
		const trimmed = model?.trim() ?? "";
		if (!trimmed) {
			return {
				id: "pi/default",
				runnerId: this.id,
				family: "unknown",
				providerKey: this.id,
				source: "inferred",
			};
		}

		const { base } = stripThinkingSuffix(trimmed);
		const cached = this.discoveredModels.get(base) ?? this.discoveredModels.get(base.toLowerCase());
		if (cached) {
			return { ...cached };
		}

		const slash = base.indexOf("/");
		const provider = slash > 0 ? base.slice(0, slash) : "";
		const modelSlug = slash > 0 ? base.slice(slash + 1) : base;
		const providerKey = provider ? provider.toLowerCase() : this.id;

		return {
			id: base,
			runnerId: this.id,
			family: derivePiModelFamily(provider, modelSlug),
			providerKey,
			source: "inferred",
		};
	}

	async listModels(opts: ProbeOptions = {}): Promise<ModelInfo[]> {
		const timeoutMs = normalizeProbeTimeoutMs(opts.timeoutMs, this.options.defaultProbeTimeoutMs);
		const { command, argv } = buildProbeSpawnCommand(this.piBin, ["--list-models"]);
		const res = await runProbeSubprocess(command, argv, {
			timeoutMs,
			env: this.options.env,
			signal: opts.signal,
			onSpawn: this.options.onSpawn,
		});
		if (!res.ok) return [];

		const parsed = parsePiListModelsOutput(res.stdout, this.id);
		this.discoveredModels.clear();
		for (const info of parsed) {
			this.discoveredModels.set(info.id, { ...info });
			this.discoveredModels.set(info.id.toLowerCase(), { ...info });
		}
		return parsed;
	}

	async checkQuota(opts: ProbeOptions = {}): Promise<QuotaReport> {
		const checkedAt = new Date().toISOString();
		const timeoutMs = normalizeProbeTimeoutMs(opts.timeoutMs, this.options.defaultProbeTimeoutMs);
		const providersToProbe = this.resolveProvidersToProbe(opts.target);

		if (providersToProbe.length === 0) {
			return {
				runnerId: this.id,
				supported: false,
				authStatus: "unknown",
				windows: [],
				providers: {},
				checkedAt,
				diagnostic: "No Pi providers configured to probe.",
			};
		}

		const deadlineMs = Date.now() + timeoutMs;
		const results = await mapProbeBounded(providersToProbe, PROBE_CONCURRENCY, async (provider) => {
			if (!provider || provider.startsWith("-") || SAFE_ARG_CONTROL_RE.test(provider)) {
				const detail = sanitizeDiagnostic(`Invalid provider name: ${JSON.stringify(provider)}`);
				return {
					provider,
					status: { authStatus: "unknown" as AuthStatus, detail },
					failed: true,
					diagnostic: detail,
				};
			}
			const remainingMs = deadlineMs - Date.now();
			if (remainingMs <= 0) {
				const detail = sanitizeDiagnostic(`probe timed out after ${timeoutMs}ms`);
				return {
					provider,
					status: { authStatus: "unknown" as AuthStatus, detail },
					failed: true,
					diagnostic: `${provider}: ${detail}`,
				};
			}
			const { command, argv } = buildProbeSpawnCommand(this.piBin, ["auth", "check", "--provider", provider, "--json"]);
			const res = await runProbeSubprocess(command, argv, {
				timeoutMs: remainingMs,
				env: this.options.env,
				signal: opts.signal,
				onSpawn: this.options.onSpawn,
			});
			const parsed = parseAuthCheckResult(provider, res);
			return { provider, ...parsed };
		});

		const providers: Record<string, ProviderQuotaStatus> = {};
		const statuses: AuthStatus[] = [];
		const diagnostics: string[] = [];

		for (const item of results) {
			providers[item.provider] = item.status;
			statuses.push(item.status.authStatus);
			if (item.diagnostic) diagnostics.push(item.diagnostic);
		}

		return {
			runnerId: this.id,
			supported: false,
			authStatus: aggregateAuthStatus(statuses),
			windows: [],
			providers,
			checkedAt,
			diagnostic: diagnostics.length > 0 ? sanitizeDiagnostic(diagnostics.join("; ")) : undefined,
		};
	}

	private resolveProvidersToProbe(target?: string): string[] {
		const trimmed = target?.trim() ?? "";
		if (trimmed) {
			const { base } = stripThinkingSuffix(trimmed);
			const slash = base.indexOf("/");
			const provider = (slash > 0 ? base.slice(0, slash) : base).trim().toLowerCase();
			return provider ? [provider] : [];
		}
		const source = this.options.providers && this.options.providers.length > 0 ? this.options.providers : DEFAULT_PI_PROVIDERS;
		const unique: string[] = [];
		const seen = new Set<string>();
		for (const p of source) {
			const clean = p.trim().toLowerCase();
			if (!clean || seen.has(clean)) continue;
			seen.add(clean);
			unique.push(clean);
		}
		return unique;
	}

	async run(opts: RunOptions): Promise<RunnerResult> {
		const args = [...(this.options.baseArgs ?? []), ...buildRunArgs(opts, this.options.defaultThinking)];
		const { command, argv } = buildSpawnCommand(this.piBin, args);
		const timeoutMs = opts.timeoutMs ?? this.options.defaultTimeoutMs ?? 30 * 60_000;
		const idleTimeoutMs = opts.idleTimeoutMs ?? this.options.defaultIdleTimeoutMs ?? 10 * 60_000;

		const telemetry: RunnerTelemetry = { turn: 0, activity: "starting", inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: 0 };
		const completed = { input: 0, output: 0, total: 0, cost: 0 };
		const stderrTail = new ByteTail(STDERR_TAIL_BYTES);

		// Honour a pre-aborted signal before spawning anything.
		if (opts.signal?.aborted) {
			return { status: "aborted", text: "", telemetry, error: "aborted before start", stderrTail: "", exitCode: null, signal: null };
		}

		let stderrLog: fs.WriteStream | undefined;
		if (opts.stderrLogPath) {
			fs.mkdirSync(path.dirname(opts.stderrLogPath), { recursive: true, mode: 0o700 });
			stderrLog = fs.createWriteStream(opts.stderrLogPath, { flags: "a", mode: 0o600 });
			stderrLog.on("error", () => {
				stderrLog = undefined;
			});
		}

		const outcome: Outcome = { turnText: "", runText: "", terminalOk: undefined, aborted: false };
		let exitCode: number | null = null;
		let exitSignal: string | null = null;
		let exited = false;

		const emit = () => {
			try {
				opts.onTelemetry?.({ ...telemetry });
			} catch {
				// listener errors must not break the run
			}
		};
		const resetAttempt = () => {
			outcome.attemptError = undefined;
			outcome.attemptQuotaError = undefined;
			outcome.retryFailed = undefined;
			outcome.turnText = "";
			outcome.runText = "";
			outcome.terminalOk = undefined;
		};
		const noteAttemptError = (msg: unknown) => {
			const m = typeof msg === "string" && msg ? msg : "assistant error";
			outcome.attemptError = m;
			if (isQuotaError(m)) outcome.attemptQuotaError = m;
		};

		let child: ChildProcess;
		try {
			child = spawn(command, argv, {
				cwd: opts.cwd,
				stdio: ["pipe", "pipe", "pipe"],
				detached: true,
				env: workerEnv(this.options.env),
			});
		} catch (err) {
			stderrLog?.end();
			return {
				status: "error",
				text: "",
				telemetry,
				error: `spawn failed: ${(err as Error).message}`,
				stderrTail: "",
				exitCode: null,
				signal: null,
			};
		}
		this.options.onSpawn?.(child);

		// --- failure channel: exit / timeout / idle / abort --------------------------------
		let rejectFatal: (e: RunFailure) => void = () => {};
		const fatal = new Promise<never>((_, reject) => {
			rejectFatal = reject;
		});
		fatal.catch(() => {});
		let failed: RunFailure | undefined;
		const fail = (status: RunnerStatus, message: string) => {
			if (failed) return;
			failed = new RunFailure(status, message);
			rejectFatal(failed);
		};

		const exitPromise = new Promise<void>((resolve) => {
			child.on("exit", (code, signal) => {
				exited = true;
				exitCode = code;
				exitSignal = signal;
				fail("error", `pi exited unexpectedly (code ${code}${signal ? `, signal ${signal}` : ""})`);
				resolve();
			});
			child.on("error", (err) => {
				fail("error", `spawn error: ${err.message}`);
				if (!exited) {
					exited = true;
					resolve();
				}
			});
		});

		const useSoftDefault = !opts.readOnly && opts.timeoutMs === undefined && this.options.defaultTimeoutMs === undefined;
		const scoutingNudgeMs = opts.progressPolicy?.scoutingNudgeMs ?? (useSoftDefault ? 12 * 60_000 : 0);
		const extensionChunkMs = opts.progressPolicy?.extensionChunkMs ?? (useSoftDefault ? 15 * 60_000 : 0);
		const maxWallMs = Math.max(timeoutMs, opts.progressPolicy?.maxTimeoutMs ?? (useSoftDefault ? 60 * 60_000 : timeoutMs));
		let writeEditCount = 0;
		let windowActiveProgress = false;
		let elapsedBudgetMs = timeoutMs;
		let lastFingerprint = (scoutingNudgeMs > 0 || extensionChunkMs > 0) ? cwdStatusFingerprint(opts.cwd) : "";
		let finished = false;
		let wallTimer: ReturnType<typeof setTimeout>;
		let scoutingTimer: ReturnType<typeof setTimeout> | undefined;
		let idleTimer: ReturnType<typeof setTimeout> | undefined;
		const bumpIdle = () => {
			if (idleTimer) clearTimeout(idleTimer);
			if (finished) return; // late records after the protocol phase must not re-arm the timer
			idleTimer = setTimeout(() => fail("timeout", `idle timeout: no RPC events for ${idleTimeoutMs}ms`), idleTimeoutMs);
		};
		bumpIdle();
		const onAbort = () => fail("aborted", "aborted");
		opts.signal?.addEventListener("abort", onAbort, { once: true });

		// --- I/O ---------------------------------------------------------------------------
		const write = (obj: Json) => {
			if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) return;
			try {
				child.stdin.write(`${JSON.stringify(obj)}\n`);
			} catch {
				// pipe closed
			}
		};
		child.stdin?.on("error", () => {});

		const hasFileChanges = (): boolean => {
			const cur = cwdStatusFingerprint(opts.cwd);
			if (cur !== lastFingerprint) {
				lastFingerprint = cur;
				writeEditCount += 1;
				windowActiveProgress = true;
				return true;
			}
			return false;
		};

		const onWallCheckpoint = () => {
			if (finished) return;
			if (!windowActiveProgress) hasFileChanges();
			if (extensionChunkMs > 0 && windowActiveProgress && elapsedBudgetMs < maxWallMs) {
				const grant = Math.min(extensionChunkMs, maxWallMs - elapsedBudgetMs);
				windowActiveProgress = false;
				elapsedBudgetMs += grant;
				telemetry.activity = `checkpoint extended (+${Math.max(1, Math.round(grant / 60_000))}m)`;
				emit();
				write({
					type: "steer",
					message:
						"Wall-clock checkpoint reached (auto-extended because active file edits/tests were detected). Finish your current edits, run the mechanical check, and wrap up cleanly.",
				});
				wallTimer = setTimeout(onWallCheckpoint, grant);
				return;
			}
			fail("timeout", `wall-clock timeout after ${elapsedBudgetMs}ms`);
		};
		wallTimer = setTimeout(onWallCheckpoint, timeoutMs);
		if (scoutingNudgeMs > 0) {
			scoutingTimer = setTimeout(() => {
				if (finished || writeEditCount > 0 || hasFileChanges()) return;
				telemetry.activity = "nudged: start writing";
				emit();
				write({
					type: "steer",
					message: "Progress checkpoint: no file writes or edits recorded yet. Stop scouting and begin implementing the required files now.",
				});
			}, scoutingNudgeMs);
		}

		/** Pending requests keyed by id; a response must match BOTH the id and the expected command. */
		const pending = new Map<string, { command: string; resolve: (resp: Json) => void }>();
		let settledResolve: ((ev: Json) => void) | undefined;
		const settled = new Promise<Json>((resolve) => {
			settledResolve = resolve;
		});

		const handle = (msg: Json) => {
			const type = msg.type;
			if (type === "response") {
				// Strictly correlated by our pending request ids; unmatched responses are ignored.
				const id = typeof msg.id === "string" ? msg.id : undefined;
				const p = id ? pending.get(id) : undefined;
				if (id && p && msg.command === p.command) {
					pending.delete(id);
					p.resolve(msg);
				}
				return;
			}
			if (type === "extension_ui_request") {
				if (typeof msg.method === "string" && BLOCKING_UI_METHODS.has(msg.method)) {
					write({ type: "extension_ui_response", id: msg.id, cancelled: true });
				}
				return;
			}
			switch (type) {
				case "turn_start":
					telemetry.turn += 1;
					telemetry.activity = `turn ${telemetry.turn}`;
					telemetry.toolName = undefined;
					outcome.turnText = "";
					emit();
					return;
				case "message_update": {
					const ev = isRecord(msg.assistantMessageEvent) ? msg.assistantMessageEvent : {};
					let changed = false;
					if (ev.type === "thinking_start") {
						telemetry.activity = "thinking";
						changed = true;
					} else if (ev.type === "text_start") {
						telemetry.activity = "writing";
						changed = true;
					} else if (ev.type === "toolcall_start") {
						const name = typeof ev.toolName === "string" ? ev.toolName : "tool";
						telemetry.toolName = name;
						telemetry.activity = `calling ${name}`;
						changed = true;
					}
					if (isRecord(msg.usage)) {
						const u = msg.usage;
						const cost = isRecord(u.cost) ? num(u.cost.total) : 0;
						const nextIn = completed.input + num(u.input);
						const nextOut = completed.output + num(u.output);
						const nextTotal = completed.total + (num(u.totalTokens) || num(u.input) + num(u.output));
						const nextCost = completed.cost + cost;
						if (nextIn !== telemetry.inputTokens || nextOut !== telemetry.outputTokens || nextTotal !== telemetry.totalTokens || nextCost !== telemetry.cost) {
							telemetry.inputTokens = nextIn;
							telemetry.outputTokens = nextOut;
							telemetry.totalTokens = nextTotal;
							telemetry.cost = nextCost;
							changed = true;
						}
					}
					if (changed) emit();
					return;
				}
				case "message_end": {
					const m = isRecord(msg.message) ? msg.message : undefined;
					if (m?.role === "assistant") {
						// error / aborted / length (truncated mid-output) are all failed terminal turns.
						const isError = m.stopReason === "error" || m.stopReason === "aborted" || m.stopReason === "length" || typeof m.errorMessage === "string";
						if (isError) {
							outcome.terminalOk = false;
							outcome.turnText = "";
							outcome.runText = "";
							if (m.stopReason === "aborted") outcome.aborted = true;
							else if (m.stopReason === "length" && typeof m.errorMessage !== "string") noteAttemptError("assistant output truncated (stopReason: length)");
							else noteAttemptError(m.errorMessage);
						} else {
							outcome.terminalOk = true;
							outcome.turnText = textOfMessage(m);
							if (outcome.turnText.trim()) outcome.runText = outcome.turnText;
							// A successful assistant turn means any earlier attempt error was recovered.
							outcome.attemptError = undefined;
							outcome.attemptQuotaError = undefined;
						}
						if (isRecord(m.usage)) {
							const u = m.usage;
							completed.input += num(u.input);
							completed.output += num(u.output);
							completed.total += num(u.totalTokens) || num(u.input) + num(u.output);
							completed.cost += isRecord(u.cost) ? num(u.cost.total) : 0;
							telemetry.inputTokens = completed.input;
							telemetry.outputTokens = completed.output;
							telemetry.totalTokens = completed.total;
							telemetry.cost = completed.cost;
							emit();
						}
					}
					return;
				}
				case "tool_execution_start": {
					const name = typeof msg.toolName === "string" ? msg.toolName : "tool";
					if (name === "write" || name === "edit") {
						writeEditCount += 1;
						windowActiveProgress = true;
					} else if (name === "bash" && writeEditCount > 0) {
						windowActiveProgress = true;
					}
					telemetry.toolName = name;
					const a = summarizeArgs(msg.args);
					telemetry.activity = a ? `${name} ${a}` : name;
					emit();
					return;
				}
				case "tool_execution_end": {
					const name = typeof msg.toolName === "string" ? msg.toolName : "tool";
					telemetry.toolName = undefined;
					telemetry.activity = msg.isError ? `${name} failed` : `${name} done`;
					emit();
					return;
				}
				case "auto_retry_start":
					resetAttempt();
					telemetry.activity = `retrying (${num(msg.attempt)}/${num(msg.maxAttempts)})`;
					emit();
					return;
				case "auto_retry_end":
					if (msg.success === false) {
						const m = typeof msg.finalError === "string" && msg.finalError ? msg.finalError : "retry failed";
						outcome.retryFailed = m;
						outcome.terminalOk = false;
						noteAttemptError(m);
					}
					return;
				case "agent_end":
					if (msg.willRetry === true) resetAttempt();
					return;
				case "agent_settled":
					if (msg.aborted === true) outcome.aborted = true;
					telemetry.activity = msg.aborted ? "aborted" : "settled";
					telemetry.toolName = undefined;
					emit();
					settledResolve?.(msg);
					return;
				default:
					return;
			}
		};

		const splitter = new JsonlSplitter((line) => {
			bumpIdle();
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch {
				return; // not protocol data
			}
			if (isRecord(parsed)) handle(parsed);
		});
		child.stdout?.on("data", (chunk: Buffer) => splitter.push(chunk));
		child.stdout?.on("end", () => splitter.end());
		child.stderr?.on("data", (chunk: Buffer) => {
			stderrTail.push(chunk);
			stderrLog?.write(chunk);
		});

		const request = (id: string, cmd: Json & { type: string }): Promise<Json> => {
			const p = new Promise<Json>((resolve) => pending.set(id, { command: cmd.type, resolve }));
			write({ id, ...cmd });
			return Promise.race([p, fatal]);
		};
		const responseError = (resp: Json, fallback: string): string => (typeof resp.error === "string" && resp.error ? resp.error : fallback);

		// --- protocol ----------------------------------------------------------------------
		let status: RunnerStatus = "ok";
		let error: string | undefined;
		let text = "";
		try {
			const state = await request("req-state", { type: "get_state" });
			if (state.success === false) {
				const e = responseError(state, "get_state failed");
				throw new RunFailure(isQuotaError(e) ? "quota_paused" : "error", `get_state failed: ${e}`);
			}
			const data = isRecord(state.data) ? state.data : {};
			if (typeof data.sessionId === "string") telemetry.sessionId = data.sessionId;
			if (typeof data.sessionFile === "string") telemetry.sessionFile = data.sessionFile;
			telemetry.activity = "prompting";
			emit();

			const resp = await request("req-prompt", { type: "prompt", message: opts.prompt });
			if (resp.success === false) {
				const e = responseError(resp, "prompt rejected");
				throw new RunFailure(isQuotaError(e) ? "quota_paused" : "error", e);
			}
			const disposition = isRecord(resp.data) ? resp.data.disposition : undefined;
			const handled = disposition === "handled";
			if (handled) {
				// No assistant turn ran for THIS prompt; never query get_last_assistant_text (on a resumed
				// session it would return the previous prompt's text).
				throw new HandledNoTurn();
			}
			await Promise.race([settled, fatal]);

			if (outcome.aborted) throw new RunFailure("aborted", "run aborted (agent_settled.aborted)");
			const terminalFailure = outcome.retryFailed ?? (outcome.terminalOk === false ? (outcome.attemptError ?? "assistant turn failed") : undefined);
			if (terminalFailure) {
				const q = outcome.attemptQuotaError ?? (isQuotaError(terminalFailure) ? terminalFailure : undefined);
				throw new RunFailure(q ? "quota_paused" : "error", q ?? terminalFailure);
			}
			if (outcome.terminalOk !== true) throw new RunFailure("error", "run settled without a completed assistant turn");

			// Text comes strictly from THIS prompt's terminal message_end. A textless terminal turn yields ""
			// (never a prior prompt's text). get_last_assistant_text is only consulted as a consistency
			// check when the terminal turn produced text; a failed query fails the run.
			const finalText = outcome.turnText.trim() ? outcome.turnText : outcome.runText;
			if (finalText) {
				const last = await request("req-last", { type: "get_last_assistant_text" });
				if (last.success === false) {
					const e = responseError(last, "get_last_assistant_text failed");
					throw new RunFailure(isQuotaError(e) ? "quota_paused" : "error", `get_last_assistant_text failed: ${e}`);
				}
			}
			text = finalText;
		} catch (err) {
			if (err instanceof HandledNoTurn) {
				text = "";
			} else {
				const f = err instanceof RunFailure ? err : new RunFailure("error", (err as Error)?.message ?? String(err));
				status = f.status;
				error = f.message;
				if (status === "error" && outcome.attemptQuotaError) {
					status = "quota_paused";
					error = outcome.attemptQuotaError;
				}
				text = "";
			}
		}

		// --- shutdown ----------------------------------------------------------------------
		finished = true;
		clearTimeout(wallTimer);
		if (scoutingTimer) clearTimeout(scoutingTimer);
		if (idleTimer) clearTimeout(idleTimer);
		opts.signal?.removeEventListener("abort", onAbort);
		if (status !== "ok") write({ type: "abort" });
		await shutdownChild(child, exitPromise, () => exited);
		await new Promise<void>((resolve) => {
			if (!stderrLog) return resolve();
			stderrLog.end(() => resolve());
		});

		return {
			status,
			text,
			sessionId: telemetry.sessionId,
			sessionFile: telemetry.sessionFile,
			telemetry: { ...telemetry },
			error,
			stderrTail: stderrTail.toString(),
			exitCode,
			signal: exitSignal,
		};
	}
}

function waitFor(p: Promise<void>, ms: number): Promise<boolean> {
	return new Promise((resolve) => {
		const t = setTimeout(() => resolve(false), ms);
		p.then(() => {
			clearTimeout(t);
			resolve(true);
		});
	});
}

/**
 * end stdin → wait ≤graceMs (default 1500) → SIGTERM process group → wait ≤1000ms → SIGKILL process group.
 * The group is then SIGKILLed once more so detached grandchildren (e.g. bash tool subprocesses) never linger.
 */
export async function shutdownChild(child: ChildProcess, exitPromise: Promise<void>, hasExited: () => boolean, opts: { graceMs?: number } = {}): Promise<void> {
	if (!hasExited()) {
		try {
			child.stdin?.end();
		} catch {
			// ignore
		}
		const graceful = await waitFor(exitPromise, opts.graceMs ?? 1500);
		if (!graceful) {
			signalGroup(child, "SIGTERM");
			if (!(await waitFor(exitPromise, 1000))) {
				signalGroup(child, "SIGKILL");
				await waitFor(exitPromise, 2000);
			}
		}
	}
	// Reap any remaining members of the child's process group (leader already exited).
	try {
		if (child.pid) process.kill(-child.pid, "SIGKILL");
	} catch {
		// no such group: nothing left
	}
}
