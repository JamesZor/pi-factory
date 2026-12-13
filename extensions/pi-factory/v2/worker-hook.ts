/**
 * E2-02 untrusted worker sidecar, loaded into a ticket worker `pi` via `-e <this file>`.
 *
 * - No-op unless `PI_FACTORY_WORKER_PACKET` names a valid `WorkerPacket` (safe if loaded elsewhere).
 * - Single writer of `outbox.jsonl`: appends bounded (≤4 KiB) single-line `WorkerOutboxEvent`s with O_APPEND.
 * - Reader of `inbox.jsonl`: delivers verified Manager steers/notes via `pi.sendUserMessage`, honours `abort`.
 *   `sendUserMessage` only *submits* (Pi reports async rejections internally), so a message is acknowledged —
 *   and the durable inbox cursor advanced — only once Pi emits `message_start` for that exact user message.
 * - Holds no locks and never writes `.factory/` state or git refs. `factory_report(handoff)` is only a
 *   *request*; the Manager snapshots, gates and cross-family reviews before anything is accepted.
 */
import { readFileSync, unwatchFile, watchFile } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { ManagerInboxMessage, WorkerEventKind, WorkerOutboxEvent } from "./types.ts";
import {
	FORGED_VERDICT_KEYS, MANAGER_INBOX_KINDS, MAX_IPC_LINE_BYTES, appendIpcLine, encodeIpcLine, identityOf, initialCursor,
	readJsonlFrom, truncateUtf8, validateWorkerPacket, WORKER_EVENT_KINDS,
} from "./tmux/protocol.ts";
import type { JsonlCursor, WorkerPacket } from "./tmux/protocol.ts";

export const WORKER_PACKET_ENV = "PI_FACTORY_WORKER_PACKET";
export const WORKER_HEARTBEAT_ENV = "PI_FACTORY_WORKER_HEARTBEAT_MS";
export const DEFAULT_HEARTBEAT_MS = 10_000;
export const DEFAULT_INBOX_POLL_MS = 1_000;
/** Unconfirmed submissions are re-submitted after this long when Pi shows no sign of having queued them. */
export const DEFAULT_DELIVERY_RETRY_MS = 5_000;
/** Grace period after Pi's `input` hook accepted a message while still idle (e.g. slow auth/model preflight before `message_start`). */
export const DEFAULT_PREFLIGHT_GRACE_MS = 60_000;
export const WORKER_LAUNCH_PID_ENV = "PI_FACTORY_LAUNCH_PID";
const MAX_SUMMARY_BYTES = 2_000;

export interface WorkerHookOptions {
	env?: NodeJS.ProcessEnv;
	/** Overrides packet/env heartbeat interval. */
	heartbeatMs?: number;
	/** Overrides packet inbox poll interval. Set 0 to disable timers/watchers (tests drive `pollInbox`). */
	inboxPollMs?: number;
	/** Disable all timers (heartbeat + inbox poll). Tests call `heartbeat()` / `pollInbox()` directly. */
	timers?: boolean;
	/** Re-submission delay for unconfirmed deliveries (default 5 s). */
	deliveryRetryMs?: number;
	/** Grace period before re-submitting a seen-by-input prompt that is still idle in slow Pi preflight (default 60 s). */
	preflightGraceMs?: number;
	now?: () => number;
}

export interface WorkerHookHandle {
	readonly packet: WorkerPacket;
	/** Last emitted outbox sequence number. */
	readonly seq: number;
	/** Last inbox sequence number whose delivery Pi confirmed (or abort executed). */
	readonly inboxSeq: number;
	/** Marker of the submission awaiting Pi's confirmation, if any. */
	readonly pendingDelivery: string | undefined;
	emit(kind: WorkerEventKind, payload?: Record<string, unknown>): WorkerOutboxEvent | undefined;
	heartbeat(): void;
	pollInbox(): ManagerInboxMessage[];
	stop(): void;
}

const ReportParams = Type.Object({
	kind: Type.Union([Type.Literal("checkpoint"), Type.Literal("needs_you"), Type.Literal("handoff")], {
		description: "checkpoint = progress note; needs_you = blocked on the human (then stop and wait); handoff = work is complete, request Manager verification.",
	}),
	summary: Type.String({ description: "One-paragraph summary (≤2 KB) for the Manager board." }),
	details: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "Small structured details (files touched, open questions). Verdict fields are ignored." })),
});

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Strip anything that looks like a verdict claim; workers can never assert review/gate outcomes. */
function sanitizeDetails(details: unknown): Record<string, unknown> | undefined {
	if (!isRecord(details)) return undefined;
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(details)) if (!FORGED_VERDICT_KEYS.includes(key)) out[key] = value;
	return Object.keys(out).length ? out : undefined;
}

