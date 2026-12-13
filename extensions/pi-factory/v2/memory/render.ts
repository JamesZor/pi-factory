/** Deterministic, injection-safe Markdown view renderers for V2 controlled memory. */

import type {
	DecisionRecord,
	FindingRecord,
	FlowCheckpoint,
	FlowStatus,
	ProjectSnapshot,
	SprintRecord,
	TicketStatus,
} from "../types.ts";

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const LINE_BREAK_OR_TAB_RE = /[\r\n\t]+/g;

const TICKET_STATUS_ORDER: readonly TicketStatus[] = [
	"draft",
	"ready",
	"in_progress",
	"needs_you",
	"review",
	"done",
];

const SPRINT_STATUS_ORDER: readonly SprintRecord["status"][] = [
	"active",
	"planned",
	"completed",
];

const ACTIVE_FLOW_STATUSES: ReadonlySet<FlowStatus> = new Set([
	"pending",
	"running",
	"needs_you",
	"paused",
]);

function compareLex(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

/** Collapse newlines/tabs and strip control sequences so untrusted text stays strictly single-line. */
function sanitizeInline(value: string): string {
	return value
		.replace(ANSI_RE, "")
		.replace(CTRL_RE, "")
		.replace(LINE_BREAK_OR_TAB_RE, " ")
		.trim();
}

function sanitizeTableCell(value: string): string {
	return sanitizeInline(value).replace(/\|/g, "\\|");
}

/** CommonMark-safe inline code span that cannot be broken by backticks or newlines. */
function inlineCode(value: string): string {
	const clean = sanitizeInline(value);
	if (clean.length === 0) return "`(empty)`";
	let maxRun = 0;
	let run = 0;
	for (let i = 0; i < clean.length; i++) {
		if (clean[i] === "`") {
			run++;
			if (run > maxRun) maxRun = run;
		} else {
			run = 0;
		}
	}
	const fence = "`".repeat(maxRun + 1);
	const needsPadding = clean.startsWith("`") || clean.endsWith("`") || clean.startsWith(" ") || clean.endsWith(" ");
	return needsPadding ? `${fence} ${clean} ${fence}` : `${fence}${clean}${fence}`;
}

function compareDecisions(a: DecisionRecord, b: DecisionRecord): number {
	return compareLex(a.date, b.date) || compareLex(a.id, b.id);
}

function compareFindings(a: FindingRecord, b: FindingRecord): number {
	return compareLex(a.date, b.date) || compareLex(a.id, b.id);
}

/**
 * Render `.factory/memory/STATE.md` deterministically from a `ProjectSnapshot` and optional flow checkpoints.
 */
export function renderStateMarkdown(
	snapshot: ProjectSnapshot,
	checkpoints: readonly FlowCheckpoint[] = [],
): string {
	const lines: string[] = [];

	const settledCount = snapshot.decisions.filter((d) => d.status === "settled").length;
	const provisionalCount = snapshot.decisions.filter((d) => d.status === "provisional").length;
	const rejectedCount = snapshot.decisions.filter((d) => d.status === "rejected").length;
	const approvedSpecCount = Object.keys(snapshot.approvedSpecs).length;

	lines.push("# Project State");
	lines.push("");
	lines.push("## Summary");
	lines.push("");
	lines.push(`- **Preset:** ${inlineCode(snapshot.config.preset)}`);
	if (snapshot.config.defaultTargetBranch) {
		lines.push(`- **Default target branch:** ${inlineCode(snapshot.config.defaultTargetBranch)}`);
	}
	if (snapshot.config.trackerRoot) {
		lines.push(`- **Tracker root:** ${inlineCode(snapshot.config.trackerRoot)}`);
	}
	lines.push(`- **Lamport clock:** ${snapshot.lamportClock}`);
	lines.push(`- **Approved specs:** ${approvedSpecCount}`);
	lines.push(`- **Findings:** ${snapshot.findings.length}`);
	lines.push(
		`- **Decisions:** ${snapshot.decisions.length} (settled: ${settledCount}, provisional: ${provisionalCount}, rejected: ${rejectedCount})`,
	);

	// Ticket status counts
	const ticketCounts: Record<TicketStatus, number> = {
		draft: 0,
		ready: 0,
		in_progress: 0,
		needs_you: 0,
		review: 0,
		done: 0,
	};
	const sprintTicketCounts = new Map<string, number>();
	for (const ticket of snapshot.tickets) {
		if (ticket.status in ticketCounts) {
			ticketCounts[ticket.status]++;
		}
		if (ticket.sprint) {
			sprintTicketCounts.set(ticket.sprint, (sprintTicketCounts.get(ticket.sprint) ?? 0) + 1);
		}
	}

	lines.push("");
	lines.push("## Tickets");
	lines.push("");
	lines.push(`Total: **${snapshot.tickets.length}**`);
	lines.push("");
	lines.push("| Status | Count |");
	lines.push("| --- | ---: |");
	for (const status of TICKET_STATUS_ORDER) {
		lines.push(`| ${status} | ${ticketCounts[status]} |`);
	}

	// Sprint counts & details
	const sprintStatusCounts: Record<SprintRecord["status"], number> = {
		active: 0,
		planned: 0,
		completed: 0,
	};
	for (const sprint of snapshot.sprints) {
		if (sprint.status in sprintStatusCounts) {
			sprintStatusCounts[sprint.status]++;
		}
	}

	lines.push("");
	lines.push("## Sprints");
	lines.push("");
	lines.push(
		`Total: **${snapshot.sprints.length}** (active: ${sprintStatusCounts.active}, planned: ${sprintStatusCounts.planned}, completed: ${sprintStatusCounts.completed})`,
	);
	if (snapshot.sprints.length > 0) {
		const statusRank = new Map<SprintRecord["status"], number>(
			SPRINT_STATUS_ORDER.map((s, idx) => [s, idx]),
		);
		const sortedSprints = [...snapshot.sprints].sort(
			(a, b) =>
				(statusRank.get(a.status) ?? 99) - (statusRank.get(b.status) ?? 99) ||
				compareLex(a.id, b.id),
		);
		lines.push("");
		lines.push("| Sprint | Name | Status | Tickets | Target Branch |");
		lines.push("| --- | --- | --- | ---: | --- |");
		for (const sprint of sortedSprints) {
			const count = sprintTicketCounts.get(sprint.id) ?? 0;
			const branch = sprint.targetBranch ? inlineCode(sprint.targetBranch) : "—";
			lines.push(
				`| ${inlineCode(sprint.id)} | ${sanitizeTableCell(sprint.name)} | ${sprint.status} | ${count} | ${branch} |`,
			);
		}
	}

	// Active flows
	const activeFlows = checkpoints
		.filter((cp) => ACTIVE_FLOW_STATUSES.has(cp.status))
		.sort((a, b) => compareLex(a.flowId, b.flowId));

	lines.push("");
	lines.push("## Active Flows");
	lines.push("");
	if (activeFlows.length === 0) {
		lines.push("_None._");
	} else {
		for (const cp of activeFlows) {
			const ticketCount = Object.keys(cp.tickets).length;
			const parts = [
				`${inlineCode(cp.flowId)}`,
				`workflow=${inlineCode(cp.workflowId)}`,
				`status=${inlineCode(cp.status)}`,
				`isolation=${inlineCode(cp.isolation)}`,
				`tickets=${ticketCount}`,
			];
			if (cp.sprint) parts.push(`sprint=${inlineCode(cp.sprint)}`);
			if (cp.targetBranch) parts.push(`branch=${inlineCode(cp.targetBranch)}`);
			if (cp.targetRef) parts.push(`ref=${inlineCode(cp.targetRef)}`);
			if (cp.lastError) parts.push(`error=${sanitizeInline(cp.lastError)}`);
			lines.push(`- ${parts.join(" · ")}`);
		}
	}

	// Quarantined errors (only rendered when present)
	if (snapshot.errors.length > 0) {
		const sortedErrors = [...snapshot.errors].sort(
			(a, b) =>
				compareLex(a.ticketKey ?? "", b.ticketKey ?? "") ||
				compareLex(a.code, b.code) ||
				compareLex(a.message, b.message),
		);
		lines.push("");
		lines.push("## Quarantined Errors");
		lines.push("");
		for (const err of sortedErrors) {
			const prefix = err.ticketKey ? `${inlineCode(err.ticketKey)} ` : "";
			lines.push(`- ${prefix}[${inlineCode(err.code)}] ${sanitizeInline(err.message)}`);
		}
	}

	return `${lines.join("\n")}\n`;
}

function renderDecisionEntry(lines: string[], decision: DecisionRecord): void {
	lines.push(`### ${inlineCode(decision.id)} — ${sanitizeInline(decision.title)} (${sanitizeInline(decision.date)})`);
	lines.push("");
	const meta: string[] = [`Proposed by: ${inlineCode(decision.proposedBy)}`];
	if (decision.settledBy) meta.push(`Settled by: ${inlineCode(decision.settledBy)}`);
	if (decision.settledAt) meta.push(`Settled at: ${inlineCode(decision.settledAt)}`);
	if (decision.ticketKey) meta.push(`Ticket: ${inlineCode(decision.ticketKey)}`);
	if (decision.flowId) meta.push(`Flow: ${inlineCode(decision.flowId)}`);
	lines.push(`- ${meta.join(" · ")}`);

	if (decision.supersedesId) {
		lines.push(`- **Supersedes:** ${inlineCode(decision.supersedesId)}`);
	}
	if (decision.supersededById) {
		lines.push(`- **Superseded by:** ${inlineCode(decision.supersededById)}`);
	}
	lines.push(`- **Decision:** ${sanitizeInline(decision.text)}`);
	if (decision.userWords) {
		lines.push(`- **User words:** ${sanitizeInline(decision.userWords)}`);
	}
	if (decision.specTokens) {
		lines.push(`- **Spec tokens:** ${inlineCode(decision.specTokens)}`);
	}
	if (decision.artifactSha256) {
		lines.push(`- **Artifact SHA-256:** ${inlineCode(decision.artifactSha256)}`);
	}
	lines.push("");
}

/**
 * Render `.factory/memory/DECISIONS.md` deterministically (Settled, Provisional Inbox, Rejected History).
 */
export function renderDecisionsMarkdown(decisions: readonly DecisionRecord[]): string {
	const settled = decisions.filter((d) => d.status === "settled").sort(compareDecisions);
	const provisional = decisions.filter((d) => d.status === "provisional").sort(compareDecisions);
	const rejected = decisions.filter((d) => d.status === "rejected").sort(compareDecisions);

	const lines: string[] = ["# Decisions", ""];

	lines.push("## Settled Decisions");
	lines.push("");
	if (settled.length === 0) {
		lines.push("_None._");
		lines.push("");
	} else {
		for (const d of settled) renderDecisionEntry(lines, d);
	}

	lines.push("## Provisional Inbox");
	lines.push("");
	if (provisional.length === 0) {
		lines.push("_None._");
		lines.push("");
	} else {
		for (const d of provisional) renderDecisionEntry(lines, d);
	}

	lines.push("## Rejected History");
	lines.push("");
	if (rejected.length === 0) {
		lines.push("_None._");
		lines.push("");
	} else {
		for (const d of rejected) renderDecisionEntry(lines, d);
	}

	// Trim trailing extra blank line so output ends with a single newline.
	while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	return `${lines.join("\n")}\n`;
}

/**
 * Render `.factory/memory/FINDINGS.md` deterministically from evidence-verified findings.
 */
export function renderFindingsMarkdown(findings: readonly FindingRecord[]): string {
	const sorted = [...findings].sort(compareFindings);
	const lines: string[] = ["# Findings", ""];

	if (sorted.length === 0) {
		lines.push("_None._");
		return `${lines.join("\n")}\n`;
	}

	for (const f of sorted) {
		const shortSha = sanitizeInline(f.commitSha).slice(0, 7);
		const tags: string[] = [];
		if (f.ticketKey) tags.push(`ticket:${sanitizeInline(f.ticketKey)}`);
		if (f.flowId) tags.push(`flow:${sanitizeInline(f.flowId)}`);
		const tagSuffix = tags.length > 0 ? ` [${tags.map((t) => inlineCode(t)).join(", ")}]` : "";
		const evidenceParts = [`${f.verifiedBy.kind}: ${inlineCode(f.verifiedBy.ref)}`];
		if (f.verifiedBy.exitCode !== undefined) {
			evidenceParts.push(`exit=${f.verifiedBy.exitCode}`);
		}
		if (f.verifiedBy.outputDigest) {
			evidenceParts.push(`digest=${inlineCode(f.verifiedBy.outputDigest.slice(0, 12))}`);
		}
		lines.push(
			`- **${sanitizeInline(f.date)}** ${inlineCode(f.id)} @ ${inlineCode(shortSha)} (${evidenceParts.join(", ")})${tagSuffix} — ${sanitizeInline(f.claim)}`,
		);
	}

	return `${lines.join("\n")}\n`;
}
