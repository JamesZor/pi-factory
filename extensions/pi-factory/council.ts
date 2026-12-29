/**
 * pi-factory — 3-Stage Cross-Family Model Council (Slice 2, Pillar 2).
 *
 * Stages:
 *  1. Parallel Proposals (`phase: "propose"`, read-only + digest-guarded; optional `unanchored` first pass
 *     omitting codebase contextCard, optional `challenger` minimalist seat).
 *  2. Blind Anonymized Critique & Ranking (`phase: "critique"`, read-only + digest-guarded; deterministic
 *     SHA-256 Fisher-Yates shuffle into `Proposal A..H`, self-identifying model names scrubbed, mandatory
 *     non-empty free-text critique per proposal + exact permutation ranking).
 *  3. Clash-Preserving Borda Synthesis (`phase: "synthesize"`; Borda points N-1..0, 1st-place vote tally,
 *     de-anonymized report, every seat-reported clash preserved verbatim + automatic top-rank tie clash;
 *     halts in `needs_you` `council_clashes` whenever clashes exist, else `verified`).
 */

import { createHash } from "node:crypto";

import { independentProviders, providerFamily } from "./engine.ts";
import { parseCliModel } from "./runners/external-cli.ts";
import { sanitizeLine } from "./sanitize.ts";
import type { CouncilClash, CouncilRankEntry, CouncilSynthesis, Family, LensSpec, RunPacket } from "./types.ts";

export const DEFAULT_COUNCIL_SEATS: readonly LensSpec[] = [
	{ name: "architect", model: "cpro/claude-opus-5-6" },
	{ name: "systems", model: "openai-codex/gpt-6.2-sol" },
	{ name: "adversary", model: "google-ai-ultra/gemini-4-neon" },
];

export const CHALLENGER_SEAT: LensSpec = {
	name: "challenger",
	model: "cpro/claude-sonnet-5-6",
};

export const PROPOSAL_LABELS = ["A", "B", "C", "D", "E", "F", "G", "H"] as const;

export class CouncilConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CouncilConfigError";
	}
}

export function parseCouncilSeat(input: string | LensSpec, index: number): LensSpec {
	if (typeof input !== "string") {
		return { name: input.name.trim() || `seat-${index + 1}`, model: input.model.trim() };
	}
	const s = input.trim();
	const eq = s.indexOf("=");
	if (eq > 0) return { name: s.slice(0, eq).trim(), model: s.slice(eq + 1).trim() };
	return { name: `seat-${index + 1}`, model: s };
}

/**
 * Validate cross-family independence across a council seat list:
 *  - every seat must have a known family (`anthropic` | `openai` | `google`),
 *  - when multiple seats share `cli:agy`, every `cli:agy` seat must pin an explicit model slug,
 *  - at least one pair of seats must satisfy full cross-family + provider independence (`independentProviders`).
 */
export function validateCouncilIndependence(
	models: readonly string[],
): { ok: true } | { ok: false; reason: string } {
	const families = new Set<Family>();
	const agySeats: Array<{ model: string; pinned?: string }> = [];
	for (const m of models) {
		const fam = providerFamily(m);
		if (fam === "unknown") {
			return {
				ok: false,
				reason: `uses model "${m}" of unknown family; explicit anthropic/openai/google models are required`,
			};
		}
		families.add(fam);
		const cli = parseCliModel(m);
		if (cli?.backend === "agy") {
			agySeats.push({ model: m, pinned: cli.model });
		}
	}
	if (agySeats.length >= 2 && agySeats.some((s) => !s.pinned)) {
		return {
			ok: false,
			reason:
				'when multiple council seats share cli:agy, every cli:agy seat must pin an explicit cross-family model slug (bare "cli:agy" does not pin its execution model)',
		};
	}
	let hasIndependentPair = false;
	for (let i = 0; i < models.length && !hasIndependentPair; i++) {
		for (let j = i + 1; j < models.length; j++) {
			const a = models[i]!;
			const b = models[j]!;
			if (providerFamily(a) !== providerFamily(b) && independentProviders(a, b)) {
				hasIndependentPair = true;
				break;
			}
		}
	}
	if (!hasIndependentPair) {
		return {
			ok: false,
			reason: `council requires at least 2 distinct model families for independent judgement (got only ${[...families].join(", ")})`,
		};
	}
	return { ok: true };
}

