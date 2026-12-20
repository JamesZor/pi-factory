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
	WorkflowApproveView,
	WorkflowCancelView,
	WorkflowGraphEdgeView,
	WorkflowGraphNodeView,
	WorkflowListView,
	WorkflowPreviewView,
	WorkflowReconcileAction,
	WorkflowReconcileView,
	WorkflowRetainedLeaseView,
	WorkflowRunView,
	WorkflowStatusView,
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

// --- Workflow ASCII renderers (E5-08) -------------------------------------------------

function formatPortMap(ports: Record<string, string>): string {
	const entries = Object.keys(ports)
		.sort()
		.map((k) => `${sanitizeAscii(k)}:${sanitizeAscii(ports[k]!)}`);
	return entries.length > 0 ? entries.join(", ") : "(none)";
}

function pushGraphLines(
	out: string[],
	nodes: readonly WorkflowGraphNodeView[],
	edges: readonly WorkflowGraphEdgeView[],
	width: number,
	indent = "",
): void {
	if (nodes.length === 0) {
		out.push(boxLine(`${indent}(no nodes)`, width));
	} else {
		for (const n of nodes) {
			const detail = n.detail ? ` (${sanitizeAscii(n.detail)})` : "";
			pushWrapped(out, `[${sanitizeAscii(n.id)}] ${sanitizeAscii(n.kind)}${detail}`, width, indent, `${indent}  `);
		}
	}
	if (edges.length > 0) {
		out.push(boxLine(`${indent}edges:`, width));
		for (const e of edges) {
			const opts: string[] = [];
			if (e.when && e.when !== "always") opts.push(`when=${sanitizeAscii(e.when)}`);
			if (e.onSkipped && e.onSkipped !== "skip") opts.push(`onSkipped=${sanitizeAscii(e.onSkipped)}`);
			const suffix = opts.length > 0 ? ` [${opts.join(", ")}]` : "";
			pushWrapped(out, `${sanitizeAscii(e.from)} -> ${sanitizeAscii(e.to)}${suffix}`, width, `${indent}  `, `${indent}    `);
		}
	}
}

export function renderWorkflowListAscii(view: WorkflowListView, opts?: { width?: number }): string {
	const width = resolveWidth(opts?.width);
	const out: string[] = [];

	out.push(hRule(width, "="));
	out.push(boxLine("PI-FACTORY WORKFLOW LIST", width));
	out.push(hRule(width, "-"));
	pushKv(out, "repo", view.repoRoot, width);
	pushKv(out, "repoId", view.repoId, width);
	pushKv(out, "rev", view.commitSha ? `${view.rev} (${view.commitSha.slice(0, 12)})` : view.rev, width);
	pushKv(out, "store", view.storeInitialized ? "initialized" : "not initialized (run init before approve)", width);

	out.push(sectionRule(width, `WORKFLOWS (${view.workflows.length})`));
	if (view.workflows.length === 0) {
		out.push(boxLine("(no project workflows found in .factory/workflows/)", width));
	} else {
		for (const wf of view.workflows) {
			const flags: string[] = [wf.source === "committed" ? "committed" : "untracked"];
			if (wf.dirty) flags.push("dirty");
			if (!wf.valid) flags.push("invalid");
			if (wf.isolation) flags.push(wf.isolation);
			pushWrapped(out, `${wf.id} [${flags.join(", ")}]`, width, "- ", "  ");
			if (wf.label) pushWrapped(out, wf.label, width, "  ", "  ");
			if (wf.error) pushWrapped(out, `error: ${wf.error}`, width, "  ", "  ");
		}
	}

	out.push(sectionRule(width, `RECORDED FLOWS (${view.flows.length})`));
	if (view.flows.length === 0) {
		out.push(boxLine("(no recorded workflow flows)", width));
	} else {
		for (const f of view.flows) {
			const parts = [
				f.flowId,
				f.workflowId,
				`eff=${f.effectiveStatus}`,
				`rec=${f.recordedStatus}`,
				`art=${f.artifactsState}`,
				`own=${f.ownershipState}`,
			];
			if (f.retainedLeases > 0) parts.push(`leases=${f.retainedLeases}`);
			if (f.uncertainAttempts > 0) parts.push(`uncertain=${f.uncertainAttempts}`);
			if (f.cancelRequested) parts.push(`cancel=${f.teardownState}`);
			pushWrapped(out, parts.join(" | "), width, "- ", "  ");
		}
	}

	out.push(boxLine("Note: listing is read-only and never authorizes execution.", width));
	out.push(hRule(width, "="));
	return out.join("\n");
}

