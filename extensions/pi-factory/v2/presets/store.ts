import { randomUUID } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { normalizeOwnsPattern } from "../../lanes.ts";
import { FileLeaseManager, resolveGitCommonLocksDir } from "../locks.ts";
import { renderDecisionsMarkdown, renderFindingsMarkdown, renderStateMarkdown } from "../memory/render.ts";
import { applyDecisionSettlement, createProvisionalDecision } from "../memory/validators.ts";
import { eligibleReadyTickets, hasChildren, rollupParentStatuses, validateTicketDag } from "../store/dag.ts";
import { transitionFields } from "../store/oplog.ts";
import type { DecisionRecord, FindingInput, FindingRecord, FlowCheckpoint, LeaseManager, MemoryValidationResult,
	ProjectConfig, ProjectSnapshot, ProjectStore, ProposeDecisionInput, ReadyCardProjection, SettleDecisionAction,
	SprintRecord, SubGraphSpec, TicketRecord, TicketStatus, UpsertTicketInput, WorkflowSpec } from "../types.ts";
import { atomicWrite, confined, jsonText, readJson, safeId } from "./files.ts";

export interface StoreData {
	config: ProjectConfig;
	tickets: TicketRecord[];
	sprints: SprintRecord[];
	findings: FindingRecord[];
	decisions: DecisionRecord[];
	checkpoints: FlowCheckpoint[];
	approvedSpecs: Record<string, string>;
	clock: number;
}

interface Change { ticket?: string; brief?: boolean; }
type FileWrite = [path: string, text: string];

export function initialData(config: ProjectConfig): StoreData {
	return { config, tickets: [], sprints: [], findings: [], decisions: [], checkpoints: [], approvedSpecs: Object.create(null), clock: 0 };
}

export function snapshot(data: StoreData): ProjectSnapshot {
	const { config, tickets, sprints, findings, decisions, approvedSpecs, clock } = data;
	const ordered = <T>(items: readonly T[], id: (item: T) => string) => [...items].sort((a, b) => id(a) < id(b) ? -1 : id(a) > id(b) ? 1 : 0);
	const sorted = ordered(tickets, ticket => ticket.key);
	return { config, tickets: rollupParentStatuses(sorted), sprints: ordered(sprints, s => s.id),
		findings: ordered(findings, f => f.id), decisions: ordered(decisions, d => d.id),
		approvedSpecs: { ...approvedSpecs }, lamportClock: clock, errors: validateTicketDag(sorted) };
}

const statuses = new Set<TicketStatus>(["draft", "ready", "in_progress", "needs_you", "review", "done"]);
const kinds = new Set(["epic", "feature", "bug", "research", "chore"]);
function requiredText(value: unknown): value is string { return typeof value === "string" && value.trim().length > 0; }
function strings(value: unknown): value is string[] { return Array.isArray(value) && value.every(item => typeof item === "string"); }
function revision(key: string, expected: number | undefined, current: number): void {
	if (expected !== undefined && expected !== current) throw new Error(`Revision conflict for ${key}: expected rev ${expected}, found ${current}`);
}
function unwrap<T>(result: MemoryValidationResult<T>): T {
	if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
	return result.value;
}

export abstract class PresetStore implements ProjectStore {
	abstract readonly preset: ProjectConfig["preset"];
	readonly repoRoot: string;
	private leaseManager?: LeaseManager;

	constructor(repoRoot: string, leases?: LeaseManager) {
		this.repoRoot = resolve(repoRoot);
		this.leaseManager = leases;
	}

	protected get leases(): LeaseManager {
		return this.leaseManager ??= new FileLeaseManager(resolveGitCommonLocksDir(this.repoRoot));
	}

	protected file(relative: string, directory = false): string { return confined(this.repoRoot, relative, directory); }
	protected factory(relative: string, directory = false): string { return this.file(`.factory/${relative}`, directory); }

	protected underLease<T>(fn: () => T): T {
		const handle = this.leases.acquire("store");
		try { return fn(); }
		finally { handle.release(); }
	}

	isInitialized(): boolean { return lstatSync(this.factory("config.json"), { throwIfNoEntry: false }) !== undefined; }

