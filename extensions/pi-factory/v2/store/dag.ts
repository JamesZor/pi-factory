import type { ProjectSnapshot, TicketQuarantineError, TicketRecord, TicketStatus } from "../types.ts";

export function hasChildren(ticketKey: string, tickets: readonly TicketRecord[]): boolean {
	return tickets.some((ticket) => ticket.parentKey === ticketKey);
}

type Graph = ReadonlyMap<string, readonly string[]>;

// Iterative Kosaraju: report only cycle members, not every node that depends on one.
function cycleMembers(graph: Graph): Set<string> {
	const reverse = new Map([...graph.keys()].map((key) => [key, [] as string[]]));
	for (const [key, edges] of graph) for (const edge of edges) reverse.get(edge)?.push(key);
	const seen = new Set<string>();
	const order: string[] = [];
	for (const start of graph.keys()) {
		if (seen.has(start)) continue;
		seen.add(start);
		const stack = [{ key: start, next: 0 }];
		while (stack.length) {
			const frame = stack[stack.length - 1];
			const edge = graph.get(frame.key)?.[frame.next++];
			if (edge === undefined) {
				order.push(frame.key);
				stack.pop();
			} else if (graph.has(edge) && !seen.has(edge)) {
				seen.add(edge);
				stack.push({ key: edge, next: 0 });
			}
		}
	}
	const cyclic = new Set<string>();
	seen.clear();
	for (const start of order.reverse()) {
		if (seen.has(start)) continue;
		const component = [start];
		seen.add(start);
		for (let i = 0; i < component.length; i++) {
			for (const edge of reverse.get(component[i]) ?? []) {
				if (!seen.has(edge)) {
					seen.add(edge);
					component.push(edge);
				}
			}
		}
		if (component.length > 1 || graph.get(start)?.includes(start)) {
			for (const key of component) cyclic.add(key);
		}
	}
	return cyclic;
}

export function validateTicketDag(tickets: readonly TicketRecord[]): TicketQuarantineError[] {
	const byKey = new Map(tickets.map((ticket) => [ticket.key, ticket]));
	const errors: TicketQuarantineError[] = [];
	const report = (ticketKey: string, code: string, message: string) => errors.push({ ticketKey, code, message });
	const parents = new Map<string, string[]>();
	const blockers = new Map<string, string[]>();
	for (const { key, parentKey, blockedBy } of tickets) {
		const parent = parentKey === undefined ? [] : [parentKey];
		parents.set(key, parent);
		blockers.set(key, blockedBy);
		for (const target of parent) {
			if (target === key) report(key, "self_parent", `${key} names itself as parent`);
			else if (!byKey.has(target)) report(key, "missing_parent", `${key} has missing parent ${target}`);
		}
		for (const target of new Set(blockedBy)) {
			if (target === key) report(key, "self_blocker", `${key} blocks itself`);
			else if (!byKey.has(target)) report(key, "missing_blocker", `${key} is blocked by missing ticket ${target}`);
		}
	}
	const parentCycles = cycleMembers(parents);
	const blockerCycles = cycleMembers(blockers);
	for (const key of parentCycles) if (byKey.get(key)?.parentKey !== key) report(key, "parent_cycle", `${key} is in a parentKey cycle`);
	for (const key of blockerCycles) if (!byKey.get(key)?.blockedBy.includes(key)) report(key, "blocked_by_cycle", `${key} is in a blockedBy cycle`);

	// A ticket starts after its parent's prerequisites and its blockers finish.
	// It finishes after starting and after its children finish. Splitting start
	// and finish detects rollup/inherited dependency cycles without conflating
	// ordinary containment with a cycle, or expanding all inherited edges.
	const start = (key: string) => `start:${key}`;
	const done = (key: string) => `done:${key}`;
	const execution = new Map<string, string[]>();
	for (const { key, parentKey, blockedBy } of tickets) {
		execution.set(start(key), [...blockedBy.map(done), ...(parentKey === undefined ? [] : [start(parentKey)])]);
		execution.set(done(key), [start(key)]);
	}
	for (const { key, parentKey } of tickets) {
		if (parentKey !== undefined) execution.get(done(parentKey))?.push(done(key));
	}
	const cyclic = cycleMembers(execution);
	for (const { key } of tickets) {
		if ((cyclic.has(start(key)) || cyclic.has(done(key))) && !parentCycles.has(key) && !blockerCycles.has(key)) {
			report(key, "execution_cycle", `${key} is in a dependency cycle involving containment or inherited blockers`);
		}
	}
	return errors;
}

function rollup(children: readonly TicketRecord[]): TicketStatus {
	if (children.every(({ status }) => status === "done")) return "done";
	if (children.some(({ status }) => status === "needs_you")) return "needs_you";
	if (children.some(({ status }) => status === "in_progress" || status === "review")) return "in_progress";
	if (children.some(({ status }) => status === "ready")) return "ready";
	return "draft";
}

export function rollupParentStatuses(tickets: readonly TicketRecord[]): TicketRecord[] {
	const byKey = new Map(tickets.map((ticket) => [ticket.key, ticket]));
	const children = new Map<string, TicketRecord[]>();
	for (const ticket of tickets) {
		if (ticket.parentKey === undefined || !byKey.has(ticket.parentKey)) continue;
		let group = children.get(ticket.parentKey);
		if (!group) children.set(ticket.parentKey, group = []);
		group.push(ticket);
	}
	const pending = new Map([...children].map(([key, group]) => [key, group.length]));
	const queue = tickets.filter(({ key }) => !pending.has(key));
	for (let i = 0; i < queue.length; i++) {
		const { parentKey } = queue[i];
		if (parentKey === undefined || !pending.has(parentKey)) continue;
		const count = pending.get(parentKey)! - 1;
		pending.set(parentKey, count);
		if (count === 0) {
			const parent = byKey.get(parentKey)!;
			const status = rollup(children.get(parentKey)!.map(({ key }) => byKey.get(key)!));
			const updated = { ...parent, status };
			byKey.set(parentKey, updated);
			queue.push(updated);
		}
	}
	// Parent cycles remain unchanged; validateTicketDag quarantines them.
	return tickets.map(({ key }) => byKey.get(key)!);
}

export function eligibleReadyTickets(snapshot: ProjectSnapshot, opts?: { sprint?: string }): TicketRecord[] {
	const byKey = new Map(snapshot.tickets.map((ticket) => [ticket.key, ticket]));
	const containers = new Set(snapshot.tickets.map(({ parentKey }) => parentKey));
	const quarantined = new Set(snapshot.errors.map(({ ticketKey }) => ticketKey));
	const unblocked = new Map<string, boolean>();
	function prerequisitesMet(ticket: TicketRecord): boolean {
		const visited = new Set<string>();
		let current = ticket;
		let result: boolean;
		for (;;) {
			const known = unblocked.get(current.key);
			if (known !== undefined) { result = known; break; }
			if (visited.has(current.key)) { result = false; break; }
			visited.add(current.key);
			if (quarantined.has(current.key) || current.blockedBy.some((key) => quarantined.has(key) || byKey.get(key)?.status !== "done")) {
				result = false;
				break;
			}
			if (current.parentKey === undefined) { result = true; break; }
			const parent = byKey.get(current.parentKey);
			if (!parent) { result = false; break; }
			current = parent;
		}
		for (const key of visited) unblocked.set(key, result);
		return result;
	}
	return snapshot.tickets.filter((ticket) => ticket.status === "ready" && !containers.has(ticket.key) &&
		(opts?.sprint === undefined || opts.sprint === ticket.sprint) && prerequisitesMet(ticket));
}
