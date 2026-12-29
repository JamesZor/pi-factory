/**
 * pi-factory — AgyRunner, ClaudeCliRunner, CodexCliRunner, ExternalCliRunner (`claude -p`, `codex exec`, `agy -p --sandbox`)
 * + CompositeRunner (Slice 2, Pillar 3; E6-02 RegisteredRunner probes).
 *
 * Model routing: `cli:claude[/<model>[:<effort>]]`, `cli:codex[/<model>[:<effort>]]`, `cli:agy[/<model>]`.
 * Poka-yokes:
 *  - probes and short `cli:agy` runs get stdin from /dev/null, so the child can never block on a prompt;
 *    `claude` and `codex` prompts are always piped as raw text followed by EOF, never placed in argv;
 *    oversized `cli:agy` prompts (> `AGY_PRINT_ARG_MAX_BYTES` UTF-8 for `--print=<prompt>\0`) instead pipe a single
 *    `stream-json` user message on stdin followed by EOF to avoid Linux `E2BIG` on single argv entries,
 *  - `detached: true` + process-group SIGTERM → SIGKILL teardown on wall/idle timeout, abort, and after exit
 *    (grandchildren never linger), `PI_FACTORY_CHILD=1`,
 *  - `model` / `sessionFile` values starting with "-" or containing control characters are rejected before spawn,
 *  - short `agy` prompts use `--print=<prompt>`; oversized `agy` prompts
 *    are never placed in argv/env/temp files and cannot inject CLI flags,
 *  - child stderr goes to `stderrLogPath` + a bounded tail, never to the parent TUI,
 *  - 429 / rate-limit / quota / expired OAuth failures classify as `quota_paused`, preserving the session id,
 *  - all `listModels()` / `checkQuota()` probe subprocesses use no-shell spawn, `detached: true`, bounded timeout,
 *    process-group teardown, `PI_FACTORY_CHILD=1`, and fail-open reporting with sanitized diagnostics.
 */

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type {
	AgentRunner,
	AuthStatus,
	Family,
	ModelInfo,
	ProbeOptions,
	QuotaReport,
	QuotaWindow,
	QuotaWindowStatus,
	RegisteredRunner,
	RunOptions,
	RunnerResult,
	RunnerStatus,
	RunnerTelemetry,
	ThinkingLevel,
} from "../types.ts";
import {
	ClaudeStreamParser,
	type CliStreamParser,
	CodexStreamParser,
	type CodexUsage,
	type Json,
	PROBE_ANSI_RE,
	type ParsedCliOutput,
	extractExplicitError,
	extractUsage,
	isRecord,
	num,
	sanitizeBrief,
	str,
	summarizeToolParams,
} from "./cli-streams.ts";
import { ByteTail, DEFAULT_THINKING, PiRpcRunner, type PiRpcRunnerOptions, STDERR_TAIL_BYTES, isQuotaError, signalGroup, stripThinkingSuffix, workerEnv } from "./pi-rpc.ts";
import { DEFAULT_PROBE_TIMEOUT_MS, sanitizeDiagnostic } from "./registry.ts";

export type CliBackend = "claude" | "codex" | "agy";
export const CLI_BACKENDS: readonly CliBackend[] = ["claude", "codex", "agy"];
export const CLI_MODEL_PREFIX = "cli:";
const STDOUT_CAP = 32 * 1024 * 1024;
const CONTROL_RE = /[\x00-\x1f\x7f]/;

export interface CliModelRef {
	backend: CliBackend;
	/** Backend-specific model slug (`--model <slug>`), undefined for the bare backend. */
	model?: string;
	/** Effort from a `:<level>` suffix (`cli:claude/opus:high`). Not used by `agy`, whose slugs carry their own effort. */
	effort?: ThinkingLevel;
}

/** Parse `cli:claude[/<model>]`, `cli:codex[/<model>]` or `cli:agy[/<model>]`; undefined for anything else. */
export function parseCliModel(model: string | undefined): CliModelRef | undefined {
	if (!model || !model.startsWith(CLI_MODEL_PREFIX)) return undefined;
	const rest = model.slice(CLI_MODEL_PREFIX.length);
	const slash = rest.indexOf("/");
	const backend = (slash >= 0 ? rest.slice(0, slash) : rest).toLowerCase();
	if (!(CLI_BACKENDS as readonly string[]).includes(backend)) return undefined;
	if (slash < 0) return { backend: backend as CliBackend };
	const slug = rest.slice(slash + 1);
	if (backend !== "agy") {
		const { base, thinking } = stripThinkingSuffix(slug);
		if (thinking) return { backend: backend as CliBackend, model: base, effort: thinking as ThinkingLevel };
	}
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
	/** `claude` / `codex` only; omitted means the CLI's own default. */
	effort?: ThinkingLevel;
	/** `codex` only: working root, so a resumed thread cannot fall back to its original directory. */
	cwd?: string;
}

const EFFORT_LEVELS: ReadonlySet<string> = new Set<ThinkingLevel>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

/** Both CLIs accept low..max. Neither can switch reasoning off, so `off` and `minimal` mean the lowest level. */
function effortArgs(effort: ThinkingLevel | undefined): string[] {
	if (!effort) return [];
	if (!EFFORT_LEVELS.has(effort)) throw new CliArgError(`unknown effort level ${JSON.stringify(effort)}; use ${[...EFFORT_LEVELS].join(", ")}`);
	return ["--effort", effort === "off" || effort === "minimal" ? "low" : effort];
}

export interface CliInvocation {
	args: string[];
	/** Written to stdin followed by EOF: the raw prompt (`claude`, `codex`) or one NDJSON user message (oversized `agy`). */
	stdin?: string;
}

/**
 * Conservative UTF-8 byte cap for `agy`'s single `--print=<prompt>` argv entry (including `--print=`
 * and trailing NUL), leaving >8 KiB headroom below Linux's 128 KiB `MAX_ARG_STRLEN`.
 */
export const AGY_PRINT_ARG_MAX_BYTES = 120 * 1024;
const AGY_PRINT_ARG_OVERHEAD_BYTES = Buffer.byteLength("--print=", "utf8") + 1;

function shouldUseAgyStdin(prompt: string): boolean {
	return Buffer.byteLength(prompt, "utf8") + AGY_PRINT_ARG_OVERHEAD_BYTES > AGY_PRINT_ARG_MAX_BYTES;
}

/**
 * Exact argv (and optional NDJSON stdin payload) for one headless CLI run.
 * Validates `model`, `sessionFile`, and NUL bytes in `prompt`.
 * For `cli:agy` prompts whose UTF-8 `--print=<prompt>\0` entry exceeds `AGY_PRINT_ARG_MAX_BYTES`,
 * switches to `--input-format stream-json --output-format stream-json` without `--print`/`-p` and
 * returns a single `{"event":"user","message":{"content":prompt}}\n` stdin payload.
 */
export function buildCliInvocation(backend: CliBackend, o: CliArgsInput): CliInvocation {
	assertSafeCliValue("model", o.model);
	assertSafeCliValue("sessionFile", o.sessionFile);
	if (o.prompt.includes("\0")) throw new CliArgError("prompt must not contain NUL bytes");
	const model = o.model ? ["--model", o.model] : [];
	const resume = o.sessionFile ? ["--resume", o.sessionFile] : [];
	if (backend === "claude") {
		return {
			args: [
				"-p",
				// stream-json gives live progress and keeps the idle timer alive; with -p it requires --verbose.
				"--output-format",
				"stream-json",
				"--verbose",
				"--permission-prompts",
				"none",
				...(o.readOnly ? ["--permission-mode", "plan", "--disallowedTools", "Edit", "Write", "NotebookEdit"] : ["--permission-mode", "bypassPermissions"]),
				...model,
				...effortArgs(o.effort),
				...resume,
			],
			stdin: o.prompt,
		};
	}
	if (backend === "codex") {
		return {
			args: [
				"exec",
				...(o.cwd ? ["-C", path.resolve(o.cwd)] : []),
				// pi-factory chooses the directory itself, and v2 attempt directories are not Git checkouts.
				"--skip-git-repo-check",
				"--sandbox",
				o.readOnly ? "read-only" : "workspace-write",
				"--json",
				...model,
				...effortArgs(o.effort),
				...(o.sessionFile ? ["resume", o.sessionFile] : []),
				"-",
			],
			stdin: o.prompt,
		};
	}
	// In agy print mode, any unapproved Bash inspection (e.g. `git diff` or `node --test`) triggers
	// `CancelCascadeInvocation` with empty stdout instead of returning a tool error. Use `--mode auto`
	// inside `--sandbox` + `allowNonWorkspaceAccess:false`; FactoryEngine's SHA-256 treeDigest enforces
	// fail-closed `DIRTY_MUTATION` if a read-only seat ever mutates a single byte.
	const settings = o.readOnly ? ["--settings", JSON.stringify({ allowNonWorkspaceAccess: false })] : [];
	if (shouldUseAgyStdin(o.prompt)) {
		return {
			args: ["--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands", "--sandbox", "--mode", "auto", ...settings, ...model, ...resume],
			stdin: `${JSON.stringify({ event: "user", message: { content: o.prompt } })}\n`,
		};
	}
	return {
		args: ["--output-format", "stream-json", "--disable-slash-commands", "--sandbox", "--mode", "auto", ...settings, ...model, ...resume, `--print=${o.prompt}`],
	};
}

