/**
 * pi-factory — Pre-constructor Seat Planner & Default RunnerRegistry Factory (E6-04).
 *
 * Pure Node stdlib only (no host `@earendil-works/pi-*` or `typebox` imports).
 *
 * Responsibilities:
 * - `createDefaultRunnerRegistry`: registers `PiRpcRunner`, `AgyRunner`, `ClaudeCliRunner`, and `CodexCliRunner`.
 * - `resolveSyncSeatDefaults`: synchronous, zero-I/O resolution of configured role defaults against
 *   the cached catalog (`missing`) and user `modelNotes` (`avoidRoles`), falling back cleanly.
 * - `planSeats`: async pre-constructor seat planner enforcing:
 *   1. Explicit pinning (explicit seat models stay pinned unless `allowExplicitFallback === true`),
 *   2. Session pinning (when `resumeSessionFile` is set, NEVER substitute the builder model/backend),
 *   3. Confirmed health & bucket-attributed quota vetoing (fail open on `unknown` or timeout),
 *   4. Bounded deterministic cross-family search (fail closed via `SeatPlanError` if no valid
 *      independent team exists).
 */

import {
	CHALLENGER_SEAT,
	DEFAULT_COUNCIL_SEATS,
	PROPOSAL_LABELS,
	parseCouncilSeat,
	validateCouncilIndependence,
} from "../council.ts";
import {
	ANTHROPIC_FALLBACK_MODEL,
	DEFAULT_BUILDER_MODEL,
	DEFAULT_CORRECTNESS_MODEL,
	DEFAULT_SECURITY_MODEL,
	type FactoryRunInput,
	defaultModelForLens,
	independentProviders,
	parseLens,
	providerFamily,
	providerPrefix,
} from "../engine.ts";
import type {
	Family,
	LaneSpec,
	LensSpec,
	ModelInfo,
	ProbeOptions,
	ProviderQuotaStatus,
	QuotaReport,
	QuotaWindow,
	RunnerUserConfig,
	SeatRole,
} from "../types.ts";
import type { ModelCatalog } from "./catalog.ts";
import {
	AgyRunner,
	type CliBackend,
	type CliRunnerOptions,
	ClaudeCliRunner,
	CodexCliRunner,
	type ExternalCliRunnerOptions,
	parseCliModel,
} from "./external-cli.ts";
import { DEFAULT_THINKING, PiRpcRunner, type PiRpcRunnerOptions, stripThinkingSuffix } from "./pi-rpc.ts";
import { RunnerRegistry, type RunnerRegistryOptions, cooldownKeyFor } from "./registry.ts";

const SECURITY_LENS_RE = /secur|secret|boundary|sandbox|runtime|ux/i;
const MAX_CANDIDATES_PER_SEAT = 12;
const MAX_COUNCIL_SEARCH_NODES = 50_000;

export class SeatPlanError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SeatPlanError";
	}
}

export interface DefaultRunnerRegistryOptions {
	piOptions?: PiRpcRunnerOptions;
	cliOptions?: ExternalCliRunnerOptions;
	registryOptions?: RunnerRegistryOptions;
}

/**
 * Construct the default `RunnerRegistry` with `PiRpcRunner`, `AgyRunner`, `ClaudeCliRunner`, and `CodexCliRunner`.
 */
export function createDefaultRunnerRegistry(opts: DefaultRunnerRegistryOptions = {}): RunnerRegistry {
	const registry = new RunnerRegistry(opts.registryOptions);
	const piRunner = new PiRpcRunner({ defaultThinking: DEFAULT_THINKING, ...opts.piOptions });

	const cliOpts = opts.cliOptions ?? {};
	const explicitFor = (backend: CliBackend): string | undefined => {
		const b = cliOpts.binaryPath;
		return typeof b === "string" ? b : b?.[backend];
	};
	const sharedCli: Omit<CliRunnerOptions, "binaryPath"> = {
		env: cliOpts.env,
		defaultTimeoutMs: cliOpts.defaultTimeoutMs,
		defaultIdleTimeoutMs: cliOpts.defaultIdleTimeoutMs,
		defaultProbeTimeoutMs: cliOpts.defaultProbeTimeoutMs,
		killGraceMs: cliOpts.killGraceMs,
		probeKillGraceMs: cliOpts.probeKillGraceMs,
		onSpawn: cliOpts.onSpawn,
		now: cliOpts.now,
	};

	const agyRunner = new AgyRunner({ ...sharedCli, binaryPath: explicitFor("agy") });
	const claudeRunner = new ClaudeCliRunner({ ...sharedCli, binaryPath: explicitFor("claude") });
	const codexRunner = new CodexCliRunner({ ...sharedCli, binaryPath: explicitFor("codex") });

	registry.register(piRunner);
	registry.register(agyRunner);
	registry.register(claudeRunner);
	registry.register(codexRunner);
	return registry;
}

export interface SyncSeatDefaults {
	builderModel: string;
	correctnessModel: string;
	securityModel: string;
	councilSeats: LensSpec[];
	warnings: string[];
}

export interface SeatSubstitution {
	seat: string;
	role: SeatRole;
	from: string;
	to: string;
	reason: string;
}

export interface PlanSeatsOptions {
	registry?: RunnerRegistry;
	config?: RunnerUserConfig;
	catalog?: ModelCatalog;
	/** Optional pre-fetched quota reports; if omitted and `registry` is provided, calls `registry.probeAll()`. */
	quotaReports?: QuotaReport[];
	probeOpts?: ProbeOptions;
	/** When true, explicitly supplied seat models may auto-fallback on confirmed unavailability (still never on `resumeSessionFile`). */
	allowExplicitFallback?: boolean;
	now?: () => number;
}

export interface PlannedRun {
	input: FactoryRunInput;
	substitutions: SeatSubstitution[];
	warnings: string[];
}

