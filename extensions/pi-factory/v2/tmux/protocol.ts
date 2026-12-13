/**
 * E2-02 sidecar IPC protocol shared by the manager (`TmuxTicketRunner`) and the untrusted worker hook.
 *
 * Wire format: single-line JSON objects terminated by `\n`, at most `MAX_IPC_LINE_BYTES` bytes
 * (newline included), appended with `O_APPEND` in a single `write(2)` so concurrent readers never see
 * interleaved writes. Readers advance a byte cursor and never consume an unterminated final line.
 *
 * Depends only on Node built-ins and type-only imports so the worker `pi` can load it cheaply via `-e`.
 */
import { closeSync, fstatSync, openSync, readSync, writeSync } from "node:fs";
import type { ManagerInboxKind, ManagerInboxMessage, WorkerEventKind, WorkerOutboxEvent } from "../types.ts";

export const MAX_IPC_LINE_BYTES = 4096;
export const WORKER_EVENT_KINDS: readonly WorkerEventKind[] = Object.freeze(
	["hello", "heartbeat", "turn_end", "input", "checkpoint", "needs_you", "handoff", "stopped"] as const);
export const MANAGER_INBOX_KINDS: readonly ManagerInboxKind[] = Object.freeze(["steer", "abort", "note"] as const);
/** Payload keys a worker might use to pretend it produced a review/gate outcome. Never accepted. */
export const FORGED_VERDICT_KEYS: readonly string[] = Object.freeze(["verdict", "verdicts", "accepted", "approved", "approval", "gate", "reviewPassed"]);
/** Upper bound read per poll; protects the manager from a worker that writes gigabytes. */
const DEFAULT_MAX_READ_BYTES = 1024 * 1024;

const ID_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const NONCE_RE = /^[A-Za-z0-9_-]{8,128}$/;

/** The (flowId, ticketKey, attemptId, nonce) tuple every IPC line must echo. */
export interface IpcIdentity {
	flowId: string;
	ticketKey: string;
	attemptId: string;
	nonce: string;
}

export interface JsonlCursor {
	/** Byte offset of the first unconsumed byte (always just after a `\n`, or 0). */
	offset: number;
	/** Highest accepted sequence number (0 = none yet). */
	lastSeq: number;
	/** True while discarding the remainder of an over-long line that has not yet been terminated. */
	skipping?: boolean;
}

export interface RejectedLine {
	offset: number;
	reason: "line_too_long" | "malformed_json" | "invalid_envelope" | "identity_mismatch" | "non_increasing_seq" | "unknown_kind" | "forged_verdict";
	/** First bytes of the offending line, for quarantine/debugging. Never interpreted. */
	preview: string;
}

export interface JsonlReadResult<T> {
	accepted: T[];
	/** Byte offset just past each accepted line (parallel to `accepted`), for per-message commit. */
	ends: number[];
	rejected: RejectedLine[];
	cursor: JsonlCursor;
}

export const initialCursor = (): JsonlCursor => ({ offset: 0, lastSeq: 0 });

export function isIpcId(value: unknown): value is string {
	return typeof value === "string" && ID_RE.test(value);
}