/** For argv-only callers. Never return a command that silently drops the prompt. */
export function buildCliArgs(backend: CliBackend, o: CliArgsInput): string[] {
	const invocation = buildCliInvocation(backend, o);
	if (invocation.stdin !== undefined) throw new CliArgError(`this ${backend} prompt requires stdin; use buildCliInvocation instead`);
	return invocation.args;
}

const BIN_ENV: Record<CliBackend, string> = {
	claude: "PI_FACTORY_CLAUDE_BIN",
	codex: "PI_FACTORY_CODEX_BIN",
	agy: "PI_FACTORY_AGY_BIN",
};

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

export type { ParsedCliOutput } from "./cli-streams.ts";

const MAX_STREAM_LINE_CHARS = 4 * 1024 * 1024;
const RECONSTRUCT_TEXT_CAP = 4 * 1024 * 1024;

function isAgyStreamEvent(rec: Json): boolean {
	if (typeof rec.event !== "string") return false;
	if (rec.event === "init") return isRecord(rec.init) || typeof rec.conversation_id === "string";
	if (rec.event === "step_update") return isRecord(rec.step_update);
	if (rec.event === "result") return isRecord(rec.result);
	if (rec.event === "error") return rec.error !== undefined || typeof rec.message === "string";
	return false;
}

/**
 * Bounded UTF-8 streaming line splitter for `agy --output-format stream-json`.
 * Safely handles multi-byte UTF-8 and line boundaries split across chunks, flushes trailing partial lines
 * on `end()`, and drops oversized single lines (> `maxLineChars`) without buffering unbounded memory.
 */
class BoundedLineSplitter {
	private readonly decoder = new TextDecoder("utf-8");
	private readonly onLine: (line: string) => void;
	private readonly maxLineChars: number;
	private buffer: string;
	private droppingLine: boolean;
	private droppedLines: number;

	constructor(onLine: (line: string) => void, maxLineChars: number = MAX_STREAM_LINE_CHARS) {
		this.onLine = onLine;
		this.maxLineChars = maxLineChars;
		this.buffer = "";
		this.droppingLine = false;
		this.droppedLines = 0;
	}

	droppedCount(): number {
		return this.droppedLines;
	}

	push(chunk: Uint8Array): void {
		const text = this.decoder.decode(chunk, { stream: true });
		if (text) this.append(text);
	}

	end(): void {
		const tail = this.decoder.decode();
		if (tail) this.append(tail);
		if (!this.droppingLine && this.buffer.length > 0) {
			const rest = this.buffer.endsWith("\r") ? this.buffer.slice(0, -1) : this.buffer;
			this.buffer = "";
			if (rest) this.onLine(rest);
		} else {
			this.buffer = "";
			this.droppingLine = false;
		}
	}

	private append(text: string): void {
		let start = 0;
		while (start < text.length) {
			const nl = text.indexOf("\n", start);
			if (nl === -1) {
				if (!this.droppingLine) {
					const piece = text.slice(start);
					if (this.buffer.length + piece.length > this.maxLineChars) {
						this.buffer = "";
						this.droppingLine = true;
						this.droppedLines += 1;
					} else {
						this.buffer += piece;
					}
				}
				return;
			}
			if (this.droppingLine) {
				this.droppingLine = false;
				this.buffer = "";
			} else {
				const piece = text.slice(start, nl);
				if (this.buffer.length + piece.length <= this.maxLineChars) {
					let line = this.buffer + piece;
					this.buffer = "";
					if (line.endsWith("\r")) line = line.slice(0, -1);
					if (line) this.onLine(line);
				} else {
					this.buffer = "";
					this.droppedLines += 1;
				}
			}
			start = nl + 1;
		}
	}
}

/**
 * Incremental parser for `agy --output-format stream-json` NDJSON events.
 * Shared between live streaming in `executeCliRun` and batch parsing in `parseCliOutput`.
 */
class AgyStreamParser implements CliStreamParser {
	private seenEvents: number;
	private sessionId: string | undefined;
	private readonly seenToolSteps: Set<number>;
	private toolCount: number;
	private readonly seenResponseSteps: Set<number>;
	private readonly stepUsage: Map<number, { inputTokens: number; outputTokens: number; totalTokens: number }>;
	private syntheticIdx: number;
	private readonly stepDeltas: Map<number, string>;
	private lastDeltaStepKey: number | undefined;
	private reconstructedChars: number;
	private readonly stepLastActivity: Map<number, string>;
	private resultObj: Json | undefined;
	private streamError: string | undefined;
	private inputTokens: number;
	private outputTokens: number;
	private totalTokens: number;
	private cost: number;
	private turns: number;

	constructor() {
		this.seenEvents = 0;
		this.sessionId = undefined;
		this.seenToolSteps = new Set<number>();
		this.toolCount = 0;
		this.seenResponseSteps = new Set<number>();
		this.stepUsage = new Map<number, { inputTokens: number; outputTokens: number; totalTokens: number }>();
		this.syntheticIdx = -1;
		this.stepDeltas = new Map<number, string>();
		this.lastDeltaStepKey = undefined;
		this.reconstructedChars = 0;
		this.stepLastActivity = new Map<number, string>();
		this.resultObj = undefined;
		this.streamError = undefined;
		this.inputTokens = 0;
		this.outputTokens = 0;
		this.totalTokens = 0;
		this.cost = 0;
		this.turns = 0;
	}

	hasEvents(): boolean {
		return this.seenEvents > 0;
	}

	hasResult(): boolean {
		return this.resultObj !== undefined;
	}

	private sumStepUsage(): { inputTokens: number; outputTokens: number; totalTokens: number } {
		let inputTokens = 0;
		let outputTokens = 0;
		let totalTokens = 0;
		for (const u of this.stepUsage.values()) {
			inputTokens += u.inputTokens;
			outputTokens += u.outputTokens;
			totalTokens += u.totalTokens;
		}
		return { inputTokens, outputTokens, totalTokens };
	}

	private syncTelemetryTotals(telemetry: RunnerTelemetry): void {
		telemetry.inputTokens = this.inputTokens;
		telemetry.outputTokens = this.outputTokens;
		telemetry.totalTokens = this.totalTokens;
		telemetry.cost = this.cost;
		if (this.turns > 0) telemetry.turn = this.turns;
		if (this.sessionId) {
			telemetry.sessionId = this.sessionId;
			telemetry.sessionFile = this.sessionId;
		}
	}

