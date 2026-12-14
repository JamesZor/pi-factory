/**
 * pi-factory — append-only per-seat model metrics JSONL store and folded scorecard.
 *
 * Pure Node stdlib only (no host `@earendil-works/pi-*` or `typebox` imports).
 *
 * File (overridable via options or env for tests):
 * - Metrics: `~/.pi/agent/factory-model-metrics.jsonl` (`PI_FACTORY_METRICS_PATH`)
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { sanitizeLine } from "../sanitize.ts";
import type {
	Family,
	ModelMetricEvent,
	ModelNote,
	ModelScorecard,
	RunnerStatus,
	SeatRole,
	Verdict,
} from "../types.ts";

export const DEFAULT_METRICS_PATH_ENV = "PI_FACTORY_METRICS_PATH";
export const MAX_METRIC_LINE_BYTES = 8192;

export interface AppendSeatMetricOptions {
	metricsPath?: string;
	env?: NodeJS.ProcessEnv;
}

export interface LoadSeatMetricsOptions {
	metricsPath?: string;
	sinceMs?: number;
	env?: NodeJS.ProcessEnv;
}

export interface SummarizeMetricsOptions {
	role?: SeatRole;
}

const VALID_FAMILIES = new Set<Family>(["anthropic", "openai", "google", "unknown"]);
const VALID_ROLES = new Set<SeatRole>(["recon", "builder", "gate", "reviewer", "council"]);
const VALID_STATUSES = new Set<RunnerStatus>(["ok", "quota_paused", "error", "timeout", "aborted"]);
const VALID_VERDICTS = new Set<Verdict>(["APPROVED", "APPROVED_WITH_NOTES", "REQUEST_CHANGES"]);

function isPlainRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function compareAscii(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function isNonNegativeFinite(v: unknown): v is number {
	return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

/** Resolve default metrics JSONL path (`$PI_FACTORY_METRICS_PATH` or `~/.pi/agent/factory-model-metrics.jsonl`). */
export function defaultMetricsPath(env: NodeJS.ProcessEnv = process.env): string {
	const fromEnv = env[DEFAULT_METRICS_PATH_ENV]?.trim();
	if (fromEnv) return fromEnv;
	return path.join(os.homedir(), ".pi", "agent", "factory-model-metrics.jsonl");
}

function normalizeMetricEvent(raw: unknown): ModelMetricEvent | undefined {
	if (!isPlainRecord(raw)) return undefined;

	const timestamp = typeof raw.timestamp === "string" ? raw.timestamp.trim() : "";
	if (!timestamp || !Number.isFinite(Date.parse(timestamp))) return undefined;

	const runId = typeof raw.runId === "string" ? sanitizeLine(raw.runId, 128) : "";
	const model = typeof raw.model === "string" ? sanitizeLine(raw.model, 256) : "";
	const runnerId = typeof raw.runnerId === "string" ? sanitizeLine(raw.runnerId, 64) : "";
	if (!runId || !model || !runnerId) return undefined;

	if (typeof raw.family !== "string" || !VALID_FAMILIES.has(raw.family as Family)) return undefined;
	if (typeof raw.role !== "string" || !VALID_ROLES.has(raw.role as SeatRole)) return undefined;
	if (typeof raw.status !== "string" || !VALID_STATUSES.has(raw.status as RunnerStatus)) return undefined;
	if (!isNonNegativeFinite(raw.durationMs)) return undefined;

	const out: ModelMetricEvent = {
		timestamp,
		runId,
		model,
		runnerId,
		family: raw.family as Family,
		role: raw.role as SeatRole,
		status: raw.status as RunnerStatus,
		durationMs: raw.durationMs,
	};

	if (typeof raw.parseError === "boolean") out.parseError = raw.parseError;
	if (typeof raw.dirtyMutation === "boolean") out.dirtyMutation = raw.dirtyMutation;
	if (typeof raw.quotaPaused === "boolean") out.quotaPaused = raw.quotaPaused;
	if (isNonNegativeFinite(raw.turns)) out.turns = raw.turns;
	if (isNonNegativeFinite(raw.totalTokens)) out.totalTokens = raw.totalTokens;
	if (isNonNegativeFinite(raw.cost)) out.cost = raw.cost;
	if (typeof raw.gatePassedFirstRound === "boolean") out.gatePassedFirstRound = raw.gatePassedFirstRound;
	if (isNonNegativeFinite(raw.repairRounds)) out.repairRounds = raw.repairRounds;
	if (typeof raw.verdict === "string" && VALID_VERDICTS.has(raw.verdict as Verdict)) out.verdict = raw.verdict as Verdict;
	if (isNonNegativeFinite(raw.blockingFindings)) out.blockingFindings = raw.blockingFindings;
	if (isNonNegativeFinite(raw.bordaPts)) out.bordaPts = raw.bordaPts;
	if (isNonNegativeFinite(raw.bordaMax)) out.bordaMax = raw.bordaMax;
	if (typeof raw.firstPlace === "boolean") out.firstPlace = raw.firstPlace;

	return out;
}

