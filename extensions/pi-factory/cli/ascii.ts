/**
 * pi-factory CLI — Deterministic 78-column pure-printable-ASCII renderer
 * and append-only live progress stream (E7-02).
 *
 * Invariants:
 * - Zero external runtime dependencies.
 * - Imports ONLY from `./types.ts`.
 * - Never imports `@earendil-works/pi-*` or `typebox`.
 * - No TypeScript constructor parameter properties (Node v26 type-stripping compatible).
 * - Strict pure printable ASCII output: every rendered line matches /^[\x20-\x7E]*$/
 *   and has length <= resolved width (default ASCII_WIDTH = 78).
 */

import type {
	CliErrorEnvelope,
	CliRunOutput,
	InspectFinding,
	InspectLaneSummary,
	InspectResult,
	PlanPreview,
	ProgressLaneSnapshot,
	ProgressProjection,
	ProgressSeatSnapshot,
	RunMode,
} from "./types.ts";

export const ASCII_WIDTH = 78;

const MIN_WIDTH = 24;
const MAX_WIDTH = 200;

/**
 * Matches ANSI/VT escape sequences:
 * - CSI: ESC [ ... final-byte
 * - OSC: ESC ] ... (BEL | ST)
 * - DCS / SOS / PM / APC: ESC (P|X|^|_) ... ST
 * - 2-byte ESC sequences
 * - 8-bit C1 CSI: 0x9B ... final-byte
 */
const ANSI_ESCAPE_RE =
	/\x1B\[[0-?]*[ -/]*[@-~]|\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)|\x1B[PX^_][^\x1B]*(?:\x1B\\)|\x1B[@-Z\\-_]|\x1B.|\x9B[0-?]*[ -/]*[@-~]/g;

/**
 * Strip ANSI escape sequences, convert tabs/line breaks to single spaces,
 * and drop all remaining control or non-ASCII characters.
 * Output always matches /^[\x20-\x7E]*$/.
 */
export function sanitizeAscii(input: string): string {
	const raw = typeof input === "string" ? input : String(input ?? "");
	if (raw.length === 0) return "";
	return raw
		.replace(ANSI_ESCAPE_RE, "")
		.replace(/[\r\n\t]+/g, " ")
		.replace(/[^\x20-\x7E]/g, "");
}

/**
 * Sanitize to pure printable ASCII and truncate to at most `maxLen` columns.
 */
export function truncateAscii(input: string, maxLen: number): string {
	const clean = sanitizeAscii(input);
	const limit = Number.isFinite(maxLen) ? Math.max(0, Math.floor(maxLen)) : 0;
	if (limit === 0) return "";
	if (clean.length <= limit) return clean;
	if (limit <= 3) return clean.slice(0, limit);
	return `${clean.slice(0, limit - 3)}...`;
}

function resolveWidth(width?: number): number {
	if (width === undefined || !Number.isFinite(width)) return ASCII_WIDTH;
	return Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.floor(width)));
}

function hRule(width: number, ch = "-"): string {
	return `+${ch.repeat(width - 2)}+`;
}

function sectionRule(width: number, title: string): string {
	const inner = width - 2;
	const cleanTitle = truncateAscii(title, Math.max(0, inner - 5));
	if (cleanTitle.length === 0) return hRule(width, "-");
	const prefix = `-- ${cleanTitle} `;
	const fillLen = Math.max(0, inner - prefix.length);
	return `+${prefix}${"-".repeat(fillLen)}+`;
}

function boxLine(text: string, width: number): string {
	const inner = width - 4;
	const clipped = truncateAscii(text, inner);
	return `| ${clipped.padEnd(inner, " ")} |`;
}

