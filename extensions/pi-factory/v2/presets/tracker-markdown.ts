import type { TicketRecord, TicketStatus } from "../types.ts";

const requestedSections = ["Goal", "Context", "Acceptance", "Boundaries", "Verify", "Escalate", "Handoff", "Report"];
const installedSections = ["What to build", "Decisions already made", "Context card", "Seams & tests", "Done when", "Out of scope / stop rules", "Report", "Review"];
const epicSections = ["Goal", "Scope", "Inputs", "Open decisions", "Done when"];
const ticketStatuses = new Map<string, TicketStatus>([
	["todo", "ready"], ["active", "in_progress"], ["blocked", "needs_you"], ["review", "review"], ["done", "done"],
	["draft", "draft"], ["ready", "ready"], ["in-progress", "in_progress"], ["changes-requested", "needs_you"], ["ready-to-merge", "review"],
]);
const epicStatuses = new Map<string, TicketStatus>([
	["not started", "draft"], ["next", "ready"], ["design", "draft"], ["ticketed", "ready"], ["building", "in_progress"], ["done", "done"], ["dropped", "needs_you"],
]);
const requestedStatus = { draft: "todo", ready: "todo", in_progress: "active", needs_you: "blocked", review: "review", done: "done" };
const installedStatus = { ...requestedStatus, draft: "draft", ready: "ready", in_progress: "in-progress" };
const epicStatus = { draft: "not started", ready: "next", in_progress: "building", needs_you: "dropped", review: "building", done: "done" };
const fieldLine = /^[ \t]*\*\*([^*\n]+?):\*\*[ \t]*([^\r\n]*)/;
const sectionLine = /^## ([^\r\n]+)\r?$/gm;
const reportLine = /(?:^|\r?\n)## Report[ \t]*\r?$/m;
const briefBytes = (raw: string) => Buffer.byteLength(raw.slice(0, reportLine.exec(raw)?.index ?? raw.length));