	/** Consume one parsed JSON record. Returns true if `telemetry` was meaningfully updated and should be emitted. */
	consume(rec: Json, telemetry?: RunnerTelemetry): boolean {
		if (!isAgyStreamEvent(rec)) return false;
		this.seenEvents += 1;

		if (rec.event === "init") {
			const initObj = isRecord(rec.init) ? rec.init : undefined;
			const convId = str(rec.conversation_id, initObj?.conversation_id, rec.session_id);
			if (convId) this.sessionId = convId;
			const model = str(initObj?.model);
			const modelTag = model ? sanitizeBrief(model, 40) : "";
			if (telemetry) {
				this.syncTelemetryTotals(telemetry);
				telemetry.toolName = undefined;
				telemetry.activity = modelTag ? `agy initialized (${modelTag})` : "agy initialized";
			}
			return true;
		}

		if (rec.event === "step_update" && isRecord(rec.step_update)) {
			const su = rec.step_update;
			const convId = str(su.conversation_id, rec.conversation_id);
			let sessionDiscovered = false;
			if (convId && !this.sessionId) {
				this.sessionId = convId;
				sessionDiscovered = true;
			}
			const stepIndex = typeof su.step_index === "number" && Number.isFinite(su.step_index) ? su.step_index : undefined;
			const stepType = typeof su.step_type === "string" ? su.step_type : "";
			const state = typeof su.state === "string" ? su.state.toUpperCase() : "";

			if (stepType === "tool") {
				const rawName = str(su.tool_name, isRecord(su.tool_info) ? su.tool_info.name : undefined) ?? "tool";
				const toolName = sanitizeBrief(rawName, 40) || "tool";
				let isNewToolStep = false;
				if (stepIndex !== undefined) {
					if (!this.seenToolSteps.has(stepIndex)) {
						this.seenToolSteps.add(stepIndex);
						this.toolCount += 1;
						isNewToolStep = true;
					}
				} else if (state !== "DONE" && state !== "ERROR" && state !== "FAILED") {
					this.toolCount += 1;
					isNewToolStep = true;
				}
				const params = isRecord(su.tool_info) ? su.tool_info.parameters : undefined;
				const summary = summarizeToolParams(params);
				const isTerminal = state === "DONE" || state === "ERROR" || state === "FAILED";
				const nextActivity = isTerminal
					? `tool #${this.toolCount} ${toolName} ${state === "DONE" ? "done" : "failed"}`
					: sanitizeBrief(summary ? `tool #${this.toolCount} ${toolName}: ${summary}` : `tool #${this.toolCount} ${toolName}`, 96);

				if (telemetry) {
					this.syncTelemetryTotals(telemetry);
					const prevActivity = stepIndex !== undefined ? this.stepLastActivity.get(stepIndex) : undefined;
					if (stepIndex !== undefined) this.stepLastActivity.set(stepIndex, nextActivity);
					if (isTerminal) {
						telemetry.toolName = undefined;
					} else {
						telemetry.toolName = toolName;
					}
					const changed = isNewToolStep || sessionDiscovered || isTerminal || nextActivity !== prevActivity;
					telemetry.activity = nextActivity;
					return changed;
				}
				return true;
			}

			if (stepType === "agent_response") {
				let isNewStep = false;
				if (stepIndex !== undefined) {
					if (!this.seenResponseSteps.has(stepIndex)) {
						this.seenResponseSteps.add(stepIndex);
						isNewStep = true;
					}
				} else if (state === "DONE" || (state === "ACTIVE" && this.seenResponseSteps.size === 0)) {
					this.seenResponseSteps.add(this.syntheticIdx--);
					isNewStep = true;
				}
				this.turns = Math.max(this.turns, this.seenResponseSteps.size);

				if (typeof su.text_delta === "string" && su.text_delta.length > 0) {
					const key = stepIndex ?? -1;
					const prev = this.stepDeltas.get(key) ?? "";
					if (this.reconstructedChars + su.text_delta.length <= RECONSTRUCT_TEXT_CAP) {
						this.stepDeltas.set(key, prev + su.text_delta);
						this.reconstructedChars += su.text_delta.length;
						this.lastDeltaStepKey = key;
					}
				}

				let usageChanged = false;
				if (isRecord(su.usage)) {
					const u = extractUsage(su.usage);
					if (u.inputTokens > 0 || u.outputTokens > 0 || u.totalTokens > 0) {
						const key = stepIndex ?? this.syntheticIdx--;
						this.stepUsage.set(key, u);
						const sums = this.sumStepUsage();
						if (sums.inputTokens !== this.inputTokens || sums.outputTokens !== this.outputTokens || sums.totalTokens !== this.totalTokens) {
							this.inputTokens = sums.inputTokens;
							this.outputTokens = sums.outputTokens;
							this.totalTokens = sums.totalTokens;
							usageChanged = true;
						}
					}
				}

				const nextActivity =
					state === "DONE"
						? `turn ${this.turns} done`
						: typeof su.text_delta === "string" && su.text_delta.length > 0
							? "responding..."
							: "thinking...";

				if (telemetry) {
					this.syncTelemetryTotals(telemetry);
					telemetry.toolName = undefined;
					const prevActivity = stepIndex !== undefined ? this.stepLastActivity.get(stepIndex) : undefined;
					if (stepIndex !== undefined) this.stepLastActivity.set(stepIndex, nextActivity);
					const changed = isNewStep || usageChanged || sessionDiscovered || nextActivity !== prevActivity;
					if (changed) telemetry.activity = nextActivity;
					return changed;
				}
				return true;
			}

			if (sessionDiscovered && telemetry) {
				this.syncTelemetryTotals(telemetry);
				return true;
			}
			return false;
		}

		if (rec.event === "result" && isRecord(rec.result)) {
			const r = rec.result;
			this.resultObj = r;
			const convId = str(r.conversation_id, rec.conversation_id, r.session_id, rec.session_id);
			if (convId) this.sessionId = convId;
			const numTurns = num(r.num_turns);
			if (numTurns > 0) this.turns = numTurns;
			if (isRecord(r.usage)) {
				const u = extractUsage(r.usage);
				if (u.inputTokens > 0 || u.outputTokens > 0 || u.totalTokens > 0) {
					this.inputTokens = u.inputTokens;
					this.outputTokens = u.outputTokens;
					this.totalTokens = u.totalTokens;
				}
			}
			const cost = num(r.total_cost_usd) || num(r.cost_usd) || num(r.cost) || (isRecord(r.cost) ? num(r.cost.total) : 0);
			if (cost > 0) this.cost = cost;
			if (telemetry) {
				this.syncTelemetryTotals(telemetry);
				telemetry.toolName = undefined;
				telemetry.activity = "result received";
			}
			return true;
		}

		if (rec.event === "error") {
			const convId = str(rec.conversation_id, rec.session_id);
			if (convId) this.sessionId = convId;
			const explicit = extractExplicitError(rec);
			this.streamError = explicit.text ?? str(rec.message, rec.detail) ?? "CLI reported an error";
			if (telemetry) {
				this.syncTelemetryTotals(telemetry);
				telemetry.toolName = undefined;
				telemetry.activity = "error";
			}
			return true;
		}

		return false;
	}

	toParsedOutput(): ParsedCliOutput {
		const r = this.resultObj;
		const reconstructed = this.lastDeltaStepKey !== undefined ? (this.stepDeltas.get(this.lastDeltaStepKey) ?? "") : "";
		const responseText = r ? str(r.response, r.result, r.text) : undefined;
		const text = responseText ?? reconstructed;
		const resultErr = r ? extractExplicitError(r) : { hasError: false, text: undefined };
		const rawStatus = r ? str(r.status) : undefined;
		const statusUpper = rawStatus?.toUpperCase();
		const nonSuccessStatus = Boolean(statusUpper && statusUpper !== "SUCCESS" && statusUpper !== "OK");
		const isError = Boolean(
			resultErr.hasError ||
				this.streamError ||
				r?.is_error === true ||
				r?.isError === true ||
				(typeof r?.subtype === "string" && r.subtype.startsWith("error")) ||
				nonSuccessStatus,
		);
		const errorText = isError
			? (resultErr.text ?? this.streamError ?? (r ? str(r.message) : undefined) ?? (text || rawStatus || (r ? str(r.subtype) : undefined) || "CLI reported an error"))
			: undefined;
		return {
			json: true,
			text,
			sessionId: this.sessionId,
			isError,
			errorText,
			inputTokens: this.inputTokens,
			outputTokens: this.outputTokens,
			totalTokens: this.totalTokens,
			cost: this.cost,
			turns: this.turns,
		};
	}
}