function pushWrapped(out: string[], text: string, width: number, prefix = "", contPrefix = ""): void {
	const inner = width - 4;
	const cleanPrefix = sanitizeAscii(prefix);
	const rawCont = sanitizeAscii(contPrefix);
	const cleanText = sanitizeAscii(text);

	if (cleanPrefix.length + cleanText.length <= inner) {
		out.push(boxLine(`${cleanPrefix}${cleanText}`, width));
		return;
	}

	const effectiveCont = inner - rawCont.length >= 6 ? rawCont : inner >= 8 ? "  " : "";
	const contLimit = Math.max(1, inner - effectiveCont.length);
	const availFirst = inner - cleanPrefix.length;

	let rest = cleanText;
	let isFirst = true;

	// If the prefix leaves too little room for meaningful content, put the prefix on its own line
	// so boxLine never truncates characters that pushWrapped already consumed.
	if (cleanPrefix.trim().length > 0 && availFirst < 6) {
		out.push(boxLine(cleanPrefix.trimEnd(), width));
		isFirst = false;
	}

	while (rest.length > 0) {
		const pfx = isFirst ? cleanPrefix : effectiveCont;
		const limit = isFirst ? Math.max(1, availFirst) : contLimit;
		isFirst = false;

		if (rest.length <= limit) {
			out.push(boxLine(`${pfx}${rest}`, width));
			break;
		}
		const slice = rest.slice(0, limit + 1);
		const lastSpace = slice.lastIndexOf(" ");
		if (lastSpace > 0) {
			out.push(boxLine(`${pfx}${rest.slice(0, lastSpace).trimEnd()}`, width));
			rest = rest.slice(lastSpace + 1).trimStart();
		} else {
			out.push(boxLine(`${pfx}${rest.slice(0, limit)}`, width));
			rest = rest.slice(limit);
		}
	}
}

function pushKv(out: string[], label: string, value: string, width: number): void {
	const cleanLabel = sanitizeAscii(label);
	const prefix = `${cleanLabel}: `;
	const contPrefix = prefix.length <= Math.floor((width - 4) / 3) ? " ".repeat(prefix.length) : "  ";
	pushWrapped(out, value, width, prefix, contPrefix);
}

function statusMarker(status: string): string {
	const norm = sanitizeAscii(status).toLowerCase();
	if (norm === "done" || norm === "verified" || norm === "ok") return "[x]";
	if (norm === "working" || norm === "running" || norm === "active") return "[>]";
	if (norm === "failed" || norm === "needs_you" || norm === "aborted" || norm === "error") return "[!]";
	return "[ ]";
}

function formatTurnTool(turn?: number, toolName?: string): string {
	const parts: string[] = [];
	if (turn !== undefined && Number.isFinite(turn)) {
		parts.push(`t${Math.max(0, Math.floor(turn))}`);
	}
	const cleanTool = toolName ? sanitizeAscii(toolName).trim() : "";
	if (cleanTool.length > 0) {
		parts.push(cleanTool);
	}
	return parts.join(" ");
}

function renderFindingLines(out: string[], findings: readonly InspectFinding[], width: number): void {
	for (const f of findings) {
		const sev = sanitizeAscii(f.severity || "INFO").toUpperCase();
		const meta: string[] = [];
		if (f.lens) meta.push(sanitizeAscii(f.lens));
		if (f.file) meta.push(sanitizeAscii(f.file));
		const metaStr = meta.length > 0 ? ` (${meta.join(" | ")})` : "";
		pushWrapped(out, `${f.title}${metaStr}`, width, `[${sev}] `, "  ");
		if (f.detail) {
			pushWrapped(out, f.detail, width, "  ", "  ");
		}
	}
}

function renderInspectLaneLines(out: string[], lanes: readonly InspectLaneSummary[], width: number): void {
	for (const lane of lanes) {
		const marker = statusMarker(lane.status);
		const parts: string[] = [
			`${marker} ${sanitizeAscii(lane.id)}`,
			sanitizeAscii(lane.status),
			`${sanitizeAscii(lane.phase)} r${lane.round}`,
		];
		if (lane.verdict) parts.push(sanitizeAscii(lane.verdict));
		if (lane.needsYouReason) parts.push(`reason=${sanitizeAscii(lane.needsYouReason)}`);
		if (lane.openFindings.length > 0) parts.push(`findings=${lane.openFindings.length}`);
		pushWrapped(out, parts.join(" | "), width, "", "    ");
		if (lane.worktreePath) {
			const br = lane.worktreeBranch ? ` (${sanitizeAscii(lane.worktreeBranch)})` : "";
			pushKv(out, "  worktree", `${lane.worktreePath}${br}`, width);
		}
	}
}

