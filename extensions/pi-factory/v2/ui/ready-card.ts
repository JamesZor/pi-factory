import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { sanitizeLine } from "../../sanitize.ts";
import type { ReadyCardProjection, StorePresetKind } from "../types.ts";

/** The startup widget consumes only this disposable cache, never the store. */
export function readCachedReadyCard(repoRoot: string, preset: StorePresetKind): ReadyCardProjection | undefined {
	const runtime = join(repoRoot, ".factory", "runtime");
	const file = join(runtime, "ready-card.json");
	if (!lstatSync(runtime, { throwIfNoEntry: false })?.isDirectory() || !lstatSync(file, { throwIfNoEntry: false })?.isFile()) return;
	const card = JSON.parse(readFileSync(file, "utf8")) as ReadyCardProjection | null;
	if (card?.version !== 1 || card.preset !== preset || typeof card.headline !== "string" ||
		(card.activeSprint !== undefined && typeof card.activeSprint !== "string") || !card.counts) return;
	const keys = ["ready", "inProgress", "needsYou", "done", "provisionalDecisions"] as const;
	if (keys.every(key => Number.isSafeInteger(card.counts[key]) && card.counts[key] >= 0)) return card;
}

export function renderReadyCardLines(card: ReadyCardProjection, width?: number): string[] {
	const { ready, inProgress, needsYou, done, provisionalDecisions } = card.counts;
	const lines = [
		`Factory · ${card.preset}${card.activeSprint ? ` · Sprint ${sanitizeLine(card.activeSprint)}` : ""}`,
		`${ready} ready · ${inProgress} active · ${needsYou} need you · ${done} done`,
		`${sanitizeLine(card.headline)}${provisionalDecisions ? ` · ${provisionalDecisions} provisional` : ""}`,
	];
	return width === undefined ? lines : lines.map(line => truncateToWidth(line, Math.max(0, width), ""));
}