function parseAgyStreamFromStdout(stdout: string): { parser: AgyStreamParser; unparsedLines: number } {
	const parser = new AgyStreamParser();
	let unparsedLines = 0;
	for (const rawLine of stdout.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		try {
			const parsed = JSON.parse(line) as unknown;
			if (isRecord(parsed)) parser.consume(parsed);
			else unparsedLines += 1;
		} catch {
			unparsedLines += 1;
		}
	}
	return { parser, unparsedLines };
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
 * Parse CLI stdout: `agy --output-format stream-json` NDJSON, a JSON object (or array / JSONL whose
 * last `type:"result"` record wins) with `result`/`response`/`text`, `session_id`/`conversation_id`,
 * usage and `is_error`; otherwise plain text.
 */
export function parseCliOutput(stdout: string): ParsedCliOutput {
	const trimmed = stdout.trim();
	let obj: Json | undefined;
	if (trimmed) {
		try {
			const parsed = JSON.parse(trimmed) as unknown;
			if (isRecord(parsed) && isAgyStreamEvent(parsed)) {
				const agy = new AgyStreamParser();
				agy.consume(parsed);
				return agy.toParsedOutput();
			}
			if (Array.isArray(parsed)) {
				const objs = parsed.filter(isRecord);
				if (objs.some(isAgyStreamEvent)) {
					const agy = new AgyStreamParser();
					for (const rec of objs) agy.consume(rec);
					return agy.toParsedOutput();
				}
			}
			obj = pickResultObject(parsed);
		} catch {
			const lines = trimmed.split(/\r?\n/).filter((l) => l.trim());
			const recs: Json[] = [];
			for (const l of lines) {
				try {
					const p = JSON.parse(l) as unknown;
					if (isRecord(p)) recs.push(p);
				} catch {
					// not JSONL (or truncated trailing line)
				}
			}
			if (recs.some(isAgyStreamEvent)) {
				const agy = new AgyStreamParser();
				for (const rec of recs) agy.consume(rec);
				return agy.toParsedOutput();
			}
			if (recs.length > 0 && recs.length === lines.length) obj = pickResultObject(recs);
		}
	}
	if (!obj) return { json: false, text: stdout.replace(/\s+$/, ""), isError: false, inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: 0, turns: 0 };
	const usage = isRecord(obj.usage) ? obj.usage : isRecord(obj.stats) ? obj.stats : {};
	const { inputTokens, outputTokens, totalTokens } = extractUsage(usage);
	const cost = num(obj.total_cost_usd) || num(obj.cost_usd) || num(obj.cost) || (isRecord(obj.cost) ? num(obj.cost.total) : 0);
	const text = str(obj.result, obj.response, obj.text) ?? "";
	const explicitErr = extractExplicitError(obj);
	const isError = obj.is_error === true || obj.isError === true || (typeof obj.subtype === "string" && obj.subtype.startsWith("error")) || explicitErr.hasError;
	return {
		json: true,
		text,
		sessionId: str(obj.session_id, obj.conversation_id, obj.sessionId, obj.conversationId),
		isError,
		errorText: isError ? (explicitErr.text ?? (text || str(obj.subtype) || "CLI reported an error")) : undefined,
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
	/** Default timeout in ms for `listModels()` / `checkQuota()` probe subprocesses (default `DEFAULT_PROBE_TIMEOUT_MS`). */
	defaultProbeTimeoutMs?: number;
	/** SIGTERM → SIGKILL escalation delay (default 1000ms). */
	killGraceMs?: number;
	/** SIGTERM → SIGKILL escalation delay for probe subprocesses (default 200ms). */
	probeKillGraceMs?: number;
	onSpawn?: (child: ChildProcess) => void;
	/** Injectable clock for deterministic timestamps (default `() => Date.now()`). */
	now?: () => number;
}

export interface CliRunnerOptions {
	/** Explicit binary path (fixtures or custom executable). */
	binaryPath?: string;
	env?: NodeJS.ProcessEnv;
	defaultTimeoutMs?: number;
	defaultIdleTimeoutMs?: number;
	/** Default timeout in ms for `listModels()` / `checkQuota()` probe subprocesses (default `DEFAULT_PROBE_TIMEOUT_MS`). */
	defaultProbeTimeoutMs?: number;
	/** SIGTERM → SIGKILL escalation delay (default 1000ms). */
	killGraceMs?: number;
	/** SIGTERM → SIGKILL escalation delay for probe subprocesses (default 200ms). */
	probeKillGraceMs?: number;
	onSpawn?: (child: ChildProcess) => void;
	/** Injectable clock for deterministic timestamps (default `() => Date.now()`). */
	now?: () => number;
}

const PROBE_STDOUT_CAP = 2 * 1024 * 1024;
const VALID_SLUG_RE = /^[a-z0-9][a-z0-9._-]*$/i;
const HEADER_TOKENS = new Set(["id", "model", "models", "slug", "name"]);

const CLAUDE_AUTH_NEGATIVE_RE =
	/\b(?:not[_ -]?(?:logged[_ -]?in|signed[_ -]?in|authenticated)|logged[_ -]?out|signed[_ -]?out|unauthenticated|must be (?:logged[_ -]?in|signed[_ -]?in|authenticated)|(?:logged[_ -]?in|signed[_ -]?in|authenticated)\s*(?:[:=]\s*|\(\s*)(?:false|no|0|none|off|disabled|expired|revoked|invalid|failed|unauthenticated)\b|no (?:active )?(?:credentials?|auth(?:entication)?|login|api[ _-]?key|subscription)|missing (?:credentials?|auth(?:entication)?|api[ _-]?key)|please (?:log ?in|sign ?in)|login required|sign[- ]?in required|subscription required|token expired|session expired|auth(?:entication)? (?:required|expired|missing|invalid))\b|\(\s*(?:false|no|0|none|off|disabled|expired|revoked|invalid|failed|unauthenticated|logged[_ -]?out|signed[_ -]?out)\s*\)/i;
const CLAUDE_AUTH_AFFIRMATIVE_PAREN = "(?:claude\\.ai|oauth|api[ _-]?key|console|max|pro|team|enterprise|[^\\s@()?=]+@[^\\s@()?=]+)";
const CLAUDE_AUTH_POSITIVE_RE = new RegExp(
	`^\\s*(?:[✓✔•*-]\\s*)?(?:(?:logged|signed) in(?:\\s+(?:as|via|to|with)\\s+[^\\r\\n?=()]+(?:\\s+\\(${CLAUDE_AUTH_AFFIRMATIVE_PAREN}\\))?|\\s*\\(${CLAUDE_AUTH_AFFIRMATIVE_PAREN}\\))?\\.?|authenticated(?:\\s+(?:as|via|with)\\s+[^\\r\\n?=()]+(?:\\s+\\(${CLAUDE_AUTH_AFFIRMATIVE_PAREN}\\))?|\\s*\\(${CLAUDE_AUTH_AFFIRMATIVE_PAREN}\\))?\\.?|auth(?:entication)?(?:\\s+status)?\\s*[:=]\\s*(?:ok|valid|ready|active|authenticated|logged[_ ]in)\\.?|status\\s*[:=]\\s*(?:authenticated|logged[_ ]in)\\.?)\\s*$`,
	"im",
);

function normalizePositiveMs(value: number | undefined, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

/** `.js`/`.mjs` fixtures run through the current node; everything else is executed directly. */
function spawnCommand(bin: string, args: string[]): { command: string; argv: string[] } {
	if (/\.(?:m?js)$/i.test(bin)) return { command: process.execPath, argv: [bin, ...args] };
	return { command: bin, argv: args };
}

interface ProbeProcessResult {
	ok: boolean;
	stdout: string;
	stderr: string;
	exitCode: number | null;
	signal: string | null;
	timedOut: boolean;
	aborted: boolean;
	effectiveTimeoutMs: number;
	spawnError?: string;
}

/**
 * Run a bounded read-only CLI probe subprocess with no-shell spawn, `stdio: ["ignore", "pipe", "pipe"]`,
 * `detached: true`, `PI_FACTORY_CHILD: "1"`, and process-group SIGTERM → SIGKILL teardown.
 */
async function runProbeProcess(
	bin: string,
	args: string[],
	runnerOpts: CliRunnerOptions,
	probeOpts?: ProbeOptions,
): Promise<ProbeProcessResult> {
	const defaultTimeoutMs = normalizePositiveMs(runnerOpts.defaultProbeTimeoutMs, DEFAULT_PROBE_TIMEOUT_MS);
	const timeoutMs = normalizePositiveMs(probeOpts?.timeoutMs, defaultTimeoutMs);
	const graceMs = normalizePositiveMs(runnerOpts.probeKillGraceMs, 200);

	if (probeOpts?.signal?.aborted) {
		return {
			ok: false,
			stdout: "",
			stderr: "",
			exitCode: null,
			signal: null,
			timedOut: false,
			aborted: true,
			effectiveTimeoutMs: timeoutMs,
			spawnError: "probe aborted",
		};
	}

	const { command, argv } = spawnCommand(bin, args);

	let child: ChildProcess;
	try {
		child = spawn(command, argv, {
			stdio: ["ignore", "pipe", "pipe"],
			detached: true,
			env: { ...process.env, ...runnerOpts.env, PI_FACTORY_CHILD: "1" },
		});
	} catch (err) {
		return {
			ok: false,
			stdout: "",
			stderr: "",
			exitCode: null,
			signal: null,
			timedOut: false,
			aborted: false,
			effectiveTimeoutMs: timeoutMs,
			spawnError: `spawn failed: ${(err as Error).message}`,
		};
	}

	runnerOpts.onSpawn?.(child);

	const stdoutChunks: Buffer[] = [];
	let stdoutBytes = 0;
	const stderrTail = new ByteTail(STDERR_TAIL_BYTES);
	let timedOut = false;
	let aborted = false;
	let exited = false;
	let spawnError: string | undefined;
	let killTimer: ReturnType<typeof setTimeout> | undefined;
	let drainTimer: ReturnType<typeof setTimeout> | undefined;

	const terminate = (reason: "timeout" | "abort") => {
		if (exited || timedOut || aborted) return;
		if (reason === "timeout") timedOut = true;
		else aborted = true;
		signalGroup(child, "SIGTERM");
		killTimer = setTimeout(() => signalGroup(child, "SIGKILL"), graceMs);
	};

	const wallTimer: ReturnType<typeof setTimeout> = setTimeout(() => terminate("timeout"), timeoutMs);
	const onAbort = () => terminate("abort");
	probeOpts?.signal?.addEventListener("abort", onAbort, { once: true });

	child.stdout?.on("data", (chunk: Buffer) => {
		if (stdoutBytes + chunk.length > PROBE_STDOUT_CAP) return;
		stdoutChunks.push(chunk);
		stdoutBytes += chunk.length;
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		stderrTail.push(chunk);
	});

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
	if (wallTimer) clearTimeout(wallTimer);
	if (killTimer) clearTimeout(killTimer);
	if (drainTimer) clearTimeout(drainTimer);
	probeOpts?.signal?.removeEventListener("abort", onAbort);
	try {
		if (child.pid) process.kill(-child.pid, "SIGKILL");
	} catch {
		// group already gone
	}

	const stdout = Buffer.concat(stdoutChunks).toString("utf8");
	const stderr = stderrTail.toString();
	const ok = !timedOut && !aborted && !spawnError;
	return { ok, stdout, stderr, exitCode: code, signal: sig, timedOut, aborted, effectiveTimeoutMs: timeoutMs, spawnError };
}

interface StdinWriteHandle {
	done: Promise<void>;
	failed: () => boolean;
	error: () => string | undefined;
	finished: () => boolean;
	destroy: () => void;
}

const STDIN_SETTLE_TIMEOUT_MS = 200;

/** Write one NDJSON message to `child.stdin` and close it, absorbing pipe errors without unhandled rejections. */
function startStdinWrite(stdin: NonNullable<ChildProcess["stdin"]>, payload: string): StdinWriteHandle {
	let failed = false;
	let finished = false;
	let errorMsg: string | undefined;
	let settled = false;
	let resolveDone!: () => void;
	const done = new Promise<void>((resolve) => {
		resolveDone = () => {
			if (settled) return;
			settled = true;
			resolve();
		};
	});
	const recordError = (err: Error) => {
		if (!failed) {
			failed = true;
			errorMsg = err.message;
		}
	};
	stdin.on("error", recordError);
	// Finish means handed to the kernel, not read by the child. Require a terminal Agy result too.
	stdin.on("finish", () => {
		if (!failed) finished = true;
	});
	stdin.on("close", resolveDone);
	try {
		stdin.write(payload, "utf8", (err) => {
			if (err) recordError(err);
		});
		stdin.end(() => {
			if (!failed) finished = true;
		});
	} catch (err) {
		recordError(err as Error);
		resolveDone();
	}
	return {
		done,
		failed: () => failed,
		error: () => errorMsg,
		finished: () => finished,
		destroy: () => {
			try {
				if (!stdin.destroyed) stdin.destroy();
			} catch {
				// ignore teardown errors
			}
		},
	};
}

/** Shared headless CLI execution engine used by `AgyRunner`, `ClaudeCliRunner`, and `ExternalCliRunner`. */
/** Codex says this on stderr with no JSON. It is an auth pause, like an expired login on the other backends. */
const CODEX_LOGIN_RE = /not logged in|sign in again/i;

/** The message that shows a failed run was a quota/auth pause, if any. */
function findQuotaMessage(backend: CliBackend, parsed: ParsedCliOutput, stderrText: string): string | undefined {
	// Assistant prose may legitimately discuss rate limits, so only `agy` (which reports errors as text) scans it.
	if (backend === "agy") return [parsed.errorText, parsed.text, stderrText].find((m) => isQuotaError(m));
	if (backend === "claude") return [parsed.errorText, stderrText].find((m) => isQuotaError(m));
	return [parsed.errorText, stderrText].find((m) => m && (isQuotaError(m) || CODEX_LOGIN_RE.test(m)));
}

async function executeCliRun(
	backend: CliBackend,
	bin: string,
	ref: CliModelRef,
	opts: RunOptions,
	runnerOpts: CliRunnerOptions,
	streamParser?: CliStreamParser,
): Promise<RunnerResult> {
	const telemetry: RunnerTelemetry = { turn: 0, activity: "starting", inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: 0 };
	const base = { telemetry, stderrTail: "", exitCode: null, signal: null, sessionFile: opts.sessionFile, sessionId: opts.sessionFile };

	let invocation: CliInvocation;
	try {
		invocation = buildCliInvocation(backend, {
			prompt: opts.prompt,
			model: ref.model,
			sessionFile: opts.sessionFile,
			readOnly: opts.readOnly,
			effort: ref.effort ?? opts.thinking,
			cwd: opts.cwd,
		});
	} catch (err) {
		return { ...base, status: "error", text: "", error: (err as Error).message };
	}
	if (opts.signal?.aborted) return { ...base, status: "aborted", text: "", error: "aborted before start" };
	const usesStdin = invocation.stdin !== undefined;

	const timeoutMs = opts.timeoutMs ?? runnerOpts.defaultTimeoutMs ?? 30 * 60_000;
	const idleTimeoutMs = opts.idleTimeoutMs ?? runnerOpts.defaultIdleTimeoutMs ?? 10 * 60_000;
	const graceMs = runnerOpts.killGraceMs ?? 1000;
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

	const { command, argv } = spawnCommand(bin, invocation.args);
	let child: ChildProcess;
	try {
		child = spawn(command, argv, {
			cwd: opts.cwd,
			stdio: [usesStdin ? "pipe" : "ignore", "pipe", "pipe"],
			detached: true,
			env: workerEnv(runnerOpts.env),
		});
	} catch (err) {
		await closeLog();
		return { ...base, status: "error", text: "", error: `spawn failed: ${(err as Error).message}` };
	}
	if (usesStdin && !child.stdin) {
		signalGroup(child, "SIGKILL");
		await closeLog();
		return { ...base, status: "error", text: "", error: `${backend} stdin pipe unavailable` };
	}
	runnerOpts.onSpawn?.(child);
	const stdinHandle = usesStdin && child.stdin ? startStdinWrite(child.stdin, invocation.stdin!) : undefined;
	telemetry.turn = backend === "agy" ? 0 : 1;
	telemetry.activity = usesStdin ? `${backend} stream-json stdin running` : `${backend} -p running`;
	emit();

	const stdoutChunks: Buffer[] = [];
	let stdoutBytes = 0;
	let stdoutTruncated = false;
	const agyParser = backend === "agy" ? new AgyStreamParser() : undefined;
	const liveParser: CliStreamParser | undefined = agyParser ?? streamParser;
	let malformedEvents = 0;
	const splitter =
		liveParser !== undefined
			? new BoundedLineSplitter((line) => {
					const trimmed = line.trim();
					if (!trimmed.startsWith("{")) return;
					let rec: unknown;
					try {
						rec = JSON.parse(trimmed);
					} catch {
						malformedEvents += 1;
						return;
					}
					if (!isRecord(rec)) return;
					if (liveParser.consume(rec, telemetry)) {
						emit();
					}
					// claude and codex may send one very large answer; allow a line as big as stdout itself.
				}, streamParser ? STDOUT_CAP : MAX_STREAM_LINE_CHARS)
			: undefined;
	const stderrTail = new ByteTail(STDERR_TAIL_BYTES);
	let failure: { status: RunnerStatus; message: string } | undefined;
	let spawnError: string | undefined;
	let killTimer: ReturnType<typeof setTimeout> | undefined;
	let exited = false;

	const useSoftDefault = !opts.readOnly && opts.timeoutMs === undefined && runnerOpts.defaultTimeoutMs === undefined;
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
		stdinHandle?.destroy();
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
		splitter?.push(chunk);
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
			stdinHandle?.destroy();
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
	if (stdinHandle) {
		let stdinTimer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			stdinHandle.done,
			new Promise<void>((resolve) => {
				stdinTimer = setTimeout(() => {
					stdinHandle.destroy();
					resolve();
				}, STDIN_SETTLE_TIMEOUT_MS);
			}),
		]);
		if (stdinTimer) clearTimeout(stdinTimer);
	}
	await closeLog();

	splitter?.end();

	const stdout = Buffer.concat(stdoutChunks).toString("utf8");
	const usedAgyStream = Boolean(agyParser?.hasEvents());
	const hasStreamResult = Boolean(streamParser?.hasResult());
	const droppedFrames = splitter?.droppedCount() ?? 0;
	let hasVerifiedAgyResult = Boolean(agyParser?.hasResult());
	let droppedTerminalFrame = false;
	let parsed: ParsedCliOutput;
	if (usedAgyStream && agyParser) {
		if (!hasVerifiedAgyResult && droppedFrames > 0) {
			if (!stdoutTruncated) {
				const recovered = parseAgyStreamFromStdout(stdout);
				if (recovered.parser.hasResult()) {
					hasVerifiedAgyResult = true;
					parsed = recovered.parser.toParsedOutput();
				} else {
					parsed = recovered.parser.hasEvents() ? recovered.parser.toParsedOutput() : agyParser.toParsedOutput();
					if (recovered.unparsedLines > 0) droppedTerminalFrame = true;
				}
			} else {
				parsed = agyParser.toParsedOutput();
				droppedTerminalFrame = true;
			}
		} else {
			parsed = agyParser.toParsedOutput();
		}
	} else if (streamParser?.hasEvents()) {
		parsed = streamParser.toParsedOutput();
	} else {
		parsed = parseCliOutput(stdout);
	}
	const stderrText = stderrTail.toString();
	telemetry.inputTokens = parsed.inputTokens;
	telemetry.outputTokens = parsed.outputTokens;
	telemetry.totalTokens = parsed.totalTokens;
	telemetry.cost = parsed.cost;
	if (parsed.turns) telemetry.turn = parsed.turns;
	else if (telemetry.turn === 0) telemetry.turn = 1;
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
		const detail = parsed.errorText ?? (parsed.text ? parsed.text.slice(-2000) : undefined) ?? (backend === "codex" ? stderrText.trim().slice(-600) : "");
		const msg = `${backend} exited with code ${code}${sig ? ` (signal ${sig})` : ""}${detail ? `: ${detail}` : ""}`;
		const quota = findQuotaMessage(backend, parsed, stderrText);
		status = quota ? "quota_paused" : "error";
		error = quota ? `${backend} quota/auth paused: ${(quota.length > 600 ? quota.slice(-600) : quota).trim()}` : msg;
	} else if (stdinHandle?.failed()) {
		status = "error";
		error = `${backend} stdin write failed: ${stdinHandle.error() ?? "pipe closed before prompt was sent"}`;
	} else if (stdinHandle && !stdinHandle.finished()) {
		status = "error";
		error = `${backend} exited before stdin prompt finished sending`;
	} else if (droppedTerminalFrame) {
		status = "error";
		error = `agy stream dropped oversized frame (> ${MAX_STREAM_LINE_CHARS} chars) without a recoverable result`;
	} else if (usesStdin && !hasVerifiedAgyResult && !hasStreamResult) {
		status = "error";
		error = `${backend} stream-json stdin run exited without a terminal result event`;
	} else if (streamParser && droppedFrames + malformedEvents > 0) {
		// The unreadable event may have been the answer, so an earlier message must not stand in for it.
		status = "error";
		error = `${backend} sent ${droppedFrames + malformedEvents} unreadable event(s) (malformed, or over ${STDOUT_CAP} characters); the result cannot be trusted`;
	} else if (backend === "codex" && !parsed.text.trim()) {
		status = "error";
		error = "codex finished without a final answer";
	} else if (stdoutTruncated && !hasStreamResult && !(usedAgyStream && hasVerifiedAgyResult)) {
		status = "error";
		error = `stdout exceeded ${STDOUT_CAP} bytes`;
	}
	telemetry.toolName = undefined;
	telemetry.activity = status === "ok" ? "done" : status;
	emit();
	return {
		status,
		text: status === "ok" || usedAgyStream ? parsed.text : "",
		sessionId,
		sessionFile: sessionId,
		telemetry: { ...telemetry },
		error,
		stderrTail: stderrText,
		exitCode: code,
		signal: sig,
	};
}

// --- AgyRunner helpers -----------------------------------------------------------------

function agyFamilyForSlug(slug: string | undefined): Family {
	const lower = (slug ?? "").toLowerCase();
	if (/claude|opus|sonnet|haiku/.test(lower)) return "anthropic";
	if (/(?:^|[-_/])(?:gpt|o\d)|codex/.test(lower)) return "openai";
	if (/gemini/.test(lower)) return "google";
	return "google";
}

function collectFamilyTags(text: string, tags: Set<string>): void {
	// Normalize identifier separators (_, -, /, ., :) to spaces so underscore-delimited IDs
	// like `claude_5h` or `gemini_2_5_pro` match word boundaries cleanly.
	const normalized = text.toLowerCase().replace(/[_./:-]+/g, " ");
	if (/\bgemini\b|\bgoogle\b/.test(normalized)) {
		tags.add("google");
		tags.add("gemini");
	}
	if (/\bclaude\b|\banthropic\b|\bopus\b|\bsonnet\b|\bhaiku\b/.test(normalized)) {
		tags.add("anthropic");
		tags.add("claude");
	}
	if (/\bgpt\b|\bopenai\b|\bcodex\b|\bo[134]\b/.test(normalized)) {
		tags.add("openai");
		tags.add("gpt");
	}
}

function collectExplicitScopeTags(lists: unknown[], tags: Set<string>): boolean {
	const explicitText: string[] = [];
	for (const list of lists) {
		if (!Array.isArray(list)) continue;
		for (const item of list) {
			if (typeof item === "string" && item.trim()) {
				const trimmed = item.trim();
				tags.add(trimmed);
				explicitText.push(trimmed);
			}
		}
	}
	if (tags.size === 0) return false;
	collectFamilyTags(explicitText.join(" "), tags);
	return true;
}

/**
 * Attribute an `agy usage --json` bucket to model/family tags using strict bucket-first specificity:
 * 1) Bucket-specific explicit scope (`bucket.applies_to`, `bucket.appliesTo`, `bucket.models`),
 * 2) Bucket-specific structural names/IDs (`bucket.id`, `bucket.name`, `bucket.label`),
 * 3) Group-level explicit scope (`group.applies_to`, `group.appliesTo`, `group.models`),
 * 4) Group-level structural names/IDs (`group.name`, `group.id`),
 * 5) Free-text `group.description` ONLY as a fallback when all higher tiers yielded no tags.
 * All bucket-specific metadata is resolved before any group-wide fallback so a Claude-scoped
 * bucket inside a mixed group never inherits unrelated Gemini/Google tags.
 */
function inferAgyBucketAppliesTo(group: Json, bucket: Json): string[] | undefined {
	const tags = new Set<string>();

	// Tier 1: bucket-specific explicit model/scope arrays
	if (collectExplicitScopeTags([bucket.applies_to, bucket.appliesTo, bucket.models], tags)) {
		return Array.from(tags);
	}

	// Tier 2: bucket-specific structural names & IDs (before any group-wide lists)
	const bucketParts: string[] = [];
	for (const candidate of [bucket.id, bucket.name, bucket.label]) {
		if (typeof candidate === "string" && candidate.trim()) bucketParts.push(candidate.trim());
	}
	if (bucketParts.length > 0) {
		collectFamilyTags(bucketParts.join(" "), tags);
		if (tags.size > 0) return Array.from(tags);
	}

	// Tier 3: group-level explicit model/scope arrays (only when bucket has no scope/family)
	if (collectExplicitScopeTags([group.applies_to, group.appliesTo, group.models], tags)) {
		return Array.from(tags);
	}

	// Tier 4: group-level structural names & IDs
	const groupParts: string[] = [];
	for (const candidate of [group.name, group.id]) {
		if (typeof candidate === "string" && candidate.trim()) groupParts.push(candidate.trim());
	}
	if (groupParts.length > 0) {
		collectFamilyTags(groupParts.join(" "), tags);
		if (tags.size > 0) return Array.from(tags);
	}

	// Tier 5: fallback to free-text description only when all structural tiers yielded no tags
	if (typeof group.description === "string" && group.description.trim()) {
		collectFamilyTags(group.description, tags);
	}

	return tags.size > 0 ? Array.from(tags) : undefined;
}

function computeFractionQuota(rawFraction: unknown): {
	remainingFraction?: number;
	remainingPct?: number;
	status: QuotaWindowStatus;
} {
	if (typeof rawFraction !== "number" || !Number.isFinite(rawFraction)) {
		return { status: "unknown" };
	}
	if (rawFraction <= 0) {
		return { remainingFraction: 0, remainingPct: 0, status: "exhausted" };
	}
	const clamped = Math.min(1, rawFraction);
	const status: QuotaWindowStatus = clamped <= 0.15 ? "low" : "ok";
	if (clamped >= 1) {
		return { remainingFraction: 1, remainingPct: 100, status: "ok" };
	}
	const pct1 = Math.round(clamped * 1000) / 10;
	const remainingPct = pct1 > 0 ? pct1 : Math.max(0.01, Math.round(clamped * 10000) / 100);
	return { remainingFraction: clamped, remainingPct, status };
}

/** Parse `agy models` stdout lines (`<slug>\t<displayName>` or `<slug>  <displayName>`), skipping preambles. */
export function parseAgyModelsOutput(stdout: string): ModelInfo[] {
	const models: ModelInfo[] = [];
	const seen = new Set<string>();
	for (const rawLine of stdout.split(/\r?\n/)) {
		const line = rawLine.replace(PROBE_ANSI_RE, "").trim();
		if (!line) continue;
		if (line.endsWith("...") || line.endsWith(":") || /^[-=_]+$/.test(line)) continue;

		let slug: string | undefined;
		let displayName: string | undefined;

		const tabIdx = line.indexOf("\t");
		if (tabIdx > 0) {
			slug = line.slice(0, tabIdx).trim();
			displayName = line.slice(tabIdx + 1).trim() || undefined;
		} else {
			const multiSpace = /^(\S+)\s{2,}(.+)$/.exec(line);
			if (multiSpace) {
				slug = multiSpace[1].trim();
				displayName = multiSpace[2].trim() || undefined;
			} else {
				const singleSpace = /^(\S+)\s+(.+)$/.exec(line);
				if (singleSpace && VALID_SLUG_RE.test(singleSpace[1]) && /[-0-9]/.test(singleSpace[1])) {
					slug = singleSpace[1].trim();
					displayName = singleSpace[2].trim() || undefined;
				} else if (!/\s/.test(line) && VALID_SLUG_RE.test(line) && /[-0-9]/.test(line)) {
					slug = line;
				}
			}
		}

		if (!slug || !VALID_SLUG_RE.test(slug) || !/[a-z]/i.test(slug) || HEADER_TOKENS.has(slug.toLowerCase())) continue;
		const id = `cli:agy/${slug}`;
		if (seen.has(id)) continue;
		seen.add(id);

		const family = agyFamilyForSlug(slug);
		models.push({
			id,
			runnerId: "cli:agy",
			family,
			providerKey: `cli:agy:${family}`,
			displayName,
			source: "discovered",
			pinnedModel: slug,
		});
	}
	return models;
}

/**
 * `RegisteredRunner` for the `agy` CLI (`cli:agy`, `cli:agy/<slug>`).
 * Supports `listModels()` via `agy models` and `checkQuota()` via `agy usage --json`.
 */
export class AgyRunner implements RegisteredRunner {
	readonly id = "cli:agy";
	private readonly options: CliRunnerOptions;
	private readonly now: () => number;

	constructor(options: CliRunnerOptions = {}) {
		this.options = options;
		this.now = options.now ?? (() => Date.now());
	}

	binary(): string {
		return resolveCliBin("agy", this.options.binaryPath, { ...process.env, ...this.options.env });
	}

	canHandle(model: string): boolean {
		return parseCliModel(model)?.backend === "agy";
	}

	describe(model: string): ModelInfo {
		const ref = parseCliModel(model.trim());
		const slug = ref?.backend === "agy" ? ref.model : undefined;
		const family = agyFamilyForSlug(slug);
		return {
			id: slug ? `cli:agy/${slug}` : "cli:agy",
			runnerId: this.id,
			family,
			providerKey: `cli:agy:${family}`,
			source: "inferred",
			pinnedModel: slug,
		};
	}

	async listModels(opts?: ProbeOptions): Promise<ModelInfo[]> {
		const res = await runProbeProcess(this.binary(), ["models"], this.options, opts);
		if (!res.ok || res.exitCode !== 0) return [];
		return parseAgyModelsOutput(res.stdout);
	}

	async checkQuota(opts?: ProbeOptions): Promise<QuotaReport> {
		const res = await runProbeProcess(this.binary(), ["usage", "--json"], this.options, opts);
		const checkedAt = new Date(this.now()).toISOString();
		const failOpen = (diag: string): QuotaReport => ({
			runnerId: this.id,
			supported: true,
			authStatus: "unknown",
			windows: [],
			checkedAt,
			diagnostic: sanitizeDiagnostic(diag),
		});

		if (res.timedOut) {
			return failOpen(`agy usage probe timed out after ${res.effectiveTimeoutMs}ms`);
		}
		if (res.aborted) {
			return failOpen("agy usage probe aborted");
		}
		if (res.spawnError) {
			return failOpen(`agy usage spawn failed: ${res.spawnError}`);
		}
		if (res.exitCode !== 0) {
			const detail = res.stderr.trim() || res.stdout.trim() || `exit code ${res.exitCode}`;
			return failOpen(`agy usage exited with code ${res.exitCode}: ${detail}`);
		}

		let parsed: unknown;
		try {
			parsed = JSON.parse(res.stdout.trim());
		} catch (err) {
			return failOpen(`agy usage returned invalid JSON: ${(err as Error).message}`);
		}
		if (!isRecord(parsed)) {
			return failOpen("agy usage returned non-object JSON");
		}

		const commandObj = isRecord(parsed.command) ? parsed.command : undefined;
		const dataObj = isRecord(commandObj?.data) ? commandObj.data : isRecord(parsed.data) ? parsed.data : parsed;
		const groups = dataObj.groups;
		if (!Array.isArray(groups)) {
			return failOpen("agy usage JSON missing command.data.groups array");
		}

		const windows: QuotaWindow[] = [];
		for (const group of groups) {
			if (!isRecord(group)) {
				return failOpen("agy usage JSON contains non-object group entry");
			}
			if (group.buckets !== undefined && !Array.isArray(group.buckets)) {
				return failOpen("agy usage JSON contains non-array group.buckets");
			}
			const buckets = group.buckets ?? [];
			for (const bucket of buckets) {
				if (!isRecord(bucket)) {
					return failOpen("agy usage JSON contains non-object bucket entry");
				}
				const rawFraction = bucket.remaining_fraction ?? bucket.remainingFraction;
				const frac = computeFractionQuota(rawFraction);
				const id = str(bucket.id, bucket.name, group.id) ?? `bucket-${windows.length + 1}`;
				const windowName = str(bucket.window, bucket.name, bucket.id) ?? "unknown";
				const label = str(bucket.label, bucket.name, group.name);
				const resetsAt = str(bucket.reset_time, bucket.resetTime, bucket.resets_at, bucket.resetsAt);
				const appliesTo = inferAgyBucketAppliesTo(group, bucket);
				windows.push({
					id,
					window: windowName,
					label,
					remainingPct: frac.remainingPct,
					remainingFraction: frac.remainingFraction,
					resetsAt,
					status: frac.status,
					appliesTo,
				});
			}
		}

		return {
			runnerId: this.id,
			supported: true,
			authStatus: "ready",
			windows,
			checkedAt,
		};
	}

	async run(opts: RunOptions): Promise<RunnerResult> {
		const ref = parseCliModel(opts.model);
		if (!ref || ref.backend !== "agy") {
			const telemetry: RunnerTelemetry = { turn: 0, activity: "error", inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: 0 };
			return {
				status: "error",
				text: "",
				sessionId: opts.sessionFile,
				sessionFile: opts.sessionFile,
				telemetry,
				error: `not an agy CLI model: ${JSON.stringify(opts.model ?? "")}`,
				stderrTail: "",
				exitCode: null,
				signal: null,
			};
		}
		return executeCliRun("agy", this.binary(), ref, opts, this.options);
	}
}

// --- ClaudeCliRunner -------------------------------------------------------------------

const CLAUDE_STATIC_MODELS: readonly ModelInfo[] = [
	{
		id: "cli:claude/opus",
		runnerId: "cli:claude",
		family: "anthropic",
		providerKey: "cli:claude",
		displayName: "Claude Opus",
		contextWindow: 200_000,
		thinking: true,
		images: true,
		source: "static",
		pinnedModel: "opus",
	},
	{
		id: "cli:claude/sonnet",
		runnerId: "cli:claude",
		family: "anthropic",
		providerKey: "cli:claude",
		displayName: "Claude Sonnet",
		contextWindow: 200_000,
		thinking: true,
		images: true,
		source: "static",
		pinnedModel: "sonnet",
	},
	{
		id: "cli:claude/haiku",
		runnerId: "cli:claude",
		family: "anthropic",
		providerKey: "cli:claude",
		displayName: "Claude Haiku",
		contextWindow: 200_000,
		thinking: true,
		images: true,
		source: "static",
		pinnedModel: "haiku",
	},
];

function classifyClaudeAuthOutput(
	stdout: string,
	stderr: string,
	exitCode: number | null,
): { authStatus: AuthStatus; diagnostic?: string } {
	const trimmedOut = stdout.trim();
	// Strict JSON handling: if stdout looks like JSON, never fall through to loose plain-text matching.
	if (trimmedOut.startsWith("{") || trimmedOut.startsWith("[")) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmedOut);
		} catch (err) {
			return {
				authStatus: "unknown",
				diagnostic: sanitizeDiagnostic(`claude auth status returned invalid JSON: ${(err as Error).message}`),
			};
		}
		if (isRecord(parsed)) {
			if (parsed.loggedIn === true || parsed.authenticated === true) {
				return exitCode === 0
					? { authStatus: "ready" }
					: { authStatus: "unknown", diagnostic: sanitizeDiagnostic(`claude auth status exited ${exitCode}`) };
			}
			if (parsed.loggedIn === false || parsed.authenticated === false) {
				const detail = str(parsed.message, parsed.error, stderr.trim());
				return { authStatus: "not_ready", diagnostic: detail ? sanitizeDiagnostic(detail) : undefined };
			}
			const statusStr = str(parsed.status)?.toLowerCase();
			if (statusStr === "authenticated" || statusStr === "logged_in" || statusStr === "ready") {
				return exitCode === 0
					? { authStatus: "ready" }
					: { authStatus: "unknown", diagnostic: sanitizeDiagnostic(`claude auth status exited ${exitCode}`) };
			}
			if (statusStr === "unauthenticated" || statusStr === "logged_out" || statusStr === "not_logged_in" || statusStr === "expired") {
				const detail = str(parsed.message, parsed.error, stderr.trim());
				return { authStatus: "not_ready", diagnostic: detail ? sanitizeDiagnostic(detail) : undefined };
			}
		}
		return {
			authStatus: "unknown",
			diagnostic: sanitizeDiagnostic(`unrecognized claude auth status JSON: ${trimmedOut}`),
		};
	}

	const cleanOut = stdout.replace(PROBE_ANSI_RE, "").trim();
	const combined = `${stdout}\n${stderr}`.replace(PROBE_ANSI_RE, "").trim();
	if (CLAUDE_AUTH_NEGATIVE_RE.test(combined)) {
		return {
			authStatus: "not_ready",
			diagnostic: combined ? sanitizeDiagnostic(combined) : undefined,
		};
	}
	if (exitCode === 0 && CLAUDE_AUTH_POSITIVE_RE.test(cleanOut)) {
		return { authStatus: "ready" };
	}
	if (exitCode !== 0) {
		const detail = stderr.trim() || stdout.trim() || `exit code ${exitCode}`;
		return { authStatus: "unknown", diagnostic: sanitizeDiagnostic(`claude auth status exited ${exitCode}: ${detail}`) };
	}
	return {
		authStatus: "unknown",
		diagnostic: combined ? sanitizeDiagnostic(`unrecognized claude auth status output: ${combined}`) : "empty claude auth status output",
	};
}