// --- Progress fingerprint -------------------------------------------------------------

/**
 * Deterministic structural/activity fingerprint for live progress deduplication.
 * Includes run/mode/status/phase/round/message, per-seat structural & turn/tool fields,
 * and per-lane status/phase/round/verdict/needsYouReason.
 * Excludes volatile counters (metrics.tokens, inputTokens, outputTokens, elapsedMs, cost).
 */
export function progressFingerprint(p: ProgressProjection): string {
	const canonical = {
		runId: p.runId,
		mode: p.mode,
		status: p.status,
		phase: p.phase,
		round: p.round,
		message: p.message ?? "",
		seats: p.seats.map((s) => ({
			id: s.id,
			role: s.role,
			label: s.label,
			model: s.model,
			status: s.status,
			epistemic: s.epistemic,
			activity: s.activity,
			turn: s.turn ?? null,
			toolName: s.toolName ?? null,
		})),
		lanes: p.lanes
			? p.lanes.map((l) => ({
					id: l.id,
					status: l.status,
					phase: l.phase,
					round: l.round,
					verdict: l.verdict ?? null,
					needsYouReason: l.needsYouReason ?? null,
				}))
			: null,
	};
	return JSON.stringify(canonical);
}

// --- Progress frame rendering ---------------------------------------------------------

interface StageDef {
	label: string;
	phases: readonly string[];
	seatRoles?: readonly string[];
}

const MODE_STAGES: Record<Exclude<RunMode, "parallel_lanes">, readonly StageDef[]> = {
	council: [
		{ label: "Propose", phases: ["recon", "propose"] },
		{ label: "Critique", phases: ["critique"] },
		{ label: "Synthesize", phases: ["synthesize"] },
	],
	review_only: [
		{ label: "Recon", phases: ["recon"], seatRoles: ["recon"] },
		{ label: "Review", phases: ["review"], seatRoles: ["reviewer"] },
		{ label: "Verdict", phases: ["done"] },
	],
	build_review: [
		{ label: "Build", phases: ["recon", "build"], seatRoles: ["builder"] },
		{ label: "Gate", phases: ["gate"], seatRoles: ["gate"] },
		{ label: "Review", phases: ["review"], seatRoles: ["reviewer"] },
		{ label: "Repair/Integrate", phases: ["repair"] },
	],
};

function isSeatDone(status: string): boolean {
	const norm = sanitizeAscii(status).toLowerCase();
	return norm === "done" || norm === "verified" || norm === "ok";
}

function isSeatFailedOrActive(status: string): boolean {
	const norm = sanitizeAscii(status).toLowerCase();
	return (
		norm === "failed" ||
		norm === "needs_you" ||
		norm === "aborted" ||
		norm === "error" ||
		norm === "working" ||
		norm === "running" ||
		norm === "active"
	);
}

function computeTerminalFailureStageMarkers(
	mode: Exclude<RunMode, "parallel_lanes">,
	stages: readonly StageDef[],
	round: number,
	seats: readonly ProgressSeatSnapshot[],
): string[] {
	// Never assert unobserved completion ([x]) on terminal failure.
	if (mode === "council") {
		const councilSeats = seats.filter((s) => sanitizeAscii(s.role).toLowerCase() === "council");
		if (councilSeats.length > 0 && councilSeats.every((s) => isSeatDone(s.status))) {
			// All council seats completed proposals & critiques; failure occurred at synthesis (e.g. clashes).
			return ["[x]", "[x]", "[!]"];
		}
		const reachedCritique =
			round >= 2 ||
			councilSeats.some((s) => /^(critique|ranked)\b/i.test(sanitizeAscii(s.epistemic).trim()));
		if (reachedCritique) {
			// Proposals completed (round >= 2 / critique evidence); failure occurred during Critique.
			return ["[x]", "[!]", "[ ]"];
		}
		// Failure occurred before or during Propose.
		return ["[!]", "[ ]", "[ ]"];
	}

	const markers = stages.map((st) => {
		if (!st.seatRoles || st.seatRoles.length === 0) return "[ ]";
		const matching = seats.filter((s) => st.seatRoles!.includes(sanitizeAscii(s.role).toLowerCase()));
		if (matching.length === 0) return "[ ]";
		if (matching.some((s) => isSeatFailedOrActive(s.status))) return "[!]";
		if (matching.every((s) => isSeatDone(s.status))) return "[x]";
		return "[ ]";
	});

	if (!markers.includes("[!]")) {
		const lastDoneIdx = markers.lastIndexOf("[x]");
		const failIdx = Math.min(stages.length - 1, lastDoneIdx + 1);
		markers[failIdx] = "[!]";
	}
	return markers;
}

