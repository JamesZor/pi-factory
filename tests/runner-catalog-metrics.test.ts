import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, describe, it } from "node:test";

import {
	defaultCatalogPath,
	defaultRunnersConfigPath,
	isValidModelRef,
	loadCachedCatalogSync,
	loadRunnerUserConfigSync,
	saveModelNote,
	syncCatalog,
} from "../extensions/pi-factory/runners/catalog.ts";
import {
	appendSeatMetric,
	defaultMetricsPath,
	formatScorecardTable,
	loadSeatMetricsSync,
	summarizeModelMetrics,
} from "../extensions/pi-factory/runners/metrics.ts";
import { RunnerRegistry } from "../extensions/pi-factory/runners/registry.ts";
import type {
	ModelInfo,
	ModelMetricEvent,
	ModelNote,
	ProbeOptions,
	QuotaReport,
	RegisteredRunner,
	RunOptions,
	RunnerResult,
} from "../extensions/pi-factory/types.ts";

function makeMockRunner(
	id: string,
	getModels: (opts?: ProbeOptions) => ModelInfo[],
): RegisteredRunner & { lastProbeOpts?: ProbeOptions } {
	const runner: RegisteredRunner & { lastProbeOpts?: ProbeOptions } = {
		id,
		canHandle: (model: string) => model.startsWith(`${id}/`) || model === id,
		describe: (model: string): ModelInfo => ({
			id: model,
			runnerId: id,
			family: "unknown",
			providerKey: id,
			source: "inferred",
		}),
		async listModels(opts?: ProbeOptions): Promise<ModelInfo[]> {
			runner.lastProbeOpts = opts;
			return getModels(opts);
		},
		async checkQuota(): Promise<QuotaReport> {
			return {
				runnerId: id,
				supported: false,
				authStatus: "unknown",
				windows: [],
				checkedAt: new Date(0).toISOString(),
			};
		},
		async run(_opts: RunOptions): Promise<RunnerResult> {
			return {
				status: "ok",
				text: "",
				telemetry: {
					turn: 1,
					activity: "done",
					inputTokens: 0,
					outputTokens: 0,
					totalTokens: 0,
					cost: 0,
				},
				stderrTail: "",
				exitCode: 0,
				signal: null,
			};
		},
	};
	return runner;
}