/**
 * Validate and append a single bounded JSONL line to `~/.pi/agent/factory-model-metrics.jsonl`
 * (`O_APPEND`, mode `0o600`, newly created parent dirs `0o700`).
 *
 * Fail-safe: returns `false` on validation or I/O errors; never throws.
 */
export function appendSeatMetric(event: ModelMetricEvent, opts: AppendSeatMetricOptions = {}): boolean {
	const normalized = normalizeMetricEvent(event);
	if (!normalized) return false;

	const line = `${JSON.stringify(normalized)}\n`;
	if (Buffer.byteLength(line, "utf8") > MAX_METRIC_LINE_BYTES) return false;

	const filePath = opts.metricsPath || defaultMetricsPath(opts.env);
	let fd: number | undefined;
	try {
		fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
		fd = fs.openSync(
			filePath,
			fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND,
			0o600,
		);
		try {
			fs.fchmodSync(fd, 0o600);
		} catch {
			// Best effort.
		}
		fs.writeSync(fd, line, undefined, "utf8");
		return true;
	} catch {
		return false;
	} finally {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				// Best effort.
			}
		}
	}
}

/**
 * Synchronously read JSONL metric events, tolerating missing files, blank lines,
 * and malformed/truncated lines without crashing.
 */
export function loadSeatMetricsSync(opts: LoadSeatMetricsOptions = {}): ModelMetricEvent[] {
	const filePath = opts.metricsPath || defaultMetricsPath(opts.env);
	let raw: string;
	try {
		raw = fs.readFileSync(filePath, "utf8");
	} catch {
		return [];
	}

	const sinceMs = opts.sinceMs !== undefined && Number.isFinite(opts.sinceMs) ? opts.sinceMs : undefined;
	const out: ModelMetricEvent[] = [];

	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			continue;
		}
		const event = normalizeMetricEvent(parsed);
		if (!event) continue;
		if (sinceMs !== undefined) {
			const tsMs = Date.parse(event.timestamp);
			if (!Number.isFinite(tsMs) || tsMs < sinceMs) continue;
		}
		out.push(event);
	}

	return out;
}

interface ScorecardAccumulator {
	model: string;
	runnerId?: string;
	family: Family;
	runs: number;
	okCount: number;
	errorCount: number;
	quotaPausedCount: number;
	parseErrorCount: number;
	dirtyMutationCount: number;
	durationSum: number;
	durationCount: number;
	turnsSum: number;
	turnsCount: number;
	totalTokens: number;
	totalCost: number;
	gateFirstRoundPassed: number;
	gateFirstRoundTotal: number;
	repairRoundsSum: number;
	repairRoundsCount: number;
	blockingFindingsTotal: number;
	councilRuns: number;
	bordaPtsTotal: number;
	bordaMaxTotal: number;
	firstPlaceCount: number;
	lastUsedAt?: string;
	lastUsedAtMs: number;
}

/**
 * Fold metric events into per-model `ModelScorecard[]` sorted deterministically
 * (by `runs` descending, then `model` ascending).
 */
