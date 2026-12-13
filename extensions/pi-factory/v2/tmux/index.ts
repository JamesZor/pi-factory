/**
 * E2-02 `TmuxTicketRunner`: spawns one interactive ticket worker per tmux window and talks to it only through
 * the structured sidecar files (`outbox.jsonl` ← worker, `inbox.jsonl` → worker). It never uses
 * `tmux send-keys` or `tmux capture-pane`, and it never trusts a worker's claim of success: `handoff` is
 * folded into `handoff_requested`, a request for Manager-side snapshot, gate and cross-family review.
 */
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { NodeHandler } from "../graph/index.ts";
import type { RunTicketFlowOptions } from "../flow/manager.ts";
import type { CandidateReviewer, TicketExecutor } from "../nodes/ticket-loop.ts";
import type { FlowCheckpoint, ManagerInboxKind, ManagerInboxMessage, TicketRecord, WorkerOutboxEvent } from "../types.ts";
import {
	MAX_IPC_LINE_BYTES, WORKER_EVENT_KINDS, appendIpcLine, checkEnvelope, durableMaxSeq, encodeIpcLine, forgedVerdictCheck, identityOf,
	initialCursor, isIpcId, isIpcNonce, readJsonlFrom, truncateUtf8, validateWorkerPacket, MANAGER_INBOX_KINDS,
} from "./protocol.ts";
import type { IpcIdentity, JsonlCursor, RejectedLine, WorkerPacket } from "./protocol.ts";

export * from "./protocol.ts";

/** Graph-node seam. Interactive tmux tickets are driven by `runTmuxTicketFlow`, not the headless graph. */
export const runTmuxTicket: NodeHandler = async () => ({
	status: "needs_you",
	reason: "tmux_ticket nodes run through TmuxTicketRunner (runTmuxTicketFlow); the headless graph cannot drive an interactive pane",
});

// Naming -----------------------------------------------------------------------------------

const MAX_TMUX_NAME = 64;

/**
 * Make a tmux session/window name that tmux can never misparse: `:` (session:window), `.` (window.pane) and
 * every other character outside `[A-Za-z0-9_-]` collapse into single `-`; length is bounded.
 */
export function sanitizeTmuxName(raw: string, prefix = "pf"): string {
	const clean = (s: string) => String(s).replace(/[^A-Za-z0-9_-]+/g, "-").replace(/-{2,}/g, "-").replace(/^-+|-+$/g, "");
	const head = clean(prefix);
	let body = clean(raw);
	if (head && (body === head || body.startsWith(`${head}-`))) body = body.slice(head.length).replace(/^-+/, "");
	const joined = head ? (body ? `${head}-${body}` : head) : (body || "pf");
	return joined.slice(0, MAX_TMUX_NAME).replace(/-+$/, "") || "pf";
}

// Launcher ---------------------------------------------------------------------------------

export const DEFAULT_WORKER_HOOK_PATH = fileURLToPath(new URL("../worker-hook.ts", import.meta.url));

/** POSIX single-quote a value for sh. Rejects NUL and line breaks rather than trying to escape them. */
export function shellQuote(value: string): string {
	if (/[\0\r\n]/.test(value)) throw new Error("refusing to shell-quote a value containing NUL or a line break");
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

function writeFileAtomic(path: string, content: string, mode: number): void {
	const tmp = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(tmp, content, { flag: "wx", mode });
		chmodSync(tmp, mode);
		renameSync(tmp, path);
	} finally { rmSync(tmp, { force: true }); }
}

function ensurePrivateFile(path: string): void {
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (stat && !stat.isFile()) throw new Error(`unsafe IPC path (not a regular file): ${path}`);
	if (!stat) writeFileSync(path, "", { flag: "wx", mode: 0o600 });
}

export interface WorkerLauncherPaths {
	packetPath: string;
	scriptPath: string;
	outboxPath: string;
	inboxPath: string;
}

/**
 * Write `packet.json` (0600) and an executable `run.sh` (0700). The script only exports the packet path,
 * `cd`s into the worktree and `exec`s `pi -e <worker-hook>`; ticket text stays in the packet, never in a
 * shell or tmux command string.
 */
