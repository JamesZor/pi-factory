import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { captureWorkingTreeDigest, git, gitHead, runMechanicalGate } from "../../context.ts";
import { normalizeOwnsPattern, validateDisjointLanes } from "../../lanes.ts";
import { needsIntegrationReReview } from "../git/index.ts";
import { setOwn } from "../graph/index.ts";
import { eligibleReadyTickets } from "../store/index.ts";
import type { CandidateReplayResult, FlowCheckpoint, LeaseManager, NodeSpec, ProjectSnapshot, ProjectStore, RefIntegrator, TicketLoopMode, TicketRecord, TicketRunState } from "../types.ts";

export type TicketExecutor = (ticket: TicketRecord, baseHead: string, worktreePath: string) =>
	void | { status: "done" | "needs_you"; reason?: string } | Promise<void | { status: "done" | "needs_you"; reason?: string }>;

type Replay = Extract<CandidateReplayResult, { ok: true }>;
/** Kept alongside the intent so recovery can replay H0 → S even if the worker is gone. */
interface SequentialTicketState extends TicketRunState { snapshotTree?: string }
export interface CandidateReview extends Replay {
	ticket: TicketRecord;
	baseHead: string;
	targetRef: string;
	worktreePath: string;
	/** True when base drift requires a fresh integration review. */
	integrationReReview: boolean;
}
export type CandidateReviewer = (candidate: CandidateReview) =>
	{ ok: true } | { ok: false; reason: string } | Promise<{ ok: true } | { ok: false; reason: string }>;

type LoopNode = Extract<NodeSpec, { kind: "loop" }>;

export interface TicketLoopOptions {
	store: ProjectStore;
	integrator: RefIntegrator;
	/** Reserved for scheduling fences; the caller owns the flow lease, store/integrator own their short leases. */
	leases: LeaseManager;
	checkpoint: FlowCheckpoint;
	sprint?: string;
	checkCommand?: string;
	executeTicket: TicketExecutor;
	reviewCandidate?: CandidateReviewer;
	/** Defaults to `node.mode`, then `"sequential"`. */
	mode?: TicketLoopMode;
	/** Defaults to `node.config.maxConcurrency`, then 4 for parallel scheduling and 1 for sequential. */
	maxConcurrency?: number;
	/** Scheduling used by `sprint_filter`; defaults to `disjoint_parallel` unless `maxConcurrency === 1`. */
	concurrency?: "sequential" | "disjoint_parallel";
	/** Loop node supplying defaults for `mode`, `sprint`, and `config.{maxConcurrency,concurrency}`. */
	node?: Pick<LoopNode, "mode" | "sprint" | "config">;
}

export type TicketLoopResult = { status: "completed" } | { status: "needs_you"; reason: string };
const MAX_CAS_RETRIES = 3;
const DEFAULT_PARALLELISM = 4;
// The V1 shell gate inherits process.env. Like context.git(), prevent inherited Git
// overrides from redirecting commands away from the detached verification worktree.
const CHECK_GIT_ENV = "unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_COMMON_DIR GIT_NAMESPACE GIT_PREFIX";
const byKey = (a: TicketRecord, b: TicketRecord) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0;

/** FIFO async mutex. Callers queue behind every earlier caller, whether it resolved or threw. */
class Serial {
	private tail: Promise<unknown> = Promise.resolve();
	run<T>(fn: () => T | Promise<T>): Promise<T> {
		const next = this.tail.then(fn);
		this.tail = next.then(() => undefined, () => undefined);
		return next;
	}
}

const serials = new Map<string, Serial>();
function serial(kind: string, key: string): Serial {
	const id = `${kind}\0${resolve(key)}`;
	let found = serials.get(id);
	if (!found) serials.set(id, found = new Serial());
	return found;
}

/**
 * The publish lease is a blocking (Atomics.wait) cross-process lock that the integrator holds across awaits.
 * Two holders in one process would block the event loop until timeout, so every publish/land in this process
 * that shares a locks directory queues here first.
 */
export function withPublishSerial<T>(locksDir: string, fn: () => T | Promise<T>): Promise<T> {
	return serial("publish", locksDir).run(fn);
}

/** In-process state shared by concurrent attempts of one loop run. */
interface LoopRuntime {
	/** Checkpoint/store transitions (claim, pause, finish, intent save). */
	transitions: Serial;
}
const newRuntime = (): LoopRuntime => ({ transitions: new Serial() });