export function renderWorkflowPreviewAscii(view: WorkflowPreviewView, opts?: { width?: number }): string {
	const width = resolveWidth(opts?.width);
	const out: string[] = [];

	out.push(hRule(width, "="));
	out.push(boxLine(`WORKFLOW PREVIEW: ${sanitizeAscii(view.workflowId)}`, width));
	out.push(hRule(width, "-"));
	pushKv(out, "repo", view.repoRoot, width);
	pushKv(out, "repoId", view.repoId, width);
	pushKv(out, "rev", view.requestedRev, width);
	pushKv(out, "commit", view.commitSha, width);
	pushKv(out, "isol", view.isolation, width);
	pushKv(out, "bundle", view.bundleSha256, width);
	pushKv(out, "wf", view.workflowSha256, width);
	pushKv(out, "policy", view.policySha256, width);
	pushKv(out, "polPath", view.policyPath, width);

	const authLabel = view.authorization.ok
		? `AUTHORIZED (receipt ${view.authorization.receiptId ?? "?"})`
		: `NOT AUTHORIZED (${view.authorization.code ?? "unapproved"}: ${view.authorization.message ?? "approval required"})`;
	pushKv(out, "auth", authLabel, width);

	out.push(sectionRule(width, "PINNING & REAPPROVAL"));
	pushWrapped(out, view.pinningNote, width, "", "");
	if (view.reapprovalTriggers.length > 0) {
		pushWrapped(out, `Reapproval triggers: ${view.reapprovalTriggers.join("; ")}`, width, "", "  ");
	}

	out.push(sectionRule(width, "GRAPH"));
	pushKv(out, "inputs", formatPortMap(view.inputs), width);
	pushKv(out, "outputs", formatPortMap(view.outputs), width);
	pushGraphLines(out, view.graph.nodes, view.graph.edges, width);
	for (const sg of view.graph.subgraphs) {
		pushWrapped(out, `subgraph ${sg.id}: ${sg.label}`, width, "  ", "    ");
		pushWrapped(out, `in: ${formatPortMap(sg.inputs)} | out: ${formatPortMap(sg.outputs)}`, width, "    ", "    ");
		if (sg.repeatSummary) {
			for (const line of sg.repeatSummary) {
				pushWrapped(out, line, width, "    ", "      ");
			}
		}
		pushGraphLines(out, sg.nodes, sg.edges, width, "    ");
	}

	out.push(sectionRule(width, `REACHABLE SPECS (${view.requiredSpecApprovals.length})`));
	for (const spec of view.requiredSpecApprovals) {
		const mark = spec.approved ? "[approved]" : "[needs-approval]";
		pushWrapped(out, `${mark} ${spec.kind} ${spec.id} (${spec.relPath})`, width, "", "  ");
		pushWrapped(out, `sha256: ${spec.sha256}`, width, "  ", "  ");
	}

	out.push(sectionRule(width, `REACHABLE FILES (${view.files.length})`));
	for (const f of view.files) {
		pushWrapped(out, `[${f.role}] ${f.relPath} (${f.bytes}B, mode=${f.mode})`, width, "", "  ");
		pushWrapped(out, `sha256: ${f.sha256}`, width, "  ", "  ");
	}

	out.push(sectionRule(width, `ADAPTERS & ROLES (${view.adapters.length})`));
	if (view.adapters.length === 0) {
		out.push(boxLine("(no declarative adapters)", width));
	} else {
		for (const a of view.adapters) {
			const res = a.resource ? `${a.resource}(cap=${a.capacity ?? 1})` : "none";
			const prompt = a.maxPromptBytes !== undefined ? ` maxPrompt=${a.maxPromptBytes}B` : "";
			const stdio = a.maxStdioBytes !== undefined ? ` maxStdio=${a.maxStdioBytes}B` : "";
			pushWrapped(
				out,
				`${a.id} [${a.kind}] target=${a.executableOrRole} res=${res} timeout=${a.timeoutMs}ms maxOut=${a.maxOutputBytes}B${prompt}${stdio} replay=${a.replayPolicy}`,
				width,
				"- ",
				"  ",
			);
			if (a.kind === "command") {
				if (a.scriptRelPath) {
					pushWrapped(
						out,
						`script=${a.scriptRelPath} runtime=${a.runtimeId ?? "node"}`,
						width,
						"  ",
						"    ",
					);
				}
				const argvStr = a.args && a.args.length > 0
					? a.args.map((arg) => JSON.stringify(sanitizeAscii(arg))).join(" ")
					: "(none)";
				pushWrapped(out, `args: ${argvStr}`, width, "  ", "    ");
				if (a.rejectExitCodes && a.rejectExitCodes.length > 0) {
					pushWrapped(out, `reject=[${a.rejectExitCodes.join(",")}]`, width, "  ", "    ");
				}
			} else if (a.kind === "agent") {
				const roleParts: string[] = [];
				if (a.role) roleParts.push(`role=${a.role}`);
				if (a.runner) roleParts.push(`runner=${a.runner}`);
				if (a.model) roleParts.push(`model=${a.model}`);
				if (roleParts.length > 0) {
					pushWrapped(out, roleParts.join(" "), width, "  ", "    ");
				}
				if (a.promptRelPath) {
					pushWrapped(out, `prompt=${a.promptRelPath}`, width, "  ", "    ");
				}
				if (a.envAllowlist && a.envAllowlist.length > 0) {
					pushWrapped(out, `envAllow=[${a.envAllowlist.join(",")}]`, width, "  ", "    ");
				}
			}
			if (a.inputs || a.outputs) {
				pushWrapped(
					out,
					`in: ${formatPortMap(a.inputs ?? {})} | out: ${formatPortMap(a.outputs ?? {})}`,
					width,
					"  ",
					"    ",
				);
			}
			pushWrapped(out, `specSha: ${a.specSha256}`, width, "  ", "  ");
		}
	}
	const pinnedRoles = Object.keys(view.pinnedAgentBinaries).sort();
	if (pinnedRoles.length > 0) {
		out.push(boxLine("pinned agent binaries:", width));
		for (const role of pinnedRoles) {
			pushKv(out, `  ${role}`, view.pinnedAgentBinaries[role]!, width);
		}
	}

	out.push(sectionRule(width, "EFFECTIVE LIMITS"));
	const lim = view.effectiveLimits;
	pushWrapped(
		out,
		`maxConcurrency=${lim.maxConcurrency ?? "?"} maxTotalExpansions=${lim.maxTotalExpansions ?? "?"} maxDepth=${lim.maxDepth ?? "?"} maxArtifactBytes=${lim.maxArtifactBytes ?? "?"}`,
		width,
		"",
		"  ",
	);

	out.push(hRule(width, "="));
	return out.join("\n");
}

