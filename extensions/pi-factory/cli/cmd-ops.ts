/**
 * pi-factory CLI — Ops command executors (`runners`, `prune`) (E7-04).
 *
 * Invariants:
 * - Zero external runtime dependencies; never imports `@earendil-works/pi-*` or `typebox`.
 * - No TypeScript constructor parameter properties (Node v26 type-stripping compatible).
 * - Strict 78-column pure printable ASCII invariant on EVERY output line:
 *   `/^[\x20-\x7E]*$/` and `line.length <= ASCII_WIDTH` (78).
 * - `runners` works in both git and non-git directories.
 * - `prune` refuses non-git directories with `EXIT_CODE.REFUSED` (`GIT_REQUIRED`).
 */

import {
	isValidModelRef,
	loadCachedCatalogSync,
	loadRunnerUserConfigSync,
	saveModelNote,
	syncCatalog,
} from "../runners/catalog.ts";
import {
	formatScorecardTable,
	loadSeatMetricsSync,
	summarizeModelMetrics,
} from "../runners/metrics.ts";
import { createDefaultRunnerRegistry } from "../runners/planner.ts";
import type { RunnerRegistry } from "../runners/registry.ts";
import type { ModelNote, QuotaReport, SeatRole } from "../types.ts";
import {
	type PruneOptions,
	type PruneResult,
	WorktreeUnavailableError,
	formatPruneSummary,
	probeWorktreeSupport,
	pruneScratchWorktrees,
} from "../worktree.ts";
import { ASCII_WIDTH, sanitizeAscii, truncateAscii } from "./ascii.ts";
import {
	CliError,
	EXIT_CODE,
	type ExitCode,
	type ParsedPruneCommand,
	type ParsedRunnersCommand,
} from "./types.ts";

export interface OpsCommandOutput {
	exitCode: ExitCode;
	json: unknown;
	ascii: string;
}

export interface ExecuteRunnersDeps {
	registry?: RunnerRegistry;
	catalogPath?: string;
	configPath?: string;
	metricsPath?: string;
	env?: NodeJS.ProcessEnv;
}

export interface ExecutePruneDeps {
	getActiveProtection?: PruneOptions["getActiveProtection"];
}

const VALID_SEAT_ROLES: ReadonlySet<SeatRole> = new Set([
	"recon",
	"builder",
	"gate",
	"reviewer",
	"council",
]);

// --- Strict 78-col pure ASCII formatting helpers --------------------------------------

function normalizeAsciiText(input: string): string {
	// Convert common Unicode punctuation before ASCII sanitization so dashes stay readable.
	return sanitizeAscii(input.replace(/[\u2013\u2014]/g, "-").replace(/\u2026/g, "..."));
}

function wrapAsciiLine(
	out: string[],
	text: string,
	prefix = "",
	contPrefix = "  ",
	width = ASCII_WIDTH,
): void {
	const cleanPrefix = normalizeAsciiText(prefix);
	const rawCont = normalizeAsciiText(contPrefix);
	const cleanText = normalizeAsciiText(text);

	if (cleanPrefix.length + cleanText.length <= width) {
		out.push(`${cleanPrefix}${cleanText}`);
		return;
	}

	const effectiveCont = width - rawCont.length >= 8 ? rawCont : "  ";
	const contLimit = Math.max(1, width - effectiveCont.length);
	const availFirst = width - cleanPrefix.length;

	let rest = cleanText;
	let isFirst = true;

	if (cleanPrefix.trim().length > 0 && availFirst < 8) {
		out.push(truncateAscii(cleanPrefix.trimEnd(), width));
		isFirst = false;
	}

	while (rest.length > 0) {
		const pfx = isFirst ? cleanPrefix : effectiveCont;
		const limit = isFirst ? Math.max(1, availFirst) : contLimit;
		isFirst = false;

		if (rest.length <= limit) {
			out.push(`${pfx}${rest}`);
			break;
		}
		const slice = rest.slice(0, limit + 1);
		let breakAt = slice.lastIndexOf(" ");
		if (breakAt <= 0) {
			// Fall back to path/comma/colon delimiters for long unbroken tokens.
			const delim = Math.max(
				slice.lastIndexOf("/"),
				slice.lastIndexOf(","),
				slice.lastIndexOf(":"),
			);
			if (delim > 0 && delim < limit) {
				breakAt = delim + 1;
				out.push(`${pfx}${rest.slice(0, breakAt).trimEnd()}`);
				rest = rest.slice(breakAt).trimStart();
				continue;
			}
		}
		if (breakAt > 0) {
			out.push(`${pfx}${rest.slice(0, breakAt).trimEnd()}`);
			rest = rest.slice(breakAt + 1).trimStart();
		} else {
			out.push(`${pfx}${rest.slice(0, limit)}`);
			rest = rest.slice(limit);
		}
	}
}

