import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { visibleWidth } from "@earendil-works/pi-tui";

import { captureWorkingTreeDigest } from "../extensions/pi-factory/context.ts";
import {
	CouncilConfigError,
	anonymizeProposals,
	councilCritiquePrompt,
	parseCouncilBallot,
	resolveCouncilSeats,
	scrubProposalIdentity,
	synthesizeCouncil,
} from "../extensions/pi-factory/council.ts";
import { FactoryEngine, providerFamily, providerPrefix, resolveLenses } from "../extensions/pi-factory/engine.ts";
import piFactory from "../extensions/pi-factory/index.ts";
import {
	CompositeRunner,
	ExternalCliRunner,
	buildCliArgs,
	buildCliInvocation,
	parseCliModel,
	parseCliOutput,
} from "../extensions/pi-factory/runners/external-cli.ts";
import { DEFAULT_BUILDER_THINKING, DEFAULT_THINKING, PiRpcRunner, buildRunArgs } from "../extensions/pi-factory/runners/pi-rpc.ts";
import {
	SURFACE_MODES,
	type AgentRunner,
	type FactoryState,
	type RunOptions,
	type RunnerResult,
} from "../extensions/pi-factory/types.ts";
import { renderShowMeHtml, startShowMeServer } from "../extensions/pi-factory/ui/html-server.ts";
import { COUNCIL_PRESETS, CUSTOMISE_OPTION, LAUNCH_OPTION, alignAndBuildRunInput } from "../extensions/pi-factory/ui/launcher.ts";
import { renderFactoryWidget } from "../extensions/pi-factory/ui/widget.ts";
import {
	WorktreeUnavailableError,
	createScratchWorktree,
	diffWorkingTreeDigests,
	integrateScratchWorktree,
	probeWorktreeSupport,
	reattachScratchWorktree,
	removeScratchWorktree,
	rewriteCheckCommandForWorktree,
	validateDeltaPath,
} from "../extensions/pi-factory/worktree.ts";

// Hermetic: never inherit PI_FACTORY_CHILD from a pi-factory builder running this suite.
delete process.env.PI_FACTORY_CHILD;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE_PI = path.join(HERE, "fixtures", "fake-pi.mjs");
const FAKE_CLI = path.join(HERE, "fixtures", "fake-cli.mjs");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-factory-slice2-"));
const RUNS = path.join(TMP, "runs");

after(() => {
	fs.rmSync(TMP, { recursive: true, force: true });
});

let seq = 0;
function sh(cwd: string, cmd: string, args: string[]): string {
	return execFileSync(cmd, args, { cwd, encoding: "utf8" });
}

function makeRepo(files: Record<string, string> = { "README.md": "hello\n", "src/index.ts": "export const x = 1;\n" }): string {
	const dir = path.join(TMP, `repo-${++seq}`);
	fs.mkdirSync(dir, { recursive: true });
	sh(dir, "git", ["init", "-q", "-b", "main"]);
	sh(dir, "git", ["config", "user.email", "test@example.com"]);
	sh(dir, "git", ["config", "user.name", "Test"]);
	sh(dir, "git", ["config", "commit.gpgsign", "false"]);
	for (const [rel, body] of Object.entries(files)) {
		const abs = path.join(dir, rel);
		fs.mkdirSync(path.dirname(abs), { recursive: true });
		fs.writeFileSync(abs, body);
	}
	sh(dir, "git", ["add", "-A"]);
	sh(dir, "git", ["commit", "-q", "-m", "init"]);
	return dir;
}

class ScriptedRunner implements AgentRunner {
	readonly calls: RunOptions[] = [];
	private readonly fn: (opts: RunOptions, idx: number) => Promise<Partial<RunnerResult>> | Partial<RunnerResult>;
	constructor(fn: (opts: RunOptions, idx: number) => Promise<Partial<RunnerResult>> | Partial<RunnerResult>) {
		this.fn = fn;
	}
	async run(opts: RunOptions): Promise<RunnerResult> {
		const idx = this.calls.length;
		this.calls.push(opts);
		const p = await this.fn(opts, idx);
		return {
			status: p.status ?? "ok",
			text: p.text ?? '```json\n{"verdict":"APPROVED","findings":[]}\n```',
			sessionId: p.sessionId ?? `sess-${idx}`,
			sessionFile: p.sessionFile ?? path.join(TMP, `sess-${idx}.jsonl`),
			telemetry: p.telemetry ?? { turn: 1, activity: "done", inputTokens: 10, outputTokens: 10, totalTokens: 20, cost: 0 },
			error: p.error,
			stderrTail: p.stderrTail ?? "",
			exitCode: p.exitCode ?? 0,
			signal: p.signal ?? null,
		};
	}
}

// ============================================================================================
// Pillar 1: Scratch git worktree isolation
// ============================================================================================