// --- Catalog / note / health helpers ---------------------------------------------------

function isCatalogMissing(model: string, catalog?: ModelCatalog): boolean {
	if (!catalog || catalog.models.length === 0) return false;
	const trimmed = model.trim();
	const base = stripThinkingSuffix(trimmed).base;
	for (const entry of catalog.models) {
		if (entry.id === trimmed || entry.id === base) {
			return entry.status === "missing";
		}
	}
	return false;
}

function isAvoidedForRole(model: string, role: SeatRole, config?: RunnerUserConfig): boolean {
	if (!config?.modelNotes) return false;
	const trimmed = model.trim();
	const base = stripThinkingSuffix(trimmed).base;
	const note = config.modelNotes[trimmed] ?? config.modelNotes[base];
	return Boolean(note?.avoidRoles?.includes(role));
}

function dedupeModels(list: readonly string[]): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of list) {
		const m = raw?.trim();
		if (!m || seen.has(m)) continue;
		seen.add(m);
		out.push(m);
	}
	return out;
}

function expandWithFallbacks(seeds: readonly string[], config?: RunnerUserConfig): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	const add = (m: string | undefined) => {
		const t = m?.trim();
		if (!t || seen.has(t)) return;
		seen.add(t);
		out.push(t);
	};
	for (const s of seeds) add(s);
	if (config?.fallbacks) {
		for (const s of seeds) {
			const trimmed = s?.trim();
			if (!trimmed) continue;
			const base = stripThinkingSuffix(trimmed).base;
			const fbs = config.fallbacks[trimmed] ?? config.fallbacks[base];
			if (fbs) {
				for (const fb of fbs) add(fb);
			}
		}
	}
	return out;
}

function pickFirstSync(
	candidates: readonly string[],
	role: SeatRole,
	fallback: string,
	config: RunnerUserConfig | undefined,
	catalog: ModelCatalog | undefined,
	warnings: string[],
	label: string,
): string {
	const unique = dedupeModels(candidates);
	for (let i = 0; i < unique.length; i++) {
		const m = unique[i]!;
		if (isCatalogMissing(m, catalog)) {
			if (i === 0) warnings.push(`Configured ${label} model "${m}" is marked missing in cached catalog.`);
			continue;
		}
		if (isAvoidedForRole(m, role, config)) {
			if (i === 0) warnings.push(`Configured ${label} model "${m}" has avoidRoles=${role}.`);
			continue;
		}
		return m;
	}
	return fallback;
}

/**
 * Synchronously resolve default builder, correctness, security, and council seats from
 * trusted user config + cached catalog (zero I/O, zero subprocesses).
 */
export function resolveSyncSeatDefaults(config?: RunnerUserConfig, catalog?: ModelCatalog): SyncSeatDefaults {
	const warnings: string[] = [];

	const builderCandidates = expandWithFallbacks(
		[...(config?.roles?.builder ?? []), DEFAULT_BUILDER_MODEL],
		config,
	);
	const builderModel = pickFirstSync(builderCandidates, "builder", DEFAULT_BUILDER_MODEL, config, catalog, warnings, "builder");

	const correctnessCandidates = expandWithFallbacks(
		[...(config?.roles?.correctness ?? []), ...(config?.roles?.reviewer ?? []), DEFAULT_CORRECTNESS_MODEL],
		config,
	);
	const correctnessModel = pickFirstSync(
		correctnessCandidates,
		"reviewer",
		DEFAULT_CORRECTNESS_MODEL,
		config,
		catalog,
		warnings,
		"correctness",
	);

	const securityCandidates = expandWithFallbacks(
		[...(config?.roles?.security ?? []), ...(config?.roles?.reviewer ?? []), DEFAULT_SECURITY_MODEL],
		config,
	);
	const securityModel = pickFirstSync(
		securityCandidates,
		"reviewer",
		DEFAULT_SECURITY_MODEL,
		config,
		catalog,
		warnings,
		"security",
	);

	let councilSeats: LensSpec[] = DEFAULT_COUNCIL_SEATS.map((s) => ({ ...s }));
	const configuredCouncil = config?.roles?.council;
	if (configuredCouncil && configuredCouncil.length > 0) {
		const eligible: string[] = [];
		for (const m of dedupeModels(configuredCouncil)) {
			if (isCatalogMissing(m, catalog)) {
				warnings.push(`Configured council model "${m}" is marked missing in cached catalog.`);
				continue;
			}
			if (isAvoidedForRole(m, "council", config)) {
				warnings.push(`Configured council model "${m}" has avoidRoles=council.`);
				continue;
			}
			if (providerFamily(m) === "unknown") continue;
			eligible.push(m);
		}
		const chosen: string[] = [];
		const usedFamilies = new Set<Family>();
		// First pass: prefer distinct families up to DEFAULT_COUNCIL_SEATS.length
		for (const m of eligible) {
			if (chosen.length >= DEFAULT_COUNCIL_SEATS.length) break;
			const f = providerFamily(m);
			if (!usedFamilies.has(f)) {
				chosen.push(m);
				usedFamilies.add(f);
			}
		}
		// Fill remaining slots if fewer than DEFAULT_COUNCIL_SEATS.length distinct families
		for (const m of eligible) {
			if (chosen.length >= DEFAULT_COUNCIL_SEATS.length) break;
			if (!chosen.includes(m)) {
				chosen.push(m);
				usedFamilies.add(providerFamily(m));
			}
		}
		if (chosen.length >= 2 && validateCouncilIndependence(chosen).ok) {
			councilSeats = chosen.map((model, i) => ({
				name: DEFAULT_COUNCIL_SEATS[i]?.name ?? `seat-${i + 1}`,
				model,
			}));
		}
	}

	return {
		builderModel,
		correctnessModel,
		securityModel,
		councilSeats,
		warnings,
	};
}