function save({ checkpoint, store }: TicketLoopOptions): void {
	checkpoint.updatedAt = new Date().toISOString();
	store.saveCheckpoint(checkpoint);
}

async function targetHead({ integrator, checkpoint }: TicketLoopOptions): Promise<string> {
	const r = await git(integrator.repoRoot, ["rev-parse", "--verify", "--end-of-options", `${checkpoint.targetRef}^{commit}`]);
	if (r.code !== 0 || !r.stdout.trim()) throw new Error(`Missing integration target ${checkpoint.targetRef}`);
	return r.stdout.trim();
}

const isScratchWorktree = (dir: string) => basename(dir) === "tree" && basename(dirname(dir)).startsWith("pf-v2-worktree-");

async function removeWorktree(repoRoot: string, dir: string): Promise<void> {
	const result = await serial("worktree", repoRoot).run(() => git(repoRoot, ["worktree", "remove", "--force", dir]));
	if (result.code !== 0) throw new Error(`worktree remove failed for ${dir}: ${result.stderr.trim()}`);
}

async function withWorktree<T>(repoRoot: string, head: string, fn: (dir: string, scratch: string) => Promise<T>, keep = () => false): Promise<T> {
	const scratch = mkdtempSync(join(tmpdir(), "pf-v2-worktree-"));
	const dir = join(scratch, "tree");
	let added = false;
	try {
		const result = await serial("worktree", repoRoot).run(() =>
			git(repoRoot, ["-c", "core.hooksPath=/dev/null", "worktree", "add", "--detach", dir, head], { timeoutMs: 120_000 }));
		if (result.code !== 0) throw new Error(`worktree add failed: ${result.stderr.trim()}`);
		added = true;
		return await fn(dir, scratch);
	} finally {
		if (!added || !keep()) {
			if (added) await removeWorktree(repoRoot, dir);
			rmSync(scratch, { recursive: true, force: true });
		}
	}
}

async function verifyCandidate(opts: TicketLoopOptions, ticket: TicketRecord, baseHead: string, replay: Replay, policy?: "always" | "code_delta"): Promise<string | undefined> {
	const integrationReReview = needsIntegrationReReview(replay.upstreamPaths, {
		baseMoved: baseHead !== replay.intent.expectedOld, hasCheckCommand: !!opts.checkCommand, policy,
	});
	if (!opts.checkCommand && !opts.reviewCandidate && !integrationReReview) return;
	return withWorktree(opts.integrator.repoRoot, replay.intent.candidate, async (dir, scratch) => {
		const pinned = async () => (await gitHead(dir)) === replay.intent.candidate &&
			(await git(dir, ["symbolic-ref", "-q", "HEAD"])).code === 1 &&
			(await opts.integrator.snapshotWorktreeTree(dir)) === replay.candidateTree &&
			(await git(dir, ["diff", "--cached", "--quiet", replay.intent.candidate, "--"])).code === 0;
		if (!(await pinned())) return "Candidate verification checkout does not match the pinned commit and tree";
		if (opts.checkCommand) {
			const gate = await runMechanicalGate({ cwd: dir, checkCommand: `${CHECK_GIT_ENV}\n${opts.checkCommand}`, owns: ["**"],
				baselineDigest: await captureWorkingTreeDigest(dir), logPath: join(scratch, "check.log") });
			if (!(await pinned())) return "Mechanical check changed candidate HEAD, index or tree";
			if (!gate.ok) return `Mechanical check failed: ${gate.reason}${gate.tail ? `\n${gate.tail}` : ""}`;
		}
		if (integrationReReview && !opts.reviewCandidate) return "Moved integration base requires a cross-family reviewer";
		if (opts.reviewCandidate) {
			const review = await opts.reviewCandidate(structuredClone({ ...replay, ticket, baseHead, targetRef: opts.checkpoint.targetRef!, worktreePath: dir, integrationReReview }));
			if (!(await pinned())) return "Review changed candidate HEAD, index or tree";
			if (!review.ok) return review.reason || "Candidate review rejected";
		}
	});
}

