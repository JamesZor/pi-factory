import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
	DEFAULT_COOLDOWN_TTL_MS,
	MAX_DIAGNOSTIC_CHARS,
	RunnerRegistry,
	RunnerRegistryError,
	cooldownKeyFor,
	parseResetTimeMs,
	sanitizeDiagnostic,
} from "../extensions/pi-factory/runners/registry.ts";
import type {
	AgentRunner,
	Family,
	ModelInfo,
	ModelMetricEvent,
	ModelNote,
	ModelScorecard,
	ProbeOptions,
	QuotaReport,
	RegisteredRunner,
	RunOptions,
	RunnerResult,
	RunnerStatus,
	RunnerUserConfig,
} from "../extensions/pi-factory/types.ts";

function okResult(overrides: Partial<RunnerResult> = {}): RunnerResult {
	return {
		status: overrides.status ?? "ok",
		text: overrides.text ?? "ok",
		sessionId: overrides.sessionId ?? "sess-1",
		sessionFile: overrides.sessionFile,
		telemetry: overrides.telemetry ?? {
			turn: 1,
			activity: "done",
			inputTokens: 10,
			outputTokens: 5,
			totalTokens: 15,
			cost: 0,
		},
		error: overrides.error,
		stderrTail: overrides.stderrTail ?? "",
		exitCode: overrides.exitCode ?? 0,
		signal: overrides.signal ?? null,
	};
}

interface MockRunnerOpts {
	id: string;
	canHandle: (model: string) => boolean;
	describe?: (model: string) => ModelInfo;
	listModels?: (opts?: ProbeOptions) => Promise<ModelInfo[]>;
	checkQuota?: (opts?: ProbeOptions) => Promise<QuotaReport>;
	run?: (opts: RunOptions) => Promise<RunnerResult>;
}

function makeRunner(o: MockRunnerOpts): RegisteredRunner & {
	runCalls: RunOptions[];
	quotaCalls: ProbeOptions[];
	modelCalls: ProbeOptions[];
} {
	const runCalls: RunOptions[] = [];
	const quotaCalls: ProbeOptions[] = [];
	const modelCalls: ProbeOptions[] = [];

	return {
		id: o.id,
		runCalls,
		quotaCalls,
		modelCalls,
		canHandle: o.canHandle,
		describe:
			o.describe ??
			((model: string): ModelInfo => {
				const slash = model.indexOf("/");
				const providerKey = slash > 0 ? model.slice(0, slash).toLowerCase() : o.id;
				const family: Family = /claude|opus|sonnet/i.test(model)
					? "anthropic"
					: /gpt|codex/i.test(model)
						? "openai"
						: /gemini/i.test(model)
							? "google"
							: "unknown";
				return {
					id: model || `${o.id}/default`,
					runnerId: o.id,
					family,
					providerKey,
					source: "inferred",
				};
			}),
		async listModels(opts?: ProbeOptions): Promise<ModelInfo[]> {
			modelCalls.push(opts ?? {});
			if (o.listModels) return o.listModels(opts);
			return [
				{
					id: `${o.id}/default`,
					runnerId: o.id,
					family: "unknown",
					providerKey: o.id,
					source: "static",
				},
			];
		},
		async checkQuota(opts?: ProbeOptions): Promise<QuotaReport> {
			quotaCalls.push(opts ?? {});
			if (o.checkQuota) return o.checkQuota(opts);
			return {
				runnerId: o.id,
				supported: true,
				authStatus: "ready",
				windows: [],
				checkedAt: new Date().toISOString(),
			};
		},
		async run(opts: RunOptions): Promise<RunnerResult> {
			runCalls.push(opts);
			if (o.run) return o.run(opts);
			return okResult({ text: `ran:${o.id}:${opts.model ?? "<default>"}` });
		},
	};
}