	protected checkConfig(config: ProjectConfig): void {
		if (config?.version !== 1 || config.preset !== this.preset || !requiredText(config.createdAt)) {
			throw new Error(`Expected version 1 ${this.preset} project config`);
		}
	}

	protected config(): ProjectConfig {
		const config = readJson<ProjectConfig>(this.factory("config.json"));
		if (!config) throw new Error(`Factory store is not initialized in ${this.repoRoot}`);
		this.checkConfig(config);
		return config;
	}

	/** `locked` means that this call owns the store lease. */
	protected abstract readData(config: ProjectConfig, locked: boolean): StoreData;
	protected abstract persist(data: StoreData, before?: StoreData, change?: Change): void;
	protected bootstrap(config: ProjectConfig): StoreData { return initialData(config); }
	protected readForMutation(config: ProjectConfig): StoreData { return this.readData(config, true); }

	protected memoryWrites(data: StoreData): FileWrite[] {
		const view = snapshot(data);
		return [
			[this.factory("memory/STATE.md"), renderStateMarkdown(view, data.checkpoints)],
			[this.factory("memory/DECISIONS.md"), renderDecisionsMarkdown(data.decisions)],
			[this.factory("memory/FINDINGS.md"), renderFindingsMarkdown(data.findings)],
		];
	}

	init(config: ProjectConfig): void {
		this.checkConfig(config);
		this.underLease(() => {
			const marker = this.factory("config.json");
			const exists = this.isInitialized();
			const data = exists ? this.readData(this.config(), true) : this.bootstrap(config);
			const ignore = this.factory(".gitignore");
			const writes = this.projections(data);
			if (!exists) this.persist(data, data);
			atomicWrite(ignore, "runtime/\nlocal.db*\n");
			this.writeProjections(writes);
			if (!exists) atomicWrite(marker, jsonText(data.config));
		});
	}

	loadSnapshot(): ProjectSnapshot { return snapshot(this.readData(this.config(), false)); }

	readReadyCard(): ReadyCardProjection | undefined {
		if (!this.isInitialized()) return undefined;
		try {
			const value = readJson<ReadyCardProjection>(this.factory("runtime/ready-card.json"));
			return value?.version === 1 && value.preset === this.preset ? value : undefined;
		} catch (error) { if (!(error instanceof SyntaxError)) throw error; }
	}

	protected projections(data: StoreData) {
		const view = snapshot(data);
		const ready = eligibleReadyTickets(view);
		const invalid = new Set(view.errors.map(({ ticketKey }) => ticketKey));
		const containers = new Set(view.tickets.map(({ parentKey }) => parentKey));
		const counts = { ready: ready.length, inProgress: 0, needsYou: 0, done: 0,
			provisionalDecisions: view.decisions.filter(({ status }) => status === "provisional").length };
		for (const { key, status } of view.tickets) {
			if (invalid.has(key) || containers.has(key)) continue;
			if (status === "in_progress" || status === "review") counts.inProgress++;
			else if (status === "needs_you") counts.needsYou++;
			else if (status === "done") counts.done++;
		}
		const activeSprint = view.sprints.find(({ status }) => status === "active")?.id;
		const card: ReadyCardProjection = { version: 1, preset: this.preset, updatedAt: new Date().toISOString(), counts,
			...(activeSprint === undefined ? {} : { activeSprint }),
			headline: counts.needsYou ? `${counts.needsYou} ticket(s) need you` : ready[0] ? `Next: ${ready[0].key} ${ready[0].title}` : "No ready tickets" };
		return { memory: this.memoryWrites(data), card, path: this.factory("runtime/ready-card.json") };
	}

	protected writeProjections(writes: ReturnType<PresetStore["projections"]>): ReadyCardProjection {
		for (const [path, text] of writes.memory) atomicWrite(path, text);
		atomicWrite(writes.path, jsonText(writes.card));
		return writes.card;
	}

	refreshReadyCard(): ReadyCardProjection {
		this.config();
		return this.underLease(() => this.writeProjections(this.projections(this.readData(this.config(), true))));
	}