function wrapWrappedItems(
	out: string[],
	label: string,
	items: readonly string[],
	width = ASCII_WIDTH,
): void {
	if (items.length === 0) {
		wrapAsciiLine(out, "none", `${label}: `, "  ", width);
		return;
	}
	const prefix = `${label} (${items.length}): `;
	wrapAsciiLine(out, items.join(", "), prefix, "  ", width);
}

function clampMultiLineToAscii78(raw: string, width = ASCII_WIDTH): string {
	const out: string[] = [];
	for (const rawLine of raw.split(/\r?\n/)) {
		const clean = normalizeAsciiText(rawLine).trimEnd();
		if (clean.length <= width) {
			out.push(clean);
			continue;
		}
		// Pure horizontal divider lines (dashes/spaces) clamp cleanly without wrapping.
		if (/^[- =]+$/.test(clean)) {
			out.push(clean.slice(0, width));
			continue;
		}
		wrapAsciiLine(out, clean, "", "  ", width);
	}
	return out.join("\n");
}

function headerLine(title: string, width = ASCII_WIDTH): string {
	return truncateAscii(title, width);
}

function ruleLine(ch = "-", width = ASCII_WIDTH): string {
	return ch.repeat(width);
}

// --- Validation helpers ---------------------------------------------------------------

function validateSeatRole(raw: string, flagName: string): SeatRole {
	if (!VALID_SEAT_ROLES.has(raw as SeatRole)) {
		throw new CliError(
			EXIT_CODE.USAGE,
			"INVALID_ROLE",
			`Invalid ${flagName} ${JSON.stringify(raw)} (expected one of: recon, builder, gate, reviewer, council).`,
		);
	}
	return raw as SeatRole;
}

// --- Runners ASCII formatters ---------------------------------------------------------

function formatRunnersStatusAscii(args: {
	runners: readonly QuotaReport[];
	catalogSyncedAt: string | null;
	modelCount: number;
	noteCount: number;
}): string {
	const out: string[] = [];
	out.push(ruleLine("="));
	out.push(headerLine("PI-FACTORY RUNNERS STATUS"));
	out.push(ruleLine("-"));
	wrapAsciiLine(out, args.catalogSyncedAt ?? "never", "catalogSyncedAt: ", "  ");
	wrapAsciiLine(out, String(args.modelCount), "catalogModels: ", "  ");
	wrapAsciiLine(out, String(args.noteCount), "modelNotes: ", "  ");
	out.push(ruleLine("-"));

	if (args.runners.length === 0) {
		out.push("(no runners registered)");
	} else {
		for (const r of args.runners) {
			const parts = [
				r.runnerId,
				`auth=${r.authStatus}`,
				`quota=${r.supported ? "yes" : "no"}`,
			];
			if (r.cooldownUntil) parts.push(`cooldown=${r.cooldownUntil}`);
			wrapAsciiLine(out, parts.join(" | "), "- ", "  ");

			if (r.providers) {
				for (const [pkey, pstat] of Object.entries(r.providers)) {
					const pparts = [`${pkey}: auth=${pstat.authStatus}`];
					if (pstat.cooldownUntil) pparts.push(`cooldown=${pstat.cooldownUntil}`);
					if (pstat.resetsAt) pparts.push(`resets=${pstat.resetsAt}`);
					if (pstat.detail) pparts.push(pstat.detail);
					wrapAsciiLine(out, pparts.join(" | "), "  provider ", "    ");
				}
			}

			for (const w of r.windows) {
				const wparts = [w.label || w.window || w.id, `status=${w.status}`];
				if (w.remainingPct !== undefined) wparts.push(`rem=${Math.round(w.remainingPct)}%`);
				if (w.resetsAt) wparts.push(`resets=${w.resetsAt}`);
				wrapAsciiLine(out, wparts.join(" | "), "  window ", "    ");
			}

			if (r.diagnostic) {
				wrapAsciiLine(out, r.diagnostic, "  diag: ", "    ");
			}
		}
	}

	out.push(ruleLine("="));
	return out.join("\n");
}

function formatRunnersSyncAscii(args: {
	syncedAt: string;
	totalModels: number;
	diff: { added: string[]; removed: string[]; staleConfiguredModels: string[] };
}): string {
	const out: string[] = [];
	out.push(ruleLine("="));
	out.push(headerLine("PI-FACTORY RUNNERS SYNC"));
	out.push(ruleLine("-"));
	wrapAsciiLine(out, args.syncedAt, "syncedAt: ", "  ");
	wrapAsciiLine(out, String(args.totalModels), "totalModels: ", "  ");
	wrapWrappedItems(out, "added", args.diff.added);
	wrapWrappedItems(out, "removed", args.diff.removed);
	wrapWrappedItems(out, "staleConfigured", args.diff.staleConfiguredModels);
	out.push(ruleLine("="));
	return out.join("\n");
}