export function summarizeModelMetrics(
	events: readonly ModelMetricEvent[],
	opts: SummarizeMetricsOptions = {},
): ModelScorecard[] {
	const accMap = new Map<string, ScorecardAccumulator>();

	for (const ev of events) {
		if (!ev || typeof ev.model !== "string" || !ev.model) continue;
		if (opts.role !== undefined && ev.role !== opts.role) continue;

		let acc = accMap.get(ev.model);
		if (!acc) {
			acc = {
				model: ev.model,
				runnerId: ev.runnerId,
				family: ev.family ?? "unknown",
				runs: 0,
				okCount: 0,
				errorCount: 0,
				quotaPausedCount: 0,
				parseErrorCount: 0,
				dirtyMutationCount: 0,
				durationSum: 0,
				durationCount: 0,
				turnsSum: 0,
				turnsCount: 0,
				totalTokens: 0,
				totalCost: 0,
				gateFirstRoundPassed: 0,
				gateFirstRoundTotal: 0,
				repairRoundsSum: 0,
				repairRoundsCount: 0,
				blockingFindingsTotal: 0,
				councilRuns: 0,
				bordaPtsTotal: 0,
				bordaMaxTotal: 0,
				firstPlaceCount: 0,
				lastUsedAt: undefined,
				lastUsedAtMs: -Infinity,
			};
			accMap.set(ev.model, acc);
		}

		acc.runs += 1;

		const tsMs = Date.parse(ev.timestamp);
		if (Number.isFinite(tsMs) && tsMs >= acc.lastUsedAtMs) {
			acc.lastUsedAtMs = tsMs;
			acc.lastUsedAt = ev.timestamp;
			if (ev.runnerId) acc.runnerId = ev.runnerId;
			if (ev.family && ev.family !== "unknown") acc.family = ev.family;
		} else if (!acc.lastUsedAt && ev.timestamp) {
			acc.lastUsedAt = ev.timestamp;
		}
		if (acc.family === "unknown" && ev.family && ev.family !== "unknown") {
			acc.family = ev.family;
		}

		if (ev.status === "ok") {
			acc.okCount += 1;
		} else if (ev.status === "error" || ev.status === "timeout") {
			acc.errorCount += 1;
		}

		if (ev.quotaPaused === true || ev.status === "quota_paused") {
			acc.quotaPausedCount += 1;
		}
		if (ev.parseError === true) {
			acc.parseErrorCount += 1;
		}
		if (ev.dirtyMutation === true) {
			acc.dirtyMutationCount += 1;
		}

		if (isNonNegativeFinite(ev.durationMs)) {
			acc.durationSum += ev.durationMs;
			acc.durationCount += 1;
		}
		if (isNonNegativeFinite(ev.turns)) {
			acc.turnsSum += ev.turns;
			acc.turnsCount += 1;
		}
		if (isNonNegativeFinite(ev.totalTokens)) {
			acc.totalTokens += ev.totalTokens;
		}
		if (isNonNegativeFinite(ev.cost)) {
			acc.totalCost += ev.cost;
		}

		if (typeof ev.gatePassedFirstRound === "boolean") {
			acc.gateFirstRoundTotal += 1;
			if (ev.gatePassedFirstRound) acc.gateFirstRoundPassed += 1;
		}
		if (isNonNegativeFinite(ev.repairRounds)) {
			acc.repairRoundsSum += ev.repairRounds;
			acc.repairRoundsCount += 1;
		}
		if (isNonNegativeFinite(ev.blockingFindings)) {
			acc.blockingFindingsTotal += ev.blockingFindings;
		}

		const isCouncilEvent =
			ev.role === "council" ||
			isNonNegativeFinite(ev.bordaPts) ||
			isNonNegativeFinite(ev.bordaMax) ||
			typeof ev.firstPlace === "boolean";
		if (isCouncilEvent) {
			acc.councilRuns += 1;
		}
		if (isNonNegativeFinite(ev.bordaPts)) {
			acc.bordaPtsTotal += ev.bordaPts;
		}
		if (isNonNegativeFinite(ev.bordaMax)) {
			acc.bordaMaxTotal += ev.bordaMax;
		}
		if (ev.firstPlace === true) {
			acc.firstPlaceCount += 1;
		}
	}

	const scorecards: ModelScorecard[] = [];
	for (const acc of accMap.values()) {
		const card: ModelScorecard = {
			model: acc.model,
			runnerId: acc.runnerId,
			family: acc.family,
			runs: acc.runs,
			okCount: acc.okCount,
			errorCount: acc.errorCount,
			quotaPausedCount: acc.quotaPausedCount,
			parseErrorCount: acc.parseErrorCount,
			dirtyMutationCount: acc.dirtyMutationCount,
			totalTokens: acc.totalTokens,
			totalCost: acc.totalCost,
			blockingFindingsTotal: acc.blockingFindingsTotal,
			councilRuns: acc.councilRuns,
			bordaPtsTotal: acc.bordaPtsTotal,
			bordaMaxTotal: acc.bordaMaxTotal,
			firstPlaceCount: acc.firstPlaceCount,
		};

		if (acc.durationCount > 0) card.avgDurationMs = acc.durationSum / acc.durationCount;
		if (acc.turnsCount > 0) card.avgTurns = acc.turnsSum / acc.turnsCount;
		if (acc.gateFirstRoundTotal > 0) card.firstPassGateRate = acc.gateFirstRoundPassed / acc.gateFirstRoundTotal;
		if (acc.repairRoundsCount > 0) card.avgRepairRounds = acc.repairRoundsSum / acc.repairRoundsCount;
		if (acc.bordaMaxTotal > 0) card.bordaRate = acc.bordaPtsTotal / acc.bordaMaxTotal;
		if (acc.lastUsedAt) card.lastUsedAt = acc.lastUsedAt;

		scorecards.push(card);
	}

	scorecards.sort((a, b) => {
		if (b.runs !== a.runs) return b.runs - a.runs;
		return compareAscii(a.model, b.model);
	});

	return scorecards;
}

