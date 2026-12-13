import type { TicketRecord } from "../types.ts";

/** Text projection until the swimlane overlay is available. */
export function summarizeSwimlanes(tickets: readonly TicketRecord[]): string[] {
	return tickets.map(ticket => `${ticket.key} [${ticket.status}] ${ticket.title}`);
}