/** Scan our own prior events so a `/reload`ed hook continues `seq` and does not re-deliver inbox messages. */
function resumeCounters(packet: WorkerPacket): { seq: number; inboxSeq: number; briefDelivered: boolean } {
	let seq = 0;
	let inboxSeq = 0;
	let briefDelivered = false;
	let cursor: JsonlCursor = initialCursor();
	for (;;) {
		const res = readJsonlFrom<WorkerOutboxEvent>(packet.outboxPath, cursor, { identity: identityOf(packet), kinds: WORKER_EVENT_KINDS });
		for (const ev of res.accepted) {
			const n = ev.payload.inboxSeq;
			if (typeof n === "number" && Number.isSafeInteger(n) && n > inboxSeq) inboxSeq = n;
			if (ev.payload.briefDelivered === true) briefDelivered = true;
		}
		seq = Math.max(seq, res.cursor.lastSeq);
		if (res.cursor.offset === cursor.offset) break;
		cursor = res.cursor;
	}
	return { seq, inboxSeq, briefDelivered };
}

/** Text of a user message as Pi carries it (string, or an array of content parts). */
function messageText(message: unknown): string | undefined {
	if (!isRecord(message) || message.role !== "user") return undefined;
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return undefined;
	return content.map(part => isRecord(part) && part.type === "text" && typeof part.text === "string" ? part.text : "").join("\n");
}

/** A submission to Pi that is not yet confirmed. Only one is in flight at a time, preserving order. */
interface PendingDelivery {
	marker: string;
	text: string;
	deliverAs: "steer" | "followUp";
	/** Inbox message (absent for the local ticket brief). */
	msg?: ManagerInboxMessage;
	/** Byte offset just past `msg` in inbox.jsonl. */
	end?: number;
	submittedAt: number;
	/** Pi's `input` hook saw this exact submission (it passed Pi's compaction/command checks). */
	seenInput: boolean;
	/** True once Pi has been observed busy/queued or completed a turn/human-input after `seenInput` became true. */
	sawPostInputActivity: boolean;
	confirmed: boolean;
	attempts: number;
}

function loadPacket(env: NodeJS.ProcessEnv): { packet?: WorkerPacket; error?: string } {
	const path = env[WORKER_PACKET_ENV];
	if (!path) return {};
	try {
		const result = validateWorkerPacket(JSON.parse(readFileSync(path, "utf8")));
		return result.ok ? { packet: result.packet } : { error: result.error };
	} catch (error) {
		return { error: `cannot read worker packet: ${error instanceof Error ? error.message : String(error)}` };
	}
}