function finish(opts: TicketLoopOptions, ticket: TicketRecord, state: SequentialTicketState, commit: string): void {
	if (ticket.status !== "done") {
		opts.store.transitionTicket(ticket.key, "done", { expectedRev: ticket.rev, publishedCommit: commit,
			worktreePath: undefined, activePaneId: undefined, lastError: undefined });
	} else if (ticket.publishedCommit !== commit) {
		throw new Error(`${ticket.key} was finalized with a different commit`);
	}
	state.status = "done";
	state.publishedCommit = commit;
	delete state.worktreePath;
	delete state.publishIntent;
	delete state.snapshotTree;
	delete state.lastError;
	save(opts);
}

/** Parks a ticket. Its worktree (`state.worktreePath`) is preserved on disk for the human. */
function pause(opts: TicketLoopOptions, ticket: TicketRecord, state: SequentialTicketState, reason: string): void {
	if (state.publishIntent) {
		delete state.publishIntent;
		save(opts);
	}
	opts.store.transitionTicket(ticket.key, "needs_you", { expectedRev: ticket.rev, lastError: reason });
	state.status = "needs_you";
	state.lastError = reason;
	delete state.snapshotTree;
	save(opts);
}

async function verifyAndPublish(opts: TicketLoopOptions, rt: LoopRuntime, ticket: TicketRecord, state: SequentialTicketState,
	baseHead: string, snapshotTree: string, policy: "always" | "code_delta" | undefined, retries: number): Promise<void> {
	const { checkpoint, store, integrator } = opts;
	const park = (reason: string) => rt.transitions.run(() => pause(opts, ticket, state, reason));
	for (let attempt = 0; ; attempt++) {
		const replay = await integrator.replayCandidate({ ticketKey: ticket.key, baseHead, snapshotTree,
			targetHead: await targetHead(opts), owns: ticket.owns });
		if (!replay.ok) return park(`${replay.code}: ${replay.message}`);
		let problem: string | undefined;
		try { problem = await verifyCandidate(opts, ticket, baseHead, replay, policy); }
		catch (error) { problem = `Candidate verification failed: ${String(error)}`; }
		if (problem) return park(problem);

		await rt.transitions.run(() => {
			const current = store.loadSnapshot();
			const latest = current.tickets.find(t => t.key === ticket.key);
			if (latest?.rev !== ticket.rev || latest.status !== "in_progress" || current.errors.some(e => e.ticketKey === ticket.key) ||
				current.tickets.some(t => t.parentKey === ticket.key)) throw new Error(`Ticket ${ticket.key} changed during execution`);
			state.snapshotTree = snapshotTree;
			state.publishIntent = replay.intent;
			save(opts); // Must precede CAS; exceptions after this point leave a reconcilable intent.
		});
		const published = await withPublishSerial(opts.leases.locksDir, () =>
			integrator.publishCandidate({ ...replay.intent, targetRef: checkpoint.targetRef! }));
		if (published.ok) return rt.transitions.run(() => finish(opts, ticket, state, published.commit));
		if (published.code !== "cas_mismatch") throw new Error(`${published.code}: ${published.message}`);
		// Keep the previous (verified) intent durable until a new one is ready. A crash during
		// replay can retry it via CAS; a failure that pauses the ticket must clear the stale intent.
		if (attempt >= retries) return park(`CAS retries exhausted: ${published.message}`);
	}
}

/** Reconcile before scheduling: the published ticket may still be in_progress, not in the ready set. */
async function reconcileIntents(opts: TicketLoopOptions, rt: LoopRuntime): Promise<void> {
	const { checkpoint, store, integrator } = opts;
	for (const key of Object.keys(checkpoint.tickets).sort()) {
		const state: SequentialTicketState = checkpoint.tickets[key];
		const intent = state.publishIntent;
		if (!intent) continue;
		const snapshot = store.loadSnapshot();
		const ticket = snapshot.tickets.find(t => t.key === key);
		if (intent.ticketKey !== key || !ticket || ticket.assignedFlowId !== checkpoint.flowId ||
			(ticket.status !== "in_progress" && ticket.status !== "done") || snapshot.errors.some(e => e.ticketKey === key) ||
			snapshot.tickets.some(t => t.parentKey === key)) {
			throw new Error(`Publish intent no longer matches owned ticket ${key}`);
		}
		const leftover = state.worktreePath ?? ticket.worktreePath;
		// A saved intent was already verified. If not already published, its pinned CAS is still safe to try.
		const result = await withPublishSerial(opts.leases.locksDir, () => integrator.publishCandidate({ ...intent, targetRef: checkpoint.targetRef! }));
		if (result.ok) await rt.transitions.run(() => finish(opts, ticket, state, result.commit));
		else if (result.code === "cas_mismatch" && ticket.status === "in_progress") {
			if (state.baseHead && state.snapshotTree) {
				await verifyAndPublish(opts, rt, ticket, state, state.baseHead, state.snapshotTree, snapshot.config.reReviewPolicy, MAX_CAS_RETRIES - 1);
			} else await rt.transitions.run(() => pause(opts, ticket, state, `Saved candidate lost its CAS during recovery: ${result.message}`));
		} else throw new Error(`${result.code}: ${result.message}`);
		// The builder worktree was preserved by the interrupted attempt; the published candidate supersedes it.
		if (state.status === "done" && leftover && isScratchWorktree(leftover) && existsSync(leftover)) {
			await removeWorktree(integrator.repoRoot, leftover);
			rmSync(dirname(leftover), { recursive: true, force: true });
		}
	}
}