export function parseMarkdown(raw: string, epic: boolean) {
	const title = (epic ? /^# (E\d+): ([^\r\n]+)\r?$/m : /^# (\d+): ([^\r\n]+)\r?$/m).exec(raw);
	if (!title || title.index !== 0) throw new Error("Expected a native tracker heading on the first line (no YAML frontmatter)");
	const sections = [...raw.matchAll(sectionLine)];
	const first = sections[0]?.index ?? raw.length;
	const fields = new Map<string, string>();
	for (const line of raw.slice(0, first).split("\n")) {
		const field = fieldLine.exec(line);
		if (field && !fields.has(field[1].trim().toLowerCase())) fields.set(field[1].trim().toLowerCase(), field[2].trim());
	}
	const statusText = fields.get("status") ?? "";
	const status = (epic ? epicStatuses.get(statusText) ?? ticketStatuses.get(statusText) : ticketStatuses.get(statusText));
	if (!status) throw new Error(`Invalid native tracker status: ${statusText}`);
	const installed = !epic && (sections.some(match => match[1].trim() === "What to build") || ["draft", "ready", "in-progress", "changes-requested", "ready-to-merge"].includes(statusText));
	return { number: title[1], title: title[2].trim(), fields, installed,
		status: statusText === "todo" && fields.get("factory draft") === "yes" ? "draft" as const
			: epic && statusText === "building" && fields.get("factory status") === "review" ? "review" as const : status,
		brief: raw.slice(first, reportLine.exec(raw)?.index ?? raw.length).trim(),
	};
}

export function inline(value: string): string {
	if (/[\r\n\0]/.test(value)) throw new Error("Native tracker header values must be single-line");
	return value;
}

/** Replace only the named header fields, preserving the body and its EOLs byte-for-byte. */
function updateFields(raw: string, changes: Map<string, string | undefined>): string {
	const first = [...raw.matchAll(sectionLine)][0]?.index ?? raw.length;
	const eol = raw.includes("\r\n") ? "\r\n" : "\n";
	let header = raw.slice(0, first).replace(/^[^\n]*(?:\n|$)/gm, line => {
		const field = fieldLine.exec(line);
		const key = field?.[1].trim().toLowerCase();
		if (!field || !key || !changes.has(key)) return line;
		const value = changes.get(key);
		changes.delete(key);
		if (field[2].trim() === value) return line;
		return value === undefined ? "" : `**${field[1]}:** ${inline(value)}${line.endsWith("\n") ? eol : ""}`;
	});
	const missing = [...changes].filter((pair): pair is [string, string] => pair[1] !== undefined);
	if (missing.length) {
		const trailing = /(?:\r?\n)*$/.exec(header)![0];
		header = header.slice(0, header.length - trailing.length) + eol + missing.map(([key, value]) =>
			`**${{ status: "Status", "blocked by": "Blocked by", owns: "Owns", "factory draft": "Factory draft", "factory status": "Factory status" }[key] ?? key}:** ${inline(value)}`).join(eol) + (trailing || eol + eol);
	}
	return header + raw.slice(first);
}

function editGoal(raw: string, name: string, description: string): string {
	// A brief update owns Goal / What to build, not Report or arbitrary user sections.
	// Demote heading lines within supplied prose so they cannot inject a fake Report.
	const text = description.trim().replace(/^## /gm, "### ");
	const eol = raw.includes("\r\n") ? "\r\n" : "\n";
	const body = text ? text.replace(/\r?\n/g, eol) + eol + eol : "";
	const sections = [...raw.matchAll(sectionLine)];
	const goal = sections.findIndex(section => section[1].trim() === name);
	if (goal === -1) {
		const at = sections[0]?.index ?? raw.length;
		return raw.slice(0, at) + `## ${name}${eol}${eol}${body}` + raw.slice(at);
	}
	const start = sections[goal].index;
	return raw.slice(0, start) + `## ${name}${eol}${eol}${body}` + raw.slice(sections[goal + 1]?.index ?? raw.length);
}

export function writeMarkdown(options: {
	ticket: TicketRecord; prior?: TicketRecord; raw?: string; number: string; blockers?: string;
	installed: boolean; brief: boolean; branch: string;
}): string {
	const { ticket, prior, number, installed, brief, branch } = options;
	const epic = ticket.kind === "epic";
	const sections = epic ? epicSections : installed ? installedSections : requestedSections;
	const changes = new Map<string, string | undefined>();
	const status = (epic ? epicStatus : installed ? installedStatus : requestedStatus)[ticket.status];
	let raw: string;
	if (options.raw === undefined) {
		const extra = epic ? "**Own design session:** to decide\n**Settles:** none yet" : `**Repo / branch:** ${inline(branch)}`;
		raw = `# ${number}: ${inline(ticket.title)}\n\n**Status:** ${status}\n**Blocked by:** ${inline(options.blockers ?? "none")}\n${extra}\n`;
		if (!epic || ticket.owns.length) raw += `**Owns:** ${inline(ticket.owns.join(", ") || "none")}\n`;
		raw += `\n${sections.map(section => `## ${section}\n`).join("\n")}`;
	} else {
		raw = options.raw;
		if (ticket.title !== prior?.title || parseMarkdown(raw, epic).number !== number) raw = raw.replace(/^#[^\r\n]*/, () => `# ${number}: ${inline(ticket.title)}`);
		if (ticket.status !== prior?.status) changes.set("status", status);
		if (options.blockers !== undefined) changes.set("blocked by", options.blockers);
		if (JSON.stringify(ticket.owns) !== JSON.stringify(prior?.owns)) changes.set("owns", ticket.owns.join(", ") || "none");
	}
	if (ticket.status !== prior?.status) {
		if (!installed && !epic) changes.set("factory draft", ticket.status === "draft" ? "yes" : undefined);
		if (epic) changes.set("factory status", ticket.status === "review" ? "review" : undefined);
	}
	if (changes.size) raw = updateFields(raw, changes);
	if (brief || (options.raw === undefined && ticket.description !== undefined)) raw = editGoal(raw, sections[0], ticket.description ?? "");
	if (!epic && briefBytes(raw) > 4096 && (brief || options.raw === undefined || briefBytes(options.raw) <= 4096)) {
		throw new Error(`Native tracker brief for ${ticket.key} exceeds 4096 bytes before ## Report`);
	}
	return raw;
}