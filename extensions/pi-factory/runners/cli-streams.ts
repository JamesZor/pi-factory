/**
 * pi-factory — shared JSON helpers and the `claude` / `codex` stream parsers for headless CLI runs.
 *
 * Parsers only interpret events. Processes, timeouts and exit codes belong to `executeCliRun` in
 * `external-cli.ts`, which also keeps the older `agy` parser.
 */

import type { RunnerTelemetry } from "../types.ts";

export type Json = Record<string, unknown>;

export function isRecord(v: unknown): v is Json {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function num(v: unknown): number {
	return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

export function str(...vals: unknown[]): string | undefined {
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

export const PROBE_ANSI_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

export function extractUsage(usage: Json): { inputTokens: number; outputTokens: number; totalTokens: number } {
	const rawInput = num(usage.input_tokens);
	const cacheReadInput = num(usage.cache_read_input_tokens);
	const cacheCreateInput = num(usage.cache_creation_input_tokens);
	const cacheReadAgy = num(usage.cache_read_tokens);
	const outputTokens = num(usage.output_tokens) || num(usage.outputTokens) || num(usage.completion_tokens);
	const reportedTotal = num(usage.total_tokens) || num(usage.totalTokens);

	let inputTokens: number;
	if (rawInput > 0 || cacheReadInput > 0 || cacheCreateInput > 0 || cacheReadAgy > 0) {
		// Claude reports uncached input_tokens + separate cache_read_input_tokens / cache_creation_input_tokens.
		// Agy reports cache_read_tokens; when reportedTotal === rawInput + outputTokens, rawInput already includes cache_read_tokens.
		const agyCacheAlreadyIncluded = cacheReadAgy > 0 && reportedTotal > 0 && rawInput + outputTokens === reportedTotal;
		inputTokens = rawInput + cacheReadInput + cacheCreateInput + (agyCacheAlreadyIncluded ? 0 : cacheReadAgy);
	} else {
		inputTokens = num(usage.inputTokens) || num(usage.prompt_tokens);
	}
	const totalTokens = reportedTotal || inputTokens + outputTokens;
	return { inputTokens, outputTokens, totalTokens };
}

export function sanitizeBrief(raw: string, maxLen: number): string {
	const clean = raw
		.replace(PROBE_ANSI_RE, "")
		.replace(/[\x00-\x1f\x7f]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!clean) return "";
	return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

export function summarizeToolParams(params: unknown): string {
	if (!isRecord(params)) return "";
	const pick =
		params.CommandLine ??
		params.command ??
		params.Path ??
		params.path ??
		params.file_path ??
		params.TargetFile ??
		params.AbsolutePath ??
		params.Query ??
		params.query ??
		params.Pattern ??
		params.pattern ??
		params.Url ??
		params.url ??
		params.toolSummary;
	if (typeof pick !== "string") return "";
	return sanitizeBrief(pick, 48);
}

export function hasExplicitErrorValue(v: unknown): boolean {
	if (v === undefined || v === null || v === false || v === "") return false;
	if (typeof v === "string") return v.trim().length > 0;
	if (typeof v === "number") return Number.isFinite(v) && v !== 0;
	if (typeof v === "boolean") return v === true;
	if (Array.isArray(v)) return v.length > 0;
	if (isRecord(v)) return true;
	return false;
}

export function describeErrorValue(v: unknown): string | undefined {
	if (typeof v === "string") return v.trim() || undefined;
	if (typeof v === "number" && Number.isFinite(v) && v !== 0) return String(v);
	if (isRecord(v)) {
		const msg = str(v.message, v.error, v.detail, v.reason, v.type, v.status);
		const code = typeof v.code === "number" && Number.isFinite(v.code) ? String(v.code) : str(v.code);
		if (code && msg) return msg.includes(code) ? msg : `${code}: ${msg}`;
		if (msg) return msg;
		if (code) return `error code ${code}`;
		try {
			const serialized = JSON.stringify(v);
			if (serialized && serialized !== "{}") return serialized.slice(0, 300);
		} catch {
			// ignore circular structures
		}
		return undefined;
	}
	return undefined;
}

export function extractExplicitError(obj: Json): { hasError: boolean; text?: string } {
	const hasErr = hasExplicitErrorValue(obj.error) || hasExplicitErrorValue(obj.error_message);
	if (!hasErr) return { hasError: false };
	const fromError = describeErrorValue(obj.error) ?? str(obj.error_message);
	const fallbackMsg = str(obj.error_message, obj.message, obj.detail);
	if (fromError && fallbackMsg && !fromError.includes(fallbackMsg) && !fallbackMsg.includes(fromError)) {
		return { hasError: true, text: `${fromError}: ${fallbackMsg}` };
	}
	return { hasError: true, text: fromError ?? fallbackMsg };
}

/** What `executeCliRun` needs from a backend's stream parser. */
export interface CliStreamParser {
	/** Consume one parsed JSON record. Returns true when `telemetry` changed and should be emitted. */
	consume(rec: Json, telemetry?: RunnerTelemetry): boolean;
	hasEvents(): boolean;
	/** True once the backend's terminal event arrived. Exit code 0 alone never counts as success. */
	hasResult(): boolean;
	toParsedOutput(): ParsedCliOutput;
}

function toolActivity(count: number, name: string, summary: string): string {
	return sanitizeBrief(summary ? `tool #${count} ${name}: ${summary}` : `tool #${count} ${name}`, 96);
}

function setSession(telemetry: RunnerTelemetry | undefined, sessionId: string | undefined): void {
	if (!telemetry || !sessionId) return;
	telemetry.sessionId = sessionId;
	telemetry.sessionFile = sessionId;
}

/** Incremental parser for `claude -p --output-format stream-json --verbose`. */
export class ClaudeStreamParser implements CliStreamParser {
	private seenEvents = 0;
	private sessionId: string | undefined;
	private readonly messageIds = new Set<string>();
	private toolCount = 0;
	private result: Json | undefined;
	private streamError: string | undefined;

	hasEvents(): boolean {
		return this.seenEvents > 0;
	}

	hasResult(): boolean {
		return this.result !== undefined;
	}

	consume(rec: Json, telemetry?: RunnerTelemetry): boolean {
		if (typeof rec.type !== "string") return false;
		this.seenEvents += 1;
		this.sessionId = str(rec.session_id) ?? this.sessionId;
		setSession(telemetry, this.sessionId);

		if (rec.type === "result") {
			this.result = rec;
			if (telemetry) {
				telemetry.toolName = undefined;
				telemetry.activity = "result received";
			}
			return true;
		}
		if (rec.type === "error") {
			this.streamError = extractExplicitError(rec).text ?? str(rec.message) ?? "CLI reported an error";
			if (telemetry) telemetry.activity = "error";
			return true;
		}
		if (rec.type === "system" && rec.subtype === "init") {
			const model = sanitizeBrief(str(rec.model) ?? "", 40);
			if (telemetry) telemetry.activity = model ? `claude initialized (${model})` : "claude initialized";
			return true;
		}
		// Subagent messages carry parent_tool_use_id and are not turns of this session.
		if (rec.type !== "assistant" || !isRecord(rec.message) || str(rec.parent_tool_use_id)) return false;
		this.messageIds.add(str(rec.message.id) ?? `event-${this.seenEvents}`);
		let toolName: string | undefined;
		let activity = "thinking...";
		for (const block of Array.isArray(rec.message.content) ? rec.message.content : []) {
			if (!isRecord(block)) continue;
			if (block.type === "text") activity = "responding...";
			if (block.type === "tool_use") {
				this.toolCount += 1;
				toolName = sanitizeBrief(str(block.name) ?? "tool", 40) || "tool";
				activity = toolActivity(this.toolCount, toolName, summarizeToolParams(block.input));
			}
		}
		if (telemetry) {
			telemetry.turn = this.messageIds.size;
			telemetry.toolName = toolName;
			telemetry.activity = activity;
		}
		return true;
	}

	toParsedOutput(): ParsedCliOutput {
		const r = this.result;
		const usage = extractUsage(r && isRecord(r.usage) ? r.usage : {});
		const text = (r && str(r.result)) ?? "";
		const explicit = r ? extractExplicitError(r) : { hasError: false };
		const failedSubtype = str(r?.subtype)?.startsWith("error") ? str(r?.subtype) : undefined;
		const isError = r ? r.is_error === true || failedSubtype !== undefined || explicit.hasError : this.streamError !== undefined;
		const listed = Array.isArray(r?.errors) ? r.errors.map(describeErrorValue).filter(Boolean).join("; ") : "";
		// API failures arrive as subtype "success" with the CLI's own message in `result`. With an error subtype,
		// `result` can only be the assistant's prose, which must not be read as error details.
		// Keep every reported cause: a generic one must not hide a quota message.
		const causes = [...new Set([explicit.text, listed, this.streamError].filter(Boolean))].join("; ");
		const reason = causes || failedSubtype || text || "CLI reported an error";
		const apiStatus = r ? num(r.api_error_status) : 0;
		return {
			json: this.hasEvents(),
			text,
			sessionId: this.sessionId,
			isError,
			errorText: isError ? (apiStatus ? `${reason} (API status ${apiStatus})` : reason) : undefined,
			...usage,
			cost: r ? num(r.total_cost_usd) : 0,
			turns: (r && num(r.num_turns)) || this.messageIds.size,
		};
	}
}

export interface CodexUsage {
	inputTokens: number;
	outputTokens: number;
}

/**
 * Incremental parser for `codex exec --json`.
 *
 * `turn.completed.usage` is cumulative for the whole thread, so a resumed run passes the last known
 * thread total as `baseline` and only the difference is reported. `cached_input_tokens` and
 * `reasoning_output_tokens` are subsets of the input and output counts and are never added again.
 */
export class CodexStreamParser implements CliStreamParser {
	private readonly baseline: CodexUsage;
	private seenEvents = 0;
	private threadId: string | undefined;
	private finalText: string | undefined;
	private unlabelledText: string | undefined;
	private messages = 0;
	private toolCount = 0;
	private completed = false;
	private failedText: string | undefined;
	private errorText: string | undefined;
	private usage: CodexUsage | undefined;

	constructor(baseline: CodexUsage = { inputTokens: 0, outputTokens: 0 }) {
		this.baseline = baseline;
	}

	hasEvents(): boolean {
		return this.seenEvents > 0;
	}

	hasResult(): boolean {
		return this.completed || this.failedText !== undefined;
	}

	/** Thread total from the last `turn.completed`: the baseline for the next resume. */
	threadUsage(): CodexUsage | undefined {
		return this.usage;
	}

	consume(rec: Json, telemetry?: RunnerTelemetry): boolean {
		if (typeof rec.type !== "string") return false;
		this.seenEvents += 1;
		const show = (activity: string, toolName?: string): boolean => {
			if (telemetry) {
				telemetry.turn = Math.max(1, this.messages);
				telemetry.toolName = toolName;
				telemetry.activity = activity;
			}
			return true;
		};

		switch (rec.type) {
			case "thread.started":
				this.threadId = str(rec.thread_id) ?? this.threadId;
				setSession(telemetry, this.threadId);
				return show("codex initialized");
			case "turn.started":
				this.completed = false;
				return show("thinking...");
			case "turn.completed": {
				this.completed = true;
				if (isRecord(rec.usage) && num(rec.usage.input_tokens) > 0) this.usage = { inputTokens: num(rec.usage.input_tokens), outputTokens: num(rec.usage.output_tokens) };
				return show("result received");
			}
			case "turn.failed":
				this.failedText = describeErrorValue(rec.error) ?? "";
				return show("error");
			case "error":
				// Can be a retry notice: only fatal when the turn never completes.
				this.errorText = str(rec.message) ?? describeErrorValue(rec.error) ?? "codex reported an error";
				return show("error");
			case "item.started":
			case "item.completed":
				return isRecord(rec.item) ? this.consumeItem(rec.item, rec.type === "item.completed", show) : false;
			default:
				return false;
		}
	}

	private consumeItem(item: Json, done: boolean, show: (activity: string, toolName?: string) => boolean): boolean {
		const type = str(item.type) ?? "";
		if (type === "agent_message") {
			if (!done) return false;
			this.messages += 1;
			const text = str(item.text) ?? "";
			if (item.phase === "final_answer") this.finalText = text;
			else if (item.phase === undefined || item.phase === null) this.unlabelledText = text;
			return show("responding...");
		}
		// `error` items are warnings (e.g. missing model metadata) and never decide the outcome.
		if (type === "reasoning" || type === "error" || type === "") return false;
		if (done) return false;
		this.toolCount += 1;
		const name = sanitizeBrief(str(item.tool) ?? type, 40) || "tool";
		return show(toolActivity(this.toolCount, name, summarizeToolParams(item)), name);
	}

	toParsedOutput(): ParsedCliOutput {
		const delta = (now: number, before: number) => Math.max(0, now - before);
		const inputTokens = this.usage ? delta(this.usage.inputTokens, this.baseline.inputTokens) : 0;
		const outputTokens = this.usage ? delta(this.usage.outputTokens, this.baseline.outputTokens) : 0;
		// A failed turn may give no detail, or less than the `error` event before it, so report both.
		const errorText =
			this.failedText !== undefined
				? [...new Set([this.failedText, this.errorText].filter(Boolean))].join("; ") || "codex turn failed"
				: this.completed
					? undefined
					: this.errorText;
		return {
			json: this.hasEvents(),
			// Commentary ("I'll check the diff...") is never the answer. Older versions send no phase label.
			text: this.finalText ?? this.unlabelledText ?? "",
			sessionId: this.threadId,
			isError: errorText !== undefined,
			errorText,
			inputTokens,
			outputTokens,
			totalTokens: inputTokens + outputTokens,
			cost: 0,
			turns: this.messages,
		};
	}
}
