/** Tier-2 (evidence-required findings) and Tier-3 (provisional -> human-settled decisions) validators. */

import { randomBytes } from "node:crypto";
import path from "node:path";

import { git } from "../../context.ts";
import type {
	DecisionRecord,
	FindingEvidence,
	FindingInput,
	FindingRecord,
	MemoryValidationResult,
	ProposeDecisionInput,
	SettleDecisionAction,
} from "../types.ts";

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const DIGEST_RE = /^[0-9a-f]{16,64}$/i;
const FILE_LINE_RE = /^(.+):(\d+)(?:-(\d+))?$/;

function fail<T>(code: string, message: string): MemoryValidationResult<T> {
	return { ok: false, code, message };
}

function isValidIsoDate(value: unknown): value is string {
	if (typeof value !== "string") return false;
	const match = ISO_DATE_RE.exec(value);
	if (!match) return false;
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	if (month < 1 || month > 12 || day < 1 || day > 31) return false;
	const dt = new Date(Date.UTC(year, month - 1, day));
	return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

function nonEmptyTrimmed(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function generateId(prefix: string): string {
	return `${prefix}-${randomBytes(6).toString("hex")}`;
}

function parseFileLineRef(rawRef: string): { ok: true; relPath: string; startLine: number; endLine: number } | { ok: false; code: string; message: string } {
	const match = FILE_LINE_RE.exec(rawRef);
	if (!match) {
		return { ok: false, code: "invalid_file_line_ref", message: `Expected <relPath>:<line> or <relPath>:<start>-<end>, got ${JSON.stringify(rawRef)}` };
	}
	const relPath = match[1];
	const startLine = Number(match[2]);
	const endLine = match[3] !== undefined ? Number(match[3]) : startLine;

	if (!relPath || relPath.trim().length === 0) {
		return { ok: false, code: "invalid_file_path", message: "Evidence file path must not be empty" };
	}
	if (/[\0\r\n\\]/.test(relPath)) {
		return { ok: false, code: "invalid_file_path", message: `Evidence file path contains forbidden characters: ${JSON.stringify(relPath)}` };
	}
	if (relPath.startsWith("/") || path.posix.isAbsolute(relPath) || path.win32.isAbsolute(relPath)) {
		return { ok: false, code: "absolute_file_path", message: `Evidence file path must be repo-relative, got ${JSON.stringify(relPath)}` };
	}
	const segments = relPath.split("/");
	for (const seg of segments) {
		if (seg === "" || seg === "." || seg === "..") {
			return { ok: false, code: "path_traversal", message: `Evidence file path contains unsafe segment ${JSON.stringify(seg)}: ${JSON.stringify(relPath)}` };
		}
	}
	if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) || startLine < 1 || endLine < startLine) {
		return { ok: false, code: "invalid_line_range", message: `Invalid line range ${startLine}-${endLine} in ${JSON.stringify(rawRef)}` };
	}
	return { ok: true, relPath, startLine, endLine };
}

function countLines(content: string): number {
	if (content.length === 0) return 0;
	const trimmedTrailingNewline = content.endsWith("\n") ? content.slice(0, -1) : content;
	return trimmedTrailingNewline.split("\n").length;
}

/**
 * Validate a Tier-2 finding against the repository and evidence rules.
 * Resolves `commitSha` to a full 40-hex commit SHA using `git()` (which scrubs git env via `cleanGitEnv()`).
 */
