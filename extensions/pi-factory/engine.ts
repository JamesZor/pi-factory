/**
 * pi-factory — deterministic FactoryEngine (Stage-0).
 *
 * Modes:
 *  - review_only:  digest → parallel read-only review wave → digest verify → deterministic verdict.
 *  - build_review: build → mechanical gate → review wave ⇄ bounded repair loop (same builder session,
 *                  invariant-class brief, gate re-run, Round 2+ delta-only re-review) → verified | needs_you.
 *
 * The user's verbatim prompt and context card are passed into every builder/reviewer prompt
 * unchanged (Pattern 6). Only P0/P1 findings block; anything unparseable fails closed.
 */

import fs from "node:fs";
import path from "node:path";

import {
	type WorkingTreeDigest,
	captureWorkingTreeDigest,
	gitHead,
	gitTopLevel,
	runMechanicalGate,
	scopeDiff,
	snapshotTree,
	treeDiff,
	verifyWorkingTreeUnchanged,
} from "./context.ts";
import {
	type AnonymizedProposal,
	type CouncilBallot,
	anonymizeProposals,
	councilCritiquePrompt,
	councilProposalPrompt,
	parseCouncilBallot,
	resolveCouncilSeats,
	synthesizeCouncil,
} from "./council.ts";
import { runStructuralRecon } from "./recon.ts";
import { parseCliModel } from "./runners/external-cli.ts";
import { DEFAULT_BUILDER_THINKING } from "./runners/pi-rpc.ts";
import { RunStore, newRunId, writeFileAtomic } from "./store.ts";
import { type ShowMeServer, type ShowMeServerOptions, startShowMeServer } from "./ui/html-server.ts";
import type {
	AgentRunner,
	FactoryMode,
	FactoryResult,
	FactoryState,
	Family,
	Finding,
	GateResult,
	IsolationMode,
	LensSpec,
	NeedsYouReason,
	ParsedVerdict,
	RunPacket,
	RunnerResult,
	RunnerTelemetry,
	SeatState,
	Severity,
	ThinkingLevel,
	Verdict,
} from "./types.ts";
import {
	type ScratchWorktree,
	WorktreeUnavailableError,
	createScratchWorktree,
	integrateScratchWorktree,
	probeWorktreeSupport,
	reattachScratchWorktree,
	removeScratchWorktree,
	rewriteCheckCommandForWorktree,
	worktreeUnchanged,
} from "./worktree.ts";

// --- model routing -----------------------------------------------------------------

export const DEFAULT_BUILDER_MODEL = "cpro/claude-opus-5-5";
export const DEFAULT_CORRECTNESS_MODEL = "openai-codex/gpt-6.2-sol";
export const DEFAULT_SECURITY_MODEL = "google-ai-ultra/gemini-4-neon";
export const ANTHROPIC_FALLBACK_MODEL = "cpro/claude-opus-5-5";
export const DEFAULT_MAX_REPAIRS = 2;

const SECURITY_LENS_RE = /secur|secret|boundary|sandbox|runtime|ux/i;

export function providerFamily(model: string | undefined): Family {
	if (!model) return "unknown";
	const cli = parseCliModel(model);
	if (cli) {
		const slug = (cli.model ?? "").toLowerCase();
		if (/claude|opus|sonnet|haiku/.test(slug)) return "anthropic";
		if (/^gpt|^o\d|codex/.test(slug)) return "openai";
		if (/gemini/.test(slug)) return "google";
		return cli.backend === "claude" ? "anthropic" : "google";
	}
	const lower = model.toLowerCase();
	const slash = lower.indexOf("/");
	const provider = slash >= 0 ? lower.slice(0, slash) : "";
	const id = slash >= 0 ? lower.slice(slash + 1) : lower;
	if (/^(cpro|anthropic|claude)/.test(provider)) return "anthropic";
	if (/^(openai|codex|azure-openai)/.test(provider)) return "openai";
	if (/^(google|gemini|vertex)/.test(provider)) return "google";
	if (/claude|opus|sonnet|haiku/.test(id)) return "anthropic";
	if (/^gpt|^o\d|codex/.test(id)) return "openai";
	if (/gemini/.test(id)) return "google";
	return "unknown";
}

export function defaultModelForLens(name: string): string {
	return SECURITY_LENS_RE.test(name) ? DEFAULT_SECURITY_MODEL : DEFAULT_CORRECTNESS_MODEL;
}

/** Accepts `"correctness"`, `"security=google-ai-ultra/gemini-4-neon"`, `"cli:agy"`, or `{ name, model }`. */
export function parseLens(input: string | LensSpec): LensSpec {
	if (typeof input !== "string") return { name: input.name, model: input.model || defaultModelForLens(input.name) };
	const s = input.trim();
	const eq = s.indexOf("=");
	if (eq > 0) return { name: s.slice(0, eq).trim(), model: s.slice(eq + 1).trim() || defaultModelForLens(s.slice(0, eq)) };
	if (s.includes("/") || parseCliModel(s)) return { name: "correctness", model: s };
	return { name: s || "correctness", model: defaultModelForLens(s) };
}

export class UnknownBuilderFamilyError extends Error {
	constructor(model: string) {
		super(
			`build_review needs a builder whose model family is known (anthropic/openai/google) to enforce cross-family review; "${model}" is unknown. Use an explicit provider/model such as cpro/claude-opus-5-5.`,
		);
		this.name = "UnknownBuilderFamilyError";
	}
}

export function providerPrefix(model: string): string {
	const cli = parseCliModel(model);
	if (cli) return `cli:${cli.backend}`;
	const i = model.indexOf("/");
	return i >= 0 ? model.slice(0, i).toLowerCase() : "";
}

function swapCandidates(lens: LensSpec): string[] {
	return SECURITY_LENS_RE.test(lens.name)
		? [DEFAULT_SECURITY_MODEL, ANTHROPIC_FALLBACK_MODEL, DEFAULT_CORRECTNESS_MODEL]
		: [DEFAULT_CORRECTNESS_MODEL, ANTHROPIC_FALLBACK_MODEL, DEFAULT_SECURITY_MODEL];
}

/**
 * Resolve lenses and, in build_review, enforce `reviewer.family !== builder.family`
 * (e.g. an openai builder auto-swaps the correctness lens to `cpro/claude-opus-5-5`).
 */
export function resolveLenses(mode: FactoryMode, builderModel: string, inputs?: Array<string | LensSpec>): LensSpec[] {
	const raw = inputs && inputs.length > 0 ? inputs.map(parseLens) : [{ name: "correctness", model: DEFAULT_CORRECTNESS_MODEL }];
	if (mode !== "build_review") return raw;
	const bf = providerFamily(builderModel);
	if (bf === "unknown") {
		// An unknown alias (e.g. `router/production`) may route to any family: independence is unprovable.
		throw new UnknownBuilderFamilyError(builderModel);
	}
	const bp = providerPrefix(builderModel);
	return raw.map((lens) => {
		const lf = providerFamily(lens.model);
		// Independence is only verified when both families are known, differ, and providers differ.
		const independent = lf !== "unknown" && lf !== bf && providerPrefix(lens.model) !== bp;
		if (independent) return lens;
		const replacement = swapCandidates(lens).find((m) => {
			const f = providerFamily(m);
			return f !== "unknown" && f !== bf && providerPrefix(m) !== bp;
		});
		return replacement ? { name: lens.name, model: replacement, swappedFrom: lens.model } : lens;
	});
}

// --- verdict parsing -----------------------------------------------------------------

const VERDICTS: Verdict[] = ["APPROVED_WITH_NOTES", "REQUEST_CHANGES", "APPROVED"];
const SEVERITIES: Severity[] = ["P0", "P1", "P2", "NIT"];

