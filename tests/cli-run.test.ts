import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

import { computeTaskSha256 } from "../extensions/pi-factory/cli/args.ts";
import {
	type AcquireLeaseRequest,
	type EngineLike,
	type ExecuteRunDeps,
	type RunLeaseHandle,
	buildPlanPreview,
	executeRunCommand,
	mapFactoryResultToExitCode,
	projectFactoryState,
	writeOutputFileAtomic,
} from "../extensions/pi-factory/cli/cmd-run.ts";
import {
	CliError,
	EXIT_CODE,
	type ParsedRunCommand,
	type ProgressProjection,
	type RunMode,
	type RunSpecV1,
} from "../extensions/pi-factory/cli/types.ts";
import type { FactoryEngineOptions, FactoryRunInput } from "../extensions/pi-factory/engine.ts";
import { SeatPlanError } from "../extensions/pi-factory/runners/planner.ts";
import type { FactoryResult, FactoryState, SeatState } from "../extensions/pi-factory/types.ts";

function makeTempDir(prefix: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeCmd(
	cwd: string,
	mode: RunMode,
	overrides: Partial<Omit<ParsedRunCommand, "spec">> & { spec?: Partial<RunSpecV1> } = {},
): ParsedRunCommand {
	const { spec: specOverrides, ...cmdOverrides } = overrides;
	const baseSpec: RunSpecV1 = {
		version: 1,
		mode,
		task: "Implement feature X",
		...specOverrides,
	};
	if (mode === "parallel_lanes" && !baseSpec.lanes) {
		baseSpec.lanes = [
			{ id: "lane-a", task: "Build A", owns: ["src/a.ts"] },
			{ id: "lane-b", task: "Build B", owns: ["src/b.ts"] },
		];
	}
	return {
		kind: "run",
		mode,
		cwd,
		format: "json",
		preview: false,
		liveIntervalMs: 5000,
		...cmdOverrides,
		spec: baseSpec,
	};
}

function makeFakeGitProbe(repoRoot: string): ExecuteRunDeps["probeWorktree"] {
	return async () => ({
		ok: true,
		repoRoot,
		baseHead: "0123456789abcdef0123456789abcdef01234567",
	});
}

function makeSampleSeat(overrides: Partial<SeatState> = {}): SeatState {
	return {
		id: "builder",
		role: "builder",
		label: "builder",
		model: "cpro/claude-opus-5-5",
		family: "anthropic",
		status: "working",
		round: 1,
		turn: 3,
		activity: "editing cmd-run.ts",
		toolName: "edit_file",
		totalTokens: 1234,
		cost: 0.042,
		epistemic: "observed",
		startedAt: 1_000_000,
		...overrides,
	};
}

function makeSampleState(overrides: Partial<FactoryState> = {}): FactoryState {
	return {
		runId: "20261216-120000-abc123",
		repoSlug: "pi-factory-test",
		mode: "build_review",
		cwd: "/tmp/repo",
		status: "running",
		phase: "build",
		round: 1,
		maxRepairs: 2,
		startedAt: 1_000_000,
		seats: [makeSampleSeat()],
		openFindings: [],
		notes: [],
		...overrides,
	};
}

function makeResult(overrides: Partial<FactoryResult> = {}): FactoryResult {
	return {
		runId: "20261216-120000-abc123",
		status: "verified",
		rounds: 1,
		openFindings: [],
		notes: [],
		summary: "All checks passed.",
		...overrides,
	};
}

async function expectCliErrorAsync(
	fn: () => Promise<unknown>,
	exitCode: number,
	code?: string,
): Promise<CliError> {
	let caught: unknown;
	try {
		await fn();
	} catch (err) {
		caught = err;
	}
	assert.ok(caught instanceof CliError, `Expected CliError, got ${String(caught)}`);
	assert.equal(
		caught.exitCode,
		exitCode,
		`Expected exitCode ${exitCode}, got ${caught.exitCode} (${caught.code}: ${caught.message})`,
	);
	if (code !== undefined) {
		assert.equal(caught.code, code, `Expected code ${code}, got ${caught.code}: ${caught.message}`);
	}
	return caught;
}

describe("E7-05: isolation & static import invariants", () => {
	test("cli/cmd-run.ts has zero host SDK/typebox imports and zero sibling Wave 1 imports", () => {
		const src = fs.readFileSync(
			path.resolve(process.cwd(), "extensions/pi-factory/cli/cmd-run.ts"),
			"utf8",
		);
		assert.doesNotMatch(src, /(?:from|import|require)\s*\(?["']@earendil-works\/pi-/);
		assert.doesNotMatch(src, /(?:from|import|require)\s*\(?["']typebox["']/);
		assert.doesNotMatch(
			src,
			/(?:from|import|require)\s*\(?["']\.\/(?:ascii|lease|inspect|cmd-ops|cmd-tracker)\.ts["']/,
		);
	});
});

describe("E7-05: recursion guard", () => {
	test("PI_FACTORY_DEPTH=1 refuses both live execution and --preview with EXIT_CODE.REFUSED", async () => {
		const dir = makeTempDir("pi-factory-e705-depth-");
		try {
			const liveCmd = makeCmd(dir, "council", { preview: false });
			const previewCmd = makeCmd(dir, "council", { preview: true });
			const deps: ExecuteRunDeps = {
				env: { ...process.env, PI_FACTORY_DEPTH: "1" },
				quotaReports: [],
			};
			await expectCliErrorAsync(() => executeRunCommand(liveCmd, deps), EXIT_CODE.REFUSED, "RECURSION_GUARD");
			await expectCliErrorAsync(() => executeRunCommand(previewCmd, deps), EXIT_CODE.REFUSED, "RECURSION_GUARD");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("E7-05: non-git capability matrix", () => {
	test("council --preview succeeds in a non-git temp dir", async () => {
		const dir = makeTempDir("pi-factory-e705-nongit-");
		try {
			const cmd = makeCmd(dir, "council", { preview: true });
			const out = await executeRunCommand(cmd, {
				env: {},
				config: {},
				catalog: { version: 1, syncedAt: "2026-12-16T00:00:00Z", models: [] },
				quotaReports: [],
			});
			assert.equal(out.ok, true);
			assert.equal(out.exitCode, EXIT_CODE.OK);
			assert.ok(out.preview);
			assert.equal(out.preview.isGit, false);
			assert.equal(out.preview.mode, "council");
			assert.ok(out.preview.seats.length >= 2);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("build_review, review_only, and parallel_lanes refuse in a non-git temp dir with EXIT_CODE.REFUSED", async () => {
		const dir = makeTempDir("pi-factory-e705-nongit-refuse-");
		try {
			const deps: ExecuteRunDeps = {
				env: {},
				config: {},
				catalog: { version: 1, syncedAt: "2026-12-16T00:00:00Z", models: [] },
				quotaReports: [],
			};
			for (const mode of ["build_review", "review_only", "parallel_lanes"] as const) {
				const cmd = makeCmd(dir, mode, { preview: true });
				await expectCliErrorAsync(
					() => executeRunCommand(cmd, deps),
					EXIT_CODE.REFUSED,
					"GIT_REQUIRED",
				);
			}
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("E7-05: --preview purity, Pattern 6 preservation, and planHash determinism", () => {
	test("--preview creates ZERO files/dirs under runsRoot and never calls lease or engine", async () => {
		const dir = makeTempDir("pi-factory-e705-preview-");
		const runsRoot = path.join(dir, "runs-root-must-not-exist");
		try {
			let leaseCalled = false;
			let engineCalled = false;
			const verbatimTask = "  Preserve leading/trailing whitespace\n\nand newlines!  \n";
			const verbatimCard = "\n  Context card verbatim\n  ";

			const cmd = makeCmd(dir, "build_review", {
				preview: true,
				spec: {
					task: verbatimTask,
					contextCard: verbatimCard,
					owns: ["extensions/pi-factory/cli/cmd-run.ts"],
					checkCommand: "./scripts/check.sh",
				},
			});

			const deps: ExecuteRunDeps = {
				env: {},
				config: {},
				catalog: { version: 1, syncedAt: "2026-12-16T00:00:00Z", models: [] },
				quotaReports: [],
				runsRoot,
				probeWorktree: makeFakeGitProbe(dir),
				acquireLease: () => {
					leaseCalled = true;
					return { release: () => {} };
				},
				createEngine: () => {
					engineCalled = true;
					return { run: async () => makeResult(), abort: () => {} };
				},
			};

			const built = await buildPlanPreview(cmd, deps);
			assert.equal(built.plannedInput.task, verbatimTask);
			assert.equal(built.plannedInput.contextCard, verbatimCard);
			assert.equal(built.preview.taskSha256, computeTaskSha256(verbatimTask));

			const out = await executeRunCommand(cmd, deps);
			assert.equal(out.ok, true);
			assert.equal(out.exitCode, EXIT_CODE.OK);
			assert.equal(out.planHash, built.preview.planHash);
			assert.equal(fs.existsSync(runsRoot), false, "runsRoot must not be created during --preview");
			assert.equal(leaseCalled, false, "lease must not be acquired during --preview");
			assert.equal(engineCalled, false, "engine must not be instantiated during --preview");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("planHash is stable across identical inputs and changes when task, seats, or owns change", async () => {
		const dir = makeTempDir("pi-factory-e705-hash-");
		try {
			const baseDeps: ExecuteRunDeps = {
				env: {},
				config: {},
				catalog: { version: 1, syncedAt: "2026-12-16T00:00:00Z", models: [] },
				quotaReports: [],
				probeWorktree: makeFakeGitProbe(dir),
			};

			const cmd1 = makeCmd(dir, "build_review", {
				preview: true,
				spec: { task: "Task A", owns: ["src/a.ts"] },
			});
			const cmd1Again = makeCmd(dir, "build_review", {
				preview: true,
				spec: { task: "Task A", owns: ["src/a.ts"] },
			});
			const cmdDiffTask = makeCmd(dir, "build_review", {
				preview: true,
				spec: { task: "Task B", owns: ["src/a.ts"] },
			});
			const cmdDiffOwns = makeCmd(dir, "build_review", {
				preview: true,
				spec: { task: "Task A", owns: ["src/b.ts"] },
			});
			const cmdDiffSeats = makeCmd(dir, "build_review", {
				preview: true,
				spec: { task: "Task A", owns: ["src/a.ts"], lenses: ["correctness", "security"] },
			});

			const p1 = (await buildPlanPreview(cmd1, baseDeps)).preview;
			const p1Again = (await buildPlanPreview(cmd1Again, baseDeps)).preview;
			const pTask = (await buildPlanPreview(cmdDiffTask, baseDeps)).preview;
			const pOwns = (await buildPlanPreview(cmdDiffOwns, baseDeps)).preview;
			const pSeats = (await buildPlanPreview(cmdDiffSeats, baseDeps)).preview;

			assert.equal(p1.planHash, p1Again.planHash);
			assert.notEqual(p1.planHash, pTask.planHash);
			assert.notEqual(p1.planHash, pOwns.planHash);
			assert.notEqual(p1.planHash, pSeats.planHash);

			const lanes1 = makeCmd(dir, "parallel_lanes", {
				preview: true,
				spec: {
					task: "Run lanes",
					lanes: [
						{ id: "a", task: "Do A", owns: ["src/a.ts"], checkCommand: "npm test" },
						{ id: "b", task: "Do B", owns: ["src/b.ts"] },
					],
				},
			});
			const lanes2 = makeCmd(dir, "parallel_lanes", {
				preview: true,
				spec: {
					task: "Run lanes",
					lanes: [
						{ id: "a", task: "Do A v2", owns: ["src/a.ts"], checkCommand: "npm test" },
						{ id: "b", task: "Do B", owns: ["src/b.ts"] },
					],
				},
			});
			const pl1 = (await buildPlanPreview(lanes1, baseDeps)).preview;
			const pl2 = (await buildPlanPreview(lanes2, baseDeps)).preview;
			assert.equal(pl1.lanes?.length, 2);
			assert.equal(pl1.lanes?.[0]?.id, "a");
			assert.equal(pl1.lanes?.[0]?.checkCommand, "npm test");
			assert.notEqual(pl1.planHash, pl2.planHash);

			// Subdirectory binding: two commands targeting different subdirectories of the same repo
			// must produce distinct planHash values and fail closed under --expect-plan.
			const subA = path.join(dir, "pkg-a");
			const subB = path.join(dir, "pkg-b");
			fs.mkdirSync(subA, { recursive: true });
			fs.mkdirSync(subB, { recursive: true });
			const previewA = (await buildPlanPreview(makeCmd(subA, "build_review", { preview: true }), baseDeps)).preview;
			const previewB = (await buildPlanPreview(makeCmd(subB, "build_review", { preview: true }), baseDeps)).preview;
			assert.notEqual(previewA.planHash, previewB.planHash);

			let leaseCalledOnSubdirMismatch = false;
			let engineCalledOnSubdirMismatch = false;
			await expectCliErrorAsync(
				() =>
					executeRunCommand(
						makeCmd(subB, "build_review", { preview: false, expectPlan: previewA.planHash }),
						{
							...baseDeps,
							installSignals: false,
							acquireLease: () => {
								leaseCalledOnSubdirMismatch = true;
								return { release: () => {} };
							},
							createEngine: () => {
								engineCalledOnSubdirMismatch = true;
								return { run: async () => makeResult(), abort: () => {} };
							},
						},
					),
				EXIT_CODE.NEEDS_YOU,
				"PLAN_CHANGED",
			);
			assert.equal(leaseCalledOnSubdirMismatch, false);
			assert.equal(engineCalledOnSubdirMismatch, false);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("E7-05: --expect-plan enforcement", () => {
	test("matching --expect-plan proceeds to engine; mismatched fails closed with PLAN_CHANGED without lease/engine", async () => {
		const dir = makeTempDir("pi-factory-e705-expect-");
		try {
			const baseDeps: ExecuteRunDeps = {
				env: {},
				config: {},
				catalog: { version: 1, syncedAt: "2026-12-16T00:00:00Z", models: [] },
				quotaReports: [],
				probeWorktree: makeFakeGitProbe(dir),
				installSignals: false,
			};

			const previewCmd = makeCmd(dir, "build_review", { preview: true });
			const { preview } = await buildPlanPreview(previewCmd, baseDeps);

			let leaseCalled = false;
			let engineCalled = false;
			const mismatchedCmd = makeCmd(dir, "build_review", {
				preview: false,
				expectPlan: "0".repeat(64),
			});
			await expectCliErrorAsync(
				() =>
					executeRunCommand(mismatchedCmd, {
						...baseDeps,
						acquireLease: () => {
							leaseCalled = true;
							return { release: () => {} };
						},
						createEngine: () => {
							engineCalled = true;
							return { run: async () => makeResult(), abort: () => {} };
						},
					}),
				EXIT_CODE.NEEDS_YOU,
				"PLAN_CHANGED",
			);
			assert.equal(leaseCalled, false);
			assert.equal(engineCalled, false);

			const matchingCmd = makeCmd(dir, "build_review", {
				preview: false,
				expectPlan: preview.planHash.toUpperCase(),
			});
			const out = await executeRunCommand(matchingCmd, {
				...baseDeps,
				acquireLease: () => {
					leaseCalled = true;
					return { release: () => {} };
				},
				createEngine: () => {
					engineCalled = true;
					return { run: async () => makeResult(), abort: () => {} };
				},
			});
			assert.equal(out.ok, true);
			assert.equal(out.exitCode, EXIT_CODE.OK);
			assert.equal(leaseCalled, true);
			assert.equal(engineCalled, true);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("E7-05: SeatPlanError -> EXIT_CODE.QUOTA_BLOCKED", () => {
	test("maps SeatPlanError to CliError(QUOTA_BLOCKED) in live mode and blocked preview (exit 4) in --preview", async () => {
		const dir = makeTempDir("pi-factory-e705-seatplan-");
		try {
			const failingPlanner: ExecuteRunDeps["planSeatsFn"] = async () => {
				throw new SeatPlanError("All candidate models exhausted quota.");
			};
			const deps: ExecuteRunDeps = {
				env: {},
				config: {},
				catalog: { version: 1, syncedAt: "2026-12-16T00:00:00Z", models: [] },
				quotaReports: [],
				probeWorktree: makeFakeGitProbe(dir),
				planSeatsFn: failingPlanner,
				installSignals: false,
			};

			const liveCmd = makeCmd(dir, "build_review", { preview: false });
			await expectCliErrorAsync(
				() => executeRunCommand(liveCmd, deps),
				EXIT_CODE.QUOTA_BLOCKED,
				"SEAT_PLAN_BLOCKED",
			);

			const previewCmd = makeCmd(dir, "build_review", { preview: true });
			const previewOut = await executeRunCommand(previewCmd, deps);
			assert.equal(previewOut.ok, false);
			assert.equal(previewOut.exitCode, EXIT_CODE.QUOTA_BLOCKED);
			assert.equal(previewOut.preview?.blocked, "All candidate models exhausted quota.");
			assert.equal(previewOut.message, "All candidate models exhausted quota.");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("E7-05: projectFactoryState & mapFactoryResultToExitCode", () => {
	test("projectFactoryState produces a deeply frozen snapshot with turn/toolName and isolated metrics", () => {
		const state = makeSampleState({
			laneStates: [
				{
					id: "lane-a",
					task: "Task A",
					owns: ["src/a.ts"],
					builderModel: "cpro/claude-opus-5-5",
					status: "running",
					phase: "build",
					round: 1,
					openFindings: [],
					notes: [],
				},
			],
		});

		const proj = projectFactoryState(state);
		assert.equal(Object.isFrozen(proj), true);
		assert.equal(Object.isFrozen(proj.seats), true);
		assert.equal(Object.isFrozen(proj.seats[0]), true);
		assert.equal(Object.isFrozen(proj.seats[0]?.metrics), true);
		assert.equal(Object.isFrozen(proj.metrics), true);
		assert.equal(Object.isFrozen(proj.lanes), true);
		assert.equal(Object.isFrozen(proj.lanes?.[0]), true);

		assert.equal(proj.seats[0]?.turn, 3);
		assert.equal(proj.seats[0]?.toolName, "edit_file");
		assert.equal(proj.seats[0]?.metrics?.tokens, 1234);
		assert.equal(proj.seats[0]?.metrics?.cost, 0.042);
		assert.equal(proj.metrics?.tokens, 1234);
		assert.equal(proj.metrics?.cost, 0.042);

		// Mutate original state & seat to verify zero shared mutable references.
		state.phase = "done";
		state.seats[0]!.turn = 99;
		state.seats[0]!.toolName = "bash";
		state.seats[0]!.totalTokens = 99999;
		assert.equal(proj.phase, "build");
		assert.equal(proj.seats[0]?.turn, 3);
		assert.equal(proj.seats[0]?.toolName, "edit_file");
		assert.equal(proj.seats[0]?.metrics?.tokens, 1234);
	});

	test("mapFactoryResultToExitCode maps all terminal statuses and signals accurately", () => {
		assert.equal(mapFactoryResultToExitCode(makeResult({ status: "verified" })), EXIT_CODE.OK);
		assert.equal(
			mapFactoryResultToExitCode(makeResult({ status: "needs_you", needsYouReason: "max_repairs" })),
			EXIT_CODE.NEEDS_YOU,
		);
		assert.equal(
			mapFactoryResultToExitCode(makeResult({ status: "needs_you", needsYouReason: "quota_paused" })),
			EXIT_CODE.QUOTA_BLOCKED,
		);
		assert.equal(mapFactoryResultToExitCode(makeResult({ status: "failed" })), EXIT_CODE.ERROR);
		assert.equal(mapFactoryResultToExitCode(makeResult({ status: "aborted" })), EXIT_CODE.ERROR);
		assert.equal(
			mapFactoryResultToExitCode(makeResult({ status: "aborted" }), "SIGINT"),
			EXIT_CODE.SIGINT,
		);
		assert.equal(
			mapFactoryResultToExitCode(makeResult({ status: "aborted" }), "SIGTERM"),
			EXIT_CODE.SIGTERM,
		);
	});
});

describe("E7-05: executeRunCommand lifecycle, lease, depth propagation, progress, signals, outputs", () => {
	test("acquires/updates/releases lease, propagates & restores PI_FACTORY_DEPTH, streams ProgressProjection, and extracts councilReportPath", async () => {
		const dir = makeTempDir("pi-factory-e705-exec-");
		const runDir = path.join(dir, "run-1");
		fs.mkdirSync(runDir, { recursive: true });
		const reportPath = path.join(runDir, "council-report.md");
		fs.writeFileSync(reportPath, "# Council Report\n", "utf8");

		const hadOriginalDepth = Object.prototype.hasOwnProperty.call(process.env, "PI_FACTORY_DEPTH");
		const originalDepth = process.env.PI_FACTORY_DEPTH;
		delete process.env.PI_FACTORY_DEPTH;

		try {
			const leaseEvents: string[] = [];
			const leaseUpdates: Array<{ runId?: string; activeWorktreePaths?: string[] }> = [];
			const receivedProgress: ProgressProjection[] = [];
			let observedDepthDuringRun: string | undefined;

			const cmd = makeCmd(dir, "council", { preview: false });
			const out = await executeRunCommand(cmd, {
				env: {},
				config: {},
				catalog: { version: 1, syncedAt: "2026-12-16T00:00:00Z", models: [] },
				quotaReports: [],
				installSignals: false,
				acquireLease: (req: AcquireLeaseRequest): RunLeaseHandle => {
					leaseEvents.push(`acquire:${req.mode}`);
					return {
						update: (patch) => {
							leaseUpdates.push(patch);
						},
						release: () => {
							leaseEvents.push("release");
						},
					};
				},
				onProgress: (proj) => {
					receivedProgress.push(proj);
				},
				createEngine: (opts: FactoryEngineOptions, _input: FactoryRunInput): EngineLike => ({
					abort: () => {},
					run: async () => {
						observedDepthDuringRun = process.env.PI_FACTORY_DEPTH;
						opts.onState?.(
							makeSampleState({
								mode: "council",
								worktreePath: "/tmp/wt-1",
							}),
						);
						return makeResult({
							runDir,
							status: "verified",
							openFindings: [
								{ severity: "P2", title: "Minor note", file: "a.ts", detail: "Detail", lens: "architect" },
							],
						});
					},
				}),
			});

			assert.equal(out.ok, true);
			assert.equal(out.exitCode, EXIT_CODE.OK);
			assert.equal(out.councilReportPath, reportPath);
			assert.equal(out.openFindings?.length, 1);
			assert.equal(out.openFindings?.[0]?.title, "Minor note");
			assert.equal(observedDepthDuringRun, "1");
			assert.equal(
				Object.prototype.hasOwnProperty.call(process.env, "PI_FACTORY_DEPTH"),
				false,
				"PI_FACTORY_DEPTH should be restored to unset after run",
			);
			assert.deepEqual(leaseEvents, ["acquire:council", "release"]);
			assert.equal(leaseUpdates.length, 1);
			assert.equal(leaseUpdates[0]?.runId, "20261216-120000-abc123");
			assert.deepEqual(leaseUpdates[0]?.activeWorktreePaths, ["/tmp/wt-1"]);
			assert.equal(receivedProgress.length, 1);
			assert.equal(Object.isFrozen(receivedProgress[0]), true);
			assert.equal(receivedProgress[0]?.seats[0]?.toolName, "edit_file");
		} finally {
			if (hadOriginalDepth && originalDepth !== undefined) {
				process.env.PI_FACTORY_DEPTH = originalDepth;
			} else {
				delete process.env.PI_FACTORY_DEPTH;
			}
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("SIGINT and SIGTERM invoke engine.abort() without calling process.exit() and clean up listeners", async () => {
		const dir = makeTempDir("pi-factory-e705-sig-");
		try {
			for (const sig of ["SIGINT", "SIGTERM"] as const) {
				const emitter = new EventEmitter();
				let abortCount = 0;
				let leaseReleased = false;

				const cmd = makeCmd(dir, "build_review", { preview: false });
				const out = await executeRunCommand(cmd, {
					env: {},
					config: {},
					catalog: { version: 1, syncedAt: "2026-12-16T00:00:00Z", models: [] },
					quotaReports: [],
					probeWorktree: makeFakeGitProbe(dir),
					signalTarget: emitter,
					acquireLease: () => ({
						release: () => {
							leaseReleased = true;
						},
					}),
					createEngine: (): EngineLike => {
						let resolveRun!: (r: FactoryResult) => void;
						const promise = new Promise<FactoryResult>((res) => {
							resolveRun = res;
						});
						return {
							abort: () => {
								abortCount++;
								resolveRun(makeResult({ status: "aborted", summary: "Aborted by signal" }));
							},
							run: async () => {
								queueMicrotask(() => emitter.emit(sig));
								return promise;
							},
						};
					},
				});

				assert.equal(abortCount, 1);
				assert.equal(out.ok, false);
				assert.equal(out.exitCode, sig === "SIGINT" ? EXIT_CODE.SIGINT : EXIT_CODE.SIGTERM);
				assert.equal(leaseReleased, true);
				assert.equal(emitter.listenerCount("SIGINT"), 0, "SIGINT listener must be removed");
				assert.equal(emitter.listenerCount("SIGTERM"), 0, "SIGTERM listener must be removed");
			}
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("releases lease and restores PI_FACTORY_DEPTH even if engine.run() throws", async () => {
		const dir = makeTempDir("pi-factory-e705-throw-");
		const hadOriginalDepth = Object.prototype.hasOwnProperty.call(process.env, "PI_FACTORY_DEPTH");
		const originalDepth = process.env.PI_FACTORY_DEPTH;
		process.env.PI_FACTORY_DEPTH = "0";

		try {
			let leaseReleased = false;
			const cmd = makeCmd(dir, "council", { preview: false });
			await assert.rejects(
				() =>
					executeRunCommand(cmd, {
						env: { PI_FACTORY_DEPTH: "0" },
						config: {},
						catalog: { version: 1, syncedAt: "2026-12-16T00:00:00Z", models: [] },
						quotaReports: [],
						installSignals: false,
						acquireLease: () => ({
							release: () => {
								leaseReleased = true;
							},
						}),
						createEngine: (): EngineLike => ({
							abort: () => {},
							run: async () => {
								assert.equal(process.env.PI_FACTORY_DEPTH, "1");
								throw new Error("boom");
							},
						}),
					}),
				/boom/,
			);
			assert.equal(leaseReleased, true);
			assert.equal(process.env.PI_FACTORY_DEPTH, "0");
		} finally {
			if (hadOriginalDepth && originalDepth !== undefined) {
				process.env.PI_FACTORY_DEPTH = originalDepth;
			} else {
				delete process.env.PI_FACTORY_DEPTH;
			}
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("maps needs_you, quota_paused, failed, worktree info, and laneSummaries through executeRunCommand", async () => {
		const dir = makeTempDir("pi-factory-e705-statuses-");
		try {
			const baseDeps: ExecuteRunDeps = {
				env: {},
				config: {},
				catalog: { version: 1, syncedAt: "2026-12-16T00:00:00Z", models: [] },
				quotaReports: [],
				probeWorktree: makeFakeGitProbe(dir),
				installSignals: false,
			};

			const cases: Array<{ res: FactoryResult; expectedExit: number; expectedOk: boolean }> = [
				{
					res: makeResult({
						status: "needs_you",
						needsYouReason: "max_repairs",
						worktreePath: "/tmp/wt-preserved",
						worktreeBranch: "pi-factory/run-1/main",
					}),
					expectedExit: EXIT_CODE.NEEDS_YOU,
					expectedOk: false,
				},
				{
					res: makeResult({ status: "needs_you", needsYouReason: "quota_paused" }),
					expectedExit: EXIT_CODE.QUOTA_BLOCKED,
					expectedOk: false,
				},
				{
					res: makeResult({
						status: "failed",
						message: "unexpected crash",
						laneStates: [
							{
								id: "lane-a",
								task: "A",
								owns: ["src/a.ts"],
								builderModel: "cpro/claude-opus-5-5",
								status: "failed",
								phase: "build",
								round: 1,
								changedPaths: ["src/a.ts"],
								openFindings: [{ severity: "P0", title: "Crash", file: "src/a.ts", lens: "correctness" }],
								notes: [],
							},
						],
					}),
					expectedExit: EXIT_CODE.ERROR,
					expectedOk: false,
				},
			];

			for (const c of cases) {
				const cmd = makeCmd(dir, "build_review", { preview: false });
				const out = await executeRunCommand(cmd, {
					...baseDeps,
					createEngine: (): EngineLike => ({
						abort: () => {},
						run: async () => c.res,
					}),
				});
				assert.equal(out.exitCode, c.expectedExit);
				assert.equal(out.ok, c.expectedOk);
				if (c.res.worktreePath) assert.equal(out.worktreePath, c.res.worktreePath);
				if (c.res.worktreeBranch) assert.equal(out.worktreeBranch, c.res.worktreeBranch);
				if (c.res.laneStates) {
					assert.equal(out.lanes?.length, 1);
					assert.equal(out.lanes?.[0]?.id, "lane-a");
					assert.deepEqual(out.lanes?.[0]?.changedPaths, ["src/a.ts"]);
					assert.equal(out.lanes?.[0]?.openFindings[0]?.severity, "P0");
				}
			}
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("E7-05: writeOutputFileAtomic", () => {
	test("creates parent dirs, writes atomically with 0o600 mode, and leaves no temp siblings", () => {
		const dir = makeTempDir("pi-factory-e705-atomic-");
		try {
			const outPath = path.join(dir, "nested", "dir", "result.json");
			writeOutputFileAtomic(outPath, '{"ok":true}\n');
			assert.equal(fs.readFileSync(outPath, "utf8"), '{"ok":true}\n');
			const stat = fs.statSync(outPath);
			assert.equal(stat.mode & 0o777, 0o600);

			// Overwrite existing regular file cleanly.
			writeOutputFileAtomic(outPath, '{"ok":false}\n');
			assert.equal(fs.readFileSync(outPath, "utf8"), '{"ok":false}\n');
			const entries = fs.readdirSync(path.dirname(outPath));
			assert.deepEqual(entries, ["result.json"]);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("refuses existing symlink target with EXIT_CODE.REFUSED without touching symlink target", () => {
		const dir = makeTempDir("pi-factory-e705-symlink-");
		try {
			const realTarget = path.join(dir, "secret.txt");
			fs.writeFileSync(realTarget, "original-content", "utf8");
			const linkPath = path.join(dir, "out.txt");
			fs.symlinkSync(realTarget, linkPath);

			let caught: unknown;
			try {
				writeOutputFileAtomic(linkPath, "overwritten");
			} catch (err) {
				caught = err;
			}
			assert.ok(caught instanceof CliError);
			assert.equal(caught.exitCode, EXIT_CODE.REFUSED);
			assert.equal(caught.code, "UNSAFE_OUT_PATH");
			assert.equal(fs.readFileSync(realTarget, "utf8"), "original-content");

			// Also refuses a dangling/broken symlink.
			const danglingLink = path.join(dir, "dangling.txt");
			fs.symlinkSync(path.join(dir, "does-not-exist.txt"), danglingLink);
			let danglingCaught: unknown;
			try {
				writeOutputFileAtomic(danglingLink, "nope");
			} catch (err) {
				danglingCaught = err;
			}
			assert.ok(danglingCaught instanceof CliError);
			assert.equal(danglingCaught.exitCode, EXIT_CODE.REFUSED);
			assert.equal(danglingCaught.code, "UNSAFE_OUT_PATH");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("cleans up temp sibling if writing fails after exclusive creation (e.g. ENOSPC)", () => {
		const dir = makeTempDir("pi-factory-e705-enospc-");
		const outPath = path.join(dir, "result.json");
		fs.writeFileSync(outPath, "existing-good-content", "utf8");
		const origWriteFileSync = fs.writeFileSync;
		try {
			(fs as unknown as { writeFileSync: typeof fs.writeFileSync }).writeFileSync = ((
				file: fs.PathOrFileDescriptor,
				...rest: unknown[]
			) => {
				if (typeof file === "number") {
					const err = new Error("ENOSPC: no space left on device") as NodeJS.ErrnoException;
					err.code = "ENOSPC";
					throw err;
				}
				return (origWriteFileSync as (...a: unknown[]) => void)(file, ...rest);
			}) as typeof fs.writeFileSync;

			assert.throws(() => writeOutputFileAtomic(outPath, '{"new":true}\n'), /ENOSPC/);
			assert.equal(fs.readFileSync(outPath, "utf8"), "existing-good-content");
			const entries = fs.readdirSync(dir);
			assert.deepEqual(entries, ["result.json"], "no partial temp file may remain after write failure");
		} finally {
			(fs as unknown as { writeFileSync: typeof fs.writeFileSync }).writeFileSync = origWriteFileSync;
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("E7-05: unborn and sparse git repos share top-level lease identity", () => {
	test("different subdirectories of an unborn git repo and a sparse git repo resolve the same top-level repoRoot", async () => {
		const repoDir = makeTempDir("pi-factory-e705-unborn-");
		try {
			execFileSync("git", ["init", "-q"], { cwd: repoDir });
			const canonicalRoot = fs.realpathSync(repoDir);
			const subA = path.join(repoDir, "packages", "a");
			const subB = path.join(repoDir, "packages", "b");
			fs.mkdirSync(subA, { recursive: true });
			fs.mkdirSync(subB, { recursive: true });

			const acquiredRoots: string[] = [];
			const runDeps: ExecuteRunDeps = {
				env: {},
				config: {},
				catalog: { version: 1, syncedAt: "2026-12-16T00:00:00Z", models: [] },
				quotaReports: [],
				installSignals: false,
				acquireLease: (req) => {
					acquiredRoots.push(req.repoRoot);
					return { release: () => {} };
				},
				createEngine: (): EngineLike => ({
					abort: () => {},
					run: async () => makeResult({ status: "verified" }),
				}),
			};

			// 1. Unborn HEAD (no commits yet): both subdirs must share canonicalRoot as lease identity.
			await executeRunCommand(makeCmd(subA, "build_review", { spec: { isolation: "inplace" } }), runDeps);
			await executeRunCommand(makeCmd(subB, "build_review", { spec: { isolation: "inplace" } }), runDeps);
			assert.deepEqual(acquiredRoots, [canonicalRoot, canonicalRoot]);

			// 2. Sparse checkout (with a commit + core.sparseCheckout=true): both subdirs still share canonicalRoot.
			fs.writeFileSync(path.join(repoDir, "README.md"), "hello\n", "utf8");
			execFileSync("git", ["add", "README.md"], { cwd: repoDir });
			execFileSync(
				"git",
				["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "init"],
				{ cwd: repoDir },
			);
			execFileSync("git", ["config", "core.sparseCheckout", "true"], { cwd: repoDir });

			acquiredRoots.length = 0;
			await executeRunCommand(makeCmd(subA, "build_review", { spec: { isolation: "inplace" } }), runDeps);
			await executeRunCommand(makeCmd(subB, "build_review", { spec: { isolation: "inplace" } }), runDeps);
			assert.deepEqual(acquiredRoots, [canonicalRoot, canonicalRoot]);
		} finally {
			fs.rmSync(repoDir, { recursive: true, force: true });
		}
	});

	test("fails closed with CliError when resolveGitTopLevel rejects on unborn/sparse repos without calling lease or engine", async () => {
		const dir = makeTempDir("pi-factory-e705-gitroot-fail-");
		try {
			for (const reason of ["unborn", "sparse"] as const) {
				let leaseCalled = false;
				let engineCalled = false;
				const cmd = makeCmd(dir, "build_review", { preview: false });
				await expectCliErrorAsync(
					() =>
						executeRunCommand(cmd, {
							env: {},
							config: {},
							catalog: { version: 1, syncedAt: "2026-12-16T00:00:00Z", models: [] },
							quotaReports: [],
							installSignals: false,
							probeWorktree: async () => ({ ok: false, reason, detail: `${reason} repo` }),
							resolveGitTopLevel: async () => {
								throw new Error("git rev-parse failed");
							},
							acquireLease: () => {
								leaseCalled = true;
								return { release: () => {} };
							},
							createEngine: () => {
								engineCalled = true;
								return { run: async () => makeResult(), abort: () => {} };
							},
						}),
					EXIT_CODE.ERROR,
					"GIT_ROOT_RESOLUTION_FAILED",
				);
				assert.equal(leaseCalled, false, `lease must not be acquired when git root fails (${reason})`);
				assert.equal(engineCalled, false, `engine must not be constructed when git root fails (${reason})`);
			}
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