// --- Health & quota bucket attribution -------------------------------------------------

function inferFallbackModelInfo(model: string): ModelInfo {
	const trimmed = model.trim();
	const cli = parseCliModel(trimmed);
	const fam = providerFamily(trimmed);
	if (cli) {
		return {
			id: trimmed,
			runnerId: `cli:${cli.backend}`,
			family: fam,
			providerKey: cli.backend === "agy" ? `cli:agy:${fam}` : `cli:${cli.backend}`,
			source: "inferred",
			pinnedModel: cli.model,
		};
	}
	const base = stripThinkingSuffix(trimmed).base;
	const prefix = providerPrefix(base);
	return {
		id: base,
		runnerId: "pi",
		family: fam,
		providerKey: prefix || "pi",
		source: "inferred",
	};
}

function findProviderEntry(
	providers: Record<string, ProviderQuotaStatus> | undefined,
	keys: readonly string[],
): ProviderQuotaStatus | undefined {
	if (!providers) return undefined;
	for (const k of keys) {
		if (!k) continue;
		if (Object.prototype.hasOwnProperty.call(providers, k)) {
			return providers[k];
		}
	}
	const lowerKeys = new Set(keys.filter(Boolean).map((k) => k.toLowerCase()));
	for (const [k, v] of Object.entries(providers)) {
		if (lowerKeys.has(k.toLowerCase())) return v;
	}
	return undefined;
}

function isFutureIso(iso: string | undefined, nowMs: number): boolean {
	if (!iso) return false;
	const ms = Date.parse(iso);
	return Number.isFinite(ms) && ms > nowMs;
}

function windowAppliesToModel(win: QuotaWindow, model: string, info: ModelInfo): boolean {
	if (!win.appliesTo || win.appliesTo.length === 0) {
		// Fail open: without explicit attribution (model/slug/family/providerKey or "*"/"all"),
		// we cannot confirm the exhausted bucket applies to this candidate.
		return false;
	}
	const trimmed = model.trim();
	const fullLower = trimmed.toLowerCase();
	const base = stripThinkingSuffix(trimmed).base.toLowerCase();
	const slash = base.indexOf("/");
	const slug = slash >= 0 ? base.slice(slash + 1) : base;
	const pinnedLower = info.pinnedModel?.trim().toLowerCase();
	const providerKeyLower = info.providerKey.trim().toLowerCase();
	const fam = info.family;

	for (const rawTag of win.appliesTo) {
		const tag = rawTag.trim().toLowerCase();
		if (!tag) continue;
		if (tag === "*" || tag === "all") return true;
		if (tag === fullLower || tag === base) return true;
		if (slug && tag === slug) return true;
		if (pinnedLower && tag === pinnedLower) return true;
		if (providerKeyLower && tag === providerKeyLower) return true;
		if (fam !== "unknown") {
			if (tag === fam) return true;
			if (fam === "anthropic" && (tag === "claude" || tag === "cpro")) return true;
			if (fam === "google" && tag === "gemini") return true;
			if (fam === "openai" && (tag === "gpt" || tag === "codex")) return true;
		}
	}
	return false;
}

interface HealthContext {
	registry?: RunnerRegistry;
	config?: RunnerUserConfig;
	catalog?: ModelCatalog;
	reportByRunner: Map<string, QuotaReport>;
	nowMs: number;
}

/**
 * Returns a concrete veto reason if `model` is confirmed unavailable for `role`,
 * or `undefined` when available (failing open on `unknown` health or probe timeouts).
 */
function vetoReasonFor(model: string, role: SeatRole, ctx: HealthContext): string | undefined {
	if (isAvoidedForRole(model, role, ctx.config)) {
		return `avoidRoles includes ${role}`;
	}
	if (isCatalogMissing(model, ctx.catalog)) {
		return "marked missing in catalog";
	}

	let info: ModelInfo;
	let cdKey: string | undefined;
	if (ctx.registry) {
		let runner;
		try {
			runner = ctx.registry.resolve(model);
		} catch (err) {
			return (err as Error)?.message ?? "no registered runner";
		}
		info = runner.describe(model);
		cdKey = cooldownKeyFor(runner, model);
		const activeCd = ctx.registry.getCooldown(cdKey) ?? (cdKey !== runner.id ? ctx.registry.getCooldown(runner.id) : undefined);
		if (activeCd && activeCd.untilMs > ctx.nowMs) {
			return `active cooldown until ${activeCd.untilIso}`;
		}
	} else {
		info = inferFallbackModelInfo(model);
	}

	const report = ctx.reportByRunner.get(info.runnerId);
	if (!report) return undefined; // fail open

	if (isFutureIso(report.cooldownUntil, ctx.nowMs)) {
		return `runner cooldown until ${report.cooldownUntil}`;
	}

	const providerEntries = report.providers;
	const hasProvidersMap = Boolean(providerEntries && Object.keys(providerEntries).length > 0);
	if (hasProvidersMap) {
		const candidateKeys = [info.providerKey, providerPrefix(model), cdKey ?? ""].filter(Boolean);
		const provStatus = findProviderEntry(providerEntries, candidateKeys);
		if (provStatus) {
			if (provStatus.authStatus === "not_ready" || provStatus.authStatus === "invalid") {
				return `provider auth ${provStatus.authStatus}`;
			}
			if (isFutureIso(provStatus.cooldownUntil, ctx.nowMs)) {
				return `provider cooldown until ${provStatus.cooldownUntil}`;
			}
		}
	} else {
		if (report.authStatus === "not_ready" || report.authStatus === "invalid") {
			return `runner auth ${report.authStatus}`;
		}
	}

	for (const win of report.windows) {
		const exhausted =
			win.status === "exhausted" ||
			(typeof win.remainingFraction === "number" && Number.isFinite(win.remainingFraction) && win.remainingFraction <= 0);
		if (!exhausted) continue;
		if (windowAppliesToModel(win, model, info)) {
			const label = win.label || win.id || win.window || "quota";
			return `quota window "${label}" exhausted`;
		}
	}

	return undefined;
}

