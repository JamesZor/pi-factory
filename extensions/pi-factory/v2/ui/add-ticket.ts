/**
 * V6:dual-wizard — `/factory add-ticket`.
 *
 * Pre-flight (repo initialised? valid / unique key? parent, blockers and sprint exist? DAG still acyclic?) runs
 * BEFORE any lease or file is touched, then offers
 *   [1] Quick Basic Ticket (0 tokens — structured form)
 *   [2] Grill-Me Scoped Ticket / Sub-Tree (pre-fills the editor with a context-rich scoping prompt)
 * or runs non-interactively through a strict flag parser (`--quick` / `--grill`). Cancelling at any wizard step writes nothing.
 */
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { sanitizeLine, sanitizeText, hasTerminalControls } from "../../sanitize.ts";
import { inferCheckCommand, withUiLock } from "../../ui/launcher.ts";
import type { FlowManager } from "../flow/index.ts";
import { readProjectConfig } from "../presets/index.ts";
import { decode } from "../presets/records.ts";
import { snapshot as foldSnapshot } from "../presets/store.ts";
import { validateTicketDag } from "../store/index.ts";
import type { LockHandle, ProjectConfig, ProjectSnapshot, TicketKind, TicketRecord } from "../types.ts";
import { syncMemoryProjections } from "./ledger.ts";

export const QUICK_CHOICE = "[1] Quick Basic Ticket (0 tokens — structured form)";
export const GRILL_CHOICE = "[2] Grill-Me Scoped Ticket / Sub-Tree";
const KINDS: readonly TicketKind[] = ["epic", "feature", "bug", "research", "chore"];
const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const S = (s: string | undefined, max = 200) => sanitizeLine(s, max);
/** Dynamic text for a TUI label: control-free AND clipped by display columns (wide glyphs count as 2). */
const D = (s: string | undefined, cols = 60) =>
	// truncateToWidth may append SGR reset codes; labels must stay plain text.
	sanitizeLine(truncateToWidth(sanitizeLine(s), cols, "…"));
const GRILL_TEMPLATE = new URL("../../../../prompts/factory-grill-ticket.md", import.meta.url);

export interface ParsedAddTicketArgs {
	mode?: "quick" | "grill";
	key?: string;
	title?: string;
	kind?: TicketKind;
	parentKey?: string;
	sprint?: string;
	blockedBy?: string[];
	owns?: string[];
	description?: string;
}

export interface TicketCandidate {
	key: string;
	title: string;
	kind: TicketKind;
	name?: string;
	parentKey?: string;
	/** Sprint id; undefined or "backlog" means the backlog. */
	sprint?: string;
	blockedBy?: string[];
	owns?: string[];
	description?: string;
}

/**
 * Strictly read-only snapshot. `loadSnapshot()` on the sqlite-git preset may take the store lease, rebuild
 * local.db or reconcile the export, so for that preset the authoritative export is decoded directly.
 */
function readOnlySnapshot(manager: FlowManager, config: ProjectConfig): ProjectSnapshot {
	if (manager.store.preset === "sqlite-git") {
		const file = join(manager.repoRoot, ".factory", "export.jsonl");
		if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error("sqlite-git export.jsonl is missing or unsafe");
		const { data } = decode(readFileSync(file, "utf8"));
		data.config = config;
		return foldSnapshot(data);
	}
	return manager.store.loadSnapshot();
}

export type PreflightResult = { ok: true; snapshot: ProjectSnapshot } | { ok: false; errors: string[] };

// ── strict argument parser ──────────────────────────────────────────────────────────────

interface Token { text: string; quoted: boolean }

function tokenize(args: string): Token[] {
	const tokens: Token[] = [];
	let text = "";
	let active = false;
	let quoted = false;
	let quote: string | undefined;
	for (let i = 0; i < args.length; i++) {
		const ch = args[i];
		if (quote) {
			if (ch === quote) quote = undefined;
			else if (ch === "\\" && quote === '"' && (args[i + 1] === '"' || args[i + 1] === "\\")) text += args[++i];
			else text += ch;
		} else if (ch === '"' || ch === "'") {
			if (!active) quoted = true; // only a token that STARTS with a quote is a quoted value
			quote = ch;
			active = true;
		} else if (/\s/.test(ch)) {
			if (active) tokens.push({ text, quoted });
			text = "";
			active = false;
			quoted = false;
		} else {
			text += ch;
			active = true;
		}
	}
	if (quote) throw new Error(`add-ticket: unterminated ${quote} quote`);
	if (active) tokens.push({ text, quoted });
	return tokens;
}