describe("RunnerRegistry — registration, lookup, and strict dispatch", () => {
	it("registers, looks up, lists in order, unregisters, and rejects duplicate/empty IDs", () => {
		const reg = new RunnerRegistry();
		const pi = makeRunner({ id: "pi", canHandle: (m) => !m.includes(":") });
		const claude = makeRunner({ id: "cli:claude", canHandle: (m) => m === "cli:claude" || m.startsWith("cli:claude/") });

		reg.register(pi).register(claude);
		assert.equal(reg.get("pi"), pi);
		assert.equal(reg.get("cli:claude"), claude);
		assert.equal(reg.get("missing"), undefined);
		assert.deepEqual(
			reg.list().map((r) => r.id),
			["pi", "cli:claude"],
		);

		assert.throws(
			() => reg.register(makeRunner({ id: "pi", canHandle: () => false })),
			(err: unknown) => err instanceof RunnerRegistryError && err.code === "DUPLICATE_RUNNER",
		);
		assert.throws(
			() => reg.register(makeRunner({ id: "   ", canHandle: () => false })),
			(err: unknown) => err instanceof RunnerRegistryError && err.code === "DUPLICATE_RUNNER",
		);

		assert.equal(reg.unregister("cli:claude"), true);
		assert.equal(reg.unregister("cli:claude"), false);
		assert.deepEqual(
			reg.list().map((r) => r.id),
			["pi"],
		);

		// Re-registering after unregister succeeds.
		reg.register(claude);
		assert.equal(reg.get("cli:claude"), claude);
	});

	it("rejects ambiguous overlapping canHandle(model) matches with AMBIGUOUS_MODEL", () => {
		const reg = new RunnerRegistry();
		reg.register(makeRunner({ id: "runner-a", canHandle: (m) => m.startsWith("openai/") }));
		reg.register(makeRunner({ id: "runner-b", canHandle: (m) => m.includes("gpt") }));

		assert.throws(
			() => reg.resolve("openai/gpt-6.2-sol"),
			(err: unknown) =>
				err instanceof RunnerRegistryError &&
				err.code === "AMBIGUOUS_MODEL" &&
				err.message.includes("runner-a") &&
				err.message.includes("runner-b"),
		);
	});

	it("fails closed on unclaimed reserved namespaces (cli:*, api:*, local:*) instead of falling back to pi", () => {
		const reg = new RunnerRegistry();
		// Even a maximally permissive default "pi" runner must never swallow reserved namespaces.
		const pi = makeRunner({ id: "pi", canHandle: () => true });
		reg.register(pi);

		for (const model of ["cli:unknown", "cli:agy/gemini-4-neon", "CLI:claude", "api:openai/gpt-5", "local:ollama/llama3"]) {
			assert.throws(
				() => reg.resolve(model),
				(err: unknown) => err instanceof RunnerRegistryError && err.code === "UNCLAIMED_NAMESPACE",
				`expected UNCLAIMED_NAMESPACE for ${model}`,
			);
		}

		// Non-reserved model still resolves cleanly to pi.
		assert.equal(reg.resolve("cpro/claude-opus-5-5"), pi);

		// Once a runner explicitly claims a reserved namespace, it resolves cleanly.
		const agy = makeRunner({ id: "cli:agy", canHandle: (m) => m === "cli:agy" || m.startsWith("cli:agy/") });
		const local = makeRunner({ id: "local:ollama", canHandle: (m) => m.startsWith("local:") });
		reg.register(agy).register(local);

		assert.equal(reg.resolve("cli:agy/gemini-4-neon"), agy);
		assert.equal(reg.resolve("local:ollama/llama3"), local);
		// Other unclaimed reserved namespaces still fail closed.
		assert.throws(
			() => reg.resolve("api:anthropic/claude"),
			(err: unknown) => err instanceof RunnerRegistryError && err.code === "UNCLAIMED_NAMESPACE",
		);
	});

	it("routes omitted or blank model to the configured default runner and fails if absent", async () => {
		const reg = new RunnerRegistry();
		assert.throws(
			() => reg.resolve(undefined),
			(err: unknown) => err instanceof RunnerRegistryError && err.code === "NO_RUNNER",
		);

		const pi = makeRunner({ id: "pi", canHandle: (m) => !m.includes(":") });
		reg.register(pi);

		assert.equal(reg.resolve(undefined), pi);
		assert.equal(reg.resolve(""), pi);
		assert.equal(reg.resolve("   "), pi);

		const res = await reg.run({ cwd: "/tmp", prompt: "hello" });
		assert.equal(res.text, "ran:pi:<default>");
		assert.equal(pi.runCalls.length, 1);

		const info = reg.describe("cpro/claude-opus-5-5");
		assert.equal(info.id, "cpro/claude-opus-5-5");
		assert.equal(info.runnerId, "pi");
		assert.equal(info.family, "anthropic");
		assert.equal(info.providerKey, "cpro");
	});

	it("forwards trimmed model (or undefined when blank) in RunnerRegistry.run()", async () => {
		const reg = new RunnerRegistry();
		const pi = makeRunner({ id: "pi", canHandle: (m) => !m.includes(":") });
		const agy = makeRunner({ id: "cli:agy", canHandle: (m) => m === "cli:agy" || m.startsWith("cli:agy/") });
		reg.register(pi).register(agy);

		await reg.run({ cwd: "/tmp", prompt: "a", model: "  cli:agy/gemini-4-neon-medium  " });
		assert.equal(agy.runCalls.length, 1);
		assert.equal(agy.runCalls[0]!.model, "cli:agy/gemini-4-neon-medium");

		await reg.run({ cwd: "/tmp", prompt: "b", model: "   " });
		await reg.run({ cwd: "/tmp", prompt: "c", model: "" });
		assert.equal(pi.runCalls.length, 2);
		assert.equal(pi.runCalls[0]!.model, undefined);
		assert.equal(pi.runCalls[1]!.model, undefined);
	});
});