function normVerdict(v: unknown): Verdict | undefined {
	if (typeof v !== "string") return undefined;
	const s = v.trim().toUpperCase().replace(/[\s-]+/g, "_");
	return (VERDICTS as string[]).includes(s) ? (s as Verdict) : undefined;
}

function normSeverity(v: unknown): Severity | undefined {
	if (typeof v !== "string") return undefined;
	const s = v.trim().toUpperCase();
	return (SEVERITIES as string[]).includes(s) ? (s as Severity) : undefined;
}

type JsonVerdictResult = { kind: "none" } | { kind: "invalid"; detail: string } | { kind: "ok"; verdict: Verdict; findings: Finding[] };

function validateVerdictObject(obj: unknown): JsonVerdictResult {
	if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return { kind: "invalid", detail: "verdict block is not a JSON object" };
	const o = obj as Record<string, unknown>;
	const verdict = normVerdict(o.verdict);
	if (!verdict) return { kind: "invalid", detail: `missing/unknown verdict: ${JSON.stringify(o.verdict)}` };
	if (o.findings !== undefined && !Array.isArray(o.findings)) return { kind: "invalid", detail: "findings must be an array" };
	const findings: Finding[] = [];
	for (const f of (o.findings as unknown[] | undefined) ?? []) {
		if (typeof f !== "object" || f === null || Array.isArray(f)) return { kind: "invalid", detail: "finding is not an object" };
		const r = f as Record<string, unknown>;
		const severity = normSeverity(r.severity);
		if (!severity) return { kind: "invalid", detail: `unknown severity: ${JSON.stringify(r.severity)}` };
		const title = String(r.title ?? r.summary ?? r.message ?? "").trim() || "(untitled)";
		findings.push({
			severity,
			title,
			file: typeof r.file === "string" ? r.file : undefined,
			detail: typeof r.detail === "string" ? r.detail : typeof r.details === "string" ? r.details : undefined,
		});
	}
	return { kind: "ok", verdict, findings };
}

/**
 * Fenced JSON verdict. `none` = no candidate block; `invalid` = a candidate exists but the LAST one is
 * malformed or violates the schema (callers must fail closed and NOT fall back to prose).
 * Candidates: every ```json block, plus untagged ``` blocks whose body parses to an object with `verdict`.
 */
