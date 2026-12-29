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
	git,
	gitHead,
	gitTopLevel,
	ownsViolations,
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
import {
	LaneConfigError,
	type LaneDelta,
	type LaneValidation,
	applyEntriesToTree,
	commitStagingTree,
	findDeltaCollision,
	laneTreeDelta,
	materializeDeltas,
	normalizeLanes,
	unionOwns,
	validateDisjointLanes,
} from "./lanes.ts";
import { runStructuralRecon } from "./recon.ts";
import { syncRepoTracker } from "./tracker.ts";
import { parseCliModel } from "./runners/external-cli.ts";
import { appendSeatMetric } from "./runners/metrics.ts";
import { DEFAULT_BUILDER_THINKING } from "./runners/pi-rpc.ts";
import { RunnerRegistry } from "./runners/registry.ts";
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
	LaneSpec,
	LaneState,
	LensSpec,
	ModelMetricEvent,
	NeedsYouReason,
	ParsedVerdict,
	RunOptions,
	RunPacket,
	RunnerResult,
	RunnerStatus,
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
	diffWorkingTreeDigests,
	integrateScratchWorktree,
	probeWorktreeSupport,
	reattachScratchWorktree,
	removeScratchWorktree,
	rewriteCheckCommandForWorktree,
	recordFactoryLiveWrites,
	treesMatchModuloPrefixes,
	worktreeHead,
	worktreeUnchanged,
} from "./worktree.ts";

// --- model routing -----------------------------------------------------------------

export const DEFAULT_BUILDER_MODEL = "cpro/claude-opus-5-6";
export const DEFAULT_CORRECTNESS_MODEL = "openai-codex/gpt-6.2-sol";
export const DEFAULT_SECURITY_MODEL = "google-ai-ultra/gemini-4-neon";
export const ANTHROPIC_FALLBACK_MODEL = "cpro/claude-opus-5-6";
export const DEFAULT_MAX_REPAIRS = 2;

const SECURITY_LENS_RE = /secur|secret|boundary|sandbox|runtime|ux/i;

export function providerFamily(model: string | undefined): Family {
	if (!model) return "unknown";
	const cli = parseCliModel(model);
	if (cli) {
		// Single-vendor CLIs first: only `agy` serves several families, so only its slug decides.
		if (cli.backend === "claude") return "anthropic";
		if (cli.backend === "codex") return "openai";
		const slug = (cli.model ?? "").toLowerCase();
		if (/claude|opus|sonnet|haiku/.test(slug)) return "anthropic";
		if (/(?:^|[-_/])(?:gpt|o\d)|codex/.test(slug)) return "openai";
		return "google";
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
			`build_review needs a builder whose model family is known (anthropic/openai/google) to enforce cross-family review; "${model}" is unknown. Use an explicit provider/model such as cpro/claude-opus-5-6.`,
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

export class CrossFamilyConflictError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CrossFamilyConflictError";
	}
}

export function independentProviders(a: string, b: string): boolean {
	const ca = parseCliModel(a);
	const cb = parseCliModel(b);
	if (ca && cb && ca.backend === cb.backend) {
		// Same multi-family CLI transport (e.g. agy) is independent iff BOTH seats pin explicit cross-family model slugs.
		const fa = providerFamily(a);
		const fb = providerFamily(b);
		return Boolean(ca.model && cb.model && fa !== "unknown" && fb !== "unknown" && fa !== fb);
	}
	return providerPrefix(a) !== providerPrefix(b);
}

/**
 * Resolve lenses and, in build_review, enforce `reviewer.family !== builder.family`
 * (e.g. an openai builder auto-swaps the correctness lens to `cpro/claude-opus-5-6`).
 * Fails closed (`CrossFamilyConflictError`) when no independent swap candidate exists.
 */