function splitList(flag: string, value: string): string[] {
	const items = value.split(",").map(item => item.trim());
	if (items.some(item => item === "")) throw new Error(`add-ticket: ${flag} contains an empty item in "${S(value, 80)}"`);
	if (new Set(items).size !== items.length) throw new Error(`add-ticket: ${flag} contains a duplicate item in "${S(value, 80)}"`);
	return items;
}

function validOwns(items: string[], flag: string): string[] {
	for (const item of items) {
		if (item.startsWith("/") || item.split(/[\\/]/).includes("..") || hasTerminalControls(item)) {
			throw new Error(`add-ticket: ${flag} entry "${S(item, 80)}" must be a repo-relative path without ".."`);
		}
	}
	return items;
}

const VALUE_FLAGS = ["--key", "--title", "--kind", "--parent", "--sprint", "--blocked-by", "--owns", "--description"] as const;

/** Fail-closed parser: any unknown flag, missing value, empty list item, duplicate flag or --quick+--grill throws. */
export function parseAddTicketArgs(args: string): ParsedAddTicketArgs {
	const tokens = tokenize(args);
	const out: ParsedAddTicketArgs = {};
	const seen = new Set<string>();
	let quick = false;
	let grill = false;
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (token.quoted || !token.text.startsWith("--")) {
			throw new Error(`add-ticket: unexpected argument "${S(token.text, 60)}" (quote flag values that contain spaces)`);
		}
		const eq = token.text.indexOf("=");
		const flag = eq === -1 ? token.text : token.text.slice(0, eq);
		const inline = eq === -1 ? undefined : token.text.slice(eq + 1);
		if (seen.has(flag)) throw new Error(`add-ticket: duplicate flag ${S(flag, 40)}`);
		if (flag === "--quick" || flag === "--grill") {
			if (inline !== undefined) throw new Error(`add-ticket: ${flag} does not take a value`);
			seen.add(flag);
			if (flag === "--quick") quick = true; else grill = true;
			continue;
		}
		if (!(VALUE_FLAGS as readonly string[]).includes(flag)) throw new Error(`add-ticket: unknown flag ${S(flag, 40)}`);
		seen.add(flag);
		let value = inline;
		if (value === undefined) {
			const next = tokens[i + 1];
			if (!next || (!next.quoted && next.text.startsWith("--"))) throw new Error(`add-ticket: ${flag} requires a value`);
			value = next.text;
			i++;
		}
		if (value.trim() === "") throw new Error(`add-ticket: ${flag} requires a non-empty value`);
		switch (flag) {
			case "--key": out.key = value; break;
			case "--title": out.title = value; break;
			case "--kind":
				if (!(KINDS as readonly string[]).includes(value)) throw new Error(`add-ticket: --kind must be one of ${KINDS.join("|")}`);
				out.kind = value as TicketKind;
				break;
			case "--parent": out.parentKey = value; break;
			case "--sprint": out.sprint = value; break;
			case "--blocked-by": out.blockedBy = splitList(flag, value); break;
			case "--owns": out.owns = validOwns(splitList(flag, value), flag); break;
			case "--description": out.description = value; break;
		}
	}
	if (quick && grill) throw new Error("add-ticket: --quick and --grill are mutually exclusive");
	if (quick) out.mode = "quick";
	if (grill) out.mode = "grill";
	return out;
}

// ── key suggestion ──────────────────────────────────────────────────────────────────────

const pad = (n: number, width: number) => String(n).padStart(width, "0");