/**
 * Resolve council seats and enforce cross-family diversity:
 *  - 2..8 seats,
 *  - every seat belongs to a known family (`anthropic` | `openai` | `google`),
 *  - shared `cli:agy` seats must pin explicit cross-family model slugs,
 *  - at least 2 distinct independent families participate.
 */
export function resolveCouncilSeats(
	inputs?: Array<string | LensSpec>,
	challenger?: boolean,
	defaults?: readonly LensSpec[],
): LensSpec[] {
	const seats =
		inputs && inputs.length > 0
			? inputs.map((s, i) => parseCouncilSeat(s, i))
			: defaults && defaults.length > 0
				? defaults.map((s) => ({ ...s }))
				: DEFAULT_COUNCIL_SEATS.map((s) => ({ ...s }));
	if (challenger && !seats.some((s) => s.name.toLowerCase() === "challenger")) {
		seats.push({ ...CHALLENGER_SEAT });
	}
	if (seats.length < 2) throw new CouncilConfigError(`council requires at least 2 seats (got ${seats.length})`);
	if (seats.length > PROPOSAL_LABELS.length) throw new CouncilConfigError(`council supports at most ${PROPOSAL_LABELS.length} seats (got ${seats.length})`);
	for (const s of seats) {
		if (!s.model) throw new CouncilConfigError(`council seat "${s.name}" has an empty model`);
		const fam = providerFamily(s.model);
		if (fam === "unknown") {
			throw new CouncilConfigError(`council seat "${s.name}" uses model "${s.model}" of unknown family; explicit anthropic/openai/google models are required`);
		}
	}
	const indep = validateCouncilIndependence(seats.map((s) => s.model));
	if (!indep.ok) {
		throw new CouncilConfigError(indep.reason);
	}
	return seats;
}

// --- Stage-1 & Stage-2 prompts ---------------------------------------------------------

export function councilProposalPrompt(packet: RunPacket, seat: LensSpec): string {
	const isChallenger = seat.name.toLowerCase() === "challenger";
	const unanchored = packet.unanchored === true;
	const lines: string[] = [
		`You are seat "${seat.name}" on an independent multi-family Architecture & Design Council.`,
		"Your environment is strictly READ-ONLY. Never modify, create, stage, or delete files in the repository.",
		"",
	];
	if (unanchored) {
		lines.push(
			"UNANCHORED FIRST PASS: Propose from first principles based ONLY on the user's question below.",
			"Do NOT inspect existing repository architecture docs or source files in this pass so your design is not anchored on incumbent choices.",
			"",
		);
	} else {
		lines.push(
			"You may read relevant files if needed, then produce a concrete, self-contained architectural proposal.",
			"",
		);
	}
	if (isChallenger) {
		lines.push(
			"MINIMALIST CHALLENGER MANDATE (Ousterhout 'Design It Twice'):",
			"- Advocate the simplest possible design with the smallest surface area and fewest moving parts.",
			"- Explicitly state what complexity can be deleted or merged, AND state the exact breaking point where this simpler design stops working.",
			"",
		);
	}
	lines.push(
		"Do NOT mention your model name, provider, or seat role in your proposal body (proposals will be anonymized for blind peer ranking).",
		"Include: (1) Core design & data flow, (2) Key invariants & failure modes, (3) Trade-offs & why this beats alternatives.",
		"",
		"=== USER QUESTION (VERBATIM) ===",
		packet.verbatimPrompt,
	);
	if (!unanchored && packet.contextCard.trim()) {
		lines.push("", "=== SESSION CONTEXT CARD ===", packet.contextCard);
	}
	return lines.join("\n");
}