function computeLinearStageMarkers(
	mode: Exclude<RunMode, "parallel_lanes">,
	stages: readonly StageDef[],
	phase: string,
	status: string,
	round: number,
	seats: readonly ProgressSeatSnapshot[],
): string[] {
	const normPhase = sanitizeAscii(phase).toLowerCase();
	const normStatus = sanitizeAscii(status).toLowerCase();
	const isFailure = normStatus === "failed" || normStatus === "needs_you" || normStatus === "aborted";
	const isSuccess = normStatus === "verified" || (normPhase === "done" && !isFailure && normStatus !== "running");

	if (isSuccess) {
		return stages.map(() => "[x]");
	}

	if (normPhase === "done") {
		if (isFailure) {
			return computeTerminalFailureStageMarkers(mode, stages, round, seats);
		}
		return stages.map((_, idx) => (idx < stages.length - 1 ? "[x]" : "[>]"));
	}

	let activeIdx = stages.findIndex((st) => st.phases.includes(normPhase));
	if (activeIdx === -1) activeIdx = 0;

	return stages.map((_, idx) => {
		if (idx < activeIdx) return "[x]";
		if (idx === activeIdx) return isFailure ? "[!]" : "[>]";
		return "[ ]";
	});
}

function renderModeDag(out: string[], p: ProgressProjection, width: number): void {
	if (p.mode === "parallel_lanes") {
		const lanes = p.lanes ?? [];
		const total = lanes.length;
		const verified = lanes.filter((l) => sanitizeAscii(l.status).toLowerCase() === "verified").length;
		const anyFailed = lanes.some((l) => {
			const s = sanitizeAscii(l.status).toLowerCase();
			return s === "failed" || s === "needs_you" || s === "aborted";
		});
		const normStatus = sanitizeAscii(p.status).toLowerCase();
		const normPhase = sanitizeAscii(p.phase).toLowerCase();
		const isFailure = normStatus === "failed" || normStatus === "needs_you" || normStatus === "aborted";
		const isSuccess = normStatus === "verified";

		let lanesMarker = "[ ]";
		let integMarker = "[ ]";

		if (isSuccess) {
			lanesMarker = "[x]";
			integMarker = "[x]";
		} else if (anyFailed) {
			lanesMarker = "[!]";
			integMarker = "[ ]";
		} else if (total > 0 && verified === total) {
			lanesMarker = "[x]";
			integMarker = isFailure ? "[!]" : normPhase === "done" ? "[x]" : "[>]";
		} else if (normStatus === "running" || lanes.some((l) => sanitizeAscii(l.status).toLowerCase() === "running")) {
			lanesMarker = "[>]";
			integMarker = "[ ]";
		} else if (isFailure) {
			lanesMarker = "[!]";
			integMarker = "[ ]";
		}

		const countLabel = total > 0 ? ` (${verified}/${total} verified)` : "";
		const flow = `${lanesMarker} Per-Lane Boxes${countLabel} -> ${integMarker} Integration`;
		pushWrapped(out, flow, width, "", "  ");
		return;
	}

	const stages = MODE_STAGES[p.mode];
	const markers = computeLinearStageMarkers(p.mode, stages, p.phase, p.status, p.round, p.seats);
	const flow = stages.map((st, idx) => `${markers[idx]} ${st.label}`).join(" -> ");
	pushWrapped(out, flow, width, "", "  ");
}