export function renderWorkflowApproveAscii(view: WorkflowApproveView, opts?: { width?: number }): string {
	const width = resolveWidth(opts?.width);
	const out: string[] = [];

	out.push(hRule(width, "="));
	out.push(boxLine(`WORKFLOW APPROVED: ${sanitizeAscii(view.workflowId)}`, width));
	out.push(hRule(width, "-"));
	pushKv(out, "repoId", view.repoId, width);
	pushKv(out, "commit", view.commitSha, width);
	pushKv(out, "bundle", view.bundleSha256, width);
	pushKv(out, "wf", view.workflowSha256, width);
	pushKv(out, "policy", view.policySha256, width);
	pushKv(out, "rcptId", view.receiptId, width);
	pushKv(out, "rcptMode", view.receiptReused ? "reused existing valid receipt" : "issued new receipt", width);
	pushKv(out, "rcpt", view.receiptDigest, width);
	pushKv(out, "at", view.approvedAt, width);
	if (view.expiresAt) pushKv(out, "expires", view.expiresAt, width);
	pushKv(out, "rcptDir", view.receiptsDir, width);
	out.push(sectionRule(width, `TRACKED SPECS (${view.approvedSpecs.length})`));
	for (const s of view.approvedSpecs) {
		const status = s.newlyApproved ? "approved now" : "already approved";
		pushWrapped(out, `${s.kind} ${s.id} [${status}]`, width, "- ", "  ");
	}
	out.push(boxLine("No git commit or branch change was performed.", width));
	out.push(hRule(width, "="));
	return out.join("\n");
}

