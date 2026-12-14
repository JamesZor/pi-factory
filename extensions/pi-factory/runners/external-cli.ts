/**
 * pi-factory — ExternalCliRunner (`claude -p`, `agy -p --sandbox`) + CompositeRunner (Slice 2, Pillar 3).
 *
 * Model routing: `cli:claude`, `cli:claude/<model>`, `cli:agy`, `cli:agy/<model>`.
 * Poka-yokes:
 *  - `stdio: ["ignore", "pipe", "pipe"]` (stdin is /dev/null: the child can never block on a prompt),
 *  - `detached: true` + process-group SIGTERM → SIGKILL teardown on wall/idle timeout, abort, and after exit
 *    (grandchildren never linger), `PI_FACTORY_CHILD=1`,
 *  - `model` / `sessionFile` values starting with "-" or containing control characters are rejected before spawn,
 *  - the prompt is always passed after a literal `"--"`, so a prompt starting with "-" cannot inject flags,
 *  - child stderr goes to `stderrLogPath` + a bounded tail, never to the parent TUI,
 *  - 429 / rate-limit / quota / expired OAuth failures classify as `quota_paused`, preserving the session id.
 */

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { AgentRunner, RunOptions, RunnerResult, RunnerStatus, RunnerTelemetry } from "../types.ts";
import { ByteTail, DEFAULT_THINKING, PiRpcRunner, type PiRpcRunnerOptions, STDERR_TAIL_BYTES, isQuotaError, signalGroup } from "./pi-rpc.ts";

export type CliBackend = "claude" | "agy";
export const CLI_BACKENDS: readonly CliBackend[] = ["claude", "agy"];
export const CLI_MODEL_PREFIX = "cli:";
const STDOUT_CAP = 32 * 1024 * 1024;
const CONTROL_RE = /[\x00-\x1f\x7f]/;

export interface CliModelRef {
	backend: CliBackend;
	/** Backend-specific model slug (`--model <slug>`), undefined for the bare backend. */
	model?: string;
}

/** Parse `cli:claude[/<model>]` / `cli:agy[/<model>]`; undefined for anything else (including unknown backends). */
export function parseCliModel(model: string | undefined): CliModelRef | undefined {
	if (!model || !model.startsWith(CLI_MODEL_PREFIX)) return undefined;
	const rest = model.slice(CLI_MODEL_PREFIX.length);
	const slash = rest.indexOf("/");
	const backend = (slash >= 0 ? rest.slice(0, slash) : rest).toLowerCase();
	if (!(CLI_BACKENDS as readonly string[]).includes(backend)) return undefined;
	if (slash < 0) return { backend: backend as CliBackend };
	const slug = rest.slice(slash + 1);
	return { backend: backend as CliBackend, model: slug === "" ? undefined : slug };
}

export class CliArgError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CliArgError";
	}
}

/** Reject values that a CLI parser could read as a flag, or that carry control characters. */
export function assertSafeCliValue(name: string, value: string | undefined): void {
	if (value === undefined) return;
	if (value === "") throw new CliArgError(`${name} must not be empty`);
	if (value.startsWith("-")) throw new CliArgError(`${name} must not start with "-": ${JSON.stringify(value)}`);
	if (CONTROL_RE.test(value)) throw new CliArgError(`${name} must not contain control characters: ${JSON.stringify(value)}`);
}

export interface CliArgsInput {
	prompt: string;
	model?: string;
	sessionFile?: string;
	readOnly?: boolean;
}