function renderProgressSeatLine(out: string[], seat: ProgressSeatSnapshot, width: number): void {
	const marker = statusMarker(seat.status);
	const label = sanitizeAscii(seat.label || seat.id);
	const model = sanitizeAscii(seat.model);
	const tt = formatTurnTool(seat.turn, seat.toolName);
	const activity = sanitizeAscii(seat.activity);
	const epistemic = sanitizeAscii(seat.epistemic);

	const parts: string[] = [`${marker} ${label}`];
	if (model.length > 0) parts.push(model);
	if (tt.length > 0) parts.push(tt);
	if (epistemic.length > 0 && epistemic !== "none") parts.push(epistemic);
	if (activity.length > 0) parts.push(activity);

	pushWrapped(out, parts.join(" | "), width, "", "    ");
}

function renderProgressLaneLine(out: string[], lane: ProgressLaneSnapshot, width: number): void {
	const marker = statusMarker(lane.status);
	const parts: string[] = [
		`${marker} ${sanitizeAscii(lane.id)}`,
		sanitizeAscii(lane.status),
		`${sanitizeAscii(lane.phase)} r${lane.round}`,
	];
	if (lane.verdict) parts.push(sanitizeAscii(lane.verdict));
	if (lane.needsYouReason) parts.push(`reason=${sanitizeAscii(lane.needsYouReason)}`);
	pushWrapped(out, parts.join(" | "), width, "", "    ");
}

export function renderProgressFrame(
	p: ProgressProjection,
	opts?: { width?: number; timestamp?: string },
): string {
	const width = resolveWidth(opts?.width);
	const out: string[] = [];

	const roundLabel = p.maxRepairs > 0 ? `r${p.round}/${p.maxRepairs}` : `r${p.round}`;
	const statusUpper = sanitizeAscii(p.status).toUpperCase();
	const headerParts = [
		`PI-FACTORY [${sanitizeAscii(p.mode)}]`,
		`run:${sanitizeAscii(p.runId)}`,
		statusUpper,
		roundLabel,
	];
	if (opts?.timestamp) {
		headerParts.push(sanitizeAscii(opts.timestamp));
	}

	out.push(hRule(width, "="));
	out.push(boxLine(headerParts.join("  "), width));
	out.push(sectionRule(width, `FLOW (phase: ${sanitizeAscii(p.phase)})`));
	renderModeDag(out, p, width);

	if (p.lanes && p.lanes.length > 0) {
		out.push(sectionRule(width, `LANES (${p.lanes.length})`));
		for (const lane of p.lanes) {
			renderProgressLaneLine(out, lane, width);
		}
	}

	out.push(sectionRule(width, `SEATS (${p.seats.length})`));
	if (p.seats.length === 0) {
		out.push(boxLine("(no seats)", width));
	} else {
		for (const seat of p.seats) {
			renderProgressSeatLine(out, seat, width);
		}
	}

	if (p.message && sanitizeAscii(p.message).trim().length > 0) {
		out.push(sectionRule(width, "STATUS"));
		pushWrapped(out, p.message, width, "", "");
	}

	out.push(hRule(width, "="));
	return out.join("\n");
}

// --- Append-only live progress renderer -----------------------------------------------

export interface LiveProgressRendererOptions {
	write: (chunk: string) => void;
	minIntervalMs?: number;
	heartbeatMs?: number;
	width?: number;
	now?: () => number;
}

export interface LiveProgressRenderer {
	emit(p: ProgressProjection, force?: boolean): boolean;
	flush(): void;
	lastFingerprint(): string | undefined;
}

function structuralPhaseKey(p: ProgressProjection): string {
	return `${p.runId}\0${p.mode}\0${p.status}\0${p.phase}\0${p.round}`;
}