export function renderWorkflowRunAscii(view: WorkflowRunView, opts?: { width?: number }): string {
	const width = resolveWidth(opts?.width);
	const out: string[] = [];

	out.push(hRule(width, "="));
	out.push(boxLine(`WORKFLOW RUN: ${sanitizeAscii(view.workflowId)}  status:${sanitizeAscii(view.status)}`, width));
	out.push(hRule(width, "-"));
	pushKv(out, "flowId", view.flowId, width);
	pushKv(out, "exit", String(view.exitCode), width);
	pushKv(out, "commit", view.commitSha, width);
	pushKv(out, "bundle", view.bundleSha256, width);
	pushKv(out, "policy", view.policySha256, width);
	pushKv(out, "rcpt", view.receiptDigest, width);
	pushKv(out, "artDir", view.artifactsDir, width);
	pushKv(out, "ckpt", view.checkpointPath, width);
	if (view.error) {
		pushKv(out, "error", view.error, width);
	}
	if (view.issues.length > 0) {
		out.push(sectionRule(width, `ISSUES (${view.issues.length})`));
		for (const issue of view.issues) {
			const node = issue.nodeId ? ` [${issue.nodeId}]` : "";
			pushWrapped(out, `${issue.code}${node}: ${issue.message}`, width, "- ", "  ");
		}
	}
	out.push(sectionRule(width, `OUTPUTS (${view.outputs.length})`));
	if (view.outputs.length === 0) {
		out.push(boxLine("(no outputs)", width));
	} else {
		for (const o of view.outputs) {
			const size = o.bytes !== undefined ? ` (${o.bytes}B)` : "";
			pushWrapped(out, `${o.port}: ${o.kind}${size} ${o.path}`, width, "- ", "  ");
			pushWrapped(out, `sha256: ${o.sha256}`, width, "  ", "  ");
			if (o.summary) pushWrapped(out, `summary: ${o.summary}`, width, "  ", "  ");
		}
	}
	out.push(hRule(width, "="));
	return out.join("\n");
}

function pushLeaseSummaryLines(out: string[], leases: readonly WorkflowRetainedLeaseView[], width: number): void {
	for (const l of leases) {
		const pidInfo = l.childPid !== undefined || l.childPgid !== undefined
			? `pid=${l.childPid ?? "?"}/pgid=${l.childPgid ?? "?"}`
			: "pid=unknown";
		const flags: string[] = [`live=${l.liveness}`];
		if (l.uncertain) flags.push("uncertain");
		if (l.terminalAttempt) flags.push("terminal-attempt");
		if (l.spawnState) flags.push(`spawn=${l.spawnState}`);
		pushWrapped(
			out,
			`${l.resourceName}[${l.slotIndex}/${l.capacity}] lease=${l.leaseId} attempt=${l.attemptId} ${pidInfo} ${flags.join(" ")}`,
			width,
			"- ",
			"  ",
		);
		if (l.reason) pushWrapped(out, `reason: ${l.reason}`, width, "  ", "  ");
	}
}