function fmtPct(rate: number | undefined): string {
	if (rate === undefined || !Number.isFinite(rate)) return "-";
	return `${Math.round(rate * 100)}%`;
}

function fmtDuration(ms: number | undefined): string {
	if (ms === undefined || !Number.isFinite(ms)) return "-";
	if (ms < 1000) return `${Math.round(ms)}ms`;
	return `${(ms / 1000).toFixed(1)}s`;
}

function fmtCost(cost: number): string {
	if (!Number.isFinite(cost) || cost <= 0) return "$0.00";
	if (cost < 0.01) return `$${cost.toFixed(4)}`;
	return `$${cost.toFixed(2)}`;
}

function fmtNote(note: ModelNote | undefined): string {
	if (!note) return "";
	const parts: string[] = [];
	if (note.avoidRoles && note.avoidRoles.length > 0) {
		parts.push(`[avoid:${note.avoidRoles.join(",")}]`);
	}
	if (note.note) {
		const cleaned = sanitizeLine(note.note, 80);
		if (cleaned) parts.push(cleaned);
	}
	return parts.join(" ");
}

/**
 * Concise human-readable summary table for `/factory runners metrics`.
 */
export function formatScorecardTable(
	scorecards: readonly ModelScorecard[],
	notes?: Record<string, ModelNote>,
): string {
	if (scorecards.length === 0) {
		return "No model metrics recorded yet.";
	}

	const hasNotes = Boolean(notes && scorecards.some((s) => fmtNote(notes[s.model]).length > 0));
	const headers = ["Model", "Runs", "OK", "Err/Q", "Parse/Dirty", "Avg", "Gate1st", "Borda", "1st", "Cost"];
	if (hasNotes) headers.push("Note");

	const rows: string[][] = [headers];
	for (const s of scorecards) {
		const okRate = s.runs > 0 ? fmtPct(s.okCount / s.runs) : "-";
		const bordaCell = s.bordaRate !== undefined ? fmtPct(s.bordaRate) : "-";
		const firstCell = s.councilRuns > 0 ? `${s.firstPlaceCount}/${s.councilRuns}` : "-";
		const row = [
			sanitizeLine(s.model, 48),
			String(s.runs),
			okRate,
			`${s.errorCount}/${s.quotaPausedCount}`,
			`${s.parseErrorCount}/${s.dirtyMutationCount}`,
			fmtDuration(s.avgDurationMs),
			fmtPct(s.firstPassGateRate),
			bordaCell,
			firstCell,
			fmtCost(s.totalCost),
		];
		if (hasNotes) {
			row.push(fmtNote(notes?.[s.model]));
		}
		rows.push(row);
	}

	const widths = headers.map((_, col) => Math.max(...rows.map((r) => r[col].length)));
	const rightAlign = new Set<number>([1, 2, 3, 4, 5, 6, 7, 8, 9]);

	const formatRow = (row: string[]): string =>
		row
			.map((cell, col) => (rightAlign.has(col) ? cell.padStart(widths[col]) : cell.padEnd(widths[col])))
			.join("  ")
			.trimEnd();

	const divider = widths.map((w) => "-".repeat(w)).join("  ");
	return [formatRow(rows[0]), divider, ...rows.slice(1).map(formatRow)].join("\n");
}