export function createLiveProgressRenderer(opts: LiveProgressRendererOptions): LiveProgressRenderer {
	const write = opts.write;
	const minIntervalMs =
		opts.minIntervalMs !== undefined && Number.isFinite(opts.minIntervalMs)
			? Math.max(0, opts.minIntervalMs)
			: 0;
	const heartbeatMs =
		opts.heartbeatMs !== undefined && Number.isFinite(opts.heartbeatMs)
			? Math.max(0, opts.heartbeatMs)
			: 0;
	const width = resolveWidth(opts.width);
	const now = opts.now ?? (() => Date.now());

	let lastFp: string | undefined;
	let lastEmitAt: number | undefined;
	let lastStructuralKey: string | undefined;
	let pending: ProgressProjection | undefined;
	let emittedAny = false;

	const writeFrame = (p: ProgressProjection, fp: string, t: number): void => {
		const frame = renderProgressFrame(p, { width });
		const prefix = emittedAny ? "\n" : "";
		write(`${prefix}${frame}\n`);
		emittedAny = true;
		lastFp = fp;
		lastEmitAt = t;
		lastStructuralKey = structuralPhaseKey(p);
		pending = undefined;
	};

	return {
		emit(p: ProgressProjection, force = false): boolean {
			const fp = progressFingerprint(p);
			const t = now();
			const sKey = structuralPhaseKey(p);

			if (force || lastFp === undefined) {
				writeFrame(p, fp, t);
				return true;
			}

			if (fp === lastFp) {
				// Latest projection returned to last emitted state; any buffered throttled snapshot is now obsolete.
				pending = undefined;
				const isRunning = sanitizeAscii(p.status).toLowerCase() === "running";
				if (heartbeatMs > 0 && isRunning && lastEmitAt !== undefined && t - lastEmitAt >= heartbeatMs) {
					writeFrame(p, fp, t);
					return true;
				}
				return false;
			}

			const isStructuralChange = sKey !== lastStructuralKey;
			if (!isStructuralChange && minIntervalMs > 0 && lastEmitAt !== undefined && t - lastEmitAt < minIntervalMs) {
				pending = p;
				return false;
			}

			writeFrame(p, fp, t);
			return true;
		},

		flush(): void {
			if (pending === undefined) return;
			const p = pending;
			pending = undefined;
			const fp = progressFingerprint(p);
			if (fp !== lastFp) {
				writeFrame(p, fp, now());
			}
		},

		lastFingerprint(): string | undefined {
			return lastFp;
		},
	};
}

// --- Plan preview renderer ------------------------------------------------------------

export function renderPlanPreviewAscii(preview: PlanPreview, opts?: { width?: number }): string {
	const width = resolveWidth(opts?.width);
	const out: string[] = [];

	out.push(hRule(width, "="));
	out.push(boxLine(`PI-FACTORY PLAN PREVIEW [${sanitizeAscii(preview.mode)}]`, width));
	out.push(hRule(width, "-"));

	pushKv(out, "cwd", preview.cwd, width);
	pushKv(out, "git", preview.isGit ? "yes" : "no", width);
	pushKv(out, "planHash", preview.planHash, width);
	pushKv(out, "taskSha256", preview.taskSha256, width);
	if (preview.checkCommand) {
		pushKv(out, "checkCommand", preview.checkCommand, width);
	}
	if (preview.owns && preview.owns.length > 0) {
		pushKv(out, "owns", preview.owns.join(", "), width);
	}

	if (preview.blocked) {
		out.push(sectionRule(width, "BLOCKED"));
		pushWrapped(out, preview.blocked, width, "[!] ", "    ");
	}

	out.push(sectionRule(width, `SEATS (${preview.seats.length})`));
	if (preview.seats.length === 0) {
		out.push(boxLine("(none)", width));
	} else {
		for (const seat of preview.seats) {
			const base = `${sanitizeAscii(seat.role)}/${sanitizeAscii(seat.label)}: ${sanitizeAscii(seat.resolved)} [${sanitizeAscii(seat.family)}]`;
			const extras: string[] = [];
			if (seat.substituted) {
				const req = seat.requested ? `from ${sanitizeAscii(seat.requested)}` : "substituted";
				extras.push(`SUBSTITUTED ${req}`);
			} else if (seat.requested && seat.requested !== seat.resolved) {
				extras.push(`requested ${sanitizeAscii(seat.requested)}`);
			}
			if (seat.reason) {
				extras.push(`reason: ${sanitizeAscii(seat.reason)}`);
			}
			const line = extras.length > 0 ? `${base} (${extras.join("; ")})` : base;
			pushWrapped(out, line, width, "- ", "  ");
		}
	}

	if (preview.lanes && preview.lanes.length > 0) {
		out.push(sectionRule(width, `LANES (${preview.lanes.length})`));
		for (const lane of preview.lanes) {
			const header = `${sanitizeAscii(lane.id)} | builder: ${sanitizeAscii(lane.builderModel)} | lenses: ${lane.lenses.map(sanitizeAscii).join(", ") || "none"}`;
			pushWrapped(out, header, width, "- ", "  ");
			if (lane.owns.length > 0) {
				pushKv(out, "  owns", lane.owns.join(", "), width);
			}
			if (lane.checkCommand) {
				pushKv(out, "  check", lane.checkCommand, width);
			}
		}
	}

	if (preview.warnings.length > 0) {
		out.push(sectionRule(width, `WARNINGS (${preview.warnings.length})`));
		for (const w of preview.warnings) {
			pushWrapped(out, w, width, "[!] ", "    ");
		}
	}

	out.push(hRule(width, "="));
	return out.join("\n");
}