export function writeWorkerLauncher(runtimeDir: string, packet: WorkerPacket, opts: { workerHookPath?: string } = {}): WorkerLauncherPaths {
	const valid = validateWorkerPacket(packet);
	if (!valid.ok) throw new Error(`invalid worker packet: ${valid.error}`);
	if (!isAbsolute(runtimeDir)) throw new Error("runtimeDir must be absolute");
	const dirStat = lstatSync(runtimeDir, { throwIfNoEntry: false });
	if (dirStat && !dirStat.isDirectory()) throw new Error(`unsafe runtime dir: ${runtimeDir}`);
	mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
	chmodSync(runtimeDir, 0o700);
	const packetPath = join(runtimeDir, "packet.json");
	const scriptPath = join(runtimeDir, "run.sh");
	const hook = resolve(opts.workerHookPath ?? DEFAULT_WORKER_HOOK_PATH);
	const piBin = packet.piBin ?? "pi";
	writeFileAtomic(packetPath, `${JSON.stringify(packet, null, 2)}\n`, 0o600);
	for (const path of [packet.outboxPath, packet.inboxPath]) {
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		ensurePrivateFile(path);
	}
	const args = [shellQuote(piBin), "-e", shellQuote(hook)];
	if (packet.model) args.push("--model", shellQuote(packet.model));
	if (packet.thinking) args.push("--thinking", shellQuote(packet.thinking));
	const script = [
		"#!/bin/sh",
		"# Generated by pi-factory (E2-02). Ticket text lives only in packet.json, never in this script.",
		"set -eu",
		`PI_FACTORY_WORKER_PACKET=${shellQuote(packetPath)}`,
		"export PI_FACTORY_WORKER_PACKET",
		"# Bind the worker's hello to this exact launch: tmux execs `sh run.sh` directly, so $$ is #{pane_pid}.",
		"PI_FACTORY_LAUNCH_PID=$$",
		"export PI_FACTORY_LAUNCH_PID",
		`cd ${shellQuote(packet.worktreePath)}`,
		`exec ${args.join(" ")}`,
		"",
	].join("\n");
	writeFileAtomic(scriptPath, script, 0o700);
	return { packetPath, scriptPath, outboxPath: packet.outboxPath, inboxPath: packet.inboxPath };
}

// Manager-side IPC -------------------------------------------------------------------------

export interface OutboxReadResult {
	events: WorkerOutboxEvent[];
	rejected: RejectedLine[];
	cursor: JsonlCursor;
}

/**
 * Cursor-based reader of a worker's `outbox.jsonl`. Ignores an unterminated final line, rejects lines over
 * 4 KiB, malformed JSON, envelopes with the wrong `(flowId, ticketKey, attemptId, nonce)`, non-increasing
 * `seq`, unknown kinds and payloads carrying verdict fields. Rejected lines are optionally quarantined.
 */
export class OutboxReader {
	readonly path: string;
	readonly identity: IpcIdentity;
	readonly quarantinePath: string | undefined;
	cursor: JsonlCursor;

	constructor(path: string, identity: IpcIdentity, opts: { cursor?: JsonlCursor; quarantinePath?: string } = {}) {
		this.path = path;
		this.identity = identityOf(identity);
		this.cursor = { ...(opts.cursor ?? initialCursor()) };
		this.quarantinePath = opts.quarantinePath;
	}

	read(): OutboxReadResult {
		const res = readJsonlFrom<WorkerOutboxEvent>(this.path, this.cursor, {
			identity: this.identity, kinds: WORKER_EVENT_KINDS, extraCheck: forgedVerdictCheck,
		});
		this.cursor = res.cursor;
		if (this.quarantinePath && res.rejected.length) {
			try {
				appendFileSync(this.quarantinePath, res.rejected.map(r => `${JSON.stringify({ at: new Date().toISOString(), ...r })}\n`).join(""), { mode: 0o600 });
			} catch { /* quarantine is best-effort diagnostics */ }
		}
		return { events: res.accepted, rejected: res.rejected, cursor: { ...res.cursor } };
	}
}

/** Append one Manager message to a worker's inbox (validated, ≤4 KiB, single O_APPEND line ending in `\n`). */
export function appendInboxMessage(inboxPath: string, msg: ManagerInboxMessage): void {
	if (!msg || typeof msg !== "object" || !isIpcId(msg.flowId) || !isIpcId(msg.ticketKey) || !isIpcId(msg.attemptId) || !isIpcNonce(msg.nonce)) {
		throw new Error("invalid inbox message: identity");
	}
	const check = checkEnvelope(msg, identityOf(msg), MANAGER_INBOX_KINDS);
	if (!check.ok) throw new Error(`invalid inbox message: ${check.reason}`);
	appendIpcLine(inboxPath, encodeIpcLine(msg));
}

// Runner -----------------------------------------------------------------------------------

export type TmuxExecResult = { code: number; stdout: string; stderr: string };
export type TmuxExec = (args: string[]) => Promise<TmuxExecResult>;
export type WorkerState = "running" | "needs_you" | "handoff_requested" | "stopped" | "unresponsive";

export const defaultTmuxExec: TmuxExec = args => new Promise(resolvePromise => {
	execFile("tmux", args, { timeout: 15_000, maxBuffer: 1024 * 1024, encoding: "utf8" }, (error, stdout, stderr) => {
		const code = error ? (typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === "number"
			? (error as unknown as { code: number }).code : (error as NodeJS.ErrnoException).code === "ENOENT" ? 127 : 1) : 0;
		resolvePromise({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? (error ? error.message : "")) });
	});
});

/** Untrusted worker request for Manager verification. Carries no verdict, by construction. */
export interface HandoffRequest {
	seq: number;
	summary: string;
	details?: Record<string, unknown>;
	at: number;
}

