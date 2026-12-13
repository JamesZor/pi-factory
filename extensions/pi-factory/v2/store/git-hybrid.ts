import { randomUUID } from "node:crypto";
import { closeSync, constants, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { FileLeaseManager, resolveGitCommonLocksDir } from "../locks.ts";
import type {
	DecisionRecord, FindingInput, FindingRecord, FlowCheckpoint, LeaseManager, ProjectConfig, ProjectSnapshot,
	ProjectStore, ProposeDecisionInput, ReadyCardProjection, SettleDecisionAction, SprintRecord, StoreOp,
	SubGraphSpec, TicketRecord, TicketStatus, UpsertTicketInput, WorkflowSpec,
} from "../types.ts";
import { eligibleReadyTickets, hasChildren } from "./dag.ts";
import { foldOpLog, parseOpLog, transitionFields } from "./oplog.ts";

type TransitionDetails = NonNullable<Parameters<ProjectStore["transitionTicket"]>[2]>;
type SprintInput = Parameters<ProjectStore["upsertSprint"]>[0];

function missing(error: unknown): boolean {
	return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}
function stat(path: string) {
	try { return lstatSync(path); }
	catch (error) { if (!missing(error)) throw error; }
}
function safeId(id: string): string {
	if (typeof id !== "string" || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(id)) throw new Error(`Invalid path ID: ${id}`);
	return id;
}
function readText(path: string): string | undefined {
	let fd: number;
	try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW); }
	catch (error) { if (missing(error)) return undefined; throw error; }
	try { return readFileSync(fd, "utf8"); }
	finally { closeSync(fd); }
}
function readJson<T>(path: string): T | undefined {
	const raw = readText(path);
	return raw === undefined ? undefined : JSON.parse(raw) as T;
}
function atomicWrite(path: string, content: string): void {
	// Callers supply paths checked by GitHybridStore.path() and hold the store
	// lease. Empty artifact directories may be absent in a new checkout.
	mkdirSync(dirname(path), { recursive: true });
	const temp = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temp, content, { flag: "wx" });
		renameSync(temp, path);
	} finally { rmSync(temp, { force: true }); }
}
function atomicJson(path: string, value: unknown): void {
	atomicWrite(path, `${JSON.stringify(value, null, 2)}\n`);
}
function revision(key: string, expected: number | undefined, current: number): void {
	if (expected !== undefined && expected !== current) throw new Error(`Revision conflict for ${key}: expected rev ${expected}, found ${current}`);
}
function brief(ticket: TicketRecord): string {
	return `# ${ticket.key}: ${ticket.title}\n${ticket.description === undefined ? "" : `\n${ticket.description}\n`}`;
}

export class GitHybridStore implements ProjectStore {
	readonly preset = "git-hybrid";
	readonly repoRoot: string;
	private readonly factoryDir: string;
	private leaseManager?: LeaseManager;

	constructor(repoRoot: string, leaseManager?: LeaseManager) {
		this.repoRoot = resolve(repoRoot);
		this.factoryDir = join(this.repoRoot, ".factory");
		this.leaseManager = leaseManager;
	}

	/** Checked fixed directories and regular files only, with no symlink traversal. */
	private path(relative: string, directory = false): string {
		const parts = relative.split("/");
		let current = this.factoryDir;
		for (let i = 0; i <= parts.length; i++) {
			if (i > 0) {
				const part = parts[i - 1];
				if (!part || part === "." || part === ".." || part.includes("\\")) throw new Error(`Invalid store path: ${relative}`);
				current = join(current, part);
			}
			const found = stat(current);
			if (found && !(i < parts.length || directory ? found.isDirectory() : found.isFile())) throw new Error(`Unsafe store path: ${current}`);
		}
		return current;
	}

	private underLease<T>(fn: () => T): T {
		this.leaseManager ??= new FileLeaseManager(resolveGitCommonLocksDir(this.repoRoot));
		const handle = this.leaseManager.acquire("store");
		try { return fn(); }
		finally { handle.release(); }
	}