	private mutate<T>(edit: (data: StoreData) => T, change?: Change, extra?: () => FileWrite): T {
		this.config();
		return this.underLease(() => {
			const before = this.readForMutation(this.config());
			const data = structuredClone(before);
			const result = edit(data);
			const previous = new Set(validateTicketDag(before.tickets).map(err => JSON.stringify(err)));
			const issue = validateTicketDag(data.tickets).find(err => !previous.has(JSON.stringify(err)));
			if (issue) throw new Error(`${issue.code}: ${issue.message}`);
			if (!Number.isSafeInteger(++data.clock)) throw new Error("Store clock exhausted");
			const writes = this.projections(data);
			const file = extra?.();
			this.persist(data, before, change);
			if (file) atomicWrite(...file);
			this.writeProjections(writes);
			return result;
		});
	}

	protected ticketPath(input: UpsertTicketInput, prior: TicketRecord | undefined, _data: StoreData): string | undefined {
		const path = input.briefPath ?? prior?.briefPath;
		if (path !== undefined) this.file(path);
		return path;
	}

	upsertTicket(input: UpsertTicketInput): TicketRecord {
		const key = safeId(input.key);
		safeId(input.name);
		return this.mutate(data => {
			const prior = data.tickets.find(ticket => ticket.key === key);
			revision(key, input.expectedRev, prior?.rev ?? 0);
			if (!requiredText(input.title) || !kinds.has(input.kind) || (input.status !== undefined && !statuses.has(input.status)) ||
				(input.owns !== undefined && !strings(input.owns)) || (input.blockedBy !== undefined && !strings(input.blockedBy))) throw new Error(`Invalid ticket: ${key}`);
			for (const pattern of input.owns ?? []) normalizeOwnsPattern(pattern);
			const now = new Date().toISOString();
			const record: TicketRecord = { ...prior, key, name: input.name, title: input.title, kind: input.kind,
				status: input.status ?? prior?.status ?? "draft", blockedBy: [...(input.blockedBy ?? prior?.blockedBy ?? [])],
				owns: [...(input.owns ?? prior?.owns ?? [])], rev: (prior?.rev ?? 0) + 1, createdAt: prior?.createdAt ?? now, updatedAt: now };
			for (const field of ["parentKey", "sprint", "subgraph", "description"] as const) {
				if (!Object.hasOwn(input, field)) continue;
				if (input[field] === undefined) delete record[field];
				else if (typeof input[field] === "string") record[field] = input[field];
				else throw new Error(`Invalid ${field} on ${key}`);
			}
			const briefPath = this.ticketPath(input, prior, data);
			if (briefPath !== undefined) record.briefPath = briefPath;
			data.tickets = [...data.tickets.filter(ticket => ticket.key !== key), record];
			return rollupParentStatuses(data.tickets).find(ticket => ticket.key === key)!;
		}, { ticket: key, brief: Object.hasOwn(input, "description") });
	}

	transitionTicket(key: string, status: TicketStatus, details: NonNullable<Parameters<ProjectStore["transitionTicket"]>[2]> = {}): TicketRecord {
		return this.mutate(data => {
			const ticket = data.tickets.find(candidate => candidate.key === key);
			if (!ticket) throw new Error(`Unknown ticket: ${key}`);
			if (hasChildren(key, data.tickets)) throw new Error(`Cannot transition rollup container ${key}`);
			revision(key, details.expectedRev, ticket.rev);
			if (!statuses.has(status)) throw new Error(`Invalid ticket status: ${status}`);
			for (const field of transitionFields) {
				if (!Object.hasOwn(details, field)) continue;
				const value = details[field];
				if (value === undefined) delete ticket[field];
				else if (typeof value === "string") ticket[field] = value;
				else throw new Error(`Invalid ${field} on ${key}`);
			}
			Object.assign(ticket, { status, rev: ticket.rev + 1, updatedAt: new Date().toISOString() });
			return ticket;
		}, { ticket: key });
	}

	upsertSprint(input: Parameters<ProjectStore["upsertSprint"]>[0]): SprintRecord {
		const id = safeId(input.id);
		if (!requiredText(input.name) || !["planned", "active", "completed"].includes(input.status) ||
			[input.goal, input.targetBranch].some(value => value !== undefined && typeof value !== "string")) throw new Error(`Invalid sprint: ${id}`);
		return this.mutate(data => {
			const { name, status, goal, targetBranch } = input;
			const now = new Date().toISOString();
			const sprint = { id, name, status, ...(goal !== undefined ? { goal } : {}), ...(targetBranch !== undefined ? { targetBranch } : {}),
				createdAt: data.sprints.find(s => s.id === id)?.createdAt ?? now, updatedAt: now };
			data.sprints = [...data.sprints.filter(s => s.id !== id), sprint];
			return sprint;
		});
	}

