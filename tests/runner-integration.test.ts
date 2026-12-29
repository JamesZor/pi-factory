/**
 * pi-factory E6-04 integration tests:
 * - Pre-constructor Seat Planner (`planSeats`, `resolveSyncSeatDefaults`, `createDefaultRunnerRegistry`)
 * - Fail-closed `resolveLenses()`
 * - Configurable defaults in `resolveCouncilSeats()`
 * - Post-settlement metrics recording in `FactoryEngine` (build_review + council Borda + default-off)
 * - `index.ts` busy-slot reservation before async pre-flight (`launching`), `session_shutdown` cancellation
 * - Read-only `factory_runners` tool (`status` | `sync` | `metrics`)
 * - `/factory runners [status | sync | metrics | note]` subcommand + completions
 * - Launcher sync cached defaults/warnings (zero subprocesses)
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";

import { resolveCouncilSeats } from "../extensions/pi-factory/council.ts";
import {
	CrossFamilyConflictError,
	DEFAULT_BUILDER_MODEL,
	DEFAULT_CORRECTNESS_MODEL,
	DEFAULT_SECURITY_MODEL,
	FactoryEngine,
	resolveLenses,
} from "../extensions/pi-factory/engine.ts";
import piFactory from "../extensions/pi-factory/index.ts";
import {
	type ModelCatalog,
	loadRunnerUserConfigSync,
} from "../extensions/pi-factory/runners/catalog.ts";
import { loadSeatMetricsSync } from "../extensions/pi-factory/runners/metrics.ts";
import {
	SeatPlanError,
	createDefaultRunnerRegistry,
	planSeats,
	resolveSyncSeatDefaults,
} from "../extensions/pi-factory/runners/planner.ts";
import { RunnerRegistry } from "../extensions/pi-factory/runners/registry.ts";
import type {
	AgentRunner,
	ModelInfo,
	ProbeOptions,
	QuotaReport,
	RegisteredRunner,
	RunOptions,
	RunnerResult,
	RunnerUserConfig,
} from "../extensions/pi-factory/types.ts";
import { bannerTitle, inferLaunchPlan } from "../extensions/pi-factory/ui/launcher.ts";

// Hermetic: piFactory() no-ops when PI_FACTORY_CHILD=1 (inherited by factory builders).
delete process.env.PI_FACTORY_CHILD;

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-factory-e6-04-"));
after(() => {
	fs.rmSync(TMP, { recursive: true, force: true });
});

let seq = 0;
function tmpDir(prefix: string): string {
	const dir = path.join(TMP, `${prefix}-${++seq}`);
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}

function sh(cwd: string, cmd: string, args: string[]): string {
	return execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function makeRepo(files: Record<string, string> = { "README.md": "hello\n" }): string {
	const dir = tmpDir("repo");
	sh(dir, "git", ["init", "-q", "-b", "main"]);
	sh(dir, "git", ["config", "user.email", "t@example.com"]);
	sh(dir, "git", ["config", "user.name", "t"]);
	sh(dir, "git", ["config", "commit.gpgsign", "false"]);
	for (const [rel, content] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
		fs.writeFileSync(path.join(dir, rel), content);
	}
	sh(dir, "git", ["add", "-A"]);
	sh(dir, "git", ["commit", "-q", "-m", "init"]);
	return dir;
}

function okResult(text: string, overrides: Partial<RunnerResult> = {}): RunnerResult {
	return {
		status: "ok",
		text,
		telemetry: { turn: 1, activity: "done", inputTokens: 100, outputTokens: 50, totalTokens: 150, cost: 0.01 },
		stderrTail: "",
		exitCode: 0,
		signal: null,
		...overrides,
	};
}

function makeMockRegisteredRunner(opts: {
	id: string;
	canHandle: (m: string) => boolean;
	describe: (m: string) => ModelInfo;
	models?: ModelInfo[];
	quota?: QuotaReport | ((probeOpts?: ProbeOptions) => Promise<QuotaReport>);
	onRun?: (runOpts: RunOptions) => Promise<RunnerResult>;
}): RegisteredRunner {
	return {
		id: opts.id,
		canHandle: opts.canHandle,
		describe: opts.describe,
		async listModels(): Promise<ModelInfo[]> {
			return opts.models ? opts.models.map((m) => ({ ...m })) : [];
		},
		async checkQuota(probeOpts?: ProbeOptions): Promise<QuotaReport> {
			if (typeof opts.quota === "function") return opts.quota(probeOpts);
			return (
				opts.quota ?? {
					runnerId: opts.id,
					supported: true,
					authStatus: "ready",
					windows: [],
					checkedAt: "2026-12-14T00:00:00.000Z",
				}
			);
		},
		async run(runOpts: RunOptions): Promise<RunnerResult> {
			if (opts.onRun) return opts.onRun(runOpts);
			return okResult('```json\n{"verdict":"APPROVED","findings":[]}\n```');
		},
	};
}

function makeTestRegistry(overrides?: {
	piQuota?: QuotaReport | ((opts?: ProbeOptions) => Promise<QuotaReport>);
	agyQuota?: QuotaReport | ((opts?: ProbeOptions) => Promise<QuotaReport>);
	claudeQuota?: QuotaReport | ((opts?: ProbeOptions) => Promise<QuotaReport>);
	piModels?: ModelInfo[];
	agyModels?: ModelInfo[];
	claudeModels?: ModelInfo[];
	onRun?: (opts: RunOptions) => Promise<RunnerResult>;
	now?: () => number;
}): RunnerRegistry {
	const reg = new RunnerRegistry({ now: overrides?.now });
	reg.register(
		makeMockRegisteredRunner({
			id: "pi",
			canHandle: (m) => !m.startsWith("cli:") && !m.startsWith("api:") && !m.startsWith("local:"),
			describe: (m) => {
				const slash = m.indexOf("/");
				const prov = slash > 0 ? m.slice(0, slash).toLowerCase() : "pi";
				const fam =
					prov.startsWith("cpro") || m.includes("claude")
						? "anthropic"
						: prov.startsWith("openai") || m.includes("gpt")
							? "openai"
							: prov.startsWith("google") || m.includes("gemini")
								? "google"
								: "unknown";
				return { id: m, runnerId: "pi", family: fam, providerKey: prov, source: "inferred" };
			},
			models: overrides?.piModels ?? [
				{ id: DEFAULT_BUILDER_MODEL, runnerId: "pi", family: "anthropic", providerKey: "cpro", contextWindow: 200_000, source: "discovered" },
				{ id: DEFAULT_CORRECTNESS_MODEL, runnerId: "pi", family: "openai", providerKey: "openai-codex", contextWindow: 272_000, source: "discovered" },
				{ id: DEFAULT_SECURITY_MODEL, runnerId: "pi", family: "google", providerKey: "google-ai-ultra", contextWindow: 1_000_000, source: "discovered" },
			],
			quota: overrides?.piQuota,
			onRun: overrides?.onRun,
		}),
	);
	reg.register(
		makeMockRegisteredRunner({
			id: "cli:agy",
			canHandle: (m) => m === "cli:agy" || m.startsWith("cli:agy/"),
			describe: (m) => {
				const slug = m.includes("/") ? m.slice(m.indexOf("/") + 1) : undefined;
				const s = (slug ?? "").toLowerCase();
				const fam = /claude|opus|sonnet|haiku/.test(s)
					? "anthropic"
					: /^gpt|^o\d|codex/.test(s)
						? "openai"
						: "google";
				return { id: m, runnerId: "cli:agy", family: fam, providerKey: `cli:agy:${fam}`, source: "inferred", pinnedModel: slug };
			},
			models: overrides?.agyModels ?? [
				{ id: "cli:agy/gemini-4-neon", runnerId: "cli:agy", family: "google", providerKey: "cli:agy:google", source: "discovered", pinnedModel: "gemini-4-neon" },
				{ id: "cli:agy/claude-opus-4-6", runnerId: "cli:agy", family: "anthropic", providerKey: "cli:agy:anthropic", source: "discovered", pinnedModel: "claude-opus-4-6" },
				{ id: "cli:agy/gpt-5", runnerId: "cli:agy", family: "openai", providerKey: "cli:agy:openai", source: "discovered", pinnedModel: "gpt-5" },
			],
			quota: overrides?.agyQuota,
			onRun: overrides?.onRun,
		}),
	);
	reg.register(
		makeMockRegisteredRunner({
			id: "cli:claude",
			canHandle: (m) => m === "cli:claude" || m.startsWith("cli:claude/"),
			describe: (m) => {
				const slug = m.includes("/") ? m.slice(m.indexOf("/") + 1) : undefined;
				return { id: m, runnerId: "cli:claude", family: "anthropic", providerKey: "cli:claude", source: "static", pinnedModel: slug };
			},
			models: overrides?.claudeModels ?? [
				{ id: "cli:claude/opus", runnerId: "cli:claude", family: "anthropic", providerKey: "cli:claude", contextWindow: 200_000, source: "static", pinnedModel: "opus" },
				{ id: "cli:claude/sonnet", runnerId: "cli:claude", family: "anthropic", providerKey: "cli:claude", contextWindow: 200_000, source: "static", pinnedModel: "sonnet" },
			],
			quota: overrides?.claudeQuota,
			onRun: overrides?.onRun,
		}),
	);
	return reg;
}

// --- 1. Planner & default registry -----------------------------------------------------

describe("E6-04: createDefaultRunnerRegistry & resolveSyncSeatDefaults", () => {
	test("createDefaultRunnerRegistry registers pi, cli:agy, cli:claude, and cli:codex", () => {
		const reg = createDefaultRunnerRegistry();
		const ids = reg.list().map((r) => r.id).sort();
		assert.deepEqual(ids, ["cli:agy", "cli:claude", "cli:codex", "pi"]);
		assert.equal(reg.resolve("cpro/claude-opus-5-5").id, "pi");
		assert.equal(reg.resolve("cli:agy/gemini-4-neon").id, "cli:agy");
		assert.equal(reg.resolve("cli:claude/opus").id, "cli:claude");
		assert.equal(reg.resolve("cli:codex/gpt-6.2-sol").id, "cli:codex");
	});

	test("resolveSyncSeatDefaults skips missing catalog entries and avoidRoles with warnings", () => {
		const config: RunnerUserConfig = {
			roles: {
				builder: ["cpro/retired-model", "cli:claude/opus"],
				correctness: ["openai-codex/avoided-gpt", "openai-codex/gpt-6.2-sol"],
				council: ["cpro/retired-model", "cli:claude/opus", "openai-codex/gpt-6.2-sol", "google-ai-ultra/gemini-4-neon"],
			},
			modelNotes: {
				"openai-codex/avoided-gpt": { avoidRoles: ["reviewer"], note: "flaky verdicts" },
			},
		};
		const catalog: ModelCatalog = {
			version: 1,
			syncedAt: "2026-12-14T00:00:00.000Z",
			models: [
				{
					id: "cpro/retired-model",
					runnerId: "pi",
					family: "anthropic",
					providerKey: "cpro",
					source: "discovered",
					status: "missing",
					firstSeenAt: "2026-12-01T00:00:00.000Z",
					lastSeenAt: "2026-12-01T00:00:00.000Z",
				},
			],
		};

		const defaults = resolveSyncSeatDefaults(config, catalog);
		assert.equal(defaults.builderModel, "cli:claude/opus");
		assert.equal(defaults.correctnessModel, "openai-codex/gpt-6.2-sol");
		assert.equal(defaults.securityModel, DEFAULT_SECURITY_MODEL);
		assert.deepEqual(
			defaults.councilSeats.map((s) => s.model),
			["cli:claude/opus", "openai-codex/gpt-6.2-sol", "google-ai-ultra/gemini-4-neon"],
		);
		assert.ok(defaults.warnings.some((w) => w.includes("cpro/retired-model")));
		assert.ok(defaults.warnings.some((w) => w.includes("openai-codex/avoided-gpt")));
	});
});

// --- 2. planSeats ----------------------------------------------------------------------

describe("E6-04: planSeats pre-constructor seat planner", () => {
	const NOW = Date.parse("2026-12-14T12:00:00.000Z");

	test("explicitly requested seat models stay pinned by default even when unhealthy", async () => {
		const reg = makeTestRegistry({
			piQuota: {
				runnerId: "pi",
				supported: false,
				authStatus: "not_ready",
				windows: [],
				providers: {
					cpro: { authStatus: "not_ready", detail: "expired" },
					"openai-codex": { authStatus: "ready" },
				},
				checkedAt: new Date(NOW).toISOString(),
			},
			now: () => NOW,
		});

		const planned = await planSeats(
			{
				mode: "build_review",
				task: "test",
				cwd: TMP,
				builderModel: "cpro/claude-opus-5-5",
				lenses: ["correctness=openai-codex/gpt-6.2-sol"],
			},
			{ registry: reg, now: () => NOW },
		);

		assert.equal(planned.input.builderModel, "cpro/claude-opus-5-5");
		assert.equal(planned.substitutions.length, 0);
		assert.ok(planned.warnings.some((w) => w.includes("explicitly pinned") && w.includes("cpro/claude-opus-5-5")));
	});

	test("allowExplicitFallback: true permits substituting unhealthy explicit models", async () => {
		const reg = makeTestRegistry({
			piQuota: {
				runnerId: "pi",
				supported: false,
				authStatus: "not_ready",
				windows: [],
				providers: {
					cpro: { authStatus: "not_ready", detail: "expired" },
					"openai-codex": { authStatus: "ready" },
				},
				checkedAt: new Date(NOW).toISOString(),
			},
			now: () => NOW,
		});

		const planned = await planSeats(
			{
				mode: "build_review",
				task: "test",
				cwd: TMP,
				builderModel: "cpro/claude-opus-5-5",
				lenses: ["correctness=openai-codex/gpt-6.2-sol"],
			},
			{
				registry: reg,
				config: { fallbacks: { "cpro/claude-opus-5-5": ["cli:claude/opus"] } },
				allowExplicitFallback: true,
				now: () => NOW,
			},
		);

		assert.equal(planned.input.builderModel, "cli:claude/opus");
		assert.equal(planned.substitutions.length, 1);
		assert.equal(planned.substitutions[0]!.from, "cpro/claude-opus-5-5");
		assert.equal(planned.substitutions[0]!.to, "cli:claude/opus");
	});

	test("session pinning: resumeSessionFile NEVER substitutes builder even when allowExplicitFallback is true", async () => {
		const reg = makeTestRegistry({
			piQuota: {
				runnerId: "pi",
				supported: false,
				authStatus: "invalid",
				windows: [],
				providers: {
					cpro: { authStatus: "invalid" },
					"openai-codex": { authStatus: "ready" },
				},
				checkedAt: new Date(NOW).toISOString(),
			},
			now: () => NOW,
		});

		const planned = await planSeats(
			{
				mode: "build_review",
				task: "resume",
				cwd: TMP,
				builderModel: "cpro/claude-opus-5-5",
				lenses: ["correctness"],
				resumeSessionFile: "/tmp/prev-builder.jsonl",
			},
			{
				registry: reg,
				config: { fallbacks: { "cpro/claude-opus-5-5": ["cli:claude/opus"] } },
				allowExplicitFallback: true,
				now: () => NOW,
			},
		);

		assert.equal(planned.input.builderModel, "cpro/claude-opus-5-5");
		assert.ok(planned.warnings.some((w) => w.includes("session-pinned")));
	});

	test("auto-failover across active cooldown, not_ready, exhausted quota, and avoidRoles", async () => {
		const reg = makeTestRegistry({
			piQuota: {
				runnerId: "pi",
				supported: false,
				authStatus: "not_ready",
				windows: [],
				providers: {
					cpro: { authStatus: "not_ready" },
					"openai-codex": { authStatus: "ready", cooldownUntil: new Date(NOW + 60_000).toISOString() },
					"google-ai-ultra": { authStatus: "ready" },
				},
				checkedAt: new Date(NOW).toISOString(),
			},
			now: () => NOW,
		});

		const config: RunnerUserConfig = {
			roles: {
				builder: ["cpro/claude-opus-5-5", "cli:claude/opus"],
				correctness: ["openai-codex/gpt-6.2-sol", "google-ai-ultra/gemini-4-neon", "cli:agy/gemini-4-neon"],
			},
			modelNotes: {
				"google-ai-ultra/gemini-4-neon": { avoidRoles: ["reviewer"], note: "avoid as reviewer" },
			},
		};

		const planned = await planSeats(
			{ mode: "build_review", task: "failover test", cwd: TMP, lenses: ["correctness"] },
			{ registry: reg, config, now: () => NOW },
		);

		assert.equal(planned.input.builderModel, "cli:claude/opus");
		assert.deepEqual(planned.input.lenses, [
			{ name: "correctness", model: "cli:agy/gemini-4-neon", swappedFrom: "openai-codex/gpt-6.2-sol" },
		]);
		assert.equal(planned.substitutions.length, 2);
	});

	test("agy bucket attribution isolation: exhausted Claude/GPT bucket never vetoes Gemini", async () => {
		const reg = makeTestRegistry({
			agyQuota: {
				runnerId: "cli:agy",
				supported: true,
				authStatus: "ready",
				windows: [
					{
						id: "claude-gpt-5h",
						window: "5h",
						label: "Claude + GPT",
						remainingFraction: 0,
						remainingPct: 0,
						status: "exhausted",
						appliesTo: ["anthropic", "openai"],
					},
					{
						id: "gemini-5h",
						window: "5h",
						label: "Gemini",
						remainingFraction: 0.9,
						remainingPct: 90,
						status: "ok",
						appliesTo: ["google"],
					},
				],
				checkedAt: new Date(NOW).toISOString(),
			},
			now: () => NOW,
		});

		const config: RunnerUserConfig = {
			roles: {
				builder: ["cli:agy/claude-opus-4-6", "cli:claude/opus"],
				security: ["cli:agy/gpt-5", "cli:agy/gemini-4-neon"],
			},
		};

		const planned = await planSeats(
			{ mode: "build_review", task: "bucket isolation", cwd: TMP, lenses: ["security"] },
			{ registry: reg, config, now: () => NOW },
		);

		// cli:agy/claude-opus-4-6 vetoed -> cli:claude/opus; cli:agy/gpt-5 vetoed -> cli:agy/gemini-4-neon (NOT vetoed!)
		assert.equal(planned.input.builderModel, "cli:claude/opus");
		assert.deepEqual(planned.input.lenses, [
			{ name: "security", model: "cli:agy/gemini-4-neon", swappedFrom: "cli:agy/gpt-5" },
		]);
	});

	test("fails open on unknown health or probe timeout", async () => {
		const reg = makeTestRegistry({
			piQuota: async () => {
				throw new Error("probe timeout");
			},
			agyQuota: {
				runnerId: "cli:agy",
				supported: true,
				authStatus: "unknown",
				windows: [{ id: "w", window: "5h", status: "unknown" }],
				checkedAt: new Date(NOW).toISOString(),
			},
			now: () => NOW,
		});

		const planned = await planSeats(
			{ mode: "build_review", task: "fail open", cwd: TMP, lenses: ["correctness"] },
			{ registry: reg, now: () => NOW },
		);

		assert.equal(planned.input.builderModel, DEFAULT_BUILDER_MODEL);
		assert.deepEqual(planned.input.lenses, [{ name: "correctness", model: DEFAULT_CORRECTNESS_MODEL }]);
		assert.equal(planned.substitutions.length, 0);
	});

	test("bounded deterministic search backtracks past greedy builder pick to preserve cross-family independence", async () => {
		const reg = makeTestRegistry({ now: () => NOW });
		// Builder prefers openai first, then anthropic. Reviewer is explicitly pinned to openai.
		// Greedy builder pick (openai) would collide with pinned openai reviewer; search must pick anthropic builder!
		const config: RunnerUserConfig = {
			roles: {
				builder: ["openai-codex/gpt-6.2-sol", "cpro/claude-opus-5-5"],
			},
		};

		const planned = await planSeats(
			{
				mode: "build_review",
				task: "non-greedy search",
				cwd: TMP,
				lenses: ["correctness=openai-codex/gpt-6.2-sol"],
			},
			{ registry: reg, config, now: () => NOW },
		);

		assert.equal(planned.input.builderModel, "cpro/claude-opus-5-5");
		assert.deepEqual(planned.input.lenses, [{ name: "correctness", model: "openai-codex/gpt-6.2-sol" }]);
	});

	test("fails closed (SeatPlanError) when no valid cross-family team exists", async () => {
		const reg = makeTestRegistry({
			piQuota: {
				runnerId: "pi",
				supported: false,
				authStatus: "not_ready",
				windows: [],
				providers: {
					cpro: { authStatus: "ready" },
					"openai-codex": { authStatus: "not_ready" },
					"google-ai-ultra": { authStatus: "not_ready" },
				},
				checkedAt: new Date(NOW).toISOString(),
			},
			agyQuota: {
				runnerId: "cli:agy",
				supported: true,
				authStatus: "not_ready",
				windows: [],
				checkedAt: new Date(NOW).toISOString(),
			},
			now: () => NOW,
		});

		// Only anthropic models are healthy across all runners -> impossible to build a cross-family team.
		await assert.rejects(
			() => planSeats({ mode: "build_review", task: "impossible", cwd: TMP }, { registry: reg, now: () => NOW }),
			SeatPlanError,
		);
		await assert.rejects(
			() => planSeats({ mode: "council", task: "impossible council", cwd: TMP }, { registry: reg, now: () => NOW }),
			SeatPlanError,
		);
	});

	test("unattributed exhausted quota windows fail open across both multi-family and single-family runners unless explicitly attributed", async () => {
		const reg = makeTestRegistry({
			agyQuota: {
				runnerId: "cli:agy",
				supported: true,
				authStatus: "ready",
				windows: [
					{
						id: "unscoped-5h",
						window: "5h",
						label: "Unknown bucket",
						remainingFraction: 0,
						remainingPct: 0,
						status: "exhausted",
						// appliesTo omitted -> inconclusive attribution -> must fail open
					},
				],
				checkedAt: new Date(NOW).toISOString(),
			},
			claudeQuota: {
				runnerId: "cli:claude",
				supported: true,
				authStatus: "ready",
				windows: [
					{
						id: "claude-unscoped-5h",
						window: "5h",
						remainingFraction: 0,
						remainingPct: 0,
						status: "exhausted",
						// appliesTo omitted -> even on single-family runner, do not veto without explicit attribution
					},
					{
						id: "claude-sonnet-5h",
						window: "5h",
						remainingFraction: 0,
						remainingPct: 0,
						status: "exhausted",
						appliesTo: ["sonnet"],
					},
				],
				checkedAt: new Date(NOW).toISOString(),
			},
			now: () => NOW,
		});

		// 1. Both cli:claude/opus and cli:agy/gemini-4-neon survive unattributed windows
		const plannedOpen = await planSeats(
			{ mode: "build_review", task: "unscoped window check", cwd: TMP, lenses: ["security"] },
			{
				registry: reg,
				config: {
					roles: {
						builder: ["cli:claude/opus", "cpro/claude-opus-5-5"],
						security: ["cli:agy/gemini-4-neon", "google-ai-ultra/gemini-4-neon"],
					},
				},
				now: () => NOW,
			},
		);
		assert.equal(plannedOpen.input.builderModel, "cli:claude/opus");
		assert.deepEqual(plannedOpen.input.lenses, [{ name: "security", model: "cli:agy/gemini-4-neon" }]);

		// 2. Explicitly attributed bucket ("sonnet") DOES veto cli:claude/sonnet -> falls back to cli:claude/opus
		const plannedScoped = await planSeats(
			{ mode: "build_review", task: "scoped sonnet check", cwd: TMP, lenses: ["security"] },
			{
				registry: reg,
				config: {
					roles: {
						builder: ["cli:claude/sonnet", "cli:claude/opus"],
						security: ["cli:agy/gemini-4-neon"],
					},
				},
				now: () => NOW,
			},
		);
		assert.equal(plannedScoped.input.builderModel, "cli:claude/opus");
	});

	test("council enforces explicit pinned cross-family slugs when sharing cli:agy transport", async () => {
		const reg = makeTestRegistry({ now: () => NOW });

		// Bare cli:agy paired with another cli:agy seat MUST fail closed in both planSeats and resolveCouncilSeats
		await assert.rejects(
			() =>
				planSeats(
					{ mode: "council", task: "shared agy", cwd: TMP, councilSeats: ["cli:agy", "cli:agy/claude-opus-4-6"] },
					{ registry: reg, now: () => NOW },
				),
			SeatPlanError,
		);
		await assert.rejects(
			() =>
				planSeats(
					{
						mode: "council",
						task: "shared agy 3-seat",
						cwd: TMP,
						councilSeats: ["cli:agy", "cli:agy/claude-opus-4-6", "openai-codex/gpt-6.2-sol"],
					},
					{ registry: reg, now: () => NOW },
				),
			SeatPlanError,
		);
		assert.throws(() => resolveCouncilSeats(["cli:agy", "cli:agy/claude-opus-4-6"]), /explicit cross-family model slug/i);

		// Explicit cross-family pinned agy slugs ARE accepted
		const pinnedAgy = await planSeats(
			{
				mode: "council",
				task: "pinned agy",
				cwd: TMP,
				councilSeats: ["cli:agy/gemini-4-neon", "cli:agy/claude-opus-4-6"],
			},
			{ registry: reg, now: () => NOW },
		);
		assert.equal(pinnedAgy.input.councilSeats?.length, 2);

		// Single bare cli:agy paired with a different transport (cli:claude) IS accepted
		const mixedTransport = await planSeats(
			{ mode: "council", task: "mixed transport", cwd: TMP, councilSeats: ["cli:agy", "cli:claude/opus"] },
			{ registry: reg, now: () => NOW },
		);
		assert.equal(mixedTransport.input.councilSeats?.length, 2);

		// Regression: challenger enabled + bare cli:agy first + 10 distinct cli:agy/gemini-* models + built-ins avoided
		// Must prune bare cli:agy immediately and find the 4 pinned models instead of exhausting DFS node budget.
		const tenGeminis = Array.from({ length: 10 }, (_, i) => `cli:agy/gemini-4-v${i}`);
		const plannedPruned = await planSeats(
			{ mode: "council", task: "challenger shared agy pruning", cwd: TMP, challenger: true },
			{
				registry: reg,
				config: {
					roles: {
						council: ["cli:agy", "cli:agy/claude-opus-4-6", ...tenGeminis],
					},
					modelNotes: {
						"cpro/claude-opus-5-5": { avoidRoles: ["council"] },
						"cpro/claude-sonnet-5-5": { avoidRoles: ["council"] },
						"openai-codex/gpt-6.2-sol": { avoidRoles: ["council"] },
						"google-ai-ultra/gemini-4-neon": { avoidRoles: ["council"] },
					},
				},
				now: () => NOW,
			},
		);
		assert.equal(plannedPruned.input.councilSeats?.length, 4);
		const chosenModels = plannedPruned.input.councilSeats!.map((s) => (typeof s === "string" ? s : s.model));
		assert.ok(!chosenModels.includes("cli:agy"), "must not select bare cli:agy alongside other cli:agy seats");
		assert.ok(chosenModels.includes("cli:agy/claude-opus-4-6"), "must include pinned anthropic agy seat");
		assert.doesNotThrow(() => resolveCouncilSeats(plannedPruned.input.councilSeats));
	});

	test("long colliding or vetoed preference prefixes never truncate away independent healthy candidates", async () => {
		const reg = makeTestRegistry({ now: () => NOW });
		const manyOpenAi = Array.from({ length: 14 }, (_, i) => `openai-codex/gpt-6.${i}`);
		const manyAvoidedBuilders = Array.from({ length: 14 }, (_, i) => `cpro/avoided-builder-${i}`);
		const modelNotes: RunnerUserConfig["modelNotes"] = {};
		for (const m of manyAvoidedBuilders) {
			modelNotes[m] = { avoidRoles: ["builder"] };
		}

		// 1. Pinned OpenAI builder + 14 OpenAI reviewer prefs followed by Claude reviewer at index 14
		const plannedReview = await planSeats(
			{
				mode: "build_review",
				task: "long reviewer prefix",
				cwd: TMP,
				builderModel: "openai-codex/gpt-6.2-sol",
				lenses: ["correctness"],
			},
			{
				registry: reg,
				config: { roles: { correctness: [...manyOpenAi, "cpro/claude-opus-5-5"] } },
				now: () => NOW,
			},
		);
		assert.equal(plannedReview.input.builderModel, "openai-codex/gpt-6.2-sol");
		assert.equal((plannedReview.input.lenses?.[0] as { model: string }).model, "cpro/claude-opus-5-5");

		// 2. 14 avoided builder prefs followed by healthy Anthropic builder at index 14
		const plannedBuilder = await planSeats(
			{ mode: "build_review", task: "long vetoed builder prefix", cwd: TMP, lenses: ["correctness"] },
			{
				registry: reg,
				config: {
					roles: { builder: [...manyAvoidedBuilders, "cli:claude/opus"] },
					modelNotes,
				},
				now: () => NOW,
			},
		);
		assert.equal(plannedBuilder.input.builderModel, "cli:claude/opus");

		// 3. Council with 14 OpenAI prefs before Anthropic/Google
		const plannedCouncil = await planSeats(
			{ mode: "council", task: "long council prefix", cwd: TMP },
			{
				registry: reg,
				config: { roles: { council: [...manyOpenAi, "cpro/claude-opus-5-5", "google-ai-ultra/gemini-4-neon"] } },
				now: () => NOW,
			},
		);
		assert.equal(plannedCouncil.input.councilSeats?.length, 3);
		assert.ok(plannedCouncil.input.councilSeats!.some((s) => (typeof s === "string" ? s : s.model) === "cpro/claude-opus-5-5"));
	});
});

// --- 3. resolveLenses & resolveCouncilSeats --------------------------------------------

describe("E6-04: resolveLenses fail-closed & resolveCouncilSeats defaults", () => {
	test("resolveLenses throws CrossFamilyConflictError when no independent swap candidate exists", () => {
		assert.throws(
			() =>
				resolveLenses(
					"build_review",
					"cpro/claude-opus-5-5",
					["correctness=cpro/claude-sonnet-5-5"],
					["cpro/claude-haiku-4-5"],
				),
			CrossFamilyConflictError,
		);
		assert.throws(
			() => resolveLenses("build_review", "cpro/claude-opus-5-5", ["correctness=cpro/claude-sonnet-5-5"], []),
			CrossFamilyConflictError,
		);
	});

	test("resolveCouncilSeats accepts optional custom defaults while staying backward compatible", () => {
		const customDefaults = [
			{ name: "arch", model: "cli:claude/opus" },
			{ name: "sys", model: "cli:agy/gemini-4-neon" },
		];
		const seats = resolveCouncilSeats(undefined, false, customDefaults);
		assert.deepEqual(seats, customDefaults);
		const fallback = resolveCouncilSeats();
		assert.equal(fallback.length, 3);
	});
});

// --- 4. FactoryEngine post-settlement metrics recording --------------------------------

describe("E6-04: FactoryEngine post-settlement metrics recording", () => {
	test("records builder & reviewer metrics on build_review settlement when metricsPath is set", async () => {
		const repo = makeRepo({ "src.txt": "v0\n" });
		const runsRoot = tmpDir("runs");
		const metricsPath = path.join(tmpDir("metrics"), "metrics.jsonl");
		let buildCalls = 0;

		const runner: AgentRunner = {
			async run(opts: RunOptions): Promise<RunnerResult> {
				if (!opts.readOnly) {
					buildCalls++;
					fs.writeFileSync(path.join(opts.cwd, "src.txt"), `v${buildCalls}\n`);
					return okResult("built", { sessionFile: path.join(TMP, "b.jsonl") });
				}
				if (buildCalls === 1) {
					return okResult(
						'```json\n{"verdict":"REQUEST_CHANGES","findings":[{"severity":"P1","title":"needs v2","file":"src.txt"}]}\n```',
					);
				}
				return okResult('```json\n{"verdict":"APPROVED","findings":[]}\n```');
			},
		};

		const engine = new FactoryEngine(
			{ runner, runsRoot, metricsPath, recordMetrics: true },
			{
				mode: "build_review",
				task: "update src.txt",
				cwd: repo,
				owns: ["src.txt"],
				checkCommand: "test -f src.txt",
				autoRecon: false,
				lenses: ["correctness"],
			},
		);

		const res = await engine.run();
		assert.equal(res.status, "verified");

		const events = loadSeatMetricsSync({ metricsPath });
		assert.equal(events.length, 2);
		const builderEv = events.find((e) => e.role === "builder");
		const reviewerEv = events.find((e) => e.role === "reviewer");
		assert.ok(builderEv);
		assert.equal(builderEv.gatePassedFirstRound, true);
		assert.equal(builderEv.repairRounds, 1);
		assert.equal(builderEv.status, "ok");

		assert.ok(reviewerEv);
		assert.equal(reviewerEv.verdict, "APPROVED");
		assert.equal(reviewerEv.blockingFindings, 1);
		assert.equal(reviewerEv.status, "ok");
	});

	test("records council Borda points and firstPlace on council settlement", async () => {
		const repo = makeRepo();
		const runsRoot = tmpDir("runs");
		const metricsPath = path.join(tmpDir("metrics"), "council-metrics.jsonl");

		const runner: AgentRunner = {
			async run(opts: RunOptions): Promise<RunnerResult> {
				if (opts.prompt.includes("ANONYMIZED PROPOSALS")) {
					return okResult(
						'```json\n{"critiques":{"A":"good A","B":"ok B","C":"ok C"},"ranking":["A","B","C"],"agreements":["agree"],"traps":[],"clashes":[]}\n```',
					);
				}
				return okResult("Concrete architectural proposal with invariants and trade-offs.");
			},
		};

		const engine = new FactoryEngine(
			{ runner, runsRoot, metricsPath, recordMetrics: true },
			{ mode: "council", task: "architecture question", cwd: repo, autoRecon: false },
		);

		const res = await engine.run();
		assert.equal(res.status, "verified");

		const events = loadSeatMetricsSync({ metricsPath });
		assert.equal(events.length, 3);
		for (const ev of events) {
			assert.equal(ev.role, "council");
			assert.equal(ev.bordaMax, 6);
			assert.equal(typeof ev.bordaPts, "number");
		}
		assert.equal(events.filter((e) => e.firstPlace === true).length, 1);
		assert.equal(events.find((e) => e.firstPlace === true)?.bordaPts, 6);
	});

	test("does not write metrics when recordMetrics is omitted and metricsPath is not set", async () => {
		const repo = makeRepo();
		const runsRoot = tmpDir("runs");
		const sentinelMetrics = path.join(tmpDir("no-metrics"), "should-not-exist.jsonl");
		const prevEnv = process.env.PI_FACTORY_METRICS_PATH;
		process.env.PI_FACTORY_METRICS_PATH = sentinelMetrics;
		try {
			const runner: AgentRunner = {
				async run(): Promise<RunnerResult> {
					return okResult('```json\n{"verdict":"APPROVED","findings":[]}\n```');
				},
			};
			const engine = new FactoryEngine(
				{ runner, runsRoot },
				{ mode: "review_only", task: "check", cwd: repo, autoRecon: false },
			);
			const res = await engine.run();
			assert.equal(res.status, "verified");
			assert.equal(fs.existsSync(sentinelMetrics), false);
		} finally {
			if (prevEnv === undefined) delete process.env.PI_FACTORY_METRICS_PATH;
			else process.env.PI_FACTORY_METRICS_PATH = prevEnv;
		}
	});

	test("records distinct per-seat settlement durations for fast vs slow parallel reviewers", async () => {
		const repo = makeRepo();
		const runsRoot = tmpDir("runs");
		const metricsPath = path.join(tmpDir("metrics"), "parallel-durations.jsonl");

		const runner: AgentRunner = {
			async run(opts: RunOptions): Promise<RunnerResult> {
				const delayMs = opts.model === DEFAULT_CORRECTNESS_MODEL ? 10 : 140;
				await new Promise((r) => setTimeout(r, delayMs));
				return okResult('```json\n{"verdict":"APPROVED","findings":[]}\n```');
			},
		};

		const engine = new FactoryEngine(
			{ runner, runsRoot, metricsPath, recordMetrics: true },
			{
				mode: "review_only",
				task: "parallel timing check",
				cwd: repo,
				autoRecon: false,
				lenses: [
					`correctness=${DEFAULT_CORRECTNESS_MODEL}`,
					`security=${DEFAULT_SECURITY_MODEL}`,
				],
			},
		);

		const res = await engine.run();
		assert.equal(res.status, "verified");

		const events = loadSeatMetricsSync({ metricsPath });
		assert.equal(events.length, 2);
		const fastEv = events.find((e) => e.model === DEFAULT_CORRECTNESS_MODEL);
		const slowEv = events.find((e) => e.model === DEFAULT_SECURITY_MODEL);
		assert.ok(fastEv && slowEv);
		assert.equal(fastEv.status, "ok");
		assert.equal(slowEv.status, "ok");
		assert.ok(
			fastEv.durationMs < slowEv.durationMs,
			`fast seat (${fastEv.durationMs}ms) must record shorter duration than slow seat (${slowEv.durationMs}ms)`,
		);
		assert.ok(
			slowEv.durationMs - fastEv.durationMs >= 60,
			`expected distinct settlement gap >=60ms, got fast=${fastEv.durationMs}ms slow=${slowEv.durationMs}ms`,
		);
	});

	test("preserves completed sibling metrics and accurate status when a parallel reviewer throws or fails", async () => {
		const repo = makeRepo();
		const runsRoot = tmpDir("runs");
		const metricsPath = path.join(tmpDir("metrics"), "sibling-failure.jsonl");

		// Fast sibling throws at 10ms while slow sibling finishes ok at 100ms.
		const runner: AgentRunner = {
			async run(opts: RunOptions): Promise<RunnerResult> {
				if (opts.model === DEFAULT_CORRECTNESS_MODEL) {
					await new Promise((r) => setTimeout(r, 10));
					throw new Error("boom in fast reviewer");
				}
				await new Promise((r) => setTimeout(r, 100));
				return okResult('```json\n{"verdict":"APPROVED","findings":[]}\n```');
			},
		};

		const engine = new FactoryEngine(
			{ runner, runsRoot, metricsPath, recordMetrics: true },
			{
				mode: "review_only",
				task: "sibling throw check",
				cwd: repo,
				autoRecon: false,
				lenses: [
					`correctness=${DEFAULT_CORRECTNESS_MODEL}`,
					`security=${DEFAULT_SECURITY_MODEL}`,
				],
			},
		);

		const res = await engine.run();
		assert.equal(res.status, "failed");

		const events = loadSeatMetricsSync({ metricsPath });
		assert.equal(events.length, 2);
		const failedEv = events.find((e) => e.model === DEFAULT_CORRECTNESS_MODEL);
		const okEv = events.find((e) => e.model === DEFAULT_SECURITY_MODEL);
		assert.ok(failedEv && okEv);
		assert.equal(failedEv.status, "error");
		assert.equal(okEv.status, "ok");
		assert.ok(
			failedEv.durationMs < okEv.durationMs,
			`failed fast seat (${failedEv.durationMs}ms) should settle before slow ok seat (${okEv.durationMs}ms)`,
		);
	});

	test("records distinct per-seat durations and preserves sibling metrics on failure in parallel council stages", async () => {
		const repo = makeRepo();
		const runsRoot = tmpDir("runs");
		const metricsPath = path.join(tmpDir("metrics"), "council-parallel-timing.jsonl");

		const runner: AgentRunner = {
			async run(opts: RunOptions): Promise<RunnerResult> {
				const isFast = opts.model === DEFAULT_BUILDER_MODEL;
				await new Promise((r) => setTimeout(r, isFast ? 10 : 90));
				if (opts.prompt.includes("ANONYMIZED PROPOSALS")) {
					if (!isFast) {
						return okResult("", { status: "error", error: "critique runner failure" });
					}
					return okResult(
						'```json\n{"critiques":{"A":"good","B":"ok"},"ranking":["A","B"],"agreements":[],"traps":[],"clashes":[]}\n```',
					);
				}
				return okResult(`Proposal from ${opts.model}`);
			},
		};

		const engine = new FactoryEngine(
			{ runner, runsRoot, metricsPath, recordMetrics: true },
			{
				mode: "council",
				task: "council parallel timing & failure",
				cwd: repo,
				autoRecon: false,
				councilSeats: [
					`arch=${DEFAULT_BUILDER_MODEL}`,
					`sys=${DEFAULT_CORRECTNESS_MODEL}`,
				],
			},
		);

		const res = await engine.run();
		assert.equal(res.status, "needs_you");

		const events = loadSeatMetricsSync({ metricsPath });
		assert.equal(events.length, 2);
		const fastEv = events.find((e) => e.model === DEFAULT_BUILDER_MODEL);
		const slowEv = events.find((e) => e.model === DEFAULT_CORRECTNESS_MODEL);
		assert.ok(fastEv && slowEv);
		assert.equal(fastEv.status, "ok");
		assert.equal(slowEv.status, "error");
		assert.ok(
			fastEv.durationMs < slowEv.durationMs,
			`fast council seat (${fastEv.durationMs}ms) must record shorter cumulative duration than slow seat (${slowEv.durationMs}ms)`,
		);
	});
});

// --- 5. index.ts busy-slot lock, factory_runners tool & /factory runners ---------------

interface Harness {
	tools: Map<string, { execute: Function }>;
	commands: Map<string, { handler: Function; getArgumentCompletions?: (prefix: string) => unknown }>;
	handlers: Map<string, Function[]>;
	notifications: Array<{ text: string; level: string }>;
	ctx: any;
}

function createHarness(cwd: string, options: Parameters<typeof piFactory>[1]): Harness {
	const tools = new Map<string, { execute: Function }>();
	const commands = new Map<string, { handler: Function; getArgumentCompletions?: (prefix: string) => unknown }>();
	const handlers = new Map<string, Function[]>();
	const notifications: Array<{ text: string; level: string }> = [];

	const pi: any = {
		on(event: string, fn: Function) {
			const list = handlers.get(event) ?? [];
			list.push(fn);
			handlers.set(event, list);
		},
		registerShortcut() {},
		registerCommand(name: string, spec: any) {
			commands.set(name, spec);
		},
		registerTool(spec: any) {
			tools.set(spec.name, spec);
		},
		sendMessage() {},
	};

	const ctx: any = {
		cwd,
		mode: "tui",
		hasUI: false,
		ui: {
			notify(text: string, level = "info") {
				notifications.push({ text, level });
			},
			setWidget() {},
		},
	};

	piFactory(pi, options);
	for (const fn of handlers.get("session_start") ?? []) fn({}, ctx);
	return { tools, commands, handlers, notifications, ctx };
}

describe("E6-04: index.ts busy-slot lock, factory_runners tool, and /factory runners", () => {
	test("concurrent factory_run calls cannot race past async planSeats() pre-flight", async () => {
		const repo = makeRepo();
		const isoDir = tmpDir("busy-lock");
		let releaseProbe!: () => void;
		const probeGate = new Promise<void>((resolve) => {
			releaseProbe = resolve;
		});
		let runCalls = 0;

		const reg = makeTestRegistry({
			piQuota: async () => {
				await probeGate;
				return {
					runnerId: "pi",
					supported: false,
					authStatus: "ready",
					windows: [],
					checkedAt: "2026-12-14T12:00:00.000Z",
				};
			},
			onRun: async () => {
				runCalls++;
				return okResult('```json\n{"verdict":"APPROVED","findings":[]}\n```');
			},
		});

		const h = createHarness(repo, {
			runner: reg,
			runsRoot: path.join(isoDir, "runs"),
			catalogPath: path.join(isoDir, "catalog.json"),
			runnersConfigPath: path.join(isoDir, "runners.json"),
			metricsPath: path.join(isoDir, "metrics.jsonl"),
		});

		const tool = h.tools.get("factory_run")!;
		const p1 = tool.execute("c1", { mode: "review_only", task: "first", autoRecon: false, background: false }, undefined, undefined, h.ctx);
		// Let p1 enter planSeats() and await probeGate
		await new Promise((r) => setTimeout(r, 10));

		const r2 = await tool.execute("c2", { mode: "review_only", task: "second", autoRecon: false, background: false }, undefined, undefined, h.ctx);
		assert.equal(r2.details.error, "busy");

		releaseProbe();
		const r1 = await p1;
		assert.equal(r1.details.status, "verified");
		assert.equal(runCalls, 1);
	});

	test("session_shutdown during in-flight planSeats cancels cleanly without constructing FactoryEngine", async () => {
		const repo = makeRepo();
		const isoDir = tmpDir("shutdown-lock");
		let releaseProbe!: () => void;
		const probeGate = new Promise<void>((resolve) => {
			releaseProbe = resolve;
		});
		let runCalls = 0;

		const reg = makeTestRegistry({
			piQuota: async () => {
				await probeGate;
				return {
					runnerId: "pi",
					supported: false,
					authStatus: "ready",
					windows: [],
					checkedAt: "2026-12-14T12:00:00.000Z",
				};
			},
			onRun: async () => {
				runCalls++;
				return okResult('```json\n{"verdict":"APPROVED","findings":[]}\n```');
			},
		});

		const h = createHarness(repo, {
			runner: reg,
			runsRoot: path.join(isoDir, "runs"),
			catalogPath: path.join(isoDir, "catalog.json"),
			runnersConfigPath: path.join(isoDir, "runners.json"),
			metricsPath: path.join(isoDir, "metrics.jsonl"),
		});

		const tool = h.tools.get("factory_run")!;
		const p1 = tool.execute("c1", { mode: "review_only", task: "aborted", autoRecon: false, background: false }, undefined, undefined, h.ctx);
		await new Promise((r) => setTimeout(r, 10));

		for (const fn of h.handlers.get("session_shutdown") ?? []) fn({}, h.ctx);
		releaseProbe();

		const r1 = await p1;
		assert.ok(r1.details.error);
		assert.equal(runCalls, 0);
	});

	test("stale preflight settling after shutdown → restart cannot release the new session's launch reservation", async () => {
		const repo = makeRepo();
		const isoDir = tmpDir("stale-preflight-lock");
		const probeGates: Array<() => void> = [];
		let runCalls = 0;

		const reg = makeTestRegistry({
			piQuota: async () => {
				await new Promise<void>((resolve) => {
					probeGates.push(resolve);
				});
				return {
					runnerId: "pi",
					supported: false,
					authStatus: "ready",
					windows: [],
					checkedAt: "2026-12-14T12:00:00.000Z",
				};
			},
			onRun: async () => {
				runCalls++;
				return okResult('```json\n{"verdict":"APPROVED","findings":[]}\n```');
			},
		});

		const h = createHarness(repo, {
			runner: reg,
			runsRoot: path.join(isoDir, "runs"),
			catalogPath: path.join(isoDir, "catalog.json"),
			runnersConfigPath: path.join(isoDir, "runners.json"),
			metricsPath: path.join(isoDir, "metrics.jsonl"),
		});

		const tool = h.tools.get("factory_run")!;
		// 1. Session 1 starts preflight (acquires token 1, blocks on probeGates[0]).
		const s1Run = tool.execute("s1", { mode: "review_only", task: "session 1", autoRecon: false, background: false }, undefined, undefined, h.ctx);
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(probeGates.length, 1);

		// 2. Shutdown Session 1 and start Session 2 while Session 1's probe is still pending.
		for (const fn of h.handlers.get("session_shutdown") ?? []) fn({}, h.ctx);
		for (const fn of h.handlers.get("session_start") ?? []) fn({}, h.ctx);

		// 3. Session 2 starts preflight (acquires token 2, blocks on probeGates[1]).
		const s2Run1 = tool.execute("s2-1", { mode: "review_only", task: "session 2 first", autoRecon: false, background: false }, undefined, undefined, h.ctx);
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(probeGates.length, 2);

		// 4. Now let Session 1's stale probe settle and run its `finally` block.
		probeGates[0]!();
		const s1Res = await s1Run;
		assert.ok(s1Res.details.error, "stale session 1 preflight must not start");

		// 5. Session 2's reservation MUST STILL BE HELD; a second concurrent call must get `busy`.
		const s2Run2 = await tool.execute("s2-2", { mode: "review_only", task: "session 2 concurrent", autoRecon: false, background: false }, undefined, undefined, h.ctx);
		assert.equal(s2Run2.details.error, "busy");

		// 6. Release Session 2's probe -> only Session 2's first run executes.
		probeGates[1]!();
		const s2Res1 = await s2Run1;
		assert.equal(s2Res1.details.status, "verified");
		assert.equal(runCalls, 1);
	});

	test("factory_runners tool supports status, sync, and metrics (read-only)", async () => {
		const repo = makeRepo();
		const isoDir = tmpDir("runners-tool");
		const reg = makeTestRegistry();

		const h = createHarness(repo, {
			runner: reg,
			runsRoot: path.join(isoDir, "runs"),
			catalogPath: path.join(isoDir, "catalog.json"),
			runnersConfigPath: path.join(isoDir, "runners.json"),
			metricsPath: path.join(isoDir, "metrics.jsonl"),
		});

		const runnersTool = h.tools.get("factory_runners")!;
		assert.ok(runnersTool, "factory_runners tool must be registered");

		// 1. sync
		const syncRes = await runnersTool.execute("r1", { action: "sync" }, undefined, undefined, h.ctx);
		assert.equal(syncRes.details.action, "sync");
		assert.ok(syncRes.details.catalog.models.length >= 6);
		assert.ok(fs.existsSync(path.join(isoDir, "catalog.json")));

		// 2. status
		const statusRes = await runnersTool.execute("r2", { action: "status", forceRefresh: true }, undefined, undefined, h.ctx);
		assert.equal(statusRes.details.action, "status");
		assert.equal(statusRes.details.runners.length, 3);
		assert.ok(statusRes.details.models.length >= 6);
		assert.match(statusRes.content[0].text, /pi-factory runners status:/);

		// 3. run a review so metrics are recorded, then inspect metrics
		const runTool = h.tools.get("factory_run")!;
		const runRes = await runTool.execute("r3", { mode: "review_only", task: "metrics check", autoRecon: false, background: false }, undefined, undefined, h.ctx);
		assert.equal(runRes.details.status, "verified");

		const metricsRes = await runnersTool.execute("r4", { action: "metrics", role: "reviewer" }, undefined, undefined, h.ctx);
		assert.equal(metricsRes.details.action, "metrics");
		assert.equal(metricsRes.details.role, "reviewer");
		assert.equal(metricsRes.details.scorecards.length, 1);
		assert.match(metricsRes.content[0].text, /openai-codex\/gpt-6\.2-sol/);
	});

	test("/factory runners subcommands (status, sync, metrics, note) and completions", async () => {
		const repo = makeRepo();
		const isoDir = tmpDir("runners-cmd");
		const configPath = path.join(isoDir, "runners.json");
		const reg = makeTestRegistry();

		const h = createHarness(repo, {
			runner: reg,
			runsRoot: path.join(isoDir, "runs"),
			catalogPath: path.join(isoDir, "catalog.json"),
			runnersConfigPath: configPath,
			metricsPath: path.join(isoDir, "metrics.jsonl"),
		});

		const cmd = h.commands.get("factory")!;
		const comps = cmd.getArgumentCompletions?.("run") as Array<{ value: string }> | null;
		assert.ok(comps?.some((c) => c.value === "runners"), "completions should include 'runners'");

		// sync
		await cmd.handler("runners sync", h.ctx);
		assert.match(h.notifications.at(-1)!.text, /runners sync complete/);

		// status
		await cmd.handler("runners status", h.ctx);
		assert.match(h.notifications.at(-1)!.text, /pi-factory runners status:/);

		// metrics
		await cmd.handler("runners metrics", h.ctx);
		assert.match(h.notifications.at(-1)!.text, /No model metrics recorded yet/);

		// note set
		await cmd.handler("runners note openai-codex/gpt-6.2-sol --avoid reviewer,council flaky on diffs", h.ctx);
		assert.match(h.notifications.at(-1)!.text, /Saved note for openai-codex\/gpt-6\.2-sol/);
		const cfgAfterSet = loadRunnerUserConfigSync(configPath);
		assert.deepEqual(cfgAfterSet.modelNotes?.["openai-codex/gpt-6.2-sol"], {
			avoidRoles: ["reviewer", "council"],
			note: "flaky on diffs",
		});

		// note clear
		await cmd.handler("runners note openai-codex/gpt-6.2-sol --clear", h.ctx);
		assert.match(h.notifications.at(-1)!.text, /Cleared note for openai-codex\/gpt-6\.2-sol/);
		const cfgAfterClear = loadRunnerUserConfigSync(configPath);
		assert.equal(cfgAfterClear.modelNotes?.["openai-codex/gpt-6.2-sol"], undefined);
	});

	test("launcher displays sync cached defaults and warnings with zero subprocesses", () => {
		const recon = {
			isGit: true,
			root: TMP,
			branch: "main",
			head: "abc1234",
			dirtyPaths: ["src/a.ts"],
			changedPaths: [],
			files: ["src/a.ts"],
			skipped: [],
			signatures: [],
			contextCard: "card",
			durationMs: 1,
		};
		const defaults = resolveSyncSeatDefaults(
			{ roles: { builder: ["cpro/missing-model", "cli:claude/opus"] } },
			{
				version: 1,
				syncedAt: "2026-12-14T00:00:00.000Z",
				models: [
					{
						id: "cpro/missing-model",
						runnerId: "pi",
						family: "anthropic",
						providerKey: "cpro",
						source: "discovered",
						status: "missing",
						firstSeenAt: "2026-12-01T00:00:00.000Z",
						lastSeenAt: "2026-12-01T00:00:00.000Z",
					},
				],
			},
		);
		const inf = inferLaunchPlan(recon, { mode: "build_review" }, TMP, defaults);
		assert.match(inf.summary, /builder cli:claude\/opus/);
		const title = bannerTitle(inf, { mode: "build_review" }, defaults.warnings);
		assert.match(title, /Warning: Configured builder model "cpro\/missing-model" is marked missing/);
	});

	test("council search prunes incompatible bare-agy prefixes immediately on 8-seat large domains", async () => {
		const reg = makeTestRegistry();
		const gpts = Array.from({ length: 11 }, (_, i) => `openai-codex/gpt-7.${i}-sol`);
		const config = {
			fallbacks: {
				"cli:agy": ["cli:agy/gemini-4-neon-high"],
				...Object.fromEntries(gpts.map((m) => [m, gpts.filter((x) => x !== m)])),
			},
			modelNotes: {
				"cpro/claude-opus-5-6": { avoidRoles: ["council" as const] },
				"openai-codex/gpt-6.2-sol": { avoidRoles: ["council" as const] },
				"google-ai-ultra/gemini-4-neon": { avoidRoles: ["council" as const] },
				"cpro/claude-sonnet-5-6": { avoidRoles: ["council" as const] },
			},
		};
		const planned = await planSeats(
			{
				mode: "council",
				cwd: TMP,
				task: "8-seat council search pruning regression",
				councilSeats: [
					"s1=cli:agy",
					"s2=openai-codex/gpt-7.0-sol",
					"s3=openai-codex/gpt-7.1-sol",
					"s4=openai-codex/gpt-7.2-sol",
					"s5=openai-codex/gpt-7.3-sol",
					"s6=openai-codex/gpt-7.4-sol",
					"s7=openai-codex/gpt-7.5-sol",
					"s8=cli:agy/claude-opus-4-6",
				],
			},
			{
				registry: reg,
				config,
				allowExplicitFallback: true,
			},
		);
		const seats = planned.input.councilSeats ?? [];
		assert.equal(seats.length, 8);
		const s1 = typeof seats[0] === "string" ? seats[0] : seats[0]!.model;
		const s8 = typeof seats[7] === "string" ? seats[7] : seats[7]!.model;
		assert.equal(s1, "cli:agy/gemini-4-neon-high", "seat 1 must prune bare cli:agy immediately and pick pinned Gemini fallback");
		assert.equal(s8, "cli:agy/claude-opus-4-6");
	});
});