// --- Seat candidate builders & bounded search ------------------------------------------

function isExplicitLensInput(raw: string | LensSpec): boolean {
	if (typeof raw !== "string") return Boolean(raw.model?.trim());
	const s = raw.trim();
	const eq = s.indexOf("=");
	if (eq > 0) return Boolean(s.slice(eq + 1).trim());
	return s.includes("/") || Boolean(parseCliModel(s));
}

function diversityKeyFor(model: string): string {
	const fam = providerFamily(model);
	const pref = providerPrefix(model);
	const cli = parseCliModel(model);
	const pin = cli ? (cli.model ? "pinned" : "bare") : "std";
	return `${fam}|${pref}|${pin}`;
}

/**
 * Bound a post-health-filtered candidate list while guaranteeing that at least the
 * highest-priority healthy representative of every `(family, providerPrefix, cliPinning)`
 * class is preserved in original preference order.
 */
function boundDiverseCandidates(healthy: readonly string[], limit: number): string[] {
	if (healthy.length <= limit) return [...healthy];
	const pickedIndices = new Set<number>();
	const seenClasses = new Set<string>();
	// Pass 1: preserve the first healthy representative of every distinct family/provider class.
	for (let i = 0; i < healthy.length; i++) {
		const key = diversityKeyFor(healthy[i]!);
		if (!seenClasses.has(key)) {
			seenClasses.add(key);
			pickedIndices.add(i);
		}
	}
	// Pass 2: fill remaining budget up to `limit` in preference order.
	for (let i = 0; i < healthy.length && pickedIndices.size < limit; i++) {
		pickedIndices.add(i);
	}
	return [...pickedIndices]
		.sort((a, b) => a - b)
		.map((i) => healthy[i]!);
}

function lensRoleCandidates(
	lensName: string,
	explicitModel: string | undefined,
	allowExplicitFallback: boolean,
	config?: RunnerUserConfig,
): string[] {
	const isSec = SECURITY_LENS_RE.test(lensName);
	const builtinDefault = defaultModelForLens(lensName);
	const builtinBackups = isSec
		? [DEFAULT_SECURITY_MODEL, ANTHROPIC_FALLBACK_MODEL, DEFAULT_CORRECTNESS_MODEL]
		: [DEFAULT_CORRECTNESS_MODEL, ANTHROPIC_FALLBACK_MODEL, DEFAULT_SECURITY_MODEL];

	if (explicitModel && !allowExplicitFallback) {
		return [explicitModel];
	}

	const seeds: string[] = [];
	if (explicitModel) {
		seeds.push(explicitModel);
		const base = stripThinkingSuffix(explicitModel).base;
		const directFb = config?.fallbacks?.[explicitModel] ?? config?.fallbacks?.[base];
		if (directFb) seeds.push(...directFb);
	}
	const specificRole = config?.roles?.[lensName.toLowerCase()] ?? config?.roles?.[lensName];
	if (specificRole) seeds.push(...specificRole);
	if (config?.roles?.reviewer) seeds.push(...config.roles.reviewer);
	seeds.push(builtinDefault);
	const expanded = expandWithFallbacks(seeds, config);
	return dedupeModels([...expanded, ...builtinBackups]);
}

function builderRoleCandidates(
	explicitModel: string | undefined,
	pinned: boolean,
	config?: RunnerUserConfig,
): string[] {
	if (explicitModel && pinned) {
		return [explicitModel];
	}
	const seeds: string[] = [];
	if (explicitModel) {
		seeds.push(explicitModel);
		const base = stripThinkingSuffix(explicitModel).base;
		const directFb = config?.fallbacks?.[explicitModel] ?? config?.fallbacks?.[base];
		if (directFb) seeds.push(...directFb);
	}
	if (config?.roles?.builder) seeds.push(...config.roles.builder);
	seeds.push(DEFAULT_BUILDER_MODEL);
	const expanded = expandWithFallbacks(seeds, config);
	return dedupeModels([
		...expanded,
		DEFAULT_BUILDER_MODEL,
		DEFAULT_CORRECTNESS_MODEL,
		DEFAULT_SECURITY_MODEL,
	]);
}

function isIndependentPair(builderModel: string, reviewerModel: string): boolean {
	const bf = providerFamily(builderModel);
	const rf = providerFamily(reviewerModel);
	if (bf === "unknown" || rf === "unknown" || bf === rf) return false;
	return independentProviders(builderModel, reviewerModel);
}

interface BuildReviewPlanResult {
	builderModel: string;
	lenses: LensSpec[];
	substitutions: SeatSubstitution[];
	warnings: string[];
}