/**
 * `RegisteredRunner` for the `claude` CLI (`cli:claude`, `cli:claude/<slug>`).
 * Returns static Claude CLI model aliases and probes auth readiness via `claude auth status`
 * (never scraping undocumented OAuth/web endpoints).
 */
export class ClaudeCliRunner implements RegisteredRunner {
	readonly id = "cli:claude";
	private readonly options: CliRunnerOptions;
	private readonly now: () => number;

	constructor(options: CliRunnerOptions = {}) {
		this.options = options;
		this.now = options.now ?? (() => Date.now());
	}

	binary(): string {
		return resolveCliBin("claude", this.options.binaryPath, { ...process.env, ...this.options.env });
	}

	canHandle(model: string): boolean {
		return parseCliModel(model)?.backend === "claude";
	}

	describe(model: string): ModelInfo {
		const ref = parseCliModel(model.trim());
		const slug = ref?.backend === "claude" ? ref.model : undefined;
		if (slug) {
			const known = CLAUDE_STATIC_MODELS.find((m) => m.pinnedModel === slug.toLowerCase());
			if (known) {
				return {
					...known,
					id: `cli:claude/${slug}`,
					pinnedModel: slug,
				};
			}
		}
		return {
			id: slug ? `cli:claude/${slug}` : "cli:claude",
			runnerId: this.id,
			family: "anthropic",
			providerKey: "cli:claude",
			contextWindow: 200_000,
			thinking: true,
			images: true,
			source: "inferred",
			pinnedModel: slug,
		};
	}