function formatRunnersMetricsAscii(args: {
	role?: string;
	table: string;
}): string {
	const out: string[] = [];
	out.push(ruleLine("="));
	const title = args.role
		? `PI-FACTORY RUNNERS METRICS (role: ${normalizeAsciiText(args.role)})`
		: "PI-FACTORY RUNNERS METRICS";
	out.push(headerLine(title));
	out.push(ruleLine("-"));
	out.push(clampMultiLineToAscii78(args.table));
	out.push(ruleLine("="));
	return out.join("\n");
}

function formatRunnersNoteAscii(args: {
	model: string;
	cleared: boolean;
	saved: boolean;
	note: ModelNote | null;
}): string {
	const out: string[] = [];
	out.push(ruleLine("="));
	out.push(headerLine("PI-FACTORY RUNNERS NOTE"));
	out.push(ruleLine("-"));
	wrapAsciiLine(out, args.model, "model: ", "  ");
	if (args.cleared) {
		wrapAsciiLine(out, "cleared", "status: ", "  ");
	} else if (args.note) {
		wrapAsciiLine(out, args.saved ? "saved" : "current", "status: ", "  ");
		if (args.note.avoidRoles && args.note.avoidRoles.length > 0) {
			wrapAsciiLine(out, args.note.avoidRoles.join(", "), "avoidRoles: ", "  ");
		}
		if (args.note.note) {
			wrapAsciiLine(out, args.note.note, "note: ", "  ");
		}
	} else {
		wrapAsciiLine(out, "none", "status: ", "  ");
	}
	out.push(ruleLine("="));
	return out.join("\n");
}

// --- Command executors ----------------------------------------------------------------

/**
 * Execute `pi-factory runners <status|sync|metrics|note>`.
 * Works in both git and non-git directories.
 */
export async function executeRunnersCommand(
	cmd: ParsedRunnersCommand,
	deps?: ExecuteRunnersDeps,
): Promise<OpsCommandOutput> {
	const env = deps?.env ?? process.env;
	const getRegistry = (): RunnerRegistry =>
		deps?.registry ??
		createDefaultRunnerRegistry({
			piOptions: { env },
			cliOptions: { env },
		});

	if (cmd.action === "status") {
		const registry = getRegistry();
		const runners = await registry.probeAll({ forceRefresh: cmd.forceRefresh });
		const catalog = loadCachedCatalogSync(deps?.catalogPath, env);
		const config = loadRunnerUserConfigSync(deps?.configPath, env);
		const catalogSyncedAt = catalog?.syncedAt ?? null;
		const modelCount = catalog ? catalog.models.length : 0;
		const noteCount = config.modelNotes ? Object.keys(config.modelNotes).length : 0;

		const json = {
			ok: true,
			action: "status" as const,
			runners,
			catalogSyncedAt,
			modelCount,
		};
		const ascii = formatRunnersStatusAscii({
			runners,
			catalogSyncedAt,
			modelCount,
			noteCount,
		});
		return { exitCode: EXIT_CODE.OK, json, ascii };
	}

	if (cmd.action === "sync") {
		const registry = getRegistry();
		const res = await syncCatalog(registry, {
			catalogPath: deps?.catalogPath,
			configPath: deps?.configPath,
			env,
		});
		const syncedAt = res.catalog.syncedAt;
		const totalModels = res.catalog.models.length;
		const diff = res.diff;

		const json = {
			ok: true,
			action: "sync" as const,
			syncedAt,
			totalModels,
			diff,
		};
		const ascii = formatRunnersSyncAscii({ syncedAt, totalModels, diff });
		return { exitCode: EXIT_CODE.OK, json, ascii };
	}

	if (cmd.action === "metrics") {
		const role = cmd.role !== undefined ? validateSeatRole(cmd.role, "--role") : undefined;
		const events = loadSeatMetricsSync({ metricsPath: deps?.metricsPath, env });
		const config = loadRunnerUserConfigSync(deps?.configPath, env);
		const scorecards = summarizeModelMetrics(events, role !== undefined ? { role } : {});
		const table = formatScorecardTable(scorecards, config.modelNotes);

		const json = {
			ok: true,
			action: "metrics" as const,
			...(role !== undefined ? { role } : {}),
			scorecards,
		};
		const ascii = formatRunnersMetricsAscii({ role, table });
		return { exitCode: EXIT_CODE.OK, json, ascii };
	}

	// action === "note"
	const model = cmd.model;
	if (!model || !isValidModelRef(model)) {
		throw new CliError(
			EXIT_CODE.USAGE,
			"INVALID_MODEL",
			`Invalid model reference ${JSON.stringify(model)}.`,
		);
	}

	if (cmd.clear && (cmd.avoidRoles !== undefined || cmd.noteText !== undefined)) {
		throw new CliError(
			EXIT_CODE.USAGE,
			"CONFLICTING_FLAGS",
			"Cannot combine --clear with --avoid or --text on 'runners note'.",
		);
	}

	let validatedAvoidRoles: SeatRole[] | undefined;
	if (cmd.avoidRoles !== undefined) {
		validatedAvoidRoles = cmd.avoidRoles.map((r) => validateSeatRole(r, "--avoid"));
	}

	try {
		if (cmd.clear) {
			saveModelNote(model, null, { configPath: deps?.configPath, env });
			const json = {
				ok: true,
				action: "note" as const,
				model,
				cleared: true,
				note: null,
			};
			const ascii = formatRunnersNoteAscii({
				model,
				cleared: true,
				saved: true,
				note: null,
			});
			return { exitCode: EXIT_CODE.OK, json, ascii };
		}

		const cfg = loadRunnerUserConfigSync(deps?.configPath, env);
		const prev = cfg.modelNotes?.[model];

		if (validatedAvoidRoles === undefined && cmd.noteText === undefined) {
			const existing = prev ?? null;
			const json = {
				ok: true,
				action: "note" as const,
				model,
				cleared: false,
				note: existing,
			};
			const ascii = formatRunnersNoteAscii({
				model,
				cleared: false,
				saved: false,
				note: existing,
			});
			return { exitCode: EXIT_CODE.OK, json, ascii };
		}

		const nextNote: ModelNote = {};
		const nextAvoid = validatedAvoidRoles !== undefined ? validatedAvoidRoles : prev?.avoidRoles;
		const nextText = cmd.noteText !== undefined ? cmd.noteText : prev?.note;
		if (nextAvoid !== undefined && nextAvoid.length > 0) nextNote.avoidRoles = nextAvoid;
		if (nextText !== undefined) nextNote.note = nextText;

		const updated = saveModelNote(model, nextNote, { configPath: deps?.configPath, env });
		const savedNote = updated.modelNotes?.[model] ?? null;

		const json = {
			ok: true,
			action: "note" as const,
			model,
			cleared: false,
			note: savedNote,
		};
		const ascii = formatRunnersNoteAscii({
			model,
			cleared: false,
			saved: true,
			note: savedNote,
		});
		return { exitCode: EXIT_CODE.OK, json, ascii };
	} catch (err) {
		if (err instanceof CliError) throw err;
		const message = err instanceof Error ? err.message : String(err);
		if (/Invalid model reference/i.test(message)) {
			throw new CliError(EXIT_CODE.USAGE, "INVALID_MODEL", message);
		}
		throw new CliError(EXIT_CODE.ERROR, "RUNNERS_NOTE_ERROR", message);
	}
}