/** Exact argv for one headless CLI run (validated; the prompt always follows `"--"`). */
export function buildCliArgs(backend: CliBackend, o: CliArgsInput): string[] {
	assertSafeCliValue("model", o.model);
	assertSafeCliValue("sessionFile", o.sessionFile);
	if (o.prompt.includes("\0")) throw new CliArgError("prompt must not contain NUL bytes");
	const model = o.model ? ["--model", o.model] : [];
	const resume = o.sessionFile ? ["--resume", o.sessionFile] : [];
	if (backend === "claude") {
		return [
			"-p",
			"--output-format",
			"json",
			"--permission-prompts",
			"none",
			...(o.readOnly ? ["--permission-mode", "plan", "--disallowedTools", "Edit", "Write", "NotebookEdit"] : ["--permission-mode", "bypassPermissions"]),
			...model,
			...resume,
			"--",
			o.prompt,
		];
	}
	if (o.readOnly) {
		// In agy print mode, any unapproved Bash inspection (e.g. `git diff` or `node --test`) triggers
		// `CancelCascadeInvocation` with empty stdout instead of returning a tool error. Use `--mode auto`
		// inside `--sandbox` + `allowNonWorkspaceAccess:false`; FactoryEngine's SHA-256 treeDigest enforces
		// fail-closed `DIRTY_MUTATION` if a read-only seat ever mutates a single byte.
		const readOnlySettings = JSON.stringify({ allowNonWorkspaceAccess: false });
		return ["--output-format", "json", "--disable-slash-commands", "--sandbox", "--mode", "auto", "--settings", readOnlySettings, ...model, ...resume, `--print=${o.prompt}`];
	}
	return ["--output-format", "json", "--disable-slash-commands", "--sandbox", "--mode", "auto", ...model, ...resume, `--print=${o.prompt}`];
}

const BIN_ENV: Record<CliBackend, string> = { claude: "PI_FACTORY_CLAUDE_BIN", agy: "PI_FACTORY_AGY_BIN" };

/** `binaryPath` → `$PI_FACTORY_<BACKEND>_BIN` → `~/.local/bin/<backend>` (if executable) → `<backend>` on PATH. */
export function resolveCliBin(backend: CliBackend, explicit?: string, env: NodeJS.ProcessEnv = process.env): string {
	if (explicit) return explicit;
	const fromEnv = env[BIN_ENV[backend]];
	if (fromEnv) return fromEnv;
	const local = path.join(os.homedir(), ".local/bin", backend);
	try {
		fs.accessSync(local, fs.constants.X_OK);
		return local;
	} catch {
		return backend;
	}
}

type Json = Record<string, unknown>;