function planBuildReviewTeam(
	seatPrefix: string,
	rawBuilderModel: string | undefined,
	rawLenses: Array<string | LensSpec> | undefined,
	resumeSessionFile: string | undefined,
	allowExplicitFallback: boolean,
	ctx: HealthContext,
): BuildReviewPlanResult {
	const substitutions: SeatSubstitution[] = [];
	const warnings: string[] = [];

	const hasExplicitBuilder = Boolean(rawBuilderModel && rawBuilderModel.trim());
	const sessionPinned = Boolean(resumeSessionFile && resumeSessionFile.trim());
	const builderPinned = sessionPinned || (hasExplicitBuilder && !allowExplicitFallback);

	const initialBuilder = hasExplicitBuilder
		? rawBuilderModel!.trim()
		: (ctx.config?.roles?.builder?.[0] ?? DEFAULT_BUILDER_MODEL);

	let builderCandidates: string[];
	if (builderPinned) {
		const pinnedModel = hasExplicitBuilder ? rawBuilderModel!.trim() : initialBuilder;
		const veto = vetoReasonFor(pinnedModel, "builder", ctx);
		if (veto) {
			warnings.push(
				`${seatPrefix}builder (${pinnedModel}) is ${sessionPinned ? "session-pinned" : "explicitly pinned"} despite health issue: ${veto}`,
			);
		}
		builderCandidates = [pinnedModel];
	} else {
		const all = builderRoleCandidates(hasExplicitBuilder ? rawBuilderModel!.trim() : undefined, false, ctx.config);
		const healthy: string[] = [];
		const vetoReasons: string[] = [];
		for (const m of all) {
			if (providerFamily(m) === "unknown") continue;
			const veto = vetoReasonFor(m, "builder", ctx);
			if (veto) {
				vetoReasons.push(`${m} (${veto})`);
				continue;
			}
			healthy.push(m);
		}
		if (healthy.length === 0) {
			throw new SeatPlanError(
				`No healthy builder candidate available for ${seatPrefix}build_review (vetoed: ${vetoReasons.join("; ") || "none"})`,
			);
		}
		builderCandidates = boundDiverseCandidates(healthy, MAX_CANDIDATES_PER_SEAT);
	}

	const lensInputs: Array<string | LensSpec> =
		rawLenses && rawLenses.length > 0 ? rawLenses : ["correctness"];

	interface PreparedLens {
		name: string;
		initialModel: string;
		pinned: boolean;
		candidates: string[];
		vetoReasons: string[];
	}

	const preparedLenses: PreparedLens[] = lensInputs.map((raw) => {
		const parsed = parseLens(raw);
		const explicit = isExplicitLensInput(raw);
		const pinned = explicit && !allowExplicitFallback;
		const roleList = ctx.config?.roles?.[parsed.name.toLowerCase()] ?? ctx.config?.roles?.[parsed.name] ?? ctx.config?.roles?.reviewer;
		const initialModel = explicit ? parsed.model : (roleList?.[0] ?? parsed.model);

		if (pinned) {
			const veto = vetoReasonFor(parsed.model, "reviewer", ctx);
			if (veto) {
				warnings.push(`${seatPrefix}lens "${parsed.name}" (${parsed.model}) is explicitly pinned despite health issue: ${veto}`);
			}
			return { name: parsed.name, initialModel: parsed.model, pinned: true, candidates: [parsed.model], vetoReasons: [] };
		}

		const all = lensRoleCandidates(parsed.name, explicit ? parsed.model : undefined, allowExplicitFallback, ctx.config);
		const healthy: string[] = [];
		const vetoReasons: string[] = [];
		for (const m of all) {
			if (providerFamily(m) === "unknown") continue;
			const veto = vetoReasonFor(m, "reviewer", ctx);
			if (veto) {
				vetoReasons.push(`${m} (${veto})`);
				continue;
			}
			healthy.push(m);
		}
		return {
			name: parsed.name,
			initialModel,
			pinned: false,
			candidates: boundDiverseCandidates(healthy, MAX_CANDIDATES_PER_SEAT),
			vetoReasons,
		};
	});

	// Bounded deterministic search: iterate builder candidates in preference order;
	// for each builder, pick the first independent candidate for every lens.
	let chosenBuilder: string | undefined;
	let chosenLensModels: string[] | undefined;

	for (const b of builderCandidates) {
		if (providerFamily(b) === "unknown") continue;
		const picks: string[] = [];
		let ok = true;
		for (const lens of preparedLenses) {
			const match = lens.candidates.find((r) => isIndependentPair(b, r));
			if (!match) {
				ok = false;
				break;
			}
			picks.push(match);
		}
		if (ok) {
			chosenBuilder = b;
			chosenLensModels = picks;
			break;
		}
	}

	if (!chosenBuilder || !chosenLensModels) {
		const details = preparedLenses
			.map((l) => `${l.name}=[${l.candidates.join(",") || "none"}${l.vetoReasons.length ? `; vetoed: ${l.vetoReasons.join(", ")}` : ""}]`)
			.join("; ");
		throw new SeatPlanError(
			`Cannot form a valid cross-family team for ${seatPrefix}build_review: builder candidates=[${builderCandidates.join(",")}]; lenses: ${details}`,
		);
	}

	if (chosenBuilder !== initialBuilder) {
		const reason = vetoReasonFor(initialBuilder, "builder", ctx) ?? "cross-family independence";
		substitutions.push({
			seat: `${seatPrefix}builder`,
			role: "builder",
			from: initialBuilder,
			to: chosenBuilder,
			reason,
		});
	}

	const resolvedLenses: LensSpec[] = preparedLenses.map((lens, i) => {
		const chosen = chosenLensModels![i]!;
		if (chosen !== lens.initialModel) {
			const reason = vetoReasonFor(lens.initialModel, "reviewer", ctx) ?? "cross-family independence";
			substitutions.push({
				seat: `${seatPrefix}${lens.name}`,
				role: "reviewer",
				from: lens.initialModel,
				to: chosen,
				reason,
			});
			return { name: lens.name, model: chosen, swappedFrom: lens.initialModel };
		}
		return { name: lens.name, model: chosen };
	});

	return {
		builderModel: chosenBuilder,
		lenses: resolvedLenses,
		substitutions,
		warnings,
	};
}