	async listModels(_opts?: ProbeOptions): Promise<ModelInfo[]> {
		return CLAUDE_STATIC_MODELS.map((m) => ({ ...m }));
	}

	async checkQuota(opts?: ProbeOptions): Promise<QuotaReport> {
		const res = await runProbeProcess(this.binary(), ["auth", "status"], this.options, opts);
		const checkedAt = new Date(this.now()).toISOString();

		if (res.timedOut) {
			return {
				runnerId: this.id,
				supported: false,
				authStatus: "unknown",
				windows: [],
				checkedAt,
				diagnostic: sanitizeDiagnostic(`claude auth status timed out after ${res.effectiveTimeoutMs}ms`),
			};
		}
		if (res.aborted) {
			return {
				runnerId: this.id,
				supported: false,
				authStatus: "unknown",
				windows: [],
				checkedAt,
				diagnostic: "claude auth status probe aborted",
			};
		}
		if (res.spawnError) {
			return {
				runnerId: this.id,
				supported: false,
				authStatus: "unknown",
				windows: [],
				checkedAt,
				diagnostic: sanitizeDiagnostic(`claude auth status spawn failed: ${res.spawnError}`),
			};
		}

		const { authStatus, diagnostic } = classifyClaudeAuthOutput(res.stdout, res.stderr, res.exitCode);
		return {
			runnerId: this.id,
			supported: false,
			authStatus,
			windows: [],
			checkedAt,
			diagnostic,
		};
	}