/** JSON-serializable attempt record; persist it (e.g. in a checkpoint) and pass it back to `reattach`. */
export interface TmuxAttempt extends IpcIdentity {
	v: 1;
	runtimeDir: string;
	packetPath: string;
	scriptPath: string;
	outboxPath: string;
	inboxPath: string;
	worktreePath: string;
	sessionName: string;
	windowName: string;
	paneId: string;
	/** Random per-attempt token stored on the pane (`@pf_token`) before the launcher starts; binds pane instance. */
	paneToken: string;
	/** `#{pane_pid}` of the launch we started (changes on any respawn); binds the live process to this attempt. */
	panePid: number;
	createdAt: number;
	cursor: JsonlCursor;
	/** Last Manager inbox sequence number written. */
	inboxSeq: number;
	/** State folded from accepted events (before liveness checks). */
	eventState: Exclude<WorkerState, "unresponsive">;
	/** Derived state after liveness checks. */
	state: WorkerState;
	/** Latest accepted `hello` (a reloaded hook re-sends one). */
	helloSeq?: number;
	helloWorktreePath?: string;
	helloPaneId?: string;
	/** `PI_FACTORY_LAUNCH_PID` reported in the latest hello (the `sh run.sh` pid, i.e. our launch's pane_pid). */
	helloLaunchPid?: number;
	lastEventAt?: number;
	lastSummary?: string;
	needsYouSummary?: string;
	handoff?: HandoffRequest;
	stopReason?: string;
	rejectedCount: number;
}

export interface SpawnAttemptInput {
	runtimeDir: string;
	flowId: string;
	ticketKey: string;
	worktreePath: string;
	owns: string[];
	brief: string;
	attemptId?: string;
	nonce?: string;
	model?: string;
	thinking?: string;
	heartbeatMs?: number;
}

export interface PollResult {
	state: WorkerState;
	events: WorkerOutboxEvent[];
	rejected: RejectedLine[];
	/** Present while the worker requests handoff. The Manager must snapshot, gate and review before accepting. */
	handoff?: HandoffRequest;
	paneAlive?: boolean;
}

export type ReattachResult =
	| { status: "attached"; attempt: TmuxAttempt }
	| { status: "paused_orphan"; reason: string; attempt: TmuxAttempt };

export interface TmuxTicketRunnerOptions {
	/** Session is `pf-<repoSlug>`; defaults to the basename of `repoRoot`. */
	repoSlug?: string;
	repoRoot?: string;
	tmuxExec?: TmuxExec;
	piBin?: string;
	workerHookPath?: string;
	/** No outbox event (heartbeat included) for this long marks a live pane `unresponsive`. Default 45 s. */
	unresponsiveMs?: number;
	now?: () => number;
}

interface PaneInfo { paneId: string; dead: boolean; deadStatus?: number; sessionName: string; token: string; pid: number }

const PANE_TOKEN_OPTION = "@pf_token";
/** Holds the pane open (doing nothing) until options are set and `respawn-pane` starts the real launcher. */
const PLACEHOLDER_COMMAND = ["sh", "-c", "while :; do sleep 3600; done"];
const sessionLocks = new Map<string, Promise<unknown>>();

/** In-process FIFO per tmux session so concurrent first spawns never race `has-session` → `new-session`. */
async function withSessionLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
	const prev = sessionLocks.get(key) ?? Promise.resolve();
	const run = prev.then(fn, fn);
	const tail = run.then(() => undefined, () => undefined);
	sessionLocks.set(key, tail);
	try { return await run; }
	finally { if (sessionLocks.get(key) === tail) sessionLocks.delete(key); }
}

/** Folds accepted events into state. `handoff` only ever yields `handoff_requested`. */
export function foldWorkerEvent(attempt: TmuxAttempt, event: WorkerOutboxEvent, at: number): void {
	attempt.lastEventAt = at;
	const summary = typeof event.payload.summary === "string" ? truncateUtf8(event.payload.summary, 2000) : undefined;
	if (attempt.eventState === "stopped") return;
	switch (event.kind) {
		case "hello":
			attempt.helloSeq = event.seq;
			attempt.helloWorktreePath = typeof event.payload.worktreePath === "string" ? event.payload.worktreePath : undefined;
			attempt.helloPaneId = typeof event.payload.paneId === "string" ? event.payload.paneId : undefined;
			attempt.helloLaunchPid = typeof event.payload.launchPid === "number" && Number.isSafeInteger(event.payload.launchPid) ? event.payload.launchPid : undefined;
			return;
		case "input":
			// A human typed in the live pane: whatever the worker was waiting on, it is active again.
			if (attempt.eventState === "needs_you" || attempt.eventState === "handoff_requested") {
				attempt.eventState = "running";
				delete attempt.needsYouSummary;
				delete attempt.handoff;
			}
			return;
		case "checkpoint":
			if (summary !== undefined) attempt.lastSummary = summary;
			return;
		case "needs_you":
			attempt.eventState = "needs_you";
			attempt.needsYouSummary = summary ?? "Worker needs you";
			delete attempt.handoff;
			return;
		case "handoff": {
			const details = event.payload.details;
			attempt.eventState = "handoff_requested";
			attempt.handoff = { seq: event.seq, summary: summary ?? "", at,
				...(details && typeof details === "object" && !Array.isArray(details) ? { details: details as Record<string, unknown> } : {}) };
			delete attempt.needsYouSummary;
			return;
		}
		case "stopped":
			attempt.eventState = "stopped";
			attempt.stopReason = typeof event.payload.reason === "string" ? truncateUtf8(event.payload.reason, 200) : "stopped";
			return;
		default:
			return; // heartbeat / turn_end only refresh liveness
	}
}

