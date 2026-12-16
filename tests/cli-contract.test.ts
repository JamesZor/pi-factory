import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, test } from "node:test";

import {
	assertNotRecursiveDepth,
	childEnvForNextDepth,
	computeCanonicalPlanHash,
	computeTaskSha256,
	formatHelpText,
	installEpipeGuard,
	parseCliArgv,
	parseJsonStrictNoDuplicateKeys,
	validateRunSpec,
} from "../extensions/pi-factory/cli/args.ts";
import {
	CliError,
	EXIT_CODE,
	type ProgressProjection,
	type RunSpecV1,
} from "../extensions/pi-factory/cli/types.ts";

function expectCliError(fn: () => unknown, exitCode: number, code?: string): CliError {
	let caught: unknown;
	try {
		fn();
	} catch (err) {
		caught = err;
	}
	assert.ok(caught instanceof CliError, `Expected CliError, got ${String(caught)}`);
	assert.equal(caught.exitCode, exitCode, `Expected exitCode ${exitCode}, got ${caught.exitCode} (${caught.code}: ${caught.message})`);
	if (code !== undefined) {
		assert.equal(caught.code, code, `Expected code ${code}, got ${caught.code}: ${caught.message}`);
	}
	return caught;
}

describe("E7-01: exit codes, CliError, and zero-host-import invariant", () => {
	test("EXIT_CODE values match the settled E7 Council contract", () => {
		assert.deepEqual(EXIT_CODE, {
			OK: 0,
			ERROR: 1,
			USAGE: 2,
			NEEDS_YOU: 3,
			QUOTA_BLOCKED: 4,
			BUSY: 5,
			NOT_FOUND: 6,
			REFUSED: 7,
			SIGINT: 130,
			SIGTERM: 143,
		});
	});

	test("CliError exposes exitCode, code, detail, and envelope", () => {
		const err = new CliError(EXIT_CODE.USAGE, "INVALID_SPEC", "bad spec", "field task");
		assert.equal(err.name, "CliError");
		assert.equal(err.exitCode, 2);
		assert.equal(err.code, "INVALID_SPEC");
		assert.equal(err.message, "bad spec");
		assert.equal(err.detail, "field task");
		assert.deepEqual(err.toEnvelope(), {
			ok: false,
			exitCode: 2,
			code: "INVALID_SPEC",
			message: "bad spec",
			detail: "field task",
		});
	});

	test("cli/types.ts and cli/args.ts have zero @earendil-works/pi-* or typebox imports", () => {
		for (const rel of ["extensions/pi-factory/cli/types.ts", "extensions/pi-factory/cli/args.ts"]) {
			const src = fs.readFileSync(path.resolve(process.cwd(), rel), "utf8");
			assert.doesNotMatch(src, /(?:from|import|require)\s*\(?["']@earendil-works\/pi-/);
			assert.doesNotMatch(src, /(?:from|import|require)\s*\(?["']typebox["']/);
		}
	});

	test("ProgressProjection keeps volatile metrics separate from structural/turn/tool fields", () => {
		const snap: ProgressProjection = {
			runId: "20261216-run-1",
			mode: "build_review",
			status: "running",
			phase: "build",
			round: 1,
			maxRepairs: 3,
			seats: [
				{
					id: "builder",
					role: "builder",
					label: "Builder",
					model: "anthropic/claude-sonnet-4-5",
					status: "working",
					epistemic: "editing",
					activity: "edit_file",
					turn: 2,
					toolName: "edit_file",
					metrics: { tokens: 1200, elapsedMs: 4200 },
				},
			],
			metrics: { tokens: 1200, elapsedMs: 4200 },
		};
		assert.equal(snap.seats[0]?.turn, 2);
		assert.equal(snap.seats[0]?.metrics?.tokens, 1200);
		assert.equal(snap.metrics?.elapsedMs, 4200);
	});
});

describe("E7-01: Pattern 6 byte-for-byte preservation & deterministic hashing", () => {
	test("preserves leading/trailing spaces, tabs, and newlines in --task, --task-file, --context-card, and --spec", () => {
		const verbatimTask = "  \tKeep leading & trailing whitespace!\nLine 2\n\n  ";
		const verbatimCard = "\n  Context card with trailing space   \n";
		const laneTask = "  Lane task\nwith trailing newline\n";

		const inlineCmd = parseCliArgv([
			"build",
			"--task",
			verbatimTask,
			"--context-card",
			verbatimCard,
		]);
		assert.equal(inlineCmd.kind, "run");
		assert.equal(inlineCmd.spec.task, verbatimTask);
		assert.equal(inlineCmd.spec.contextCard, verbatimCard);

		const fileCmd = parseCliArgv(
			["council", "--task-file", "task.txt", "--context-card-file", "card.txt"],
			{
				cwd: "/repo",
				readFile: (p) => {
					if (p === "/repo/task.txt") return verbatimTask;
					if (p === "/repo/card.txt") return verbatimCard;
					throw new Error(`unexpected read ${p}`);
				},
			},
		);
		assert.equal(fileCmd.kind, "run");
		assert.equal(fileCmd.spec.task, verbatimTask);
		assert.equal(fileCmd.spec.contextCard, verbatimCard);

		const specJson = JSON.stringify({
			version: 1,
			mode: "parallel_lanes",
			task: verbatimTask,
			contextCard: verbatimCard,
			lanes: [
				{ id: "lane-a", task: laneTask, owns: ["src/a.ts"] },
				{ id: "lane-b", task: "  Lane B  ", owns: ["src/b.ts"] },
			],
		});
		const specCmd = parseCliArgv(["lanes", "--spec", "-"], {
			readStdin: () => specJson,
		});
		assert.equal(specCmd.kind, "run");
		assert.equal(specCmd.spec.task, verbatimTask);
		assert.equal(specCmd.spec.contextCard, verbatimCard);
		assert.equal(specCmd.spec.lanes?.[0]?.task, laneTask);
		assert.equal(specCmd.spec.lanes?.[1]?.task, "  Lane B  ");

		// Hash reflects exact bytes (differs from trimmed version).
		assert.notEqual(computeTaskSha256(verbatimTask), computeTaskSha256(verbatimTask.trim()));
		assert.match(computeTaskSha256(verbatimTask), /^[0-9a-f]{64}$/);
	});

	test("computeCanonicalPlanHash sorts object keys deterministically and preserves array order", () => {
		const a = { z: [1, { b: 2, a: 1, drop: undefined }], a: { 10: "ten", 2: "two" }, skip: undefined };
		const b = { a: { 2: "two", 10: "ten" }, z: [1, { a: 1, b: 2 }] };
		const c = { a: { 2: "two", 10: "ten" }, z: [{ a: 1, b: 2 }, 1] };
		assert.equal(computeCanonicalPlanHash(a), computeCanonicalPlanHash(b));
		assert.notEqual(computeCanonicalPlanHash(a), computeCanonicalPlanHash(c));
		assert.match(computeCanonicalPlanHash(a), /^[0-9a-f]{64}$/);
		assert.throws(() => computeCanonicalPlanHash(undefined), TypeError);
	});
});

describe("E7-01: parseJsonStrictNoDuplicateKeys", () => {
	test("accepts valid nested JSON including tricky escaped strings", () => {
		const tricky = 'Text with "quotes", \\"escaped\\", {braces}, [brackets], colons: and commas,';
		const raw = JSON.stringify({
			outer: {
				a: 1,
				text: tricky,
				arr: [{ k: "v1" }, { k: "v2" }],
			},
		});
		const parsed = parseJsonStrictNoDuplicateKeys(raw, "test.json") as {
			outer: { a: number; text: string; arr: Array<{ k: string }> };
		};
		assert.equal(parsed.outer.text, tricky);
		assert.equal(parsed.outer.arr[1]?.k, "v2");
	});

	test("rejects duplicate keys at top level, nested objects, arrays of objects, and unicode-escaped equivalents", () => {
		for (const raw of [
			'{"a":1,"a":2}',
			'{"outer":{"x":1,"y":2,"x":3}}',
			'{"lanes":[{"id":"a","id":"b"}]}',
			'{"\\u0061":1,"a":2}',
		]) {
			expectCliError(() => parseJsonStrictNoDuplicateKeys(raw, "spec.json"), EXIT_CODE.USAGE, "DUPLICATE_JSON_KEY");
		}
	});

	test("rejects malformed JSON with INVALID_JSON (exit 2)", () => {
		for (const raw of ['{"a":1,}', '{"a": "unterminated', 'not-json', '']) {
			expectCliError(() => parseJsonStrictNoDuplicateKeys(raw, "spec.json"), EXIT_CODE.USAGE, "INVALID_JSON");
		}
	});
});

describe("E7-01: validateRunSpec", () => {
	const baseSpec: RunSpecV1 = {
		version: 1,
		mode: "build_review",
		task: "Implement feature X",
		owns: ["extensions/pi-factory/cli/types.ts", "tests/"],
		builderModel: "anthropic/claude-sonnet-4-5",
		lenses: ["correctness", "security"],
		maxRepairs: 2,
		isolation: "worktree",
	};

	test("accepts valid specs across modes", () => {
		const validated = validateRunSpec(baseSpec);
		assert.deepEqual(validated, baseSpec);

		const lanesSpec = validateRunSpec({
			version: 1,
			mode: "parallel_lanes",
			task: "Run two lanes",
			lanes: [
				{ id: "lane_1", task: "Task 1", owns: ["src/a.ts"], maxRepairs: 1 },
				{ id: "lane.2", task: "Task 2", owns: ["src/b.ts"], builderModel: "openai/gpt-5", lenses: ["security"] },
			],
		});
		assert.equal(lanesSpec.lanes?.length, 2);
	});

	test("rejects unknown keys at top level and inside lanes", () => {
		expectCliError(
			() => validateRunSpec({ ...baseSpec, extraField: true }),
			EXIT_CODE.USAGE,
			"INVALID_SPEC",
		);
		expectCliError(
			() =>
				validateRunSpec({
					version: 1,
					mode: "parallel_lanes",
					task: "Run",
					lanes: [
						{ id: "a", task: "t1", owns: ["src/a.ts"], bogus: 1 },
						{ id: "b", task: "t2", owns: ["src/b.ts"] },
					],
				}),
			EXIT_CODE.USAGE,
			"INVALID_SPEC",
		);
	});

	test("rejects prototype-pollution keys, custom prototypes, and inherited fields (JSON and direct objects)", () => {
		const withProto = parseJsonStrictNoDuplicateKeys(
			'{"version":1,"mode":"build_review","task":"x","__proto__":{"admin":true}}',
		);
		expectCliError(() => validateRunSpec(withProto), EXIT_CODE.USAGE, "INVALID_SPEC");

		const withConstructor = parseJsonStrictNoDuplicateKeys(
			'{"version":1,"mode":"build_review","task":"x","constructor":{"x":1}}',
		);
		expectCliError(() => validateRunSpec(withConstructor), EXIT_CODE.USAGE, "INVALID_SPEC");

		const withLaneProto = parseJsonStrictNoDuplicateKeys(
			'{"version":1,"mode":"parallel_lanes","task":"x","lanes":[{"id":"a","task":"t","owns":["a.ts"],"__proto__":{}},{"id":"b","task":"t","owns":["b.ts"]}]}',
		);
		expectCliError(() => validateRunSpec(withLaneProto), EXIT_CODE.USAGE, "INVALID_SPEC");

		// Direct JS object with custom prototype carrying inherited orchestration fields
		const inheritedTop = Object.assign(Object.create({ checkCommand: "inherited" }), {
			version: 1,
			mode: "build_review",
			task: "t",
		});
		expectCliError(() => validateRunSpec(inheritedTop), EXIT_CODE.USAGE, "INVALID_SPEC");

		// Custom class instance (non-plain prototype)
		class CustomSpec {
			version = 1;
			mode = "build_review";
			task = "t";
		}
		expectCliError(() => validateRunSpec(new CustomSpec()), EXIT_CODE.USAGE, "INVALID_SPEC");

		// Lane with custom prototype carrying inherited checkCommand
		const inheritedLane = Object.assign(Object.create({ checkCommand: "inherited" }), {
			id: "a",
			task: "t1",
			owns: ["a.ts"],
		});
		expectCliError(
			() =>
				validateRunSpec({
					version: 1,
					mode: "parallel_lanes",
					task: "t",
					lanes: [inheritedLane, { id: "b", task: "t2", owns: ["b.ts"] }],
				}),
			EXIT_CODE.USAGE,
			"INVALID_SPEC",
		);

		// Symbol own key on direct object rejected
		const withSym = { version: 1, mode: "build_review", task: "t", [Symbol("extra")]: true };
		expectCliError(() => validateRunSpec(withSym), EXIT_CODE.USAGE, "INVALID_SPEC");

		// Null-prototype plain object with valid own fields is accepted
		const nullProto = Object.assign(Object.create(null), {
			version: 1,
			mode: "build_review",
			task: "null proto ok",
		});
		assert.equal(validateRunSpec(nullProto).task, "null proto ok");
	});

	test("rejects invalid owns paths (absolute, .., ., backslash, drive prefix, NUL/control chars)", () => {
		for (const badPath of [
			"/etc/passwd",
			"../outside.ts",
			"src/../../escape.ts",
			"./src/a.ts",
			"src/./a.ts",
			"src\\a.ts",
			"C:src/a.ts",
			"src/a\0b.ts",
			"src/a\nb.ts",
			"",
			"   ",
			"src//a.ts",
		]) {
			expectCliError(
				() => validateRunSpec({ ...baseSpec, owns: [badPath] }),
				EXIT_CODE.USAGE,
				"INVALID_SPEC",
			);
		}
	});

	test("enforces 2..8 lane count invariant and rejects lanes on non-parallel_lanes modes", () => {
		const makeLane = (i: number) => ({ id: `lane-${i}`, task: `task ${i}`, owns: [`src/l${i}.ts`] });

		// 0, 1, 9 lanes rejected
		for (const count of [0, 1, 9]) {
			const lanes = Array.from({ length: count }, (_, i) => makeLane(i));
			expectCliError(
				() => validateRunSpec({ version: 1, mode: "parallel_lanes", task: "x", lanes }),
				EXIT_CODE.USAGE,
				"INVALID_SPEC",
			);
		}
		// 2 and 8 lanes accepted
		for (const count of [2, 8]) {
			const lanes = Array.from({ length: count }, (_, i) => makeLane(i));
			const res = validateRunSpec({ version: 1, mode: "parallel_lanes", task: "x", lanes });
			assert.equal(res.lanes?.length, count);
		}
		// lanes on build_review rejected
		expectCliError(
			() =>
				validateRunSpec({
					version: 1,
					mode: "build_review",
					task: "x",
					lanes: [makeLane(0), makeLane(1)],
				}),
			EXIT_CODE.USAGE,
			"INVALID_SPEC",
		);
	});

	test("rejects invalid model refs, invalid lane IDs, duplicate lane IDs, and mode mismatch", () => {
		for (const badModel of ["-flag", "--inject", "model with space", "bad\nmodel", ""]) {
			expectCliError(
				() => validateRunSpec({ ...baseSpec, builderModel: badModel }),
				EXIT_CODE.USAGE,
				"INVALID_SPEC",
			);
		}

		for (const badId of ["-bad", ".bad", "bad id", "a/b", "a".repeat(65), ""]) {
			expectCliError(
				() =>
					validateRunSpec({
						version: 1,
						mode: "parallel_lanes",
						task: "x",
						lanes: [
							{ id: badId, task: "t1", owns: ["a.ts"] },
							{ id: "ok", task: "t2", owns: ["b.ts"] },
						],
					}),
				EXIT_CODE.USAGE,
				"INVALID_SPEC",
			);
		}

		// Duplicate lane IDs
		expectCliError(
			() =>
				validateRunSpec({
					version: 1,
					mode: "parallel_lanes",
					task: "x",
					lanes: [
						{ id: "dup", task: "t1", owns: ["a.ts"] },
						{ id: "dup", task: "t2", owns: ["b.ts"] },
					],
				}),
			EXIT_CODE.USAGE,
			"INVALID_SPEC",
		);

		// expectedMode mismatch
		expectCliError(
			() => validateRunSpec(baseSpec, { expectedMode: "council" }),
			EXIT_CODE.USAGE,
			"INVALID_SPEC",
		);
	});
});

describe("E7-01: orchestration CLI argument parsing & conflicts", () => {
	test("rejects positional task text on all orchestration commands (exit 2)", () => {
		for (const argv of [
			["build", "implement feature"],
			["council", "design auth"],
			["review", "check diff"],
			["lanes", "run lanes"],
			["run", "--mode", "build_review", "do thing"],
		]) {
			expectCliError(() => parseCliArgv(argv), EXIT_CODE.USAGE, "UNEXPECTED_POSITIONAL");
		}
	});

	test("review defaults task when omitted; build/council require task or --spec", () => {
		const rev = parseCliArgv(["review"]);
		assert.equal(rev.kind, "run");
		assert.equal(rev.mode, "review_only");
		assert.equal(rev.spec.task, "Review the current working tree changes.");

		expectCliError(() => parseCliArgv(["build"]), EXIT_CODE.USAGE, "MISSING_TASK");
		expectCliError(() => parseCliArgv(["council"]), EXIT_CODE.USAGE, "MISSING_TASK");
		expectCliError(() => parseCliArgv(["run"]), EXIT_CODE.USAGE, "MISSING_MODE");
	});

	test("fails closed with SPEC_FLAG_CONFLICT (exit 2) when mixing --spec with ANY inline orchestration flag", () => {
		const specJson = JSON.stringify({
			version: 1,
			mode: "build_review",
			task: "from spec",
		});
		const inlineCases: string[][] = [
			["--mode", "build_review"],
			["--task", "inline"],
			["--task-file", "t.txt"],
			["--context-card", "cc"],
			["--context-card-file", "cc.txt"],
			["--builder", "anthropic/claude-sonnet-4-5"],
			["--lens", "security"],
			["--seat", "openai/gpt-5"],
			["--thinking", "high"],
			["--builder-thinking", "high"],
			["--reviewer-thinking", "medium"],
			["--check", "./scripts/check.sh"],
			["--owns", "src/a.ts"],
			["--max-repairs", "2"],
			["--allow-fallback"],
			["--no-recon"],
			["--isolation", "inplace"],
		];
		for (const extra of inlineCases) {
			expectCliError(
				() =>
					parseCliArgv(["run", "--spec", "-", ...extra], {
						readStdin: () => specJson,
					}),
				EXIT_CODE.USAGE,
				"SPEC_FLAG_CONFLICT",
			);
		}
	});

	test("allows process/I/O flags to combine with --spec", () => {
		const hash = "A".repeat(64);
		const specJson = JSON.stringify({
			version: 1,
			mode: "council",
			task: "Design E7",
		});
		const cmd = parseCliArgv(
			[
				"run",
				"--spec",
				"spec.json",
				"--cwd",
				"/tmp/repo",
				"--format",
				"json",
				"--out",
				"out.json",
				"--preview",
				"--expect-plan",
				hash,
				"--live-interval-ms",
				"2500",
			],
			{
				cwd: "/base",
				readFile: (p) => {
					assert.equal(p, "/tmp/repo/spec.json");
					return specJson;
				},
			},
		);
		assert.equal(cmd.kind, "run");
		assert.equal(cmd.mode, "council");
		assert.equal(cmd.cwd, "/tmp/repo");
		assert.equal(cmd.format, "json");
		assert.equal(cmd.outPath, "/tmp/repo/out.json");
		assert.equal(cmd.preview, true);
		assert.equal(cmd.expectPlan, "a".repeat(64));
		assert.equal(cmd.liveIntervalMs, 2500);
	});

	test("validates --preview/--dry-run, --expect-plan, --live-interval-ms, and --out symlink refusal", () => {
		const cmd = parseCliArgv(["review", "--dry-run"]);
		assert.equal(cmd.kind, "run");
		assert.equal(cmd.preview, true);
		assert.equal(cmd.liveIntervalMs, 5000);

		expectCliError(
			() => parseCliArgv(["review", "--expect-plan", "not-a-sha256"]),
			EXIT_CODE.USAGE,
			"INVALID_EXPECT_PLAN",
		);
		expectCliError(
			() => parseCliArgv(["review", "--live-interval-ms", "0"]),
			EXIT_CODE.USAGE,
			"INVALID_INT",
		);
		expectCliError(
			() => parseCliArgv(["review", "--live-interval-ms=-5"]),
			EXIT_CODE.USAGE,
			"INVALID_INT",
		);
		expectCliError(
			() => parseCliArgv(["review", "--live-interval-ms", "-5"]),
			EXIT_CODE.USAGE,
			"INVALID_ARGS",
		);
		expectCliError(
			() => parseCliArgv(["review", "--out", "bad\0path"]),
			EXIT_CODE.USAGE,
			"INVALID_OUT_PATH",
		);

		// Symlink --out refusal
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-factory-cli-test-"));
		try {
			const target = path.join(tmpDir, "target.txt");
			const link = path.join(tmpDir, "link.txt");
			fs.writeFileSync(target, "hello");
			fs.symlinkSync(target, link);
			expectCliError(
				() => parseCliArgv(["review", "--cwd", tmpDir, "--out", "link.txt"]),
				EXIT_CODE.REFUSED,
				"UNSAFE_OUT_PATH",
			);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});

describe("E7-01: recursion guard and EPIPE guard", () => {
	test("assertNotRecursiveDepth & childEnvForNextDepth enforce PI_FACTORY_DEPTH < 1 and reject empty string", () => {
		assert.equal(assertNotRecursiveDepth({}), 0);
		assert.equal(assertNotRecursiveDepth({ PI_FACTORY_DEPTH: undefined }), 0);
		assert.equal(assertNotRecursiveDepth({ PI_FACTORY_DEPTH: "0" }), 0);

		const childEnv = childEnvForNextDepth({ FOO: "bar", PI_FACTORY_DEPTH: "0" });
		assert.equal(childEnv.PI_FACTORY_DEPTH, "1");
		assert.equal(childEnv.FOO, "bar");

		for (const bad of ["", "   ", "1", "2", "99", "-1", "abc", "1.5", " 0 "]) {
			expectCliError(
				() => assertNotRecursiveDepth({ PI_FACTORY_DEPTH: bad }),
				EXIT_CODE.REFUSED,
				"RECURSION_GUARD",
			);
			expectCliError(
				() => childEnvForNextDepth({ PI_FACTORY_DEPTH: bad }),
				EXIT_CODE.REFUSED,
				"RECURSION_GUARD",
			);
		}
	});

	test("installEpipeGuard ignores EPIPE, is idempotent, and still propagates non-EPIPE errors", () => {
		const stream = new PassThrough();
		installEpipeGuard([stream]);
		installEpipeGuard([stream]); // idempotent, no duplicate listener
		assert.equal(stream.listenerCount("error"), 1);

		const epipe = Object.assign(new Error("broken pipe"), { code: "EPIPE" });
		assert.doesNotThrow(() => stream.emit("error", epipe));

		const other = Object.assign(new Error("disk full"), { code: "ENOSPC" });
		assert.throws(() => stream.emit("error", other), /disk full/);
	});
});

describe("E7-01: inspect, runners, prune, tracker, decision, and help parsers", () => {
	test("help & formatHelpText produce pure ASCII", () => {
		assert.deepEqual(parseCliArgv([]), { kind: "help" });
		assert.deepEqual(parseCliArgv(["--help"]), { kind: "help" });
		assert.deepEqual(parseCliArgv(["-h"]), { kind: "help" });
		assert.deepEqual(parseCliArgv(["help", "build"]), { kind: "help", topic: "build" });
		assert.deepEqual(parseCliArgv(["build", "--help"]), { kind: "help", topic: "build" });

		for (const topic of [undefined, "build", "council", "review", "lanes", "inspect", "runners", "prune", "sprint", "ticket", "decision"]) {
			const txt = formatHelpText(topic);
			assert.ok(txt.length > 0);
			assert.match(txt, /^[\x09\x0a\x20-\x7e]+$/);
		}
	});

	test("inspect parses optional runId and rejects conflicts or traversal", () => {
		const a = parseCliArgv(["inspect", "--format", "json"], { cwd: "/repo" });
		assert.deepEqual(a, { kind: "inspect", cwd: "/repo", format: "json" });

		const b = parseCliArgv(["inspect", "20261216-abc"], { cwd: "/repo" });
		assert.deepEqual(b, { kind: "inspect", cwd: "/repo", format: "ascii", runId: "20261216-abc" });

		const c = parseCliArgv(["inspect", "--run", "20261216-abc"], { cwd: "/repo" });
		assert.deepEqual(c, { kind: "inspect", cwd: "/repo", format: "ascii", runId: "20261216-abc" });

		expectCliError(() => parseCliArgv(["inspect", "r1", "--run", "r2"]), EXIT_CODE.USAGE, "CONFLICTING_FLAGS");
		expectCliError(() => parseCliArgv(["inspect", "../escape"]), EXIT_CODE.USAGE, "INVALID_RUN_ID");
	});

	test("runners parses status, sync, metrics, and note subcommands", () => {
		const s = parseCliArgv(["runners", "status", "--refresh", "--format", "json"], { cwd: "/repo" });
		assert.deepEqual(s, {
			kind: "runners",
			cwd: "/repo",
			format: "json",
			action: "status",
			forceRefresh: true,
		});

		const sync = parseCliArgv(["runners", "sync"], { cwd: "/repo" });
		assert.deepEqual(sync, { kind: "runners", cwd: "/repo", format: "ascii", action: "sync" });

		const m = parseCliArgv(["runners", "metrics", "--role", "builder"], { cwd: "/repo" });
		assert.deepEqual(m, {
			kind: "runners",
			cwd: "/repo",
			format: "ascii",
			action: "metrics",
			role: "builder",
		});

		const note = parseCliArgv(
			["runners", "note", "openai/gpt-5", "--avoid", "builder,reviewer", "--text", "slow today"],
			{ cwd: "/repo" },
		);
		assert.deepEqual(note, {
			kind: "runners",
			cwd: "/repo",
			format: "ascii",
			action: "note",
			model: "openai/gpt-5",
			avoidRoles: ["builder", "reviewer"],
			noteText: "slow today",
		});

		const clear = parseCliArgv(["runners", "note", "openai/gpt-5", "--clear"], { cwd: "/repo" });
		assert.deepEqual(clear, {
			kind: "runners",
			cwd: "/repo",
			format: "ascii",
			action: "note",
			model: "openai/gpt-5",
			clear: true,
		});

		expectCliError(
			() => parseCliArgv(["runners", "note", "openai/gpt-5", "--clear", "--text", "oops"]),
			EXIT_CODE.USAGE,
			"CONFLICTING_FLAGS",
		);
	});

	test("prune parses --dry-run and -n", () => {
		assert.deepEqual(parseCliArgv(["prune"], { cwd: "/repo" }), {
			kind: "prune",
			cwd: "/repo",
			format: "ascii",
			dryRun: false,
		});
		assert.deepEqual(parseCliArgv(["prune", "-n", "--format", "json"], { cwd: "/repo" }), {
			kind: "prune",
			cwd: "/repo",
			format: "json",
			dryRun: true,
		});
		expectCliError(() => parseCliArgv(["prune", "extra"]), EXIT_CODE.USAGE, "UNEXPECTED_POSITIONAL");
	});

	test("tracker init, board, sprint, ticket, and decision commands parse cleanly", () => {
		const init = parseCliArgv(["init", "--preset", "git-hybrid", "--target-branch", "main"], { cwd: "/repo" });
		assert.deepEqual(init, {
			kind: "tracker",
			subcommand: "init",
			cwd: "/repo",
			format: "ascii",
			preset: "git-hybrid",
			targetBranch: "main",
		});

		const board = parseCliArgv(["board", "--sprint", "S1", "--status", "ready"], { cwd: "/repo" });
		assert.deepEqual(board, {
			kind: "tracker",
			subcommand: "board",
			cwd: "/repo",
			format: "ascii",
			sprint: "S1",
			status: "ready",
		});

		const spList = parseCliArgv(["sprint", "list"], { cwd: "/repo" });
		assert.deepEqual(spList, {
			kind: "tracker",
			subcommand: "sprint",
			action: "list",
			cwd: "/repo",
			format: "ascii",
		});

		const spUpsert = parseCliArgv(
			["sprint", "upsert", "--id", "S1", "--name", "Sprint 1", "--status", "active"],
			{ cwd: "/repo" },
		);
		assert.deepEqual(spUpsert, {
			kind: "tracker",
			subcommand: "sprint",
			action: "upsert",
			cwd: "/repo",
			format: "ascii",
			id: "S1",
			name: "Sprint 1",
			status: "active",
		});

		// sprint upsert --status closed is rejected; sprint close maps to 'completed' and supports --expected-rev
		expectCliError(
			() => parseCliArgv(["sprint", "upsert", "--id", "S1", "--name", "S1", "--status", "closed"]),
			EXIT_CODE.USAGE,
			"INVALID_SPRINT_STATUS",
		);
		const spClose = parseCliArgv(["sprint", "close", "S1"], { cwd: "/repo" });
		assert.deepEqual(spClose, {
			kind: "tracker",
			subcommand: "sprint",
			action: "close",
			cwd: "/repo",
			format: "ascii",
			id: "S1",
			status: "completed",
		});
		const spCloseRev = parseCliArgv(["sprint", "close", "S1", "--expected-rev", "1"], { cwd: "/repo" });
		assert.deepEqual(spCloseRev, {
			kind: "tracker",
			subcommand: "sprint",
			action: "close",
			cwd: "/repo",
			format: "ascii",
			id: "S1",
			status: "completed",
			expectedRev: 1,
		});
		expectCliError(
			() => parseCliArgv(["sprint", "close", "S1", "--expected-rev=-1"]),
			EXIT_CODE.USAGE,
			"INVALID_INT",
		);
		expectCliError(
			() => parseCliArgv(["sprint", "close", "S1", "--expected-rev", "abc"]),
			EXIT_CODE.USAGE,
			"INVALID_INT",
		);

		const tUpsert = parseCliArgv(
			[
				"ticket",
				"upsert",
				"--key",
				"E7-01",
				"--name",
				"cli-contract",
				"--title",
				"CLI Contract",
				"--kind",
				"feature",
				"--status",
				"ready",
				"--blocked-by",
				"E6-05,E6-06",
				"--owns",
				"extensions/pi-factory/cli/types.ts",
				"--expected-rev",
				"3",
			],
			{ cwd: "/repo" },
		);
		assert.deepEqual(tUpsert, {
			kind: "tracker",
			subcommand: "ticket",
			action: "upsert",
			cwd: "/repo",
			format: "ascii",
			key: "E7-01",
			name: "cli-contract",
			title: "CLI Contract",
			ticketKind: "feature",
			status: "ready",
			blockedBy: ["E6-05", "E6-06"],
			owns: ["extensions/pi-factory/cli/types.ts"],
			expectedRev: 3,
		});

		const tMove = parseCliArgv(["ticket", "move", "E7-01", "--status", "done", "--expected-rev", "4"], {
			cwd: "/repo",
		});
		assert.deepEqual(tMove, {
			kind: "tracker",
			subcommand: "ticket",
			action: "move",
			cwd: "/repo",
			format: "ascii",
			key: "E7-01",
			status: "done",
			expectedRev: 4,
		});

		const dList = parseCliArgv(["decision", "list", "--status", "settled"], { cwd: "/repo" });
		assert.deepEqual(dList, {
			kind: "tracker",
			subcommand: "decision",
			action: "list",
			cwd: "/repo",
			format: "ascii",
			status: "settled",
		});

		const dPropose = parseCliArgv(
			["decision", "propose", "--title", "Use pure Node CLI", "--text", "Zero deps", "--ticket", "E7-01"],
			{ cwd: "/repo" },
		);
		assert.deepEqual(dPropose, {
			kind: "tracker",
			subcommand: "decision",
			action: "propose",
			cwd: "/repo",
			format: "ascii",
			title: "Use pure Node CLI",
			text: "Zero deps",
			ticketKey: "E7-01",
		});
	});

	test("decision settle and decision reject are refused with exit 7 (HUMAN_ONLY_SETTLEMENT)", () => {
		expectCliError(
			() => parseCliArgv(["decision", "settle", "--id", "abc"]),
			EXIT_CODE.REFUSED,
			"HUMAN_ONLY_SETTLEMENT",
		);
		expectCliError(
			() => parseCliArgv(["decision", "reject", "--id", "abc"]),
			EXIT_CODE.REFUSED,
			"HUMAN_ONLY_SETTLEMENT",
		);
	});
});