export function isIpcNonce(value: unknown): value is string {
	return typeof value === "string" && NONCE_RE.test(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Serialize an envelope to exactly one `\n`-terminated line, or throw if it would exceed the cap. */
export function encodeIpcLine(value: WorkerOutboxEvent | ManagerInboxMessage): string {
	// JSON.stringify escapes raw newlines inside strings, so the result is exactly one line.
	const line = `${JSON.stringify(value)}\n`;
	if (Buffer.byteLength(line, "utf8") > MAX_IPC_LINE_BYTES) {
		throw new RangeError(`IPC line exceeds ${MAX_IPC_LINE_BYTES} bytes`);
	}
	return line;
}

/** Append one line with a single O_APPEND write. Creates the file with mode 0600 if missing. */
export function appendIpcLine(path: string, line: string): void {
	const buf = Buffer.from(line, "utf8");
	if (buf.length > MAX_IPC_LINE_BYTES || buf[buf.length - 1] !== 0x0a || buf.indexOf(0x0a) !== buf.length - 1) {
		throw new RangeError("IPC append requires one newline-terminated line within the size cap");
	}
	const fd = openSync(path, "a", 0o600);
	try {
		const written = writeSync(fd, buf, 0, buf.length);
		if (written !== buf.length) throw new Error(`short IPC write (${written}/${buf.length})`);
	} finally { closeSync(fd); }
}

type EnvelopeCheck = { ok: true } | { ok: false; reason: RejectedLine["reason"] };

/** Validate the common envelope fields against the expected identity and kind set. */
export function checkEnvelope(value: unknown, identity: IpcIdentity, kinds: readonly string[]): EnvelopeCheck {
	if (!isPlainObject(value)) return { ok: false, reason: "invalid_envelope" };
	if (value.v !== 1 || typeof value.seq !== "number" || !Number.isSafeInteger(value.seq) || value.seq < 1 ||
		typeof value.kind !== "string" || !isPlainObject(value.payload)) return { ok: false, reason: "invalid_envelope" };
	if (value.flowId !== identity.flowId || value.ticketKey !== identity.ticketKey ||
		value.attemptId !== identity.attemptId || value.nonce !== identity.nonce) return { ok: false, reason: "identity_mismatch" };
	if (!kinds.includes(value.kind)) return { ok: false, reason: "unknown_kind" };
	return { ok: true };
}

export interface ReadJsonlOptions {
	identity: IpcIdentity;
	kinds: readonly string[];
	/** Extra per-message policy check (e.g. forged-verdict rejection). */
	extraCheck?: (value: Record<string, unknown>) => RejectedLine["reason"] | undefined;
	maxReadBytes?: number;
}

/**
 * Read newly appended complete lines from `cursor.offset`. A missing file yields no events.
 * An unterminated final line is left for the next poll unless it already exceeds the line cap,
 * in which case it is rejected immediately and the remainder skipped until its newline arrives.
 */
export function readJsonlFrom<T>(path: string, cursor: JsonlCursor, opts: ReadJsonlOptions): JsonlReadResult<T> {
	const next: JsonlCursor = { ...cursor };
	const accepted: T[] = [];
	const ends: number[] = [];
	const rejected: RejectedLine[] = [];
	let fd: number;
	try { fd = openSync(path, "r"); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { accepted, ends, rejected, cursor: next };
		throw error;
	}
	let buf: Buffer;
	try {
		const size = fstatSync(fd).size;
		if (size < next.offset) {
			// Truncated/replaced file: never re-accept old sequence numbers, but resume from the start.
			next.offset = 0;
			next.skipping = false;
		}
		const want = Math.min(size - next.offset, opts.maxReadBytes ?? DEFAULT_MAX_READ_BYTES);
		buf = Buffer.alloc(Math.max(0, want));
		let got = 0;
		while (got < buf.length) {
			const n = readSync(fd, buf, got, buf.length - got, next.offset + got);
			if (n === 0) break;
			got += n;
		}
		buf = buf.subarray(0, got);
	} finally { closeSync(fd); }

	let pos = 0;
	while (pos < buf.length) {
		const nl = buf.indexOf(0x0a, pos);
		const lineStart = next.offset + pos;
		if (nl === -1) {
			// Incomplete final line: wait for its newline unless it can never become valid.
			const tail = buf.length - pos;
			if (tail >= MAX_IPC_LINE_BYTES) {
				if (!next.skipping) rejected.push({ offset: lineStart, reason: "line_too_long", preview: preview(buf.subarray(pos, pos + 120)) });
				next.skipping = true;
				pos = buf.length;
			}
			break;
		}
		const raw = buf.subarray(pos, nl);
		pos = nl + 1;
		if (next.skipping) { next.skipping = false; continue; }
		if (raw.length + 1 > MAX_IPC_LINE_BYTES) {
			rejected.push({ offset: lineStart, reason: "line_too_long", preview: preview(raw.subarray(0, 120)) });
			continue;
		}
		const text = raw.toString("utf8");
		if (!text.trim()) continue;
		let value: unknown;
		try { value = JSON.parse(text); }
		catch { rejected.push({ offset: lineStart, reason: "malformed_json", preview: preview(raw) }); continue; }
		const check = checkEnvelope(value, opts.identity, opts.kinds);
		if (!check.ok) { rejected.push({ offset: lineStart, reason: check.reason, preview: preview(raw) }); continue; }
		const msg = value as Record<string, unknown> & { seq: number };
		if (msg.seq <= next.lastSeq) { rejected.push({ offset: lineStart, reason: "non_increasing_seq", preview: preview(raw) }); continue; }
		const extra = opts.extraCheck?.(msg);
		if (extra) { rejected.push({ offset: lineStart, reason: extra, preview: preview(raw) }); continue; }
		next.lastSeq = msg.seq;
		accepted.push(msg as unknown as T);
		ends.push(next.offset + pos);
	}
	next.offset += pos;
	return { accepted, ends, rejected, cursor: next };
}

function preview(raw: Buffer): string {
	return raw.subarray(0, 200).toString("utf8").replace(/[\u0000-\u001f\u007f]/g, "?");
}

/** Reject worker payloads that carry review/gate verdict fields at the top level or in `details`. */
export function forgedVerdictCheck(value: Record<string, unknown>): RejectedLine["reason"] | undefined {
	const payload = value.payload as Record<string, unknown>;
	const nested = isPlainObject(payload.details) ? payload.details : {};
	for (const key of FORGED_VERDICT_KEYS) {
		if (Object.hasOwn(payload, key) || Object.hasOwn(nested, key)) return "forged_verdict";
	}
	return undefined;
}

// Worker launch packet ---------------------------------------------------------------------

export interface WorkerPacket extends IpcIdentity {
	v: 1;
	worktreePath: string;
	outboxPath: string;
	inboxPath: string;
	owns: string[];
	brief: string;
	piBin?: string;
	model?: string;
	thinking?: string;
	/** Heartbeat interval in ms (default 10 000). */
	heartbeatMs?: number;
	/** Inbox poll interval in ms (default 1 000). */
	inboxPollMs?: number;
}

const MODEL_RE = /^[A-Za-z0-9_][A-Za-z0-9_.:/@+-]{0,199}$/;
const THINKING_RE = /^[a-z]{1,16}$/;

function isAbsolutePathString(value: unknown): value is string {
	return typeof value === "string" && value.startsWith("/") && !value.includes("\0") && !/[\r\n]/.test(value) && value.length <= 4096;
}

/** Validate an untrusted packet. Returns an error string, or undefined when valid. */
export function validateWorkerPacket(value: unknown): { ok: true; packet: WorkerPacket } | { ok: false; error: string } {
	if (!isPlainObject(value)) return { ok: false, error: "packet must be an object" };
	const p = value;
	if (p.v !== 1) return { ok: false, error: "packet.v must be 1" };
	for (const key of ["flowId", "ticketKey", "attemptId"] as const) {
		if (!isIpcId(p[key])) return { ok: false, error: `packet.${key} is invalid` };
	}
	if (!isIpcNonce(p.nonce)) return { ok: false, error: "packet.nonce is invalid" };
	for (const key of ["worktreePath", "outboxPath", "inboxPath"] as const) {
		if (!isAbsolutePathString(p[key])) return { ok: false, error: `packet.${key} must be an absolute path` };
	}
	if (!Array.isArray(p.owns) || !p.owns.every(o => typeof o === "string")) return { ok: false, error: "packet.owns must be string[]" };
	if (typeof p.brief !== "string") return { ok: false, error: "packet.brief must be a string" };
	if (p.piBin !== undefined && !(typeof p.piBin === "string" && p.piBin.length > 0 && !p.piBin.includes("\0") && !/[\r\n]/.test(p.piBin))) {
		return { ok: false, error: "packet.piBin is invalid" };
	}
	if (p.model !== undefined && !(typeof p.model === "string" && MODEL_RE.test(p.model))) return { ok: false, error: "packet.model is invalid" };
	if (p.thinking !== undefined && !(typeof p.thinking === "string" && THINKING_RE.test(p.thinking))) return { ok: false, error: "packet.thinking is invalid" };
	for (const key of ["heartbeatMs", "inboxPollMs"] as const) {
		const n = p[key];
		if (n !== undefined && !(typeof n === "number" && Number.isFinite(n) && n >= 10 && n <= 3_600_000)) return { ok: false, error: `packet.${key} is invalid` };
	}
	return { ok: true, packet: p as unknown as WorkerPacket };
}

/** Highest accepted `seq` in a durable JSONL log for `identity` (0 when none). Reads the whole file. */
export function durableMaxSeq(path: string, identity: IpcIdentity, kinds: readonly string[]): number {
	let cursor: JsonlCursor = initialCursor();
	for (;;) {
		const res = readJsonlFrom(path, cursor, { identity, kinds });
		if (res.cursor.offset === cursor.offset) return res.cursor.lastSeq;
		cursor = res.cursor;
	}
}

export function identityOf(p: IpcIdentity): IpcIdentity {
	return { flowId: p.flowId, ticketKey: p.ticketKey, attemptId: p.attemptId, nonce: p.nonce };
}

/** Truncate a string to at most `maxBytes` UTF-8 bytes without splitting a code point. */
export function truncateUtf8(text: string, maxBytes: number): string {
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	let out = "";
	let used = 0;
	for (const ch of text) {
		const n = Buffer.byteLength(ch, "utf8");
		if (used + n > maxBytes - 3) break;
		out += ch;
		used += n;
	}
	return `${out}…`;
}
