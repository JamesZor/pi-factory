/**
 * pi-factory — shared modal UI lock + D5:hybrid Pre-Launch Guided Alignment.
 *
 * `withUiLock` is wire-compatible with the process-wide FIFO lock other installed Pi extensions share
 * (`Symbol.for("james.pi.extensions.ui-lock.v1")` on `globalThis`): whoever loads first installs the lock,
 * everyone else reuses it, so modals from independent extensions never overlap. Every task resolves its
 * own link in the promise chain — on success, on throw, and when cancelled while queued — so a failing or
 * aborted modal can never deadlock later waiters.
 *
 * `alignAndBuildRunInput` runs `<1s` JIT recon to infer mode/lenses/check, then (TUI only, under the lock)
 * shows ONE guided select whose first option, "Launch inferred plan (Recommended)", confirms with Enter.
 */

import fs from "node:fs";
import path from "node:path";

import { DEFAULT_BUILDER_MODEL, type FactoryRunInput } from "../engine.ts";
import { runStructuralRecon } from "../recon.ts";
import { loadCachedCatalogSync, loadRunnerUserConfigSync } from "../runners/catalog.ts";
import { type SyncSeatDefaults, resolveSyncSeatDefaults } from "../runners/planner.ts";
import { hasTerminalControls, sanitizeLine, sanitizeLinePreserveSpaces } from "../sanitize.ts";
import type { FactoryMode, LaunchInference, LaunchSeed, ReconResult } from "../types.ts";

// --- shared FIFO modal lock ----------------------------------------------------------------

export interface UiLockOptions {
	signal?: AbortSignal;
}

type UiLock = {
	withLock<T>(fn: () => T | Promise<T>, options?: UiLockOptions): Promise<T>;
};

export const UI_LOCK_KEY = Symbol.for("james.pi.extensions.ui-lock.v1");

function abortError(): Error {
	const error = new Error("Modal request cancelled while waiting for the UI lock");
	error.name = "AbortError";
	return error;
}

export function isAbortError(err: unknown): boolean {
	return err instanceof Error && err.name === "AbortError";
}

function getUiLock(): UiLock {
	const globalState = globalThis as typeof globalThis & { [UI_LOCK_KEY]?: UiLock };
	const existing = globalState[UI_LOCK_KEY];
	if (existing && typeof existing.withLock === "function") return existing;

	let tail: Promise<void> = Promise.resolve();
	const lock: UiLock = {
		withLock<T>(fn: () => T | Promise<T>, options: UiLockOptions = {}) {
			const previous = tail;
			let release!: () => void;
			const mine = new Promise<void>((resolve) => {
				release = resolve;
			});
			tail = mine;

			const run = (async () => {
				await previous;
				try {
					if (options.signal?.aborted) throw abortError();
					return await fn();
				} finally {
					release();
				}
			})();

			const signal = options.signal;
			if (!signal) return run;
			// `run` stays in the chain either way; swallow its rejection when the caller already got an abort.
			run.catch(() => {});
			if (signal.aborted) return Promise.reject(abortError());
			return new Promise<T>((resolve, reject) => {
				const onAbort = () => reject(abortError());
				signal.addEventListener("abort", onAbort, { once: true });
				run.then(
					(v) => {
						signal.removeEventListener("abort", onAbort);
						resolve(v);
					},
					(e: unknown) => {
						signal.removeEventListener("abort", onAbort);
						reject(e);
					},
				);
			});
		},
	};
	globalState[UI_LOCK_KEY] = lock;
	return lock;
}

/** Serialize modal UI across independently loaded extensions (FIFO; throw/abort-safe). */
export function withUiLock<T>(fn: () => T | Promise<T>, options?: UiLockOptions): Promise<T> {
	return getUiLock().withLock(fn, options);
}

// --- D5:hybrid inference ------------------------------------------------------------------

export const LAUNCH_OPTION = "Launch inferred plan (Recommended)";
export const CUSTOMISE_OPTION = "Customise lenses / watch-out focus…";
export const SWITCH_MODE_OPTION = "Switch mode (Review Report-Only vs Build ⇄ Repair Loop)";
export const SOLO_OPTION = "Stay Solo (0x coordination tax — cancel)";
export const LAUNCHER_OPTIONS = [LAUNCH_OPTION, CUSTOMISE_OPTION, SWITCH_MODE_OPTION, SOLO_OPTION] as const;