	async run(opts: RunOptions): Promise<RunnerResult> {
		const ref = parseCliModel(opts.model);
		if (!ref || ref.backend !== "claude") {
			const telemetry: RunnerTelemetry = { turn: 0, activity: "error", inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: 0 };
			return {
				status: "error",
				text: "",
				sessionId: opts.sessionFile,
				sessionFile: opts.sessionFile,
				telemetry,
				error: `not a claude CLI model: ${JSON.stringify(opts.model ?? "")}`,
				stderrTail: "",
				exitCode: null,
				signal: null,
			};
		}
		return executeCliRun("claude", this.binary(), ref, opts, this.options, new ClaudeStreamParser());
	}
}

// --- CodexCliRunner --------------------------------------------------------------------

/** Threads whose running token total is remembered for resumes; the oldest is forgotten first. */
const CODEX_USAGE_THREADS_MAX = 256;

/**
 * `RegisteredRunner` for the `codex` CLI (`cli:codex`, `cli:codex/<model>[:<effort>]`), using `codex exec --json`.
 * Read-only seats use Codex's `read-only` sandbox and builders use `workspace-write`, which cannot reach the
 * network or `git commit` in a linked worktree. The engine collects uncommitted edits, so builds do not need either.
 */
export class CodexCliRunner implements RegisteredRunner {
	readonly id = "cli:codex";
	private readonly options: CliRunnerOptions;
	private readonly now: () => number;
	/**
	 * Last known token total per thread. In memory only: after a restart the first resumed run reports the
	 * whole thread's tokens once.
	 */
	private readonly threadUsage = new Map<string, CodexUsage>();