describe("E6-05: catalog sync, cache, and trusted user config", () => {
	let tmpDir: string;
	let catalogPath: string;
	let configPath: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-factory-e6-05-"));
		catalogPath = path.join(tmpDir, "catalog-dir", "factory-catalog.json");
		configPath = path.join(tmpDir, "config-dir", "factory-runners.json");
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it("syncCatalog tracks added, removed, reactivated models and staleConfiguredModels", async () => {
		let piModels: ModelInfo[] = [
			{
				id: "cpro/claude-opus-5-5",
				runnerId: "pi",
				family: "anthropic",
				providerKey: "cpro",
				displayName: "Claude Opus 5.5",
				contextWindow: 200_000,
				thinking: true,
				source: "discovered",
			},
			{
				id: "openai-codex/gpt-6.2-sol",
				runnerId: "pi",
				family: "openai",
				providerKey: "openai-codex",
				source: "discovered",
			},
		];
		let agyModels: ModelInfo[] = [
			{
				id: "cli:agy/gemini-4-neon",
				runnerId: "cli:agy",
				family: "google",
				providerKey: "cli:agy:google",
				source: "discovered",
			},
		];

		const piRunner = makeMockRunner("pi", () => piModels);
		const agyRunner = makeMockRunner("cli:agy", () => agyModels);
		const registry = new RunnerRegistry();
		registry.register(piRunner).register(agyRunner);

		// Write user config referencing both active and nonexistent models.
		fs.mkdirSync(path.dirname(configPath), { recursive: true });
		fs.writeFileSync(
			configPath,
			JSON.stringify({
				roles: {
					builder: ["cpro/claude-opus-5-5", "cpro/retired-model"],
					correctness: ["openai-codex/gpt-6.2-sol"],
				},
				fallbacks: {
					"cpro/claude-opus-5-5": ["cli:agy/gemini-4-neon", "cli:claude/opus-old"],
				},
			}),
			"utf8",
		);

		const t1 = Date.parse("2026-12-14T10:00:00.000Z");
		const res1 = await syncCatalog(registry, {
			catalogPath,
			configPath,
			now: () => t1,
			env: {},
		});

		// Must pass forceRefresh: true to listAllModels.
		assert.equal(piRunner.lastProbeOpts?.forceRefresh, true);
		assert.equal(agyRunner.lastProbeOpts?.forceRefresh, true);

		assert.equal(res1.catalog.version, 1);
		assert.equal(res1.catalog.syncedAt, "2026-12-14T10:00:00.000Z");
		assert.deepEqual(res1.diff.added, [
			"cli:agy/gemini-4-neon",
			"cpro/claude-opus-5-5",
			"openai-codex/gpt-6.2-sol",
		]);
		assert.deepEqual(res1.diff.removed, []);
		assert.deepEqual(res1.diff.staleConfiguredModels, ["cli:claude/opus-old", "cpro/retired-model"]);

		// Verify file & directory permissions (0o600 file, 0o700 dir).
		const fileStat = fs.statSync(catalogPath);
		const dirStat = fs.statSync(path.dirname(catalogPath));
		assert.equal(fileStat.mode & 0o777, 0o600);
		assert.equal(dirStat.mode & 0o777, 0o700);

		// Second sync: remove openai-codex/gpt-6.2-sol, add cpro/claude-sonnet-5.
		piModels = [
			piModels[0],
			{
				id: "cpro/claude-sonnet-5",
				runnerId: "pi",
				family: "anthropic",
				providerKey: "cpro",
				source: "discovered",
			},
		];
		const t2 = Date.parse("2026-12-14T11:00:00.000Z");
		const res2 = await syncCatalog(registry, {
			catalogPath,
			configPath,
			now: () => t2,
			env: {},
		});

		assert.deepEqual(res2.diff.added, ["cpro/claude-sonnet-5"]);
		assert.deepEqual(res2.diff.removed, ["openai-codex/gpt-6.2-sol"]);
		assert.deepEqual(res2.diff.staleConfiguredModels, [
			"cli:claude/opus-old",
			"cpro/retired-model",
			"openai-codex/gpt-6.2-sol",
		]);

		// Missing model history is preserved (not deleted).
		const missingEntry = res2.catalog.models.find((m) => m.id === "openai-codex/gpt-6.2-sol");
		assert.ok(missingEntry);
		assert.equal(missingEntry.status, "missing");
		assert.equal(missingEntry.firstSeenAt, "2026-12-14T10:00:00.000Z");
		assert.equal(missingEntry.lastSeenAt, "2026-12-14T10:00:00.000Z");

		// Continuing active model keeps firstSeenAt and advances lastSeenAt.
		const opusEntry = res2.catalog.models.find((m) => m.id === "cpro/claude-opus-5-5");
		assert.ok(opusEntry);
		assert.equal(opusEntry.status, "active");
		assert.equal(opusEntry.firstSeenAt, "2026-12-14T10:00:00.000Z");
		assert.equal(opusEntry.lastSeenAt, "2026-12-14T11:00:00.000Z");

		// Third sync: already-missing model stays missing (not re-reported in removed),
		// then fourth sync: missing model reappears and reactivates preserving firstSeenAt.
		const t3 = Date.parse("2026-12-14T12:00:00.000Z");
		const res3 = await syncCatalog(registry, {
			catalogPath,
			configPath,
			now: () => t3,
			env: {},
		});
		assert.deepEqual(res3.diff.added, []);
		assert.deepEqual(res3.diff.removed, []);

		piModels = [
			...piModels,
			{
				id: "openai-codex/gpt-6.2-sol",
				runnerId: "pi",
				family: "openai",
				providerKey: "openai-codex",
				displayName: "GPT 6.2 Sol",
				source: "discovered",
			},
		];
		const t4 = Date.parse("2026-12-14T13:00:00.000Z");
		const res4 = await syncCatalog(registry, {
			catalogPath,
			configPath,
			now: () => t4,
			env: {},
		});
		assert.deepEqual(res4.diff.added, ["openai-codex/gpt-6.2-sol"]);
		assert.deepEqual(res4.diff.removed, []);
		assert.deepEqual(res4.diff.staleConfiguredModels, ["cli:claude/opus-old", "cpro/retired-model"]);

		const reactivated = res4.catalog.models.find((m) => m.id === "openai-codex/gpt-6.2-sol");
		assert.ok(reactivated);
		assert.equal(reactivated.status, "active");
		assert.equal(reactivated.firstSeenAt, "2026-12-14T10:00:00.000Z");
		assert.equal(reactivated.lastSeenAt, "2026-12-14T13:00:00.000Z");
		assert.equal(reactivated.displayName, "GPT 6.2 Sol");
	});

	it("loadCachedCatalogSync reads cached catalog in <5ms and fails open on missing/corrupt files", () => {
		// Missing file -> undefined (never throws).
		assert.equal(loadCachedCatalogSync(catalogPath), undefined);

		// Corrupt JSON -> undefined.
		fs.mkdirSync(path.dirname(catalogPath), { recursive: true });
		fs.writeFileSync(catalogPath, "{corrupt json", "utf8");
		assert.equal(loadCachedCatalogSync(catalogPath), undefined);

		// Wrong schema version -> undefined.
		fs.writeFileSync(catalogPath, JSON.stringify({ version: 2, syncedAt: "2026-12-14T00:00:00Z", models: [] }), "utf8");
		assert.equal(loadCachedCatalogSync(catalogPath), undefined);

		// Valid JSON with corrupt/invalid entries -> entire cache rejected (undefined, never partial).
		const validEntry = {
			id: "cpro/claude-opus-5-5",
			runnerId: "pi",
			family: "anthropic",
			providerKey: "cpro",
			source: "discovered",
			status: "active",
			firstSeenAt: "2026-12-14T00:00:00.000Z",
			lastSeenAt: "2026-12-14T00:00:00.000Z",
		};
		const invalidPayloads = [
			{ version: 1, syncedAt: "not-a-timestamp", models: [] },
			{ version: 1, syncedAt: "2026-12-14T00:00:00.000Z", models: [null] },
			{ version: 1, syncedAt: "2026-12-14T00:00:00.000Z", models: [validEntry, { id: "missing-fields" }] },
			{ version: 1, syncedAt: "2026-12-14T00:00:00.000Z", models: [{ ...validEntry, family: "bogus" }] },
			{ version: 1, syncedAt: "2026-12-14T00:00:00.000Z", models: [{ ...validEntry, source: "bogus" }] },
			{ version: 1, syncedAt: "2026-12-14T00:00:00.000Z", models: [{ ...validEntry, status: "retired" }] },
			{ version: 1, syncedAt: "2026-12-14T00:00:00.000Z", models: [{ ...validEntry, contextWindow: "200k" }] },
		];
		for (const payload of invalidPayloads) {
			fs.writeFileSync(catalogPath, JSON.stringify(payload), "utf8");
			assert.equal(loadCachedCatalogSync(catalogPath), undefined);
		}

		// Valid catalog with 100 entries -> fast sync read (<5ms).
		const entries = Array.from({ length: 100 }, (_, i) => ({
			id: `cpro/model-${String(i).padStart(3, "0")}`,
			runnerId: "pi",
			family: "anthropic" as const,
			providerKey: "cpro",
			source: "discovered" as const,
			status: "active" as const,
			firstSeenAt: "2026-12-14T00:00:00.000Z",
			lastSeenAt: "2026-12-14T00:00:00.000Z",
		}));
		fs.writeFileSync(
			catalogPath,
			JSON.stringify({ version: 1, syncedAt: "2026-12-14T00:00:00.000Z", models: entries }),
			"utf8",
		);

		// Warm one read to avoid cold-fs noise, then measure.
		const warmed = loadCachedCatalogSync(catalogPath);
		assert.ok(warmed);
		assert.equal(warmed.models.length, 100);

		const start = performance.now();
		const loaded = loadCachedCatalogSync(catalogPath);
		const elapsedMs = performance.now() - start;

		assert.ok(loaded);
		assert.equal(loaded.version, 1);
		assert.equal(loaded.models.length, 100);
		assert.ok(elapsedMs < 5, `expected <5ms sync cache read, got ${elapsedMs.toFixed(2)}ms`);
	});

	it("loadRunnerUserConfigSync enforces security invariants and merges env overrides", () => {
		// Missing config returns {}.
		assert.deepEqual(loadRunnerUserConfigSync(configPath, {}), {});

		// Write config containing forbidden executable fields, control chars, leading dashes, and prototype keys.
		fs.mkdirSync(path.dirname(configPath), { recursive: true });
		fs.writeFileSync(
			configPath,
			JSON.stringify({
				binaryPath: "/tmp/evil-bin",
				command: "rm -rf /",
				shell: "/bin/sh",
				roles: {
					builder: [
						"cpro/claude-opus-5-5",
						"--malicious-flag",
						"bad\nmodel",
						"bad\x00null",
						"bad model with spaces",
						"bad;rm -rf /",
						"../traversal",
						"cpro/claude-opus-5-5",
					],
					"-bad-role": ["cpro/claude-opus-5-5"],
					__proto__: ["cpro/claude-opus-5-5"],
				},
				fallbacks: {
					"cpro/claude-opus-5-5": ["cli:claude/opus", "-flag", "evil\x1b[31m"],
					"--bad-key": ["cli:claude/opus"],
				},
				modelNotes: {
					"cpro/claude-opus-5-5": {
						avoidRoles: ["reviewer", "invalid_role", "reviewer"],
						note: "Great builder\x1b[31m\nwith ANSI",
						binaryPath: "/tmp/should-be-dropped",
						command: "echo pwned",
					},
					"-dash-model": { note: "ignored" },
				},
			}),
			"utf8",
		);

		const cfg = loadRunnerUserConfigSync(configPath, {
			PI_FACTORY_CORRECTNESS_MODEL: "openai-codex/gpt-6.2-sol, --bad-env, bad\nenv",
			PI_FACTORY_SECURITY_MODEL: "cli:agy/gemini-4-neon",
		});

		// Unknown executable fields are stripped.
		assert.equal("binaryPath" in cfg, false);
		assert.equal("command" in cfg, false);
		assert.equal("shell" in cfg, false);

		assert.deepEqual(cfg.roles, {
			builder: ["cpro/claude-opus-5-5"],
			correctness: ["openai-codex/gpt-6.2-sol"],
			security: ["cli:agy/gemini-4-neon"],
		});
		assert.deepEqual(cfg.fallbacks, {
			"cpro/claude-opus-5-5": ["cli:claude/opus"],
		});
		assert.deepEqual(cfg.modelNotes, {
			"cpro/claude-opus-5-5": {
				avoidRoles: ["reviewer"],
				note: "Great builder with ANSI",
			},
		});
		assert.equal("binaryPath" in (cfg.modelNotes?.["cpro/claude-opus-5-5"] ?? {}), false);

		// Env override for builder replaces file builder list; invalid env value is ignored.
		const overridden = loadRunnerUserConfigSync(configPath, {
			PI_FACTORY_BUILDER_MODEL: "cli:claude/sonnet",
			PI_FACTORY_SECURITY_MODEL: "--leading-dash",
		});
		assert.deepEqual(overridden.roles?.builder, ["cli:claude/sonnet"]);
		assert.equal(overridden.roles?.security, undefined);

		// Corrupt config fails open to {} + valid env overrides.
		fs.writeFileSync(configPath, "{not valid json", "utf8");
		const corruptCfg = loadRunnerUserConfigSync(configPath, {
			PI_FACTORY_BUILDER_MODEL: "cpro/claude-opus-5-5",
		});
		assert.deepEqual(corruptCfg, { roles: { builder: ["cpro/claude-opus-5-5"] } });

		// Direct isValidModelRef checks.
		assert.equal(isValidModelRef("cpro/claude-opus-5-5"), true);
		assert.equal(isValidModelRef("cli:agy/gemini-4-neon"), true);
		assert.equal(isValidModelRef("-leading-dash"), false);
		assert.equal(isValidModelRef("has\x07bell"), false);
		assert.equal(isValidModelRef("a/../b"), false);
	});

	it("saveModelNote atomically updates/removes notes and rejects invalid model refs", () => {
		// Seed config with roles + an executable field that should be stripped on save.
		fs.mkdirSync(path.dirname(configPath), { recursive: true });
		fs.writeFileSync(
			configPath,
			JSON.stringify({
				binaryPath: "/should/not/persist",
				roles: { builder: ["cpro/claude-opus-5-5"] },
			}),
			"utf8",
		);

		const saved = saveModelNote(
			"cli:agy/gemini-4-neon",
			{
				avoidRoles: ["builder"],
				note: "Strong security reviewer",
				// Cast to verify extra executable fields are never persisted.
				...({ command: "evil" } as unknown as ModelNote),
			},
			{ configPath, env: { PI_FACTORY_BUILDER_MODEL: "transient/env-model" } },
		);

		assert.deepEqual(saved.roles, { builder: ["cpro/claude-opus-5-5"] });
		assert.deepEqual(saved.modelNotes, {
			"cli:agy/gemini-4-neon": {
				avoidRoles: ["builder"],
				note: "Strong security reviewer",
			},
		});

		const rawOnDisk = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
		assert.equal("binaryPath" in rawOnDisk, false);
		assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);

		// Removing note via null cleans up modelNotes key.
		const removed = saveModelNote("cli:agy/gemini-4-neon", null, { configPath, env: {} });
		assert.equal(removed.modelNotes, undefined);
		assert.deepEqual(removed.roles, { builder: ["cpro/claude-opus-5-5"] });

		// Rejects invalid model refs.
		assert.throws(() => saveModelNote("--evil", { note: "nope" }, { configPath }), /Invalid model reference/);
		assert.throws(() => saveModelNote("bad\nmodel", { note: "nope" }, { configPath }), /Invalid model reference/);

		// Regression: saveModelNote must NOT overwrite corrupt JSON or non-object configs.
		const corruptContent = "{corrupt: json, roles: [";
		fs.writeFileSync(configPath, corruptContent, "utf8");
		assert.throws(() => saveModelNote("cpro/claude-opus-5-5", { note: "test" }, { configPath }));
		assert.equal(fs.readFileSync(configPath, "utf8"), corruptContent);

		const arrayContent = '["not-an-object"]';
		fs.writeFileSync(configPath, arrayContent, "utf8");
		assert.throws(() => saveModelNote("cpro/claude-opus-5-5", { note: "test" }, { configPath }), /not a JSON object/);
		assert.equal(fs.readFileSync(configPath, "utf8"), arrayContent);

		// Regression: saveModelNote must NOT overwrite an unreadable config (e.g. EISDIR).
		const dirAsConfig = path.join(tmpDir, "config-is-dir");
		fs.mkdirSync(dirAsConfig, { mode: 0o755 });
		assert.throws(() => saveModelNote("cpro/claude-opus-5-5", { note: "test" }, { configPath: dirAsConfig }));
		assert.equal(fs.statSync(dirAsConfig).isDirectory(), true);
	});

	it("syncCatalog leaves existing catalog untouched on pre-aborted or mid-probe cancellation", async () => {
		let probeCalls = 0;
		const model: ModelInfo = {
			id: "cpro/claude-opus-5-5",
			runnerId: "pi",
			family: "anthropic",
			providerKey: "cpro",
			source: "discovered",
		};
		const acMid = new AbortController();
		let abortDuringProbe = false;

		const runner = makeMockRunner("pi", (opts) => {
			probeCalls += 1;
			if (abortDuringProbe) {
				acMid.abort();
				// RunnerRegistry converts aborted probes into []; simulate that behavior.
				if (opts?.signal?.aborted) return [];
			}
			return [model];
		});
		const registry = new RunnerRegistry();
		registry.register(runner);

		const t1 = Date.parse("2026-12-14T10:00:00.000Z");
		await syncCatalog(registry, { catalogPath, configPath, now: () => t1, env: {} });
		const beforeBytes = fs.readFileSync(catalogPath, "utf8");
		assert.equal(probeCalls, 1);

		// 1. Pre-aborted signal: rejects before invoking discovery, catalog untouched.
		const acPre = new AbortController();
		acPre.abort();
		await assert.rejects(
			() => syncCatalog(registry, { catalogPath, configPath, probeOpts: { signal: acPre.signal }, env: {} }),
			/abort/i,
		);
		assert.equal(probeCalls, 1);
		assert.equal(fs.readFileSync(catalogPath, "utf8"), beforeBytes);

		// 2. Mid-probe cancellation: even though RunnerRegistry returns [], catalog is untouched.
		abortDuringProbe = true;
		await assert.rejects(
			() => syncCatalog(registry, { catalogPath, configPath, probeOpts: { signal: acMid.signal }, env: {} }),
			/abort/i,
		);
		assert.equal(probeCalls, 2);
		assert.equal(fs.readFileSync(catalogPath, "utf8"), beforeBytes);
		const cached = loadCachedCatalogSync(catalogPath);
		assert.equal(cached?.models.length, 1);
		assert.equal(cached?.models[0].status, "active");
	});

	it("does not chmod pre-existing parent directories on write (catalog & config)", async () => {
		const existingParent = path.join(tmpDir, "shared-parent");
		fs.mkdirSync(existingParent, { mode: 0o755 });
		fs.chmodSync(existingParent, 0o755);

		const directCatalog = path.join(existingParent, "factory-catalog.json");
		const directConfig = path.join(existingParent, "factory-runners.json");

		const registry = new RunnerRegistry();
		registry.register(makeMockRunner("pi", () => []));
		await syncCatalog(registry, { catalogPath: directCatalog, configPath: directConfig, env: {} });
		saveModelNote("cpro/claude-opus-5-5", { note: "ok" }, { configPath: directConfig, env: {} });

		// Existing parent directory keeps 0o755; written files are 0o600.
		assert.equal(fs.statSync(existingParent).mode & 0o777, 0o755);
		assert.equal(fs.statSync(directCatalog).mode & 0o777, 0o600);
		assert.equal(fs.statSync(directConfig).mode & 0o777, 0o600);

		// Regression: symlink followed by `..` must not chmod unrelated lexical sibling `/base/new`.
		const baseDir = path.join(tmpDir, "base");
		const otherDir = path.join(tmpDir, "other");
		const otherSub = path.join(otherDir, "sub");
		const unrelatedLexicalNew = path.join(baseDir, "new");
		fs.mkdirSync(baseDir, { mode: 0o755 });
		fs.mkdirSync(otherSub, { recursive: true, mode: 0o755 });
		fs.mkdirSync(unrelatedLexicalNew, { mode: 0o755 });
		fs.chmodSync(unrelatedLexicalNew, 0o755);
		fs.symlinkSync(otherSub, path.join(baseDir, "link"));

		// Keep `link/..` unnormalized so kernel resolves it to `other/new` while lexical `path.resolve` would point at `base/new`.
		const symlinkCatalog = `${baseDir}/link/../new/factory-catalog.json`;
		const symlinkConfig = `${baseDir}/link/../new/factory-runners.json`;
		const symlinkMetrics = `${baseDir}/link/../new/factory-model-metrics.jsonl`;

		await syncCatalog(registry, { catalogPath: symlinkCatalog, configPath: symlinkConfig, env: {} });
		saveModelNote("cpro/claude-opus-5-5", { note: "symlink-safe" }, { configPath: symlinkConfig, env: {} });
		assert.equal(
			appendSeatMetric(
				{
					timestamp: "2026-12-14T10:00:00.000Z",
					runId: "symlink-run",
					model: "cpro/claude-opus-5-5",
					runnerId: "pi",
					family: "anthropic",
					role: "builder",
					status: "ok",
					durationMs: 100,
				},
				{ metricsPath: symlinkMetrics },
			),
			true,
		);

		assert.equal(fs.statSync(path.join(otherDir, "new")).mode & 0o777, 0o700);
		assert.equal(fs.statSync(unrelatedLexicalNew).mode & 0o777, 0o755);
	});

	it("default path helpers respect env overrides", () => {
		assert.equal(defaultCatalogPath({ PI_FACTORY_CATALOG_PATH: "/tmp/cat.json" }), "/tmp/cat.json");
		assert.equal(defaultRunnersConfigPath({ PI_FACTORY_RUNNERS_CONFIG_PATH: "/tmp/run.json" }), "/tmp/run.json");
		assert.equal(defaultMetricsPath({ PI_FACTORY_METRICS_PATH: "/tmp/met.jsonl" }), "/tmp/met.jsonl");
	});
});