export const COUNCIL_PRESETS: ReadonlyArray<{ label: string; unanchored: boolean; challenger: boolean; showMe: boolean }> = [
	{ label: "3 cross-family seats (Context-Anchored)", unanchored: false, challenger: false, showMe: false },
	{ label: "3 seats + Unanchored First Pass", unanchored: true, challenger: false, showMe: false },
	{ label: "4 seats (+ Minimalist Challenger)", unanchored: false, challenger: true, showMe: false },
	{ label: "4 seats (+ Challenger + Unanchored + ShowMe :8765)", unanchored: true, challenger: true, showMe: true },
];

export const LENS_PRESETS: ReadonlyArray<{ label: string; lenses: string[] }> = [
	{ label: "Correctness only", lenses: ["correctness"] },
	{ label: "Correctness + Security", lenses: ["correctness", "security"] },
	{ label: "3-Lens: Correctness + Security + Simplicity/UX", lenses: ["correctness", "security", "simplicity"] },
];

/** Paths whose changes deserve a security lens even when tiny. */
const BOUNDARY_RE = /(^|\/)(runners?|process|spawn|exec|shell|sandbox|auth|secrets?|security|crypto|git|context|store|ipc|rpc|server|http|net|fs)([./_-]|$)|\.(sh|bash)$|(^|\/)(scripts|\.github)\//i;

export function inferLenses(paths: readonly string[]): string[] {
	if (paths.length > 1 || paths.some((p) => BOUNDARY_RE.test(p))) return ["correctness", "security"];
	return ["correctness"];
}

function checkIn(dir: string): string | undefined {
	try {
		const f = path.join(dir, "scripts", "check.sh");
		if (fs.statSync(f).isFile()) {
			fs.accessSync(f, fs.constants.X_OK);
			return "./scripts/check.sh";
		}
	} catch {
		// not executable / absent
	}
	try {
		const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as { scripts?: Record<string, unknown> };
		if (pkg && typeof pkg.scripts?.test === "string" && pkg.scripts.test.trim()) return "npm test";
	} catch {
		// no package.json
	}
	return undefined;
}