	isInitialized(): boolean {
		return stat(this.path("config.json")) !== undefined;
	}

	init(config: ProjectConfig): void {
		if (config.version !== 1 || config.preset !== this.preset) throw new Error("Expected version 1 git-hybrid project config");
		this.underLease(() => {
			if (this.isInitialized()) {
				this.writeReadyCard(this.loadSnapshot());
				return;
			}
			for (const dir of ["tickets", "checkpoints", "workflows", "subgraphs", "memory", "runtime"]) {
				mkdirSync(this.path(dir, true), { recursive: true });
			}
			const ops = this.path("ops.jsonl");
			if (!stat(ops)) atomicWrite(ops, "");
			atomicWrite(this.path(".gitattributes"), "ops.jsonl merge=union\n");
			atomicWrite(this.path(".gitignore"), "runtime/\nlocal.db*\n");
			this.writeReadyCard(this.loadLog(config).snapshot);
			// Publish the initialization marker only after the layout exists.
			atomicJson(this.path("config.json"), config);
		});
	}

	private config(): ProjectConfig {
		const config = readJson<ProjectConfig>(this.path("config.json"));
		if (!config) throw new Error(`Factory store is not initialized in ${this.repoRoot}`);
		if (config.version !== 1 || config.preset !== this.preset) throw new Error("Invalid git-hybrid project config");
		return config;
	}

	private loadLog(config = this.config()) {
		const path = this.path("ops.jsonl");
		const raw = readText(path);
		if (raw === undefined) throw new Error(`Missing op-log: ${path}`);
		const { ops, parseErrors } = parseOpLog(raw);
		return { path, raw, ops, parseErrors, snapshot: foldOpLog(config, ops, parseErrors) };
	}

	loadSnapshot(): ProjectSnapshot {
		return this.loadLog().snapshot;
	}

	readReadyCard(): ReadyCardProjection | undefined {
		if (!this.isInitialized()) return undefined;
		try {
			const projection = readJson<ReadyCardProjection>(this.path("runtime/ready-card.json"));
			return projection?.version === 1 && projection.preset === this.preset ? projection : undefined;
		} catch (error) {
			if (error instanceof SyntaxError) return undefined; // disposable local cache
			throw error;
		}
	}

	refreshReadyCard(): ReadyCardProjection {
		this.config(); // Don't create even a lease for an uninitialized project.
		return this.underLease(() => this.writeReadyCard(this.loadSnapshot()));
	}

	private writeReadyCard(snapshot: ProjectSnapshot): ReadyCardProjection {
		const containers = new Set(snapshot.tickets.map(({ parentKey }) => parentKey));
		const invalid = new Set(snapshot.errors.map(({ ticketKey }) => ticketKey));
		const ready = eligibleReadyTickets(snapshot);
		const counts = { ready: ready.length, inProgress: 0, needsYou: 0, done: 0,
			provisionalDecisions: snapshot.decisions.filter(({ status }) => status === "provisional").length };
		for (const { key, status } of snapshot.tickets) {
			if (containers.has(key) || invalid.has(key)) continue;
			if (status === "in_progress" || status === "review") counts.inProgress++;
			else if (status === "needs_you") counts.needsYou++;
			else if (status === "done") counts.done++;
		}
		const activeSprint = snapshot.sprints.find(({ status }) => status === "active")?.id;
		const projection: ReadyCardProjection = { version: 1, preset: this.preset, updatedAt: new Date().toISOString(), counts,
			...(activeSprint === undefined ? {} : { activeSprint }),
			headline: counts.needsYou ? `${counts.needsYou} ticket(s) need you` : ready[0] ? `Next: ${ready[0].key} ${ready[0].title}` : "No ready tickets" };
		atomicJson(this.path("runtime/ready-card.json"), projection);
		return projection;
	}

