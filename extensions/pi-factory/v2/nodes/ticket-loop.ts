import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureWorkingTreeDigest, git, gitHead, runMechanicalGate } from "../../context.ts";
import { needsIntegrationReReview } from "../git/index.ts";
import { setOwn } from "../graph/index.ts";
import { eligibleReadyTickets } from "../store/index.ts";
import type { CandidateReplayResult, FlowCheckpoint, LeaseManager, ProjectSnapshot, ProjectStore, RefIntegrator, TicketRecord, TicketRunState } from "../types.ts";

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
}

export type TicketLoopResult = { status: "completed" } | { status: "needs_you"; reason: string };
const MAX_CAS_RETRIES = 3;
// The V1 shell gate inherits process.env. Like context.git(), prevent inherited Git
// overrides from redirecting commands away from the detached verification worktree.
const CHECK_GIT_ENV = "unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_COMMON_DIR GIT_NAMESPACE GIT_PREFIX";
const byKey = (a: TicketRecord, b: TicketRecord) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0;

function save({ checkpoint, store }: TicketLoopOptions): void {
	checkpoint.updatedAt = new Date().toISOString();
	store.saveCheckpoint(checkpoint);
}

async function targetHead({ integrator, checkpoint }: TicketLoopOptions): Promise<string> {
	const r = await git(integrator.repoRoot, ["rev-parse", "--verify", "--end-of-options", `${checkpoint.targetRef}^{commit}`]);
	if (r.code !== 0 || !r.stdout.trim()) throw new Error(`Missing integration target ${checkpoint.targetRef}`);
	return r.stdout.trim();
}