const IDENTITY_SCRUB_RE =
	/\b(?:cli:(?:claude|codex|agy)(?:\/[\w.-]+)?(?::(?:off|minimal|low|medium|high|xhigh|max)\b)?|claude(?:[-\s]?(?:code|opus|sonnet|haiku))?(?:[-\s]?\d[\d.-]*)?|opus[-\s]?\d[\d.-]*|sonnet[-\s]?\d[\d.-]*|haiku[-\s]?\d[\d.-]*|gpt[-\s]?\d[\w.-]*|o[134](?:[-\s]?(?:mini|pro|preview))?|openai(?:[-\s]?codex)?|codex(?:[-\s]?cli)?|gemini(?:[-\s]?[\w.-]+)?|google[-\s]?ai(?:[-\s]?ultra)?|antigravity|anthropic|cpro|agy|council-\d+)\b/gi;

function escapeRe(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Strip self-identifying model/provider tokens, seat IDs, and seat names before blind peer review. */
export function scrubProposalIdentity(text: string, customTokens: readonly string[] = []): string {
	// Scrub configured exact tokens (full model IDs like `openai-codex/custom-prod`, seat IDs, and seat labels including 1-char names)
	// FIRST so generic prefix scrubbing cannot partially rewrite a full model ID and leave its suffix exposed.
	let out = text;
	const sortedTokens = [...new Set(customTokens.map((t) => t.trim()).filter(Boolean))].sort((a, b) => b.length - a.length);
	for (const tok of sortedTokens) {
		const escaped = escapeRe(tok);
		out = out.replace(new RegExp(`\\bseat\\s+(?:["'\`]${escaped}["'\`]|${escaped}(?![A-Za-z0-9_-]))`, "gi"), "council seat");
		out = out.replace(new RegExp(`(?:["'\`]${escaped}["'\`]|(?<![A-Za-z0-9_/-])${escaped}(?![A-Za-z0-9_/-]))`, "gi"), "[redacted-seat]");
	}
	return out.replace(IDENTITY_SCRUB_RE, "[model]");
}

export interface AnonymizedProposal {
	label: string;
	seatIndex: number;
	seatId: string;
	seatLabel: string;
	model: string;
	family: Family;
	rawText: string;
	scrubbedText: string;
}

/** Deterministic SHA-256 Fisher-Yates shuffle mapping seats to `Proposal A..`. */
export function anonymizeProposals(
	runId: string,
	seats: ReadonlyArray<{ id: string; label: string; model: string; family: Family }>,
	rawTexts: readonly string[],
): AnonymizedProposal[] {
	const n = seats.length;
	const order = Array.from({ length: n }, (_, i) => i);
	const digest = createHash("sha256").update(`pi-factory-council:${runId}`).digest();
	for (let i = n - 1; i > 0; i--) {
		const byte = digest[(n - 1 - i) % digest.length]!;
		const word = (byte << 8) | digest[(n - i) % digest.length]!;
		const j = word % (i + 1);
		const tmp = order[i]!;
		order[i] = order[j]!;
		order[j] = tmp;
	}
	const identityTokens = seats.flatMap((s) => [s.id, s.label, s.model]);
	return order.map((seatIndex, pos) => {
		const s = seats[seatIndex]!;
		const rawText = rawTexts[seatIndex] ?? "";
		return {
			label: PROPOSAL_LABELS[pos]!,
			seatIndex,
			seatId: s.id,
			seatLabel: s.label,
			model: s.model,
			family: s.family,
			rawText,
			scrubbedText: scrubProposalIdentity(rawText, identityTokens),
		};
	});
}

export function councilCritiquePrompt(packet: RunPacket, seat: LensSpec, anonymized: readonly AnonymizedProposal[]): string {
	const labels = anonymized.map((a) => a.label);
	const exampleCritiques = labels.map((l) => `    "${l}": "Concrete strengths, weaknesses, and edge cases of Proposal ${l}"`).join(",\n");
	const proposalBlocks = anonymized.map((a) => `--- Proposal ${a.label} ---\n${a.scrubbedText.trim()}`).join("\n\n");
	const lines: string[] = [
		`You are blind peer judge "${seat.name}" evaluating ${labels.length} anonymized proposals (${labels.map((l) => `Proposal ${l}`).join(", ")}).`,
		"Your environment is strictly READ-ONLY. Never modify, create, stage, or delete files in the repository.",
		"Judge strictly on technical merit, simplicity, invariants, and failure modes — do NOT guess authorship.",
		"",
		"CRITICAL BALLOT RULES (enforced mechanically; violations fail closed):",
		`1. You MUST write a non-empty free-text critique for EVERY proposal (${labels.join(", ")}) inside "critiques" BEFORE ranking them. "critiques" MUST contain ONLY the exact keys ${JSON.stringify(labels)} — no extra keys, placeholders, notes, or metadata.`,
		`2. "ranking" MUST be an exact permutation of ${JSON.stringify(labels)} ordered from BEST (index 0) to WORST (index ${labels.length - 1}). Put the ranking ONLY in "ranking", never in "critiques".`,
		`3. Do NOT flatten real architectural trade-offs: put irreducible design choices that require a human ruling in "clashes".`,
		"",
		"=== USER QUESTION (VERBATIM) ===",
		packet.verbatimPrompt,
	];
	if (packet.contextCard.trim()) {
		lines.push("", "=== SESSION CONTEXT CARD ===", packet.contextCard);
	}
	lines.push(
		"",
		"=== ANONYMIZED PROPOSALS ===",
		proposalBlocks,
		"",
		"Emit your final ballot as a fenced ```json block with this exact schema:",
		"```json",
		"{",
		'  "critiques": {',
		exampleCritiques,
		"  },",
		`  "ranking": ${JSON.stringify(labels)},`,
		'  "agreements": ["Shared architectural ruling supported across proposals"],',
		'  "traps": ["Concrete failure mode or subtle bug trap caught during review"],',
		'  "clashes": [',
		"    {",
		'      "topic": "Irreducible trade-off requiring human decision",',
		'      "positions": ["Proposal A: ...", "Proposal B: ..."],',
		'      "recommended": "Optional recommended lean and why"',
		"    }",
		"  ]",
		"}",
		"```",
	);
	return lines.join("\n");
}

// --- Ballot parsing --------------------------------------------------------------------

export interface CouncilBallot {
	critiques: Record<string, string>;
	ranking: string[];
	agreements: string[];
	traps: string[];
	clashes: Array<{ topic: string; positions: string[]; recommended?: string }>;
}

export type BallotMetadataRecoveryKey = "_unused" | "_note";

export interface BallotMetadataRecovery {
	key: BallotMetadataRecoveryKey;
}

export type ParsedBallot =
	| { ok: true; ballot: CouncilBallot; recoveredMetadata?: BallotMetadataRecovery }
	| { ok: false; reason: "parse_error"; detail: string };

function isJsonWhitespace(ch: string | undefined): boolean {
	return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

/** Remove only trailing commas after values, leaving other syntax checks to JSON.parse. */
export function stripJsonTrailingCommas(raw: string): string {
	let inString = false;
	let escaped = false;
	let previous = "";
	let start = 0;
	const chunks: string[] = [];
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i]!;
		if (inString) {
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (isJsonWhitespace(ch)) continue;
		if (ch === '"') inString = true;
		// A value can end in a quote, a closing delimiter, a digit, or the last letter of true/false/null.
		if (ch === "," && /^["\]}0-9el]$/.test(previous)) {
			let next = i + 1;
			while (isJsonWhitespace(raw[next])) next++;
			if (raw[next] === "}" || raw[next] === "]") {
				chunks.push(raw.slice(start, i));
				start = i + 1;
			}
		}
		// Track the source token, not the normalized output, so repeated commas never collapse.
		previous = ch;
	}
	if (start === 0) return raw;
	chunks.push(raw.slice(start));
	return chunks.join("");
}

function extractJsonBlock(text: string): { kind: "ok"; body: string } | { kind: "invalid"; detail: string } | { kind: "none" } {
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
						const o = JSON.parse(stripJsonTrailingCommas(body)) as unknown;
						if (typeof o === "object" && o !== null && ("critiques" in (o as object) || "ranking" in (o as object))) {
							candidates.push(body);
						}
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
	if (openTicks > 0 && openLang === "json") return { kind: "invalid", detail: "unterminated ```json ballot block" };
	if (candidates.length > 0) return { kind: "ok", body: candidates[candidates.length - 1]! };
	const trimmed = text.trim();
	if (trimmed.startsWith("{") && trimmed.endsWith("}")) return { kind: "ok", body: trimmed };
	return { kind: "none" };
}

function normLabel(raw: string): string {
	const t = raw.trim().toUpperCase();
	const m = /^PROPOSAL\s+([A-Z])$/.exec(t);
	return m ? m[1]! : t;
}

/**
 * Scan raw JSON text to collect top-level object keys in exact source order and detect duplicate keys
 * at ANY object nesting depth (closing the `{"critiques":{},"ranking":[...],"critiques":{...}}` bypass).
 */
function scanJsonObjectKeys(src: string): { ok: true; topKeys: string[] } | { ok: false; detail: string } {
	const topKeys: string[] = [];
	const stack: Array<{ kind: "obj"; keys: Set<string>; expectingKey: boolean } | { kind: "arr" }> = [];
	let i = 0;
	const n = src.length;
	const skipWs = () => {
		while (i < n && (src[i] === " " || src[i] === "\t" || src[i] === "\n" || src[i] === "\r")) i++;
	};
	const readStr = (): string | undefined => {
		if (src[i] !== '"') return undefined;
		const start = i;
		i++;
		while (i < n) {
			const ch = src[i]!;
			if (ch === "\\") {
				i += 2;
				continue;
			}
			if (ch === '"') {
				i++;
				try {
					return JSON.parse(src.slice(start, i)) as string;
				} catch {
					return undefined;
				}
			}
			i++;
		}
		return undefined;
	};
	skipWs();
	while (i < n) {
		const ch = src[i]!;
		if (ch === "{") {
			stack.push({ kind: "obj", keys: new Set(), expectingKey: true });
			i++;
		} else if (ch === "[") {
			const top = stack[stack.length - 1];
			if (top?.kind === "obj") top.expectingKey = false;
			stack.push({ kind: "arr" });
			i++;
		} else if (ch === "}" || ch === "]") {
			stack.pop();
			const parent = stack[stack.length - 1];
			if (parent?.kind === "obj") parent.expectingKey = false;
			i++;
		} else if (ch === ",") {
			const top = stack[stack.length - 1];
			if (top?.kind === "obj") top.expectingKey = true;
			i++;
		} else if (ch === ":") {
			const top = stack[stack.length - 1];
			if (top?.kind === "obj") top.expectingKey = false;
			i++;
		} else if (ch === '"') {
			const top = stack[stack.length - 1];
			const val = readStr();
			if (val === undefined) return { ok: false, detail: "malformed JSON string" };
			if (top?.kind === "obj" && top.expectingKey) {
				if (top.keys.has(val)) return { ok: false, detail: `duplicate JSON key ${JSON.stringify(val)} in ballot` };
				top.keys.add(val);
				if (stack.length === 1) topKeys.push(val);
			}
		} else {
			i++;
		}
		skipWs();
	}
	return { ok: true, topKeys };
}

export function parseCouncilBallot(text: string, expectedLabels: readonly string[]): ParsedBallot {
	const block = extractJsonBlock(text);
	if (block.kind === "none") return { ok: false, reason: "parse_error", detail: "no JSON ballot block found" };
	if (block.kind === "invalid") return { ok: false, reason: "parse_error", detail: block.detail };

	const body = stripJsonTrailingCommas(block.body);
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch (err) {
		return { ok: false, reason: "parse_error", detail: `malformed JSON ballot: ${(err as Error).message}` };
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return { ok: false, reason: "parse_error", detail: "ballot is not a JSON object" };
	}
	const keyScan = scanJsonObjectKeys(body);
	if (!keyScan.ok) return { ok: false, reason: "parse_error", detail: keyScan.detail };
	const o = parsed as Record<string, unknown>;
	const topKeys = keyScan.topKeys;
	const critKeyIdx = topKeys.indexOf("critiques");
	const rankKeyIdx = topKeys.indexOf("ranking");
	if (critKeyIdx >= 0 && rankKeyIdx >= 0 && rankKeyIdx < critKeyIdx) {
		return { ok: false, reason: "parse_error", detail: '"ranking" appeared before "critiques" (critique-before-ranking required)' };
	}
	if (typeof o.critiques !== "object" || o.critiques === null || Array.isArray(o.critiques)) {
		return { ok: false, reason: "parse_error", detail: '"critiques" must be an object mapping each proposal label to a free-text critique' };
	}
	const rawCrit = o.critiques as Record<string, unknown>;
	const critiques: Record<string, string> = {};
	const seenCrit = new Set<string>();
	const expectedSet = new Set(expectedLabels);
	let extraMeta: { key: BallotMetadataRecoveryKey; value: unknown } | undefined;
	for (const [k, v] of Object.entries(rawCrit)) {
		const label = normLabel(k);
		if (expectedSet.has(label)) {
			if (seenCrit.has(label)) {
				return { ok: false, reason: "parse_error", detail: `duplicate proposal label in critiques: ${JSON.stringify(k)} (normalizes to ${label})` };
			}
			if (typeof v !== "string" || !v.trim()) {
				return { ok: false, reason: "parse_error", detail: `critique for Proposal ${label} must be a non-empty string` };
			}
			seenCrit.add(label);
			critiques[label] = v.trim();
			continue;
		}
		if (expectedLabels.length > 0 && (k === "_unused" || k === "_note")) {
			if (extraMeta !== undefined) {
				return {
					ok: false,
					reason: "parse_error",
					detail: `multiple stray metadata keys in critiques: ${JSON.stringify(extraMeta.key)} and ${JSON.stringify(k)}`,
				};
			}
			extraMeta = { key: k, value: v };
			continue;
		}
		return { ok: false, reason: "parse_error", detail: `unknown proposal label in critiques: ${JSON.stringify(k)}` };
	}
	for (const label of expectedLabels) {
		if (!critiques[label]) return { ok: false, reason: "parse_error", detail: `missing critique for Proposal ${label}` };
	}

	if (!Array.isArray(o.ranking)) return { ok: false, reason: "parse_error", detail: '"ranking" must be an array of proposal labels' };
	if (o.ranking.length !== expectedLabels.length) {
		return { ok: false, reason: "parse_error", detail: `"ranking" must list all ${expectedLabels.length} proposals (got ${o.ranking.length})` };
	}
	const ranking: string[] = [];
	const seen = new Set<string>();
	for (const item of o.ranking) {
		if (typeof item !== "string") return { ok: false, reason: "parse_error", detail: '"ranking" entries must be strings' };
		const label = normLabel(item);
		if (!expectedSet.has(label)) return { ok: false, reason: "parse_error", detail: `unknown proposal label in ranking: ${JSON.stringify(item)}` };
		if (seen.has(label)) return { ok: false, reason: "parse_error", detail: `duplicate proposal label in ranking: ${label}` };
		seen.add(label);
		ranking.push(label);
	}

	let recoveredMetadata: BallotMetadataRecovery | undefined;
	if (extraMeta !== undefined) {
		if (extraMeta.key === "_unused") {
			if (extraMeta.value !== "") {
				return { ok: false, reason: "parse_error", detail: 'invalid stray metadata in critiques: "_unused" must be an empty string' };
			}
			recoveredMetadata = { key: "_unused" };
		} else {
			const expectedNote = `Ranking is ${ranking.join(" > ")}.`;
			if (typeof extraMeta.value !== "string" || extraMeta.value !== expectedNote) {
				return {
					ok: false,
					reason: "parse_error",
					detail: `invalid stray metadata in critiques: "_note" must exactly equal ${JSON.stringify(expectedNote)}`,
				};
			}
			recoveredMetadata = { key: "_note" };
		}
	}

	if (o.agreements !== undefined && !Array.isArray(o.agreements)) return { ok: false, reason: "parse_error", detail: '"agreements" must be an array' };
	if (o.traps !== undefined && !Array.isArray(o.traps)) return { ok: false, reason: "parse_error", detail: '"traps" must be an array' };
	if (o.clashes !== undefined && !Array.isArray(o.clashes)) return { ok: false, reason: "parse_error", detail: '"clashes" must be an array' };

	const agreements: string[] = [];
	for (const a of (o.agreements as unknown[] | undefined) ?? []) {
		if (typeof a !== "string") return { ok: false, reason: "parse_error", detail: '"agreements" items must be strings' };
		if (a.trim()) agreements.push(a.trim());
	}
	const traps: string[] = [];
	for (const t of (o.traps as unknown[] | undefined) ?? []) {
		if (typeof t !== "string") return { ok: false, reason: "parse_error", detail: '"traps" items must be strings' };
		if (t.trim()) traps.push(t.trim());
	}
	const clashes: Array<{ topic: string; positions: string[]; recommended?: string }> = [];
	for (const c of (o.clashes as unknown[] | undefined) ?? []) {
		if (typeof c !== "object" || c === null || Array.isArray(c)) {
			return { ok: false, reason: "parse_error", detail: '"clashes" items must be objects' };
		}
		const rec = c as Record<string, unknown>;
		const topic = typeof rec.topic === "string" ? rec.topic.trim() : "";
		if (!topic) return { ok: false, reason: "parse_error", detail: 'clash is missing a non-empty "topic"' };
		if (rec.positions !== undefined && !Array.isArray(rec.positions)) {
			return { ok: false, reason: "parse_error", detail: 'clash "positions" must be an array of strings' };
		}
		const positions: string[] = [];
		for (const p of (rec.positions as unknown[] | undefined) ?? []) {
			if (typeof p !== "string") return { ok: false, reason: "parse_error", detail: 'clash "positions" items must be strings' };
			if (p.trim()) positions.push(p.trim());
		}
		const recommended = typeof rec.recommended === "string" && rec.recommended.trim() ? rec.recommended.trim() : undefined;
		clashes.push({ topic, positions, recommended });
	}

	const ballot: CouncilBallot = { critiques, ranking, agreements, traps, clashes };
	return recoveredMetadata ? { ok: true, ballot, recoveredMetadata } : { ok: true, ballot };
}

// --- Stage-3 deterministic clash-preserving synthesis ----------------------------------

function normKey(s: string): string {
	return s.toLowerCase().replace(/\s+/g, " ").trim();
}

function deanonymizeText(s: string, byLabel: ReadonlyMap<string, AnonymizedProposal>): string {
	return s.replace(/\bProposal\s+([A-H])\b/g, (full, label: string) => {
		const p = byLabel.get(label);
		return p ? `Proposal ${label} (${p.seatLabel} · ${p.model})` : full;
	});
}

export function synthesizeCouncil(
	anonymized: readonly AnonymizedProposal[],
	ballots: ReadonlyArray<{ seatLabel: string; model: string; ballot: CouncilBallot }>,
): CouncilSynthesis {
	const n = anonymized.length;
	const borda = new Map<string, number>();
	const firsts = new Map<string, number>();
	const byLabel = new Map<string, AnonymizedProposal>();
	for (const a of anonymized) {
		borda.set(a.label, 0);
		firsts.set(a.label, 0);
		byLabel.set(a.label, a);
	}

	for (const { ballot } of ballots) {
		ballot.ranking.forEach((label, idx) => {
			borda.set(label, (borda.get(label) ?? 0) + (n - 1 - idx));
			if (idx === 0) firsts.set(label, (firsts.get(label) ?? 0) + 1);
		});
	}

	const sorted = [...anonymized].sort((a, b) => {
		const bd = (borda.get(b.label) ?? 0) - (borda.get(a.label) ?? 0);
		if (bd !== 0) return bd;
		const fd = (firsts.get(b.label) ?? 0) - (firsts.get(a.label) ?? 0);
		if (fd !== 0) return fd;
		return a.label < b.label ? -1 : a.label > b.label ? 1 : 0;
	});

	const rankings: CouncilRankEntry[] = sorted.map((a, i) => ({
		label: a.label,
		seatId: a.seatId,
		seatLabel: a.seatLabel,
		model: a.model,
		family: a.family,
		bordaScore: borda.get(a.label) ?? 0,
		firstPlaceVotes: firsts.get(a.label) ?? 0,
		rank: i + 1,
	}));

	// Contract invariant: ANY tie on top Borda score triggers tiedTop + council_clashes (never silently broken by 1st-place count).
	const tiedTop = rankings.length >= 2 && rankings[0]!.bordaScore === rankings[1]!.bordaScore;

	const agreementMap = new Map<string, string>();
	const trapMap = new Map<string, { text: string; reportedBy: string[] }>();
	const clashMap = new Map<string, CouncilClash & { recs: string[] }>();

	for (const { seatLabel, ballot } of ballots) {
		for (const a of ballot.agreements) {
			const de = deanonymizeText(a, byLabel);
			const k = normKey(de);
			if (!agreementMap.has(k)) agreementMap.set(k, de);
		}
		for (const t of ballot.traps) {
			const de = deanonymizeText(t, byLabel);
			const k = normKey(de);
			const cur = trapMap.get(k);
			if (cur) {
				if (!cur.reportedBy.includes(seatLabel)) cur.reportedBy.push(seatLabel);
			} else {
				trapMap.set(k, { text: de, reportedBy: [seatLabel] });
			}
		}
		for (const c of ballot.clashes) {
			const topic = deanonymizeText(c.topic, byLabel);
			const k = normKey(topic);
			const positions = c.positions.map((p) => `${seatLabel}: ${deanonymizeText(p, byLabel)}`);
			const recommended = c.recommended ? `${seatLabel}: ${deanonymizeText(c.recommended, byLabel)}` : undefined;
			const cur = clashMap.get(k);
			if (cur) {
				for (const p of positions) if (!cur.positions.some((x) => normKey(x) === normKey(p))) cur.positions.push(p);
				if (recommended && !cur.recs.some((x) => normKey(x) === normKey(recommended))) {
					cur.recs.push(recommended);
					cur.recommended = cur.recs.join(" | ");
				}
				if (!cur.reportedBy.includes(seatLabel)) cur.reportedBy.push(seatLabel);
			} else {
				const recs = recommended ? [recommended] : [];
				clashMap.set(k, { topic, positions, recommended: recs.length ? recs.join(" | ") : undefined, reportedBy: [seatLabel], recs });
			}
		}
	}

	const clashes: CouncilClash[] = [...clashMap.values()].map(({ recs: _r, ...rest }) => rest);
	if (tiedTop) {
		const topScore = rankings[0]!.bordaScore;
		const tied = rankings.filter((r) => r.bordaScore === topScore);
		clashes.unshift({
			topic: `Split council vote: ${tied.map((t) => `Proposal ${t.label} (${t.seatLabel} · ${t.model}, ${t.firstPlaceVotes} first-place)`).join(" vs ")} tied at ${topScore} Borda pts`,
			positions: tied.map((t) => `Proposal ${t.label} (${t.seatLabel} · ${t.model}): ${topScore} Borda pts (${t.firstPlaceVotes} first-place)`),
			reportedBy: ["borda-tally"],
		});
	}

	const agreements = [...agreementMap.values()];
	const traps = [...trapMap.values()];
	const winner = tiedTop ? undefined : rankings[0];

	const md: string[] = [
		"# Model Council Synthesis",
		"",
		"## 1. Blind Anonymized Borda Ranking",
		...rankings.map(
			(r) => `- **#${r.rank} Proposal ${sanitizeLine(r.label)}** — ${sanitizeLine(r.seatLabel)} (\`${sanitizeLine(r.model)}\`, ${r.family}): **${r.bordaScore} Borda pts**, ${r.firstPlaceVotes} first-place vote(s)`,
		),
		"",
		"## 2. Consensus & Shared Rulings",
		...(agreements.length ? agreements.map((a) => `- ${a}`) : ["- (none recorded)"]),
		"",
		"## 3. Traps Caught",
		...(traps.length ? traps.map((t) => `- ${t.text} *(caught by ${t.reportedBy.join(", ")})*`) : ["- (none flagged)"]),
		"",
		"## 4. Open Architectural Clashes (Human Ruling Required)",
		...(clashes.length
			? clashes.flatMap((c) => [
					`- **${c.topic}** *(reported by ${c.reportedBy.join(", ")})*`,
					...c.positions.map((p) => `  - ${p}`),
					...(c.recommended ? [`  - *Lean:* ${c.recommended}`] : []),
				])
			: ["- None — council converged without irreducible clashes."]),
		"",
	];

	return {
		winner,
		tiedTop,
		rankings,
		agreements,
		traps,
		clashes,
		reportMarkdown: md.join("\n"),
	};
}