function isRecord(v: unknown): v is Json {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function num(v: unknown): number {
	return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function str(...vals: unknown[]): string | undefined {
	for (const v of vals) if (typeof v === "string" && v) return v;
	return undefined;
}

export interface ParsedCliOutput {
	/** True when stdout carried a JSON result object. */
	json: boolean;
	text: string;
	sessionId?: string;
	isError: boolean;
	errorText?: string;
	inputTokens: number;
	outputTokens: number;
	totalTokens: number;
	cost: number;
	turns: number;
}

function pickResultObject(v: unknown): Json | undefined {
	if (isRecord(v)) return v;
	if (Array.isArray(v)) {
		const objs = v.filter(isRecord);
		return [...objs].reverse().find((o) => o.type === "result") ?? objs[objs.length - 1];
	}
	return undefined;
}

/**
 * Parse CLI stdout: a JSON object (or array / JSONL whose last `type:"result"` record wins) with
 * `result`/`response`/`text`, `session_id`/`conversation_id`, usage and `is_error`; otherwise plain text.
 */
export function parseCliOutput(stdout: string): ParsedCliOutput {
	const trimmed = stdout.trim();
	let obj: Json | undefined;
	if (trimmed) {
		try {
			obj = pickResultObject(JSON.parse(trimmed));
		} catch {
			const lines = trimmed.split(/\r?\n/).filter((l) => l.trim());
			const recs: Json[] = [];
			for (const l of lines) {
				try {
					const p = JSON.parse(l) as unknown;
					if (isRecord(p)) recs.push(p);
				} catch {
					// not JSONL
				}
			}
			if (recs.length > 0 && recs.length === lines.length) obj = pickResultObject(recs);
		}
	}
	if (!obj) return { json: false, text: stdout.replace(/\s+$/, ""), isError: false, inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: 0, turns: 0 };
	const usage = isRecord(obj.usage) ? obj.usage : isRecord(obj.stats) ? obj.stats : {};
	const inputTokens = num(usage.input_tokens) + num(usage.cache_read_input_tokens) + num(usage.cache_creation_input_tokens) || num(usage.inputTokens) || num(usage.prompt_tokens);
	const outputTokens = num(usage.output_tokens) || num(usage.outputTokens) || num(usage.completion_tokens);
	const totalTokens = num(usage.total_tokens) || num(usage.totalTokens) || inputTokens + outputTokens;
	const cost = num(obj.total_cost_usd) || num(obj.cost_usd) || num(obj.cost) || (isRecord(obj.cost) ? num(obj.cost.total) : 0);
	const text = str(obj.result, obj.response, obj.text) ?? "";
	const errField = isRecord(obj.error) ? str(obj.error.message, obj.error.type) : str(obj.error);
	const isError = obj.is_error === true || obj.isError === true || (typeof obj.subtype === "string" && obj.subtype.startsWith("error")) || (!!errField && !text);
	return {
		json: true,
		text,
		sessionId: str(obj.session_id, obj.conversation_id, obj.sessionId, obj.conversationId),
		isError,
		errorText: isError ? (errField ?? (text || str(obj.subtype) || "CLI reported an error")) : undefined,
		inputTokens,
		outputTokens,
		totalTokens,
		cost,
		turns: num(obj.num_turns),
	};
}

export interface ExternalCliRunnerOptions {
	/** Explicit binary per backend (fixtures), or one binary for every backend. */
	binaryPath?: string | Partial<Record<CliBackend, string>>;
	env?: NodeJS.ProcessEnv;
	defaultTimeoutMs?: number;
	defaultIdleTimeoutMs?: number;
	/** SIGTERM → SIGKILL escalation delay (default 1000ms). */
	killGraceMs?: number;
	onSpawn?: (child: ChildProcess) => void;
}

/** `.js`/`.mjs` fixtures run through the current node; everything else is executed directly. */
function spawnCommand(bin: string, args: string[]): { command: string; argv: string[] } {
	if (/\.(?:m?js)$/i.test(bin)) return { command: process.execPath, argv: [bin, ...args] };
	return { command: bin, argv: args };
}

export class ExternalCliRunner implements AgentRunner {
	private readonly options: ExternalCliRunnerOptions;
	constructor(options: ExternalCliRunnerOptions = {}) {
		this.options = options;
	}

	binaryFor(backend: CliBackend): string {
		const b = this.options.binaryPath;
		const explicit = typeof b === "string" ? b : b?.[backend];
		return resolveCliBin(backend, explicit, { ...process.env, ...this.options.env });
	}

	async run(opts: RunOptions): Promise<RunnerResult> {
		const telemetry: RunnerTelemetry = { turn: 0, activity: "starting", inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: 0 };
		const base = { telemetry, stderrTail: "", exitCode: null, signal: null, sessionFile: opts.sessionFile, sessionId: opts.sessionFile };
		const ref = parseCliModel(opts.model);
		if (!ref) return { ...base, status: "error", text: "", error: `not an external CLI model: ${JSON.stringify(opts.model ?? "")}` };
		let args: string[];
		try {
			args = buildCliArgs(ref.backend, { prompt: opts.prompt, model: ref.model, sessionFile: opts.sessionFile, readOnly: opts.readOnly });
		} catch (err) {
			return { ...base, status: "error", text: "", error: (err as Error).message };
		}
		if (opts.signal?.aborted) return { ...base, status: "aborted", text: "", error: "aborted before start" };

		const timeoutMs = opts.timeoutMs ?? this.options.defaultTimeoutMs ?? 30 * 60_000;
		const idleTimeoutMs = opts.idleTimeoutMs ?? this.options.defaultIdleTimeoutMs ?? 10 * 60_000;
		const graceMs = this.options.killGraceMs ?? 1000;
		const emit = () => {
			try {
				opts.onTelemetry?.({ ...telemetry });
			} catch {
				// listener errors must not break the run
			}
		};

		let stderrLog: fs.WriteStream | undefined;
		if (opts.stderrLogPath) {
			fs.mkdirSync(path.dirname(opts.stderrLogPath), { recursive: true, mode: 0o700 });
			stderrLog = fs.createWriteStream(opts.stderrLogPath, { flags: "a", mode: 0o600 });
			stderrLog.on("error", () => {
				stderrLog = undefined;
			});
		}
		const closeLog = () =>
			new Promise<void>((resolve) => {
				if (!stderrLog) return resolve();
				stderrLog.end(() => resolve());
			});

		const { command, argv } = spawnCommand(this.binaryFor(ref.backend), args);
		let child: ChildProcess;
		try {
			child = spawn(command, argv, {
				cwd: opts.cwd,
				stdio: ["ignore", "pipe", "pipe"],
				detached: true,
				env: { ...process.env, ...this.options.env, PI_FACTORY_CHILD: "1" },
			});
		} catch (err) {
			await closeLog();
			return { ...base, status: "error", text: "", error: `spawn failed: ${(err as Error).message}` };
		}
		this.options.onSpawn?.(child);
		telemetry.turn = 1;
		telemetry.activity = `${ref.backend} -p running`;
		emit();

		const stdoutChunks: Buffer[] = [];
		let stdoutBytes = 0;
		let stdoutTruncated = false;
		const stderrTail = new ByteTail(STDERR_TAIL_BYTES);
		let failure: { status: RunnerStatus; message: string } | undefined;
		let spawnError: string | undefined;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		let exited = false;

		const useSoftDefault = !opts.readOnly && opts.timeoutMs === undefined && this.options.defaultTimeoutMs === undefined;
		const extensionChunkMs = opts.progressPolicy?.extensionChunkMs ?? (useSoftDefault ? 15 * 60_000 : 0);
		const maxWallMs = Math.max(timeoutMs, opts.progressPolicy?.maxTimeoutMs ?? (useSoftDefault ? 60 * 60_000 : timeoutMs));
		const gitSnap = (): string => {
			try {
				return execFileSync("git", ["-C", opts.cwd, "--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-uall"], {
					encoding: "utf8",
					timeout: 3000,
					stdio: ["ignore", "pipe", "ignore"],
				});
			} catch {
				return "";
			}
		};
		let lastSnap = extensionChunkMs > 0 ? gitSnap() : "";
		let elapsedBudgetMs = timeoutMs;
		const terminate = (status: RunnerStatus, message: string) => {
			if (failure || exited) return;
			failure = { status, message };
			signalGroup(child, "SIGTERM");
			killTimer = setTimeout(() => signalGroup(child, "SIGKILL"), graceMs);
		};
		let wallTimer: ReturnType<typeof setTimeout>;
		const onCliCheckpoint = () => {
			if (exited || failure) return;
			if (extensionChunkMs > 0 && elapsedBudgetMs < maxWallMs) {
				const cur = gitSnap();
				if (cur !== lastSnap) {
					lastSnap = cur;
					const grant = Math.min(extensionChunkMs, maxWallMs - elapsedBudgetMs);
					elapsedBudgetMs += grant;
					telemetry.activity = `checkpoint extended (+${Math.max(1, Math.round(grant / 60_000))}m)`;
					emit();
					wallTimer = setTimeout(onCliCheckpoint, grant);
					return;
				}
			}
			terminate("timeout", `wall-clock timeout after ${elapsedBudgetMs}ms`);
		};
		wallTimer = setTimeout(onCliCheckpoint, timeoutMs);
		let idleTimer: ReturnType<typeof setTimeout> | undefined;
		const bumpIdle = () => {
			if (idleTimer) clearTimeout(idleTimer);
			if (exited) return;
			idleTimer = setTimeout(() => terminate("timeout", `idle timeout: no output for ${idleTimeoutMs}ms`), idleTimeoutMs);
		};
		bumpIdle();
		const onAbort = () => terminate("aborted", "aborted");
		opts.signal?.addEventListener("abort", onAbort, { once: true });

		child.stdout?.on("data", (chunk: Buffer) => {
			bumpIdle();
			if (stdoutBytes + chunk.length > STDOUT_CAP) {
				stdoutTruncated = true;
				return;
			}
			stdoutChunks.push(chunk);
			stdoutBytes += chunk.length;
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			bumpIdle();
			stderrTail.push(chunk);
			stderrLog?.write(chunk);
		});

		let drainTimer: ReturnType<typeof setTimeout> | undefined;
		const { code, sig } = await new Promise<{ code: number | null; sig: string | null }>((resolve) => {
			let done = false;
			let exitCodeSeen: number | null = null;
			let exitSigSeen: string | null = null;
			child.on("error", (err) => {
				spawnError = err.message;
				if (!done) {
					done = true;
					resolve({ code: null, sig: null });
				}
			});
			child.on("exit", (c, s) => {
				exitCodeSeen = c;
				exitSigSeen = s;
				// If a descendant process holds stdout/stderr open after the CLI leader exits, `close` would
				// never fire. Give pipes 50ms to flush buffered leader bytes, then reap the process group.
				drainTimer = setTimeout(() => {
					signalGroup(child, "SIGKILL");
					if (!done) {
						done = true;
						resolve({ code: exitCodeSeen, sig: exitSigSeen });
					}
				}, 50);
			});
			child.on("close", (c, s) => {
				if (drainTimer) clearTimeout(drainTimer);
				if (!done) {
					done = true;
					resolve({ code: c ?? exitCodeSeen, sig: s ?? exitSigSeen });
				}
			});
		});
		exited = true;
		if (drainTimer) clearTimeout(drainTimer);
		clearTimeout(wallTimer);
		if (idleTimer) clearTimeout(idleTimer);
		if (killTimer) clearTimeout(killTimer);
		opts.signal?.removeEventListener("abort", onAbort);
		// Reap any detached grandchildren still in the child's process group.
		try {
			if (child.pid) process.kill(-child.pid, "SIGKILL");
		} catch {
			// group already gone
		}
		await closeLog();

		const stdout = Buffer.concat(stdoutChunks).toString("utf8");
		const parsed = parseCliOutput(stdout);
		const stderrText = stderrTail.toString();
		telemetry.inputTokens = parsed.inputTokens;
		telemetry.outputTokens = parsed.outputTokens;
		telemetry.totalTokens = parsed.totalTokens;
		telemetry.cost = parsed.cost;
		if (parsed.turns) telemetry.turn = parsed.turns;
		const sessionId = parsed.sessionId ?? opts.sessionFile;
		if (sessionId) {
			telemetry.sessionId = sessionId;
			telemetry.sessionFile = sessionId;
		}

		let status: RunnerStatus = "ok";
		let error: string | undefined;
		if (failure) {
			status = failure.status;
			error = failure.message;
		} else if (spawnError) {
			status = "error";
			error = `spawn error: ${spawnError}`;
		} else if (code !== 0 || parsed.isError) {
			const detail = parsed.errorText ?? (parsed.json ? undefined : parsed.text.slice(-2000)) ?? "";
			const msg = `${ref.backend} exited with code ${code}${sig ? ` (signal ${sig})` : ""}${detail ? `: ${detail}` : ""}`;
			const quota = [parsed.errorText, parsed.json ? "" : parsed.text, stderrText].find((m) => isQuotaError(m));
			status = quota ? "quota_paused" : "error";
			error = quota ? `${ref.backend} quota/auth paused: ${(quota.length > 600 ? quota.slice(-600) : quota).trim()}` : msg;
		} else if (stdoutTruncated) {
			status = "error";
			error = `stdout exceeded ${STDOUT_CAP} bytes`;
		}
		telemetry.activity = status === "ok" ? "done" : status;
		emit();
		return {
			status,
			text: status === "ok" ? parsed.text : "",
			sessionId,
			sessionFile: sessionId,
			telemetry: { ...telemetry },
			error,
			stderrTail: stderrText,
			exitCode: code,
			signal: sig,
		};
	}
}

export interface CompositeRunnerOptions {
	/** Runner for `cli:*` models (default: a new ExternalCliRunner). */
	cli?: AgentRunner;
	/** Runner for every other model (default: a new PiRpcRunner). */
	pi?: AgentRunner;
	cliOptions?: ExternalCliRunnerOptions;
	piOptions?: PiRpcRunnerOptions;
}

/** Routes `cli:*` models to the external CLI runner and everything else to pi RPC. */
export class CompositeRunner implements AgentRunner {
	readonly cli: AgentRunner;
	readonly pi: AgentRunner;
	constructor(opts: CompositeRunnerOptions = {}) {
		this.cli = opts.cli ?? new ExternalCliRunner(opts.cliOptions);
		this.pi = opts.pi ?? new PiRpcRunner({ defaultThinking: DEFAULT_THINKING, ...opts.piOptions });
	}

	run(opts: RunOptions): Promise<RunnerResult> {
		return opts.model?.startsWith(CLI_MODEL_PREFIX) ? this.cli.run(opts) : this.pi.run(opts);
	}
}