export class TmuxTicketRunner {
	readonly sessionName: string;
	readonly tmuxExec: TmuxExec;
	readonly piBin: string | undefined;
	readonly workerHookPath: string;
	readonly unresponsiveMs: number;
	readonly now: () => number;

	constructor(opts: TmuxTicketRunnerOptions = {}) {
		const slug = opts.repoSlug ?? (opts.repoRoot ? basename(resolve(opts.repoRoot)) : "repo");
		this.sessionName = sanitizeTmuxName(slug);
		this.tmuxExec = opts.tmuxExec ?? defaultTmuxExec;
		this.piBin = opts.piBin;
		this.workerHookPath = opts.workerHookPath ?? DEFAULT_WORKER_HOOK_PATH;
		this.unresponsiveMs = opts.unresponsiveMs ?? 45_000;
		this.now = opts.now ?? Date.now;
	}

	private async tmux(args: string[]): Promise<TmuxExecResult> {
		if (args.includes("send-keys") || args.includes("capture-pane")) throw new Error("TmuxTicketRunner never sends keys or scrapes panes");
		return this.tmuxExec(args);
	}

	/** Write the launcher and spawn a `remain-on-exit` window running `sh run.sh`. */
	async spawnAttempt(input: SpawnAttemptInput): Promise<TmuxAttempt> {
		const attemptId = input.attemptId ?? `a-${randomUUID()}`;
		const nonce = input.nonce ?? randomBytes(16).toString("hex");
		const runtimeDir = resolve(input.runtimeDir);
		const packet: WorkerPacket = {
			v: 1, flowId: input.flowId, ticketKey: input.ticketKey, attemptId, nonce,
			worktreePath: resolve(input.worktreePath),
			outboxPath: join(runtimeDir, "outbox.jsonl"), inboxPath: join(runtimeDir, "inbox.jsonl"),
			owns: [...input.owns], brief: input.brief,
			...(this.piBin ? { piBin: this.piBin } : {}),
			...(input.model ? { model: input.model } : {}),
			...(input.thinking ? { thinking: input.thinking } : {}),
			...(input.heartbeatMs ? { heartbeatMs: input.heartbeatMs } : {}),
		};
		const paths = writeWorkerLauncher(runtimeDir, packet, { workerHookPath: this.workerHookPath });
		const windowName = sanitizeTmuxName(`${input.ticketKey}-${attemptId.replace(/^a-/, "").slice(0, 8)}`, "t");
		const session = this.sessionName;
		const paneToken = randomBytes(16).toString("hex");
		const fail = (what: string, r: TmuxExecResult) => new Error(`tmux ${what} failed (${r.code}): ${truncateUtf8(r.stderr.trim() || r.stdout.trim(), 300)}`);
		const paneId = await withSessionLock(session, async () => {
			const newWindow = () => this.tmux(["new-window", "-d", "-P", "-F", "#{pane_id}", "-t", `=${session}:`, "-n", windowName, "-c", packet.worktreePath, ...PLACEHOLDER_COMMAND]);
			const has = await this.tmux(["has-session", "-t", `=${session}`]);
			let spawn = has.code === 0 ? await newWindow()
				: await this.tmux(["new-session", "-d", "-P", "-F", "#{pane_id}", "-s", session, "-n", windowName, "-c", packet.worktreePath, ...PLACEHOLDER_COMMAND]);
			// Another process created the session between has-session and new-session: join it instead.
			if (has.code !== 0 && spawn.code !== 0 && /duplicate session/i.test(spawn.stderr)) spawn = await newWindow();
			const id = spawn.stdout.trim().split("\n")[0]?.trim() ?? "";
			if (spawn.code !== 0 || !/^%\d+$/.test(id)) throw fail("spawn", spawn);
			return id;
		});
		let panePid = 0;
		// The placeholder keeps the pane alive while it is armed, so a launcher that exits instantly still
		// leaves a dead pane (with its exit status) behind instead of vanishing before remain-on-exit applies.
		try {
			for (const args of [
				["set-option", "-w", "-t", paneId, "remain-on-exit", "on"],
				["set-option", "-p", "-t", paneId, PANE_TOKEN_OPTION, paneToken],
				["respawn-pane", "-k", "-t", paneId, "-c", packet.worktreePath, "sh", paths.scriptPath],
			]) {
				const r = await this.tmux(args);
				if (r.code !== 0) throw fail(args[0], r);
			}
			const pidRes = await this.tmux(["display-message", "-p", "-t", paneId, "#{pane_pid}"]);
			panePid = Number(pidRes.stdout.trim());
			if (pidRes.code !== 0 || !Number.isSafeInteger(panePid) || panePid <= 0) throw fail("display-message pane_pid", pidRes);
		} catch (error) {
			await this.tmux(["kill-pane", "-t", paneId]).catch(() => undefined);
			throw error;
		}
		return {
			v: 1, flowId: packet.flowId, ticketKey: packet.ticketKey, attemptId, nonce, runtimeDir,
			packetPath: paths.packetPath, scriptPath: paths.scriptPath, outboxPath: paths.outboxPath, inboxPath: paths.inboxPath,
			worktreePath: packet.worktreePath, sessionName: session, windowName, paneId, paneToken, panePid, createdAt: this.now(),
			cursor: initialCursor(), inboxSeq: 0, eventState: "running", state: "running", rejectedCount: 0,
		};
	}