/** Testable installer. Returns undefined when the env var is unset or the packet is invalid. */
export function installWorkerHook(pi: ExtensionAPI, opts: WorkerHookOptions = {}): WorkerHookHandle | undefined {
	const env = opts.env ?? process.env;
	const { packet, error } = loadPacket(env);
	if (!packet) {
		if (error) {
			pi.on("session_start", (_event, ctx) => {
				try { ctx.ui.notify(`pi-factory worker hook disabled: ${error}`, "error"); } catch { /* headless */ }
			});
		}
		return undefined;
	}
	const p: WorkerPacket = packet;

	const identity = identityOf(p);
	const resumed = resumeCounters(p);
	let { seq, inboxSeq } = resumed;
	let briefDelivered = resumed.briefDelivered;
	let pending: PendingDelivery | undefined;
	const now = opts.now ?? Date.now;
	const retryMs = opts.deliveryRetryMs ?? DEFAULT_DELIVERY_RETRY_MS;
	const preflightGraceMs = opts.preflightGraceMs ?? Math.max(DEFAULT_PREFLIGHT_GRACE_MS, retryMs * 10);
	let inboxCursor: JsonlCursor = { ...initialCursor(), lastSeq: inboxSeq };
	// Inbox commands are only consumed once Pi has bound a session context (session_start/turn_end/input).
	let ctxRef: ExtensionContext | undefined;
	/** This hook instance no longer writes (terminal stop OR runtime replacement by a reloaded instance). */
	let stopped = false;
	const timersOn = opts.timers !== false;
	const timers: ReturnType<typeof setInterval>[] = [];
	let watching = false;

	function emit(kind: WorkerEventKind, payload: Record<string, unknown> = {}): WorkerOutboxEvent | undefined {
		const build = (body: Record<string, unknown>): WorkerOutboxEvent => ({ v: 1, ...identity, seq: seq + 1, kind, payload: body });
		let event = build(payload);
		let line: string;
		try { line = encodeIpcLine(event); }
		catch {
			// Oversized: keep the summary (truncated) and drop details so the event still lands within 4 KiB.
			const summary = typeof payload.summary === "string" ? truncateUtf8(payload.summary, 1024) : undefined;
			event = build({ ...(summary === undefined ? {} : { summary }), inboxSeq, truncated: true });
			try { line = encodeIpcLine(event); } catch { return undefined; }
		}
		try { appendIpcLine(p.outboxPath, line); }
		catch { return undefined; }
		seq = event.seq;
		return event;
	}

	function heartbeat(): void {
		if (!stopped) emit("heartbeat", { inboxSeq });
	}

	/** Submit to Pi. Returns false only on a synchronous throw; success still awaits `message_start`. */
	function submit(item: PendingDelivery): boolean {
		item.submittedAt = now();
		item.attempts++;
		item.seenInput = false;
		item.sawPostInputActivity = false;
		try { pi.sendUserMessage(item.text, { deliverAs: item.deliverAs }); return true; }
		catch { return false; }
	}

	/** Pi confirmed the pending submission: advance the durable cursor and acknowledge it. Idempotent. */
	function commitPending(): ManagerInboxMessage | undefined {
		const item = pending;
		if (!item?.confirmed) return undefined;
		pending = undefined;
		if (item.msg) {
			inboxCursor = { offset: item.end!, lastSeq: item.msg.seq };
			inboxSeq = item.msg.seq;
			emit("heartbeat", { inboxSeq, delivered: item.msg.seq });
			return item.msg;
		}
		briefDelivered = true;
		emit("heartbeat", { inboxSeq, briefDelivered: true });
		return undefined;
	}

	/**
	 * Re-submit an unconfirmed delivery once it is overdue AND Pi shows no sign of holding it:
	 * - `!item.seenInput`: rejected before `input` (e.g. during compaction) → retry after `retryMs`.
	 * - `item.seenInput`: Pi accepted the prompt into preflight or queue. While Pi is still in slow auth/model
	 *   preflight from idle (`!item.sawPostInputActivity`), wait up to `preflightGraceMs` before assuming it died;
	 *   once Pi was observed busy/queued (or a turn/human input occurred) and is now idle with nothing queued, retry.
	 */
	function maybeRetry(ctx: ExtensionContext): void {
		const item = pending;
		if (!item || item.confirmed) return;
		const elapsed = now() - item.submittedAt;
		if (elapsed < retryMs) return;
		if (!item.seenInput) {
			submit(item);
			return;
		}
		let busy = false;
		try { busy = !ctx.isIdle() || ctx.hasPendingMessages(); } catch { busy = true; }
		if (busy) {
			item.sawPostInputActivity = true;
			return;
		}
		if (item.sawPostInputActivity || elapsed >= preflightGraceMs) {
			submit(item);
		}
	}

	function abortNow(ctx: ExtensionContext, msg: ManagerInboxMessage, end: number): void {
		pending = undefined;
		inboxCursor = { offset: end, lastSeq: msg.seq };
		inboxSeq = msg.seq;
		terminate("aborted_by_manager");
		try { ctx.abort(); } catch { /* not streaming */ }
		try { ctx.shutdown(); } catch { /* headless */ }
	}

	/**
	 * Drive inbox delivery: one verified message in flight at a time, committed only after Pi confirms it.
	 * `abort` is executed immediately (it supersedes an unconfirmed steer). Returns the messages handled this call.
	 */
	function pollInbox(): ManagerInboxMessage[] {
		if (stopped || !ctxRef) return [];
		const ctx = ctxRef;
		const handled: ManagerInboxMessage[] = [];
		const done = commitPending();
		if (done) handled.push(done);
		let res;
		// While something is in flight (an inbox message, or the brief which goes first), only scan ahead for an abort.
		const from: JsonlCursor = pending?.msg ? { offset: pending.end!, lastSeq: pending.msg.seq } : inboxCursor;
		try { res = readJsonlFrom<ManagerInboxMessage>(p.inboxPath, from, { identity, kinds: MANAGER_INBOX_KINDS }); }
		catch { return handled; }
		for (let i = 0; i < res.accepted.length; i++) {
			const msg = res.accepted[i];
			if (msg.kind === "abort") {
				abortNow(ctx, msg, res.ends[i]);
				handled.push(msg);
				return handled;
			}
			if (pending) continue;     // only scanning ahead for an abort
			const text = typeof msg.payload.text === "string" ? msg.payload.text : "";
			if (!text) {
				// Nothing to deliver: commit directly (ordered after everything before it).
				inboxCursor = { offset: res.ends[i], lastSeq: msg.seq };
				inboxSeq = msg.seq;
				handled.push(msg);
				continue;
			}
			const marker = `[pi-factory manager ${msg.kind} #${msg.seq}]`;
			pending = { marker, text: `${marker}\n${text}`, deliverAs: msg.kind === "steer" ? "steer" : "followUp", msg, end: res.ends[i],
				submittedAt: 0, seenInput: false, sawPostInputActivity: false, confirmed: false, attempts: 0 };
			submit(pending);
			const confirmedNow = commitPending();
			if (confirmedNow) handled.push(confirmedNow);
		}
		if (pending) maybeRetry(ctx);
		// Invalid lines after the last message can be skipped once nothing earlier is still pending.
		if (!pending && res.cursor.offset > inboxCursor.offset) inboxCursor = { ...res.cursor, lastSeq: inboxCursor.lastSeq };
		return handled;
	}

	const onInboxChange = () => { pollInbox(); };
	function startInbox(): void {
		if (!timersOn || stopped || inboxTimerStarted) return;
		inboxTimerStarted = true;
		if (inboxPollMs <= 0) return;
		const poll = setInterval(pollInbox, inboxPollMs);
		poll.unref();
		timers.push(poll);
		try {
			// Stat-polling watcher: works even when the inbox file does not exist yet.
			watchFile(p.inboxPath, { interval: Math.max(100, Math.floor(inboxPollMs / 2)), persistent: false }, onInboxChange);
			watching = true;
		} catch { /* interval polling still runs */ }
	}

	function clearTimers(): void {
		for (const t of timers.splice(0)) clearInterval(t);
		// Remove only this instance's listener: a reloaded instance may already watch the same path.
		if (watching) { unwatchFile(p.inboxPath, onInboxChange); watching = false; }
	}

	/** Terminal: the worker process is going away (quit, manager abort, explicit stop). */
	function terminate(reason: string): void {
		if (stopped) return;
		emit("stopped", { reason, inboxSeq });
		stopped = true;
		clearTimers();
	}

	/**
	 * Non-terminal: Pi is replacing this extension runtime (reload/new/resume/fork) inside the same live
	 * process; a fresh hook instance will continue the attempt with a resumed `hello`.
	 */
	function detach(reason: string): void {
		if (stopped) return;
		emit("heartbeat", { inboxSeq, replacing: reason });
		stopped = true;
		ctxRef = undefined;
		clearTimers();
	}
	let inboxTimerStarted = false;

	pi.registerTool({
		name: "factory_report",
		label: "Factory Report",
		description:
			"Report ticket progress to the pi-factory Manager. kind=checkpoint for progress, kind=needs_you when you are blocked on the human " +
			"(then stop and wait — the human answers in this pane), kind=handoff when the ticket's work is complete and ready for Manager " +
			"verification (gate + cross-family review). You cannot accept or approve your own work.",
		promptSnippet: "factory_report: checkpoint | needs_you | handoff to the pi-factory Manager",
		parameters: ReportParams,
		async execute(_id, params): Promise<{ content: { type: "text"; text: string }[]; details: { sent: boolean; seq?: number } }> {
			if (stopped) return { content: [{ type: "text", text: "pi-factory: this attempt has stopped; report not sent." }], details: { sent: false } };
			const summary = truncateUtf8(String(params.summary ?? ""), MAX_SUMMARY_BYTES);
			const details = sanitizeDetails(params.details);
			const event = emit(params.kind, { summary, ...(details ? { details } : {}) });
			const next = params.kind === "needs_you"
				? "Stop now and wait for the human to reply in this pane."
				: params.kind === "handoff"
					? "Handoff requested. The Manager will snapshot, gate and review your worktree; do not claim it is accepted."
					: "Continue working.";
			return {
				content: [{ type: "text", text: event ? `pi-factory: ${params.kind} reported (seq ${event.seq}). ${next}` : "pi-factory: report could not be written." }],
				details: { sent: Boolean(event), seq: event?.seq },
			};
		},
	});

	/** Bind the live session context, then drain commands queued while Pi was starting. */
	function bind(ctx: ExtensionContext): void {
		if (stopped) return;
		const first = !ctxRef;
		ctxRef = ctx;
		if (first) {
			pollInbox();
			startInbox();
		}
	}

	pi.on("session_start", (_event, ctx) => {
		if (stopped) return;
		// The brief uses the same confirmed-delivery path; it is re-sent until Pi confirms it (once per attempt).
		if (!briefDelivered && !pending && p.brief.trim()) {
			const owns = p.owns.length ? p.owns.map(o => `- ${o}`).join("\n") : "- (none declared)";
			const marker = `[pi-factory ticket brief ${p.ticketKey}]`;
			pending = { marker, deliverAs: "followUp", submittedAt: 0, seenInput: false, sawPostInputActivity: false, confirmed: false, attempts: 0,
				text: `${marker}\n${p.brief}\n\nOwns (only change these paths):\n${owns}\n\nUse factory_report to send checkpoint / needs_you / handoff to the pi-factory Manager.` };
			submit(pending);
			commitPending();
		}
		bind(ctx);
	});
	pi.on("message_start", (event, ctx) => {
		if (stopped) return;
		bind(ctx);
		const text = messageText(event.message);
		if (pending && !pending.confirmed && text !== undefined && text === pending.text) {
			pending.confirmed = true;
			// Commit, then submit the next queued inbox message (strict order, one in flight).
			if (ctxRef) pollInbox(); else commitPending();
		}
	});
	pi.on("turn_end", (event, ctx) => {
		if (stopped) return;
		if (pending?.seenInput && !pending.confirmed) pending.sawPostInputActivity = true;
		emit("turn_end", { turnIndex: typeof event.turnIndex === "number" ? event.turnIndex : undefined, inboxSeq });
		bind(ctx);
	});
	pi.on("input", (event, ctx) => {
		if (stopped) return { action: "continue" };
		// Our own sendUserMessage deliveries arrive as source "extension"; only a human (pane / rpc) clears needs_you.
		if (event.source === "extension") {
			if (pending && typeof event.text === "string" && event.text === pending.text) pending.seenInput = true;
		} else {
			if (pending?.seenInput && !pending.confirmed) pending.sawPostInputActivity = true;
			emit("input", { source: event.source, chars: typeof event.text === "string" ? event.text.length : 0, inboxSeq });
		}
		bind(ctx);
		return { action: "continue" };
	});
	pi.on("session_shutdown", (event) => {
		const reason = typeof event.reason === "string" ? event.reason : "unknown";
		// Only `quit` ends the process. reload/new/resume/fork rebind a fresh hook instance in the same live pane.
		if (reason === "quit") terminate("session_quit");
		else detach(`session_${reason}`);
	});

	// TMUX_PANE (set by tmux for the pane's process tree) binds this handshake to the live pane instance.
	const paneId = typeof env.TMUX_PANE === "string" && /^%\d+$/.test(env.TMUX_PANE) ? env.TMUX_PANE : undefined;
	// PI_FACTORY_LAUNCH_PID (exported by run.sh as its own pid = the pane's #{pane_pid}) binds it to this exact launch.
	const launchPid = Number(env[WORKER_LAUNCH_PID_ENV]);
	emit("hello", { worktreePath: p.worktreePath, ...(paneId ? { paneId } : {}),
		...(Number.isSafeInteger(launchPid) && launchPid > 0 ? { launchPid } : {}), pid: process.pid, inboxSeq, resumed: seq > 0 });

	const envHeartbeat = Number(env[WORKER_HEARTBEAT_ENV]);
	const heartbeatMs = opts.heartbeatMs ?? p.heartbeatMs ?? (Number.isFinite(envHeartbeat) && envHeartbeat >= 10 ? envHeartbeat : DEFAULT_HEARTBEAT_MS);
	const inboxPollMs = opts.inboxPollMs ?? p.inboxPollMs ?? DEFAULT_INBOX_POLL_MS;
	if (timersOn) {
		// Liveness starts immediately; inbox consumption waits for a bound session context (see bind()).
		const hb = setInterval(heartbeat, heartbeatMs);
		hb.unref();
		timers.push(hb);
	}

	return {
		packet: p,
		get seq() { return seq; },
		get inboxSeq() { return inboxSeq; },
		get pendingDelivery() { return pending?.marker; },
		emit, heartbeat, pollInbox,
		stop: () => terminate("stopped"),
	};
}

/** E2-02 sidecar entry point. A no-op unless `PI_FACTORY_WORKER_PACKET` is set. */
export default function workerHook(pi: ExtensionAPI): void {
	installWorkerHook(pi);
}

/** Exposed for tests and the Manager: maximum single IPC line size in bytes. */
export { MAX_IPC_LINE_BYTES };