describe("RunnerRegistry — provider-scoped cooldowns", () => {
	it("computes provider-scoped cooldown keys for pi-rpc, cli:agy, and cli:claude", () => {
		const piRpc = makeRunner({
			id: "pi-rpc",
			canHandle: (m) => !m.includes(":"),
			describe: (m) => ({
				id: m,
				runnerId: "pi-rpc",
				family: m.includes("claude") ? "anthropic" : "openai",
				providerKey: m.split("/")[0] ?? "pi-rpc",
				source: "inferred",
			}),
		});
		const agy = makeRunner({
			id: "cli:agy",
			canHandle: (m) => m === "cli:agy" || m.startsWith("cli:agy/"),
			describe: (m) => ({
				id: m,
				runnerId: "cli:agy",
				family: m.includes("claude") ? "anthropic" : m.includes("gemini") ? "google" : "unknown",
				providerKey: "cli:agy",
				source: "inferred",
			}),
		});
		const claude = makeRunner({
			id: "cli:claude",
			canHandle: (m) => m === "cli:claude" || m.startsWith("cli:claude/"),
			describe: (m) => ({
				id: m,
				runnerId: "cli:claude",
				family: "anthropic",
				providerKey: "cli:claude",
				source: "inferred",
			}),
		});

		assert.equal(cooldownKeyFor(piRpc, "cpro/claude-opus-5-5"), "pi-rpc:cpro");
		assert.equal(cooldownKeyFor(piRpc, "openai-codex/gpt-6.2-sol"), "pi-rpc:openai-codex");
		assert.equal(cooldownKeyFor(agy, "cli:agy/gemini-4-neon"), "cli:agy:google");
		assert.equal(cooldownKeyFor(agy, "cli:agy/claude-opus-5-5"), "cli:agy:anthropic");
		assert.equal(cooldownKeyFor(agy, "cli:agy/custom-slug"), "cli:agy:custom-slug");
		assert.equal(cooldownKeyFor(claude, "cli:claude/sonnet"), "cli:claude");
		assert.equal(cooldownKeyFor(claude, "cli:claude/opus"), "cli:claude");
	});

	it("parses ISO timestamps, Retry-After headers, and relative reset durations", () => {
		const now = Date.parse("2026-12-14T12:00:00.000Z");
		assert.equal(parseResetTimeMs("Rate limit exceeded; resets at 2026-12-14T12:15:00Z", now), Date.parse("2026-12-14T12:15:00.000Z"));
		assert.equal(parseResetTimeMs("HTTP 429 Retry-After: 90", now), now + 90_000);
		assert.equal(parseResetTimeMs("Quota exhausted, try again in 2m 30s", now), now + 150_000);
		assert.equal(parseResetTimeMs("Usage limit reached; resets in 1h 15m", now), now + 75 * 60_000);
		// Past timestamps are ignored.
		assert.equal(parseResetTimeMs("2026-12-14T11:00:00Z", now), undefined);
		assert.equal(parseResetTimeMs("generic 429 error", now), undefined);

		// Multi-unit durations in both retry-after and relative reset phrases.
		assert.equal(parseResetTimeMs("retry-after: 1h 30m", now), now + 90 * 60_000);
		assert.equal(parseResetTimeMs("Retry-After: 2h 15m 10s", now), now + (2 * 3600 + 15 * 60 + 10) * 1000);
		assert.equal(parseResetTimeMs("retry-after: 1 hour 30 minutes", now), now + 90 * 60_000);
		assert.equal(parseResetTimeMs("try again in 1 hour 30 minutes", now), now + 90 * 60_000);
		assert.equal(parseResetTimeMs("resets in 2h 15m 10s", now), now + (2 * 3600 + 15 * 60 + 10) * 1000);
		assert.equal(parseResetTimeMs("cooldown in 1 hour, 30 minutes and 5 seconds", now), now + (5400 + 5) * 1000);

		// Partial unit matches and malformed unit continuations must be rejected; ms / milliseconds handled explicitly.
		assert.equal(parseResetTimeMs("try again in 500 ms", now), now + 500);
		assert.equal(parseResetTimeMs("try again in 500 milliseconds", now), now + 500);
		assert.equal(parseResetTimeMs("retry-after: 500 ms", now), now + 500);
		assert.equal(parseResetTimeMs("resets in 2h15m10s", now), now + (2 * 3600 + 15 * 60 + 10) * 1000);
		assert.equal(parseResetTimeMs("try again in 500 mfoo", now), undefined);
		assert.equal(parseResetTimeMs("try again in 500 months", now), undefined);
		assert.equal(parseResetTimeMs("retry-after: 500 mb", now), undefined);
		assert.equal(parseResetTimeMs("resets in 500 m_seconds", now), undefined);
		assert.equal(parseResetTimeMs("resets in 500 m-sec", now), undefined);
		assert.equal(parseResetTimeMs("resets in 500 m/s", now), undefined);
		assert.equal(parseResetTimeMs("resets in 500m2", now), undefined);
		assert.equal(parseResetTimeMs("retry-after: 1h 30mfoo", now), undefined);
		assert.equal(parseResetTimeMs("retry-after: 1h 30m_seconds", now), undefined);
		assert.equal(parseResetTimeMs("resets in 1h 30", now), undefined);
		assert.equal(parseResetTimeMs("retry-after: 1h, 30", now), undefined);
		assert.equal(parseResetTimeMs("resets in 1h, 30_sec", now), undefined);
		assert.equal(parseResetTimeMs("resets in 1h, and 30", now), undefined);
		assert.equal(parseResetTimeMs("retry-after: 90_000", now), undefined);
		assert.equal(parseResetTimeMs("retry-after: 90-sec", now), undefined);

		// Scans ALL ISO timestamps and picks the earliest valid future timestamp within window.
		assert.equal(
			parseResetTimeMs("[2026-12-14T11:59:58Z] ERROR 429 rate limited; resets at 2026-12-14T12:30:00Z", now),
			Date.parse("2026-12-14T12:30:00.000Z"),
		);
		assert.equal(
			parseResetTimeMs(
				"[2026-12-14T11:00:00Z] out-of-window 2027-01-01T00:00:00Z; later 2026-12-14T12:45:00Z; sooner 2026-12-14T12:10:00Z",
				now,
			),
			Date.parse("2026-12-14T12:10:00.000Z"),
		);
	});

	it("records cooldown on quota_paused, isolates providers, never clears on authStatus==='ready' or non-ok run, and clears only on status==='ok'", async () => {
		let clock = Date.parse("2026-12-14T12:00:00.000Z");
		const reg = new RunnerRegistry({
			defaultRunnerId: "pi-rpc",
			cacheTtlMs: 60_000,
			defaultCooldownMs: 120_000,
			now: () => clock,
		});

		let nextStatus: RunnerStatus = "quota_paused";
		let nextError: string | undefined = "429 too many requests; resets at 2026-12-14T12:10:00.000Z";

		const piRpc = makeRunner({
			id: "pi-rpc",
			canHandle: (m) => !m.includes(":"),
			run: async () => okResult({ status: nextStatus, error: nextError }),
			checkQuota: async () => ({
				runnerId: "pi-rpc",
				supported: true,
				authStatus: "ready",
				windows: [],
				providers: {
					cpro: { authStatus: "ready" },
					"openai-codex": { authStatus: "ready" },
				},
				checkedAt: new Date(clock).toISOString(),
			}),
		});
		const claude = makeRunner({
			id: "cli:claude",
			canHandle: (m) => m === "cli:claude" || m.startsWith("cli:claude/"),
			describe: (m) => ({
				id: m,
				runnerId: "cli:claude",
				family: "anthropic",
				providerKey: "cli:claude",
				source: "inferred",
			}),
			run: async () => okResult({ status: "quota_paused", error: "usage limit reached" }),
			checkQuota: async () => ({
				runnerId: "cli:claude",
				supported: true,
				authStatus: "ready",
				windows: [],
				checkedAt: new Date(clock).toISOString(),
			}),
		});

		reg.register(piRpc).register(claude);

		// Prime quota cache BEFORE cooldown is recorded to prove cooldowns still merge on cached reads.
		const initialReports = await reg.probeAll();
		assert.equal(initialReports[0].providers?.cpro?.cooldownUntil, undefined);
		assert.equal(initialReports[1].cooldownUntil, undefined);

		// Trigger quota_paused on pi-rpc cpro (explicit ISO reset time) and cli:claude (fallback default TTL).
		await reg.run({ cwd: "/tmp", prompt: "a", model: "cpro/claude-opus-5-5" });
		await reg.run({ cwd: "/tmp", prompt: "b", model: "cli:claude/sonnet" });

		assert.equal(reg.getCooldown("pi-rpc:cpro")?.untilIso, "2026-12-14T12:10:00.000Z");
		assert.equal(reg.getCooldown("pi-rpc:openai-codex"), undefined);
		assert.equal(reg.getCooldown("cli:claude")?.untilMs, clock + 120_000);

		// Probing (both cached and forceRefreshed) where runners report authStatus==='ready' must NOT clear cooldowns.
		const cachedReports = await reg.probeAll();
		assert.equal(cachedReports[0].authStatus, "ready");
		assert.equal(cachedReports[0].providers?.cpro?.cooldownUntil, "2026-12-14T12:10:00.000Z");
		assert.equal(cachedReports[0].providers?.["openai-codex"]?.cooldownUntil, undefined);
		assert.equal(cachedReports[1].authStatus, "ready");
		assert.equal(cachedReports[1].cooldownUntil, new Date(clock + 120_000).toISOString());

		const freshReports = await reg.probeAll({ forceRefresh: true });
		assert.equal(freshReports[0].providers?.cpro?.cooldownUntil, "2026-12-14T12:10:00.000Z");
		assert.equal(freshReports[1].cooldownUntil, new Date(clock + 120_000).toISOString());

		// Non-ok run (error/timeout/aborted) must NOT clear the active cooldown.
		for (const status of ["error", "timeout", "aborted"] as const) {
			nextStatus = status;
			nextError = "transient failure";
			await reg.run({ cwd: "/tmp", prompt: "retry", model: "cpro/claude-opus-5-5" });
			assert.equal(reg.getCooldown("pi-rpc:cpro")?.untilIso, "2026-12-14T12:10:00.000Z");
		}

		// status === "ok" on openai-codex must NOT clear cpro's cooldown.
		nextStatus = "ok";
		nextError = undefined;
		await reg.run({ cwd: "/tmp", prompt: "other", model: "openai-codex/gpt-6.2-sol" });
		assert.equal(reg.getCooldown("pi-rpc:cpro")?.untilIso, "2026-12-14T12:10:00.000Z");

		// status === "ok" on cpro clears cpro's cooldown immediately (and cached probeAll reflects the clear).
		await reg.run({ cwd: "/tmp", prompt: "ok", model: "cpro/claude-opus-5-5" });
		assert.equal(reg.getCooldown("pi-rpc:cpro"), undefined);
		const afterClear = await reg.probeAll();
		assert.equal(afterClear[0].providers?.cpro?.cooldownUntil, undefined);
		// cli:claude cooldown is still active until clock advances past its TTL.
		assert.equal(afterClear[1].cooldownUntil, new Date(clock + 120_000).toISOString());

		// Advance clock past cli:claude's cooldown TTL -> automatically expired.
		clock += 120_001;
		assert.equal(reg.getCooldown("cli:claude"), undefined);
		const afterExpiry = await reg.probeAll();
		assert.equal(afterExpiry[1].cooldownUntil, undefined);
	});

	it("preserves canonical providerKey (e.g. cli:agy:google) when merging cooldowns into QuotaReport.providers", async () => {
		const clock = Date.parse("2026-12-14T12:00:00.000Z");
		const reg = new RunnerRegistry({ cacheTtlMs: 60_000, defaultCooldownMs: 60_000, now: () => clock });

		const agy = makeRunner({
			id: "cli:agy",
			canHandle: (m) => m === "cli:agy" || m.startsWith("cli:agy/"),
			describe: (m) => ({
				id: m,
				runnerId: "cli:agy",
				family: m.includes("claude") ? "anthropic" : "google",
				providerKey: m.includes("claude") ? "cli:agy:anthropic" : "cli:agy:google",
				source: "inferred",
			}),
			run: async () => okResult({ status: "quota_paused", error: "429 resets at 2026-12-14T12:20:00.000Z" }),
			checkQuota: async () => ({
				runnerId: "cli:agy",
				supported: true,
				authStatus: "ready",
				windows: [],
				providers: {
					"cli:agy:google": { authStatus: "ready" },
					"cli:agy:anthropic": { authStatus: "ready" },
				},
				checkedAt: new Date(clock).toISOString(),
			}),
		});
		reg.register(agy);

		await reg.run({ cwd: "/tmp", prompt: "x", model: "cli:agy/gemini-4-neon" });
		assert.equal(reg.getCooldown("cli:agy:google")?.providerKey, "cli:agy:google");

		const [report] = await reg.probeAll();
		assert.equal(report.providers?.["cli:agy:google"]?.cooldownUntil, "2026-12-14T12:20:00.000Z");
		assert.equal(report.providers?.["cli:agy:anthropic"]?.cooldownUntil, undefined);
		assert.equal(report.providers?.google, undefined, "must not create a stripped duplicate providers.google entry");

		// Even when a runner omits providers in checkQuota(), merging creates the canonical providerKey entry.
		const agyNoProviders = makeRunner({
			id: "cli:agy2",
			canHandle: (m) => m.startsWith("cli:agy2/"),
			describe: (m) => ({
				id: m,
				runnerId: "cli:agy2",
				family: "google",
				providerKey: "cli:agy2:google",
				source: "inferred",
			}),
			run: async () => okResult({ status: "quota_paused", error: "429" }),
			checkQuota: async () => ({
				runnerId: "cli:agy2",
				supported: true,
				authStatus: "ready",
				windows: [],
				checkedAt: new Date(clock).toISOString(),
			}),
		});
		reg.register(agyNoProviders);
		await reg.run({ cwd: "/tmp", prompt: "y", model: "cli:agy2/gemini" });
		const reports2 = await reg.probeAll({ forceRefresh: true });
		const r2 = reports2.find((r) => r.runnerId === "cli:agy2")!;
		assert.equal(r2.providers?.["cli:agy2:google"]?.cooldownUntil, new Date(clock + 60_000).toISOString());
		assert.equal(r2.providers?.google, undefined);
	});
});