	private async listPanes(): Promise<PaneInfo[] | undefined> {
		const res = await this.tmux(["list-panes", "-a", "-F", `#{pane_id}\t#{pane_dead}\t#{pane_dead_status}\t#{session_name}\t#{pane_pid}\t#{${PANE_TOKEN_OPTION}}`]);
		if (res.code !== 0) return /no server running|no sessions|error connecting/i.test(res.stderr) ? [] : undefined;
		return res.stdout.split("\n").filter(Boolean).map(line => {
			const [paneId = "", dead = "0", status = "", sessionName = "", pid = "", token = ""] = line.split("\t");
			return { paneId, dead: dead === "1", deadStatus: status === "" ? undefined : Number(status), sessionName, token, pid: Number(pid) };
		});
	}

	/**
	 * The live pane instance AND launch for this attempt: same ID, same session, our per-attempt token, and the
	 * `pane_pid` of the process we launched. `respawn-pane` keeps the ID and options but always changes the pid.
	 */
	private ownPane(attempt: TmuxAttempt, panes: PaneInfo[]): { pane?: PaneInfo; reason?: string } {
		const pane = panes.find(p => p.paneId === attempt.paneId);
		if (!pane) return { reason: `pane ${attempt.paneId} no longer exists` };
		if (pane.sessionName !== attempt.sessionName) return { reason: `pane ${attempt.paneId} belongs to another session` };
		if (!attempt.paneToken || pane.token !== attempt.paneToken) return { reason: `pane ${attempt.paneId} is a different pane instance (token mismatch)` };
		if (!attempt.panePid || pane.pid !== attempt.panePid) return { reason: `pane ${attempt.paneId} was respawned (pane_pid ${pane.pid} is not our launch ${attempt.panePid})` };
		return { pane };
	}

	private readOutbox(attempt: TmuxAttempt): OutboxReadResult {
		const reader = new OutboxReader(attempt.outboxPath, attempt, {
			cursor: attempt.cursor, quarantinePath: join(attempt.runtimeDir, "outbox.quarantine.jsonl"),
		});
		const res = reader.read();
		attempt.cursor = res.cursor;
		attempt.rejectedCount += res.rejected.length;
		return res;
	}

	/** Read new outbox events, fold them, then derive liveness (pane state + heartbeat freshness). */
	async pollAttempt(attempt: TmuxAttempt, opts: { checkPane?: boolean } = {}): Promise<PollResult> {
		const at = this.now();
		const { events, rejected } = this.readOutbox(attempt);
		for (const event of events) foldWorkerEvent(attempt, event, at);
		let paneAlive: boolean | undefined;
		if (opts.checkPane !== false && attempt.eventState !== "stopped") {
			const panes = await this.listPanes();
			if (panes) {
				const { pane, reason } = this.ownPane(attempt, panes);
				paneAlive = Boolean(pane && !pane.dead);
				if (!paneAlive) {
					attempt.eventState = "stopped";
					attempt.stopReason = pane ? `pane_exited${pane.deadStatus === undefined ? "" : `:${pane.deadStatus}`}` : `pane_missing: ${reason}`;
				}
			}
		}
		attempt.state = this.deriveState(attempt, at);
		return { state: attempt.state, events, rejected, paneAlive, ...(attempt.handoff && attempt.state === "handoff_requested" ? { handoff: { ...attempt.handoff } } : {}) };
	}

	private deriveState(attempt: TmuxAttempt, at: number): WorkerState {
		if (attempt.eventState === "stopped") return "stopped";
		const last = attempt.lastEventAt ?? attempt.createdAt;
		if (at - last > this.unresponsiveMs) return "unresponsive";
		return attempt.eventState;
	}