	private mutate<T>(kind: StoreOp["kind"], prepare: (snapshot: ProjectSnapshot) => Record<string, unknown>,
		result: (snapshot: ProjectSnapshot, before: ProjectSnapshot, payload: Record<string, unknown>) => T): T {
		this.config();
		return this.underLease(() => {
			const { path, raw, ops, parseErrors, snapshot } = this.loadLog();
			if (snapshot.lamportClock === Number.MAX_SAFE_INTEGER) throw new Error("Op-log Lamport clock exhausted");
			const ts = new Date().toISOString();
			const payload = prepare(snapshot);
			const op: StoreOp = { v: 1, opId: randomUUID(), lc: snapshot.lamportClock + 1, ts, actor: "local", kind, payload };
			const line = JSON.stringify(op);
			// Validate and return exactly what readers will see after JSON replay.
			const next = foldOpLog(snapshot.config, [...ops, JSON.parse(line) as StoreOp], parseErrors);
			const existing = new Set(snapshot.errors.map((error) => JSON.stringify(error)));
			const issue = next.errors.find((error) => !existing.has(JSON.stringify(error)));
			if (issue) throw new Error(`${issue.code}: ${issue.message}`);
			const value = result(next, snapshot, payload);
			// Keep a complete final op, or isolate a torn line so the next valid
			// op is not swallowed and the original quarantine diagnostic remains.
			const separator = raw && !raw.endsWith("\n") ? "\n" : "";
			const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW);
			try { writeFileSync(fd, `${separator}${line}\n`); }
			finally { closeSync(fd); }
			this.writeReadyCard(next);
			return value;
		});
	}

	upsertTicket(input: UpsertTicketInput): TicketRecord {
		const key = safeId(input.key);
		safeId(input.name);
		return this.mutate("ticket_upsert", (snapshot) => {
			const prior = snapshot.tickets.find((ticket) => ticket.key === key);
			revision(key, input.expectedRev, prior?.rev ?? 0);
			const briefPath = prior?.briefPath ?? `.factory/tickets/${key}-${input.name}.md`;
			if (input.briefPath !== undefined && input.briefPath !== briefPath) throw new Error(`Brief path is fixed for ticket ${key}`);
			if (snapshot.tickets.some((ticket) => ticket.key !== key && ticket.briefPath === briefPath)) throw new Error(`Brief path already belongs to another ticket: ${briefPath}`);
			const filename = briefPath.slice(".factory/tickets/".length);
			if (briefPath !== `.factory/tickets/${filename}` || !filename.startsWith(`${key}-`) || !filename.endsWith(".md")) throw new Error(`Invalid brief path for ${key}`);
			safeId(filename);
			const { name, title, kind, expectedRev } = input;
			const payload: Record<string, unknown> = { key, name, title, kind, expectedRev, briefPath,
				status: input.status, blockedBy: input.blockedBy, owns: input.owns };
			for (const field of ["parentKey", "sprint", "subgraph", "description"] as const) {
				if (Object.hasOwn(input, field)) payload[field] = input[field] ?? null;
			}
			return payload;
		}, (next, before) => {
			const ticket = next.tickets.find((candidate) => candidate.key === key)!;
			const path = this.path(ticket.briefPath!.slice(".factory/".length));
			const prev = before.tickets.find((candidate) => candidate.key === key);
			const current = readText(path);
			const rendered = brief(ticket);
			// An ordinary metadata update must not overwrite a human-edited brief.
			if (current !== rendered && (current === undefined || Object.hasOwn(input, "description") || (prev && current === brief(prev)))) atomicWrite(path, rendered);
			return ticket;
		});
	}

	transitionTicket(key: string, status: TicketStatus, details: TransitionDetails = {}): TicketRecord {
		return this.mutate("ticket_transition", (snapshot) => {
			const ticket = snapshot.tickets.find((candidate) => candidate.key === key);
			if (!ticket) throw new Error(`Unknown ticket: ${key}`);
			if (hasChildren(key, snapshot.tickets)) throw new Error(`Cannot transition rollup container ${key}`);
			revision(key, details.expectedRev, ticket.rev);
			const payload: Record<string, unknown> = { key, status, expectedRev: details.expectedRev };
			for (const field of transitionFields) if (Object.hasOwn(details, field)) payload[field] = details[field] ?? null;
			return payload;
		}, (next) => next.tickets.find((ticket) => ticket.key === key)!);
	}

	upsertSprint(input: SprintInput): SprintRecord {
		return this.mutate("sprint_upsert", () => ({ ...input }), (next) => next.sprints.find(({ id }) => id === input.id)!);
	}

	private saveFile(dir: string, id: string, value: unknown): void {
		const relative = `${dir}/${safeId(id)}.json`;
		this.config();
		this.underLease(() => atomicJson(this.path(relative), value));
	}

	private listFiles<T>(dir: string): T[] {
		if (!this.isInitialized()) return [];
		const path = this.path(dir, true);
		if (!stat(path)) return [];
		return readdirSync(path, { withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
			.map(({ name }) => name).sort().flatMap((name) => {
				const entry = readJson<T>(this.path(`${dir}/${name}`));
				return entry === undefined ? [] : [entry];
			});
	}

	saveCheckpoint(checkpoint: FlowCheckpoint): void {
		this.saveFile("checkpoints", checkpoint.flowId, checkpoint);
	}

	loadCheckpoint(flowId: string): FlowCheckpoint | undefined {
		const filename = `${safeId(flowId)}.json`;
		return this.isInitialized() ? readJson<FlowCheckpoint>(this.path(`checkpoints/${filename}`)) : undefined;
	}

	listCheckpoints(): FlowCheckpoint[] { return this.listFiles("checkpoints"); }

	recordFinding(input: FindingInput): FindingRecord {
		const id = randomUUID();
		return this.mutate("finding_add", () => ({ ...input, id }), (next) => next.findings.find((finding) => finding.id === id)!);
	}

	proposeDecision(input: ProposeDecisionInput): DecisionRecord {
		const id = randomUUID();
		const { date, title, text, proposedBy, artifactSha256, specTokens, ticketKey, flowId } = input;
		return this.mutate("decision_propose", () => ({ id, date, title, text, proposedBy, artifactSha256, specTokens, ticketKey, flowId, status: "provisional" }),
			(next) => next.decisions.find((decision) => decision.id === id)!);
	}

	settleDecision(id: string, action: SettleDecisionAction): DecisionRecord {
		if (action.settledBy !== "human") throw new Error("Only a human may settle a decision");
		const { outcome, text, userWords, supersedesId } = action;
		return this.mutate("decision_settle", () => ({ id, outcome, text, userWords, supersedesId, settledBy: "human" }),
			(next) => next.decisions.find((decision) => decision.id === id)!);
	}

	listWorkflowSpecs(): WorkflowSpec[] { return this.listFiles("workflows"); }
	listSubGraphSpecs(): SubGraphSpec[] { return this.listFiles("subgraphs"); }
	saveWorkflowSpec(spec: WorkflowSpec): void { this.saveFile("workflows", spec.id, spec); }
	saveSubGraphSpec(spec: SubGraphSpec): void { this.saveFile("subgraphs", spec.id, spec); }

	isSpecApproved(specId: string, sha256: string): boolean {
		if (!this.isInitialized()) return false;
		const { approvedSpecs } = this.loadSnapshot();
		return Object.hasOwn(approvedSpecs, specId) && approvedSpecs[specId] === sha256;
	}

	approveSpec(specId: string, sha256: string): void {
		safeId(specId);
		this.mutate("spec_approve", () => ({ specId, sha256 }), () => undefined);
	}
}