function planReviewOnlyTeam(
	rawLenses: Array<string | LensSpec> | undefined,
	allowExplicitFallback: boolean,
	ctx: HealthContext,
): { lenses: LensSpec[]; substitutions: SeatSubstitution[]; warnings: string[] } {
	const substitutions: SeatSubstitution[] = [];
	const warnings: string[] = [];
	const lensInputs: Array<string | LensSpec> =
		rawLenses && rawLenses.length > 0 ? rawLenses : ["correctness"];

	const lenses: LensSpec[] = [];
	for (const raw of lensInputs) {
		const parsed = parseLens(raw);
		const explicit = isExplicitLensInput(raw);
		const pinned = explicit && !allowExplicitFallback;
		const roleList = ctx.config?.roles?.[parsed.name.toLowerCase()] ?? ctx.config?.roles?.[parsed.name] ?? ctx.config?.roles?.reviewer;
		const initialModel = explicit ? parsed.model : (roleList?.[0] ?? parsed.model);

		if (pinned) {
			const veto = vetoReasonFor(parsed.model, "reviewer", ctx);
			if (veto) {
				warnings.push(`Lens "${parsed.name}" (${parsed.model}) is explicitly pinned despite health issue: ${veto}`);
			}
			lenses.push({ name: parsed.name, model: parsed.model });
			continue;
		}

		const candidates = lensRoleCandidates(parsed.name, explicit ? parsed.model : undefined, allowExplicitFallback, ctx.config);
		const vetoReasons: string[] = [];
		let chosen: string | undefined;
		for (const m of candidates) {
			const veto = vetoReasonFor(m, "reviewer", ctx);
			if (veto) {
				vetoReasons.push(`${m} (${veto})`);
				continue;
			}
			chosen = m;
			break;
		}
		if (!chosen) {
			throw new SeatPlanError(
				`No healthy reviewer candidate available for lens "${parsed.name}" (vetoed: ${vetoReasons.join("; ") || "none"})`,
			);
		}
		if (chosen !== initialModel) {
			const reason = vetoReasonFor(initialModel, "reviewer", ctx) ?? "fallback";
			substitutions.push({
				seat: parsed.name,
				role: "reviewer",
				from: initialModel,
				to: chosen,
				reason,
			});
			lenses.push({ name: parsed.name, model: chosen, swappedFrom: initialModel });
		} else {
			lenses.push({ name: parsed.name, model: chosen });
		}
	}

	return { lenses, substitutions, warnings };
}

function isAgyKind(model: string): "bare" | "pinned" | "none" {
	const cli = parseCliModel(model);
	if (!cli || cli.backend !== "agy") return "none";
	return cli.model ? "pinned" : "bare";
}

function searchCouncilAssignment(
	candidateLists: readonly (readonly string[])[],
	requireUniqueModels: boolean,
): string[] | undefined {
	const n = candidateLists.length;
	const chosen = new Array<string>(n);
	const usedModels = new Set<string>();
	const failedStates = new Set<string>();
	let visited = 0;

	// Precompute candidate metadata per seat for fast forward-checking & dead-state memoization.
	const agyKinds = candidateLists.map((list) => list.map((m) => isAgyKind(m)));
	const families = candidateLists.map((list) => list.map((m) => providerFamily(m)));
	const sigs = candidateLists.map((list, s) =>
		list.map((m, ci) => `${families[s]![ci]!}:${providerPrefix(m)}:${agyKinds[s]![ci]!}`),
	);
	// Union of all candidate models appearing in suffix [startIdx..n-1] for sound usedModels key projection.
	const suffixModels: Array<Set<string>> = new Array(n + 1);
	suffixModels[n] = new Set();
	for (let s = n - 1; s >= 0; s--) {
		const next = new Set(suffixModels[s + 1]!);
		for (const m of candidateLists[s]!) next.add(m);
		suffixModels[s] = next;
	}

	/**
	 * Forward-check remaining seats [startIdx..n-1] under the current prefix constraints:
	 * 1. Every remaining seat must retain >= 1 valid, agy-compatible, unused candidate.
	 * 2. When `requireUniqueModels`, the union of remaining valid candidates must be >= remaining seats
	 *    (Hall's necessary condition) and no two remaining seats may be forced to the same singleton model.
	 * 3. When `!hasIndependent`, at least one independent pair must remain achievable (prefix-to-suffix
	 *    or suffix-to-suffix among currently valid candidates).
	 */
	function forwardCheck(startIdx: number, totalAgy: number, bareAgy: boolean, hasIndependent: boolean): boolean {
		const remaining = n - startIdx;
		if (remaining <= 0) return hasIndependent;
		const validUnion = requireUniqueModels ? new Set<string>() : undefined;
		const forcedSingletons = requireUniqueModels ? new Set<string>() : undefined;
		const validPerSeat: string[][] | undefined = hasIndependent ? undefined : [];

		for (let k = startIdx; k < n; k++) {
			const list = candidateLists[k]!;
			const kinds = agyKinds[k]!;
			const fams = families[k]!;
			let count = 0;
			let sole: string | undefined;
			const seatValid: string[] | undefined = validPerSeat ? [] : undefined;
			for (let ci = 0; ci < list.length; ci++) {
				if (fams[ci] === "unknown") continue;
				const kind = kinds[ci]!;
				if (bareAgy && kind !== "none") continue;
				if (totalAgy >= 1 && kind === "bare") continue;
				const m = list[ci]!;
				if (requireUniqueModels && usedModels.has(m)) continue;
				count++;
				sole = m;
				validUnion?.add(m);
				seatValid?.push(m);
			}
			if (count === 0) return false;
			if (forcedSingletons && count === 1 && sole !== undefined) {
				if (forcedSingletons.has(sole)) return false;
				forcedSingletons.add(sole);
			}
			if (validPerSeat && seatValid) validPerSeat.push(seatValid);
		}

		if (validUnion && validUnion.size < remaining) return false;
		if (hasIndependent) return true;

		// Check prefix-to-suffix independence first.
		for (let i = 0; i < startIdx; i++) {
			const a = chosen[i]!;
			for (const seatValid of validPerSeat!) {
				for (const b of seatValid) {
					if (isIndependentPair(a, b)) return true;
				}
			}
		}
		// Check suffix-to-suffix independence among currently valid candidates.
		for (let aIdx = 0; aIdx < validPerSeat!.length; aIdx++) {
			for (let bIdx = aIdx + 1; bIdx < validPerSeat!.length; bIdx++) {
				for (const a of validPerSeat![aIdx]!) {
					const aBare = isAgyKind(a) === "bare";
					const aAgy = isAgyKind(a) !== "none";
					for (const b of validPerSeat![bIdx]!) {
						if (requireUniqueModels && a === b) continue;
						const bKind = isAgyKind(b);
						if ((aBare && bKind !== "none") || (aAgy && bKind === "bare")) continue;
						if (isIndependentPair(a, b)) return true;
					}
				}
			}
		}
		return false;
	}

	const chosenSigs = new Array<string>(n);

	function dfs(idx: number, totalAgy: number, bareAgy: boolean, hasIndependent: boolean): boolean {
		if (++visited > MAX_COUNCIL_SEARCH_NODES) return false;
		if (idx === n) {
			return hasIndependent && validateCouncilIndependence(chosen).ok;
		}
		const agyState = bareAgy ? 2 : totalAgy >= 1 ? 1 : 0;
		const prefixSigKey = hasIndependent
			? "*"
			: [...new Set(chosenSigs.slice(0, idx))].sort().join(",");
		const relevantUsed = requireUniqueModels
			? [...usedModels].filter((m) => suffixModels[idx]!.has(m)).sort().join(",")
			: "";
		const stateKey = `${idx}|${agyState}|${hasIndependent ? 1 : 0}|${prefixSigKey}|${relevantUsed}`;
		if (failedStates.has(stateKey)) return false;

		if (!forwardCheck(idx, totalAgy, bareAgy, hasIndependent)) {
			failedStates.add(stateKey);
			return false;
		}

		const list = candidateLists[idx]!;
		const kinds = agyKinds[idx]!;
		const fams = families[idx]!;
		const seatSigs = sigs[idx]!;
		for (let ci = 0; ci < list.length; ci++) {
			const m = list[ci]!;
			if (requireUniqueModels && usedModels.has(m)) continue;
			if (fams[ci] === "unknown") continue;

			const kind = kinds[ci]!;
			if (bareAgy && kind !== "none") continue;
			if (totalAgy >= 1 && kind === "bare") continue;

			let nextHasIndependent = hasIndependent;
			if (!nextHasIndependent) {
				for (let p = 0; p < idx; p++) {
					if (isIndependentPair(chosen[p]!, m)) {
						nextHasIndependent = true;
						break;
					}
				}
			}

			usedModels.add(m);
			chosen[idx] = m;
			chosenSigs[idx] = seatSigs[ci]!;
			if (dfs(idx + 1, totalAgy + (kind === "none" ? 0 : 1), bareAgy || kind === "bare", nextHasIndependent)) {
				return true;
			}
			usedModels.delete(m);
		}
		failedStates.add(stateKey);
		return false;
	}

	return dfs(0, 0, false, false) ? chosen : undefined;
}

