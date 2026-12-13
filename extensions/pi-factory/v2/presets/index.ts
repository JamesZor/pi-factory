import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { GitHybridStore } from "../store/index.ts";
import type { LeaseManager, ProjectConfig, ProjectStore, StorePresetKind } from "../types.ts";
import { SqliteGitStore } from "./sqlite-git.ts";
import { TrackercheckStore } from "./trackercheck.ts";

export { SqliteGitStore, TrackercheckStore };
export { validateWithTrackercheckBin } from "./trackercheck.ts";

export function isStorePreset(value: unknown): value is StorePresetKind {
	return value === "git-hybrid" || value === "sqlite-git" || value === "trackercheck";
}

/** Also used by startup: never constructs a store, resolves Git, or creates files. */
export function readProjectConfig(repoRoot: string): ProjectConfig | undefined {
	const dir = join(repoRoot, ".factory");
	const file = join(dir, "config.json");
	const parent = lstatSync(dir, { throwIfNoEntry: false });
	if (!parent) return undefined;
	if (!parent.isDirectory()) throw new Error(`Unsafe factory directory: ${dir}`);
	const stat = lstatSync(file, { throwIfNoEntry: false });
	if (!stat) return undefined;
	if (!stat.isFile()) throw new Error(`Unsafe project config: ${file}`);
	const config = JSON.parse(readFileSync(file, "utf8")) as ProjectConfig | null;
	if (config?.version !== 1 || !isStorePreset(config.preset)) throw new Error(`Invalid project config: ${file}`);
	return config;
}

export function openPresetStore(repoRoot: string, leases: LeaseManager, preset = readProjectConfig(repoRoot)?.preset ?? "git-hybrid"): ProjectStore {
	switch (preset) {
		case "git-hybrid": return new GitHybridStore(repoRoot, leases);
		case "sqlite-git": return new SqliteGitStore(repoRoot, leases);
		case "trackercheck": return new TrackercheckStore(repoRoot, leases);
	}
}