/** Single-ticket execution seam shared by the sequential and parallel schedulers. */
export async function runTicketAttempt(opts: TicketLoopOptions, ticket: TicketRecord, policy?: "always" | "code_delta", rt: LoopRuntime = newRuntime()): Promise<void> {
	const { checkpoint, store, integrator } = opts;
	const baseHead = await targetHead(opts);
	const state: SequentialTicketState = { ticketKey: ticket.key, status: "in_progress", baseHead };
	let claimed: TicketRecord | undefined;
	const park = (reason: string) => rt.transitions.run(() => pause(opts, claimed!, state, reason));
	await withWorktree(integrator.repoRoot, baseHead, async (dir) => {
		claimed = await rt.transitions.run(() => {
			const record = store.transitionTicket(ticket.key, "in_progress", { expectedRev: ticket.rev,
				assignedFlowId: checkpoint.flowId, baseHead, worktreePath: dir, lastError: undefined });
			state.worktreePath = dir;
			setOwn(checkpoint.tickets, ticket.key, state);
			save(opts);
			return record;
		});
		let build: Awaited<ReturnType<TicketExecutor>>;
		try { build = await opts.executeTicket(structuredClone(claimed), baseHead, dir); }
		catch (error) { return park(`Builder failed: ${String(error)}`); }
		if (build?.status === "needs_you") return park(build.reason || "Builder needs you");
		let snapshotTree: string;
		try { snapshotTree = await integrator.snapshotWorktreeTree(dir); }
		catch (error) { return park(`Snapshot failed: ${String(error)}`); }
		await verifyAndPublish(opts, rt, { ...claimed, owns: ticket.owns }, state, baseHead, snapshotTree, policy, MAX_CAS_RETRIES);
	// Once claimed, only a published ticket discards its builder worktree. A paused ticket, or an unexpected
	// error before the ticket finished, keeps it so the recorded worktreePath never points at a deleted tree.
	}, () => claimed !== undefined && state.status !== "done");
}

function needsYou(snapshot: ProjectSnapshot, sprint?: string): TicketRecord | undefined {
	const tickets = new Map(snapshot.tickets.map(t => [t.key, t]));
	const pending = snapshot.tickets.filter(t => (sprint === undefined || t.sprint === sprint) && t.status !== "done" && t.status !== "draft").sort(byKey);
	const seen = new Set<string>();
	for (let i = 0; i < pending.length; i++) {
		const ticket = pending[i];
		if (seen.has(ticket.key) || ticket.status === "done") continue;
		seen.add(ticket.key);
		if (ticket.status === "needs_you") return ticket;
		for (const key of [...ticket.blockedBy, ticket.parentKey]) {
			const related = key === undefined ? undefined : tickets.get(key);
			if (related) pending.push(related);
		}
	}
}

interface ResolvedSchedule { parallel: boolean; maxConcurrency: number; sprint?: string }