export function renderWorkflowStatusAscii(view: WorkflowStatusView, opts?: { width?: number }): string {
	const width = resolveWidth(opts?.width);
	const out: string[] = [];

	out.push(hRule(width, "="));
	out.push(boxLine(`WORKFLOW STATUS: ${sanitizeAscii(view.flowId)}`, width));
	out.push(hRule(width, "-"));
	pushKv(out, "wfId", view.workflowId, width);
	pushKv(out, "eff", view.effectiveStatus, width);
	pushKv(out, "rec", view.recordedStatus, width);
	if (view.effectiveStatus === "completed_corrupt") {
		out.push(boxLine("! WARNING: RECORDED COMPLETED BUT ARTIFACT/EVIDENCE CHECK FAILED", width));
	} else if (view.effectiveStatus === "completed_unverified") {
		out.push(boxLine("! NOTICE: RECORDED COMPLETED BUT NOT FULLY VERIFIED", width));
	} else if (view.effectiveStatus === "orphaned") {
		out.push(boxLine("! WARNING: ORPHANED FLOW (OWNER DEAD, NOT A HEALTHY RUNNING FLOW)", width));
	} else if (view.effectiveStatus === "ownership_unknown") {
		out.push(boxLine("! WARNING: FLOW OWNERSHIP LIVENESS UNKNOWN", width));
	}
	if (view.commitSha) pushKv(out, "commit", view.commitSha, width);
	if (view.bundleSha256) pushKv(out, "bundle", view.bundleSha256, width);
	if (view.policySha256) pushKv(out, "policy", view.policySha256, width);
	if (view.receiptDigest) pushKv(out, "rcpt", view.receiptDigest, width);
	pushKv(out, "updated", view.updatedAt, width);
	pushKv(out, "artDir", view.artifactsDir, width);
	pushKv(out, "ckpt", view.checkpointPath, width);

	out.push(sectionRule(width, "OWNERSHIP & TEARDOWN"));
	const ownParts = [`state=${view.ownership.state}`];
	if (view.ownership.pid !== undefined) ownParts.push(`pid=${view.ownership.pid}`);
	if (view.ownership.host) ownParts.push(`host=${view.ownership.host}`);
	if (view.ownership.isCurrentProcess) ownParts.push("self");
	if (view.ownership.reason) ownParts.push(`reason=${view.ownership.reason}`);
	pushKv(out, "owner", ownParts.join(" "), width);

	const tdParts = [`requested=${view.teardown.requested}`, `state=${view.teardown.state}`];
	if (view.teardown.reason) tdParts.push(`reason=${view.teardown.reason}`);
	if (view.teardown.requestedBy) tdParts.push(`by=${view.teardown.requestedBy}`);
	pushKv(out, "cancel", tdParts.join(" "), width);
	if (view.teardown.unconfirmedReasons.length > 0) {
		pushKv(out, "pending", view.teardown.unconfirmedReasons.join(", "), width);
	}

	out.push(sectionRule(width, "ARTIFACT INTEGRITY"));
	pushKv(
		out,
		"state",
		`${view.artifacts.state} (inputs ${view.artifacts.verifiedInputs}/${view.artifacts.checkedInputs}, outputs ${view.artifacts.verifiedOutputs}/${view.artifacts.checkedOutputs})`,
		width,
	);
	for (const r of view.artifacts.unverifiedReasons) {
		pushWrapped(out, `unverified: ${r}`, width, "- ", "  ");
	}
	for (const issue of view.artifacts.issues) {
		pushWrapped(out, `[${issue.scope}] ${issue.name} (${issue.code}): ${issue.message}`, width, "! ", "  ");
	}

	out.push(sectionRule(width, `RETAINED CAPACITY (${view.retainedCapacity.count})`));
	if (view.retainedCapacity.count === 0) {
		out.push(boxLine("(no retained resource slot leases)", width));
	} else {
		pushWrapped(
			out,
			`resources=[${view.retainedCapacity.resources.join(",")}] uncertain=${view.retainedCapacity.uncertainCount} unresolved=${view.retainedCapacity.unresolvedCount} live=${view.retainedCapacity.liveCount} exitedTerminal=${view.retainedCapacity.exitedTerminalCount}`,
			width,
			"",
			"  ",
		);
		pushLeaseSummaryLines(out, view.retainedCapacity.leases, width);
	}

	if (view.processIdentity.entries.length > 0) {
		out.push(sectionRule(width, `PROCESS IDENTITY (${view.processIdentity.entries.length})`));
		pushWrapped(
			out,
			`live=${view.processIdentity.liveCount} unknown=${view.processIdentity.unknownCount} unresolved=${view.processIdentity.unresolvedCount} exited=${view.processIdentity.exitedCount}`,
			width,
			"",
			"  ",
		);
		for (const e of view.processIdentity.entries) {
			const pidStr = e.pid !== undefined || e.pgid !== undefined ? `pid=${e.pid ?? "?"}/pgid=${e.pgid ?? "?"}` : "pid=none";
			pushWrapped(
				out,
				`[${e.source}] node=${e.nodeKey ?? "?"} attempt=${e.attemptId} live=${e.liveness} spawn=${e.spawnState ?? "unknown"} ${pidStr}`,
				width,
				"- ",
				"  ",
			);
			if (e.reason) pushWrapped(out, `reason: ${e.reason}`, width, "  ", "  ");
		}
	}

	if (view.openAttempts.length > 0 || view.uncertainAttempts.length > 0) {
		out.push(sectionRule(width, `ATTEMPTS (open=${view.openAttempts.length}, uncertain=${view.uncertainAttempts.length})`));
		const seen = new Set<string>();
		for (const a of [...view.uncertainAttempts, ...view.openAttempts]) {
			if (seen.has(a.attemptId)) continue;
			seen.add(a.attemptId);
			const flags = [a.status];
			if (a.effectUncertain) flags.push("effect_uncertain");
			if (a.spawnState) flags.push(`spawn=${a.spawnState}`);
			if (a.pid !== undefined) flags.push(`pid=${a.pid}`);
			if (a.errorCode) flags.push(`err=${a.errorCode}`);
			pushWrapped(out, `node=${a.nodeKey} attempt=${a.attemptId} [${flags.join(" ")}]`, width, "- ", "  ");
		}
	}

	if (view.inputs.length > 0) {
		out.push(sectionRule(width, `INPUTS (${view.inputs.length})`));
		for (const inp of view.inputs) {
			const size = inp.bytes !== undefined ? ` (${inp.bytes}B)` : "";
			pushWrapped(out, `${inp.port}: ${inp.kind}${size} ${inp.path}`, width, "- ", "  ");
			pushWrapped(out, `sha256: ${inp.sha256}`, width, "  ", "  ");
		}
	}

	if (view.outputs.length > 0) {
		out.push(sectionRule(width, `OUTPUTS (${view.outputs.length})`));
		for (const o of view.outputs) {
			const size = o.bytes !== undefined ? ` (${o.bytes}B)` : "";
			pushWrapped(out, `${o.nodeId}.${o.port}: ${o.kind}${size} ${o.path}`, width, "- ", "  ");
			pushWrapped(out, `sha256: ${o.sha256}`, width, "  ", "  ");
			if (o.summary) pushWrapped(out, `summary: ${o.summary}`, width, "  ", "  ");
		}
	}

	out.push(boxLine("Note: status is read-only and NOT execution authorization.", width));
	out.push(hRule(width, "="));
	return out.join("\n");
}