// --- Final run output renderer --------------------------------------------------------

export function renderRunOutputAscii(output: CliRunOutput, opts?: { width?: number }): string {
	if (output.preview) {
		return renderPlanPreviewAscii(output.preview, opts);
	}

	const width = resolveWidth(opts?.width);
	const out: string[] = [];
	const statusTag = sanitizeAscii(output.status ?? (output.ok ? "ok" : "failed")).toUpperCase();

	out.push(hRule(width, "="));
	out.push(
		boxLine(
			`PI-FACTORY RUN [${sanitizeAscii(output.mode)}]  status:${statusTag}  exit:${output.exitCode}`,
			width,
		),
	);
	out.push(hRule(width, "-"));

	if (output.runId) pushKv(out, "runId", output.runId, width);
	if (output.runDir) pushKv(out, "runDir", output.runDir, width);
	if (output.planHash) pushKv(out, "planHash", output.planHash, width);
	if (output.needsYouReason) pushKv(out, "needsYou", output.needsYouReason, width);
	if (output.councilReportPath) pushKv(out, "councilReport", output.councilReportPath, width);
	if (output.worktreePath) {
		const br = output.worktreeBranch ? ` (${sanitizeAscii(output.worktreeBranch)})` : "";
		pushKv(out, "worktree", `${output.worktreePath}${br}`, width);
	} else if (output.worktreeBranch) {
		pushKv(out, "worktreeBranch", output.worktreeBranch, width);
	}

	if (output.lanes && output.lanes.length > 0) {
		out.push(sectionRule(width, `LANES (${output.lanes.length})`));
		renderInspectLaneLines(out, output.lanes, width);
	}

	if (output.openFindings && output.openFindings.length > 0) {
		out.push(sectionRule(width, `OPEN FINDINGS (${output.openFindings.length})`));
		renderFindingLines(out, output.openFindings, width);
	}

	if (output.summary || output.message) {
		out.push(sectionRule(width, "SUMMARY"));
		if (output.summary) pushWrapped(out, output.summary, width, "", "");
		if (output.message && output.message !== output.summary) {
			pushWrapped(out, output.message, width, "", "");
		}
	}

	out.push(hRule(width, "="));
	return out.join("\n");
}

// --- Inspect result renderer ----------------------------------------------------------