export async function validateFindingInput(
	input: FindingInput,
	opts: {
		repoRoot: string;
		observedCommandRefs?: ReadonlySet<string>;
		id?: string;
		nowIso?: string;
	},
): Promise<MemoryValidationResult<FindingRecord>> {
	if (!input || typeof input !== "object") {
		return fail("invalid_input", "Finding input must be an object");
	}
	if (!opts || typeof opts.repoRoot !== "string" || opts.repoRoot.trim().length === 0) {
		return fail("invalid_repo_root", "opts.repoRoot must be a non-empty path");
	}
	if (!isValidIsoDate(input.date)) {
		return fail("invalid_date", `Finding date must be a valid YYYY-MM-DD calendar date, got ${JSON.stringify(input.date)}`);
	}
	const claim = nonEmptyTrimmed(input.claim);
	if (!claim) {
		return fail("empty_claim", "Finding claim must be a non-empty string");
	}

	const commitRef = nonEmptyTrimmed(input.commitSha);
	if (!commitRef || commitRef.startsWith("-") || /[\s\0]/.test(commitRef)) {
		return fail("invalid_commit_sha", `Invalid commit reference: ${JSON.stringify(input.commitSha)}`);
	}

	const catType = await git(opts.repoRoot, ["cat-file", "-t", `${commitRef}^{commit}`]);
	if (catType.code !== 0 || catType.stdout.trim() !== "commit") {
		return fail("commit_not_found", `Commit ${JSON.stringify(commitRef)} does not resolve to a git commit in ${opts.repoRoot}`);
	}

	const revParse = await git(opts.repoRoot, ["rev-parse", "--verify", "--end-of-options", `${commitRef}^{commit}`]);
	const resolvedSha = revParse.stdout.trim().toLowerCase();
	if (revParse.code !== 0 || !FULL_SHA_RE.test(resolvedSha)) {
		return fail("commit_resolve_failed", `Failed to resolve ${JSON.stringify(commitRef)} to a full 40-hex commit SHA`);
	}

	const vb = input.verifiedBy;
	if (!vb || typeof vb !== "object") {
		return fail("missing_evidence", "Finding verifiedBy evidence is required");
	}

	let normalizedEvidence: FindingEvidence;
	if (vb.kind === "file_line") {
		const rawRef = nonEmptyTrimmed(vb.ref);
		if (!rawRef) {
			return fail("empty_evidence_ref", "file_line evidence ref must be non-empty");
		}
		const parsed = parseFileLineRef(rawRef);
		if (!parsed.ok) {
			return fail(parsed.code, parsed.message);
		}
		const blobSpec = `${resolvedSha}:${parsed.relPath}`;
		const blobType = await git(opts.repoRoot, ["cat-file", "-t", blobSpec]);
		if (blobType.code !== 0 || blobType.stdout.trim() !== "blob") {
			return fail("file_not_found", `File ${JSON.stringify(parsed.relPath)} does not exist as a blob at commit ${resolvedSha}`);
		}
		const blobShow = await git(opts.repoRoot, ["show", blobSpec]);
		if (blobShow.code !== 0) {
			return fail("file_read_failed", `Failed to read ${JSON.stringify(parsed.relPath)} at commit ${resolvedSha}`);
		}
		const lineCount = countLines(blobShow.stdout);
		if (parsed.endLine > lineCount) {
			return fail(
				"line_out_of_range",
				`Line range ${parsed.startLine}-${parsed.endLine} exceeds file length (${lineCount} lines) for ${parsed.relPath} at ${resolvedSha.slice(0, 7)}`,
			);
		}
		normalizedEvidence = { kind: "file_line", ref: rawRef };
	} else if (vb.kind === "cmd" || vb.kind === "test") {
		const rawRef = nonEmptyTrimmed(vb.ref);
		if (!rawRef) {
			return fail("empty_evidence_ref", `${vb.kind} evidence ref must be non-empty`);
		}
		if (vb.exitCode !== undefined && vb.exitCode !== 0) {
			return fail("nonzero_exit_code", `${vb.kind} evidence has non-zero exitCode (${String(vb.exitCode)})`);
		}
		const observed = Boolean(opts.observedCommandRefs?.has(vb.ref) || opts.observedCommandRefs?.has(rawRef));
		const attested = vb.exitCode === 0 && typeof vb.outputDigest === "string" && DIGEST_RE.test(vb.outputDigest);
		if (!observed && !attested) {
			return fail(
				"unverified_command",
				`${vb.kind} evidence must match an observed command ref or carry exitCode === 0 with a 16-64 hex outputDigest`,
			);
		}
		normalizedEvidence = {
			kind: vb.kind,
			ref: rawRef,
			...(vb.exitCode !== undefined ? { exitCode: vb.exitCode } : {}),
			...(typeof vb.outputDigest === "string" && vb.outputDigest.trim().length > 0
				? { outputDigest: vb.outputDigest.trim().toLowerCase() }
				: {}),
		};
	} else {
		return fail("invalid_evidence_kind", `Unsupported evidence kind: ${JSON.stringify((vb as { kind?: unknown }).kind)}`);
	}

	const id = nonEmptyTrimmed(opts.id) ?? generateId("fnd");
	const createdAt = nonEmptyTrimmed(opts.nowIso) ?? new Date().toISOString();
	const ticketKey = nonEmptyTrimmed(input.ticketKey);
	const flowId = nonEmptyTrimmed(input.flowId);

	const record: FindingRecord = {
		id,
		date: input.date,
		claim,
		commitSha: resolvedSha,
		verifiedBy: normalizedEvidence,
		...(ticketKey !== undefined ? { ticketKey } : {}),
		...(flowId !== undefined ? { flowId } : {}),
		createdAt,
	};

	return { ok: true, value: record };
}

/**
 * Create a Tier-3 provisional decision proposal.
 * Always forces `status: "provisional"` and omits all settlement/supersession fields so agents cannot self-settle.
 */