/** Resolves and validates mode/concurrency/sprint. Throws (fails closed) on any invalid selector. */
export function resolveTicketLoopSchedule(opts: Pick<TicketLoopOptions, "mode" | "maxConcurrency" | "concurrency" | "sprint" | "node">): ResolvedSchedule {
	const config = opts.node?.config ?? {};
	const mode = opts.mode ?? opts.node?.mode ?? "sequential";
	if (mode !== "sequential" && mode !== "disjoint_parallel" && mode !== "sprint_filter") throw new Error(`Unknown ticket loop mode: ${String(mode)}`);
	const rawMax = opts.maxConcurrency ?? config.maxConcurrency;
	if (rawMax !== undefined && (typeof rawMax !== "number" || !Number.isSafeInteger(rawMax) || rawMax < 1)) {
		throw new Error(`maxConcurrency must be a positive integer, got ${JSON.stringify(rawMax)}`);
	}
	const sprint = opts.sprint ?? opts.node?.sprint;
	if (sprint !== undefined && typeof sprint !== "string") throw new Error("sprint must be a string");
	if (mode === "sequential") return { parallel: false, maxConcurrency: 1, sprint };
	if (mode === "disjoint_parallel") return { parallel: true, maxConcurrency: rawMax ?? DEFAULT_PARALLELISM, sprint };
	if (!sprint?.trim()) throw new Error("sprint_filter requires a non-empty sprint selector");
	const concurrency = opts.concurrency ?? config.concurrency ?? (rawMax === 1 ? "sequential" : "disjoint_parallel");
	if (concurrency === "sequential") return { parallel: false, maxConcurrency: 1, sprint };
	if (concurrency !== "disjoint_parallel") throw new Error(`Unknown sprint_filter concurrency: ${JSON.stringify(concurrency)}`);
	return { parallel: true, maxConcurrency: rawMax ?? DEFAULT_PARALLELISM, sprint };
}

interface Reservation { key: string; owns: string[]; why: string }

/** Why a claim can never be proven disjoint (empty or malformed `Owns:`), or undefined when it is a valid claim. */
export function unprovableOwns(owns: readonly string[]): string | undefined {
	if (!owns.length) return "empty Owns: cannot be proven disjoint";
	for (const pattern of owns) {
		try { normalizeOwnsPattern(pattern); }
		catch (error) { return `invalid Owns: ${error instanceof Error ? error.message : String(error)}`; }
	}
}

/**
 * True unless both `Owns:` lists are non-empty, valid and provably disjoint (no shared path, no blob/tree
 * prefix). Anything `validateDisjointLanes` cannot prove disjoint — including empty or invalid claims —
 * counts as an overlap.
 */
function makeOverlapCheck(): (a: string[], b: string[]) => boolean {
	const memo = new Map<string, boolean>();
	return (a, b) => {
		const id = JSON.stringify([a, b]);
		let hit = memo.get(id);
		if (hit === undefined) {
			hit = !validateDisjointLanes([{ id: "a", task: "ticket", owns: a }, { id: "b", task: "ticket", owns: b }]).ok;
			memo.set(id, hit);
		}
		return hit;
	};
}

/**
 * Parked work holding `Owns:` reservations on this flow's target ref: tickets paused in `needs_you` (their
 * preserved worktree is still on the old base) and tickets in flight in other flows publishing to the same ref.
 * A claim that cannot be proven disjoint reserves everything — unless the ticket never ran (no worktree, e.g.
 * it was rejected for that very claim), in which case it has no edits to race.
 */
function parkedReservations(opts: TicketLoopOptions, snapshot: ProjectSnapshot, running: ReadonlyMap<string, unknown>): Reservation[] {
	const { checkpoint, store } = opts;
	const sameTarget = new Set([checkpoint.flowId]);
	if (snapshot.tickets.some(t => t.assignedFlowId && t.assignedFlowId !== checkpoint.flowId && (t.status === "needs_you" || t.status === "in_progress"))) {
		for (const cp of store.listCheckpoints()) if (cp.targetRef === checkpoint.targetRef) sameTarget.add(cp.flowId);
	}
	return snapshot.tickets.filter(t => !running.has(t.key) && t.assignedFlowId !== undefined && sameTarget.has(t.assignedFlowId) &&
		(t.status === "needs_you" || (t.status === "in_progress" && t.assignedFlowId !== checkpoint.flowId)) &&
		(t.status === "in_progress" || t.worktreePath !== undefined || !unprovableOwns(t.owns)))
		.sort(byKey).map(t => ({ key: t.key, owns: t.owns, why: t.status === "needs_you" ? "parked needs_you" : `in flight in flow ${t.assignedFlowId}` }));
}