describe("RunnerRegistry — bounded parallel probeAll / listAllModels, TTL cache, and fail-open", () => {
	it("caches probeAll() and listAllModels() within TTL, bypasses on forceRefresh, and refreshes after TTL", async () => {
		let clock = 1_000_000;
		const reg = new RunnerRegistry({ cacheTtlMs: 30_000, now: () => clock });
		const pi = makeRunner({ id: "pi", canHandle: () => true });
		reg.register(pi);

		await reg.probeAll();
		await reg.probeAll();
		assert.equal(pi.quotaCalls.length, 1);

		await reg.probeAll({ forceRefresh: true });
		assert.equal(pi.quotaCalls.length, 2);

		clock += 30_001;
		await reg.probeAll();
		assert.equal(pi.quotaCalls.length, 3);

		await reg.listAllModels();
		await reg.listAllModels();
		assert.equal(pi.modelCalls.length, 1);

		await reg.listAllModels({ forceRefresh: true });
		assert.equal(pi.modelCalls.length, 2);

		clock += 30_001;
		await reg.listAllModels();
		assert.equal(pi.modelCalls.length, 3);
	});

	it("bounds parallel probe concurrency and preserves registration order", async () => {
		const reg = new RunnerRegistry({ maxProbeConcurrency: 2, cacheTtlMs: 0 });
		let inFlight = 0;
		let peakInFlight = 0;

		for (let i = 0; i < 6; i++) {
			const id = `r${i}`;
			reg.register(
				makeRunner({
					id,
					canHandle: (m) => m.startsWith(`${id}/`),
					checkQuota: async () => {
						inFlight++;
						peakInFlight = Math.max(peakInFlight, inFlight);
						await new Promise((r) => setTimeout(r, 15));
						inFlight--;
						return {
							runnerId: id,
							supported: true,
							authStatus: "ready",
							windows: [],
							checkedAt: new Date().toISOString(),
						};
					},
				}),
			);
		}

		const reports = await reg.probeAll();
		assert.equal(peakInFlight, 2);
		assert.deepEqual(
			reports.map((r) => r.runnerId),
			["r0", "r1", "r2", "r3", "r4", "r5"],
		);
	});

	it("fails open on runner errors and timeouts with sanitized, bounded diagnostics", async () => {
		const reg = new RunnerRegistry({ defaultProbeTimeoutMs: 40, cacheTtlMs: 0 });

		const healthy = makeRunner({
			id: "pi",
			canHandle: (m) => !m.includes(":"),
			listModels: async () => [
				{ id: "cpro/claude-opus-5-5", runnerId: "pi", family: "anthropic", providerKey: "cpro", source: "discovered" },
			],
		});
		const throwing = makeRunner({
			id: "cli:claude",
			canHandle: (m) => m.startsWith("cli:claude"),
			checkQuota: async () => {
				throw new Error(`\x1b[31mAuth failed\x1b[0m: Bearer supersecretvalue12345 token=mysecret999 ${"x".repeat(500)}`);
			},
			listModels: async () => {
				throw new Error("spawn ENOENT");
			},
		});
		const hanging = makeRunner({
			id: "cli:agy",
			canHandle: (m) => m.startsWith("cli:agy"),
			checkQuota: () => new Promise<QuotaReport>(() => {}),
			listModels: () => new Promise<ModelInfo[]>(() => {}),
		});

		reg.register(healthy).register(throwing).register(hanging);

		const reports = await reg.probeAll();
		assert.equal(reports.length, 3);

		assert.equal(reports[0].runnerId, "pi");
		assert.equal(reports[0].authStatus, "ready");

		assert.equal(reports[1].runnerId, "cli:claude");
		assert.equal(reports[1].supported, false);
		assert.equal(reports[1].authStatus, "unknown");
		assert.ok(reports[1].diagnostic);
		assert.ok(!reports[1].diagnostic!.includes("\x1b"), "ANSI codes must be stripped");
		assert.ok(!reports[1].diagnostic!.includes("supersecretvalue12345"), "Bearer token must be redacted");
		assert.ok(!reports[1].diagnostic!.includes("mysecret999"), "token= value must be redacted");
		assert.ok(reports[1].diagnostic!.length <= MAX_DIAGNOSTIC_CHARS);

		assert.equal(reports[2].runnerId, "cli:agy");
		assert.equal(reports[2].supported, false);
		assert.equal(reports[2].authStatus, "unknown");
		assert.match(reports[2].diagnostic ?? "", /timed out/i);

		const models = await reg.listAllModels();
		assert.deepEqual(
			models.map((m) => m.id),
			["cpro/claude-opus-5-5"],
		);
	});

	it("sanitizeDiagnostic handles sk- keys, JSON/quoted credentials, JWTs, control characters, and non-coercible values", () => {
		const cleaned = sanitizeDiagnostic("err\n\t\x07 sk-abc1234567890xyz\r\nmore", 40);
		assert.ok(!cleaned.includes("sk-abc1234567890xyz"));
		assert.ok(cleaned.includes("sk-[REDACTED]"));
		assert.ok(!/[\x00-\x1f]/.test(cleaned));
		assert.ok(cleaned.length <= 40);
		assert.equal(DEFAULT_COOLDOWN_TTL_MS, 5 * 60_000);

		// JSON-formatted credentials (double-quoted, escaped JSON, single-quoted, query params, JWT).
		const jsonDiag = sanitizeDiagnostic('failed: {"access_token":"SENSITIVE123456","refresh_token":"SENSITIVE654321"}');
		assert.ok(!jsonDiag.includes("SENSITIVE123456"), `access_token leaked: ${jsonDiag}`);
		assert.ok(!jsonDiag.includes("SENSITIVE654321"), `refresh_token leaked: ${jsonDiag}`);

		const escapedJsonDiag = sanitizeDiagnostic('stderr: {\\"api_key\\":\\"MY_KEY_9999\\",\\"client_secret\\":\\"TOPSECRET99\\"}');
		assert.ok(!escapedJsonDiag.includes("MY_KEY_9999"), `escaped api_key leaked: ${escapedJsonDiag}`);
		assert.ok(!escapedJsonDiag.includes("TOPSECRET99"), `escaped client_secret leaked: ${escapedJsonDiag}`);

		// Passwords/tokens containing quotes, escaped quotes, trailing backslashes, nested escaped JSON, and truncation.
		const singleInDouble = sanitizeDiagnostic(JSON.stringify({ password: "ab'SENSITIVE123456", ok: true }));
		assert.ok(!singleInDouble.includes("SENSITIVE123456"), `quote-bearing password leaked: ${singleInDouble}`);
		assert.ok(singleInDouble.includes('"ok":true'), `sibling field swallowed: ${singleInDouble}`);

		const escapedDouble = sanitizeDiagnostic(JSON.stringify({ password: 'ab"SENSITIVE654321', ok: true }));
		assert.ok(!escapedDouble.includes("SENSITIVE654321"), `escaped-quote password leaked: ${escapedDouble}`);
		assert.ok(escapedDouble.includes('"ok":true'), `sibling field swallowed: ${escapedDouble}`);

		const backslashQuote = sanitizeDiagnostic(JSON.stringify({ password: 'ab\\"SENSITIVE999999', ok: true }));
		assert.ok(!backslashQuote.includes("SENSITIVE999999"), `backslash+quote password leaked: ${backslashQuote}`);
		assert.ok(backslashQuote.includes('"ok":true'), `sibling field swallowed: ${backslashQuote}`);

		const trailingBackslash = sanitizeDiagnostic(JSON.stringify({ password: "SECRET_END\\", ok: true }));
		assert.ok(!trailingBackslash.includes("SECRET_END"), `trailing-backslash password leaked: ${trailingBackslash}`);
		assert.ok(trailingBackslash.includes('"ok":true'), `trailing backslash swallowed sibling field: ${trailingBackslash}`);

		const nestedEscaped = sanitizeDiagnostic(JSON.stringify(JSON.stringify({ password: 'ab"NESTEDSECRET789', ok: 1 })));
		assert.ok(!nestedEscaped.includes("NESTEDSECRET789"), `nested escaped JSON password leaked: ${nestedEscaped}`);

		const singleQuotedEscaped = sanitizeDiagnostic("{'password': 'ab\"SQSECRET123', 'token': 'xy\\'SQSECRET456'}");
		assert.ok(!singleQuotedEscaped.includes("SQSECRET123"), `single-quoted double-quote secret leaked: ${singleQuotedEscaped}`);
		assert.ok(!singleQuotedEscaped.includes("SQSECRET456"), `single-quoted escaped secret leaked: ${singleQuotedEscaped}`);

		const truncatedSecret = sanitizeDiagnostic('{"access_token":"TRUNCATEDSECRET000');
		assert.ok(!truncatedSecret.includes("TRUNCATEDSECRET000"), `truncated secret leaked: ${truncatedSecret}`);

		const mixedDiag = sanitizeDiagnostic(
			"https://api.example?api_key=QUERYSECRET123&ok=1 {'password': 'SINGLEQUOTED99'} eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF1234567890",
		);
		assert.ok(!mixedDiag.includes("QUERYSECRET123"), `query api_key leaked: ${mixedDiag}`);
		assert.ok(!mixedDiag.includes("SINGLEQUOTED99"), `single-quoted password leaked: ${mixedDiag}`);
		assert.ok(!mixedDiag.includes("eyJhbGciOiJIUzI1NiJ9"), `JWT leaked: ${mixedDiag}`);

		// Non-coercible objects never throw.
		const nullProto = Object.create(null);
		assert.equal(typeof sanitizeDiagnostic(nullProto), "string");
		const circularNullProto = Object.create(null);
		circularNullProto.self = circularNullProto;
		assert.equal(sanitizeDiagnostic(circularNullProto), "[unserializable error]");
		const throwingObj = {
			toString() {
				throw new Error("boom");
			},
		};
		assert.equal(typeof sanitizeDiagnostic(throwingObj), "string");
		assert.equal(sanitizeDiagnostic(Symbol("fail")), "Symbol(fail)");
	});

	it("never rejects probeAll() or listAllModels() on non-coercible rejections or malformed probe payloads", async () => {
		const reg = new RunnerRegistry({ cacheTtlMs: 0 });

		const healthy = makeRunner({
			id: "pi",
			canHandle: (m) => !m.includes(":"),
			listModels: async () => [
				{ id: "cpro/claude-opus-5-5", runnerId: "pi", family: "anthropic", providerKey: "cpro", source: "discovered" },
			],
		});
		const nullProtoReject = makeRunner({
			id: "cli:nullproto",
			canHandle: (m) => m.startsWith("cli:nullproto"),
			checkQuota: async () => {
				throw Object.create(null);
			},
			listModels: async () => {
				throw Object.create(null);
			},
		});
		const malformedWindows = makeRunner({
			id: "cli:badwindows",
			canHandle: (m) => m.startsWith("cli:badwindows"),
			checkQuota: async () =>
				({
					runnerId: "cli:badwindows",
					supported: true,
					authStatus: "ready",
					windows: [null],
					checkedAt: new Date().toISOString(),
				}) as unknown as QuotaReport,
			listModels: async () => [null, { id: "" }, { id: "cli:badwindows/m1", runnerId: "cli:badwindows", family: "unknown", providerKey: "cli:badwindows", source: "static" }] as unknown as ModelInfo[],
		});
		const nullReport = makeRunner({
			id: "cli:nullreport",
			canHandle: (m) => m.startsWith("cli:nullreport"),
			checkQuota: async () => null as unknown as QuotaReport,
			listModels: async () => null as unknown as ModelInfo[],
		});

		reg.register(healthy).register(nullProtoReject).register(malformedWindows).register(nullReport);

		const reports = await reg.probeAll();
		assert.equal(reports.length, 4);
		assert.equal(reports[0].runnerId, "pi");
		assert.equal(reports[0].authStatus, "ready");
		for (const bad of reports.slice(1)) {
			assert.equal(bad.authStatus, "unknown");
			assert.equal(bad.supported, false);
			assert.deepEqual(bad.windows, []);
			assert.equal(typeof bad.diagnostic, "string");
		}

		const models = await reg.listAllModels();
		assert.deepEqual(
			models.map((m) => m.id),
			["cpro/claude-opus-5-5", "cli:badwindows/m1"],
		);
	});

	it("guards probeAll() and listAllModels() caches with registrationGen against unregister/register races", async () => {
		const clock = 1_000_000;
		const reg = new RunnerRegistry({ cacheTtlMs: 60_000, now: () => clock });

		let releaseOldQuota!: () => void;
		const oldQuotaGate = new Promise<void>((r) => {
			releaseOldQuota = r;
		});
		let releaseOldModels!: () => void;
		const oldModelsGate = new Promise<void>((r) => {
			releaseOldModels = r;
		});

		const oldRunner = makeRunner({
			id: "cli:agy",
			canHandle: (m) => m.startsWith("cli:agy"),
			checkQuota: async () => {
				await oldQuotaGate;
				return {
					runnerId: "cli:agy",
					supported: true,
					authStatus: "invalid",
					windows: [],
					checkedAt: new Date(clock).toISOString(),
					diagnostic: "stale-old-runner",
				};
			},
			listModels: async () => {
				await oldModelsGate;
				return [
					{
						id: "cli:agy/stale-model",
						runnerId: "cli:agy",
						family: "google",
						providerKey: "cli:agy:google",
						source: "static",
					},
				];
			},
		});

		const newRunner = makeRunner({
			id: "cli:agy",
			canHandle: (m) => m.startsWith("cli:agy"),
			checkQuota: async () => ({
				runnerId: "cli:agy",
				supported: true,
				authStatus: "ready",
				windows: [],
				checkedAt: new Date(clock).toISOString(),
				diagnostic: "fresh-new-runner",
			}),
			listModels: async () => [
				{
					id: "cli:agy/fresh-model",
					runnerId: "cli:agy",
					family: "google",
					providerKey: "cli:agy:google",
					source: "discovered",
				},
			],
		});

		reg.register(oldRunner);

		// Start in-flight probes against oldRunner.
		const inflightQuota = reg.probeAll();
		const inflightModels = reg.listAllModels();
		await new Promise((r) => setTimeout(r, 10));

		// Unregister oldRunner and register newRunner while probes are still in flight.
		assert.equal(reg.unregister("cli:agy"), true);
		reg.register(newRunner);

		// Now let oldRunner's stale probes complete; they must NOT poison the caches.
		releaseOldQuota();
		releaseOldModels();
		await Promise.all([inflightQuota, inflightModels]);

		// Subsequent reads must query newRunner rather than returning stale cached results.
		const reports = await reg.probeAll();
		assert.equal(reports.length, 1);
		assert.equal(reports[0]!.authStatus, "ready");
		assert.equal(reports[0]!.diagnostic, "fresh-new-runner");
		assert.equal(newRunner.quotaCalls.length, 1);

		const models = await reg.listAllModels();
		assert.deepEqual(
			models.map((m) => m.id),
			["cli:agy/fresh-model"],
		);
		assert.equal(newRunner.modelCalls.length, 1);
	});

	it("sanitizeDiagnostic pre-truncates huge inputs without leaking partial secrets at the cut boundary", () => {
		const huge = `prefix error: ${"a".repeat(2_000_000)} sk-tailsecret1234567890`;
		const t0 = Date.now();
		const cleanedHuge = sanitizeDiagnostic(huge);
		const elapsed = Date.now() - t0;
		assert.ok(cleanedHuge.length <= MAX_DIAGNOSTIC_CHARS);
		assert.ok(cleanedHuge.startsWith("prefix error:"));
		assert.ok(elapsed < 1000, `sanitizeDiagnostic took too long on 2MB input (${elapsed}ms)`);

		// Secrets split right across the 8192-char pre-truncation cut boundary must not leak partial values.
		const boundarySk = sanitizeDiagnostic(`${" ".repeat(8185)}sk-1234567890abcdef`);
		assert.ok(!boundarySk.includes("1234"), `partial sk- secret leaked at cut boundary: ${boundarySk}`);
		assert.ok(boundarySk.includes("sk-[REDACTED]"), `expected redacted sk- marker: ${boundarySk}`);

		const boundaryBearer = sanitizeDiagnostic(`${" ".repeat(8181)}Bearer abcde123456789`);
		assert.ok(!boundaryBearer.includes("abcde"), `partial Bearer secret leaked at cut boundary: ${boundaryBearer}`);
		assert.ok(boundaryBearer.includes("Bearer [REDACTED]"), `expected redacted Bearer marker: ${boundaryBearer}`);

		const boundaryKv = sanitizeDiagnostic(`${" ".repeat(8181)}api_key=xyz987654321`);
		assert.ok(!boundaryKv.includes("xyz"), `partial kv secret leaked at cut boundary: ${boundaryKv}`);
		assert.ok(boundaryKv.includes("api_key=[REDACTED]"), `expected redacted kv marker: ${boundaryKv}`);
	});
});

