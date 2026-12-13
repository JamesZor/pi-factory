/**
 * V5:ready-card — the locked 3-line startup widget above the editor.
 *
 * Line 1: Factory · <preset> [· Sprint <id>] [· ! N HITL] [· N inbox]
 * Line 2: <ready> ready · <active> active · <needsYou> need you · <done> done
 * Line 3: <headline> · /factory board · /factory memory
 *
 * `readCachedReadyCard` reads only the disposable `.factory/runtime/ready-card.json` projection (no store fold,
 * no subprocess) and never throws: any missing, unsafe, oversized or corrupt cache simply yields `undefined`.
 */
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { sanitizeLine } from "../../sanitize.ts";
import type { ReadyCardProjection, StorePresetKind } from "../types.ts";

/** Minimal Pi theme surface used for subtle accents; plain callers omit it. */
export interface ReadyCardTheme {
	fg(color: string, text: string): string;
	bold(text: string): string;
}

/** The cache is a handful of counters; anything bigger is not ours. */
const MAX_CACHE_BYTES = 64 * 1024;
const COUNT_KEYS = ["ready", "inProgress", "needsYou", "done", "provisionalDecisions"] as const;

/** The startup widget consumes only this disposable cache, never the store. */
export function readCachedReadyCard(repoRoot: string, preset: StorePresetKind): ReadyCardProjection | undefined {
	try {
		const factory = join(repoRoot, ".factory");
		const runtime = join(factory, "runtime");
		const file = join(runtime, "ready-card.json");
		// lstat (not stat) so a symlinked directory or file is rejected instead of followed.
		if (!lstatSync(factory, { throwIfNoEntry: false })?.isDirectory()) return undefined;
		if (!lstatSync(runtime, { throwIfNoEntry: false })?.isDirectory()) return undefined;
		const stat = lstatSync(file, { throwIfNoEntry: false });
		if (!stat?.isFile() || stat.size > MAX_CACHE_BYTES) return undefined;
		const card = JSON.parse(readFileSync(file, "utf8")) as unknown;
		if (!isReadyCard(card) || card.preset !== preset) return undefined;
		return card;
	} catch {
		// Corrupt JSON, EACCES, races with a concurrent atomic rewrite: the cache is disposable.
		return undefined;
	}
}

function isReadyCard(value: unknown): value is ReadyCardProjection {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const card = value as Record<string, unknown>;
	if (card.version !== 1 || typeof card.preset !== "string" || typeof card.headline !== "string") return false;
	if (card.activeSprint !== undefined && typeof card.activeSprint !== "string") return false;
	const counts = card.counts;
	if (typeof counts !== "object" || counts === null || Array.isArray(counts)) return false;
	return COUNT_KEYS.every(key => {
		const n = (counts as Record<string, unknown>)[key];
		return typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
	});
}

/**
 * Render exactly three lines. With `width`, every line is clipped so `visibleWidth(line) <= width`.
 * With a Pi `theme`, subtle accents are applied; without one the output is plain text.
 */
export function renderReadyCardLines(card: ReadyCardProjection, width?: number, theme?: ReadyCardTheme): string[] {
	const fg = (color: string, text: string) => (theme ? theme.fg(color, text) : text);
	const bold = (text: string) => (theme ? theme.bold(text) : text);
	const sep = fg("dim", " · ");
	const { ready, inProgress, needsYou, done, provisionalDecisions } = card.counts;

	let line1 = `${fg("accent", bold("Factory"))}${sep}${fg("accent", sanitizeLine(card.preset, 40))}`;
	if (card.activeSprint) line1 += `${sep}${fg("muted", `Sprint ${sanitizeLine(card.activeSprint, 40)}`)}`;
	if (needsYou > 0) line1 += `${sep}${fg("warning", bold(`! ${needsYou} HITL`))}`;
	if (provisionalDecisions > 0) line1 += `${sep}${fg("warning", `${provisionalDecisions} inbox`)}`;

	const line2 = [
		fg(ready > 0 ? "success" : "muted", `${ready} ready`),
		fg(inProgress > 0 ? "accent" : "muted", `${inProgress} active`),
		fg(needsYou > 0 ? "warning" : "muted", `${needsYou} need you`),
		fg("muted", `${done} done`),
	].join(sep);

	const headline = sanitizeLine(card.headline) || "No headline";
	const line3 = `${headline}${sep}${fg("dim", "/factory board")}${sep}${fg("dim", "/factory memory")}`;

	const lines = [line1, line2, line3];
	return width === undefined ? lines : lines.map(line => truncateToWidth(line, Math.max(0, width), "…"));
}