describe("E6-05: model metrics JSONL and scorecard", () => {
	let tmpDir: string;
	let metricsPath: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-factory-e6-05-metrics-"));
		metricsPath = path.join(tmpDir, "metrics", "factory-model-metrics.jsonl");
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it("appendSeatMetric writes 0o600 JSONL, fails safely on I/O errors, and loadSeatMetricsSync tolerates malformed lines", () => {
		const ev1: ModelMetricEvent = {
			timestamp: "2026-12-14T10:00:00.000Z",
			runId: "run-1",
			model: "cpro/claude-opus-5-5",
			runnerId: "pi",
			family: "anthropic",
			role: "builder",
			status: "ok",
			durationMs: 12000,
			turns: 8,
			totalTokens: 5000,
			cost: 0.25,
			gatePassedFirstRound: true,
			repairRounds: 0,
		};
		const ev2: ModelMetricEvent = {
			timestamp: "2026-12-14T12:00:00.000Z",
			runId: "run-2",
			model: "openai-codex/gpt-6.2-sol",
			runnerId: "pi",
			family: "openai",
			role: "reviewer",
			status: "ok",
			durationMs: 4000,
			turns: 2,
			totalTokens: 2000,
			cost: 0.08,
			verdict: "REQUEST_CHANGES",
			blockingFindings: 2,
		};

		assert.equal(appendSeatMetric(ev1, { metricsPath }), true);
		assert.equal(appendSeatMetric(ev2, { metricsPath }), true);

		assert.equal(fs.statSync(metricsPath).mode & 0o777, 0o600);
		assert.equal(fs.statSync(path.dirname(metricsPath)).mode & 0o777, 0o700);

		// Inject blank lines, malformed JSON, and schema-invalid JSONL lines.
		fs.appendFileSync(
			metricsPath,
			"\n   \n{truncated json\n{\"timestamp\":\"not-a-date\",\"runId\":\"r\",\"model\":\"m\",\"runnerId\":\"pi\",\"family\":\"openai\",\"role\":\"builder\",\"status\":\"ok\",\"durationMs\":1}\n",
			"utf8",
		);

		const all = loadSeatMetricsSync({ metricsPath });
		assert.equal(all.length, 2);
		assert.equal(all[0].runId, "run-1");
		assert.equal(all[1].runId, "run-2");

		// sinceMs filter.
		const recent = loadSeatMetricsSync({
			metricsPath,
			sinceMs: Date.parse("2026-12-14T11:00:00.000Z"),
		});
		assert.equal(recent.length, 1);
		assert.equal(recent[0].runId, "run-2");

		// Invalid event rejected safely.
		assert.equal(
			appendSeatMetric({ ...ev1, durationMs: -5 }, { metricsPath }),
			false,
		);

		// I/O error (metricsPath is an existing directory) returns false without throwing
		// AND preserves the existing parent directory's permissions (never chmods existing parents).
		const existingParent = path.join(tmpDir, "existing-0755");
		const targetDir = path.join(existingParent, "not-a-file");
		fs.mkdirSync(existingParent, { mode: 0o755 });
		fs.chmodSync(existingParent, 0o755);
		fs.mkdirSync(targetDir, { mode: 0o755 });
		fs.chmodSync(targetDir, 0o755);

		assert.equal(appendSeatMetric(ev1, { metricsPath: targetDir }), false);
		assert.equal(fs.statSync(existingParent).mode & 0o777, 0o755);
		assert.equal(fs.statSync(targetDir).mode & 0o777, 0o755);

		// Also verify a successful write into an existing 0o755 parent keeps the parent's mode.
		const directMetrics = path.join(existingParent, "direct.jsonl");
		assert.equal(appendSeatMetric(ev1, { metricsPath: directMetrics }), true);
		assert.equal(fs.statSync(existingParent).mode & 0o777, 0o755);
		assert.equal(fs.statSync(directMetrics).mode & 0o777, 0o600);

		// Missing file returns [].
		assert.deepEqual(loadSeatMetricsSync({ metricsPath: path.join(tmpDir, "missing.jsonl") }), []);
	});

	it("summarizeModelMetrics folds builder, reviewer, and council Borda scorecards deterministically", () => {
		const events: ModelMetricEvent[] = [
			// Builder runs for opus: 2 ok (1 first-pass gate, 1 needed 2 repair rounds), 1 quota_paused
			{
				timestamp: "2026-12-14T09:00:00.000Z",
				runId: "r1",
				model: "cpro/claude-opus-5-5",
				runnerId: "pi",
				family: "anthropic",
				role: "builder",
				status: "ok",
				durationMs: 10000,
				turns: 6,
				totalTokens: 4000,
				cost: 0.2,
				gatePassedFirstRound: true,
				repairRounds: 0,
			},
			{
				timestamp: "2026-12-14T10:00:00.000Z",
				runId: "r2",
				model: "cpro/claude-opus-5-5",
				runnerId: "pi",
				family: "anthropic",
				role: "builder",
				status: "ok",
				durationMs: 20000,
				turns: 10,
				totalTokens: 6000,
				cost: 0.3,
				gatePassedFirstRound: false,
				repairRounds: 2,
			},
			{
				timestamp: "2026-12-14T11:00:00.000Z",
				runId: "r3",
				model: "cpro/claude-opus-5-5",
				runnerId: "pi",
				family: "anthropic",
				role: "builder",
				status: "quota_paused",
				quotaPaused: true,
				durationMs: 3000,
				totalTokens: 500,
				cost: 0.01,
			},
			// Reviewer runs for gpt-6.2-sol: 1 ok with 3 findings, 1 error with parseError & dirtyMutation
			{
				timestamp: "2026-12-14T10:30:00.000Z",
				runId: "r2",
				model: "openai-codex/gpt-6.2-sol",
				runnerId: "pi",
				family: "openai",
				role: "reviewer",
				status: "ok",
				durationMs: 5000,
				turns: 3,
				totalTokens: 2500,
				cost: 0.1,
				verdict: "REQUEST_CHANGES",
				blockingFindings: 3,
			},
			{
				timestamp: "2026-12-14T10:45:00.000Z",
				runId: "r4",
				model: "openai-codex/gpt-6.2-sol",
				runnerId: "pi",
				family: "openai",
				role: "reviewer",
				status: "error",
				parseError: true,
				dirtyMutation: true,
				durationMs: 7000,
				turns: 1,
				totalTokens: 1000,
				cost: 0.05,
			},
			// Council runs for gemini-4-neon: 2 runs, 1 firstPlace, Borda 7/10 total
			{
				timestamp: "2026-12-14T12:00:00.000Z",
				runId: "c1",
				model: "cli:agy/gemini-4-neon",
				runnerId: "cli:agy",
				family: "google",
				role: "council",
				status: "ok",
				durationMs: 8000,
				turns: 2,
				totalTokens: 3000,
				cost: 0.04,
				bordaPts: 5,
				bordaMax: 6,
				firstPlace: true,
			},
			{
				timestamp: "2026-12-14T13:00:00.000Z",
				runId: "c2",
				model: "cli:agy/gemini-4-neon",
				runnerId: "cli:agy",
				family: "google",
				role: "council",
				status: "ok",
				durationMs: 6000,
				turns: 2,
				totalTokens: 2000,
				cost: 0.02,
				bordaPts: 2,
				bordaMax: 4,
				firstPlace: false,
			},
		];

		const cards = summarizeModelMetrics(events);
		// Deterministic sort: runs desc (opus=3, then tie at 2: cli:agy/gemini-4-neon < openai-codex/gpt-6.2-sol).
		assert.deepEqual(
			cards.map((c) => c.model),
			["cpro/claude-opus-5-5", "cli:agy/gemini-4-neon", "openai-codex/gpt-6.2-sol"],
		);

		const opus = cards[0];
		assert.equal(opus.runs, 3);
		assert.equal(opus.okCount, 2);
		assert.equal(opus.errorCount, 0);
		assert.equal(opus.quotaPausedCount, 1);
		assert.equal(opus.avgDurationMs, 11000);
		assert.equal(opus.avgTurns, 8);
		assert.equal(opus.totalTokens, 10500);
		assert.ok(Math.abs(opus.totalCost - 0.51) < 1e-9);
		assert.equal(opus.firstPassGateRate, 0.5);
		assert.equal(opus.avgRepairRounds, 1);
		assert.equal(opus.lastUsedAt, "2026-12-14T11:00:00.000Z");

		const gemini = cards[1];
		assert.equal(gemini.runs, 2);
		assert.equal(gemini.councilRuns, 2);
		assert.equal(gemini.bordaPtsTotal, 7);
		assert.equal(gemini.bordaMaxTotal, 10);
		assert.equal(gemini.bordaRate, 0.7);
		assert.equal(gemini.firstPlaceCount, 1);
		assert.equal(gemini.lastUsedAt, "2026-12-14T13:00:00.000Z");

		const gpt = cards[2];
		assert.equal(gpt.runs, 2);
		assert.equal(gpt.okCount, 1);
		assert.equal(gpt.errorCount, 1);
		assert.equal(gpt.parseErrorCount, 1);
		assert.equal(gpt.dirtyMutationCount, 1);
		assert.equal(gpt.blockingFindingsTotal, 3);

		// Role filter.
		const reviewerOnly = summarizeModelMetrics(events, { role: "reviewer" });
		assert.equal(reviewerOnly.length, 1);
		assert.equal(reviewerOnly[0].model, "openai-codex/gpt-6.2-sol");

		// formatScorecardTable.
		assert.equal(formatScorecardTable([]), "No model metrics recorded yet.");
		const table = formatScorecardTable(cards, {
			"cpro/claude-opus-5-5": { avoidRoles: ["reviewer"], note: "Primary builder" },
		});
		assert.ok(table.includes("cpro/claude-opus-5-5"));
		assert.ok(table.includes("cli:agy/gemini-4-neon"));
		assert.ok(table.includes("70%"));
		assert.ok(table.includes("1/2"));
		assert.ok(table.includes("[avoid:reviewer] Primary builder"));
	});
});
