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

import type { AgentRunner, RunOptions, RunnerResult, RunnerStatus, RunnerTelemetry } from "../types.ts";

export const STDERR_TAIL_BYTES = 8 * 1024;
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

export class PiRpcRunner implements AgentRunner {
	readonly piBin: string;
	private readonly options: PiRpcRunnerOptions;
	constructor(options: PiRpcRunnerOptions = {}) {
		this.options = options;
		this.piBin = resolvePiBin(options.piBin);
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
				env: { ...process.env, ...this.options.env, PI_FACTORY_CHILD: "1" },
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