function planCouncilTeam(
	input: FactoryRunInput,
	allowExplicitFallback: boolean,
	ctx: HealthContext,
): { councilSeats: LensSpec[]; substitutions: SeatSubstitution[]; warnings: string[] } {
	const substitutions: SeatSubstitution[] = [];
	const warnings: string[] = [];

	const rawExplicit =
		input.councilSeats && input.councilSeats.length > 0
			? input.councilSeats
			: input.lenses && input.lenses.length > 0
				? input.lenses
				: undefined;
	const hasExplicit = Boolean(rawExplicit && rawExplicit.length > 0);

	const seatSpecs: Array<{ name: string; initialModel: string; explicit: boolean }> = [];
	if (hasExplicit) {
		for (let i = 0; i < rawExplicit!.length; i++) {
			const parsed = parseCouncilSeat(rawExplicit![i]!, i);
			seatSpecs.push({ name: parsed.name, initialModel: parsed.model, explicit: true });
		}
	} else {
		const configured = ctx.config?.roles?.council ?? [];
		for (let i = 0; i < DEFAULT_COUNCIL_SEATS.length; i++) {
			const def = DEFAULT_COUNCIL_SEATS[i]!;
			seatSpecs.push({
				name: def.name,
				initialModel: configured[i] ?? def.model,
				explicit: false,
			});
		}
	}

	if (input.challenger && !seatSpecs.some((s) => s.name.toLowerCase() === "challenger")) {
		seatSpecs.push({
			name: CHALLENGER_SEAT.name,
			initialModel: ctx.config?.roles?.challenger?.[0] ?? CHALLENGER_SEAT.model,
			explicit: false,
		});
	}

	if (seatSpecs.length < 2) {
		throw new SeatPlanError(`council requires at least 2 seats (got ${seatSpecs.length})`);
	}
	if (seatSpecs.length > PROPOSAL_LABELS.length) {
		throw new SeatPlanError(`council supports at most ${PROPOSAL_LABELS.length} seats (got ${seatSpecs.length})`);
	}

	const configuredCouncil = ctx.config?.roles?.council ?? [];
	const builtinCouncilModels = [...DEFAULT_COUNCIL_SEATS.map((s) => s.model), CHALLENGER_SEAT.model];

	const candidateLists: string[][] = [];
	const vetoSummary: string[] = [];

	for (const spec of seatSpecs) {
		const pinned = spec.explicit && !allowExplicitFallback;
		if (pinned) {
			if (!spec.initialModel) {
				throw new SeatPlanError(`council seat "${spec.name}" has an empty model`);
			}
			const fam = providerFamily(spec.initialModel);
			if (fam === "unknown") {
				throw new SeatPlanError(
					`council seat "${spec.name}" uses model "${spec.initialModel}" of unknown family; explicit anthropic/openai/google models are required`,
				);
			}
			const veto = vetoReasonFor(spec.initialModel, "council", ctx);
			if (veto) {
				warnings.push(`Council seat "${spec.name}" (${spec.initialModel}) is explicitly pinned despite health issue: ${veto}`);
			}
			candidateLists.push([spec.initialModel]);
			continue;
		}

		const seeds: string[] = [spec.initialModel];
		const base = stripThinkingSuffix(spec.initialModel).base;
		const directFb = ctx.config?.fallbacks?.[spec.initialModel] ?? ctx.config?.fallbacks?.[base];
		if (directFb) seeds.push(...directFb);
		seeds.push(...configuredCouncil, ...builtinCouncilModels);

		const expanded = expandWithFallbacks(seeds, ctx.config);
		const healthy: string[] = [];
		const vetoes: string[] = [];
		for (const m of expanded) {
			if (providerFamily(m) === "unknown") continue;
			const veto = vetoReasonFor(m, "council", ctx);
			if (veto) {
				vetoes.push(`${m} (${veto})`);
				continue;
			}
			healthy.push(m);
		}
		if (vetoes.length > 0) vetoSummary.push(`${spec.name}: ${vetoes.join(", ")}`);
		candidateLists.push(boundDiverseCandidates(healthy, MAX_CANDIDATES_PER_SEAT));
	}

	// Prefer unique models across seats; if impossible (e.g. challenger shares model), allow duplicate models as long as >=2 families participate.
	const assigned =
		searchCouncilAssignment(candidateLists, true) ??
		searchCouncilAssignment(candidateLists, false);

	if (!assigned) {
		throw new SeatPlanError(
			`Cannot form a valid cross-family council team (>=2 distinct families required). Candidates: ${seatSpecs.map((s, i) => `${s.name}=[${candidateLists[i]!.join(",")}]`).join("; ")}${vetoSummary.length ? ` (vetoed: ${vetoSummary.join("; ")})` : ""}`,
		);
	}

	const councilSeats: LensSpec[] = seatSpecs.map((spec, i) => {
		const chosen = assigned[i]!;
		if (chosen !== spec.initialModel) {
			const reason = vetoReasonFor(spec.initialModel, "council", ctx) ?? "cross-family diversity";
			substitutions.push({
				seat: spec.name,
				role: "council",
				from: spec.initialModel,
				to: chosen,
				reason,
			});
			return { name: spec.name, model: chosen, swappedFrom: spec.initialModel };
		}
		return { name: spec.name, model: chosen };
	});

	return { councilSeats, substitutions, warnings };
}