function tryJsonVerdict(text: string): JsonVerdictResult {
	const candidates: string[] = [];
	const lines = text.replace(/\r\n?/g, "\n").split("\n");
	let openTicks = 0;
	let openLang = "";
	let buf: string[] = [];
	for (const line of lines) {
		if (openTicks === 0) {
			const m = /^ {0,3}(`{3,})[ \t]*([A-Za-z0-9_-]*)(?:[ \t]+[^`]*)?$/.exec(line);
			if (m) {
				openTicks = m[1].length;
				openLang = m[2].toLowerCase();
				buf = [];
			}
		} else {
			const close = /^ {0,3}(`{3,})[ \t]*$/.exec(line);
			if (close && close[1].length >= openTicks) {
				const body = buf.join("\n");
				if (openLang === "json") {
					candidates.push(body);
				} else if (openLang === "") {
					try {
						const o = JSON.parse(body) as unknown;
						if (typeof o === "object" && o !== null && "verdict" in (o as object)) candidates.push(body);
					} catch {
						// ordinary code block
					}
				}
				openTicks = 0;
				openLang = "";
				buf = [];
			} else {
				buf.push(line);
			}
		}
	}
	if (openTicks > 0 && openLang === "json") {
		return { kind: "invalid", detail: "unterminated ```json block" };
	}
	if (candidates.length === 0) return { kind: "none" };
	let obj: unknown;
	try {
		obj = JSON.parse(candidates[candidates.length - 1]);
	} catch (err) {
		return { kind: "invalid", detail: `malformed JSON verdict block: ${(err as Error).message}` };
	}
	return validateVerdictObject(obj);
}

function tryTextVerdict(text: string): { verdict: Verdict; findings: Finding[] } | undefined {
	// The LAST `Verdict:` line decides, and its value must be exactly one verdict token
	// (so "NOT APPROVED", "APPROVED?", or an echoed "A | B | C" all fail closed).
	const lines = [...text.matchAll(/^[\s>*_#-]*verdict[*_]*\s*:\s*(.*)$/gim)];
	if (lines.length === 0) return undefined;
	const exact = /^[`*_\s]*(APPROVED_WITH_NOTES|REQUEST_CHANGES|APPROVED)[`*_.\s]*$/.exec(lines[lines.length - 1][1].trim());
	if (!exact) return undefined;
	const verdict = exact[1] as Verdict;
	const findings: Finding[] = [];
	for (const m of text.matchAll(/\[(P0|P1|P2|NIT)\]\s*(.+)/gi)) {
		const line = m[2].trim();
		const fm = /^`?([\w./-]+\.\w+(?::\d+)?)`?\s*[—:-]\s*(.+)$/.exec(line);
		findings.push({ severity: m[1].toUpperCase() as Severity, title: fm ? fm[2] : line, file: fm ? fm[1] : undefined });
	}
	return { verdict, findings };
}

export function isBlocking(f: Finding): boolean {
	return f.severity === "P0" || f.severity === "P1";
}

/**
 * Parse a reviewer's output. Deterministic override: only P0/P1 block. REQUEST_CHANGES with no P0/P1
 * becomes APPROVED_WITH_NOTES; an APPROVED verdict carrying P0/P1 becomes REQUEST_CHANGES.
 */
export function parseReviewerVerdict(text: string): ParsedVerdict {
	const json = tryJsonVerdict(text);
	// A present-but-invalid JSON verdict fails closed; never fall back to (possibly quoted) prose.
	if (json.kind === "invalid") return { ok: false, reason: "parse_error", detail: json.detail };
	const parsed = json.kind === "ok" ? json : tryTextVerdict(text);
	if (!parsed) return { ok: false, reason: "parse_error", detail: "no explicit structured verdict found" };
	const blocking = parsed.findings.some(isBlocking);
	let verdict: Verdict;
	if (blocking) verdict = "REQUEST_CHANGES";
	else if (parsed.verdict === "REQUEST_CHANGES" || parsed.findings.length > 0) verdict = "APPROVED_WITH_NOTES";
	else verdict = parsed.verdict;
	const overridden = (parsed.verdict === "REQUEST_CHANGES") !== (verdict === "REQUEST_CHANGES");
	return { ok: true, verdict, rawVerdict: parsed.verdict, findings: parsed.findings, overridden };
}

// --- prompts ---------------------------------------------------------------------------

const VERDICT_FORMAT = `## Output format (mandatory)
End your reply with exactly one fenced JSON block:
\`\`\`json
{"verdict": "APPROVED" | "APPROVED_WITH_NOTES" | "REQUEST_CHANGES",
 "findings": [{"severity": "P0" | "P1" | "P2" | "NIT", "title": "...", "file": "path:line", "detail": "..."}]}
\`\`\`
Severity rubric: P0 = broken/unsafe/data loss; P1 = contract or correctness violation that must be fixed before merge;
P2 = should fix, non-blocking; NIT = style. Only P0/P1 block. Do not inflate severities.`;

function frame(packet: RunPacket): string {
	return `## Task (verbatim from the user)
${packet.verbatimPrompt}

## Context card (verbatim)
${packet.contextCard || "(none)"}`;
}

export function builderPrompt(packet: RunPacket): string {
	return `You are the BUILDER in a pi-factory build⇄review loop.

${frame(packet)}

## Rules
- Owns (you may only create/modify these paths): ${packet.owns.length ? packet.owns.join(", ") : "(unrestricted)"}
- Mechanical check that must exit 0: ${packet.checkCommand ? `\`${packet.checkCommand}\`` : "(none)"}
- Use the native read/edit/write tools. Do not weaken tests or skip requirements.
- If you run mutation checks, mutate only in /tmp copies or guard restoration with \`trap '...' EXIT\` and wrap every test command in \`timeout 30\`.
- Finish with a short report: what changed, how you verified it.`;
}

export function reviewerPrompt(packet: RunPacket, lens: LensSpec, round: number, scope: string, ledger: Finding[]): string {
	const header = `You are a READ-ONLY reviewer (lens: ${lens.name}) in a pi-factory review team, round ${round}.
You must not modify any file; the working tree is digest-guarded and any write fails the run.`;
	const ledgerText = ledger.length
		? ledger.map((f) => `- [${f.severity}] ${f.file ? `${f.file} — ` : ""}${f.title}${f.lens ? ` (lens ${f.lens})` : ""}`).join("\n")
		: "(none)";
	const scopeBlock =
		round <= 1
			? `## Review scope
${scope}`
			: `## Delta-only re-review (round ${round})
Review ONLY the delta below and whether each open P0/P1 ledger item is resolved. Do not re-audit unchanged code
or raise new issues outside the delta unless they are P0.

### Open P0/P1 ledger
${ledgerText}

### Delta
${scope}`;
	return `${header}

${frame(packet)}

## Lens focus
${lensFocus(lens.name)}

${scopeBlock}

${VERDICT_FORMAT}`;
}

function lensFocus(name: string): string {
	if (SECURITY_LENS_RE.test(name)) return "Security, secret boundaries, sandboxing, subprocess/IO safety, runtime UX hazards.";
	return "Correctness against the task and contract, state-machine logic, edge cases, and test honesty (tests prove the claims).";
}

export function repairPrompt(packet: RunPacket, round: number, findings: Finding[], gate?: GateResult): string {
	const items = findings.map((f) => `- [${f.severity}] ${f.file ? `${f.file} — ` : ""}${f.title}${f.detail ? `\n  ${f.detail}` : ""}${f.lens ? ` (lens ${f.lens})` : ""}`);
	const gateText = gate && !gate.ok ? `\n## Mechanical gate failure (exit ${gate.exitCode ?? "?"})\n\`\`\`\n${gate.tail ?? ""}\n\`\`\`\n` : "";
	return `REPAIR ROUND ${round}. Reviewers/gate reported blocking issues in your work.

${frame(packet)}
${gateText}
## Blocking findings (repros are EXAMPLES of a class, not the full list)
${items.join("\n") || "(see gate failure above)"}

## Instructions
- Identify the underlying INVARIANT or BUG CLASS behind each finding and fix the class everywhere it applies,
  not just the quoted repro.
- Add or strengthen tests that would have caught the class, and prove the fix by running them.
- If you run mutation checks, mutate only in /tmp copies or guard restoration with \`trap '...' EXIT\` and wrap every test command in \`timeout 30\`.
- Stay within Owns: ${packet.owns.length ? packet.owns.join(", ") : "(unrestricted)"}.
- Check that must exit 0: ${packet.checkCommand ? `\`${packet.checkCommand}\`` : "(none)"}.
- Finish with: the invariant you restored, what you changed, and the test evidence.`;
}

// --- engine ----------------------------------------------------------------------------

export interface FactoryRunInput {
	mode: FactoryMode;
	task: string;
	contextCard?: string;
	cwd: string;
	owns?: string[];
	checkCommand?: string;
	builderModel?: string;
	lenses?: Array<string | LensSpec>;
	maxRepairs?: number;
	runId?: string;
	/**
	 * Run the `<1s` JIT structural recon seat before build/review and use its card as `packet.contextCard`.
	 * Default: `true` when `contextCard` is empty/omitted; `false` when a card is supplied or `autoRecon === false`.
	 */
	autoRecon?: boolean;
	/**
	 * review_only: commit to diff the review scope from (default HEAD). Set by the launcher to the exact HEAD~1
	 * commit it showed on a clean tree, so reviewers see precisely the comparison the user confirmed.
	 */
	reviewBase?: string;
	reviewTarget?: string;
	/** build_review execution isolation: scratch `git worktree` (default when cwd is a git repo with a commit) or `"inplace"`. */
	isolation?: IsolationMode;
	/** build_review: explicit thinking effort for the builder (default `"medium"`). */
	builderThinking?: ThinkingLevel;
	/** build_review: optional persisted `builderSessionFile` to resume/extend a paused builder session. */
	resumeSessionFile?: string;
	/** build_review: optional preserved `worktreePath` from an earlier paused run so prior edits/commits survive resume. */
	resumeWorktreePath?: string;
	/** council: custom cross-family seats ("role=provider/model"). Default: architect + systems + adversary. */
	councilSeats?: Array<string | LensSpec>;
	/** council: Stage-1 unanchored first pass (omits contextCard in proposals, supplies it in blind critique). */
	unanchored?: boolean;
	/** council: append Minimalist Challenger seat (`cpro/claude-sonnet-5-5`). */
	challenger?: boolean;
	/** council: launch ephemeral loopback ShowMe HTML comparator on synthesis. */
	showMe?: boolean;
}

export const RECON_SEAT_ID = "recon";
export const RECON_SEAT_MODEL = "local/ast-outline";

/** Effective autoRecon decision for a run input (pure). */
export function shouldAutoRecon(input: Pick<FactoryRunInput, "contextCard" | "autoRecon">): boolean {
	if (input.autoRecon === false) return false;
	return !(input.contextCard ?? "").trim();
}

export interface FactoryEngineOptions {
	runner: AgentRunner;
	onState?: (state: FactoryState) => void;
	runsRoot?: string;
	timeouts?: { builderMs?: number; reviewerMs?: number; idleMs?: number; checkMs?: number };
	now?: () => number;
	showMeOptions?: ShowMeServerOptions;
	onShowMeServer?: (server: ShowMeServer) => void;
}

class Halt extends Error {
	readonly status: "needs_you" | "failed" | "aborted";
	readonly reason: NeedsYouReason | undefined;
	constructor(status: "needs_you" | "failed" | "aborted", reason: NeedsYouReason | undefined, message: string) {
		super(message);
		this.status = status;
		this.reason = reason;
	}
}

function shortModel(model: string): string {
	const cli = parseCliModel(model);
	if (cli) {
		if (!cli.model) return `cli:${cli.backend}`;
		return `cli:${cli.model.replace(/^claude-/, "").replace(/:.*$/, "")}`;
	}
	const id = model.includes("/") ? model.slice(model.indexOf("/") + 1) : model;
	return id.replace(/^claude-/, "").replace(/:.*$/, "");
}

export class FactoryEngine {
	readonly state: FactoryState;
	readonly packet: RunPacket;
	readonly store: RunStore;
	private readonly controller = new AbortController();
	private readonly now: () => number;
	private lastReviewedTree?: string;
	private approvedWithNotes = false;
	private readonly opts: FactoryEngineOptions;
	private readonly autoRecon: boolean;
	private readonly requestedIsolation?: IsolationMode;
	private readonly builderThinking: ThinkingLevel;
	private readonly resumeSessionFile?: string;
	private readonly resumeWorktreePath?: string;
	private scratchWt?: ScratchWorktree;
	private effectiveCheckCommand?: string;

	constructor(opts: FactoryEngineOptions, input: FactoryRunInput) {
		this.opts = opts;
		this.now = opts.now ?? Date.now;
		this.autoRecon = shouldAutoRecon(input);
		this.requestedIsolation = input.mode === "build_review" ? input.isolation : undefined;
		this.builderThinking = input.builderThinking ?? DEFAULT_BUILDER_THINKING;
		this.resumeSessionFile = input.mode === "build_review" && input.resumeSessionFile ? input.resumeSessionFile : undefined;
		this.resumeWorktreePath = input.mode === "build_review" && input.resumeWorktreePath ? input.resumeWorktreePath : undefined;
		const runId = input.runId ?? newRunId();
		const cwd = path.resolve(input.cwd);
		const builderModel = input.builderModel || DEFAULT_BUILDER_MODEL;
		const isCouncil = input.mode === "council";
		const councilSeats = isCouncil ? resolveCouncilSeats(input.councilSeats ?? input.lenses, input.challenger) : undefined;
		const lenses = isCouncil ? [] : resolveLenses(input.mode, builderModel, input.lenses);
		this.packet = {
			runId,
			mode: input.mode,
			verbatimPrompt: input.task,
			contextCard: input.contextCard ?? "",
			cwd,
			owns: input.owns ?? [],
			checkCommand: input.checkCommand || undefined,
			builderModel,
			lenses,
			maxRepairs: isCouncil ? 1 : Math.max(0, input.maxRepairs ?? DEFAULT_MAX_REPAIRS),
			createdAt: new Date(this.now()).toISOString(),
			reviewBase: input.mode === "review_only" && input.reviewBase ? input.reviewBase : undefined,
			reviewTarget: input.mode === "review_only" && input.reviewTarget ? input.reviewTarget : undefined,
			councilSeats,
			unanchored: isCouncil ? Boolean(input.unanchored) : undefined,
			challenger: isCouncil ? Boolean(input.challenger) : undefined,
			showMe: isCouncil ? Boolean(input.showMe) : undefined,
		};
		this.effectiveCheckCommand = this.packet.checkCommand;
		this.store = new RunStore(cwd, runId, opts.runsRoot);
		const seats: SeatState[] = [];
		const seat = (s: Omit<SeatState, "family" | "status" | "round" | "turn" | "activity" | "totalTokens" | "cost">): SeatState => ({
			...s,
			family: providerFamily(s.model),
			status: "pending",
			round: 0,
			turn: 0,
			activity: "queued",
			totalTokens: 0,
			cost: 0,
		});
		if (this.autoRecon) {
			seats.push(seat({ id: RECON_SEAT_ID, role: "recon", label: "JIT Recon", model: RECON_SEAT_MODEL, epistemic: "Recon · pending" }));
		}
		if (input.mode === "build_review") {
			seats.push(seat({ id: "builder", role: "builder", label: "Builder", model: builderModel, epistemic: "Code · pending" }));
			seats.push(seat({ id: "gate", role: "gate", label: "Check", model: "mechanical", epistemic: "Check · pending" }));
		}
		if (councilSeats) {
			councilSeats.forEach((c, i) => seats.push(seat({ id: `council-${i}`, role: "council", label: c.name, lens: c.name, model: c.model, epistemic: "Council · pending" })));
		} else {
			lenses.forEach((l, i) => seats.push(seat({ id: `reviewer-${i}`, role: "reviewer", label: l.name, lens: l.name, model: l.model, epistemic: "Audit · pending" })));
		}
		this.state = {
			runId,
			repoSlug: this.store.slug,
			mode: input.mode,
			cwd,
			status: "running",
			phase: this.autoRecon ? "recon" : input.mode === "build_review" ? "build" : isCouncil ? "propose" : "review",
			round: 1,
			maxRepairs: this.packet.maxRepairs,
			startedAt: this.now(),
			seats,
			openFindings: [],
			notes: [],
			runDir: this.store.dir,
		};
	}

	get signal(): AbortSignal {
		return this.controller.signal;
	}

	abort(): void {
		this.controller.abort();
	}

	private emit(event?: string, data: Record<string, unknown> = {}): void {
		if (event) {
			try {
				this.store.appendEvent(event, data);
			} catch {
				// store failures must not break the run
			}
		}
		try {
			this.store.writeState(this.state);
		} catch {
			// ignore
		}
		try {
			this.opts.onState?.(this.state);
		} catch {
			// ignore listener errors
		}
	}

	private seat(id: string): SeatState {
		const s = this.state.seats.find((x) => x.id === id);
		if (!s) throw new Error(`unknown seat ${id}`);
		return s;
	}

	private checkAbort(): void {
		if (this.controller.signal.aborted) throw new Halt("aborted", undefined, "run aborted");
	}

	private telemetryInto(seat: SeatState): (t: RunnerTelemetry) => void {
		const base = { tokens: seat.totalTokens, cost: seat.cost };
		return (t) => {
			seat.turn = t.turn;
			seat.activity = t.activity;
			seat.toolName = t.toolName;
			seat.totalTokens = base.tokens + t.totalTokens;
			seat.cost = base.cost + t.cost;
			if (t.sessionFile) seat.sessionFile = t.sessionFile;
			this.emit();
		};
	}

	private classifyRunner(seat: SeatState, r: RunnerResult): void {
		if (r.status === "ok") return;
		seat.status = r.status === "aborted" ? "failed" : "needs_you";
		seat.endedAt = this.now();
		if (r.status === "aborted") throw new Halt("aborted", undefined, "run aborted");
		if (r.status === "quota_paused") {
			seat.activity = "quota/auth paused";
			seat.epistemic = "Paused · quota";
			throw new Halt("needs_you", "quota_paused", `${seat.label} (${seat.model}) paused on quota/auth: ${r.error ?? ""}${r.sessionFile ? ` · resume session ${r.sessionFile}` : ""}`);
		}
		seat.activity = r.status;
		throw new Halt("needs_you", "runner_error", `${seat.label} (${seat.model}) ${r.status}: ${r.error ?? ""}${r.stderrTail ? `\nstderr tail:\n${r.stderrTail.slice(-1200)}` : ""}`);
	}

	private execCwd(): string {
		return this.scratchWt ? this.scratchWt.wtCwd : this.packet.cwd;
	}

	private async prepareBuildIsolation(): Promise<void> {
		if (this.packet.mode !== "build_review") return;
		if (this.resumeWorktreePath) {
			try {
				const wt = await reattachScratchWorktree(this.resumeWorktreePath, this.packet.cwd);
				this.scratchWt = wt;
				this.packet.isolation = "worktree";
				this.state.isolation = "worktree";
				this.state.worktreePath = wt.wtRoot;
				this.state.worktreeBranch = wt.branch;
				this.effectiveCheckCommand = rewriteCheckCommandForWorktree(this.packet.checkCommand, wt.repoRoot, wt.wtRoot);
				try {
					this.store.writePacket(this.packet);
				} catch {
					// ignore
				}
				this.emit("worktree_reattached", { wtRoot: wt.wtRoot, wtCwd: wt.wtCwd, branch: wt.branch, baseHead: wt.baseHead });
				return;
			} catch (err) {
				if (err instanceof WorktreeUnavailableError) throw new Halt("needs_you", "worktree_unavailable", err.message);
				throw err;
			}
		}
		if (this.requestedIsolation === "inplace") {
			const top = await probeWorktreeSupport(this.packet.cwd);
			if (!top.ok && (top.reason === "not_git" || top.reason === "sparse")) {
				throw new Halt("needs_you", "worktree_unavailable", top.detail);
			}
			this.packet.isolation = "inplace";
			this.state.isolation = "inplace";
			return;
		}
		const probe = await probeWorktreeSupport(this.packet.cwd);
		if (!probe.ok) {
			if (this.requestedIsolation === "worktree" || probe.reason === "sparse" || probe.reason === "not_git") {
				throw new Halt("needs_you", "worktree_unavailable", probe.detail);
			}
			// Omitted isolation on an unborn git repo (git init without commits yet): fall back cleanly to inplace.
			this.packet.isolation = "inplace";
			this.state.isolation = "inplace";
			this.emit("worktree_fallback", { reason: probe.reason, detail: probe.detail });
			return;
		}
		try {
			const wt = await createScratchWorktree({
				cwd: this.packet.cwd,
				runDir: this.store.dir,
				runId: this.packet.runId,
				laneId: "build",
				tmpDir: this.store.path("tmp"),
			});
			this.scratchWt = wt;
			this.packet.isolation = "worktree";
			this.state.isolation = "worktree";
			this.state.worktreePath = wt.wtRoot;
			this.state.worktreeBranch = wt.branch;
			this.effectiveCheckCommand = rewriteCheckCommandForWorktree(this.packet.checkCommand, wt.repoRoot, wt.wtRoot);
			try {
				this.store.writePacket(this.packet);
			} catch {
				// ignore
			}
			this.emit("worktree_created", { wtRoot: wt.wtRoot, wtCwd: wt.wtCwd, branch: wt.branch, baseHead: wt.baseHead });
		} catch (err) {
			if (err instanceof WorktreeUnavailableError) throw new Halt("needs_you", "worktree_unavailable", err.message);
			throw err;
		}
	}

	async run(): Promise<FactoryResult> {
		try {
			this.store.writePacket(this.packet);
		} catch {
			// ignore
		}
		this.emit("run_start", { mode: this.packet.mode, lenses: this.packet.lenses, builderModel: this.packet.builderModel, autoRecon: this.autoRecon, requestedIsolation: this.requestedIsolation });
		try {
			await this.prepareBuildIsolation();
			if (this.autoRecon) await this.runRecon();
			if (this.packet.mode === "review_only") await this.runReviewOnly();
			else if (this.packet.mode === "council") await this.runCouncil();
			else await this.runBuildReview();
		} catch (err) {
			if (err instanceof Halt) {
				this.state.status = err.status;
				this.state.needsYouReason = err.reason;
				this.state.message = err.message;
			} else {
				this.state.status = "failed";
				this.state.needsYouReason = "runner_error";
				this.state.message = (err as Error)?.stack ?? String(err);
			}
		}
		if (this.controller.signal.aborted && this.state.status === "running") this.state.status = "aborted";
		if (this.scratchWt) {
			const wt = this.scratchWt;
			const shouldRemove =
				this.state.status === "aborted" ||
				(!this.state.builderSessionFile && (await worktreeUnchanged(wt, this.store.path("tmp"))));
			if (shouldRemove) {
				await removeScratchWorktree(wt);
				this.scratchWt = undefined;
				this.state.worktreePath = undefined;
				this.state.worktreeBranch = undefined;
				this.emit("worktree_removed", { reason: this.state.status });
			} else {
				this.emit("worktree_preserved", { wtRoot: wt.wtRoot, branch: wt.branch, status: this.state.status });
			}
		}
		this.state.phase = "done";
		this.state.endedAt = this.now();
		for (const s of this.state.seats) {
			if (s.status === "working" || s.status === "pending") {
				s.status = this.state.status === "verified" ? "done" : "failed";
				s.endedAt ??= this.now();
			}
		}
		const result = this.result();
		this.emit("run_end", { status: result.status, verdict: result.verdict, reason: result.needsYouReason, rounds: result.rounds, isolation: result.isolation, worktreePath: result.worktreePath });
		return result;
	}

	private result(): FactoryResult {
		const s = this.state;
		return {
			runId: s.runId,
			status: s.status,
			verdict: s.verdict,
			needsYouReason: s.needsYouReason,
			rounds: s.round,
			openFindings: s.openFindings,
			notes: s.notes,
			summary: summarizeState(s),
			runDir: s.runDir,
			builderSessionFile: s.builderSessionFile,
			message: s.message,
			isolation: s.isolation,
			worktreePath: s.worktreePath,
			worktreeBranch: s.worktreeBranch,
			council: s.council,
			showMeUrl: s.showMeUrl,
		};
	}

	/** JIT structural recon seat: populates `packet.contextCard` and re-writes `packet.json`. Never fails the run. */
	private async runRecon(): Promise<void> {
		const s = this.seat(RECON_SEAT_ID);
		s.status = "working";
		s.round = 1;
		s.startedAt = this.now();
		s.activity = "git status + structural outline";
		s.epistemic = "Recon · running";
		this.state.phase = "recon";
		this.emit("recon_start");
		try {
			const r = await runStructuralRecon({ cwd: this.execCwd() });
			this.packet.contextCard = r.contextCard;
			// The card advertises HEAD~1..HEAD on a clean tree: review exactly that comparison.
			if (this.packet.mode === "review_only" && !this.packet.reviewBase && r.recentBase) this.packet.reviewBase = r.recentBase;
			s.activity = `${r.files.length} file(s) · ${r.signatures.length} signature(s) · ${r.durationMs}ms`;
			s.epistemic = "Recon · verified";
			this.emit("recon_end", { files: r.files, signatures: r.signatures.length, dirty: r.dirtyPaths.length, durationMs: r.durationMs, skipped: r.skipped });
		} catch (err) {
			s.activity = `recon unavailable: ${(err as Error)?.message ?? String(err)}`;
			s.epistemic = "Recon · skipped";
			this.emit("recon_end", { error: s.activity });
		}
		s.status = "done";
		s.endedAt = this.now();
		this.state.phase = this.packet.mode === "build_review" ? "build" : this.packet.mode === "council" ? "propose" : "review";
		try {
			this.store.writePacket(this.packet);
		} catch {
			// ignore
		}
		this.emit();
		this.checkAbort();
	}

	/**
	 * Capture digest when `cwd` is inside a git repository. Walk ancestors for a `.git` marker first so
	 * git discovery refusals (e.g. `safe.directory` ownership errors) or `core.sparseCheckout=true` fail
	 * closed instead of silently disabling `DIRTY_MUTATION`.
	 */
	private async captureCouncilDigest(cwd: string): Promise<WorkingTreeDigest | undefined> {
		let cur = path.resolve(cwd);
		let hasGitMarker = false;
		for (;;) {
			if (fs.existsSync(path.join(cur, ".git"))) {
				hasGitMarker = true;
				break;
			}
			const parent = path.dirname(cur);
			if (parent === cur) break;
			cur = parent;
		}
		if (!hasGitMarker) {
			try {
				await gitTopLevel(cwd);
			} catch {
				return undefined; // genuinely outside any git repository
			}
		}
		return await captureWorkingTreeDigest(cwd);
	}

	private async runCouncil(): Promise<void> {
		const cwd = this.execCwd();
		const specs = this.packet.councilSeats ?? [];
		const seats = this.state.seats.filter((s) => s.role === "council");

		// Stage 1: parallel independent proposals (read-only + digest-guarded).
		this.state.phase = "propose";
		this.state.round = 1;
		const beforePropose = await this.captureCouncilDigest(cwd);
		for (const s of seats) {
			s.status = "working";
			s.round = 1;
			s.startedAt = this.now();
			s.endedAt = undefined;
			s.activity = this.packet.unanchored ? "proposing (unanchored)" : "proposing";
			s.epistemic = "Propose · running";
		}
		this.emit("council_propose_start", { unanchored: Boolean(this.packet.unanchored), challenger: Boolean(this.packet.challenger), seats: specs.length });
		const propResults = await Promise.all(
			seats.map((s, i) =>
				this.opts.runner.run({
					cwd,
					prompt: councilProposalPrompt(this.packet, specs[i]!),
					model: s.model,
					readOnly: true,
					stderrLogPath: this.store.path(`${s.id}-propose.stderr.log`),
					timeoutMs: this.opts.timeouts?.reviewerMs,
					idleTimeoutMs: this.opts.timeouts?.idleMs,
					signal: this.controller.signal,
					onTelemetry: this.telemetryInto(s),
				}),
			),
		);
		if (beforePropose) {
			const guard1 = await verifyWorkingTreeUnchanged(cwd, beforePropose);
			if (!guard1.ok) {
				for (const s of seats) {
					s.status = "needs_you";
					s.epistemic = "Council · DIRTY_MUTATION";
					s.endedAt = this.now();
				}
				this.emit("dirty_mutation", { stage: "propose", changedPaths: guard1.changedPaths });
				throw new Halt("needs_you", "DIRTY_MUTATION", `DIRTY_MUTATION: read-only council proposal modified the working tree: ${guard1.changedPaths.join(", ")}`);
			}
		}
		this.checkAbort();
		const rawProposals: string[] = [];
		propResults.forEach((r, i) => {
			const s = seats[i]!;
			this.classifyRunner(s, r);
			if (!r.text.trim()) {
				s.status = "needs_you";
				s.epistemic = "Propose · empty";
				s.endedAt = this.now();
				throw new Halt("needs_you", "parse_error", `council seat ${s.label} (${s.model}) produced an empty proposal`);
			}
			rawProposals.push(r.text);
			s.activity = "proposal submitted";
			s.epistemic = "Propose · done";
		});
		try {
			writeFileAtomic(
				this.store.path("council-proposals.json"),
				`${JSON.stringify(
					seats.map((s, i) => ({ seatId: s.id, label: s.label, model: s.model, family: s.family, text: rawProposals[i] })),
					null,
					2,
				)}\n`,
			);
		} catch {
			// ignore
		}
		this.emit("council_propose_end", { count: rawProposals.length });

		// Stage 2: blind anonymized critique & ranking (read-only + digest-guarded).
		this.state.phase = "critique";
		this.state.round = 2;
		const anonymized: AnonymizedProposal[] = anonymizeProposals(this.packet.runId, seats, rawProposals);
		try {
			writeFileAtomic(
				this.store.path("council-anonymization.json"),
				`${JSON.stringify(
					anonymized.map((a) => ({ label: a.label, seatId: a.seatId, seatLabel: a.seatLabel, model: a.model, family: a.family })),
					null,
					2,
				)}\n`,
			);
		} catch {
			// ignore
		}
		const beforeCritique = await this.captureCouncilDigest(cwd);
		for (const s of seats) {
			s.status = "working";
			s.round = 2;
			s.turn = 0;
			s.activity = "blind critique & ranking";
			s.epistemic = "Critique · running";
		}
		this.emit("council_critique_start", { labels: anonymized.map((a) => a.label) });
		const critResults = await Promise.all(
			seats.map((s, i) =>
				this.opts.runner.run({
					cwd,
					prompt: councilCritiquePrompt(this.packet, specs[i]!, anonymized),
					model: s.model,
					readOnly: true,
					stderrLogPath: this.store.path(`${s.id}-critique.stderr.log`),
					timeoutMs: this.opts.timeouts?.reviewerMs,
					idleTimeoutMs: this.opts.timeouts?.idleMs,
					signal: this.controller.signal,
					onTelemetry: this.telemetryInto(s),
				}),
			),
		);
		if (beforeCritique) {
			const guard2 = await verifyWorkingTreeUnchanged(cwd, beforeCritique);
			if (!guard2.ok) {
				for (const s of seats) {
					s.status = "needs_you";
					s.epistemic = "Council · DIRTY_MUTATION";
					s.endedAt = this.now();
				}
				this.emit("dirty_mutation", { stage: "critique", changedPaths: guard2.changedPaths });
				throw new Halt("needs_you", "DIRTY_MUTATION", `DIRTY_MUTATION: read-only council critique modified the working tree: ${guard2.changedPaths.join(", ")}`);
			}
		}
		this.checkAbort();
		const expectedLabels = anonymized.map((a) => a.label);
		const validBallots: Array<{ seatLabel: string; model: string; ballot: CouncilBallot }> = [];
		let badSeat: { seat: SeatState; detail: string } | undefined;
		critResults.forEach((r, i) => {
			const s = seats[i]!;
			this.classifyRunner(s, r);
			try {
				this.store.appendEvent("council_ballot_output", { seat: s.id, label: s.label, model: s.model, text: r.text });
			} catch {
				// ignore
			}
			const parsed = parseCouncilBallot(r.text, expectedLabels);
			s.endedAt = this.now();
			if (!parsed.ok) {
				s.status = "needs_you";
				s.activity = "invalid ballot";
				s.epistemic = "Critique · parse error";
				badSeat ??= { seat: s, detail: parsed.detail };
				return;
			}
			s.status = "done";
			s.activity = `ranked ${parsed.ballot.ranking.join(">")}`;
			s.epistemic = parsed.ballot.clashes.length ? `Ranked · ${parsed.ballot.clashes.length} clash(es)` : "Ranked · clean";
			validBallots.push({ seatLabel: s.label, model: s.model, ballot: parsed.ballot });
		});
		this.emit("council_critique_end", { validBallots: validBallots.length });
		if (badSeat) {
			throw new Halt("needs_you", "parse_error", `council judge ${badSeat.seat.label} (${badSeat.seat.model}) produced an invalid ballot: ${badSeat.detail}`);
		}

		// Stage 3: deterministic clash-preserving Borda synthesis (+ optional ShowMe comparator).
		this.state.phase = "synthesize";
		const synthesis = synthesizeCouncil(anonymized, validBallots);
		this.state.council = synthesis;
		try {
			writeFileAtomic(this.store.path("council-synthesis.json"), `${JSON.stringify(synthesis, null, 2)}\n`);
			writeFileAtomic(this.store.path("council-report.md"), synthesis.reportMarkdown);
		} catch {
			// ignore
		}
		if (this.packet.showMe) {
			const rankByLabel = new Map(synthesis.rankings.map((r) => [r.label, r]));
			const server = await startShowMeServer(
				{
					runId: this.packet.runId,
					task: this.packet.verbatimPrompt,
					unanchored: this.packet.unanchored,
					challenger: this.packet.challenger,
					synthesis,
					proposals: anonymized.map((a) => {
						const rk = rankByLabel.get(a.label);
						return {
							label: a.label,
							seatId: a.seatId,
							seatLabel: a.seatLabel,
							model: a.model,
							family: a.family,
							text: a.rawText,
							bordaScore: rk?.bordaScore ?? 0,
							firstPlaceVotes: rk?.firstPlaceVotes ?? 0,
							rank: rk?.rank ?? 0,
							critiques: validBallots.map((b) => ({
								reviewerLabel: b.seatLabel,
								reviewerModel: b.model,
								critique: b.ballot.critiques[a.label] ?? "",
							})),
						};
					}),
				},
				{ preferredPort: 8765, ...this.opts.showMeOptions },
			);
			this.state.showMeUrl = server.url;
			this.opts.onShowMeServer?.(server);
			this.emit("council_showme_started", { url: server.url, port: server.port });
		}
		this.emit("council_synthesized", {
			winner: synthesis.winner ? `${synthesis.winner.label}:${synthesis.winner.seatLabel}` : null,
			tiedTop: synthesis.tiedTop,
			clashes: synthesis.clashes.length,
			traps: synthesis.traps.length,
		});

		if (synthesis.clashes.length > 0) {
			throw new Halt(
				"needs_you",
				"council_clashes",
				`${synthesis.clashes.length} open architectural clash(es) require your ruling: ${synthesis.clashes.map((c) => c.topic).join(" | ")}`,
			);
		}
		this.state.verdict = synthesis.traps.length > 0 ? "APPROVED_WITH_NOTES" : "APPROVED";
		this.state.status = "verified";
	}

	private async runReviewOnly(): Promise<void> {
		const { text: scope, tree } = await scopeDiff(this.packet.cwd, this.store.path("tmp"), this.packet.reviewBase, this.packet.reviewTarget);
		const outcome = await this.reviewWave(1, scope, [], tree);
		this.state.prevReviewedSha = this.lastReviewedTree;
		this.state.headSha = await gitHead(this.packet.cwd);
		this.settleVerdict(outcome);
		if (outcome.blocking.length > 0) throw new Halt("needs_you", "blocking_findings", `${outcome.blocking.length} blocking P0/P1 finding(s) (review_only: no repair loop)`);
	}

	private async runBuildReview(): Promise<void> {
		const cwd = this.execCwd();
		const tmpDir = this.store.path("tmp");
		// On a reattached preserved worktree, keep the ORIGINAL setup baseline so Owns and Round-1 review cover all prior + resumed edits.
		const baselineDigest = this.scratchWt ? this.scratchWt.scratchBaselineDigest : await captureWorkingTreeDigest(cwd);
		const baseHead = baselineDigest.head;
		const baseTree = this.scratchWt ? this.scratchWt.scratchBaseTree : await snapshotTree(cwd, tmpDir);
		this.emit("baseline", { head: baseHead, tree: baseTree, dirtyPaths: Object.keys(baselineDigest.entries).length, isolation: this.state.isolation, resumed: Boolean(this.resumeWorktreePath || this.resumeSessionFile) });

		// Build
		const builder = this.seat("builder");
		builder.status = "working";
		builder.round = 1;
		builder.startedAt = this.now();
		builder.epistemic = "Code · running";
		this.emit("build_start", { cwd });
		const br = await this.opts.runner.run({
			cwd,
			prompt: builderPrompt(this.packet),
			model: this.packet.builderModel,
			thinking: this.builderThinking,
			sessionFile: this.resumeSessionFile,
			stderrLogPath: this.store.path("builder.stderr.log"),
			timeoutMs: this.opts.timeouts?.builderMs,
			idleTimeoutMs: this.opts.timeouts?.idleMs,
			signal: this.controller.signal,
			onTelemetry: this.telemetryInto(builder),
		});
		if (br.sessionFile) {
			builder.sessionFile = br.sessionFile;
			this.state.builderSessionFile = br.sessionFile;
		}
		this.classifyRunner(builder, br);
		builder.status = "done";
		builder.endedAt = this.now();
		builder.activity = "reported";
		builder.epistemic = "Code · reported";
		this.emit("build_end", { sessionFile: br.sessionFile });
		this.checkAbort();

		let gate = await this.gate(baselineDigest, 1);
		let ledger: Finding[] = [];
		let prevReviewedTree: string | undefined;

		for (let round = 1; ; round++) {
			this.state.round = round;
			this.checkAbort();
			if (gate.ok) {
				// Round 1: baseline snapshot → current snapshot. Round 2+: the exact tree reviewed in round R-1
				// → current snapshot (covers commits, in-place edits, reverts to HEAD and deleted untracked files).
				const currTree = await snapshotTree(cwd, tmpDir);
				const from = prevReviewedTree ?? baseTree;
				const { diff, paths } = await treeDiff(cwd, from, currTree);
				const scope =
					prevReviewedTree === undefined
						? `Changed paths since baseline: ${paths.join(", ") || "(none)"}\n\n${diff}`
						: `Paths changed since the round ${round - 1} reviewed snapshot: ${paths.join(", ") || "(none)"}\n\n${diff}`;
				const outcome = await this.reviewWave(round, scope, ledger, currTree);
				prevReviewedTree = currTree;
				this.state.prevReviewedSha = currTree;
				this.state.headSha = await gitHead(cwd);
				ledger = outcome.blocking;
				if (ledger.length === 0) {
					this.checkAbort();
					if (this.scratchWt) {
						const wt = this.scratchWt;
						const integ = await integrateScratchWorktree(wt, currTree, { runId: this.packet.runId, tmpDir, signal: this.controller.signal });
						if (this.controller.signal.aborted) throw new Halt("aborted", undefined, "run aborted");
						if (!integ.ok) {
							this.emit("worktree_conflict", { reason: integ.reason, detail: integ.detail, paths: integ.paths });
							throw new Halt("needs_you", "worktree_conflict", `${integ.detail} (worktree preserved at ${wt.wtRoot})`);
						}
						await removeScratchWorktree(wt);
						this.scratchWt = undefined;
						this.state.worktreePath = undefined;
						this.state.worktreeBranch = undefined;
						this.state.headSha = await gitHead(this.packet.cwd);
						this.emit("worktree_integrated", { paths: integ.paths, headAdvanced: integ.headAdvanced, wtHead: integ.wtHead });
					}
					this.checkAbort();
					this.settleVerdict(outcome);
					return; // verified
				}
				this.settleVerdict(outcome);
			}
			// Blocking findings or a failed check → bounded repair.
			const repairsDone = round - 1;
			if (repairsDone >= this.packet.maxRepairs) {
				const reason: NeedsYouReason = gate.ok ? (this.packet.maxRepairs === 0 ? "blocking_findings" : "max_repairs") : "check_failed";
				throw new Halt(
					"needs_you",
					reason,
					gate.ok
						? `${ledger.length} P0/P1 finding(s) remain after ${repairsDone} repair round(s)`
						: `mechanical check failed (exit ${gate.exitCode ?? "?"}) after ${repairsDone} repair round(s)\n${gate.tail ?? ""}`,
				);
			}
			await this.repair(round + 1, ledger, gate);
			gate = await this.gate(baselineDigest, round + 1);
		}
	}

	private async gate(baseline: WorkingTreeDigest, round: number): Promise<GateResult> {
		const g = this.seat("gate");
		g.status = "working";
		g.round = round;
		g.startedAt = this.now();
		const cmd = this.effectiveCheckCommand;
		g.activity = cmd ? `$ ${this.packet.checkCommand ?? cmd}` : "owns check";
		g.epistemic = "Check · running";
		this.state.phase = "gate";
		this.emit("gate_start", { round });
		const res = await runMechanicalGate({
			cwd: this.execCwd(),
			checkCommand: cmd,
			owns: this.packet.owns,
			baselineDigest: baseline,
			logPath: this.store.path(`check-r${round}.log`),
			timeoutMs: this.opts.timeouts?.checkMs,
			signal: this.controller.signal,
		});
		g.endedAt = this.now();
		this.emit("gate_end", { round, ok: res.ok, reason: res.reason, exitCode: res.exitCode, changedPaths: res.changedPaths, violatingPaths: res.violatingPaths });
		this.checkAbort();
		if (res.ok) {
			g.status = "done";
			g.activity = `${res.changedPaths.length} path(s) changed · ${res.durationMs}ms`;
			g.epistemic = "Check · verified";
			return res;
		}
		if (res.reason === "owns_violation") {
			g.status = "needs_you";
			g.activity = "owns violation";
			g.epistemic = "Check · owns ✗";
			throw new Halt("needs_you", "owns_violation", `Owns violation: ${(res.violatingPaths ?? []).join(", ")}`);
		}
		g.status = "failed";
		g.activity = `exit ${res.exitCode ?? "?"}`;
		g.epistemic = "Check · failed";
		return res;
	}

	private async repair(round: number, ledger: Finding[], gate: GateResult): Promise<void> {
		const builder = this.seat("builder");
		const sessionFile = this.state.builderSessionFile;
		if (!sessionFile) throw new Halt("needs_you", "runner_error", "builder session file unknown; cannot resume the same builder for repair");
		this.state.round = round;
		this.state.phase = "repair";
		builder.status = "working";
		builder.round = round;
		builder.startedAt = this.now();
		builder.endedAt = undefined;
		builder.epistemic = "Code · repairing";
		this.emit("repair_start", { round, sessionFile, findings: ledger });
		const r = await this.opts.runner.run({
			cwd: this.execCwd(),
			prompt: repairPrompt(this.packet, round, ledger, gate),
			model: this.packet.builderModel,
			thinking: this.builderThinking,
			sessionFile,
			stderrLogPath: this.store.path("builder.stderr.log"),
			timeoutMs: this.opts.timeouts?.builderMs,
			idleTimeoutMs: this.opts.timeouts?.idleMs,
			signal: this.controller.signal,
			onTelemetry: this.telemetryInto(builder),
		});
		this.classifyRunner(builder, r);
		builder.status = "done";
		builder.endedAt = this.now();
		builder.activity = "repair reported";
		builder.epistemic = "Code · reported";
		this.emit("repair_end", { round });
	}

	private async reviewWave(round: number, scope: string, ledger: Finding[], reviewedTree?: string): Promise<{ verdicts: ParsedVerdict[]; blocking: Finding[]; notes: Finding[] }> {
		this.state.phase = "review";
		this.state.round = round;
		const cwd = this.execCwd();
		const before = await captureWorkingTreeDigest(cwd);
		this.lastReviewedTree = reviewedTree;
		const reviewers = this.state.seats.filter((s) => s.role === "reviewer");
		for (const s of reviewers) {
			s.status = "working";
			s.round = round;
			s.startedAt = this.now();
			s.endedAt = undefined;
			s.activity = "starting";
			s.epistemic = "Audit · running";
			s.verdict = undefined;
		}
		this.emit("review_start", { round, delta: round > 1 });
		const lenses = this.packet.lenses;
		const results = await Promise.all(
			reviewers.map((s, i) =>
				this.opts.runner.run({
					cwd,
					prompt: reviewerPrompt(this.packet, lenses[i], round, scope, ledger),
					model: s.model,
					readOnly: true,
					stderrLogPath: this.store.path(`${s.id}.stderr.log`),
					timeoutMs: this.opts.timeouts?.reviewerMs,
					idleTimeoutMs: this.opts.timeouts?.idleMs,
					signal: this.controller.signal,
					onTelemetry: this.telemetryInto(s),
				}),
			),
		);
		const guard = await verifyWorkingTreeUnchanged(cwd, before);
		if (!guard.ok) {
			for (const s of reviewers) {
				s.status = "needs_you";
				s.epistemic = "Audit · DIRTY_MUTATION";
				s.endedAt = this.now();
			}
			this.emit("dirty_mutation", { round, changedPaths: guard.changedPaths });
			throw new Halt("needs_you", "DIRTY_MUTATION", `DIRTY_MUTATION: read-only review wave modified the working tree: ${guard.changedPaths.join(", ")}`);
		}
		this.checkAbort();
		const verdicts: ParsedVerdict[] = [];
		const blocking: Finding[] = [];
		const notes: Finding[] = [];
		results.forEach((r, i) => {
			const s = reviewers[i];
			this.classifyRunner(s, r);
			try {
				this.store.appendEvent("reviewer_output", { round, seat: s.id, lens: s.lens, model: s.model, text: r.text });
			} catch {
				// ignore
			}
			const v = parseReviewerVerdict(r.text);
			verdicts.push(v);
			s.endedAt = this.now();
			if (!v.ok) {
				s.status = "needs_you";
				s.activity = "unparseable verdict";
				s.epistemic = "Audit · parse error";
				return;
			}
			s.verdict = v.verdict;
			s.status = "done";
			const b = v.findings.filter(isBlocking).map((f) => ({ ...f, lens: s.lens }));
			const n = v.findings.filter((f) => !isBlocking(f)).map((f) => ({ ...f, lens: s.lens }));
			blocking.push(...b);
			notes.push(...n);
			s.activity = v.overridden ? `${v.rawVerdict} → ${v.verdict}` : v.verdict;
			s.epistemic = b.length ? `Audit · ${b.length} P0/P1` : n.length ? `Audit · ${n.length} notes` : "Audit · clean";
		});
		this.emit("review_end", { round, verdicts: verdicts.map((v) => (v.ok ? v.verdict : "parse_error")) });
		const bad = verdicts.findIndex((v) => !v.ok);
		if (bad >= 0) {
			throw new Halt("needs_you", "parse_error", `reviewer ${reviewers[bad].label} (${reviewers[bad].model}) produced no parseable verdict — failing closed`);
		}
		return { verdicts, blocking, notes };
	}

	private settleVerdict(outcome: { verdicts: ParsedVerdict[]; blocking: Finding[]; notes: Finding[] }): void {
		this.state.openFindings = outcome.blocking;
		this.state.notes = [...this.state.notes.filter((n) => !outcome.notes.some((m) => m.title === n.title && m.lens === n.lens)), ...outcome.notes];
		if (outcome.blocking.length > 0) {
			this.state.verdict = "REQUEST_CHANGES";
			return;
		}
		if (outcome.verdicts.some((v) => v.ok && v.verdict === "APPROVED_WITH_NOTES")) this.approvedWithNotes = true;
		// Non-blocking notes (this or earlier rounds) or any explicit APPROVED_WITH_NOTES seat qualify the approval.
		this.state.verdict = this.state.notes.length > 0 || this.approvedWithNotes ? "APPROVED_WITH_NOTES" : "APPROVED";
		this.state.status = "verified";
	}
}

export function summarizeState(s: FactoryState): string {
	const head = `pi-factory ${s.mode} run ${s.runId}: ${s.status.toUpperCase()}${s.verdict ? ` · ${s.verdict}` : ""} · round ${s.round}/${s.maxRepairs + 1}`;
	const lines = [head];
	if (s.needsYouReason) lines.push(`Reason: ${s.needsYouReason}${s.message ? ` — ${s.message.split("\n")[0]}` : ""}`);
	for (const seat of s.seats) {
		lines.push(`- ${seat.label} [${seat.role === "gate" ? "gate" : seat.role === "recon" ? "recon" : shortModel(seat.model)}] ${seat.status} · ${seat.epistemic}${seat.verdict ? ` · ${seat.verdict}` : ""}`);
	}
	if (s.openFindings.length) {
		lines.push("Open P0/P1:");
		for (const f of s.openFindings) lines.push(`  [${f.severity}] ${f.file ? `${f.file} — ` : ""}${f.title}${f.lens ? ` (${f.lens})` : ""}`);
	}
	if (s.notes.length) {
		lines.push("Notes (non-blocking):");
		for (const f of s.notes.slice(0, 12)) lines.push(`  [${f.severity}] ${f.file ? `${f.file} — ` : ""}${f.title}${f.lens ? ` (${f.lens})` : ""}`);
	}
	if (s.council) {
		if (s.council.winner) {
			lines.push(`Council winner: Proposal ${s.council.winner.label} (${s.council.winner.seatLabel} · ${shortModel(s.council.winner.model)}, ${s.council.winner.bordaScore} Borda pts)`);
		}
		if (s.council.clashes.length) {
			lines.push("Open architectural clashes:");
			for (const c of s.council.clashes) lines.push(`  [CLASH] ${c.topic}`);
		}
		if (s.council.traps.length) {
			lines.push("Traps caught:");
			for (const t of s.council.traps.slice(0, 8)) lines.push(`  [TRAP] ${t.text} (${t.reportedBy.join(", ")})`);
		}
	}
	if (s.showMeUrl) lines.push(`ShowMe comparator: ${s.showMeUrl}`);
	if (s.builderSessionFile) lines.push(`Builder session: ${s.builderSessionFile}`);
	if (s.worktreePath) lines.push(`Preserved worktree: ${s.worktreePath}${s.worktreeBranch ? ` (branch ${s.worktreeBranch})` : ""}`);
	if (s.runDir) lines.push(`Run dir: ${s.runDir}`);
	return lines.join("\n");
}

export { shortModel };