export function resolveLenses(
	mode: FactoryMode,
	builderModel: string,
	inputs?: Array<string | LensSpec>,
	swapPool?: readonly string[],
): LensSpec[] {
	const raw = inputs && inputs.length > 0 ? inputs.map(parseLens) : [{ name: "correctness", model: DEFAULT_CORRECTNESS_MODEL }];
	if (mode !== "build_review") return raw;
	const bf = providerFamily(builderModel);
	if (bf === "unknown") {
		// An unknown alias (e.g. `router/production`) may route to any family: independence is unprovable.
		throw new UnknownBuilderFamilyError(builderModel);
	}
	return raw.map((lens) => {
		const lf = providerFamily(lens.model);
		// Independence is only verified when both families are known, differ, and providers/pinned-CLI-families differ.
		const independent = lf !== "unknown" && lf !== bf && independentProviders(builderModel, lens.model);
		if (independent) return lens;
		const candidates = swapPool ?? swapCandidates(lens);
		const replacement = candidates.find((m) => {
			const f = providerFamily(m);
			return f !== "unknown" && f !== bf && independentProviders(builderModel, m);
		});
		if (!replacement) {
			throw new CrossFamilyConflictError(
				`build_review lens "${lens.name}" (${lens.model}) collides with builder "${builderModel}" (${bf}) and no independent cross-family swap candidate is available`,
			);
		}
		return { name: lens.name, model: replacement, swappedFrom: lens.model };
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
	/** council: append Minimalist Challenger seat (`cpro/claude-sonnet-5-6`). */
	challenger?: boolean;
	/** council: launch ephemeral loopback ShowMe HTML comparator on synthesis. */
	showMe?: boolean;
	/** parallel_lanes: 2..8 lanes with pairwise-disjoint Owns (validated at freeze time). */
	lanes?: LaneSpec[];
	/** Opt-in repo tracker directory (relative to the repo root): STATE.md + DECISIONS.md written after settlement. */
	trackDir?: string;
	/**
	 * parallel_lanes resume: lanes whose preserved scratch worktree (and optional builder session) from an earlier
	 * paused run are reattached. Other lanes start fresh; ALL lanes then pass the staging integration gate again.
	 */
	resumeLanes?: Record<string, { worktreePath: string; sessionFile?: string }>;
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
	/** Thinking effort for read-only reviewers and council seats (default `"medium"`). */
	reviewerThinking?: ThinkingLevel;
	onState?: (state: FactoryState) => void;
	runsRoot?: string;
	timeouts?: { builderMs?: number; reviewerMs?: number; idleMs?: number; checkMs?: number };
	now?: () => number;
	showMeOptions?: ShowMeServerOptions;
	onShowMeServer?: (server: ShowMeServer) => void;
	/** Override path for advisory seat metrics JSONL (tests). */
	metricsPath?: string;
	/** Record per-seat advisory metrics on settlement (default `false` when omitted so unit tests never write to `~/.pi/agent/`). */
	recordMetrics?: boolean;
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

/** Per-lane execution context (parallel_lanes). */
interface LaneCtx {
	spec: LaneSpec;
	state: LaneState;
	packet: RunPacket;
	lenses: LensSpec[];
	wt?: ScratchWorktree;
	/** True when `wt` was reattached from a prior paused run (must never be auto-deleted on non-verified runs). */
	reattached?: boolean;
	checkCommand?: string;
	builderSeat: string;
	gateSeat: string;
	/** parallel_lanes resume: continue this builder session in the reattached worktree. */
	resumeSessionFile?: string;
	reviewerSeats: string[];
}

export const STAGING_LANE_ID = "staging";
export const STAGING_SEAT_ID = "staging-gate";

/** The single live baseline of a parallel_lanes run: commit, symbolic branch ref, working-tree digest, and tree snapshot. */
export interface LiveRef {
	head: string;
	symRef: string;
	digest: WorkingTreeDigest;
	tree: string;
	ignorePrefixes: string[];
}

/**
 * Every lane (fresh or reattached) and the staging worktree must derive from ONE live baseline: same commit,
 * same symbolic branch ref, identical working-tree digest, AND identical working-tree snapshot (catching
 * `assume-unchanged` / `skip-worktree` live edits that `git status` digests do not report).
 */
export async function matchesLiveRef(ref: LiveRef, wt: ScratchWorktree, tmpDir: string): Promise<boolean> {
	if (wt.baseHead !== ref.head || (wt.baseSymbolicRef ?? "") !== ref.symRef) return false;
	const prefixes = [...new Set([...ref.ignorePrefixes, ...wt.ignorePrefixes])];
	if (diffWorkingTreeDigests(wt.liveBaselineDigest, ref.digest, prefixes).length !== 0) return false;
	return treesMatchModuloPrefixes(wt.repoRoot, ref.tree, wt.liveBaseTree, prefixes, tmpDir);
}

/** Two scratch worktrees share one live baseline (commit, branch ref, live digest, and live tree). */
export async function sameLiveBaseline(a: ScratchWorktree, b: ScratchWorktree, tmpDir: string): Promise<boolean> {
	return matchesLiveRef(
		{ head: a.baseHead, symRef: a.baseSymbolicRef ?? "", digest: a.liveBaselineDigest, tree: a.liveBaseTree, ignorePrefixes: a.ignorePrefixes },
		b,
		tmpDir,
	);
}

/** Lane builder prompt frame: the verbatim run task plus the verbatim lane task (Pattern 6). */
export function lanePrompt(topTask: string, lane: LaneSpec): string {
	return `${topTask}\n\n### Your lane: ${lane.id} (verbatim lane task; other lanes run concurrently in disjoint Owns)\n${lane.task}`;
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

/** Per-seat telemetry accumulator for post-settlement `ModelMetricEvent` recording. */
interface SeatMetricTrack {
	lastStatus?: RunnerStatus;
	parseError?: boolean;
	dirtyMutation?: boolean;
	quotaPaused?: boolean;
	durationMs: number;
	hasDuration?: boolean;
	gatePassedFirstRound?: boolean;
	repairRounds: number;
	verdict?: Verdict;
	blockingFindings?: number;
}

function inferRunnerIdForMetric(runner: AgentRunner, model: string): string {
	if (runner instanceof RunnerRegistry) {
		try {
			return runner.resolve(model).id;
		} catch {
			// fall through
		}
	}
	const cli = parseCliModel(model);
	if (cli) return `cli:${cli.backend}`;
	return "pi";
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
	private readonly laneValidation?: LaneValidation;
	private readonly laneCtxs: LaneCtx[] = [];
	private readonly trackDir?: string;
	private readonly resumeLanes: Record<string, { worktreePath: string; sessionFile?: string }>;
	private readonly seatMetrics = new Map<string, SeatMetricTrack>();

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
		const isLanes = input.mode === "parallel_lanes";
		const councilSeats = isCouncil ? resolveCouncilSeats(input.councilSeats ?? input.lenses, input.challenger) : undefined;
		const lenses = isCouncil ? [] : resolveLenses(input.mode, builderModel, input.lenses);
		let lanes: LaneSpec[] | undefined;
		if (isLanes) {
			const v = validateDisjointLanes(input.lanes);
			if (!v.ok && v.kind === "invalid") throw new LaneConfigError(v.message);
			this.laneValidation = v;
			lanes = v.ok ? v.lanes : v.lanes;
		}
		const trackDir = typeof input.trackDir === "string" && input.trackDir.trim() ? input.trackDir.trim() : undefined;
		this.trackDir = trackDir;
		const rl = Object.create(null) as Record<string, { worktreePath: string; sessionFile?: string }>;
		if (isLanes && input.resumeLanes) {
			for (const k of Object.keys(input.resumeLanes)) {
				const v = input.resumeLanes[k];
				if (v) rl[k] = v;
			}
		}
		this.resumeLanes = rl;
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
			lanes,
			trackDir,
		};
		if (lanes) this.packet.owns = unionOwns(lanes);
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
		const laneStates: LaneState[] = [];
		if (lanes) {
			for (const spec of lanes) {
				const lb = spec.builderModel || builderModel;
				const ll = resolveLenses("build_review", lb, spec.lenses && spec.lenses.length ? spec.lenses : input.lenses);
				const ls: LaneState = { id: spec.id, task: spec.task, owns: spec.owns, builderModel: lb, status: "pending", phase: "build", round: 0, openFindings: [], notes: [] };
				laneStates.push(ls);
				const prefix = `lane-${spec.id}`;
				seats.push(seat({ id: `${prefix}-builder`, role: "builder", label: `${spec.id} Builder`, model: lb, epistemic: "Code · pending", lane: spec.id }));
				seats.push(seat({ id: `${prefix}-gate`, role: "gate", label: `${spec.id} Check`, model: "mechanical", epistemic: "Check · pending", lane: spec.id }));
				const reviewerSeats = ll.map((l, i) => {
					const id = `${prefix}-reviewer-${i}`;
					seats.push(seat({ id, role: "reviewer", label: `${spec.id} ${l.name}`, lens: l.name, model: l.model, epistemic: "Audit · pending", lane: spec.id }));
					return id;
				});
				const lanePacket: RunPacket = {
					...this.packet,
					mode: "build_review",
					verbatimPrompt: lanePrompt(input.task, spec),
					owns: spec.owns,
					checkCommand: spec.checkCommand || this.packet.checkCommand,
					builderModel: lb,
					lenses: ll,
					lanes: undefined,
					trackDir: undefined,
				};
				this.laneCtxs.push({ spec, state: ls, packet: lanePacket, lenses: ll, builderSeat: `${prefix}-builder`, gateSeat: `${prefix}-gate`, reviewerSeats });
			}
			seats.push(seat({ id: STAGING_SEAT_ID, role: "gate", label: "Staging Gate", model: "mechanical", epistemic: "Staging · pending", lane: STAGING_LANE_ID }));
		} else if (councilSeats) {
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
			phase: this.autoRecon ? "recon" : input.mode === "build_review" || isLanes ? "build" : isCouncil ? "propose" : "review",
			round: 1,
			maxRepairs: this.packet.maxRepairs,
			startedAt: this.now(),
			seats,
			openFindings: [],
			notes: [],
			runDir: this.store.dir,
			laneStates: lanes ? laneStates : undefined,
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

	private trackSeat(seatId: string): SeatMetricTrack {
		let tr = this.seatMetrics.get(seatId);
		if (!tr) {
			tr = { durationMs: 0, repairRounds: 0 };
			this.seatMetrics.set(seatId, tr);
		}
		return tr;
	}

	private recordSeatRun(seatId: string, r: RunnerResult, elapsedMs: number): void {
		const tr = this.trackSeat(seatId);
		tr.lastStatus = r.status;
		if (r.status === "quota_paused") tr.quotaPaused = true;
		if (Number.isFinite(elapsedMs) && elapsedMs >= 0) {
			tr.durationMs += elapsedMs;
			tr.hasDuration = true;
		}
	}

	private recordSeatFailure(seatId: string, status: RunnerStatus, elapsedMs: number): void {
		const tr = this.trackSeat(seatId);
		tr.lastStatus = status;
		if (status === "quota_paused") tr.quotaPaused = true;
		if (Number.isFinite(elapsedMs) && elapsedMs >= 0) {
			tr.durationMs += elapsedMs;
			tr.hasDuration = true;
		}
	}

	/**
	 * Execute parallel seats and record each seat's own settlement duration and status as soon as
	 * THAT seat's promise settles (instead of waiting for `Promise.all`), while ensuring completed
	 * sibling seats still emit metrics if another sibling throws or rejects.
	 */
	private async runParallelSeats(
		tasks: Array<{ seat: SeatState; runOpts: RunOptions }>,
		signal?: AbortSignal,
	): Promise<RunnerResult[]> {
		const settled = await Promise.allSettled(
			tasks.map(async ({ seat, runOpts }) => {
				const seatStartedAt = this.now();
				try {
					const r = await this.opts.runner.run(runOpts);
					const seatDurationMs = Math.max(0, this.now() - seatStartedAt);
					this.recordSeatRun(seat.id, r, seatDurationMs);
					return r;
				} catch (err) {
					const seatDurationMs = Math.max(0, this.now() - seatStartedAt);
					const aborted = Boolean(signal?.aborted || this.controller.signal.aborted);
					this.recordSeatFailure(seat.id, aborted ? "aborted" : "error", seatDurationMs);
					seat.status = "failed";
					seat.endedAt = this.now();
					throw err;
				}
			}),
		);

		const results: RunnerResult[] = [];
		let firstError: unknown;
		let hasError = false;
		for (const item of settled) {
			if (item.status === "fulfilled") {
				results.push(item.value);
			} else if (!hasError) {
				hasError = true;
				firstError = item.reason;
			}
		}
		if (hasError) throw firstError;
		return results;
	}

	private shouldRecordMetrics(): boolean {
		if (this.opts.recordMetrics === false) return false;
		return this.opts.recordMetrics === true || typeof this.opts.metricsPath === "string";
	}

	private recordSettlementMetrics(): void {
		if (!this.shouldRecordMetrics()) return;
		const timestamp = new Date(this.now()).toISOString();
		const council = this.state.council;
		const councilCount = council?.rankings.length ?? 0;
		const bordaMax = councilCount > 1 ? councilCount * (councilCount - 1) : undefined;
		const rankBySeatId = new Map(council?.rankings.map((r) => [r.seatId, r]) ?? []);

		for (const seat of this.state.seats) {
			if (seat.role === "recon" || seat.role === "gate") continue;
			const tr = this.seatMetrics.get(seat.id);
			if (!tr && seat.startedAt === undefined) continue;
			const fallbackDuration =
				seat.startedAt !== undefined ? Math.max(0, (seat.endedAt ?? this.now()) - seat.startedAt) : 0;
			const durationMs = tr?.hasDuration ? tr.durationMs : fallbackDuration;
			const status: RunnerStatus =
				tr?.lastStatus ??
				(this.state.status === "aborted" ? "aborted" : seat.status === "done" ? "ok" : "error");

			const event: ModelMetricEvent = {
				timestamp,
				runId: this.state.runId,
				model: seat.model,
				runnerId: inferRunnerIdForMetric(this.opts.runner, seat.model),
				family: seat.family,
				role: seat.role,
				status,
				durationMs,
				turns: seat.turn,
				totalTokens: seat.totalTokens,
				cost: seat.cost,
			};

			if (tr?.parseError) event.parseError = true;
			if (tr?.dirtyMutation) event.dirtyMutation = true;
			if (tr?.quotaPaused || status === "quota_paused") event.quotaPaused = true;
			if (seat.role === "builder") {
				if (tr?.gatePassedFirstRound !== undefined) event.gatePassedFirstRound = tr.gatePassedFirstRound;
				event.repairRounds = tr?.repairRounds ?? 0;
			}
			if (seat.role === "reviewer") {
				if (tr?.verdict ?? seat.verdict) event.verdict = tr?.verdict ?? seat.verdict;
				if (tr?.blockingFindings !== undefined) event.blockingFindings = tr.blockingFindings;
			}
			if (seat.role === "council" && council) {
				const rk = rankBySeatId.get(seat.id);
				if (rk) {
					event.bordaPts = rk.bordaScore;
					if (bordaMax !== undefined) event.bordaMax = bordaMax;
					event.firstPlace = rk.rank === 1 && !council.tiedTop;
				}
			}

			try {
				appendSeatMetric(event, { metricsPath: this.opts.metricsPath });
			} catch {
				// metrics recording must never fail a run
			}
		}
	}

	private classifyRunner(seat: SeatState, r: RunnerResult): void {
		const tr = this.trackSeat(seat.id);
		tr.lastStatus = r.status;
		if (r.status === "quota_paused") tr.quotaPaused = true;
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
			// parallel_lanes: fail closed on an Owns overlap BEFORE any recon, worktree, or builder.
			if (this.laneValidation && !this.laneValidation.ok) {
				const v = this.laneValidation;
				this.emit("lane_owns_overlap", v.kind === "overlap" ? { ...v.overlap } : { message: v.message });
				throw new Halt("needs_you", "lane_owns_overlap", v.message);
			}
			await this.prepareBuildIsolation();
			if (this.autoRecon) await this.runRecon();
			if (this.packet.mode === "review_only") await this.runReviewOnly();
			else if (this.packet.mode === "council") await this.runCouncil();
			else if (this.packet.mode === "parallel_lanes") await this.runParallelLanes();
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
		// Opt-in tracker sync: strictly after terminal settlement (all digest guards / integration finished).
		if (this.trackDir) {
			try {
				const r = syncRepoTracker(this.packet.cwd, this.trackDir, this.packet, this.state);
				this.state.trackedFiles = r.written;
				// The factory's own tracker writes must not read as user drift when a preserved worktree is resumed.
				const preserved = [this.scratchWt?.wtRoot, this.state.worktreePath, ...(this.state.laneStates ?? []).map((l) => l.worktreePath)].filter(
					(x): x is string => typeof x === "string",
				);
				for (const wtRoot of new Set(preserved)) await recordFactoryLiveWrites(wtRoot, r.outputs ?? [], this.store.path("tmp"));
				this.emit("tracker_synced", { files: r.written, skipped: r.skipped });
			} catch (err) {
				this.emit("tracker_error", { error: (err as Error)?.message ?? String(err) });
			}
		}
		this.recordSettlementMetrics();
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
			laneStates: s.laneStates,
			trackedFiles: s.trackedFiles,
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
		this.state.phase = this.packet.mode === "build_review" || this.packet.mode === "parallel_lanes" ? "build" : this.packet.mode === "council" ? "propose" : "review";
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
		const propResults = await this.runParallelSeats(
			seats.map((s, i) => ({
				seat: s,
				runOpts: {
					cwd,
					prompt: councilProposalPrompt(this.packet, specs[i]!),
					model: s.model,
					readOnly: true,
					thinking: this.opts.reviewerThinking ?? "medium",
					stderrLogPath: this.store.path(`${s.id}-propose.stderr.log`),
					timeoutMs: this.opts.timeouts?.reviewerMs,
					idleTimeoutMs: this.opts.timeouts?.idleMs,
					signal: this.controller.signal,
					onTelemetry: this.telemetryInto(s),
				},
			})),
		);
		if (beforePropose) {
			const guard1 = await verifyWorkingTreeUnchanged(cwd, beforePropose);
			if (!guard1.ok) {
				for (const s of seats) {
					this.trackSeat(s.id).dirtyMutation = true;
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
				this.trackSeat(s.id).parseError = true;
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
		const critResults = await this.runParallelSeats(
			seats.map((s, i) => ({
				seat: s,
				runOpts: {
					cwd,
					prompt: councilCritiquePrompt(this.packet, specs[i]!, anonymized),
					model: s.model,
					readOnly: true,
					thinking: this.opts.reviewerThinking ?? "medium",
					stderrLogPath: this.store.path(`${s.id}-critique.stderr.log`),
					timeoutMs: this.opts.timeouts?.reviewerMs,
					idleTimeoutMs: this.opts.timeouts?.idleMs,
					signal: this.controller.signal,
					onTelemetry: this.telemetryInto(s),
				},
			})),
		);
		if (beforeCritique) {
			const guard2 = await verifyWorkingTreeUnchanged(cwd, beforeCritique);
			if (!guard2.ok) {
				for (const s of seats) {
					this.trackSeat(s.id).dirtyMutation = true;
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
				this.trackSeat(s.id).parseError = true;
				s.status = "needs_you";
				s.activity = "invalid ballot";
				s.epistemic = "Critique · parse error";
				badSeat ??= { seat: s, detail: parsed.detail };
				return;
			}
			s.status = "done";
			s.activity = `ranked ${parsed.ballot.ranking.join(">")}`;
			s.epistemic = parsed.ballot.clashes.length ? `Ranked · ${parsed.ballot.clashes.length} clash(es)` : "Ranked · clean";
			if (parsed.recoveredMetadata) {
				const { key } = parsed.recoveredMetadata;
				s.activity += ` (recovered ${key})`;
				s.epistemic += ` · recovered ${key}`;
				this.emit("council_ballot_metadata_recovered", { seat: s.id, label: s.label, model: s.model, key });
			}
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
		this.recordSeatRun(builder.id, br, builder.startedAt !== undefined ? Math.max(0, this.now() - builder.startedAt) : 0);
		this.classifyRunner(builder, br);
		builder.status = "done";
		builder.endedAt = this.now();
		builder.activity = "reported";
		builder.epistemic = "Code · reported";
		this.emit("build_end", { sessionFile: br.sessionFile });
		this.checkAbort();

		let gate = await this.gate(baselineDigest, 1);
		this.trackSeat(builder.id).gatePassedFirstRound = gate.ok;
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

	// --- parallel_lanes ----------------------------------------------------------------------

	private emitLane(ls: LaneState, event: string, data: Record<string, unknown> = {}): void {
		this.emit(event, { lane: ls.id, ...data });
	}

	private async runParallelLanes(): Promise<void> {
		const cwd = this.packet.cwd;
		const probe = await probeWorktreeSupport(cwd);
		if (!probe.ok) throw new Halt("needs_you", "worktree_unavailable", `parallel_lanes requires a git repository with a commit: ${probe.detail}`);
		this.packet.isolation = "worktree";
		this.state.isolation = "worktree";
		this.state.phase = "build";
		const laneAbort = new AbortController();
		const onTopAbort = () => laneAbort.abort();
		if (this.controller.signal.aborted) laneAbort.abort();
		this.controller.signal.addEventListener("abort", onTopAbort, { once: true });
		let staging: ScratchWorktree | undefined;
		let verified = false;
		const tmpDir = this.store.path("tmp");
		const runDirReal = (() => {
			try {
				return fs.realpathSync(this.store.dir);
			} catch {
				return path.resolve(this.store.dir);
			}
		})();
		const relRun = path.relative(probe.repoRoot, runDirReal);
		const runInside = relRun !== "" && relRun !== ".." && !relRun.startsWith(`..${path.sep}`) && !path.isAbsolute(relRun);
		const ignorePrefixes = runInside ? [relRun.split(path.sep).join("/")] : [];
		const [sym, liveDigest, liveTree] = await Promise.all([
			git(probe.repoRoot, ["symbolic-ref", "-q", "HEAD"]),
			captureWorkingTreeDigest(probe.repoRoot),
			snapshotTree(probe.repoRoot, tmpDir),
		]);
		const liveRef: LiveRef = {
			head: probe.baseHead,
			symRef: sym.code === 0 ? sym.stdout.trim() : "",
			digest: liveDigest,
			tree: liveTree,
			ignorePrefixes,
		};
		this.liveRef = liveRef;
		try {
			// 1. Sequential scratch setup from ONE shared live baseline (git worktree add is not lock-friendly in parallel).
			for (const lc of this.laneCtxs) {
				this.checkAbort();
				let wt: ScratchWorktree;
				const resume = Object.hasOwn(this.resumeLanes, lc.spec.id) ? this.resumeLanes[lc.spec.id] : undefined;
				try {
					if (resume) {
						wt = await reattachScratchWorktree(resume.worktreePath, cwd);
						if (wt.laneId !== `lane-${lc.spec.id}`) throw new WorktreeUnavailableError("setup", `preserved worktree ${wt.wtRoot} belongs to ${wt.laneId}, not lane-${lc.spec.id}`);
						lc.resumeSessionFile = resume.sessionFile;
						lc.reattached = true;
					} else {
						wt = await createScratchWorktree({ cwd, runDir: this.store.dir, runId: this.packet.runId, laneId: `lane-${lc.spec.id}`, tmpDir });
					}
				} catch (err) {
					if (err instanceof WorktreeUnavailableError) throw new Halt("needs_you", "worktree_unavailable", `lane ${lc.spec.id}: ${err.message}`);
					throw err;
				}
				lc.wt = wt;
				lc.checkCommand = rewriteCheckCommandForWorktree(lc.packet.checkCommand, wt.repoRoot, wt.wtRoot);
				lc.state.worktreePath = wt.wtRoot;
				lc.state.worktreeBranch = wt.branch;
				if (!(await matchesLiveRef(liveRef, wt, tmpDir))) {
					throw new Halt("needs_you", "worktree_conflict", `live checkout changed while lane worktrees were being created (lane ${lc.spec.id})`);
				}
				this.emitLane(lc.state, resume ? "lane_worktree_reattached" : "lane_worktree_created", { wtRoot: wt.wtRoot, branch: wt.branch, baseHead: wt.baseHead });
			}
			try {
				this.store.writePacket(this.packet);
			} catch {
				// ignore
			}

			// 2. Concurrent lanes; the first non-aborted halt cancels every sibling.
			await Promise.all(
				this.laneCtxs.map(async (lc) => {
					try {
						await this.runLane(lc, laneAbort.signal);
					} catch (err) {
						const ls = lc.state;
						const cancelledByUs = laneAbort.signal.aborted || this.controller.signal.aborted;
						if (err instanceof Halt && err.status === "aborted" && !cancelledByUs) {
							// The lane's runner aborted on its own (not via our cancellation): a lane failure, fail fast.
							ls.status = "needs_you";
							ls.needsYouReason = "runner_error";
							ls.message = `lane ${ls.id} runner aborted unexpectedly`;
						} else if (err instanceof Halt) {
							ls.status = err.status;
							ls.needsYouReason = err.reason;
							ls.message = err.message;
						} else {
							ls.status = "failed";
							ls.needsYouReason = "runner_error";
							ls.message = (err as Error)?.message ?? String(err);
						}
						ls.phase = "done";
						for (const s of this.state.seats) {
							if (s.lane === ls.id && (s.status === "working" || s.status === "pending")) {
								s.status = ls.status === "aborted" ? "failed" : "needs_you";
								s.endedAt ??= this.now();
							}
						}
						this.emitLane(ls, "lane_halted", { status: ls.status, reason: ls.needsYouReason, message: ls.message });
						// ANY lane halt (needs_you, failed, or an independent abort) cancels every sibling (fail-fast).
						if (!laneAbort.signal.aborted) {
							this.emitLane(ls, "lane_siblings_aborted");
							laneAbort.abort();
						}
					}
				}),
			);
			this.state.round = Math.max(1, ...this.laneCtxs.map((l) => l.state.round));
			this.checkAbort();
			const bad = this.laneCtxs.find((l) => l.state.status === "needs_you" || l.state.status === "failed");
			if (bad) {
				this.state.openFindings = this.laneCtxs.flatMap((l) => l.state.openFindings.map((f) => ({ ...f, lens: `${l.spec.id}/${f.lens ?? "?"}` })));
				throw new Halt(bad.state.status === "failed" ? "failed" : "needs_you", bad.state.needsYouReason, `lane ${bad.spec.id}: ${bad.state.message ?? bad.state.status}`);
			}
			if (this.laneCtxs.some((l) => l.state.status !== "verified")) throw new Halt("aborted", undefined, "run aborted");

			// 3. Staging integration worktree.
			staging = await this.runStaging();
			verified = true;
		} finally {
			this.controller.signal.removeEventListener("abort", onTopAbort);
			await this.finalizeLaneWorktrees(verified, staging);
		}
	}

	/** Remove lane/staging worktrees on success/abort/no-op; preserve paused or conflicted ones for inspection. */
	private async finalizeLaneWorktrees(verified: boolean, staging: ScratchWorktree | undefined): Promise<void> {
		const tmp = this.store.path("tmp");
		const topAborted = this.controller.signal.aborted;
		const preserved: string[] = [];
		for (const lc of this.laneCtxs) {
			const wt = lc.wt;
			if (!wt) continue;
			// A reattached worktree from a prior paused run holds pre-existing user/builder work and MUST NEVER be
			// auto-deleted on non-verified runs (live drift conflict, sibling setup failure, or sibling fast-fail abort).
			const resumable = (lc.state.status === "needs_you" || lc.state.status === "failed") && Boolean(lc.state.builderSessionFile || lc.state.needsYouReason === "quota_paused");
			const remove = lc.reattached
				? verified
				: verified || topAborted || lc.state.status === "aborted" || lc.state.status === "pending" || (!resumable && (await worktreeUnchanged(wt, tmp)));
			if (remove) {
				await removeScratchWorktree(wt);
				lc.wt = undefined;
				lc.state.worktreePath = undefined;
				lc.state.worktreeBranch = undefined;
				this.emitLane(lc.state, "lane_worktree_removed");
			} else {
				preserved.push(wt.wtRoot);
				this.emitLane(lc.state, "lane_worktree_preserved", { wtRoot: wt.wtRoot, branch: wt.branch });
			}
		}
		const st = this.stagingWt ?? staging;
		if (st) {
			const remove = verified || topAborted || (await worktreeUnchanged(st, tmp));
			if (remove) {
				await removeScratchWorktree(st);
				this.emit("staging_worktree_removed");
			} else {
				preserved.unshift(st.wtRoot);
				this.state.worktreeBranch = st.branch;
				this.emit("staging_worktree_preserved", { wtRoot: st.wtRoot, branch: st.branch });
			}
			this.stagingWt = undefined;
		}
		this.state.worktreePath = preserved[0];
		if (!preserved.length) this.state.worktreeBranch = undefined;
		this.emit();
	}

	private stagingWt?: ScratchWorktree;
	private liveRef?: LiveRef;

	private async runLane(lc: LaneCtx, signal: AbortSignal): Promise<void> {
		const ls = lc.state;
		const wt = lc.wt!;
		const cwd = wt.wtCwd;
		const tmpDir = this.store.path("tmp");
		const halt = () => {
			if (signal.aborted) throw new Halt("aborted", undefined, "lane aborted");
		};
		const baseline = wt.scratchBaselineDigest;
		const baseTree = wt.scratchBaseTree;
		ls.status = "running";
		ls.phase = "build";
		ls.round = 1;
		const builder = this.seat(lc.builderSeat);
		builder.status = "working";
		builder.round = 1;
		builder.startedAt = this.now();
		builder.epistemic = "Code · running";
		this.emitLane(ls, "lane_build_start", { cwd });
		const br = await this.opts.runner.run({
			cwd,
			prompt: builderPrompt(lc.packet),
			model: lc.packet.builderModel,
			thinking: this.builderThinking,
			sessionFile: lc.resumeSessionFile,
			stderrLogPath: this.store.path(`lane-${ls.id}-builder.stderr.log`),
			timeoutMs: this.opts.timeouts?.builderMs,
			idleTimeoutMs: this.opts.timeouts?.idleMs,
			signal,
			onTelemetry: this.telemetryInto(builder),
		});
		if (br.sessionFile) {
			builder.sessionFile = br.sessionFile;
			ls.builderSessionFile = br.sessionFile;
		}
		this.recordSeatRun(builder.id, br, builder.startedAt !== undefined ? Math.max(0, this.now() - builder.startedAt) : 0);
		this.classifyRunner(builder, br);
		builder.status = "done";
		builder.endedAt = this.now();
		builder.activity = "reported";
		builder.epistemic = "Code · reported";
		this.emitLane(ls, "lane_build_end", { sessionFile: br.sessionFile });
		halt();

		let gate = await this.laneGate(lc, baseline, 1, signal);
		this.trackSeat(builder.id).gatePassedFirstRound = gate.ok;
		let ledger: Finding[] = [];
		let prevTree: string | undefined;
		let withNotes = false;
		for (let round = 1; ; round++) {
			ls.round = round;
			halt();
			if (gate.ok) {
				const currTree = await snapshotTree(cwd, tmpDir);
				const { diff, paths } = await treeDiff(cwd, prevTree ?? baseTree, currTree);
				const scope =
					prevTree === undefined
						? `Lane ${ls.id} — changed paths since baseline: ${paths.join(", ") || "(none)"}\n\n${diff}`
						: `Lane ${ls.id} — paths changed since the round ${round - 1} reviewed snapshot: ${paths.join(", ") || "(none)"}\n\n${diff}`;
				const outcome = await this.laneReviewWave(lc, round, scope, ledger, signal);
				prevTree = currTree;
				ledger = outcome.blocking;
				ls.openFindings = outcome.blocking;
				ls.notes = [...ls.notes.filter((n) => !outcome.notes.some((m) => m.title === n.title && m.lens === n.lens)), ...outcome.notes];
				if (outcome.verdicts.some((v) => v.ok && v.verdict === "APPROVED_WITH_NOTES")) withNotes = true;
				if (ledger.length === 0) {
					halt();
					ls.verifiedTree = currTree;
					ls.changedPaths = (await laneTreeDelta(wt.repoRoot, baseTree, currTree)).map((e) => e.path);
					ls.verdict = ls.notes.length > 0 || withNotes ? "APPROVED_WITH_NOTES" : "APPROVED";
					ls.status = "verified";
					ls.phase = "done";
					this.emitLane(ls, "lane_verified", { verdict: ls.verdict, tree: currTree, changedPaths: ls.changedPaths });
					return;
				}
				ls.verdict = "REQUEST_CHANGES";
			}
			const repairsDone = round - 1;
			if (repairsDone >= lc.packet.maxRepairs) {
				const reason: NeedsYouReason = gate.ok ? (lc.packet.maxRepairs === 0 ? "blocking_findings" : "max_repairs") : "check_failed";
				throw new Halt(
					"needs_you",
					reason,
					gate.ok
						? `${ledger.length} P0/P1 finding(s) remain after ${repairsDone} repair round(s)`
						: `mechanical check failed (exit ${gate.exitCode ?? "?"}) after ${repairsDone} repair round(s)\n${gate.tail ?? ""}`,
				);
			}
			// Repair (same lane builder session).
			const sessionFile = ls.builderSessionFile;
			if (!sessionFile) throw new Halt("needs_you", "runner_error", "lane builder session file unknown; cannot resume the same builder for repair");
			ls.round = round + 1;
			ls.phase = "repair";
			builder.status = "working";
			builder.round = round + 1;
			builder.startedAt = this.now();
			builder.endedAt = undefined;
			builder.epistemic = "Code · repairing";
			this.emitLane(ls, "lane_repair_start", { round: round + 1, findings: ledger });
			const r = await this.opts.runner.run({
				cwd,
				prompt: repairPrompt(lc.packet, round + 1, ledger, gate),
				model: lc.packet.builderModel,
				thinking: this.builderThinking,
				sessionFile,
				stderrLogPath: this.store.path(`lane-${ls.id}-builder.stderr.log`),
				timeoutMs: this.opts.timeouts?.builderMs,
				idleTimeoutMs: this.opts.timeouts?.idleMs,
				signal,
				onTelemetry: this.telemetryInto(builder),
			});
			this.trackSeat(builder.id).repairRounds += 1;
			this.recordSeatRun(builder.id, r, builder.startedAt !== undefined ? Math.max(0, this.now() - builder.startedAt) : 0);
			this.classifyRunner(builder, r);
			builder.status = "done";
			builder.endedAt = this.now();
			builder.activity = "repair reported";
			builder.epistemic = "Code · reported";
			this.emitLane(ls, "lane_repair_end", { round: round + 1 });
			gate = await this.laneGate(lc, baseline, round + 1, signal);
		}
	}

	private async laneGate(lc: LaneCtx, baseline: WorkingTreeDigest, round: number, signal: AbortSignal): Promise<GateResult> {
		const ls = lc.state;
		const g = this.seat(lc.gateSeat);
		g.status = "working";
		g.round = round;
		g.startedAt = this.now();
		g.activity = lc.checkCommand ? `$ ${lc.packet.checkCommand ?? lc.checkCommand}` : "owns check";
		g.epistemic = "Check · running";
		ls.phase = "gate";
		this.emitLane(ls, "lane_gate_start", { round });
		const res = await runMechanicalGate({
			cwd: lc.wt!.wtCwd,
			checkCommand: lc.checkCommand,
			owns: lc.spec.owns,
			baselineDigest: baseline,
			logPath: this.store.path(`lane-${ls.id}-check-r${round}.log`),
			timeoutMs: this.opts.timeouts?.checkMs,
			signal,
		});
		g.endedAt = this.now();
		this.emitLane(ls, "lane_gate_end", { round, ok: res.ok, reason: res.reason, exitCode: res.exitCode, changedPaths: res.changedPaths, violatingPaths: res.violatingPaths });
		if (signal.aborted) throw new Halt("aborted", undefined, "lane aborted");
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

	private async laneReviewWave(lc: LaneCtx, round: number, scope: string, ledger: Finding[], signal: AbortSignal): Promise<{ verdicts: ParsedVerdict[]; blocking: Finding[]; notes: Finding[] }> {
		const ls = lc.state;
		ls.phase = "review";
		const cwd = lc.wt!.wtCwd;
		const before = await captureWorkingTreeDigest(cwd);
		const reviewers = lc.reviewerSeats.map((id) => this.seat(id));
		for (const s of reviewers) {
			s.status = "working";
			s.round = round;
			s.startedAt = this.now();
			s.endedAt = undefined;
			s.activity = "starting";
			s.epistemic = "Audit · running";
			s.verdict = undefined;
		}
		this.emitLane(ls, "lane_review_start", { round });
		const results = await this.runParallelSeats(
			reviewers.map((s, i) => ({
				seat: s,
				runOpts: {
					cwd,
					prompt: reviewerPrompt(lc.packet, lc.lenses[i]!, round, scope, ledger),
					model: s.model,
					readOnly: true,
					thinking: this.opts.reviewerThinking ?? "medium",
					stderrLogPath: this.store.path(`${s.id}.stderr.log`),
					timeoutMs: this.opts.timeouts?.reviewerMs,
					idleTimeoutMs: this.opts.timeouts?.idleMs,
					signal,
					onTelemetry: this.telemetryInto(s),
				},
			})),
			signal,
		);
		const guard = await verifyWorkingTreeUnchanged(cwd, before);
		if (!guard.ok) {
			for (const s of reviewers) {
				this.trackSeat(s.id).dirtyMutation = true;
				s.status = "needs_you";
				s.epistemic = "Audit · DIRTY_MUTATION";
				s.endedAt = this.now();
			}
			this.emitLane(ls, "dirty_mutation", { round, changedPaths: guard.changedPaths });
			throw new Halt("needs_you", "DIRTY_MUTATION", `DIRTY_MUTATION: read-only review wave modified lane ${ls.id}: ${guard.changedPaths.join(", ")}`);
		}
		if (signal.aborted) throw new Halt("aborted", undefined, "lane aborted");
		const verdicts: ParsedVerdict[] = [];
		const blocking: Finding[] = [];
		const notes: Finding[] = [];
		results.forEach((r, i) => {
			const s = reviewers[i]!;
			this.classifyRunner(s, r);
			try {
				this.store.appendEvent("reviewer_output", { lane: ls.id, round, seat: s.id, lens: s.lens, model: s.model, text: r.text });
			} catch {
				// ignore
			}
			const v = parseReviewerVerdict(r.text);
			verdicts.push(v);
			s.endedAt = this.now();
			if (!v.ok) {
				this.trackSeat(s.id).parseError = true;
				s.status = "needs_you";
				s.activity = "unparseable verdict";
				s.epistemic = "Audit · parse error";
				return;
			}
			s.verdict = v.verdict;
			s.status = "done";
			const lens = lc.lenses[i]!.name;
			const b = v.findings.filter(isBlocking).map((f) => ({ ...f, lens }));
			const n = v.findings.filter((f) => !isBlocking(f)).map((f) => ({ ...f, lens }));
			const tr = this.trackSeat(s.id);
			tr.verdict = v.verdict;
			tr.blockingFindings = (tr.blockingFindings ?? 0) + b.length;
			blocking.push(...b);
			notes.push(...n);
			s.activity = v.overridden ? `${v.rawVerdict} → ${v.verdict}` : v.verdict;
			s.epistemic = b.length ? `Audit · ${b.length} P0/P1` : n.length ? `Audit · ${n.length} notes` : "Audit · clean";
		});
		this.emitLane(ls, "lane_review_end", { round, verdicts: verdicts.map((v) => (v.ok ? v.verdict : "parse_error")) });
		const bad = verdicts.findIndex((v) => !v.ok);
		if (bad >= 0) throw new Halt("needs_you", "parse_error", `reviewer ${reviewers[bad]!.label} (${reviewers[bad]!.model}) produced no parseable verdict — failing closed`);
		return { verdicts, blocking, notes };
	}

	/**
	 * Post-join staging: apply every verified lane delta onto a fresh staging worktree, re-check runtime
	 * disjointness, run the top-level check + union Owns gate, commit when any lane advanced HEAD, then integrate
	 * ONCE into the live checkout.
	 */
	private async runStaging(): Promise<ScratchWorktree> {
		const tmpDir = this.store.path("tmp");
		const seat = this.seat(STAGING_SEAT_ID);
		seat.status = "working";
		seat.startedAt = this.now();
		seat.activity = "creating staging worktree";
		seat.epistemic = "Staging · running";
		this.state.phase = "gate";
		this.emit("staging_start");
		const fail = (reason: NeedsYouReason, msg: string): never => {
			seat.status = "needs_you";
			seat.endedAt = this.now();
			seat.epistemic = `Staging · ${reason}`;
			throw new Halt("needs_you", reason, msg);
		};
		let st: ScratchWorktree;
		try {
			st = await createScratchWorktree({ cwd: this.packet.cwd, runDir: this.store.dir, runId: this.packet.runId, laneId: STAGING_LANE_ID, tmpDir });
		} catch (err) {
			if (err instanceof WorktreeUnavailableError) return fail("worktree_unavailable", `staging: ${err.message}`);
			throw err;
		}
		this.stagingWt = st;
		this.emit("staging_worktree_created", { wtRoot: st.wtRoot, branch: st.branch });
		const lanes = this.laneCtxs;
		if (!this.liveRef || !(await matchesLiveRef(this.liveRef, st, tmpDir))) {
			return fail("worktree_conflict", "live checkout changed (commit, branch, or files) while lanes were running; verified lane work preserved in lane worktrees");
		}
		// Lane deltas + runtime collision / Owns re-check.
		const deltas: LaneDelta[] = [];
		for (const lc of lanes) {
			const wt = lc.wt!;
			const entries = await laneTreeDelta(st.repoRoot, wt.scratchBaseTree, lc.state.verifiedTree!);
			const viol = ownsViolations(entries.map((e) => e.path), lc.spec.owns);
			if (viol.length) return fail("owns_violation", `lane ${lc.spec.id} delta escapes its Owns: ${viol.join(", ")}`);
			deltas.push({ laneId: lc.spec.id, entries });
		}
		const collision = findDeltaCollision(deltas);
		if (collision) {
			this.emit("staging_delta_collision", { ...collision });
			return fail(
				"lane_owns_overlap",
				collision.kind === "same_path"
					? `runtime delta collision: lanes ${collision.laneA} and ${collision.laneB} both changed ${collision.pathA}`
					: `runtime blob-vs-tree collision: lane ${collision.laneA} changed ${collision.pathA}, a directory ancestor of ${collision.pathB} changed by lane ${collision.laneB}`,
			);
		}
		const allEntries = deltas.flatMap((d) => d.entries);
		seat.activity = `applying ${allEntries.length} path(s) from ${lanes.length} lanes`;
		this.emit();
		const expectedTree = await applyEntriesToTree(st.repoRoot, st.scratchBaseTree, allEntries, tmpDir);
		await materializeDeltas(
			st.wtRoot,
			lanes.map((lc, i) => ({ filterCwd: lc.wt!.wtRoot, entries: deltas[i]!.entries })),
		);
		const materialized = await snapshotTree(st.wtRoot, tmpDir);
		if (materialized !== expectedTree) {
			return fail("worktree_conflict", `staging tree ${materialized.slice(0, 12)} differs from the combined verified lane trees ${expectedTree.slice(0, 12)}`);
		}
		this.checkAbort();
		// Integration gate: top-level check + union Owns inside the staging worktree.
		const cmd = rewriteCheckCommandForWorktree(this.packet.checkCommand, st.repoRoot, st.wtRoot);
		seat.activity = cmd ? `$ ${this.packet.checkCommand}` : "union owns check";
		this.emit("staging_gate_start");
		const gate = await runMechanicalGate({
			cwd: st.wtCwd,
			checkCommand: cmd,
			owns: this.packet.owns,
			baselineDigest: st.scratchBaselineDigest,
			logPath: this.store.path("staging-check.log"),
			timeoutMs: this.opts.timeouts?.checkMs,
			signal: this.controller.signal,
		});
		this.emit("staging_gate_end", { ok: gate.ok, reason: gate.reason, exitCode: gate.exitCode, changedPaths: gate.changedPaths, violatingPaths: gate.violatingPaths });
		this.checkAbort();
		if (!gate.ok) {
			if (gate.reason === "owns_violation") return fail("owns_violation", `staging union Owns violation: ${(gate.violatingPaths ?? []).join(", ")}`);
			return fail("check_failed", `staging integration check failed (exit ${gate.exitCode ?? "?"})\n${gate.tail ?? ""}`);
		}
		// Staging HEAD is owned by the factory: nothing (lanes, the check command) may move it before our combined commit.
		const headAfterCheck = await worktreeHead(st.wtRoot);
		if (headAfterCheck !== st.baseHead) {
			return fail("worktree_conflict", `staging integration check moved staging HEAD (${st.baseHead.slice(0, 12)} → ${headAfterCheck.slice(0, 12) || "?"}); unreviewed commits are never integrated`);
		}
		let stagingTree = await snapshotTree(st.wtRoot, tmpDir);
		// The integration check must not introduce unreviewed content: the staging tree after the check must be
		// exactly the combined verified lane trees (ignored build artefacts are outside the snapshot).
		if (stagingTree !== expectedTree) {
			const { paths: mutated } = await treeDiff(st.wtRoot, expectedTree, stagingTree);
			return fail("worktree_conflict", `staging integration check modified the verified tree (unreviewed change to: ${mutated.join(", ") || "?"}); nothing integrated`);
		}
		let factoryCommit: string | undefined;
		// Combined commit when any lane advanced its HEAD (only union-changed paths are staged).
		const advanced: string[] = [];
		for (const lc of lanes) if ((await worktreeHead(lc.wt!.wtRoot)) !== lc.wt!.baseHead) advanced.push(lc.spec.id);
		if (advanced.length > 0) {
			// Union-changed paths = every lane delta path (scratch baseline → verified staging tree).
			const paths = [...new Set([...(await laneTreeDelta(st.repoRoot, st.scratchBaseTree, stagingTree)).map((e) => e.path)])].sort();
			const msg = `pi-factory parallel_lanes ${this.packet.runId}: ${lanes.map((l) => l.spec.id).join(" + ")}\n\n${lanes.map((l) => `- ${l.spec.id}: ${l.spec.task.split("\n")[0]!.slice(0, 120)}`).join("\n")}\n`;
			let commit: string;
			try {
				commit = await commitStagingTree(st.wtRoot, st.branch, st.baseHead, stagingTree, paths, msg, tmpDir);
			} catch (err) {
				return fail("worktree_conflict", (err as Error)?.message ?? String(err));
			}
			this.emit("staging_committed", { commit, advancedLanes: advanced, paths });
			const after = await snapshotTree(st.wtRoot, tmpDir);
			if (after !== stagingTree) return fail("worktree_conflict", "staging tree changed while creating the combined commit");
			stagingTree = after;
			factoryCommit = commit;
		}
		const pinnedCommit = factoryCommit ?? st.baseHead;
		// Integration fast-forwards to staging HEAD: it must be exactly the baseline or the factory's own commit.
		const finalHead = await worktreeHead(st.wtRoot);
		if (finalHead !== pinnedCommit) {
			return fail("worktree_conflict", `staging HEAD ${finalHead.slice(0, 12) || "?"} is not the factory's combined commit; refusing to integrate`);
		}
		this.checkAbort();
		seat.activity = "integrating into live checkout";
		this.emit();
		const integ = await integrateScratchWorktree(st, stagingTree, {
			runId: this.packet.runId,
			tmpDir,
			signal: this.controller.signal,
			expectedWtHead: pinnedCommit,
		});
		if (this.controller.signal.aborted) throw new Halt("aborted", undefined, "run aborted");
		if (!integ.ok) {
			this.emit("worktree_conflict", { reason: integ.reason, detail: integ.detail, paths: integ.paths });
			return fail("worktree_conflict", `${integ.detail} (staging worktree preserved at ${st.wtRoot})`);
		}
		this.state.changedPaths = integ.paths;
		this.state.headSha = await gitHead(this.packet.cwd);
		this.emit("worktree_integrated", { paths: integ.paths, headAdvanced: integ.headAdvanced, wtHead: integ.wtHead, lanes: lanes.map((l) => l.spec.id) });
		seat.status = "done";
		seat.endedAt = this.now();
		seat.activity = `${integ.paths.length} path(s) integrated${integ.headAdvanced ? " + commit" : ""}`;
		seat.epistemic = "Staging · verified";
		this.state.openFindings = [];
		this.state.notes = lanes.flatMap((l) => l.state.notes.map((f) => ({ ...f, lens: `${l.spec.id}/${f.lens ?? "?"}` })));
		this.state.verdict = lanes.some((l) => l.state.verdict === "APPROVED_WITH_NOTES") || this.state.notes.length > 0 ? "APPROVED_WITH_NOTES" : "APPROVED";
		this.state.status = "verified";
		return st;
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
		this.trackSeat(builder.id).repairRounds += 1;
		this.recordSeatRun(builder.id, r, builder.startedAt !== undefined ? Math.max(0, this.now() - builder.startedAt) : 0);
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
		const results = await this.runParallelSeats(
			reviewers.map((s, i) => ({
				seat: s,
				runOpts: {
					cwd,
					prompt: reviewerPrompt(this.packet, lenses[i], round, scope, ledger),
					model: s.model,
					readOnly: true,
					thinking: this.opts.reviewerThinking ?? "medium",
					stderrLogPath: this.store.path(`${s.id}.stderr.log`),
					timeoutMs: this.opts.timeouts?.reviewerMs,
					idleTimeoutMs: this.opts.timeouts?.idleMs,
					signal: this.controller.signal,
					onTelemetry: this.telemetryInto(s),
				},
			})),
		);
		const guard = await verifyWorkingTreeUnchanged(cwd, before);
		if (!guard.ok) {
			for (const s of reviewers) {
				this.trackSeat(s.id).dirtyMutation = true;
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
				this.trackSeat(s.id).parseError = true;
				s.status = "needs_you";
				s.activity = "unparseable verdict";
				s.epistemic = "Audit · parse error";
				return;
			}
			s.verdict = v.verdict;
			s.status = "done";
			const b = v.findings.filter(isBlocking).map((f) => ({ ...f, lens: s.lens }));
			const n = v.findings.filter((f) => !isBlocking(f)).map((f) => ({ ...f, lens: s.lens }));
			const tr = this.trackSeat(s.id);
			tr.verdict = v.verdict;
			tr.blockingFindings = (tr.blockingFindings ?? 0) + b.length;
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
	if (s.laneStates?.length) {
		lines.push("Lanes:");
		for (const l of s.laneStates) {
			lines.push(
				`  [${l.id}] ${l.status}${l.verdict ? ` · ${l.verdict}` : ""} · R${l.round} · owns ${l.owns.join(",")}${l.needsYouReason ? ` · ${l.needsYouReason}` : ""}${l.worktreePath ? ` · preserved ${l.worktreePath}` : ""}`,
			);
		}
	}
	if (s.changedPaths?.length) lines.push(`Integrated paths: ${s.changedPaths.slice(0, 20).join(", ")}${s.changedPaths.length > 20 ? " …" : ""}`);
	if (s.trackedFiles?.length) lines.push(`Tracker synced: ${s.trackedFiles.join(", ")}`);
	if (s.showMeUrl) lines.push(`ShowMe comparator: ${s.showMeUrl}`);
	if (s.builderSessionFile) lines.push(`Builder session: ${s.builderSessionFile}`);
	if (s.worktreePath) lines.push(`Preserved worktree: ${s.worktreePath}${s.worktreeBranch ? ` (branch ${s.worktreeBranch})` : ""}`);
	if (s.runDir) lines.push(`Run dir: ${s.runDir}`);
	return lines.join("\n");
}

export { shortModel };