export function createProvisionalDecision(
	input: ProposeDecisionInput,
	opts?: { id?: string; nowIso?: string },
): MemoryValidationResult<DecisionRecord> {
	if (!input || typeof input !== "object") {
		return fail("invalid_input", "Decision proposal input must be an object");
	}
	if (!isValidIsoDate(input.date)) {
		return fail("invalid_date", `Decision date must be a valid YYYY-MM-DD calendar date, got ${JSON.stringify(input.date)}`);
	}
	const title = nonEmptyTrimmed(input.title);
	if (!title) {
		return fail("empty_title", "Decision title must be a non-empty string");
	}
	const text = nonEmptyTrimmed(input.text);
	if (!text) {
		return fail("empty_text", "Decision text must be a non-empty string");
	}
	const proposedBy = nonEmptyTrimmed(input.proposedBy);
	if (!proposedBy) {
		return fail("empty_proposed_by", "Decision proposedBy must be a non-empty string");
	}

	const id = nonEmptyTrimmed(opts?.id) ?? generateId("dec");
	const createdAt = nonEmptyTrimmed(opts?.nowIso) ?? new Date().toISOString();
	const artifactSha256 = nonEmptyTrimmed(input.artifactSha256);
	const specTokens = nonEmptyTrimmed(input.specTokens);
	const ticketKey = nonEmptyTrimmed(input.ticketKey);
	const flowId = nonEmptyTrimmed(input.flowId);

	const record: DecisionRecord = {
		id,
		date: input.date,
		title,
		text,
		status: "provisional",
		proposedBy,
		...(artifactSha256 !== undefined ? { artifactSha256 } : {}),
		...(specTokens !== undefined ? { specTokens } : {}),
		...(ticketKey !== undefined ? { ticketKey } : {}),
		...(flowId !== undefined ? { flowId } : {}),
		createdAt,
	};

	return { ok: true, value: record };
}

/**
 * Apply a human-only settlement or rejection to an existing provisional decision.
 * Enforces immutability of settled/rejected decisions and single-chain supersession.
 */
export function applyDecisionSettlement(
	existing: readonly DecisionRecord[],
	id: string,
	action: SettleDecisionAction,
	nowIso?: string,
): MemoryValidationResult<{ updated: DecisionRecord; all: DecisionRecord[] }> {
	if (!action || typeof action !== "object") {
		return fail("invalid_action", "Settlement action must be an object");
	}
	if ((action as { settledBy?: unknown }).settledBy !== "human") {
		return fail("human_settlement_required", "Decisions may only be settled or rejected with settledBy === \"human\"");
	}
	if (action.outcome !== "settled" && action.outcome !== "rejected") {
		return fail("invalid_outcome", `Settlement outcome must be "settled" or "rejected", got ${JSON.stringify((action as { outcome?: unknown }).outcome)}`);
	}

	const targetIndex = existing.findIndex((d) => d.id === id);
	if (targetIndex < 0) {
		return fail("decision_not_found", `Decision ${JSON.stringify(id)} not found`);
	}
	const target = existing[targetIndex];
	if (target.status !== "provisional") {
		return fail("decision_not_provisional", `Decision ${JSON.stringify(id)} is already ${JSON.stringify(target.status)} and cannot be modified`);
	}

	let nextText = target.text;
	if (action.text !== undefined) {
		const trimmed = nonEmptyTrimmed(action.text);
		if (!trimmed) {
			return fail("empty_text", "Settlement override text must be non-empty when provided");
		}
		nextText = trimmed;
	}

	const userWords = nonEmptyTrimmed(action.userWords);

	let supersedesId: string | undefined;
	let predIndex = -1;

	if (action.outcome === "rejected") {
		if (action.supersedesId !== undefined) {
			return fail("rejected_cannot_supersede", "Rejected decision proposals cannot supersede settled decisions");
		}
	} else if (action.supersedesId !== undefined) {
		supersedesId = nonEmptyTrimmed(action.supersedesId);
		if (!supersedesId) {
			return fail("invalid_supersedes_id", "supersedesId must be a non-empty string when provided");
		}
		if (supersedesId === id) {
			return fail("cannot_supersede_self", `Decision ${JSON.stringify(id)} cannot supersede itself`);
		}
		predIndex = existing.findIndex((d) => d.id === supersedesId);
		if (predIndex < 0) {
			return fail("supersedes_target_not_found", `Supersession target ${JSON.stringify(supersedesId)} not found`);
		}
		const pred = existing[predIndex];
		if (pred.status !== "settled") {
			return fail(
				"supersedes_target_not_settled",
				`Supersession target ${JSON.stringify(supersedesId)} must be "settled", got ${JSON.stringify(pred.status)}`,
			);
		}
		if (pred.supersededById !== undefined && pred.supersededById.length > 0) {
			return fail(
				"already_superseded",
				`Supersession target ${JSON.stringify(supersedesId)} is already superseded by ${JSON.stringify(pred.supersededById)}`,
			);
		}
	}

	const settledAt = nonEmptyTrimmed(nowIso) ?? new Date().toISOString();
	const updated: DecisionRecord = {
		...target,
		text: nextText,
		status: action.outcome,
		settledBy: "human",
		settledAt,
		...(userWords !== undefined ? { userWords } : {}),
		...(supersedesId !== undefined ? { supersedesId } : {}),
	};

	const all = existing.map((rec, idx) => {
		if (idx === targetIndex) return updated;
		if (idx === predIndex) return { ...rec, supersededById: id };
		return { ...rec };
	});

	return { ok: true, value: { updated, all } };
}