function formatPruneAscii(res: PruneResult): string {
	const raw = formatPruneSummary(res);
	const out: string[] = [];
	out.push(ruleLine("="));
	out.push(headerLine(res.dryRun ? "PI-FACTORY PRUNE (DRY-RUN)" : "PI-FACTORY PRUNE"));
	out.push(ruleLine("-"));
	out.push(clampMultiLineToAscii78(raw));
	out.push(ruleLine("="));
	return out.join("\n");
}

/**
 * Execute `pi-factory prune [--dry-run]`.
 * Refuses non-git directories with `EXIT_CODE.REFUSED` (`GIT_REQUIRED`).
 */
export async function executePruneCommand(
	cmd: ParsedPruneCommand,
	deps?: ExecutePruneDeps,
): Promise<OpsCommandOutput> {
	const probe = await probeWorktreeSupport(cmd.cwd);
	if (!probe.ok && probe.reason === "not_git") {
		throw new CliError(
			EXIT_CODE.REFUSED,
			"GIT_REQUIRED",
			`Refused: 'prune' requires a git repository (${cmd.cwd}).`,
			probe.detail,
		);
	}

	let res: PruneResult;
	try {
		res = await pruneScratchWorktrees({
			cwd: cmd.cwd,
			dryRun: cmd.dryRun,
			getActiveProtection: deps?.getActiveProtection,
		});
	} catch (err) {
		if (err instanceof WorktreeUnavailableError && err.reason === "not_git") {
			throw new CliError(EXIT_CODE.REFUSED, "GIT_REQUIRED", err.message);
		}
		const message = err instanceof Error ? err.message : String(err);
		throw new CliError(EXIT_CODE.ERROR, "PRUNE_ERROR", message);
	}

	const ok = res.errors.length === 0;
	const json = {
		ok,
		...res,
	};
	const ascii = formatPruneAscii(res);
	return {
		exitCode: ok ? EXIT_CODE.OK : EXIT_CODE.ERROR,
		json,
		ascii,
	};
}