/**
 * Pre-constructor async Seat Planner.
 * Resolves configured defaults against live runner health/cooldowns, catalog `missing` entries,
 * user `avoidRoles`, explicit/session pinning, and cross-family anti-collusion constraints.
 * Fails closed (`SeatPlanError`) if no valid independent team can be formed.
 */
export async function planSeats(input: FactoryRunInput, opts: PlanSeatsOptions = {}): Promise<PlannedRun> {
	const nowMs = (opts.now ?? Date.now)();
	const allowExplicitFallback = opts.allowExplicitFallback === true;

	let reports: QuotaReport[] = [];
	if (opts.quotaReports) {
		reports = opts.quotaReports;
	} else if (opts.registry) {
		try {
			reports = await opts.registry.probeAll(opts.probeOpts);
		} catch {
			// Fail open if probeAll unexpectedly rejects.
			reports = [];
		}
	}

	const reportByRunner = new Map<string, QuotaReport>();
	for (const r of reports) {
		if (r && r.runnerId) reportByRunner.set(r.runnerId, r);
	}

	const ctx: HealthContext = {
		registry: opts.registry,
		config: opts.config,
		catalog: opts.catalog,
		reportByRunner,
		nowMs,
	};

	if (input.mode === "review_only") {
		const res = planReviewOnlyTeam(input.lenses, allowExplicitFallback, ctx);
		return {
			input: { ...input, lenses: res.lenses },
			substitutions: res.substitutions,
			warnings: res.warnings,
		};
	}

	if (input.mode === "build_review") {
		const res = planBuildReviewTeam(
			"",
			input.builderModel,
			input.lenses,
			input.resumeSessionFile,
			allowExplicitFallback,
			ctx,
		);
		return {
			input: {
				...input,
				builderModel: res.builderModel,
				lenses: res.lenses,
			},
			substitutions: res.substitutions,
			warnings: res.warnings,
		};
	}

	if (input.mode === "council") {
		const res = planCouncilTeam(input, allowExplicitFallback, ctx);
		return {
			input: {
				...input,
				councilSeats: res.councilSeats,
			},
			substitutions: res.substitutions,
			warnings: res.warnings,
		};
	}

	// parallel_lanes: plan each lane independently using build_review rules.
	const substitutions: SeatSubstitution[] = [];
	const warnings: string[] = [];
	const resolvedLanes: LaneSpec[] | undefined = input.lanes
		? input.lanes.map((lane) => {
				const laneResumeSession = input.resumeLanes?.[lane.id]?.sessionFile;
				const rawBuilder = lane.builderModel ?? input.builderModel;
				const rawLenses = lane.lenses && lane.lenses.length > 0 ? lane.lenses : input.lenses;
				const res = planBuildReviewTeam(
					`lane-${lane.id}:`,
					rawBuilder,
					rawLenses,
					laneResumeSession,
					allowExplicitFallback,
					ctx,
				);
				substitutions.push(...res.substitutions);
				warnings.push(...res.warnings);
				return {
					...lane,
					builderModel: res.builderModel,
					lenses: res.lenses.map((l) => `${l.name}=${l.model}`),
				};
			})
		: undefined;

	return {
		input: {
			...input,
			lanes: resolvedLanes,
		},
		substitutions,
		warnings,
	};
}
