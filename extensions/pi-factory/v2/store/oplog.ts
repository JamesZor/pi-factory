import type {
	DecisionRecord, FindingRecord, ProjectConfig, ProjectSnapshot, SprintRecord, StoreOp,
	TicketQuarantineError, TicketRecord,
} from "../types.ts";
import { rollupParentStatuses, validateTicketDag } from "./dag.ts";

const kinds = new Set<StoreOp["kind"]>([
	"ticket_upsert", "ticket_transition", "ticket_delete", "sprint_upsert", "finding_add",
	"decision_propose", "decision_settle", "spec_approve",
]);
const statuses = new Set(["draft", "ready", "in_progress", "needs_you", "review", "done"]);
const ticketKinds = new Set(["epic", "feature", "bug", "research", "chore"]);
export const transitionFields = ["assignedFlowId", "activePaneId", "worktreePath", "baseHead", "publishedCommit", "lastError"] as const;
const ticketOptionalFields = ["parentKey", "sprint", "subgraph", "briefPath", "description", ...transitionFields] as const;

type Data = Record<string, unknown>;
function object(value: unknown): value is Data {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function text(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}
function strings(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((member: unknown) => typeof member === "string");
}
function optionalStrings(payload: Data, fields: readonly string[]): boolean {
	return fields.every((field) => payload[field] === undefined || typeof payload[field] === "string");
}
function clock(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function envelope(value: unknown): value is StoreOp {
	return object(value) && value.v === 1 && text(value.opId) && clock(value.lc) && text(value.ts) &&
		text(value.actor) && kinds.has(value.kind as StoreOp["kind"]) && object(value.payload);
}

export function parseOpLog(content: string): { ops: StoreOp[]; parseErrors: TicketQuarantineError[] } {
	const ops: StoreOp[] = [];
	const parseErrors: TicketQuarantineError[] = [];
	for (const [index, line] of content.split("\n").entries()) {
		if (!line.trim()) continue;
		let value: unknown;
		try { value = JSON.parse(line); }
		catch {
			parseErrors.push({ code: "op_parse_error", message: `Invalid JSON on op-log line ${index + 1}` });
			continue;
		}
		if (!envelope(value)) {
			const payload = object(value) && typeof value.kind === "string" && value.kind.startsWith("ticket_") && object(value.payload) ? value.payload : undefined;
			parseErrors.push({ ticketKey: text(payload?.key) ? payload.key : undefined, code: "op_parse_error", message: `Invalid op envelope on op-log line ${index + 1}` });
			continue;
		}
		ops.push(value);
	}
	return { ops, parseErrors };
}

// Payloads: flat records for upserts/add/propose; key/status/metadata for
// transitions, key for deletes, id/outcome/settlement fields for settlements,
// and specId/sha256 for approvals. expectedRev, if present, is replayed as CAS.
export function foldOpLog(config: ProjectConfig, ops: readonly StoreOp[], initialErrors: readonly TicketQuarantineError[] = []): ProjectSnapshot {
	const errors = [...initialErrors];
	const tickets = new Map<string, TicketRecord>();
	const sprints = new Map<string, SprintRecord>();
	const findings = new Map<string, FindingRecord>();
	const decisions = new Map<string, DecisionRecord>();
	const approvals = new Map<string, string>();
	const seen = new Set<string>();
	let lamportClock = 0;
	const ordered = [...ops].sort((a, b) => a.lc - b.lc || (a.opId < b.opId ? -1 : a.opId > b.opId ? 1 : 0));
	for (const op of ordered) {
		if (seen.has(op.opId)) continue;
		seen.add(op.opId);
		lamportClock = Math.max(lamportClock, op.lc);
		const p = op.payload;
		const key = text(p.key) ? p.key : undefined;
		const bad = (reason: string, code = "invalid_op_payload") => errors.push({
			ticketKey: op.kind.startsWith("ticket_") ? key : undefined, code, message: `${op.kind} ${op.opId}: ${reason}`,
		});
		const prior = key === undefined ? undefined : tickets.get(key);
		if (op.kind.startsWith("ticket_") && p.expectedRev !== undefined && (!clock(p.expectedRev) || (prior?.rev ?? 0) !== p.expectedRev)) {
			bad(`expected revision ${String(p.expectedRev)}, found ${prior?.rev ?? 0}`, "revision_conflict");
			continue;
		}
		switch (op.kind) {
			case "ticket_upsert": {
				if (!key || !text(p.name) || !text(p.title) || !ticketKinds.has(p.kind as string) ||
					(p.status !== undefined && !statuses.has(p.status as string)) ||
					(p.blockedBy !== undefined && !strings(p.blockedBy)) || (p.owns !== undefined && !strings(p.owns)) ||
					!ticketOptionalFields.every((field) => p[field] == null || typeof p[field] === "string") ||
					!optionalStrings(p, ["createdAt", "updatedAt"]) ||
					(p.rev !== undefined && !clock(p.rev))) { bad("invalid ticket record"); break; }
				const ticket: TicketRecord = {
					key, name: p.name, title: p.title, kind: p.kind as TicketRecord["kind"],
					status: (p.status ?? prior?.status ?? "draft") as TicketRecord["status"],
					blockedBy: [...(p.blockedBy as string[] | undefined ?? prior?.blockedBy ?? [])],
					owns: [...(p.owns as string[] | undefined ?? prior?.owns ?? [])],
					rev: Math.max((prior?.rev ?? 0) + 1, p.rev as number | undefined ?? 0),
					createdAt: prior?.createdAt ?? (p.createdAt as string | undefined) ?? op.ts,
					updatedAt: (p.updatedAt as string | undefined) ?? op.ts,
				};
				for (const field of ticketOptionalFields) {
					const preserve = p[field] === undefined || (field === "briefPath" && prior?.briefPath !== undefined);
					const value = preserve ? prior?.[field] : p[field];
					if (typeof value === "string") ticket[field] = value;
				}
				tickets.set(key, ticket);
				break;
			}
			case "ticket_transition": {
				if (!prior || !statuses.has(p.status as string) || !transitionFields.every((f) => p[f] == null || typeof p[f] === "string")) {
					bad("unknown ticket or invalid transition"); break;
				}
				const ticket = { ...prior, status: p.status as TicketRecord["status"], rev: prior.rev + 1, updatedAt: op.ts };
				for (const field of transitionFields) {
					const value = p[field];
					if (typeof value === "string") ticket[field] = value;
					else if (value === null) delete ticket[field];
				}
				tickets.set(ticket.key, ticket);
				break;
			}
			case "ticket_delete":
				if (!key) bad("missing ticket key");
				else tickets.delete(key);
				break;
			case "sprint_upsert": {
				if (!text(p.id) || !text(p.name) || !["planned", "active", "completed"].includes(p.status as string) ||
					!optionalStrings(p, ["goal", "targetBranch", "createdAt", "updatedAt"])) { bad("invalid sprint record"); break; }
				const sprint = p as unknown as SprintRecord;
				sprints.set(p.id, { ...sprint, createdAt: sprints.get(p.id)?.createdAt ?? sprint.createdAt ?? op.ts, updatedAt: sprint.updatedAt ?? op.ts });
				break;
			}
			case "finding_add": {
				if (!text(p.id) || !text(p.date) || !text(p.claim) || !text(p.commitSha) || !object(p.verifiedBy) ||
					!["cmd", "test", "file_line"].includes(p.verifiedBy.kind as string) || !text(p.verifiedBy.ref) ||
					!optionalStrings(p, ["ticketKey", "flowId", "createdAt"])) { bad("invalid finding record"); break; }
				if (findings.has(p.id)) { bad("duplicate finding ID"); break; }
				findings.set(p.id, { ...(p as unknown as FindingRecord), createdAt: (p.createdAt as string | undefined) ?? op.ts });
				break;
			}
			case "decision_propose": {
				if (!text(p.id) || !text(p.date) || !text(p.title) || !text(p.text) || !text(p.proposedBy) ||
					!optionalStrings(p, ["artifactSha256", "specTokens", "ticketKey", "flowId", "createdAt"])) { bad("invalid decision proposal"); break; }
				if (decisions.has(p.id)) { bad("duplicate decision ID"); break; }
				const { id, date, title, text: body, proposedBy, artifactSha256, specTokens, ticketKey, flowId } = p as unknown as DecisionRecord;
				decisions.set(id, { id, date, title, text: body, proposedBy, artifactSha256, specTokens, ticketKey, flowId,
					status: "provisional", createdAt: (p.createdAt as string | undefined) ?? op.ts });
				break;
			}
			case "decision_settle": {
				const priorDecision = text(p.id) ? decisions.get(p.id) : undefined;
				if (!priorDecision || priorDecision.status !== "provisional" || p.settledBy !== "human" ||
					(p.outcome !== "settled" && p.outcome !== "rejected") ||
					!optionalStrings(p, ["text", "userWords", "supersedesId"])) { bad("invalid human settlement or decision is not provisional"); break; }
				const target = typeof p.supersedesId === "string" ? decisions.get(p.supersedesId) : undefined;
				if (p.supersedesId !== undefined && (p.outcome !== "settled" || !target || target.id === priorDecision.id ||
					target.status !== "settled" || target.supersededById !== undefined)) { bad("invalid decision supersession"); break; }
				if (target) decisions.set(target.id, { ...target, supersededById: priorDecision.id });
				decisions.set(priorDecision.id, { ...priorDecision, status: p.outcome, settledBy: "human", settledAt: op.ts,
					text: (p.text as string | undefined) ?? priorDecision.text, userWords: p.userWords as string | undefined,
					supersedesId: target?.id });
				break;
			}
			case "spec_approve":
				if (!text(p.specId) || typeof p.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(p.sha256)) bad("invalid spec approval");
				else approvals.set(p.specId, p.sha256);
				break;
		}
	}
	const records = [...tickets.values()];
	return {
		config, tickets: rollupParentStatuses(records), sprints: [...sprints.values()], findings: [...findings.values()],
		decisions: [...decisions.values()], approvedSpecs: Object.fromEntries(approvals),
		errors: [...errors, ...validateTicketDag(records)], lamportClock,
	};
}