export function suggestNextTicketKey(tickets: readonly Pick<TicketRecord, "key">[], parentKey?: string, kind?: TicketKind): string {
	const keys = new Set(tickets.map(t => t.key));
	const nextNumber = (prefix: string, sep: string): string => {
		const re = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}${sep.replace(/[-]/g, "\\-")}(\\d+)$`);
		let max = 0;
		let width = 2;
		for (const key of keys) {
			const m = re.exec(key);
			if (m) { max = Math.max(max, Number(m[1])); width = Math.max(width, m[1].length); }
		}
		let n = max + 1;
		while (keys.has(`${prefix}${sep}${pad(n, width)}`)) n++;
		return `${prefix}${sep}${pad(n, width)}`;
	};
	if (parentKey) {
		if (/-\d+$/.test(parentKey)) {
			for (const letter of "abcdefghijklmnopqrstuvwxyz") if (!keys.has(`${parentKey}${letter}`)) return `${parentKey}${letter}`;
		}
		return nextNumber(parentKey, "-");
	}
	if (kind === "epic") {
		let max = 0;
		for (const key of keys) { const m = /^E(\d+)$/.exec(key); if (m) max = Math.max(max, Number(m[1])); }
		let n = max + 1;
		while (keys.has(`E${n}`)) n++;
		return `E${n}`;
	}
	return nextNumber("T", "-");
}

// ── pre-flight and creation ─────────────────────────────────────────────────────────────

export function ticketNameFromTitle(title: string): string {
	const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/g, "");
	return slug || "ticket";
}

/**
 * Validate repo state (and optionally a candidate) without ever creating a lease, lock directory or file.
 * Reads only: project config, then the store snapshot.
 */
export function preflightTicketIntake(manager: FlowManager, candidate?: TicketCandidate): PreflightResult {
	let snapshot: ProjectSnapshot;
	try {
		const config = readProjectConfig(manager.repoRoot);
		if (!config) return { ok: false, errors: ["Factory not initialized. Run /factory init first."] };
		if (!manager.store.isInitialized()) return { ok: false, errors: ["Factory store is not initialized. Run /factory init first."] };
		snapshot = readOnlySnapshot(manager, config);
	} catch (error) {
		return { ok: false, errors: [`Factory store unavailable: ${S(error instanceof Error ? error.message : String(error), 200)}`] };
	}
	if (!candidate) return { ok: true, snapshot };

	const errors: string[] = [];
	const { key, title, kind } = candidate;
	const parentKey = candidate.parentKey || undefined;
	const sprint = candidate.sprint && candidate.sprint !== "backlog" ? candidate.sprint : undefined;
	const blockedBy = candidate.blockedBy ?? [];
	const name = candidate.name ?? ticketNameFromTitle(title);
	if (typeof key !== "string" || !KEY_RE.test(key)) errors.push(`Invalid ticket key "${S(String(key), 60)}" (use [A-Za-z0-9][A-Za-z0-9_-]*).`);
	else if (snapshot.tickets.some(t => t.key === key)) errors.push(`Ticket key ${key} already exists.`);
	if (!title || !title.trim()) errors.push("Title is required.");
	else if (hasTerminalControls(title)) errors.push("Title must not contain control characters.");
	if (!(KINDS as readonly string[]).includes(kind)) errors.push(`Invalid kind "${S(String(kind), 40)}".`);
	if (parentKey !== undefined && !snapshot.tickets.some(t => t.key === parentKey)) errors.push(`Parent ticket ${S(parentKey, 60)} does not exist.`);
	if (snapshot.tickets.some(t => t.parentKey === parentKey && t.name === name)) {
		errors.push(`A ticket named "${name}" already exists under ${parentKey ?? "the top level"}.`);
	}
	for (const target of blockedBy) {
		if (!snapshot.tickets.some(t => t.key === target)) errors.push(`Blocking ticket ${S(target, 60)} does not exist.`);
	}
	if (sprint !== undefined) {
		const found = snapshot.sprints.find(s => s.id === sprint);
		if (!found) errors.push(`Sprint ${S(sprint, 60)} does not exist.`);
		else if (found.status === "completed") errors.push(`Sprint ${found.id} is completed; cannot add ready work to it.`);
	}
	if (!errors.length) {
		const now = new Date().toISOString();
		const hypothetical: TicketRecord = {
			key, name, title, kind, status: "ready", ...(parentKey ? { parentKey } : {}), blockedBy: [...blockedBy],
			...(sprint ? { sprint } : {}), owns: [...(candidate.owns ?? [])], rev: 0, createdAt: now, updatedAt: now,
		};
		const before = new Set(validateTicketDag(snapshot.tickets).map(e => JSON.stringify(e)));
		for (const issue of validateTicketDag([...snapshot.tickets, hypothetical])) {
			if (!before.has(JSON.stringify(issue))) errors.push(`${issue.code}: ${S(issue.message, 160)}`);
		}
	}
	return errors.length ? { ok: false, errors } : { ok: true, snapshot };
}

export interface QuickCreateResult { ticket: TicketRecord; projectionErrors: string[] }

/**
 * Run `fn` while holding the project-wide "store" lease. The store's own mutators acquire that same lease and it
 * is not re-entrant, so for the duration of this synchronous call the manager's lease manager hands the store a
 * no-op handle for "store" (we already own the real one). That makes recheck + write one critical section.
 */
function withStoreCritical<T>(manager: FlowManager, fn: () => T): T {
	const real = manager.leases.acquire("store");
	const leases = manager.leases as unknown as { acquire: (n: string) => LockHandle; tryAcquire: (n: string) => LockHandle | undefined };
	const ownAcquire = Object.hasOwn(leases, "acquire");
	const ownTry = Object.hasOwn(leases, "tryAcquire");
	const origAcquire = leases.acquire;
	const origTry = leases.tryAcquire;
	const shared = (name: string): LockHandle => ({ name, token: "reentrant", dirPath: real.dirPath, release() {} });
	leases.acquire = function (name: string) { return name === "store" ? shared(name) : origAcquire.call(this, name); };
	leases.tryAcquire = function (name: string) { return name === "store" ? shared(name) : origTry.call(this, name); };
	try {
		return fn();
	} finally {
		if (ownAcquire) leases.acquire = origAcquire; else delete (leases as Partial<typeof leases>).acquire;
		if (ownTry) leases.tryAcquire = origTry; else delete (leases as Partial<typeof leases>).tryAcquire;
		real.release();
	}
}

/**
 * Pre-flight, then recheck on a fresh read-only snapshot INSIDE the store critical section (key, sibling slug,
 * parent, blockers, sprint status, DAG) and write with `expectedRev: 0`, so nothing can slip between check and write.
 */
export function quickCreateTicket(manager: FlowManager, candidate: TicketCandidate): QuickCreateResult {
	const early = preflightTicketIntake(manager, candidate);
	if (!early.ok) throw new Error(early.errors.join(" "));
	const sprint = candidate.sprint && candidate.sprint !== "backlog" ? candidate.sprint : undefined;
	const ticket = withStoreCritical(manager, () => {
		const fresh = preflightTicketIntake(manager, candidate);
		if (!fresh.ok) throw new Error(fresh.errors.join(" "));
		try {
			return manager.store.upsertTicket({
				key: candidate.key,
				name: candidate.name ?? ticketNameFromTitle(candidate.title),
				title: candidate.title.trim(),
				kind: candidate.kind,
				status: "ready",
				blockedBy: [...(candidate.blockedBy ?? [])],
				owns: [...(candidate.owns ?? [])],
				...(candidate.parentKey ? { parentKey: candidate.parentKey } : {}),
				...(sprint ? { sprint } : {}),
				...(candidate.description ? { description: sanitizeText(candidate.description).trim() } : {}),
				expectedRev: 0,
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (/Revision conflict/.test(message)) throw new Error(`Ticket key ${candidate.key} already exists (created concurrently).`);
			throw error;
		}
	});
	return { ticket, projectionErrors: syncMemoryProjections(manager) };
}

// ── Grill-Me prompt ─────────────────────────────────────────────────────────────────────

export interface GrillConstraints {
	key?: string;
	kind?: TicketKind;
	blockedBy?: string[];
	owns?: string[];
	description?: string;
}

export function buildGrillTicketPrompt(
	snapshot: ProjectSnapshot,
	seed: string,
	opts: { parentKey?: string; sprint?: string; checkCommand?: string; constraints?: GrillConstraints } = {},
): string {
	const raw = readFileSync(GRILL_TEMPLATE, "utf8").replace(/^---\n[\s\S]*?\n---\n/, "");
	const body = raw.split("$ARGUMENTS").join(sanitizeText(seed).trim());
	const active = snapshot.tickets.filter(t => t.status !== "done");
	const lines = ["", "## Project context (generated)", ""];
	if (opts.parentKey) lines.push(`Parent ticket: ${S(opts.parentKey, 60)}`);
	lines.push(`Target sprint: ${S(opts.sprint && opts.sprint !== "backlog" ? opts.sprint : "backlog", 60)}`);
	lines.push(opts.checkCommand
		? `Suggested check command (discovered in the repo, NOT confirmed; a documented or human-confirmed command takes precedence): ${S(opts.checkCommand, 120)}`
		: "Suggested check command: (none discovered — ask the human or read the repo docs; do not invent one)");
	const c = opts.constraints;
	const fixed: string[] = [];
	if (c?.key) fixed.push(`Key: ${S(c.key, 60)}`);
	if (c?.kind) fixed.push(`Kind: ${c.kind}`);
	if (c?.blockedBy?.length) fixed.push(`blockedBy: ${c.blockedBy.map(k => S(k, 60)).join(", ")}`);
	if (c?.owns?.length) fixed.push(`Owns: ${c.owns.map(o => S(o, 100)).join(", ")}`);
	if (c?.description) fixed.push(`Description: ${S(c.description, 300)}`);
	if (fixed.length) {
		lines.push("Requested constraints (from the command flags; keep them in the emitted tickets unless the human changes them):");
		for (const f of fixed) lines.push(`- ${f}`);
	}
	lines.push("Sprints:");
	for (const s of snapshot.sprints) lines.push(`- ${S(s.id, 60)} [${s.status}] ${S(s.name, 80)}`);
	if (!snapshot.sprints.length) lines.push("- (none; backlog only)");
	lines.push("Active tickets (their `Owns:` paths are off limits unless you add `blockedBy`):");
	for (const t of active.slice(0, 80)) {
		lines.push(`- ${S(t.key, 60)} [${t.status}] ${S(t.title, 100)} | Owns: ${t.owns.length ? t.owns.map(o => S(o, 100)).join(", ") : "(none)"} | blockedBy: ${t.blockedBy.length ? t.blockedBy.map(b => S(b, 60)).join(", ") : "(none)"}`);
	}
	if (active.length > 80) lines.push(`- … ${active.length - 80} more`);
	if (!active.length) lines.push("- (none)");
	lines.push(`Existing keys: ${snapshot.tickets.map(t => S(t.key, 60)).slice(0, 200).join(", ") || "(none)"}`);
	return `${body.trimEnd()}\n${lines.join("\n")}\n`;
}

function deliverGrillPrompt(manager: FlowManager, prompt: string, ctx: ExtensionContext): void {
	if (ctx.hasUI && typeof ctx.ui.setEditorText === "function") {
		try {
			ctx.ui.setEditorText(prompt);
			ctx.ui.notify("Grill-Me ticket prompt placed in the editor. Review it and press Enter to start scoping.", "info");
			return;
		} catch { /* fall through to the file fallback */ }
	}
	const file = join(manager.repoRoot, ".factory", "runtime", `grill-ticket-${Date.now().toString(36)}-${process.pid}.md`);
	try {
		mkdirSync(join(manager.repoRoot, ".factory", "runtime"), { recursive: true });
		writeFileSync(file, prompt, { flag: "wx" });
	} catch (error) {
		throw new Error(`Could not deliver the Grill-Me prompt (editor unavailable; writing ${D(file, 100)} failed: ${D(error instanceof Error ? error.message : String(error), 100)}).`);
	}
	ctx.ui.notify(`Grill-Me ticket prompt written to ${D(file, 120)}. Paste it into the agent to start scoping.`, "info");
}

// ── command ─────────────────────────────────────────────────────────────────────────────

/** Every flag Grill accepts is validated against the store; none is silently dropped. */
function assertGrillTargets(snapshot: ProjectSnapshot, p: ParsedAddTicketArgs): void {
	if (p.parentKey && !snapshot.tickets.some(t => t.key === p.parentKey)) throw new Error(`Parent ticket ${S(p.parentKey, 60)} does not exist.`);
	if (p.sprint && p.sprint !== "backlog") {
		const found = snapshot.sprints.find(s => s.id === p.sprint);
		if (!found) throw new Error(`Sprint ${S(p.sprint, 60)} does not exist.`);
		if (found.status === "completed") throw new Error(`Sprint ${S(found.id, 60)} is completed.`);
	}
	for (const target of p.blockedBy ?? []) {
		if (!snapshot.tickets.some(t => t.key === target)) throw new Error(`Blocking ticket ${S(target, 60)} does not exist.`);
	}
	if (p.key !== undefined) {
		if (!KEY_RE.test(p.key)) throw new Error(`Invalid ticket key "${S(p.key, 60)}".`);
		if (snapshot.tickets.some(t => t.key === p.key)) throw new Error(`Ticket key ${S(p.key, 60)} already exists.`);
	}
}

function grillPrompt(manager: FlowManager, snapshot: ProjectSnapshot, seed: string, p: ParsedAddTicketArgs): string {
	return buildGrillTicketPrompt(snapshot, seed, {
		parentKey: p.parentKey, sprint: p.sprint, checkCommand: inferCheckCommand(manager.repoRoot),
		constraints: { key: p.key, kind: p.kind, blockedBy: p.blockedBy, owns: p.owns, description: p.title ? p.description : undefined },
	});
}

function reportCreated(ctx: ExtensionContext, result: QuickCreateResult): void {
	const { ticket, projectionErrors } = result;
	const warn = projectionErrors.length ? ` Projections not fully refreshed: ${D(projectionErrors.join("; "), 120)}` : "";
	ctx.ui.notify(`Created ticket ${D(ticket.key, 40)}: ${D(ticket.title, 80)}.${warn}`, projectionErrors.length ? "warning" : "info");
}

export async function openAddTicket(manager: FlowManager, args: string, ctx: ExtensionContext): Promise<void> {
	const parsed = parseAddTicketArgs(args);
	const pre = preflightTicketIntake(manager);
	if (!pre.ok) throw new Error(pre.errors.join(" "));

	if (parsed.mode === "quick") {
		if (!parsed.title) throw new Error("add-ticket --quick requires --title <text>.");
		const kind = parsed.kind ?? "feature";
		const key = parsed.key ?? suggestNextTicketKey(pre.snapshot.tickets, parsed.parentKey, kind);
		reportCreated(ctx, quickCreateTicket(manager, { ...parsed, key, kind, title: parsed.title }));
		return;
	}
	if (parsed.mode === "grill") {
		// --title is the seed idea; --description is only the seed when no title was given.
		let seedText = parsed.title ?? parsed.description;
		if (!seedText && ctx.hasUI) seedText = (await withUiLock(() => ctx.ui.input("Seed idea for the Grill-Me ticket", "What do you want to build or fix?")))?.trim();
		if (!seedText) {
			if (ctx.hasUI) { ctx.ui.notify("Add-ticket cancelled; nothing written.", "info"); return; }
			throw new Error("add-ticket --grill requires --title <seed idea> (or --description).");
		}
		assertGrillTargets(pre.snapshot, parsed);
		deliverGrillPrompt(manager, grillPrompt(manager, pre.snapshot, seedText, parsed), ctx);
		return;
	}
	if (!ctx.hasUI) throw new Error("Usage: /factory add-ticket --quick --title <text> [flags] | --grill --title <seed idea> (interactive wizard needs a UI).");
	await withUiLock(() => runWizard(manager, parsed, ctx));
}

/** Pi's terminal input ignores placeholders, so a blank answer means "keep the default"; "-" clears it. */
function answer(raw: string, dflt: string | undefined): string {
	const t = raw.trim();
	if (t === "-") return "";
	return t === "" ? dflt ?? "" : t;
}
const hint = (dflt: string | undefined) => `Enter = ${dflt ? D(dflt, 40) : "none"}, - = none`;

async function runWizard(manager: FlowManager, defaults: ParsedAddTicketArgs, ctx: ExtensionContext): Promise<void> {
	const cancelled = () => { ctx.ui.notify("Add-ticket cancelled; nothing written.", "info"); };
	const choice = await ctx.ui.select("Add ticket", [QUICK_CHOICE, GRILL_CHOICE]);
	if (choice === undefined) return cancelled();
	if (choice.startsWith("[2]")) return runGrillWizard(manager, defaults, ctx, cancelled);
	if (!choice.startsWith("[1]")) return cancelled();

	const config = readProjectConfig(manager.repoRoot);
	if (!config) throw new Error("Factory not initialized. Run /factory init first.");
	// Suggestions only; quickCreateTicket re-validates inside the store critical section.
	const snapshot = readOnlySnapshot(manager, config);
	let kind = defaults.kind;
	if (!kind) {
		const kindChoice = await ctx.ui.select("Kind", [...KINDS]);
		if (kindChoice === undefined) return cancelled();
		if (!(KINDS as readonly string[]).includes(kindChoice)) throw new Error(`Invalid kind "${D(kindChoice, 40)}".`);
		kind = kindChoice as TicketKind;
	}
	const parentRaw = await ctx.ui.input(`Parent key (${hint(defaults.parentKey)})`, defaults.parentKey ?? "");
	if (parentRaw === undefined) return cancelled();
	const parentKey = answer(parentRaw, defaults.parentKey) || undefined;
	const suggested = defaults.key ?? suggestNextTicketKey(snapshot.tickets, parentKey, kind);
	const keyRaw = await ctx.ui.input(`Ticket key (Enter = ${D(suggested, 40)})`, D(suggested, 40));
	if (keyRaw === undefined) return cancelled();
	const titleRaw = await ctx.ui.input(`Title (${hint(defaults.title)})`, defaults.title ?? "");
	if (titleRaw === undefined) return cancelled();
	let sprint = defaults.sprint;
	if (sprint === undefined) {
		// Labels are sanitized and clipped for display; raw ids stay in the map and are what gets written.
		const sprintOptions = new Map<string, string | undefined>([["backlog (no sprint)", undefined]]);
		for (const s of snapshot.sprints) {
			if (s.status === "completed") continue;
			let label = D(`${s.id} — ${s.name}`, 60);
			for (let n = 2; sprintOptions.has(label); n++) label = D(`${s.id} — ${s.name}`, 54) + ` #${n}`;
			sprintOptions.set(label, s.id);
		}
		const sprintChoice = await ctx.ui.select("Sprint", [...sprintOptions.keys()]);
		if (sprintChoice === undefined) return cancelled();
		if (!sprintOptions.has(sprintChoice)) throw new Error("Unknown sprint selection.");
		sprint = sprintOptions.get(sprintChoice);
	}
	const blockedRaw = await ctx.ui.input(`Blocked by, comma-separated (${hint(defaults.blockedBy?.join(","))})`, defaults.blockedBy?.join(",") ?? "");
	if (blockedRaw === undefined) return cancelled();
	const ownsRaw = await ctx.ui.input(`Owns, comma-separated paths (${hint(defaults.owns?.join(","))})`, defaults.owns?.join(",") ?? "");
	if (ownsRaw === undefined) return cancelled();
	const blockedText = answer(blockedRaw, defaults.blockedBy?.join(","));
	const ownsText = answer(ownsRaw, defaults.owns?.join(","));
	const blockedBy = blockedText ? splitList("Blocked by", blockedText) : [];
	const owns = ownsText ? validOwns(splitList("Owns", ownsText), "Owns") : [];
	reportCreated(ctx, quickCreateTicket(manager, {
		key: answer(keyRaw, suggested) || suggested, title: answer(titleRaw, defaults.title), kind, parentKey, sprint, blockedBy, owns, description: defaults.description,
	}));
}