export function renderInspectAscii(result: InspectResult, opts?: { width?: number }): string {
	const width = resolveWidth(opts?.width);
	const out: string[] = [];
	const statusUpper = sanitizeAscii(result.status).toUpperCase();

	out.push(hRule(width, "="));
	out.push(
		boxLine(
			`PI-FACTORY INSPECT [${sanitizeAscii(result.mode)}]  ${statusUpper}  phase:${sanitizeAscii(result.phase)} r${result.round}`,
			width,
		),
	);

	if (result.staleLease) {
		const lease = result.staleLease;
		out.push(sectionRule(width, "WARNING: STALE LEASE DETECTED"));
		pushWrapped(
			out,
			`pid=${lease.pid} mode=${lease.mode} startedAt=${lease.startedAt}${lease.runId ? ` runId=${lease.runId}` : ""}`,
			width,
			"[!] ",
			"    ",
		);
		pushKv(out, "  repoRoot", lease.repoRoot, width);
		if (lease.activeWorktreePaths && lease.activeWorktreePaths.length > 0) {
			pushKv(out, "  worktrees", lease.activeWorktreePaths.join(", "), width);
		}
		out.push(hRule(width, "-"));
	} else {
		out.push(hRule(width, "-"));
	}

	pushKv(out, "runId", result.runId, width);
	pushKv(out, "runDir", result.runDir, width);
	pushKv(out, "cwd", result.cwd, width);
	pushKv(out, "repoRoot", result.repoRoot, width);
	if (result.needsYouReason) pushKv(out, "needsYou", result.needsYouReason, width);
	if (result.councilReportPath) pushKv(out, "councilReport", result.councilReportPath, width);
	if (result.worktreePath) {
		const br = result.worktreeBranch ? ` (${sanitizeAscii(result.worktreeBranch)})` : "";
		pushKv(out, "worktree", `${result.worktreePath}${br}`, width);
	} else if (result.worktreeBranch) {
		pushKv(out, "worktreeBranch", result.worktreeBranch, width);
	}
	if (result.message) pushKv(out, "message", result.message, width);

	out.push(sectionRule(width, `SEATS (${result.seats.length})`));
	if (result.seats.length === 0) {
		out.push(boxLine("(no seats)", width));
	} else {
		for (const seat of result.seats) {
			const marker = statusMarker(seat.status);
			const tt = formatTurnTool(seat.turn, seat.toolName);
			const parts: string[] = [`${marker} ${sanitizeAscii(seat.label || seat.id)}`];
			if (seat.model) parts.push(sanitizeAscii(seat.model));
			if (tt.length > 0) parts.push(tt);
			if (seat.epistemic && seat.epistemic !== "none") parts.push(sanitizeAscii(seat.epistemic));
			if (seat.activity) parts.push(sanitizeAscii(seat.activity));
			pushWrapped(out, parts.join(" | "), width, "", "    ");
		}
	}

	if (result.lanes && result.lanes.length > 0) {
		out.push(sectionRule(width, `LANES (${result.lanes.length})`));
		renderInspectLaneLines(out, result.lanes, width);
	}

	if (result.changedPaths && result.changedPaths.length > 0) {
		out.push(sectionRule(width, `CHANGED PATHS (${result.changedPaths.length})`));
		for (const p of result.changedPaths) {
			pushWrapped(out, p, width, "- ", "  ");
		}
	}

	if (result.openFindings.length > 0) {
		out.push(sectionRule(width, `OPEN FINDINGS (${result.openFindings.length})`));
		renderFindingLines(out, result.openFindings, width);
	}

	out.push(hRule(width, "="));
	return out.join("\n");
}

// --- Error envelope renderer ----------------------------------------------------------

export function renderErrorAscii(err: CliErrorEnvelope, opts?: { width?: number }): string {
	const width = resolveWidth(opts?.width);
	const out: string[] = [];

	out.push(hRule(width, "="));
	out.push(boxLine(`PI-FACTORY ERROR  exit:${err.exitCode}  code:${sanitizeAscii(err.code)}`, width));
	out.push(hRule(width, "-"));
	pushKv(out, "message", err.message, width);
	if (err.detail) {
		pushKv(out, "detail", err.detail, width);
	}
	out.push(hRule(width, "="));
	return out.join("\n");
}