/** POSIX single-quote a shell word. */
export function shQuote(s: string): string {
	return `'${s.split("'").join(`'\\''`)}'`;
}

/**
 * Default mechanical check, resolved against the EXECUTION directory (`cwd`, where the gate runs
 * `sh -c <check>`): `./scripts/check.sh` if executable there, else `npm test` when `cwd/package.json` has
 * `scripts.test`. When only the repository `root` has one, the command is anchored with
 * `cd '<root>' && …` so it still resolves from a subdirectory cwd. Returns undefined when nothing applies.
 */
export function inferCheckCommand(cwd: string, root?: string): string | undefined {
	const local = checkIn(cwd);
	if (local) return local;
	if (root && path.resolve(root) !== path.resolve(cwd) && !hasTerminalControls(root)) {
		const r = checkIn(root);
		if (r) return `cd ${shQuote(path.resolve(root))} && ${r}`;
	}
	return undefined;
}

/** Default `owns` for build_review: top-level dirs of touched paths (empty when nothing is known). */
export function inferOwns(paths: readonly string[]): string[] {
	const out = new Set<string>();
	for (const p of paths) {
		if (hasTerminalControls(p)) continue; // never propose a policy entry the user cannot see faithfully
		const i = p.indexOf("/");
		out.add(i > 0 ? `${p.slice(0, i)}/` : p);
	}
	return out.size ? [...out].sort() : [];
}

function planSummary(
	p: { mode: FactoryMode; lenses: string[]; owns: string[]; checkCommand?: string; builderModel?: string; unanchored?: boolean; challenger?: boolean; showMe?: boolean },
	recon: ReconResult,
): string {
	const scope = recon.dirtyPaths.length
		? `${recon.dirtyPaths.length} dirty file(s)`
		: recon.changedPaths.length
			? `${recon.changedPaths.length} file(s) in HEAD~1..HEAD`
			: "clean tree";
	const where = recon.isGit ? `${sanitizeLine(recon.branch ?? "?", 60)}@${sanitizeLine(recon.head)}` : "no git";
	if (p.mode === "council") {
		const seatCount = p.challenger ? 4 : 3;
		return [
			"Model Council",
			`${seatCount} seats (blind A..${p.challenger ? "D" : "C"})`,
			where,
			p.unanchored ? "unanchored" : "anchored",
			p.challenger ? "+challenger" : "",
			p.showMe ? "+ShowMe" : "",
		]
			.filter(Boolean)
			.join(" · ");
	}
	const build = p.mode === "build_review";
	return [
		build ? "Build ⇄ Repair" : "Review report-only",
		scope,
		where,
		`lenses ${p.lenses.join("+")}`,
		build ? `owns ${p.owns.length ? p.owns.join(",") : "(unrestricted)"}` : "",
		build ? `check ${p.checkCommand ?? "(none — will ask)"}` : "",
		build && p.builderModel ? `builder ${p.builderModel}` : "",
	]
		.filter(Boolean)
		.join(" · ");
}

export function inferLaunchPlan(
	recon: ReconResult,
	seed: LaunchSeed = {},
	cwd: string = recon.root,
	seatDefaults?: SyncSeatDefaults,
): LaunchInference {
	const touched = recon.dirtyPaths.length ? recon.dirtyPaths : recon.changedPaths;
	const mode: FactoryMode = seed.mode ?? "review_only";
	const lenses = seed.lenses && seed.lenses.length ? [...seed.lenses] : inferLenses(touched);
	const checkCommand = seed.checkCommand?.trim() ? seed.checkCommand : inferCheckCommand(cwd, recon.isGit ? recon.root : undefined);
	const owns = seed.owns && seed.owns.length ? [...seed.owns] : inferOwns(touched);
	const displayBuilder =
		seed.builderModel ??
		(seatDefaults && seatDefaults.builderModel !== DEFAULT_BUILDER_MODEL ? seatDefaults.builderModel : undefined);
	const summary = planSummary(
		{ mode, lenses, owns, checkCommand, builderModel: displayBuilder, unanchored: seed.unanchored, challenger: seed.challenger, showMe: seed.showMe },
		recon,
	);
	return { mode, lenses, checkCommand, owns, fileCount: touched.length, summary };
}

/**
 * Fields that become executable or policy (check command, owns, lenses, builder model) must be displayed
 * EXACTLY as they will run. A value carrying terminal controls (ANSI/OSC, CR/LF, C1, bidi/zero-width) can
 * render differently from what executes, so such a proposal is refused before any modal opens.
 */
export function unsafeSeedFields(seed: LaunchSeed): string[] {
	const bad: string[] = [];
	if (seed.checkCommand !== undefined && hasTerminalControls(seed.checkCommand)) bad.push("checkCommand");
	if (seed.builderModel !== undefined && hasTerminalControls(seed.builderModel)) bad.push("builderModel");
	if (seed.owns?.some(hasTerminalControls)) bad.push("owns");
	if (seed.lenses?.some(hasTerminalControls)) bad.push("lenses");
	if (seed.councilSeats?.some(hasTerminalControls)) bad.push("councilSeats");
	return bad;
}

// --- D5:hybrid alignment ------------------------------------------------------------------

/** Minimal slice of ExtensionContext the launcher needs (keeps it testable). */
export interface LauncherContext {
	mode: string;
	hasUI: boolean;
	cwd: string;
	ui: {
		select(title: string, options: string[], opts?: { signal?: AbortSignal }): Promise<string | undefined>;
		input(title: string, placeholder?: string, opts?: { signal?: AbortSignal }): Promise<string | undefined>;
	};
}

export interface AlignOptions {
	seed?: LaunchSeed;
	signal?: AbortSignal;
	/** Recon override (tests / callers that already ran recon). */
	recon?: ReconResult;
	/** Optional overrides for cached catalog / trusted user config paths (zero subprocesses). */
	runnersConfigPath?: string;
	catalogPath?: string;
	/** Optional pre-resolved sync seat defaults (tests). */
	seatDefaults?: SyncSeatDefaults;
}

export type AlignResult =
	| { kind: "launch"; input: FactoryRunInput; inference: LaunchInference; recon: ReconResult; watchOut?: string }
	| { kind: "solo"; reason: string }
	| { kind: "unavailable"; reason: string };

export const UNAVAILABLE_REASON = "Interactive TUI required for launch alignment";
const DEFAULT_REVIEW_TASK = "Review the current changes (dirty working tree, or HEAD~1..HEAD when clean) for blocking P0/P1 issues.";

/** Banner shown in the guided select; every line is terminal-sanitised (untrusted LLM/repo text). */
export function bannerTitle(inf: LaunchInference, seed: LaunchSeed, warnings?: readonly string[]): string {
	const lines = [`Π pi-factory · ${inf.summary}`];
	if (seed.estimatedTax) lines.push(`Coordination tax: ${seed.estimatedTax}`);
	if (seed.reason) lines.push(`Why: ${seed.reason}`);
	if (seed.task?.trim()) lines.push(`Task: ${seed.task}`);
	if (warnings && warnings.length > 0) {
		for (const w of warnings.slice(0, 2)) {
			lines.push(`Warning: ${w}`);
		}
	}
	return lines.map((l, i) => (i === 0 ? sanitizeLinePreserveSpaces(l) : sanitizeLine(l, 200))).join("\n");
}

/**
 * D5:hybrid pre-launch alignment. Non-TUI modes return `unavailable` immediately (never blocks).
 *
 * Esc invariant: every dialog returning `undefined` (Esc, timeout, abort) ends the alignment as `solo` —
 * nothing launches. An empty string is a deliberate submission ("no watch-out", "keep the default").
 * build_review always ends with a non-empty check command that resolves from the execution cwd.
 */
export async function alignAndBuildRunInput(ctx: LauncherContext, opts: AlignOptions = {}): Promise<AlignResult> {
	if (!(ctx.mode === "tui" && ctx.hasUI)) return { kind: "unavailable", reason: UNAVAILABLE_REASON };
	const seed = opts.seed ?? {};
	const signal = opts.signal;
	const cancelled = { kind: "solo", reason: "cancelled" } as const;
	if (signal?.aborted) return cancelled;
	const bad = unsafeSeedFields(seed);
	if (bad.length) return { kind: "solo", reason: `rejected: ${bad.join(", ")} contain terminal control characters` };
	const recon = opts.recon ?? (await runStructuralRecon({ cwd: ctx.cwd }));
	if (signal?.aborted) return cancelled;
	const seatDefaults =
		opts.seatDefaults ??
		resolveSyncSeatDefaults(
			loadRunnerUserConfigSync(opts.runnersConfigPath),
			loadCachedCatalogSync(opts.catalogPath),
		);
	const inferred = inferLaunchPlan(recon, seed, ctx.cwd, seatDefaults);
	const dialog = { signal };

	try {
		return await withUiLock(async () => {
			let mode: FactoryMode = inferred.mode;
			let lenses = inferred.lenses;
			let owns = inferred.owns;
			let checkCommand = inferred.checkCommand;
			let watchOut: string | undefined;
			let task = seed.task?.trim() ? seed.task : undefined;
			let unanchored = Boolean(seed.unanchored);
			let challenger = Boolean(seed.challenger);
			let showMe = Boolean(seed.showMe);

			const choice = await ctx.ui.select(bannerTitle(inferred, seed, seatDefaults.warnings), [...LAUNCHER_OPTIONS], dialog);
			if (choice === undefined) return cancelled;
			if (choice === SOLO_OPTION) return { kind: "solo", reason: "user chose Stay Solo" } as const;
			if (!(LAUNCHER_OPTIONS as readonly string[]).includes(choice)) return cancelled;

			if (choice === CUSTOMISE_OPTION) {
				if (mode === "council") {
					const preset = await ctx.ui.select("Council options", COUNCIL_PRESETS.map((p) => p.label), dialog);
					const picked = COUNCIL_PRESETS.find((p) => p.label === preset);
					if (!picked) return cancelled;
					unanchored = picked.unanchored;
					challenger = picked.challenger;
					showMe = picked.showMe;
				} else {
					const preset = await ctx.ui.select("Lens preset", LENS_PRESETS.map((p) => p.label), dialog);
					const picked = LENS_PRESETS.find((p) => p.label === preset);
					if (!picked) return cancelled;
					lenses = [...picked.lenses];
				}
				const w = await ctx.ui.input("Custom watch-out focus (optional; Enter = none, Esc = cancel)", "e.g. race in session_shutdown cleanup", dialog);
				if (w === undefined) return cancelled;
				if (w.trim()) watchOut = w;
			} else if (choice === SWITCH_MODE_OPTION) {
				mode = mode === "build_review" ? "review_only" : "build_review";
				if (mode === "build_review") {
					const o = await ctx.ui.input("Owns: paths the builder may change (comma/space separated; Enter = default)", sanitizeLine(owns.join(", ")) || "(unrestricted)", dialog);
					if (o === undefined) return cancelled;
					if (o.trim()) owns = o.split(/[\s,]+/).filter(Boolean);
					const c = await ctx.ui.input(
						"Mechanical check command, run from the session cwd (must exit 0; Enter = default)",
						checkCommand ? sanitizeLine(checkCommand) : "required, e.g. ./scripts/check.sh",
						dialog,
					);
					if (c === undefined) return cancelled;
					if (c.trim()) checkCommand = c.trim();
				}
			}

			if (mode === "build_review" && !checkCommand?.trim()) {
				const c = await ctx.ui.input("No check command found from the session cwd — enter one (must exit 0)", "e.g. npm test", dialog);
				if (c === undefined) return cancelled;
				if (!c.trim()) return { kind: "solo", reason: "build_review requires a mechanical check command" } as const;
				checkCommand = c.trim();
			}

			if (mode === "build_review" && !task) {
				const t = await ctx.ui.input("Build task (verbatim instruction for the builder)", "Describe what to build", dialog);
				if (t === undefined) return cancelled;
				if (!t.trim()) return { kind: "solo", reason: "no build task given" } as const;
				task = t;
			}
			if (mode === "council" && !task) {
				const t = await ctx.ui.input("Council question (verbatim design or trade-off question)", "Describe the architectural choice", dialog);
				if (t === undefined) return cancelled;
				if (!t.trim()) return { kind: "solo", reason: "no council question given" } as const;
				task = t;
			}
			if (!task) task = DEFAULT_REVIEW_TASK;
			// Watch-out is appended verbatim to the task and the context card (Pattern 6).
			if (watchOut) task = `${task}\n\nWatch-out focus (verbatim from the user): ${watchOut}`;

			const baseCard = seed.contextCard?.trim() ? seed.contextCard : recon.contextCard;
			const contextCard = watchOut ? `${baseCard}\nWatch-out (verbatim): ${watchOut}` : baseCard;
			const input: FactoryRunInput = {
				mode,
				task,
				contextCard,
				cwd: ctx.cwd,
				lenses: mode === "council" ? undefined : lenses,
				owns: mode === "build_review" ? owns : undefined,
				checkCommand: mode === "build_review" ? checkCommand : undefined,
				builderModel: seed.builderModel,
				maxRepairs: seed.maxRepairs,
				// Recon already ran here; the explicit card disables the engine's autoRecon seat.
				autoRecon: false,
				// Clean tree: the banner advertised HEAD~1..HEAD, so pin BOTH base and target commit shas.
				reviewBase: mode === "review_only" && recon.dirtyPaths.length === 0 ? recon.recentBase : undefined,
				reviewTarget: mode === "review_only" && recon.dirtyPaths.length === 0 && recon.recentBase ? recon.recentHead : undefined,
				councilSeats: mode === "council" ? seed.councilSeats : undefined,
				unanchored: mode === "council" ? unanchored : undefined,
				challenger: mode === "council" ? challenger : undefined,
				showMe: mode === "council" ? showMe : undefined,
			};
			return { kind: "launch", input, inference: { ...inferred, mode, lenses, owns, checkCommand }, recon, watchOut } as const;
		}, { signal });
	} catch (err) {
		if (isAbortError(err) || signal?.aborted) return cancelled;
		throw err;
	}
}