export async function runTicketLoop(opts: TicketLoopOptions): Promise<TicketLoopResult> {
	if (opts.checkpoint.isolation !== "branch_build" || !opts.checkpoint.targetRef) throw new Error("Ticket loop requires a branch-build target ref");
	const { parallel, maxConcurrency, sprint } = resolveTicketLoopSchedule(opts);
	const rt = newRuntime();
	await reconcileIntents(opts, rt);
	// A crash before intent creation cannot be reconciled automatically. Do not discard the worker's edits.
	for (const ticket of opts.store.loadSnapshot().tickets.sort(byKey)) {
		if (ticket.status !== "in_progress" || ticket.assignedFlowId !== opts.checkpoint.flowId) continue;
		const state: TicketRunState = { ticketKey: ticket.key, status: ticket.status, worktreePath: ticket.worktreePath, baseHead: ticket.baseHead };
		setOwn(opts.checkpoint.tickets, ticket.key, state);
		await rt.transitions.run(() => pause(opts, ticket, state, "Interrupted before a verified publish intent was saved"));
	}

	const overlaps = makeOverlapCheck();
	const running = new Map<string, { owns: string[]; done: Promise<void> }>();
	let failure: { error: unknown } | undefined;
	/** Sequential scheduling drains one discovered wave in key order before discovering newly unblocked work. */
	let wave: string[] = [];
	const start = (ticket: TicketRecord, policy?: "always" | "code_delta") => {
		const done = runTicketAttempt(opts, ticket, policy, rt)
			.catch(error => { failure ??= { error }; })
			.finally(() => { running.delete(ticket.key); });
		running.set(ticket.key, { owns: ticket.owns, done });
	};

	for (;;) {
		const snapshot = opts.store.loadSnapshot();
		const parked = parkedReservations(opts, snapshot, running);
		const eligible = eligibleReadyTickets(snapshot, { sprint }).filter(t => !running.has(t.key)).sort(byKey);
		// Never race a paused worktree (or another flow's in-flight ticket) over the same Owns: paths.
		const waiting: Array<{ ticket: TicketRecord; on: Reservation }> = [];
		const runnable: TicketRecord[] = [];
		const unprovable: Array<{ ticket: TicketRecord; why: string }> = [];
		for (const ticket of eligible) {
			// Disjoint scheduling never admits a claim it cannot prove disjoint; park it for the human instead.
			const why = parallel ? unprovableOwns(ticket.owns) : undefined;
			if (why) { unprovable.push({ ticket, why }); continue; }
			const on = parked.find(r => overlaps(ticket.owns, r.owns));
			if (on) waiting.push({ ticket, on });
			else runnable.push(ticket);
		}
		if (unprovable.length && !failure) {
			for (const { ticket, why } of unprovable) {
				await rt.transitions.run(() => {
					const reason = `disjoint_parallel requires provably disjoint Owns: (${why})`;
					opts.store.transitionTicket(ticket.key, "needs_you", { expectedRev: ticket.rev, assignedFlowId: opts.checkpoint.flowId, lastError: reason });
					setOwn(opts.checkpoint.tickets, ticket.key, { ticketKey: ticket.key, status: "needs_you", lastError: reason });
					save(opts);
				});
			}
			continue; // re-plan from a fresh snapshot
		}
		let candidates = runnable;
		if (!parallel) {
			wave = wave.filter(key => runnable.some(t => t.key === key));
			if (!wave.length) wave = runnable.map(t => t.key);
			candidates = wave.map(key => runnable.find(t => t.key === key)!);
		}

		if (!failure) {
			for (const ticket of candidates) {
				if (running.size >= maxConcurrency) break;
				// Greedy admission: an overlapping ticket waits for its in-flight peer; later disjoint tickets still start.
				if (parallel && [...running.values()].some(r => overlaps(ticket.owns, r.owns))) continue;
				wave = wave.filter(key => key !== ticket.key);
				start(ticket, snapshot.config.reReviewPolicy);
			}
		}

		if (!running.size) {
			if (failure) throw failure.error;
			const blocked = needsYou(snapshot, sprint);
			if (blocked) return { status: "needs_you", reason: `${blocked.key}: ${blocked.lastError ?? "ticket needs you"}` };
			if (waiting.length) {
				const { ticket, on } = waiting[0];
				return { status: "needs_you", reason: `${ticket.key}: Owns overlap with ${on.why} ticket ${on.key}; waiting for it to resolve` };
			}
			return { status: "completed" };
		}
		await Promise.race([...running.values()].map(r => r.done));
	}
}

/** Compatible E1-05 entry point. */
export function runSequentialTicketLoop(opts: TicketLoopOptions): Promise<TicketLoopResult> {
	return runTicketLoop({ ...opts, mode: "sequential" });
}