	/**
	 * Re-adopt a persisted attempt (after a Manager restart). A bare pane ID is never trusted: the pane must still
	 * exist, be alive, be in our session and carry this attempt's pane token (so a recycled `%N` after a tmux server
	 * restart is rejected) and still run the launch we started (`pane_pid`; a respawned pane is rejected), AND the
	 * latest outbox `hello` must carry this attempt's nonce, worktree, pane ID and launch pid.
	 * The inbox sequence is recovered from the durable inbox, never only from the stored record.
	 */
	async reattach(record: TmuxAttempt): Promise<ReattachResult> {
		const attempt: TmuxAttempt = structuredClone(record);
		const orphan = (reason: string): ReattachResult => ({ status: "paused_orphan", reason, attempt });
		if (!/^%\d+$/.test(attempt.paneId)) return orphan("invalid pane id");
		const panes = await this.listPanes();
		if (!panes) return orphan("tmux list-panes failed");
		attempt.inboxSeq = Math.max(attempt.inboxSeq || 0, durableMaxSeq(attempt.inboxPath, identityOf(attempt), MANAGER_INBOX_KINDS));
		const { pane, reason } = this.ownPane(attempt, panes);
		if (!pane) return orphan(reason!);
		if (pane.dead) return orphan(`pane ${attempt.paneId} has exited`);
		// Re-fold from the beginning so the handshake is verified against the file, not the stored record.
		Object.assign(attempt, { cursor: initialCursor(), eventState: "running", rejectedCount: 0 } satisfies Partial<TmuxAttempt>);
		for (const key of ["helloSeq", "helloWorktreePath", "helloPaneId", "helloLaunchPid", "lastEventAt", "lastSummary", "needsYouSummary", "handoff", "stopReason"] as const) delete attempt[key];
		const at = this.now();
		for (let guard = 0; guard < 4096; guard++) {
			const before = attempt.cursor.offset;
			const { events } = this.readOutbox(attempt);
			for (const event of events) foldWorkerEvent(attempt, event, at);
			if (attempt.cursor.offset === before) break;
		}
		if (attempt.helloSeq === undefined) return orphan("no hello handshake with this attempt's nonce");
		if (attempt.helloWorktreePath !== attempt.worktreePath) return orphan("hello handshake worktree does not match");
		if (attempt.helloPaneId !== attempt.paneId) return orphan("hello handshake pane does not match the live pane");
		if (attempt.helloLaunchPid !== attempt.panePid) return orphan("hello handshake is not from the live launch (launch pid mismatch)");
		if (attempt.eventState === "stopped") return orphan(`worker reported stopped (${attempt.stopReason ?? "unknown"})`);
		attempt.state = attempt.eventState;
		return { status: "attached", attempt };
	}

	private send(attempt: TmuxAttempt, kind: ManagerInboxKind, payload: Record<string, unknown>): ManagerInboxMessage {
		// The durable inbox is authoritative: a crash after append but before persisting inboxSeq must not reuse a seq.
		const last = Math.max(attempt.inboxSeq || 0, durableMaxSeq(attempt.inboxPath, identityOf(attempt), MANAGER_INBOX_KINDS));
		const msg: ManagerInboxMessage = { v: 1, ...identityOf(attempt), seq: last + 1, kind, payload };
		appendInboxMessage(attempt.inboxPath, msg);
		attempt.inboxSeq = msg.seq;
		return msg;
	}

	/** Deliver a steer to the worker (`pi.sendUserMessage`). A Manager steer also clears `needs_you`. */
	steer(attempt: TmuxAttempt, text: string): ManagerInboxMessage {
		const msg = this.send(attempt, "steer", { text: truncateUtf8(text, MAX_IPC_LINE_BYTES - 1024) });
		if (attempt.eventState === "needs_you" || attempt.eventState === "handoff_requested") {
			attempt.eventState = "running";
			delete attempt.needsYouSummary;
			delete attempt.handoff;
			attempt.state = this.deriveState(attempt, this.now());
		}
		return msg;
	}

	note(attempt: TmuxAttempt, text: string): ManagerInboxMessage {
		return this.send(attempt, "note", { text: truncateUtf8(text, MAX_IPC_LINE_BYTES - 1024) });
	}

	abort(attempt: TmuxAttempt, reason = "aborted by manager"): ManagerInboxMessage {
		return this.send(attempt, "abort", { reason: truncateUtf8(reason, 500) });
	}

	/** True while this attempt's own pane instance exists and its process has not exited. Unknown → true (fail closed). */
	async isPaneProcessRunning(attempt: TmuxAttempt): Promise<boolean> {
		const panes = await this.listPanes();
		if (!panes) return true;
		const { pane } = this.ownPane(attempt, panes);
		return Boolean(pane && !pane.dead);
	}