	saveCheckpoint(checkpoint: FlowCheckpoint): void {
		const id = safeId(checkpoint.flowId);
		if (checkpoint.version !== 1) throw new Error(`Invalid checkpoint version: ${id}`);
		this.mutate(data => { data.checkpoints = [...data.checkpoints.filter(cp => cp.flowId !== id), checkpoint]; });
	}

	loadCheckpoint(flowId: string): FlowCheckpoint | undefined {
		safeId(flowId);
		return this.listCheckpoints().find(cp => cp.flowId === flowId);
	}
	listCheckpoints(): FlowCheckpoint[] { return this.isInitialized() ? this.readData(this.config(), false).checkpoints : []; }

	recordFinding(input: FindingInput): FindingRecord {
		// Like GitHybridStore, this synchronous persistence API accepts recorded evidence;
		// callers performing evidence collection can use the async validateFindingInput.
		const { date, claim, commitSha, verifiedBy, ticketKey, flowId } = input;
		const parsedDate = new Date(`${date}T00:00:00Z`);
		if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== date ||
			!requiredText(claim) || !requiredText(commitSha) || !verifiedBy ||
			!["cmd", "test", "file_line"].includes(verifiedBy.kind) || !requiredText(verifiedBy.ref) ||
			(verifiedBy.exitCode !== undefined && verifiedBy.exitCode !== 0)) throw new Error("Invalid finding evidence");
		return this.mutate(data => {
			const record = { id: randomUUID(), date, claim, commitSha, verifiedBy: { ...verifiedBy },
				...(ticketKey !== undefined ? { ticketKey } : {}), ...(flowId !== undefined ? { flowId } : {}), createdAt: new Date().toISOString() };
			data.findings.push(record);
			return record;
		});
	}
	proposeDecision(input: ProposeDecisionInput): DecisionRecord {
		return this.mutate(data => {
			const decision = unwrap(createProvisionalDecision(input));
			data.decisions.push(decision);
			return decision;
		});
	}
	settleDecision(id: string, action: SettleDecisionAction): DecisionRecord {
		return this.mutate(data => {
			const { updated, all } = unwrap(applyDecisionSettlement(data.decisions, id, action));
			data.decisions = all;
			return updated;
		});
	}

	private listSpecs<T>(dir: string): T[] {
		if (!this.isInitialized()) return [];
		const path = this.factory(dir, true);
		if (!lstatSync(path, { throwIfNoEntry: false })) return [];
		return readdirSync(path).filter(name => name.endsWith(".json")).sort().flatMap(name => {
			const spec = readJson<T>(this.factory(`${dir}/${name}`));
			return spec === undefined ? [] : [spec];
		});
	}
	private saveSpec(dir: string, spec: SubGraphSpec): void {
		const file = `${dir}/${safeId(spec.id)}.json`;
		this.mutate(() => undefined, undefined, () => [this.factory(file), jsonText(spec)]);
	}
	listWorkflowSpecs(): WorkflowSpec[] { return this.listSpecs("workflows"); }
	listSubGraphSpecs(): SubGraphSpec[] { return this.listSpecs("subgraphs"); }
	saveWorkflowSpec(spec: WorkflowSpec): void { this.saveSpec("workflows", spec); }
	saveSubGraphSpec(spec: SubGraphSpec): void { this.saveSpec("subgraphs", spec); }
	isSpecApproved(specId: string, sha256: string): boolean {
		if (!this.isInitialized()) return false;
		const specs = this.readData(this.config(), false).approvedSpecs;
		return Object.hasOwn(specs, specId) && specs[specId] === sha256;
	}
	approveSpec(specId: string, sha256: string): void {
		safeId(specId);
		if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error("Invalid spec approval hash");
		this.mutate(data => { data.approvedSpecs = { ...data.approvedSpecs, [specId]: sha256 }; });
	}
}