export function renderWorkflowStatusListAscii(views: readonly WorkflowStatusView[], opts?: { width?: number }): string {
	const width = resolveWidth(opts?.width);
	const out: string[] = [];

	out.push(hRule(width, "="));
	out.push(boxLine(`WORKFLOW FLOWS (${views.length})`, width));
	out.push(hRule(width, "-"));
	if (views.length === 0) {
		out.push(boxLine("(no recorded workflow flows)", width));
	} else {
		for (const v of views) {
			const parts = [
				v.flowId,
				v.workflowId,
				`eff=${v.effectiveStatus}`,
				`rec=${v.recordedStatus}`,
				`art=${v.artifacts.state}`,
				`own=${v.ownership.state}`,
			];
			if (v.retainedCapacity.count > 0) parts.push(`leases=${v.retainedCapacity.count}`);
			if (v.uncertainAttempts.length > 0) parts.push(`uncertain=${v.uncertainAttempts.length}`);
			if (v.teardown.requested) parts.push(`cancel=${v.teardown.state}`);
			pushWrapped(out, parts.join(" | "), width, "- ", "  ");
		}
	}
	out.push(boxLine("Note: status is read-only and NOT execution authorization.", width));
	out.push(hRule(width, "="));
	return out.join("\n");
}

export function renderWorkflowCancelAscii(view: WorkflowCancelView, opts?: { width?: number }): string {
	const width = resolveWidth(opts?.width);
	const out: string[] = [];

	out.push(hRule(width, "="));
	out.push(boxLine(`WORKFLOW CANCEL: ${sanitizeAscii(view.flowId)}`, width));
	out.push(hRule(width, "-"));
	pushKv(out, "cancelled", String(view.cancelled), width);
	pushKv(out, "already", String(view.alreadyCancelled), width);
	pushKv(out, "owner", view.activeOwnerDetected ? "active (cancellation requested; awaiting teardown)" : "none detected", width);
	if (view.reason) pushKv(out, "reason", view.reason, width);
	if (view.requestedAt) pushKv(out, "at", view.requestedAt, width);
	if (view.requestedBy) pushKv(out, "by", view.requestedBy, width);
	out.push(hRule(width, "="));
	return out.join("\n");
}