	/** Close the worker's window (pane ID target; never by name). */
	async killAttempt(attempt: TmuxAttempt): Promise<void> {
		if (!/^%\d+$/.test(attempt.paneId)) return;
		const panes = await this.listPanes();
		// Never kill a recycled pane that is not ours.
		if (panes && this.ownPane(attempt, panes).pane) await this.tmux(["kill-pane", "-t", attempt.paneId]);
		attempt.eventState = "stopped";
		attempt.stopReason = "killed_by_manager";
		attempt.state = "stopped";
	}
}

// Ticket-loop integration --------------------------------------------------------------------

/** Manager-side verdict on a worker handoff. Only the Manager can produce `ok: true`. */
export type HandoffVerdict = { ok: true } | { ok: false; reason: string };

/**
 * What the Manager verifies: the immutable publish candidate (commit C / tree), checked out by the ticket loop in a
 * private pinned worktree. The ticket loop re-checks after verification that HEAD, index and tree are still exactly
 * C, and publishes that same commit by CAS — so the verified bytes are the published bytes.
 */
export interface CandidateVerificationInput {
	ticket: TicketRecord;
	baseHead: string;
	candidateCommit: string;
	candidateTree: string;
	/** Pinned checkout of `candidateCommit` (NOT the worker's live worktree). */
	candidatePath: string;
	changedPaths: string[];
	integrationReReview: boolean;
	/** Untrusted worker request (summary/details are claims, not evidence). */
	handoff: HandoffRequest;
	attempt: TmuxAttempt;
}

export interface TmuxTicketPipelineOptions {
	flowId: string;
	/** Absolute per-ticket runtime dir (e.g. `.factory/runtime/<flowId>/<ticketKey>`). */
	runtimeDir: (ticket: TicketRecord) => string;
	/** REQUIRED manager-side verification (gate and/or cross-family review) of the actual publish candidate. */
	verifyCandidate: (input: CandidateVerificationInput) => HandoffVerdict | Promise<HandoffVerdict>;
	/** How long to wait for the worker process to exit after a handoff before killing it (default 30 s). */
	stopTimeoutMs?: number;
	brief?: (ticket: TicketRecord) => string;
	pollMs?: number;
	signal?: AbortSignal;
	model?: string;
	thinking?: string;
	/** Observe every poll (board updates, checkpointing the attempt record). */
	onPoll?: (attempt: TmuxAttempt, result: PollResult) => void;
	sleep?: (ms: number) => Promise<void>;
}

export interface TmuxTicketPipeline {
	/** Verify a pinned candidate against a recorded tmux handoff (fails closed without a recorded handoff or on live worktrees). */
	reviewCandidate: CandidateReviewer;
	/** Execute a ticket flow through this paired tmux pipeline so `executeTicket` can never run without `reviewCandidate`. */
	runFlow(
		manager: { runTicketFlow(opts: RunTicketFlowOptions): Promise<FlowCheckpoint> },
		opts: Omit<RunTicketFlowOptions, "executeTicket" | "reviewCandidate"> & { reviewCandidate?: CandidateReviewer },
	): Promise<FlowCheckpoint>;
}

/**
 * Adapts the runner to the ticket loop. A worker `handoff` is only a request: the internal executor stops the worker (so the
 * pane process can no longer edit the worktree that is about to be snapshotted/removed) and returns `done`, which lets
 * the loop snapshot, replay and pin the candidate. `reviewCandidate` then runs `verifyCandidate` against that pinned,
 * immutable candidate — the exact commit the loop publishes. The raw `executeTicket` callback is deliberately kept private
 * inside `runFlow` so callers cannot bypass `reviewCandidate`.
 */