async function runGrillWizard(manager: FlowManager, defaults: ParsedAddTicketArgs, ctx: ExtensionContext, cancelled: () => void): Promise<void> {
	const seedDefault = defaults.title ?? defaults.description;
	const seedRaw = await ctx.ui.input(`Seed idea — what should this ticket or sub-tree achieve? (${hint(seedDefault)})`, seedDefault ?? "");
	if (seedRaw === undefined) return cancelled();
	const seedText = answer(seedRaw, seedDefault);
	if (!seedText) throw new Error("A seed idea is required.");
	const parentRaw = await ctx.ui.input(`Parent ticket key (${hint(defaults.parentKey)})`, defaults.parentKey ?? "");
	if (parentRaw === undefined) return cancelled();
	const sprintRaw = await ctx.ui.input(`Target sprint id (${hint(defaults.sprint ?? "backlog")})`, defaults.sprint ?? "");
	if (sprintRaw === undefined) return cancelled();
	const merged: ParsedAddTicketArgs = {
		...defaults,
		parentKey: answer(parentRaw, defaults.parentKey) || undefined,
		sprint: answer(sprintRaw, defaults.sprint) || undefined,
	};
	const config = readProjectConfig(manager.repoRoot);
	if (!config) throw new Error("Factory not initialized. Run /factory init first.");
	const snapshot = readOnlySnapshot(manager, config);
	assertGrillTargets(snapshot, merged);
	deliverGrillPrompt(manager, grillPrompt(manager, snapshot, seedText, { ...merged, title: seedText }), ctx);
}