export function renderWorkflowReconcilePromptAscii(
	args: {
		flowId: string;
		workflowId: string;
		effectiveStatus: string;
		recordedStatus: string;
		ownershipState: string;
		nodeKey: string;
		attemptId: string;
		attemptStatus: string;
		spawnState?: string;
		pid?: number;
		pgid?: number;
		effectUncertain?: boolean;
		errorCode?: string;
		action: WorkflowReconcileAction;
		note: string;
		matchedLeases: readonly WorkflowRetainedLeaseView[];
		confirmPhrase: string;
	},
	opts?: { width?: number },
): string {
	const width = resolveWidth(opts?.width);
	const out: string[] = [];

	out.push(hRule(width, "="));
	out.push(boxLine("HUMAN RECONCILIATION CONFIRMATION", width));
	out.push(hRule(width, "-"));
	pushKv(out, "flowId", args.flowId, width);
	pushKv(out, "wfId", args.workflowId, width);
	pushKv(out, "status", `eff=${args.effectiveStatus} rec=${args.recordedStatus} own=${args.ownershipState}`, width);
	pushKv(out, "node", args.nodeKey, width);
	pushKv(out, "attempt", args.attemptId, width);
	pushKv(out, "attStat", `${args.attemptStatus}${args.effectUncertain ? " (effect_uncertain)" : ""}`, width);
	pushKv(out, "spawn", `${args.spawnState ?? "unknown"} pid=${args.pid ?? "?"} pgid=${args.pgid ?? "?"}`, width);
	if (args.errorCode) pushKv(out, "errCode", args.errorCode, width);
	pushKv(out, "action", args.action, width);
	pushKv(out, "note", args.note, width);
	out.push(sectionRule(width, `MATCHED LEASES (${args.matchedLeases.length})`));
	if (args.matchedLeases.length === 0) {
		out.push(boxLine("(no retained leases matched this attempt)", width));
	} else {
		pushLeaseSummaryLines(out, args.matchedLeases, width);
	}
	out.push(sectionRule(width, "SAFETY"));
	pushWrapped(
		out,
		"No force release or automatic replay. Manager refuses release while any child is alive or child liveness is unknown.",
		width,
		"",
		"",
	);
	pushWrapped(out, `To confirm, type exactly: ${args.confirmPhrase}`, width, "", "");
	out.push(hRule(width, "="));
	return out.join("\n");
}

export function renderWorkflowReconcileAscii(view: WorkflowReconcileView, opts?: { width?: number }): string {
	const width = resolveWidth(opts?.width);
	const out: string[] = [];

	out.push(hRule(width, "="));
	out.push(boxLine(`WORKFLOW RECONCILED: ${sanitizeAscii(view.flowId)}`, width));
	out.push(hRule(width, "-"));
	pushKv(out, "node", view.nodeKey, width);
	pushKv(out, "attempt", view.attemptId, width);
	pushKv(out, "action", view.action, width);
	pushKv(out, "attStat", view.attemptStatus, width);
	pushKv(out, "flowStat", view.flowStatus, width);
	pushKv(out, "leases", view.reconciledLeaseIds.length > 0 ? view.reconciledLeaseIds.join(", ") : "(none)", width);
	pushKv(out, "note", view.note, width);
	out.push(boxLine("No automatic replay was performed.", width));
	out.push(hRule(width, "="));
	return out.join("\n");
}