	constructor(options: CliRunnerOptions = {}) {
		this.options = options;
		this.now = options.now ?? (() => Date.now());
	}

	binary(): string {
		return resolveCliBin("codex", this.options.binaryPath, { ...process.env, ...this.options.env });
	}

	canHandle(model: string): boolean {
		return parseCliModel(model)?.backend === "codex";
	}

	describe(model: string): ModelInfo {
		const ref = parseCliModel(model.trim());
		const slug = ref?.backend === "codex" ? ref.model : undefined;
		return {
			id: slug ? `cli:codex/${slug}` : "cli:codex",
			runnerId: this.id,
			family: "openai",
			providerKey: "cli:codex",
			thinking: true,
			images: true,
			source: "inferred",
			pinnedModel: slug,
		};
	}

	/** Codex has no command that lists models, and the choice depends on the account. */
	async listModels(_opts?: ProbeOptions): Promise<ModelInfo[]> {
		return [];
	}

	/** Reports login only: Codex has no command that shows the remaining quota. */
	async checkQuota(opts?: ProbeOptions): Promise<QuotaReport> {
		const res = await runProbeProcess(this.binary(), ["login", "status"], this.options, opts);
		const report = (authStatus: AuthStatus, diagnostic?: string): QuotaReport => ({
			runnerId: this.id,
			supported: false,
			authStatus,
			windows: [],
			checkedAt: new Date(this.now()).toISOString(),
			diagnostic: diagnostic ? sanitizeDiagnostic(diagnostic) : undefined,
		});
		if (res.timedOut) return report("unknown", `codex login status timed out after ${res.effectiveTimeoutMs}ms`);
		if (res.aborted) return report("unknown", "codex login status probe aborted");
		if (res.spawnError) return report("unknown", `codex login status spawn failed: ${res.spawnError}`);
		// Codex prints the status on stderr.
		const text = `${res.stdout}\n${res.stderr}`.replace(PROBE_ANSI_RE, "").trim();
		if (/\bnot logged in\b/i.test(text)) return report("not_ready", "Not logged in. Run `codex login`.");
		if (res.exitCode === 0 && /^logged in\b/im.test(text)) return report("ready");
		return report("unknown", `codex login status exited ${res.exitCode}: ${text || "no output"}`);
	}

	async run(opts: RunOptions): Promise<RunnerResult> {
		const ref = parseCliModel(opts.model);
		if (!ref || ref.backend !== "codex") {
			const telemetry: RunnerTelemetry = { turn: 0, activity: "error", inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: 0 };
			return {
				status: "error",
				text: "",
				sessionId: opts.sessionFile,
				sessionFile: opts.sessionFile,
				telemetry,
				error: `not a codex CLI model: ${JSON.stringify(opts.model ?? "")}`,
				stderrTail: "",
				exitCode: null,
				signal: null,
			};
		}
		const parser = new CodexStreamParser(opts.sessionFile ? this.threadUsage.get(opts.sessionFile) : undefined);
		const result = await executeCliRun("codex", this.binary(), ref, opts, this.options, parser);
		const total = parser.threadUsage();
		if (total && result.sessionId) {
			this.threadUsage.delete(result.sessionId);
			this.threadUsage.set(result.sessionId, total);
			if (this.threadUsage.size > CODEX_USAGE_THREADS_MAX) this.threadUsage.delete(this.threadUsage.keys().next().value!);
		}
		return result;
	}
}

/** Backward-compatible wrapper routing `cli:<backend>*` models to that backend's runner. */
export class ExternalCliRunner implements AgentRunner {
	readonly claude: ClaudeCliRunner;
	readonly codex: CodexCliRunner;
	readonly agy: AgyRunner;
	private readonly options: ExternalCliRunnerOptions;

	constructor(options: ExternalCliRunnerOptions = {}) {
		this.options = options;
		const explicitFor = (backend: CliBackend): string | undefined => {
			const b = options.binaryPath;
			return typeof b === "string" ? b : b?.[backend];
		};
		const shared: Omit<CliRunnerOptions, "binaryPath"> = {
			env: options.env,
			defaultTimeoutMs: options.defaultTimeoutMs,
			defaultIdleTimeoutMs: options.defaultIdleTimeoutMs,
			defaultProbeTimeoutMs: options.defaultProbeTimeoutMs,
			killGraceMs: options.killGraceMs,
			probeKillGraceMs: options.probeKillGraceMs,
			onSpawn: options.onSpawn,
			now: options.now,
		};
		this.claude = new ClaudeCliRunner({ ...shared, binaryPath: explicitFor("claude") });
		this.codex = new CodexCliRunner({ ...shared, binaryPath: explicitFor("codex") });
		this.agy = new AgyRunner({ ...shared, binaryPath: explicitFor("agy") });
	}

	binaryFor(backend: CliBackend): string {
		const b = this.options.binaryPath;
		const explicit = typeof b === "string" ? b : b?.[backend];
		return resolveCliBin(backend, explicit, { ...process.env, ...this.options.env });
	}

	async run(opts: RunOptions): Promise<RunnerResult> {
		const ref = parseCliModel(opts.model);
		if (!ref) {
			const telemetry: RunnerTelemetry = { turn: 0, activity: "starting", inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: 0 };
			return {
				status: "error",
				text: "",
				sessionId: opts.sessionFile,
				sessionFile: opts.sessionFile,
				telemetry,
				error: `not an external CLI model: ${JSON.stringify(opts.model ?? "")}`,
				stderrTail: "",
				exitCode: null,
				signal: null,
			};
		}
		return this[ref.backend].run(opts);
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