async function withWorktree<T>(repoRoot: string, head: string, fn: (dir: string, scratch: string) => Promise<T>, keep = () => false): Promise<T> {
	const scratch = mkdtempSync(join(tmpdir(), "pf-v2-worktree-"));
	const dir = join(scratch, "tree");
	let added = false;
	try {
		const result = await git(repoRoot, ["-c", "core.hooksPath=/dev/null", "worktree", "add", "--detach", dir, head], { timeoutMs: 120_000 });
		if (result.code !== 0) throw new Error(`worktree add failed: ${result.stderr.trim()}`);
		added = true;
		return await fn(dir, scratch);
	} finally {
		if (!added || !keep()) {
			if (added) {
				const result = await git(repoRoot, ["worktree", "remove", "--force", dir]);
				if (result.code !== 0) throw new Error(`worktree remove failed for ${dir}: ${result.stderr.trim()}`);
			}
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

async function verifyAndPublish(opts: TicketLoopOptions, ticket: TicketRecord, state: SequentialTicketState,
	baseHead: string, snapshotTree: string, policy: "always" | "code_delta" | undefined, retries: number): Promise<void> {
	const { checkpoint, store, integrator } = opts;
	for (let attempt = 0; ; attempt++) {
		const replay = await integrator.replayCandidate({ ticketKey: ticket.key, baseHead, snapshotTree,
			targetHead: await targetHead(opts), owns: ticket.owns });
		if (!replay.ok) return pause(opts, ticket, state, `${replay.code}: ${replay.message}`);
		let problem: string | undefined;
		try { problem = await verifyCandidate(opts, ticket, baseHead, replay, policy); }
		catch (error) { problem = `Candidate verification failed: ${String(error)}`; }
		if (problem) return pause(opts, ticket, state, problem);

		const current = store.loadSnapshot();
		const latest = current.tickets.find(t => t.key === ticket.key);
		if (latest?.rev !== ticket.rev || latest.status !== "in_progress" || current.errors.some(e => e.ticketKey === ticket.key) ||
			current.tickets.some(t => t.parentKey === ticket.key)) throw new Error(`Ticket ${ticket.key} changed during execution`);
		state.snapshotTree = snapshotTree;
		state.publishIntent = replay.intent;
		save(opts); // Must precede CAS; exceptions after this point leave a reconcilable intent.
		const published = await integrator.publishCandidate({ ...replay.intent, targetRef: checkpoint.targetRef! });
		if (published.ok) return finish(opts, ticket, state, published.commit);
		if (published.code !== "cas_mismatch") throw new Error(`${published.code}: ${published.message}`);
		// Keep the previous (verified) intent durable until a new one is ready. A crash during
		// replay can retry it via CAS; a failure that pauses the ticket must clear the stale intent.
		if (attempt === retries) return pause(opts, ticket, state, `CAS retries exhausted: ${published.message}`);
	}
}

/** Reconcile before scheduling: the published ticket may still be in_progress, not in the ready set. */
async function reconcileIntents(opts: TicketLoopOptions): Promise<void> {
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
		// A saved intent was already verified. If not already published, its pinned CAS is still safe to try.
		const result = await integrator.publishCandidate({ ...intent, targetRef: checkpoint.targetRef! });
		if (result.ok) finish(opts, ticket, state, result.commit);
		else if (result.code === "cas_mismatch" && ticket.status === "in_progress") {
			if (state.baseHead && state.snapshotTree) {
				await verifyAndPublish(opts, ticket, state, state.baseHead, state.snapshotTree, snapshot.config.reReviewPolicy, MAX_CAS_RETRIES - 1);
			} else pause(opts, ticket, state, `Saved candidate lost its CAS during recovery: ${result.message}`);
		} else throw new Error(`${result.code}: ${result.message}`);
	}
}

/** Single-ticket execution seam shared by future sequential and parallel schedulers. */
export async function runTicketAttempt(opts: TicketLoopOptions, ticket: TicketRecord, policy?: "always" | "code_delta"): Promise<void> {
	const { checkpoint, store, integrator } = opts;
	const baseHead = await targetHead(opts);
	const state: SequentialTicketState = { ticketKey: ticket.key, status: "in_progress", baseHead };
	await withWorktree(integrator.repoRoot, baseHead, async (dir) => {
		const claimed = store.transitionTicket(ticket.key, "in_progress", { expectedRev: ticket.rev,
			assignedFlowId: checkpoint.flowId, baseHead, worktreePath: dir, lastError: undefined });
		state.worktreePath = dir;
		setOwn(checkpoint.tickets, ticket.key, state);
		save(opts);
		let build: Awaited<ReturnType<TicketExecutor>>;
		try { build = await opts.executeTicket(structuredClone(claimed), baseHead, dir); }
		catch (error) { return pause(opts, claimed, state, `Builder failed: ${String(error)}`); }
		if (build?.status === "needs_you") return pause(opts, claimed, state, build.reason || "Builder needs you");
		let snapshotTree: string;
		try { snapshotTree = await integrator.snapshotWorktreeTree(dir); }
		catch (error) { return pause(opts, claimed, state, `Snapshot failed: ${String(error)}`); }
		await verifyAndPublish(opts, { ...claimed, owns: ticket.owns }, state, baseHead, snapshotTree, policy, MAX_CAS_RETRIES);
	}, () => state.status === "needs_you");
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

export async function runSequentialTicketLoop(opts: TicketLoopOptions): Promise<TicketLoopResult> {
	if (opts.checkpoint.isolation !== "branch_build" || !opts.checkpoint.targetRef) throw new Error("Ticket loop requires a branch-build target ref");
	await reconcileIntents(opts);
	// A crash before intent creation cannot be reconciled automatically. Do not discard the worker's edits.
	for (const ticket of opts.store.loadSnapshot().tickets.sort(byKey)) {
		if (ticket.status !== "in_progress" || ticket.assignedFlowId !== opts.checkpoint.flowId) continue;
		const state: TicketRunState = { ticketKey: ticket.key, status: ticket.status, worktreePath: ticket.worktreePath, baseHead: ticket.baseHead };
		setOwn(opts.checkpoint.tickets, ticket.key, state);
		pause(opts, ticket, state, "Interrupted before a verified publish intent was saved");
	}
	for (;;) {
		const snapshot = opts.store.loadSnapshot();
		const ready = eligibleReadyTickets(snapshot, { sprint: opts.sprint }).sort(byKey);
		if (!ready.length) {
			const blocked = needsYou(snapshot, opts.sprint);
			return blocked ? { status: "needs_you", reason: `${blocked.key}: ${blocked.lastError ?? "ticket needs you"}` } : { status: "completed" };
		}
		// Drain the current wave in key order, then discover newly unblocked work.
		for (const selected of ready) {
			const current = opts.store.loadSnapshot();
			const ticket = eligibleReadyTickets(current, { sprint: opts.sprint }).find(t => t.key === selected.key);
			if (ticket) await runTicketAttempt(opts, ticket, current.config.reReviewPolicy);
		}
	}
}