export function createTmuxTicketPipeline(runner: TmuxTicketRunner, opts: TmuxTicketPipelineOptions): TmuxTicketPipeline {
	if (typeof opts?.verifyCandidate !== "function") throw new Error("createTmuxTicketPipeline requires a manager-side verifyCandidate");
	const sleep = opts.sleep ?? (ms => new Promise<void>(r => setTimeout(r, ms)));
	const handoffs = new Map<string, { handoff: HandoffRequest; attempt: TmuxAttempt; worktreePath: string }>();
	let flowArmed = false;

	const executeTicket: TicketExecutor = async (ticket, _baseHead, worktreePath) => {
		if (!flowArmed) {
			return { status: "needs_you", reason: `${ticket.key}: tmux ticket execution requires paired manager verification via runTmuxTicketFlow` };
		}
		handoffs.delete(ticket.key);
		const attempt = await runner.spawnAttempt({
			runtimeDir: opts.runtimeDir(ticket), flowId: opts.flowId, ticketKey: ticket.key, worktreePath, owns: ticket.owns,
			brief: opts.brief?.(ticket) ?? defaultBrief(ticket), model: opts.model, thinking: opts.thinking,
		});
		const park = (reason: string) => ({ status: "needs_you" as const, reason: `${ticket.key}: ${reason}` });
		for (;;) {
			if (opts.signal?.aborted) {
				runner.abort(attempt, "flow aborted");
				return park(`flow aborted (pane ${attempt.paneId})`);
			}
			const result = await runner.pollAttempt(attempt);
			opts.onPoll?.(attempt, result);
			switch (result.state) {
				case "handoff_requested": {
					const stopped = await stopWorker(runner, attempt, opts.stopTimeoutMs ?? 30_000, sleep, opts.pollMs ?? 1000);
					if (!stopped) return park(`worker in pane ${attempt.paneId} could not be stopped after handoff`);
					handoffs.set(ticket.key, { handoff: structuredClone(result.handoff!), attempt: structuredClone(attempt), worktreePath });
					return { status: "done" };
				}
				case "needs_you": return park(`needs_you in tmux pane ${attempt.paneId}: ${attempt.needsYouSummary ?? ""}`.trim());
				case "unresponsive": return park(`worker unresponsive in tmux pane ${attempt.paneId}`);
				case "stopped": return park(`worker stopped without handoff (${attempt.stopReason ?? "unknown"})`);
				default: break;
			}
			await sleep(opts.pollMs ?? 1000);
		}
	};

	const reviewCandidate: CandidateReviewer = async (candidate) => {
		const record = handoffs.get(candidate.ticket.key);
		if (!record) return { ok: false, reason: `no tmux handoff recorded for ${candidate.ticket.key} in this run; re-run the ticket` };
		if (resolve(candidate.worktreePath) === resolve(record.worktreePath)) {
			return { ok: false, reason: "refusing to verify the live worker worktree instead of the pinned candidate" };
		}
		let verdict: HandoffVerdict;
		try {
			verdict = await opts.verifyCandidate(structuredClone({
				ticket: candidate.ticket, baseHead: candidate.baseHead,
				candidateCommit: candidate.intent.candidate, candidateTree: candidate.candidateTree,
				candidatePath: candidate.worktreePath, changedPaths: candidate.changedPaths,
				integrationReReview: candidate.integrationReReview, handoff: record.handoff, attempt: record.attempt,
			}));
		} catch (error) {
			return { ok: false, reason: `verification error: ${error instanceof Error ? error.message : String(error)}` };
		}
		if (verdict?.ok === true) return { ok: true };
		return { ok: false, reason: `handoff rejected by manager verification: ${(verdict && "reason" in verdict && verdict.reason) || "rejected"}` };
	};

	const runFlow: TmuxTicketPipeline["runFlow"] = async (manager, flowOpts) => {
		const { reviewCandidate: extra, ...rest } = flowOpts;
		flowArmed = true;
		try {
			return await manager.runTicketFlow({
				...rest,
				flowId: rest.flowId ?? opts.flowId,
				executeTicket,
				// The tmux verification always runs; a caller-supplied reviewer can only add further requirements.
				reviewCandidate: async (candidate) => {
					const ours = await reviewCandidate(candidate);
					if (!ours.ok || !extra) return ours;
					return extra(candidate);
				},
			});
		} finally {
			flowArmed = false;
		}
	};

	return { reviewCandidate, runFlow };
}

/** Run a ticket flow whose tickets are worked in tmux panes, always verifying the actual publish candidate. */
export async function runTmuxTicketFlow(
	manager: { runTicketFlow(opts: RunTicketFlowOptions): Promise<FlowCheckpoint> },
	runner: TmuxTicketRunner,
	opts: Omit<RunTicketFlowOptions, "executeTicket" | "reviewCandidate"> & { pipeline: Omit<TmuxTicketPipelineOptions, "flowId">; flowId: string; reviewCandidate?: CandidateReviewer },
): Promise<FlowCheckpoint> {
	const { pipeline: pipelineOpts, ...flowOpts } = opts;
	const pipeline = createTmuxTicketPipeline(runner, { ...pipelineOpts, flowId: opts.flowId });
	return pipeline.runFlow(manager, flowOpts);
}

/** Abort the worker and wait until its pane process is gone (dead or missing); kill the pane on timeout. */
async function stopWorker(runner: TmuxTicketRunner, attempt: TmuxAttempt, timeoutMs: number, sleep: (ms: number) => Promise<void>, pollMs: number): Promise<boolean> {
	try { runner.abort(attempt, "handoff verified; manager is publishing"); } catch { /* inbox unwritable: fall through to kill */ }
	const deadline = runner.now() + timeoutMs;
	for (;;) {
		if (!(await runner.isPaneProcessRunning(attempt))) return true;
		if (runner.now() >= deadline) break;
		await sleep(Math.min(pollMs, 250));
	}
	await runner.killAttempt(attempt);
	return !(await runner.isPaneProcessRunning(attempt));
}

function defaultBrief(ticket: TicketRecord): string {
	return [`# ${ticket.key}: ${ticket.title}`, ticket.description ?? "",
		"When the work is complete, call factory_report with kind \"handoff\". If you are blocked on a human decision, call factory_report with kind \"needs_you\" and wait."]
		.filter(Boolean).join("\n\n");
}