describe("Backward compatibility & E6 contract types", () => {
	it("preserves minimal { run } AgentRunner test doubles and RunnerRegistry implements AgentRunner", async () => {
		const minimalDouble: AgentRunner = {
			async run(opts: RunOptions): Promise<RunnerResult> {
				return okResult({ text: `minimal:${opts.prompt}` });
			},
		};
		const res1 = await minimalDouble.run({ cwd: "/tmp", prompt: "ping" });
		assert.equal(res1.text, "minimal:ping");

		const reg: AgentRunner = new RunnerRegistry().register(makeRunner({ id: "pi", canHandle: () => true }));
		const res2 = await reg.run({ cwd: "/tmp", prompt: "pong" });
		assert.equal(res2.status, "ok");
	});

	it("type-checks ModelMetricEvent, ModelScorecard, RunnerUserConfig, and ModelNote shapes", () => {
		const metric: ModelMetricEvent = {
			timestamp: "2026-12-14T12:00:00.000Z",
			runId: "run-1",
			model: "cpro/claude-opus-5-5",
			runnerId: "pi",
			family: "anthropic",
			role: "builder",
			status: "ok",
			parseError: false,
			dirtyMutation: false,
			quotaPaused: false,
			durationMs: 1234,
			turns: 3,
			totalTokens: 5000,
			cost: 0.12,
			gatePassedFirstRound: true,
			repairRounds: 0,
			verdict: "APPROVED",
			blockingFindings: 0,
			bordaPts: 6,
			bordaMax: 6,
			firstPlace: true,
		};
		const scorecard: ModelScorecard = {
			model: metric.model,
			runnerId: metric.runnerId,
			family: metric.family,
			runs: 1,
			okCount: 1,
			errorCount: 0,
			quotaPausedCount: 0,
			parseErrorCount: 0,
			dirtyMutationCount: 0,
			avgDurationMs: 1234,
			avgTurns: 3,
			totalTokens: 5000,
			totalCost: 0.12,
			firstPassGateRate: 1,
			avgRepairRounds: 0,
			blockingFindingsTotal: 0,
			councilRuns: 1,
			bordaPtsTotal: 6,
			bordaMaxTotal: 6,
			bordaRate: 1,
			firstPlaceCount: 1,
			lastUsedAt: metric.timestamp,
		};
		const note: ModelNote = {
			avoidRoles: ["reviewer"],
			note: "Prefer for builder seats",
		};
		const userConfig: RunnerUserConfig = {
			roles: { builder: ["cpro/claude-opus-5-5", "cli:claude/opus"] },
			fallbacks: { cpro: ["cli:claude/opus"] },
			modelNotes: { "cpro/claude-opus-5-5": note },
		};
		assert.equal(scorecard.okCount, 1);
		assert.equal(userConfig.modelNotes?.["cpro/claude-opus-5-5"]?.avoidRoles?.[0], "reviewer");
	});
});