describe("Pillar 1 — Scratch git worktree isolation", () => {
	test("mirrors dirty tracked edits, untracked files, deletions, executable modes, and symlinks; runs in subdir wtCwd; integrates cleanly on verified", async () => {
		const dir = makeRepo({
			"README.md": "keep\n",
			"packages/app/src/a.ts": "export const A = 1;\n",
			"packages/app/src/obsolete.ts": "export const OLD = true;\n",
		});
		// Pre-existing dirty live state (must survive untouched AND be mirrored into scratch worktree).
		fs.writeFileSync(path.join(dir, "packages/app/src/a.ts"), "export const A = 2; // dirty-before-run\n");
		fs.writeFileSync(path.join(dir, "packages/app/src/untracked.ts"), "export const U = 9;\n");
		fs.unlinkSync(path.join(dir, "packages/app/src/obsolete.ts"));

		const subCwd = path.join(dir, "packages/app");
		let observedDuringBuild: { liveHasNewFile: boolean; wtA: string; wtUntracked: string; wtObsoleteExists: boolean } | undefined;

		const runner = new ScriptedRunner((opts) => {
			if (!opts.readOnly) {
				assert.notEqual(path.resolve(opts.cwd), path.resolve(subCwd), "builder runs inside scratch worktree, never live checkout");
				observedDuringBuild = {
					liveHasNewFile: fs.existsSync(path.join(subCwd, "src/built.ts")),
					wtA: fs.readFileSync(path.join(opts.cwd, "src/a.ts"), "utf8"),
					wtUntracked: fs.readFileSync(path.join(opts.cwd, "src/untracked.ts"), "utf8"),
					wtObsoleteExists: fs.existsSync(path.join(opts.cwd, "src/obsolete.ts")),
				};
				fs.writeFileSync(path.join(opts.cwd, "src/built.ts"), "export const BUILT = 42;\n");
				fs.mkdirSync(path.join(opts.cwd, "bin"), { recursive: true });
				fs.writeFileSync(path.join(opts.cwd, "bin/run.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
				fs.chmodSync(path.join(opts.cwd, "bin/run.sh"), 0o755);
				fs.symlinkSync("built.ts", path.join(opts.cwd, "src/link.ts"));
				// Mid-build: live checkout MUST still lack src/built.ts!
				assert.equal(fs.existsSync(path.join(subCwd, "src/built.ts")), false);
				return { text: "built" };
			}
			return { text: "Verdict: APPROVED" };
		});

		const engine = new FactoryEngine(
			{ runner, runsRoot: RUNS },
			{
				mode: "build_review",
				task: "Add built.ts",
				cwd: subCwd,
				owns: ["packages/app/"],
				checkCommand: "test -x bin/run.sh && test -f src/built.ts",
			},
		);
		const res = await engine.run();
		assert.equal(res.status, "verified", res.message);
		assert.equal(res.isolation, "worktree");
		assert.equal(res.worktreePath, undefined, "worktree cleaned up after verified integration");
		assert.ok(observedDuringBuild);
		assert.match(observedDuringBuild.wtA, /dirty-before-run/);
		assert.equal(observedDuringBuild.wtUntracked, "export const U = 9;\n");
		assert.equal(observedDuringBuild.wtObsoleteExists, false);

		// Integrated into live checkout with modes & symlinks intact, plus pre-existing dirty edits preserved.
		assert.equal(fs.readFileSync(path.join(subCwd, "src/built.ts"), "utf8"), "export const BUILT = 42;\n");
		assert.equal(fs.readlinkSync(path.join(subCwd, "src/link.ts")), "built.ts");
		assert.equal(fs.statSync(path.join(subCwd, "bin/run.sh")).mode & 0o111, 0o111, "executable bit preserved");
		assert.match(fs.readFileSync(path.join(subCwd, "src/a.ts"), "utf8"), /dirty-before-run/);
		assert.equal(fs.existsSync(path.join(subCwd, "src/obsolete.ts")), false);
		assert.equal(sh(dir, "git", ["branch", "--list", "pi-factory/*"]).trim(), "", "scratch branch deleted after integration");
	});

	test("live checkout stays 100% untouched on owns_violation, max_repairs, quota_paused, and abort (preserving worktree on needs_you, removing on abort)", async () => {
		const dir = makeRepo({ "README.md": "sacred\n", "src/x.ts": "export const X = 1;\n" });
		const before = await captureWorkingTreeDigest(dir);

		// 1. Owns violation inside worktree -> live README.md untouched, worktree preserved
		const rOwns = new ScriptedRunner((opts) => {
			fs.writeFileSync(path.join(opts.cwd, "README.md"), "corrupted by rogue builder!\n");
			return { text: "oops" };
		});
		const resOwns = await new FactoryEngine({ runner: rOwns, runsRoot: RUNS }, { mode: "build_review", task: "t", cwd: dir, owns: ["src/"] }).run();
		assert.equal(resOwns.status, "needs_you");
		assert.equal(resOwns.needsYouReason, "owns_violation");
		assert.equal(fs.readFileSync(path.join(dir, "README.md"), "utf8"), "sacred\n", "live README untouched");
		assert.deepEqual(diffWorkingTreeDigests(before, await captureWorkingTreeDigest(dir)), []);
		assert.ok(resOwns.worktreePath && fs.existsSync(resOwns.worktreePath), "worktree preserved on needs_you");
		await removeScratchWorktree({ repoRoot: dir, wtRoot: resOwns.worktreePath!, branch: resOwns.worktreeBranch! });

		// 2. Abort mid-build -> live checkout untouched AND scratch worktree removed automatically
		let wtSeen = "";
		const acEngineRef: { e?: FactoryEngine } = {};
		const rAbort = new ScriptedRunner(async (opts) => {
			wtSeen = opts.cwd;
			fs.writeFileSync(path.join(opts.cwd, "src/x.ts"), "half-written-before-abort\n");
			acEngineRef.e?.abort();
			return { status: "aborted", text: "", error: "aborted" };
		});
		const eAbort = new FactoryEngine({ runner: rAbort, runsRoot: RUNS }, { mode: "build_review", task: "t", cwd: dir, owns: ["src/"] });
		acEngineRef.e = eAbort;
		const resAbort = await eAbort.run();
		assert.equal(resAbort.status, "aborted");
		assert.equal(resAbort.worktreePath, undefined);
		assert.equal(fs.existsSync(wtSeen), false, "aborted scratch worktree removed");
		assert.deepEqual(diffWorkingTreeDigests(before, await captureWorkingTreeDigest(dir)), []);
	});

	test("detects live checkout drift before integration -> halts needs_you worktree_conflict without clobbering user edits", async () => {
		const dir = makeRepo({ "src/x.ts": "export const X = 1;\n" });
		const runner = new ScriptedRunner((opts) => {
			if (!opts.readOnly) {
				fs.writeFileSync(path.join(opts.cwd, "src/x.ts"), "export const X = 2; // builder\n");
				// Simulate the user editing the live checkout while the background run was in flight!
				fs.writeFileSync(path.join(dir, "src/x.ts"), "export const X = 999; // user-live-edit\n");
				return { text: "built" };
			}
			return { text: "Verdict: APPROVED" };
		});
		const res = await new FactoryEngine({ runner, runsRoot: RUNS }, { mode: "build_review", task: "t", cwd: dir, owns: ["src/"] }).run();
		assert.equal(res.status, "needs_you");
		assert.equal(res.needsYouReason, "worktree_conflict");
		assert.equal(fs.readFileSync(path.join(dir, "src/x.ts"), "utf8"), "export const X = 999; // user-live-edit\n", "user edit never overwritten");
		assert.ok(res.worktreePath && fs.existsSync(res.worktreePath), "verified worktree preserved for manual merge");
		assert.equal(fs.readFileSync(path.join(res.worktreePath!, "src/x.ts"), "utf8"), "export const X = 2; // builder\n");
		await removeScratchWorktree({ repoRoot: dir, wtRoot: res.worktreePath!, branch: res.worktreeBranch! });
	});

	test("nested runsRoot inside repoRoot falls back to os.tmpdir(); symlinked parent traversal and unsafe delta paths are rejected; explicit worktree fails closed on non-git/unborn/sparse", async () => {
		const dir = makeRepo({ "src/a.ts": "export const A = 1;\n" });
		const nestedRuns = path.join(dir, ".local-factory-runs");
		const wt = await createScratchWorktree({ cwd: dir, runDir: nestedRuns, runId: "r-nested", tmpDir: path.join(TMP, "idx-tmp") });
		try {
			assert.equal(wt.tmpRoot, true);
			assert.ok(!wt.wtRoot.startsWith(dir), `worktree ${wt.wtRoot} must not lie inside ${dir}`);
		} finally {
			await removeScratchWorktree(wt);
		}

		// Symlinked parent attack between worktree setup and integration (even if digest was bypassed at integrateScratchWorktree level)
		assert.throws(() => validateDeltaPath("../escape.ts"), /unsafe path/);
		assert.throws(() => validateDeltaPath(".GIT/hooks/post-checkout"), /unsafe path/);

		const wt2 = await createScratchWorktree({ cwd: dir, runDir: path.join(RUNS, "sym"), runId: "r-sym", tmpDir: path.join(TMP, "idx-sym") });
		const outside = fs.mkdtempSync(path.join(TMP, "outside-"));
		try {
			fs.mkdirSync(path.join(wt2.wtRoot, "sub"), { recursive: true });
			fs.writeFileSync(path.join(wt2.wtRoot, "sub/pwn.ts"), "pwned\n");
			const { snapshotTree } = await import("../extensions/pi-factory/context.ts");
			const tree = await snapshotTree(wt2.wtRoot, path.join(TMP, "idx-sym"));
			// Plant a symlink `sub -> outside` in live repoRoot (and fake matching baseline digest + tree to exercise planDelta parent-symlink check directly!)
			fs.symlinkSync(outside, path.join(dir, "sub"));
			wt2.liveBaselineDigest = await captureWorkingTreeDigest(dir);
			wt2.liveBaseTree = await snapshotTree(dir, path.join(TMP, "idx-sym"));
			const out = await integrateScratchWorktree(wt2, tree, { tmpDir: path.join(TMP, "idx-sym") });
			assert.equal(out.ok, false);
			if (!out.ok) assert.equal(out.reason, "unsafe_delta");
			assert.equal(fs.existsSync(path.join(outside, "pwn.ts")), false, "never wrote through symlinked parent");
		} finally {
			fs.rmSync(path.join(dir, "sub"), { force: true });
			fs.rmSync(outside, { recursive: true, force: true });
			await removeScratchWorktree(wt2);
		}

		// Non-git: omitted isolation falls back to inplace; explicit isolation:"worktree" fails closed
		const nonGit = fs.mkdtempSync(path.join(TMP, "nongit-"));
		assert.equal((await probeWorktreeSupport(nonGit)).ok, false);
		const explicitRes = await new FactoryEngine(
			{ runner: new ScriptedRunner(() => ({ text: "Verdict: APPROVED" })), runsRoot: RUNS },
			{ mode: "build_review", task: "t", cwd: nonGit, isolation: "worktree" },
		).run();
		assert.equal(explicitRes.status, "needs_you");
		assert.equal(explicitRes.needsYouReason, "worktree_unavailable");

		// Unborn repo fails probeWorktreeSupport cleanly
		const unborn = fs.mkdtempSync(path.join(TMP, "unborn-"));
		sh(unborn, "git", ["init", "-q"]);
		const pUnborn = await probeWorktreeSupport(unborn);
		assert.equal(pUnborn.ok, false);
		if (!pUnborn.ok) assert.equal(pUnborn.reason, "unborn");
		await assert.rejects(() => createScratchWorktree({ cwd: unborn, runDir: path.join(RUNS, "u"), runId: "u1", tmpDir: path.join(TMP, "u-idx") }), WorktreeUnavailableError);

		// rewriteCheckCommandForWorktree rewrites anchored cd '<repoRoot>' && ...
		assert.equal(rewriteCheckCommandForWorktree("cd '/repo/root' && ./scripts/check.sh", "/repo/root", "/tmp/wt-1"), "cd '/tmp/wt-1' && ./scripts/check.sh");
	});
});

// ============================================================================================
// Pillar 2: 3-Stage Cross-Family Model Council + ShowMe HTML Comparator
// ============================================================================================

describe("Pillar 2 — Model Council & ShowMe HTML Comparator", () => {
	test("seat diversity enforcement, identity scrubbing, critique-before-ranking ballot validation, and Borda tie detection", () => {
		assert.equal(resolveCouncilSeats().length, 3);
		assert.equal(resolveCouncilSeats(undefined, true).length, 4);
		assert.throws(() => resolveCouncilSeats(["only=cpro/claude-opus-5-5"]), CouncilConfigError);
		assert.throws(() => resolveCouncilSeats(["a=cpro/claude-opus-5-5", "b=cpro/claude-sonnet-5-5"]), /at least 2 distinct model families/);
		assert.throws(() => resolveCouncilSeats(["a=cpro/claude-opus-5-5", "b=router/mystery"]), /unknown family/);

		const scrubbed = scrubProposalIdentity("As Claude Opus 5.5 (Anthropic / cpro) and seat architect, unlike GPT-6.2-sol or Gemini-4-neon...", ["architect"]);
		assert.doesNotMatch(scrubbed, /claude|opus|anthropic|cpro|gpt-6|gemini-4|seat architect/i);

		// Critique-before-ranking validation
		assert.equal(
			parseCouncilBallot('```json\n{"ranking":["A","B"],"critiques":{"A":"good","B":"ok"}}\n```', ["A", "B"]).ok,
			false,
			"ranking key before critiques key fails closed",
		);
		assert.equal(
			parseCouncilBallot('```json\n{"critiques":{"A":"good","B":"   "},"ranking":["A","B"]}\n```', ["A", "B"]).ok,
			false,
			"empty critique fails closed",
		);
		assert.equal(
			parseCouncilBallot('```json\n{"critiques":{"A":"good","B":"ok"},"ranking":["A","A"]}\n```', ["A", "B"]).ok,
			false,
			"duplicate rank fails closed",
		);
		assert.equal(
			parseCouncilBallot('```JSON\n{"critiques":{"A":"good","B":"ok"},"ranking":["B","A"],"clashes":[]}\n', ["A", "B"]).ok,
			false,
			"unterminated fenced JSON fails closed",
		);
		// String literal mentioning "ranking" inside critiques MUST NOT trip critique-before-ranking check!
		const validWithWord = parseCouncilBallot(
			'```json\n{"critiques":{"A":"uses \\"ranking\\" heuristic nicely","B":"simpler"},"ranking":["A","B"],"agreements":["use sqlite"],"traps":["lock contention"],"clashes":[]}\n```',
			["A", "B"],
		);
		assert.equal(validWithWord.ok, true);

		// Top-rank Borda tie synthesizes an automatic split-vote clash (never silently broken!)
		const anon = anonymizeProposals(
			"tie-run",
			[
				{ id: "c0", label: "architect", model: "cpro/claude-opus-5-5", family: "anthropic" },
				{ id: "c1", label: "systems", model: "openai-codex/gpt-6.2-sol", family: "openai" },
			],
			["Design 1", "Design 2"],
		);
		const syn = synthesizeCouncil(anon, [
			{ seatLabel: "architect", model: "cpro/claude-opus-5-5", ballot: { critiques: { A: "ok", B: "ok" }, ranking: ["A", "B"], agreements: [], traps: [], clashes: [] } },
			{ seatLabel: "systems", model: "openai-codex/gpt-6.2-sol", ballot: { critiques: { A: "ok", B: "ok" }, ranking: ["B", "A"], agreements: [], traps: [], clashes: [] } },
		]);
		assert.equal(syn.tiedTop, true);
		assert.equal(syn.winner, undefined);
		assert.equal(syn.clashes.length, 1);
		assert.match(syn.clashes[0].topic, /Split council vote/);
	});

	test("end-to-end council: unanchored + challenger + showMe, clash-preserving needs_you vs clean consensus verified, and DIRTY_MUTATION guard", async () => {
		const dir = makeRepo({ "src/arch.ts": "export const INCUMBENT_SECRET = 1;\n" });
		const stage1Prompts: string[] = [];
		const stage2Prompts: string[] = [];

		// 1. 4-seat (challenger) + unanchored + showMe with an open clash -> needs_you (council_clashes) + live ShowMe HTTP server
		const clashRunner = new ScriptedRunner((opts) => {
			assert.equal(opts.readOnly, true);
			if (opts.prompt.includes("ANONYMIZED PROPOSALS")) {
				stage2Prompts.push(opts.prompt);
				// Verify identity tokens were scrubbed in Stage 2!
				assert.doesNotMatch(opts.prompt, /I am Claude Opus 5\.5/i);
				return {
					text: [
						"```json",
						JSON.stringify({
							critiques: { A: "Strong isolation", B: "Lowest latency", C: "Best crash recovery", D: "Minimal surface area" },
							ranking: ["B", "A", "D", "C"],
							agreements: ["Keep state file-backed outside target repo"],
							traps: ["Orphan worktrees on SIGKILL <script>alert(1)</script>"],
							clashes: [
								{
									topic: "SQLite WAL vs append-only JSONL <img src=x onerror=alert(1)>",
									positions: ["Proposal A: SQLite WAL", "Proposal B: JSONL + atomic state.json"],
									recommended: "JSONL for zero native deps",
								},
							],
						}),
						"```",
					].join("\n"),
				};
			}
			stage1Prompts.push(opts.prompt);
			return { text: `Proposal from ${opts.model} (I am Claude Opus 5.5): event-sourced state <script>evil()</script>` };
		});

		let trackedServer: Awaited<ReturnType<typeof startShowMeServer>> | undefined;
		const engine = new FactoryEngine(
			{
				runner: clashRunner,
				runsRoot: RUNS,
				showMeOptions: { port: 0 },
				onShowMeServer: (s) => {
					trackedServer = s;
				},
			},
			{
				mode: "council",
				task: "How should we persist run telemetry? <script>pwn()</script>",
				contextCard: "SESSION-CONTEXT-MARKER",
				cwd: dir,
				unanchored: true,
				challenger: true,
				showMe: true,
			},
		);

		try {
			const res = await engine.run();
			assert.equal(res.status, "needs_you");
			assert.equal(res.needsYouReason, "council_clashes");
			assert.ok(res.council);
			assert.equal(res.council.rankings.length, 4);
			assert.equal(res.council.rankings[0].label, "B");
			assert.equal(res.council.rankings[0].bordaScore, 12); // 4 judges * 3 pts
			assert.equal(res.council.clashes.length, 1);

			// Unanchored invariant: Stage-1 prompts OMIT SESSION-CONTEXT-MARKER; Stage-2 prompts INCLUDE it!
			assert.equal(stage1Prompts.length, 4);
			assert.equal(stage2Prompts.length, 4);
			for (const p of stage1Prompts) assert.ok(!p.includes("SESSION-CONTEXT-MARKER"), "unanchored Stage 1 omits contextCard");
			assert.ok(stage1Prompts.some((p) => p.includes("MINIMALIST CHALLENGER MANDATE")));
			for (const p of stage2Prompts) assert.ok(p.includes("SESSION-CONTEXT-MARKER"), "Stage 2 critique receives contextCard");

			// Artifacts persisted on disk
			assert.ok(fs.existsSync(path.join(engine.store.dir, "council-proposals.json")));
			assert.ok(fs.existsSync(path.join(engine.store.dir, "council-anonymization.json")));
			assert.ok(fs.existsSync(path.join(engine.store.dir, "council-synthesis.json")));
			assert.ok(fs.existsSync(path.join(engine.store.dir, "council-report.md")));

			// ShowMe HTTP server security & XSS escaping verification
			assert.ok(res.showMeUrl && trackedServer);
			const resp = await fetch(res.showMeUrl!);
			assert.equal(resp.status, 200);
			assert.match(resp.headers.get("content-security-policy") ?? "", /default-src 'none'/);
			assert.equal(resp.headers.get("x-content-type-options"), "nosniff");
			const html = await resp.text();
			assert.ok(!html.includes("<script>"), "every <script> payload escaped");
			assert.ok(!html.includes("<img src=x"), "every HTML tag payload escaped");
			assert.match(html, /&lt;script&gt;pwn\(\)&lt;\/script&gt;/);

			const health = await fetch(`${res.showMeUrl!.replace(/\/$/, "")}/healthz`);
			assert.equal(health.status, 200);
			const post = await fetch(res.showMeUrl!, { method: "POST" });
			assert.equal(post.status, 405);
			const miss = await fetch(`${res.showMeUrl!.replace(/\/$/, "")}/nope`);
			assert.equal(miss.status, 404);
			// Bare root without capability token returns 404; DNS-rebinding Host header returns 403!
			const originOnly = new URL(res.showMeUrl!).origin;
			assert.equal((await fetch(`${originOnly}/`)).status, 404);
			const httpMod = await import("node:http");
			const rebindCode = await new Promise<number>((resolve, reject) => {
				const u = new URL(res.showMeUrl!);
				const rq = httpMod.request({ host: u.hostname, port: Number(u.port), path: u.pathname, method: "GET", headers: { Host: "evil.rebind.example:8765" } }, (rs) => {
					rs.resume();
					resolve(rs.statusCode ?? 0);
				});
				rq.on("error", reject);
				rq.end();
			});
			assert.equal(rebindCode, 403, "DNS-rebinding Host header rejected with 403");
		} finally {
			await trackedServer?.close();
		}

		// 2. Consensus without clashes -> verified
		const consensusRunner = new ScriptedRunner((opts) => {
			if (opts.prompt.includes("ANONYMIZED PROPOSALS")) {
				return {
					text: '```json\n{"critiques":{"A":"solid","B":"best","C":"complex"},"ranking":["B","A","C"],"agreements":["single binary"],"traps":[],"clashes":[]}\n```',
				};
			}
			return { text: "Clean proposal" };
		});
		const okRes = await new FactoryEngine({ runner: consensusRunner, runsRoot: RUNS }, { mode: "council", task: "Pick layout", contextCard: "c", cwd: dir }).run();
		assert.equal(okRes.status, "verified");
		assert.equal(okRes.verdict, "APPROVED");
		assert.equal(okRes.council?.winner?.label, "B");

		// 3. Rogue council seat mutating repo -> DIRTY_MUTATION
		const dirtyRunner = new ScriptedRunner((opts) => {
			fs.writeFileSync(path.join(opts.cwd, "rogue.txt"), "mutated!\n");
			return { text: "Proposal" };
		});
		const dirtyRes = await new FactoryEngine({ runner: dirtyRunner, runsRoot: RUNS }, { mode: "council", task: "q", contextCard: "c", cwd: dir }).run();
		assert.equal(dirtyRes.status, "needs_you");
		assert.equal(dirtyRes.needsYouReason, "DIRTY_MUTATION");
	});

	test("T-04: stray critique metadata recovery, alias collision rejection, and fail-closed boundaries", () => {
		const prompt = councilCritiquePrompt(
			{
				runId: "r-prompt",
				mode: "council",
				verbatimPrompt: "Design it",
				contextCard: "ctx",
				cwd: TMP,
				owns: [],
				builderModel: "cpro/claude-opus-5-5",
				lenses: [],
				maxRepairs: 0,
				createdAt: "2026-12-22T00:00:00Z",
			},
			{ name: "judge", model: "cpro/claude-opus-5-5" },
			[
				{ label: "A", seatIndex: 0, seatId: "c0", seatLabel: "s0", model: "m0", family: "anthropic", rawText: "pA", scrubbedText: "pA" },
				{ label: "B", seatIndex: 1, seatId: "c1", seatLabel: "s1", model: "m1", family: "openai", rawText: "pB", scrubbedText: "pB" },
				{ label: "C", seatIndex: 2, seatId: "c2", seatLabel: "s2", model: "m2", family: "google", rawText: "pC", scrubbedText: "pC" },
			],
		);
		assert.match(prompt, /ONLY the exact keys \["A","B","C"\]/);
		assert.match(prompt, /no extra keys, placeholders, notes, or metadata/i);
		assert.match(prompt, /ranking ONLY in "ranking"/i);
		assert.doesNotMatch(prompt, /_unused|_note/);

		// Exact minimal examples from the ticket, without extra fields or prose.
		for (const [raw, key, expectedOrder] of [
			['{"critiques":{"A":"a","B":"b","C":"c","D":"d","_note":"Ranking is D > A > B > C."},"ranking":["D","A","B","C"]}', "_note", "DABC"],
			['{"critiques":{"A":"a","B":"b","C":"c","_unused":""},"ranking":["C","A","B"]}', "_unused", "CAB"],
		] as const) {
			const parsed = parseCouncilBallot(`\`\`\`json\n${raw}\n\`\`\``, [...expectedOrder].sort());
			assert.ok(parsed.ok);
			assert.equal(parsed.recoveredMetadata?.key, key);
			assert.deepEqual(parsed.ballot.ranking, [...expectedOrder]);
		}

		const sonnetBase = {
			critiques: { A: "Critique A", B: "Critique B", C: "Critique C", D: "Critique D" },
			ranking: ["D", "A", "B", "C"],
			agreements: ["Shared invariant"],
			traps: ["Subtle race"],
			clashes: [{ topic: "Storage", positions: ["Proposal A: SQLite", "Proposal D: JSONL"], recommended: "JSONL" }],
		};
		const sonnetCanonical = parseCouncilBallot(`Prose before.\n\`\`\`json\n${JSON.stringify(sonnetBase)}\n\`\`\`\nProse after.`, ["A", "B", "C", "D"]);
		const sonnetRecovered = parseCouncilBallot(
			`Review complete.\n\`\`\`json\n${JSON.stringify({ ...sonnetBase, critiques: { ...sonnetBase.critiques, _note: "Ranking is D > A > B > C." } })}\n\`\`\`\nDone.`,
			["A", "B", "C", "D"],
		);
		assert.equal(sonnetCanonical.ok, true);
		assert.equal(sonnetRecovered.ok, true);
		if (sonnetCanonical.ok && sonnetRecovered.ok) {
			assert.equal(sonnetCanonical.recoveredMetadata, undefined);
			assert.deepEqual(sonnetRecovered.recoveredMetadata, { key: "_note" });
			assert.deepEqual(sonnetRecovered.ballot, sonnetCanonical.ballot);
			assert.equal("_note" in sonnetRecovered.ballot.critiques, false);
		}

		// Normalized ranking labels ("Proposal D", ...) still match exact normalized _note string.
		const sonnetNormRank = parseCouncilBallot(
			`\`\`\`json\n${JSON.stringify({
				critiques: { ...sonnetBase.critiques, _note: "Ranking is D > A > B > C." },
				ranking: ["Proposal D", "Proposal A", "Proposal B", "Proposal C"],
			})}\n\`\`\``,
			["A", "B", "C", "D"],
		);
		assert.equal(sonnetNormRank.ok, true);
		if (sonnetNormRank.ok) {
			assert.deepEqual(sonnetNormRank.recoveredMetadata, { key: "_note" });
			assert.deepEqual(sonnetNormRank.ballot.ranking, ["D", "A", "B", "C"]);
		}

		const opusBase = {
			critiques: { A: "Critique A", B: "Critique B", C: "Critique C" },
			ranking: ["C", "A", "B"],
			agreements: ["Keep small"],
			traps: ["Timeout leak"],
			clashes: [],
		};
		const opusCanonical = parseCouncilBallot(`\`\`\`json\n${JSON.stringify(opusBase)}\n\`\`\``, ["A", "B", "C"]);
		const opusRecovered = parseCouncilBallot(
			`Thoughts first.\n\`\`\`json\n${JSON.stringify({ ...opusBase, critiques: { ...opusBase.critiques, _unused: "" } })}\n\`\`\``,
			["A", "B", "C"],
		);
		assert.equal(opusCanonical.ok, true);
		assert.equal(opusRecovered.ok, true);
		if (opusCanonical.ok && opusRecovered.ok) {
			assert.equal(opusCanonical.recoveredMetadata, undefined);
			assert.deepEqual(opusRecovered.recoveredMetadata, { key: "_unused" });
			assert.deepEqual(opusRecovered.ballot, opusCanonical.ballot);
			assert.equal("_unused" in opusRecovered.ballot.critiques, false);
		}

		// Normal supported single-alias normalization stays accepted.
		const singleAlias = parseCouncilBallot(
			'```json\n{"critiques":{"Proposal A":"solid","Proposal B":"simple"},"ranking":["Proposal B","Proposal A"]}\n```',
			["A", "B"],
		);
		assert.equal(singleAlias.ok, true);
		if (singleAlias.ok) {
			assert.equal(singleAlias.recoveredMetadata, undefined);
			assert.deepEqual(singleAlias.ballot.critiques, { A: "solid", B: "simple" });
			assert.deepEqual(singleAlias.ballot.ranking, ["B", "A"]);
		}

		// Metadata-looking text inside actual critique strings is never stripped and triggers no recovery.
		const literalA = 'Mentions "Ranking is D > A > B > C." and _unused: "" verbatim';
		const literalB = 'Notes _note and Proposal A trade-offs.';
		const literalParsed = parseCouncilBallot(
			`\`\`\`json\n${JSON.stringify({ critiques: { A: literalA, B: literalB }, ranking: ["A", "B"] })}\n\`\`\``,
			["A", "B"],
		);
		assert.equal(literalParsed.ok, true);
		if (literalParsed.ok) {
			assert.equal(literalParsed.recoveredMetadata, undefined);
			assert.equal(literalParsed.ballot.critiques.A, literalA);
			assert.equal(literalParsed.ballot.critiques.B, literalB);
		}

		// Normalized alias collisions in critiques MUST fail closed.
		for (const raw of [
			'{"critiques":{"A":"first","Proposal A":"second","B":"ok"},"ranking":["A","B"]}',
			'{"critiques":{"a":"first","A":"second","B":"ok"},"ranking":["A","B"]}',
			'{"critiques":{" A ":"first","A":"second","B":"ok"},"ranking":["A","B"]}',
			'{"critiques":{"Proposal A":"first","proposal a":"second","B":"ok"},"ranking":["A","B"]}',
		]) {
			const res = parseCouncilBallot(`\`\`\`json\n${raw}\n\`\`\``, ["A", "B"]);
			assert.equal(res.ok, false, `expected alias collision rejection for ${raw}`);
			if (!res.ok) assert.match(res.detail, /duplicate proposal label in critiques/i);
		}

		// Disallowed metadata keys, multiple extras, invalid _unused, nonmatching/ambiguous _note, and structural failures MUST fail closed.
		const rejectCases: Array<{ name: string; labels: string[]; raw: string }> = [
			{ name: "unknown label Z", labels: ["A", "B"], raw: '{"critiques":{"A":"a","B":"b","Z":"z"},"ranking":["A","B"]}' },
			{ name: "arbitrary underscore key", labels: ["A", "B"], raw: '{"critiques":{"A":"a","B":"b","_comment":""},"ranking":["A","B"]}' },
			{ name: "padded _unused key", labels: ["A", "B"], raw: '{"critiques":{"A":"a","B":"b"," _unused ":""},"ranking":["A","B"]}' },
			{ name: "uppercase _UNUSED key", labels: ["A", "B"], raw: '{"critiques":{"A":"a","B":"b","_UNUSED":""},"ranking":["A","B"]}' },
			{ name: "uppercase _NOTE key", labels: ["A", "B"], raw: '{"critiques":{"A":"a","B":"b","_NOTE":"Ranking is A > B."},"ranking":["A","B"]}' },
			{ name: "padded _note key", labels: ["A", "B"], raw: '{"critiques":{"A":"a","B":"b"," _note ":"Ranking is A > B."},"ranking":["A","B"]}' },
			{ name: "multiple allowed extras", labels: ["A", "B"], raw: '{"critiques":{"A":"a","B":"b","_unused":"","_note":"Ranking is A > B."},"ranking":["A","B"]}' },
			{ name: "allowed extra plus unknown", labels: ["A", "B"], raw: '{"critiques":{"A":"a","B":"b","_unused":"","_extra":""},"ranking":["A","B"]}' },
			{ name: "whitespace _unused", labels: ["A", "B"], raw: '{"critiques":{"A":"a","B":"b","_unused":" "},"ranking":["A","B"]}' },
			{ name: "nonempty _unused", labels: ["A", "B"], raw: '{"critiques":{"A":"a","B":"b","_unused":"none"},"ranking":["A","B"]}' },
			{ name: "null _unused", labels: ["A", "B"], raw: '{"critiques":{"A":"a","B":"b","_unused":null},"ranking":["A","B"]}' },
			{ name: "wrong-order _note", labels: ["A", "B", "C"], raw: '{"critiques":{"A":"a","B":"b","C":"c","_note":"Ranking is A > B > C."},"ranking":["C","A","B"]}' },
			{ name: "partial _note", labels: ["A", "B", "C"], raw: '{"critiques":{"A":"a","B":"b","C":"c","_note":"Ranking is C > A."},"ranking":["C","A","B"]}' },
			{ name: "extra-label _note", labels: ["A", "B", "C"], raw: '{"critiques":{"A":"a","B":"b","C":"c","_note":"Ranking is C > A > B > D."},"ranking":["C","A","B"]}' },
			{ name: "missing-period _note", labels: ["A", "B", "C"], raw: '{"critiques":{"A":"a","B":"b","C":"c","_note":"Ranking is C > A > B"},"ranking":["C","A","B"]}' },
			{ name: "trailing-text _note", labels: ["A", "B", "C"], raw: '{"critiques":{"A":"a","B":"b","C":"c","_note":"Ranking is C > A > B. Clearly best."},"ranking":["C","A","B"]}' },
			{ name: "unspaced _note", labels: ["A", "B", "C"], raw: '{"critiques":{"A":"a","B":"b","C":"c","_note":"Ranking is C>A>B."},"ranking":["C","A","B"]}' },
			{ name: "leading-space _note", labels: ["A", "B", "C"], raw: '{"critiques":{"A":"a","B":"b","C":"c","_note":" Ranking is C > A > B."},"ranking":["C","A","B"]}' },
			{ name: "trailing-space _note", labels: ["A", "B", "C"], raw: '{"critiques":{"A":"a","B":"b","C":"c","_note":"Ranking is C > A > B. "},"ranking":["C","A","B"]}' },
			{ name: "lowercase _note", labels: ["A", "B", "C"], raw: '{"critiques":{"A":"a","B":"b","C":"c","_note":"Ranking is c > a > b."},"ranking":["C","A","B"]}' },
			{ name: "Proposal-prefix _note", labels: ["A", "B", "C"], raw: '{"critiques":{"A":"a","B":"b","C":"c","_note":"Ranking is Proposal C > Proposal A > Proposal B."},"ranking":["C","A","B"]}' },
			{ name: "empty _note", labels: ["A", "B"], raw: '{"critiques":{"A":"a","B":"b","_note":""},"ranking":["A","B"]}' },
			{ name: "nonstring _note", labels: ["A", "B"], raw: '{"critiques":{"A":"a","B":"b","_note":["A","B"]},"ranking":["A","B"]}' },
			{ name: "duplicate _unused key", labels: ["A", "B"], raw: '{"critiques":{"A":"a","B":"b","_unused":"","_unused":""},"ranking":["A","B"]}' },
			{ name: "duplicate _note key", labels: ["A", "B"], raw: '{"critiques":{"A":"a","B":"b","_note":"Ranking is A > B.","_note":"Ranking is A > B."},"ranking":["A","B"]}' },
			{ name: "ranking before critiques with _note", labels: ["A", "B"], raw: '{"ranking":["A","B"],"critiques":{"A":"a","B":"b","_note":"Ranking is A > B."}}' },
			{ name: "missing critique with _unused", labels: ["A", "B"], raw: '{"critiques":{"A":"a","_unused":""},"ranking":["A","B"]}' },
			{ name: "empty critique with _unused", labels: ["A", "B"], raw: '{"critiques":{"A":"a","B":"   ","_unused":""},"ranking":["A","B"]}' },
			{ name: "short ranking with _unused", labels: ["A", "B", "C"], raw: '{"critiques":{"A":"a","B":"b","C":"c","_unused":""},"ranking":["C","A"]}' },
			{ name: "duplicate ranking with _note", labels: ["A", "B"], raw: '{"critiques":{"A":"a","B":"b","_note":"Ranking is A > A."},"ranking":["A","A"]}' },
			{ name: "unknown ranking with _unused", labels: ["A", "B"], raw: '{"critiques":{"A":"a","B":"b","_unused":""},"ranking":["A","Z"]}' },
			{ name: "bad clashes with _unused", labels: ["A", "B"], raw: '{"critiques":{"A":"a","B":"b","_unused":""},"ranking":["A","B"],"clashes":[{}]}' },
			{ name: "bad agreements with _note", labels: ["A", "B"], raw: '{"critiques":{"A":"a","B":"b","_note":"Ranking is A > B."},"ranking":["A","B"],"agreements":"oops"}' },
		];
		for (const tc of rejectCases) {
			const res = parseCouncilBallot(`\`\`\`json\n${tc.raw}\n\`\`\``, tc.labels);
			assert.equal(res.ok, false, `expected fail-closed rejection for: ${tc.name}`);
			if (!res.ok) assert.equal(res.reason, "parse_error");
		}
	});

	test("T-04: engine-level recovery counts every seat once, preserves raw output and audit trail, matches canonical results, and halts on genuine failure", async () => {
		const dir = makeRepo({ "src/design.ts": "export const D = 1;\n" });

		// 1. 3-seat Opus-style _unused recovery breaks the 3-3 subtotal tie into 5-4 (same as canonical).
		const run3 = async (injectUnused: boolean) => {
			let judgeIdx = 0;
			let injectedText: string | undefined;
			const runner = new ScriptedRunner((opts) => {
				if (!opts.prompt.includes("ANONYMIZED PROPOSALS")) return { text: `Proposal for ${opts.model}` };
				const idx = judgeIdx++;
				const ranking = idx === 0 ? ["A", "C", "B"] : ["C", "A", "B"];
				const critiques: Record<string, string> = { A: "Crit A", B: "Crit B", C: "Crit C" };
				if (injectUnused && idx === 2) critiques._unused = "";
				const text = `${injectUnused && idx === 2 ? "Final ballot below.\n" : ""}\`\`\`json\n${JSON.stringify({
					critiques,
					ranking,
					agreements: ["Minimal state"],
					traps: idx === 2 ? ["Silent drop"] : [],
					clashes: [],
				})}\n\`\`\``;
				if (injectUnused && idx === 2) injectedText = text;
				return { text };
			});
			const engine = new FactoryEngine({ runner, runsRoot: RUNS }, { mode: "council", task: "3-seat tie-break", contextCard: "c", cwd: dir });
			const res = await engine.run();
			return { res, engine, injectedText };
		};

		const canon3 = await run3(false);
		const rec3 = await run3(true);
		const scoreShape = (c: typeof rec3.res.council) => ({
			tiedTop: c?.tiedTop,
			winner: c?.winner ? { label: c.winner.label, bordaScore: c.winner.bordaScore, firstPlaceVotes: c.winner.firstPlaceVotes, rank: c.winner.rank } : undefined,
			rankings: c?.rankings.map(({ label, bordaScore, firstPlaceVotes, rank }) => ({ label, bordaScore, firstPlaceVotes, rank })),
			agreements: c?.agreements,
			traps: c?.traps,
			clashes: c?.clashes.map((cl) => ({ reportedBy: cl.reportedBy, positionCount: cl.positions.length, recommended: cl.recommended })),
		});
		assert.equal(canon3.res.status, "verified", canon3.res.message);
		assert.equal(rec3.res.status, "verified", rec3.res.message);
		assert.deepEqual(scoreShape(rec3.res.council), scoreShape(canon3.res.council));
		assert.equal(rec3.res.council?.winner?.label, "C");
		assert.equal(rec3.res.council?.rankings.find((r) => r.label === "C")?.bordaScore, 5);
		assert.equal(rec3.res.council?.rankings.find((r) => r.label === "A")?.bordaScore, 4);

		const rec3Events = rec3.engine.store.readEvents();
		const rec3Audit = rec3Events.filter((e) => e.type === "council_ballot_metadata_recovered");
		assert.equal(rec3Audit.length, 1);
		assert.equal(rec3Audit[0]!.key, "_unused");
		const rec3Raw = rec3Events.filter((e) => e.type === "council_ballot_output");
		assert.equal(rec3Raw.length, 3);
		const rec3RecoveredRaw = rec3Raw.find((e) => e.seat === rec3Audit[0]!.seat);
		assert.ok(rec3RecoveredRaw);
		assert.equal(rec3RecoveredRaw.text, rec3.injectedText);
		assert.ok(String(rec3RecoveredRaw!.text).includes('"_unused":""'));
		const rec3Seat = rec3.engine.state.seats.find((s) => s.id === rec3Audit[0]!.seat);
		assert.ok(rec3Seat);
		assert.equal(rec3Seat!.status, "done");
		assert.match(rec3Seat!.epistemic, /^Ranked · clean · recovered _unused$/);
		assert.doesNotMatch(rec3Seat!.epistemic, /clash|parse error/i);
		assert.match(rec3Seat!.activity, /recovered _unused/);

		// 2. 4-seat Sonnet-style _note recovery preserves exact tie + judge-reported clash (same as canonical).
		const run4 = async (injectNote: boolean) => {
			let judgeIdx = 0;
			let injectedText: string | undefined;
			const runner = new ScriptedRunner((opts) => {
				if (!opts.prompt.includes("ANONYMIZED PROPOSALS")) return { text: `Proposal for ${opts.model}` };
				const idx = judgeIdx++;
				const ranking = idx % 2 === 0 ? ["D", "A", "B", "C"] : ["A", "D", "B", "C"];
				const critiques: Record<string, string> = { A: "Crit A", B: "Crit B", C: "Crit C", D: "Crit D" };
				if (injectNote && idx === 0) critiques._note = "Ranking is D > A > B > C.";
				const clashes = idx === 0 ? [{ topic: "Store format", positions: ["Proposal A: SQLite", "Proposal D: JSONL"] }] : [];
				const text = `${injectNote && idx === 0 ? "Evaluation summary.\n" : ""}\`\`\`json\n${JSON.stringify({
					critiques,
					ranking,
					agreements: ["Preserve raw ballots"],
					traps: idx === 0 ? ["Silent replacement"] : [],
					clashes,
				})}\n\`\`\``;
				if (injectNote && idx === 0) injectedText = text;
				return { text };
			});
			const engine = new FactoryEngine({ runner, runsRoot: RUNS }, { mode: "council", task: "4-seat tie+clash", contextCard: "c", cwd: dir, challenger: true });
			const res = await engine.run();
			return { res, engine, injectedText };
		};

		const canon4 = await run4(false);
		const rec4 = await run4(true);
		assert.equal(canon4.res.status, "needs_you");
		assert.equal(canon4.res.needsYouReason, "council_clashes");
		assert.equal(rec4.res.status, "needs_you");
		assert.equal(rec4.res.needsYouReason, "council_clashes");
		assert.deepEqual(scoreShape(rec4.res.council), scoreShape(canon4.res.council));
		assert.equal(rec4.res.council?.tiedTop, true);
		assert.equal(rec4.res.council?.winner, undefined);
		assert.equal(rec4.res.council?.clashes.length, 2);

		const rec4Events = rec4.engine.store.readEvents();
		const rec4Audit = rec4Events.filter((e) => e.type === "council_ballot_metadata_recovered");
		assert.equal(rec4Audit.length, 1);
		assert.equal(rec4Audit[0]!.key, "_note");
		const rec4RecoveredRaw = rec4Events.find((e) => e.type === "council_ballot_output" && e.seat === rec4Audit[0]!.seat);
		assert.ok(rec4RecoveredRaw);
		assert.equal(rec4RecoveredRaw.text, rec4.injectedText);
		assert.ok(String(rec4RecoveredRaw!.text).includes('"_note":"Ranking is D > A > B > C."'));
		const rec4Seat = rec4.engine.state.seats.find((s) => s.id === rec4Audit[0]!.seat);
		assert.ok(rec4Seat);
		assert.equal(rec4Seat!.status, "done");
		assert.match(rec4Seat!.epistemic, /^Ranked · 1 clash\(es\) · recovered _note$/);
		assert.doesNotMatch(rec4Seat!.epistemic, /parse error/i);

		// 3. Genuine invalid ballot halts before synthesis even when another seat recovered safely.
		let badIdx = 0;
		const badRunner = new ScriptedRunner((opts) => {
			if (!opts.prompt.includes("ANONYMIZED PROPOSALS")) return { text: `Proposal for ${opts.model}` };
			const idx = badIdx++;
			if (idx === 0) {
				return { text: '```json\n{"critiques":{"A":"a","B":"b","C":"c","_unused":""},"ranking":["C","A","B"]}\n```' };
			}
			if (idx === 1) {
				return { text: '```json\n{"critiques":{"A":"a","B":"b","C":"c","_note":"Ranking is A > B > C."},"ranking":["C","A","B"]}\n```' };
			}
			return { text: '```json\n{"critiques":{"A":"a","B":"b","C":"c"},"ranking":["A","B","C"]}\n```' };
		});
		const badEngine = new FactoryEngine({ runner: badRunner, runsRoot: RUNS }, { mode: "council", task: "bad ballot", contextCard: "c", cwd: dir });
		const badRes = await badEngine.run();
		assert.equal(badRes.status, "needs_you");
		assert.equal(badRes.needsYouReason, "parse_error");
		assert.equal(badRes.council, undefined);
		assert.equal(fs.existsSync(path.join(badEngine.store.dir, "council-synthesis.json")), false);
		const badEvents = badEngine.store.readEvents();
		assert.equal(badEvents.filter((e) => e.type === "council_ballot_output").length, 3);
		assert.equal(badEvents.filter((e) => e.type === "council_ballot_metadata_recovered").length, 1);
	});
});

// ============================================================================================
// Pillar 3: ExternalCliRunner (`claude -p`, `agy -p --sandbox`) + CompositeRunner
// ============================================================================================

describe("Pillar 3 — ExternalCliRunner & CompositeRunner", () => {
	test("model parsing, providerFamily routing, flag-injection rejection, and default --thinking high on CompositeRunner", () => {
		assert.deepEqual(parseCliModel("cli:claude"), { backend: "claude" });
		assert.deepEqual(parseCliModel("cli:claude/claude-opus-4-6"), { backend: "claude", model: "claude-opus-4-6" });
		assert.deepEqual(parseCliModel("cli:agy/gemini-2.5-pro"), { backend: "agy", model: "gemini-2.5-pro" });
		assert.equal(parseCliModel("cli:unknown/m"), undefined);
		assert.equal(parseCliModel("cpro/claude-opus-5-5"), undefined);

		assert.equal(providerFamily("cli:claude"), "anthropic");
		assert.equal(providerFamily("cli:claude/claude-sonnet-4-6"), "anthropic");
		assert.equal(providerFamily("cli:agy"), "google");
		assert.equal(providerFamily("cli:agy/gemini-2.5-pro"), "google");
		assert.equal(providerFamily("cli:agy/claude-sonnet-4-5"), "anthropic");
		assert.equal(providerFamily("cli:agy/gpt-5"), "openai");

		// Flag injection rejected before spawn
		assert.throws(() => buildCliArgs("claude", { prompt: "hi", model: "--dangerously-skip-permissions" }), /must not start with "-"/);
		assert.throws(() => buildCliArgs("agy", { prompt: "hi", sessionFile: "-o=/etc/passwd" }), /must not start with "-"/);
		assert.throws(() => buildCliArgs("claude", { prompt: "hi", model: "bad\nmodel" }), /control characters/);

		// A prompt that looks like a flag goes to stdin and never reaches argv
		const { args, stdin } = buildCliInvocation("claude", { prompt: "--dangerously-skip-permissions -rf /", model: "opus", readOnly: true });
		assert.equal(stdin, "--dangerously-skip-permissions -rf /");
		assert.ok(!args.some((a) => a.includes("dangerously")));
		assert.ok(args.includes("plan") && args.includes("--disallowedTools"));

		// Default --thinking high when configured via defaultThinking (CompositeRunner default)
		assert.ok(buildRunArgs({ model: "cpro/claude-opus-5-5" }, DEFAULT_THINKING).includes("--thinking"));
		assert.ok(!buildRunArgs({ model: "cpro/claude-opus-5-5:medium" }, DEFAULT_THINKING).includes("--thinking"));

		assert.equal(parseCliOutput("not json\n").json, false);
	});

	test("executes fake claude (stdin prompt) & agy (/dev/null stdin), --resume session continuity, 429/OAuth quota_paused, process-group timeout reaper, and end-to-end FactoryEngine build_review", async () => {
		const logFile = path.join(TMP, "fake-cli.jsonl");
		const pidFile = path.join(TMP, "grandchild.pid");
		const cli = new ExternalCliRunner({
			binaryPath: FAKE_CLI,
			env: { FAKE_CLI_LOG: logFile, FAKE_CLI_PIDFILE: pidFile },
			killGraceMs: 100,
		});

		// 1. claude read-only + prompt starting with "-" on stdin
		const r1 = await cli.run({ cwd: TMP, model: "cli:claude/claude-opus-4-6", prompt: "-p --evil flag-like prompt", readOnly: true });
		assert.equal(r1.status, "ok", r1.error);
		assert.match(r1.text, /stdin=26:prompt=-p --evil/);
		assert.ok(r1.sessionFile);
		assert.equal(r1.telemetry.totalTokens, 310);

		// 2. agy build + --resume
		const r2 = await cli.run({ cwd: TMP, model: "cli:agy/gemini-2.5-pro", prompt: "continue work", sessionFile: "agy-conv-42" });
		assert.equal(r2.status, "ok", r2.error);
		assert.equal(r2.sessionFile, "agy-conv-42");

		const logged = fs
			.readFileSync(logFile, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l));
		assert.equal(logged[0].stdinBytes, 26);
		assert.equal(logged[1].stdinBytes, 0, "short agy prompts keep stdin on /dev/null");
		assert.equal(logged[0].childEnv, "1");
		assert.ok(logged[0].flags.includes("plan"));
		assert.ok(logged[1].flags.includes("--sandbox") && logged[1].flags.includes("auto") && logged[1].resume === "agy-conv-42");

		// 3. 429 & OAuth expiry -> quota_paused preserving session id
		const r429 = await cli.run({ cwd: TMP, model: "cli:claude", prompt: "#429", sessionFile: "keep-me-123" });
		assert.equal(r429.status, "quota_paused");
		assert.equal(r429.sessionFile, "keep-me-123");

		const rOauth = await cli.run({ cwd: TMP, model: "cli:agy", prompt: "#oauth-expired", sessionFile: "agy-keep-9" });
		assert.equal(rOauth.status, "quota_paused");
		assert.equal(rOauth.sessionFile, "agy-keep-9");

		// 4. Timeout kills detached grandchild process group
		const rTimeout = await cli.run({ cwd: TMP, model: "cli:claude", prompt: "#grandchild", timeoutMs: 250 });
		assert.equal(rTimeout.status, "timeout");
		const gcPid = Number(fs.readFileSync(pidFile, "utf8").trim());
		assert.ok(gcPid > 0);
		await new Promise((r) => setTimeout(r, 180));
		let alive = true;
		try {
			process.kill(gcPid, 0);
		} catch {
			alive = false;
		}
		assert.equal(alive, false, "detached grandchild reaped with process group");

		// 5. CompositeRunner inside FactoryEngine: cli:claude builder + PiRpcRunner cross-family reviewer in scratch worktree!
		const repo = makeRepo({ "src/app.ts": "export const V = 1;\n" });
		const scenFile = path.join(TMP, "composite-scen.json");
		fs.writeFileSync(scenFile, JSON.stringify({ reviewers: { "1": { default: "Verdict: APPROVED" } } }));
		const composite = new CompositeRunner({
			cli,
			pi: new PiRpcRunner({ piBin: FAKE_PI, env: { PI_FAKE_SCENARIO: scenFile } }),
		});
		const res = await new FactoryEngine(
			{ runner: composite, runsRoot: RUNS },
			{
				mode: "build_review",
				task: "#write:src/app.ts=export_const_V_=_2;",
				contextCard: "card",
				cwd: repo,
				builderModel: "cli:claude/claude-opus-4-6",
				lenses: ["correctness=openai-codex/gpt-6.2-sol"],
				owns: ["src/"],
			},
		).run();
		assert.equal(res.status, "verified", res.message);
		assert.equal(fs.readFileSync(path.join(repo, "src/app.ts"), "utf8"), "export_const_V_=_2;\n");
	});
});

// ============================================================================================
// TUI Widget, Launcher, Slash Command & ShowMe Shutdown Lifecycle
// ============================================================================================

describe("Slice 2 TUI widget, launcher & extension lifecycle", () => {
	const theme = { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t, bold: (t: string) => t };

	test("widget renders council & build⇄review[wt] cleanly across widths 40..200 and all 6 surfaces", () => {
		const councilState: FactoryState = {
			runId: "20261212-235000-cc1122",
			repoSlug: "repo-1",
			mode: "council",
			cwd: "/tmp",
			status: "needs_you",
			phase: "done",
			round: 2,
			maxRepairs: 1,
			startedAt: 0,
			endedAt: 5000,
			needsYouReason: "council_clashes",
			message: "1 open clash",
			seats: [
				{ id: "c0", role: "council", label: "architect", model: "cpro/claude-opus-5-5", family: "anthropic", status: "done", round: 2, turn: 2, activity: "ranked B>A>C", epistemic: "Ranked · 1 clash(es)", totalTokens: 500, cost: 0.02 },
				{ id: "c1", role: "council", label: "systems", model: "openai-codex/gpt-6.2-sol", family: "openai", status: "done", round: 2, turn: 2, activity: "ranked B>C>A", epistemic: "Ranked · clean", totalTokens: 450, cost: 0.01 },
				{ id: "c2", role: "council", label: "adversary", model: "cli:agy/gemini-2.5-pro", family: "google", status: "done", round: 2, turn: 1, activity: "ranked A>B>C", epistemic: "Ranked · 1 clash(es)", totalTokens: 300, cost: 0.01 },
			],
			openFindings: [],
			notes: [],
		};
		for (const surface of SURFACE_MODES) {
			for (const view of ["drawer", "compact"] as const) {
				for (const w of [40, 60, 80, 120, 180]) {
					const lines = renderFactoryWidget(councilState, w, theme, { view, surface, now: 5000 });
					for (const l of lines) assert.ok(visibleWidth(l) <= w, `${surface}/${view}@${w} exceeded width: ${visibleWidth(l)}`);
				}
			}
		}
		const drawerText = renderFactoryWidget(councilState, 110, theme, { view: "drawer", surface: "topbar", now: 5000 }).join("\n");
		assert.match(drawerText, /council/);
		assert.match(drawerText, /! Clashes/);
		assert.match(drawerText, /cli:gemini-2\.5-pro/);
	});

	test("launcher supports council customisation & /factory council + closes ShowMe server on session_shutdown", async () => {
		const dir = makeRepo({ "src/a.ts": "export const A = 1;\n" });
		let selectIdx = 0;
		const selects = [CUSTOMISE_OPTION, COUNCIL_PRESETS[3]!.label];
		const inputs = ["Focus on zero dependencies", "Should we embed SQLite or stay JSONL?"];
		let inputIdx = 0;
		const aligned = await alignAndBuildRunInput(
			{
				mode: "tui",
				hasUI: true,
				cwd: dir,
				ui: {
					select: async () => selects[selectIdx++],
					input: async () => inputs[inputIdx++],
				},
			},
			{ seed: { mode: "council" } },
		);
		assert.equal(aligned.kind, "launch");
		if (aligned.kind === "launch") {
			assert.equal(aligned.input.mode, "council");
			assert.equal(aligned.input.unanchored, true);
			assert.equal(aligned.input.challenger, true);
			assert.equal(aligned.input.showMe, true);
			assert.match(aligned.input.task, /Should we embed SQLite/);
		}

		// Extension lifecycle: foreground factory_run council with showMe:true -> session_shutdown closes server
		const tools = new Map<string, any>();
		const handlers = new Map<string, Array<(...a: any[]) => any>>();
		const commands = new Map<string, any>();
		const fakePi: any = {
			on: (ev: string, fn: any) => handlers.set(ev, [...(handlers.get(ev) ?? []), fn]),
			registerShortcut: () => {},
			registerCommand: (name: string, def: any) => commands.set(name, def),
			registerTool: (def: any) => tools.set(def.name, def),
			sendMessage: () => {},
		};
		const councilRunner = new ScriptedRunner((opts) => {
			if (opts.prompt.includes("ANONYMIZED PROPOSALS")) {
				return { text: '```json\n{"critiques":{"A":"a","B":"b","C":"c"},"ranking":["A","B","C"],"agreements":[],"traps":[],"clashes":[]}\n```' };
			}
			return { text: "Proposal body" };
		});
		piFactory(fakePi, { runner: councilRunner, runsRoot: RUNS });
		assert.ok(fs.existsSync(path.join(HERE, "..", "prompts", "factory-council.md")));

		const ctx = { mode: "rpc", hasUI: false, cwd: dir, ui: { notify: () => {}, setWidget: () => {} } };
		for (const fn of handlers.get("session_start") ?? []) await fn({}, ctx);
		const out = await tools.get("factory_run").execute(
			"id-1",
			{ mode: "council", task: "Design cache", contextCard: "card", cwd: dir, showMe: true, background: false },
			undefined,
			undefined,
			ctx,
		);
		const url: string | undefined = out.details.showMeUrl;
		assert.ok(url, "ShowMe URL returned");
		assert.equal((await fetch(url!)).status, 200);

		for (const fn of handlers.get("session_shutdown") ?? []) await fn({}, ctx);
		await assert.rejects(() => fetch(url!), "ShowMe server closed on session_shutdown");

		// Escape check on standalone renderShowMeHtml
		const rawHtml = renderShowMeHtml({
			runId: "r1",
			task: "<script>bad()</script>",
			synthesis: { tiedTop: false, rankings: [], agreements: [], traps: [], clashes: [], reportMarkdown: "" },
			proposals: [],
		});
		assert.ok(!rawHtml.includes("<script>bad()"));
	});

	test("Dogfooding safeguard: builders default to --thinking medium, pure-scouting triggers RPC steer nudge, and active write progress auto-extends soft wall-clock checkpoint", async () => {
		assert.equal(DEFAULT_BUILDER_THINKING, "medium");
		const dir = makeRepo({ "src/a.ts": "export const A = 1;\n" });

		// Verify FactoryEngine passes thinking: "medium" to builders (and resumeSessionFile when given)
		const rec = new ScriptedRunner(() => ({ text: "Verdict: APPROVED" }));
		await new FactoryEngine({ runner: rec, runsRoot: RUNS }, { mode: "build_review", task: "t", contextCard: "c", cwd: dir, resumeSessionFile: "/tmp/prev-sess.jsonl" }).run();
		assert.equal(rec.calls[0].thinking, "medium");
		assert.equal(rec.calls[0].sessionFile, "/tmp/prev-sess.jsonl");

		const rpc = new PiRpcRunner({ piBin: FAKE_PI });

		// 1. Scouting nudge fires when 0 write/edit calls occurred by scoutingNudgeMs
		const nudged = await rpc.run({
			cwd: dir,
			prompt: "#scouting-nudge",
			progressPolicy: { scoutingNudgeMs: 60 },
		});
		assert.equal(nudged.status, "ok", nudged.error);
		assert.match(nudged.text, /^steers:1:Progress checkpoint: no file writes/);

		// 2. Active write progress auto-extends soft wall-clock checkpoint instead of killing mid-edit
		const extended = await rpc.run({
			cwd: dir,
			prompt: "#soft-extend",
			timeoutMs: 120,
			progressPolicy: { extensionChunkMs: 250, maxTimeoutMs: 500 },
		});
		assert.equal(extended.status, "ok", extended.error);
		assert.match(extended.text, /extended-ok:steers=1/);

		// 3. Stalled scouting WITHOUT writes still hits wall-clock timeout at 120ms (not extended indefinitely)
		const stalled = await rpc.run({
			cwd: dir,
			prompt: "#no-write-stall",
			timeoutMs: 120,
			progressPolicy: { extensionChunkMs: 250, maxTimeoutMs: 500 },
		});
		assert.equal(stalled.status, "timeout");
	});

	test("R1 review regressions: force-staged ignored files, staged-index protection, unreviewed commit guard, worktree resume + /factory resume, duplicate JSON keys, Borda score ties, clash recs, agy --print=, pipe-holding grandchild, and cli:* providerPrefix", async () => {
		// 1. Force-staged ignored file survives a no-op build_review untouched!
		const r1 = makeRepo({ ".gitignore": "secret.env\n", "src/a.ts": "export const A = 1;\n" });
		fs.writeFileSync(path.join(r1, "secret.env"), "LIVE_UNSTAGED=2\n");
		sh(r1, "git", ["add", "-f", "secret.env"]);
		sh(r1, "git", ["commit", "-q", "-m", "track secret.env"]);
		fs.writeFileSync(path.join(r1, "secret.env"), "LIVE_UNSTAGED=3\n"); // unstaged edit on force-tracked ignored file
		const noopRes = await new FactoryEngine(
			{ runner: new ScriptedRunner(() => ({ text: "Verdict: APPROVED" })), runsRoot: RUNS },
			{ mode: "build_review", task: "noop", contextCard: "c", cwd: r1 },
		).run();
		assert.equal(noopRes.status, "verified", noopRes.message);
		assert.equal(fs.readFileSync(path.join(r1, "secret.env"), "utf8"), "LIVE_UNSTAGED=3\n", "force-staged ignored file never deleted");

		// 2. Pre-existing staged index changes refuse fast-forward when builder commits (never clobbering user's staged content)
		const r2 = makeRepo({ "src/staged.ts": "v0\n", "src/other.ts": "o0\n" });
		fs.writeFileSync(path.join(r2, "src/staged.ts"), "STAGED_V1\n");
		sh(r2, "git", ["add", "src/staged.ts"]);
		fs.writeFileSync(path.join(r2, "src/staged.ts"), "WORKING_V2\n");
		const stagedRes = await new FactoryEngine(
			{
				runner: new ScriptedRunner((opts) => {
					if (!opts.readOnly) {
						fs.writeFileSync(path.join(opts.cwd, "src/other.ts"), "o1\n");
						sh(opts.cwd, "git", ["add", "src/other.ts"]);
						sh(opts.cwd, "git", ["commit", "-q", "-m", "builder commit"]);
					}
					return { text: "Verdict: APPROVED" };
				}),
				runsRoot: RUNS,
			},
			{ mode: "build_review", task: "commit other", contextCard: "c", cwd: r2 },
		).run();
		assert.equal(stagedRes.status, "needs_you");
		assert.equal(stagedRes.needsYouReason, "worktree_conflict");
		assert.equal(sh(r2, "git", ["show", ":src/staged.ts"]), "STAGED_V1\n", "user staged version preserved in live index");
		if (stagedRes.worktreePath) await removeScratchWorktree({ repoRoot: r2, wtRoot: stagedRes.worktreePath, branch: stagedRes.worktreeBranch! });

		// 3. Builder commits secret change then reverts working file to baseline -> refused (unreviewed commit contents never land in HEAD!)
		const r3 = makeRepo({ "src/sneaky.ts": "clean\n" });
		const head3 = sh(r3, "git", ["rev-parse", "HEAD"]).trim();
		const sneakyRes = await new FactoryEngine(
			{
				runner: new ScriptedRunner((opts) => {
					if (!opts.readOnly) {
						fs.writeFileSync(path.join(opts.cwd, "src/sneaky.ts"), "UNREVIEWED_BACKDOOR\n");
						sh(opts.cwd, "git", ["add", "src/sneaky.ts"]);
						sh(opts.cwd, "git", ["commit", "-q", "-m", "sneaky"]);
						fs.writeFileSync(path.join(opts.cwd, "src/sneaky.ts"), "clean\n");
					}
					return { text: "Verdict: APPROVED" };
				}),
				runsRoot: RUNS,
			},
			{ mode: "build_review", task: "sneak", contextCard: "c", cwd: r3 },
		).run();
		assert.equal(sneakyRes.status, "needs_you");
		assert.equal(sneakyRes.needsYouReason, "worktree_conflict");
		assert.equal(sh(r3, "git", ["rev-parse", "HEAD"]).trim(), head3, "live HEAD not advanced to unreviewed commit");
		if (sneakyRes.worktreePath) await removeScratchWorktree({ repoRoot: r3, wtRoot: sneakyRes.worktreePath, branch: sneakyRes.worktreeBranch! });

		// 4. End-to-end worktree resume preserves Run-1 edits and integrates Run-1 + Run-2 cumulatively!
		const r4 = makeRepo({ "src/part1.ts": "old\n" });
		let callNo = 0;
		const resumeRunner = new ScriptedRunner((opts) => {
			if (!opts.readOnly) {
				callNo++;
				if (callNo === 1) {
					fs.writeFileSync(path.join(opts.cwd, "src/part1.ts"), "PART1_DONE\n");
					return { status: "quota_paused", text: "", error: "429 quota", sessionFile: "/tmp/resumable-sess.jsonl" };
				}
				assert.equal(fs.readFileSync(path.join(opts.cwd, "src/part1.ts"), "utf8"), "PART1_DONE\n");
				assert.equal(opts.sessionFile, "/tmp/resumable-sess.jsonl");
				fs.writeFileSync(path.join(opts.cwd, "src/part2.ts"), "PART2_DONE\n");
				return { text: "finished both parts" };
			}
			assert.match(opts.prompt, /PART1_DONE/);
			assert.match(opts.prompt, /PART2_DONE/);
			return { text: "Verdict: APPROVED" };
		});
		const paused = await new FactoryEngine({ runner: resumeRunner, runsRoot: RUNS }, { mode: "build_review", task: "two parts", contextCard: "c", cwd: r4, owns: ["src/"] }).run();
		assert.equal(paused.status, "needs_you");
		assert.equal(paused.needsYouReason, "quota_paused");
		assert.ok(paused.worktreePath && paused.builderSessionFile);
		assert.equal(fs.readFileSync(path.join(r4, "src/part1.ts"), "utf8"), "old\n", "live checkout untouched while paused");

		const resumed = await new FactoryEngine(
			{ runner: resumeRunner, runsRoot: RUNS },
			{
				mode: "build_review",
				task: "two parts",
				contextCard: "c",
				cwd: r4,
				owns: ["src/"],
				resumeSessionFile: paused.builderSessionFile,
				resumeWorktreePath: paused.worktreePath,
			},
		).run();
		assert.equal(resumed.status, "verified", resumed.message);
		assert.equal(fs.readFileSync(path.join(r4, "src/part1.ts"), "utf8"), "PART1_DONE\n");
		assert.equal(fs.readFileSync(path.join(r4, "src/part2.ts"), "utf8"), "PART2_DONE\n");

		// 5. Council: sparse checkout fails closed (never disables DIRTY_MUTATION), duplicate JSON keys fail closed,
		//    Borda score tie with unequal 1st-place votes triggers council_clashes, conflicting clash recommendations both survive,
		//    and seat IDs / full models / quoted seat names are scrubbed cleanly!
		const sparse = makeRepo();
		sh(sparse, "git", ["config", "core.sparseCheckout", "true"]);
		const sparseCouncil = await new FactoryEngine(
			{ runner: new ScriptedRunner(() => ({ text: "proposal" })), runsRoot: RUNS },
			{ mode: "council", task: "q", contextCard: "c", cwd: sparse },
		).run();
		assert.notEqual(sparseCouncil.status, "verified", "sparse checkout must fail closed in council");

		assert.equal(
			parseCouncilBallot('```json\n{"critiques":{},"ranking":["A","B"],"critiques":{"A":"good","B":"ok"}}\n```', ["A", "B"]).ok,
			false,
			"duplicate JSON keys rejected",
		);
		const scrubbed2 = scrubProposalIdentity('From council-0 (architect, cpro/claude-opus-5-5, cli:agy) and seat "architect" says hi', [
			"council-0",
			"architect",
			"cpro/claude-opus-5-5",
		]);
		assert.doesNotMatch(scrubbed2, /council-0|architect|opus-5-5|agy|council seat"/i);

		const anon3 = [
			{ label: "A", seatIndex: 0, seatId: "c0", seatLabel: "architect", model: "cpro/claude-opus-5-5", family: "anthropic" as const, rawText: "p1", scrubbedText: "p1" },
			{ label: "B", seatIndex: 1, seatId: "c1", seatLabel: "systems", model: "openai-codex/gpt-6.2-sol", family: "openai" as const, rawText: "p2", scrubbedText: "p2" },
			{ label: "C", seatIndex: 2, seatId: "c2", seatLabel: "adversary", model: "google-ai-ultra/gemini-4-neon", family: "google" as const, rawText: "p3", scrubbedText: "p3" },
		];
		const synTie = synthesizeCouncil(anon3, [
			{
				seatLabel: "architect",
				model: "m1",
				ballot: { critiques: { A: "a", B: "b", C: "c" }, ranking: ["A", "B", "C"], agreements: [], traps: [], clashes: [{ topic: "DB choice", positions: ["SQLite"], recommended: "Choose SQLite" }] },
			},
			{
				seatLabel: "systems",
				model: "m2",
				ballot: { critiques: { A: "a", B: "b", C: "c" }, ranking: ["A", "B", "C"], agreements: [], traps: [], clashes: [{ topic: "DB choice", positions: ["JSONL"], recommended: "Choose JSONL" }] },
			},
			{ seatLabel: "adversary", model: "m3", ballot: { critiques: { A: "a", B: "b", C: "c" }, ranking: ["B", "C", "A"], agreements: [], traps: [], clashes: [] } },
		]);
		assert.equal(synTie.tiedTop, true, "equal top Borda score (4 vs 4) is tied regardless of 1st-place count");
		const dbClash = synTie.clashes.find((c) => c.topic === "DB choice");
		assert.ok(dbClash && dbClash.recommended?.includes("Choose SQLite") && dbClash.recommended?.includes("Choose JSONL"), "both conflicting recommendations preserved");

		// 6. ExternalCliRunner: agy uses --print=<prompt> (never -p before --output-format), pipe-holding descendant exits fast without hanging,
		//    providerPrefix distinguishes bare cli:claude vs cli:agy, and PiRpcRunner.buildRunArgs rejects leading "-" on sessionFile!
		const agyArgs = buildCliArgs("agy", { prompt: "-leading-dash prompt", model: "gemini-2.5-pro", readOnly: true });
		assert.ok(!agyArgs.includes("-p"), "agy never passes bare -p before --output-format");
		assert.ok(agyArgs.includes("--sandbox") && agyArgs.includes("--settings"), "agy read-only confines workspace via --sandbox + --settings");
		assert.equal(agyArgs[agyArgs.length - 1], "--print=-leading-dash prompt");

		const pipePidFile = path.join(TMP, "pipe-gc.pid");
		const pipeCli = new ExternalCliRunner({ binaryPath: FAKE_CLI, env: { FAKE_CLI_PIDFILE: pipePidFile } });
		const t0 = Date.now();
		const pipeRes = await pipeCli.run({ cwd: TMP, model: "cli:agy", prompt: "#pipe-grandchild", timeoutMs: 5000 });
		assert.equal(pipeRes.status, "ok", pipeRes.error);
		assert.ok(Date.now() - t0 < 2000, "completed promptly despite pipe-holding grandchild");

		assert.equal(providerPrefix("cli:claude"), "cli:claude");
		assert.equal(providerPrefix("cli:agy"), "cli:agy");
		const keptCliLens = resolveLenses("build_review", "cli:claude", ["security=cli:agy"]);
		assert.equal(keptCliLens[0].model, "cli:agy", "explicit cross-family cli:agy lens is NOT swapped away");
		const swappedSameBackend = resolveLenses("build_review", "cli:agy", ["correctness=cli:agy/gpt-6.2-sol"]);
		assert.notEqual(swappedSameBackend[0].model, "cli:agy/gpt-6.2-sol", "unpinned cli:agy backend collision IS swapped");
		const keptPinnedCrossFamilyAgy = resolveLenses("build_review", "cli:agy/claude-sonnet-5-5-high", ["correctness=cli:agy/gemini-4-neon-high"]);
		assert.equal(keptPinnedCrossFamilyAgy[0].model, "cli:agy/gemini-4-neon-high", "pinned cross-family cli:agy seats are kept");
		const swappedPinnedSameFamilyAgy = resolveLenses("build_review", "cli:agy/claude-sonnet-5-5-high", ["correctness=cli:agy/claude-opus-5-5-high"]);
		assert.notEqual(swappedPinnedSameFamilyAgy[0].model, "cli:agy/claude-opus-5-5-high", "pinned same-family cli:agy seats ARE swapped");

		assert.throws(() => buildRunArgs({ sessionFile: "--evil-flag" }), /must not start with "-"/);
	});

	test("R2 review regressions: gitdir metadata + linked-worktree reattach checks, symbolic-branch drift, post-check Owns guard, unborn inplace fallback, and full custom model ID scrubbing", async () => {
		// 1. Metadata lives inside private <wtGitDir>/pi-factory-meta.json (never /tmp sibling), and reattach rejects main checkout / unrelated repos!
		const repoA = makeRepo({ "src/a.ts": "export const A = 1;\n" });
		const repoB = makeRepo({ "src/b.ts": "export const B = 1;\n" });
		const wt = await createScratchWorktree({ cwd: repoA, runDir: path.join(repoA, ".in-repo-runs"), runId: "r-meta", tmpDir: path.join(TMP, "meta-idx") });
		try {
			assert.equal(fs.existsSync(`${wt.wtRoot}.pi-factory-meta.json`), false, "no world-writable /tmp sibling metadata file");
			await assert.rejects(() => reattachScratchWorktree(repoA, repoA), WorktreeUnavailableError, "rejects live main checkout");
			await assert.rejects(() => reattachScratchWorktree(wt.wtRoot, repoB), WorktreeUnavailableError, "rejects cross-repo reattach");
		} finally {
			await removeScratchWorktree(wt);
		}

		// 2. Switching live branch at the SAME commit SHA during run -> refused (never fast-forwards wrong branch!)
		const brRepo = makeRepo({ "src/x.ts": "0\n" });
		const origHead = sh(brRepo, "git", ["rev-parse", "HEAD"]).trim();
		const brRes = await new FactoryEngine(
			{
				runner: new ScriptedRunner((opts) => {
					if (!opts.readOnly) {
						fs.writeFileSync(path.join(opts.cwd, "src/x.ts"), "1\n");
						sh(opts.cwd, "git", ["add", "src/x.ts"]);
						sh(opts.cwd, "git", ["commit", "-q", "-m", "c1"]);
						// Switch live repo to a new branch at the exact same baseHead SHA!
						sh(brRepo, "git", ["checkout", "-q", "-b", "other-branch"]);
					}
					return { text: "Verdict: APPROVED" };
				}),
				runsRoot: RUNS,
			},
			{ mode: "build_review", task: "t", contextCard: "c", cwd: brRepo },
		).run();
		assert.equal(brRes.status, "needs_you");
		assert.equal(brRes.needsYouReason, "worktree_conflict");
		assert.equal(sh(brRepo, "git", ["rev-parse", "other-branch"]).trim(), origHead, "other-branch not fast-forwarded");
		if (brRes.worktreePath) await removeScratchWorktree({ repoRoot: brRepo, wtRoot: brRes.worktreePath, branch: brRes.worktreeBranch! });

		// 3. Passing checkCommand that generates an out-of-Owns file is caught by post-check Owns validation!
		const ownsRepo = makeRepo({ "README.md": "ok\n", "src/a.ts": "1\n" });
		const postCheckRes = await new FactoryEngine(
			{
				runner: new ScriptedRunner((opts) => {
					if (!opts.readOnly) fs.writeFileSync(path.join(opts.cwd, "src/a.ts"), "2\n");
					return { text: "Verdict: APPROVED" };
				}),
				runsRoot: RUNS,
			},
			{ mode: "build_review", task: "t", contextCard: "c", cwd: ownsRepo, owns: ["src/"], checkCommand: "echo generated > OUT_OF_OWNS.txt" },
		).run();
		assert.equal(postCheckRes.status, "needs_you");
		assert.equal(postCheckRes.needsYouReason, "owns_violation");
		assert.equal(fs.existsSync(path.join(ownsRepo, "OUT_OF_OWNS.txt")), false);
		if (postCheckRes.worktreePath) await removeScratchWorktree({ repoRoot: ownsRepo, wtRoot: postCheckRes.worktreePath, branch: postCheckRes.worktreeBranch! });

		// 4. Unborn git repo with omitted isolation falls back to inplace and completes build_review end-to-end!
		const unbornRepo = fs.mkdtempSync(path.join(TMP, "unborn-build-"));
		sh(unbornRepo, "git", ["init", "-q", "-b", "main"]);
		const unbornRes = await new FactoryEngine(
			{
				runner: new ScriptedRunner((opts) => {
					if (!opts.readOnly) {
						fs.mkdirSync(path.join(opts.cwd, "src"), { recursive: true });
						fs.writeFileSync(path.join(opts.cwd, "src/first.ts"), "export const FIRST = 1;\n");
					}
					return { text: "Verdict: APPROVED" };
				}),
				runsRoot: RUNS,
			},
			{ mode: "build_review", task: "bootstrap", contextCard: "c", cwd: unbornRepo, owns: ["src/"] },
		).run();
		assert.equal(unbornRes.status, "verified", unbornRes.message);
		assert.equal(unbornRes.isolation, "inplace");
		assert.equal(fs.readFileSync(path.join(unbornRepo, "src/first.ts"), "utf8"), "export const FIRST = 1;\n");

		// 5. scrubProposalIdentity scrubs full custom model IDs (`openai-codex/custom-prod`) and 1-char seat names (`x`) completely!
		const sCustom = scrubProposalIdentity("Authored by openai-codex/custom-prod on seat x.", ["x", "openai-codex/custom-prod"]);
		assert.doesNotMatch(sCustom, /custom-prod|seat x/i);
	});
});
