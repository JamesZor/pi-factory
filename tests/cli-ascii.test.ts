import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

import {
	ASCII_WIDTH,
	createLiveProgressRenderer,
	progressFingerprint,
	renderErrorAscii,
	renderInspectAscii,
	renderPlanPreviewAscii,
	renderProgressFrame,
	renderRunOutputAscii,
	sanitizeAscii,
	truncateAscii,
} from "../extensions/pi-factory/cli/ascii.ts";
import {
	EXIT_CODE,
	type CliErrorEnvelope,
	type CliRunOutput,
	type InspectResult,
	type PlanPreview,
	type ProgressProjection,
} from "../extensions/pi-factory/cli/types.ts";

const PRINTABLE_ASCII_LINE_RE = /^[\x20-\x7E]*$/;
const PRINTABLE_ASCII_TEXT_RE = /^[\x20-\x7E\n]*$/;

const ADVERSARIAL_TEXT =
	"\x1B[31;1mRED\x1B[0m \x1B]8;;https://example.com\x07link\x1B]8;;\x07 \x1B]0;win\x1B\\ ┌─box─┐ 🚀🔥✅\tcol1\r\ncol2\x00\x7F";
const LONG_200_PATH = `/${"segment-0123456789/".repeat(11)}file.ts`;

function assertPureAsciiBox(text: string, expectedWidth = ASCII_WIDTH): void {
	assert.ok(text.length > 0, "rendered output must be non-empty");
	assert.match(text, PRINTABLE_ASCII_TEXT_RE, "entire output must be pure printable ASCII + LF");
	assert.ok(!text.includes("\x1B"), "output must not contain ESC/ANSI sequences");
	assert.ok(!text.includes("\r"), "output must not contain CR");
	assert.ok(!text.includes("\t"), "output must not contain tabs");

	const lines = text.split("\n");
	assert.ok(lines.length >= 3, "box must have at least 3 lines");
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		assert.match(line, PRINTABLE_ASCII_LINE_RE, `line ${i + 1} must be pure printable ASCII: ${JSON.stringify(line)}`);
		assert.ok(
			line.length <= expectedWidth,
			`line ${i + 1} exceeds width ${expectedWidth} (got ${line.length}): ${JSON.stringify(line)}`,
		);
		assert.equal(
			line.length,
			expectedWidth,
			`box frame line ${i + 1} must be exact width ${expectedWidth} (got ${line.length}): ${JSON.stringify(line)}`,
		);
	}
}

function flattenBoxText(box: string): string {
	return box
		.split("\n")
		.filter((l) => l.startsWith("| ") && l.endsWith(" |"))
		.map((l) => l.slice(2, -2).trim())
		.join(" ");
}

function makeBaseProjection(overrides: Partial<ProgressProjection> = {}): ProgressProjection {
	return {
		runId: "run-20261216-001",
		mode: "build_review",
		status: "running",
		phase: "build",
		round: 1,
		maxRepairs: 3,
		message: "Building E7-02 ASCII renderer",
		seats: [
			{
				id: "builder-1",
				role: "builder",
				label: "builder",
				model: "cpro/claude-sonnet-4",
				status: "working",
				epistemic: "editing",
				activity: "Writing extensions/pi-factory/cli/ascii.ts",
				turn: 3,
				toolName: "Read",
				metrics: {
					tokens: 1200,
					inputTokens: 900,
					outputTokens: 300,
					elapsedMs: 4200,
					cost: 0.012,
				},
			},
			{
				id: "rev-correctness",
				role: "reviewer",
				label: "correctness",
				model: "openai-codex/gpt-5",
				status: "pending",
				epistemic: "waiting",
				activity: "Queued",
			},
		],
		metrics: {
			tokens: 1200,
			elapsedMs: 4200,
			cost: 0.012,
		},
		...overrides,
	};
}

describe("E7-02: sanitizeAscii & truncateAscii", () => {
	test("strips ANSI CSI/OSC, Unicode box chars, emoji, tabs, CRLF, and control chars", () => {
		const clean = sanitizeAscii(ADVERSARIAL_TEXT);
		assert.match(clean, PRINTABLE_ASCII_LINE_RE);
		assert.ok(clean.includes("RED"));
		assert.ok(clean.includes("link"));
		assert.ok(clean.includes("box"));
		assert.ok(clean.includes("col1 col2"));
		assert.ok(!clean.includes("\x1B"));
		assert.ok(!clean.includes("┌"));
		assert.ok(!clean.includes("🚀"));
	});

	test("truncateAscii sanitizes before truncating and enforces exact maxLen", () => {
		const t1 = truncateAscii("\x1B[32mhello world\x1B[0m", 8);
		assert.equal(t1, "hello...");
		assert.ok(t1.length <= 8);

		assert.equal(truncateAscii("abcdef", 3), "abc");
		assert.equal(truncateAscii("abcdef", 0), "");
		assert.equal(truncateAscii("abcdef", -5), "");
		assert.equal(truncateAscii("short", 20), "short");
	});
});

describe("E7-02: progressFingerprint deduplication contract", () => {
	test("identical when only volatile metrics (tokens, inputTokens, outputTokens, elapsedMs, cost) change", () => {
		const p1 = makeBaseProjection();
		const p2 = makeBaseProjection({
			metrics: { tokens: 99999, elapsedMs: 550000, cost: 4.56 },
			seats: [
				{
					...p1.seats[0]!,
					metrics: {
						tokens: 88888,
						inputTokens: 70000,
						outputTokens: 18888,
						elapsedMs: 540000,
						cost: 4.12,
					},
				},
				p1.seats[1]!,
			],
		});

		assert.equal(progressFingerprint(p1), progressFingerprint(p2));
	});

	test("changes when phase, round, status, message, seat turn/tool/activity, or lane status change", () => {
		const base = makeBaseProjection({
			mode: "parallel_lanes",
			lanes: [
				{ id: "lane-a", status: "running", phase: "build", round: 1 },
				{ id: "lane-b", status: "pending", phase: "recon", round: 0 },
			],
		});
		const baseFp = progressFingerprint(base);

		const variants: Array<[string, ProgressProjection]> = [
			["phase", { ...base, phase: "review" }],
			["round", { ...base, round: 2 }],
			["status", { ...base, status: "verified" }],
			["message", { ...base, message: "Different status message" }],
			[
				"seat.turn",
				{
					...base,
					seats: [{ ...base.seats[0]!, turn: 4 }, base.seats[1]!],
				},
			],
			[
				"seat.toolName",
				{
					...base,
					seats: [{ ...base.seats[0]!, toolName: "Bash" }, base.seats[1]!],
				},
			],
			[
				"seat.activity",
				{
					...base,
					seats: [{ ...base.seats[0]!, activity: "Running check.sh" }, base.seats[1]!],
				},
			],
			[
				"lane.status",
				{
					...base,
					lanes: [{ ...base.lanes![0]!, status: "verified", verdict: "APPROVED" }, base.lanes![1]!],
				},
			],
		];

		for (const [label, variant] of variants) {
			assert.notEqual(
				progressFingerprint(variant),
				baseFp,
				`fingerprint must change when ${label} changes`,
			);
		}
	});
});

describe("E7-02: renderProgressFrame across all 4 RunModes", () => {
	test("council mode renders Propose -> Critique -> Synthesize with ASCII markers", () => {
		const frame = renderProgressFrame(
			makeBaseProjection({
				mode: "council",
				phase: "critique",
				round: 1,
				maxRepairs: 0,
				seats: [
					{
						id: "seat-a",
						role: "council",
						label: "architect",
						model: "cpro/claude-opus-4",
						status: "working",
						epistemic: "critiquing",
						activity: "Reviewing blind proposals",
						turn: 5,
						toolName: "Bash",
					},
				],
			}),
			{ timestamp: "12:00:00Z" },
		);
		assertPureAsciiBox(frame, ASCII_WIDTH);
		assert.ok(frame.includes("[x] Propose -> [>] Critique -> [ ] Synthesize"));
		assert.ok(frame.includes("t5 Bash"));
		assert.ok(frame.includes("12:00:00Z"));
	});

	test("review_only mode renders Recon -> Review -> Verdict", () => {
		const frame = renderProgressFrame(
			makeBaseProjection({
				mode: "review_only",
				phase: "review",
				status: "running",
				round: 1,
				maxRepairs: 0,
			}),
		);
		assertPureAsciiBox(frame, ASCII_WIDTH);
		assert.ok(frame.includes("[x] Recon -> [>] Review -> [ ] Verdict"));

		const failedFrame = renderProgressFrame(
			makeBaseProjection({
				mode: "review_only",
				phase: "done",
				status: "needs_you",
				round: 1,
				maxRepairs: 0,
				seats: [
					{
						id: "recon-1",
						role: "recon",
						label: "recon",
						model: "local",
						status: "done",
						epistemic: "done",
						activity: "Scanned repo",
					},
					{
						id: "rev-1",
						role: "reviewer",
						label: "correctness",
						model: "openai-codex/gpt-5",
						status: "done",
						epistemic: "done",
						activity: "Reported blocking findings",
					},
				],
			}),
		);
		assertPureAsciiBox(failedFrame, ASCII_WIDTH);
		assert.ok(failedFrame.includes("[x] Recon -> [x] Review -> [!] Verdict"));

		// Early failure before Review ran must NOT claim Recon/Review completed
		const earlyFailFrame = renderProgressFrame(
			makeBaseProjection({
				mode: "review_only",
				phase: "done",
				status: "failed",
				round: 1,
				maxRepairs: 0,
				seats: [
					{
						id: "recon-1",
						role: "recon",
						label: "recon",
						model: "local",
						status: "failed",
						epistemic: "failed",
						activity: "Git error",
					},
					{
						id: "rev-1",
						role: "reviewer",
						label: "correctness",
						model: "openai-codex/gpt-5",
						status: "pending",
						epistemic: "waiting",
						activity: "Queued",
					},
				],
			}),
		);
		assertPureAsciiBox(earlyFailFrame, ASCII_WIDTH);
		assert.ok(earlyFailFrame.includes("[!] Recon -> [ ] Review -> [ ] Verdict"));
	});

	test("terminal failures (phase: done) derive stage markers from seat evidence and never assert unobserved [x]", () => {
		// 1. build_review: builder failed before Gate/Review ran
		const buildFail = renderProgressFrame(
			makeBaseProjection({
				mode: "build_review",
				phase: "done",
				status: "failed",
				seats: [
					{
						id: "b1",
						role: "builder",
						label: "builder",
						model: "cpro/claude-sonnet-4",
						status: "failed",
						epistemic: "failed",
						activity: "Runner crashed",
					},
					{
						id: "r1",
						role: "reviewer",
						label: "correctness",
						model: "openai-codex/gpt-5",
						status: "pending",
						epistemic: "waiting",
						activity: "Queued",
					},
				],
			}),
		);
		assertPureAsciiBox(buildFail, ASCII_WIDTH);
		assert.ok(buildFail.includes("[!] Build -> [ ] Gate -> [ ] Review -> [ ] Repair/Integrate"));

		// 2. build_review: builder done, gate failed (no gate seat), reviewer still pending
		const gateFailNoSeat = renderProgressFrame(
			makeBaseProjection({
				mode: "build_review",
				phase: "done",
				status: "needs_you",
				seats: [
					{
						id: "b1",
						role: "builder",
						label: "builder",
						model: "cpro/claude-sonnet-4",
						status: "done",
						epistemic: "done",
						activity: "Built",
					},
					{
						id: "r1",
						role: "reviewer",
						label: "correctness",
						model: "openai-codex/gpt-5",
						status: "pending",
						epistemic: "waiting",
						activity: "Queued",
					},
				],
			}),
		);
		assertPureAsciiBox(gateFailNoSeat, ASCII_WIDTH);
		assert.ok(gateFailNoSeat.includes("[x] Build -> [!] Gate -> [ ] Review -> [ ] Repair/Integrate"));

		// 3. build_review: all seats done, integration conflict at terminal stage
		const integFail = renderProgressFrame(
			makeBaseProjection({
				mode: "build_review",
				phase: "done",
				status: "needs_you",
				seats: [
					{ id: "b1", role: "builder", label: "builder", model: "m1", status: "done", epistemic: "done", activity: "ok" },
					{ id: "g1", role: "gate", label: "gate", model: "local", status: "done", epistemic: "done", activity: "ok" },
					{ id: "r1", role: "reviewer", label: "rev", model: "m2", status: "done", epistemic: "done", activity: "ok" },
				],
			}),
		);
		assertPureAsciiBox(integFail, ASCII_WIDTH);
		assert.ok(integFail.includes("[x] Build -> [x] Gate -> [x] Review -> [!] Repair/Integrate"));

		// 4. build_review: zero seats at all (early worktree/quota failure) -> zero [x] markers
		const zeroSeatsFail = renderProgressFrame(
			makeBaseProjection({
				mode: "build_review",
				phase: "done",
				status: "failed",
				seats: [],
			}),
		);
		assertPureAsciiBox(zeroSeatsFail, ASCII_WIDTH);
		assert.ok(zeroSeatsFail.includes("[!] Build -> [ ] Gate -> [ ] Review -> [ ] Repair/Integrate"));

		// 5. council: proposer failed in round 1 -> never claims Critique/Synthesize completed
		const councilEarlyFail = renderProgressFrame(
			makeBaseProjection({
				mode: "council",
				phase: "done",
				status: "failed",
				round: 1,
				maxRepairs: 0,
				seats: [
					{ id: "c1", role: "council", label: "seat-a", model: "m1", status: "failed", epistemic: "Propose · error", activity: "err" },
					{ id: "c2", role: "council", label: "seat-b", model: "m2", status: "done", epistemic: "Propose · done", activity: "ok" },
				],
			}),
		);
		assertPureAsciiBox(councilEarlyFail, ASCII_WIDTH);
		assert.ok(councilEarlyFail.includes("[!] Propose -> [ ] Critique -> [ ] Synthesize"));

		// 6. council: round-2 invalid ballot during critique -> Propose [x], Critique [!], Synthesize [ ]
		const councilCritiqueBallotFail = renderProgressFrame(
			makeBaseProjection({
				mode: "council",
				phase: "done",
				status: "needs_you",
				round: 2,
				maxRepairs: 0,
				seats: [
					{ id: "c1", role: "council", label: "seat-a", model: "m1", status: "needs_you", epistemic: "Critique · parse error", activity: "invalid ballot" },
					{ id: "c2", role: "council", label: "seat-b", model: "m2", status: "done", epistemic: "Ranked · clean", activity: "ranked A>B" },
				],
			}),
		);
		assertPureAsciiBox(councilCritiqueBallotFail, ASCII_WIDTH);
		assert.ok(councilCritiqueBallotFail.includes("[x] Propose -> [!] Critique -> [ ] Synthesize"));

		// 7. council: round-2 DIRTY_MUTATION during critique (neutral epistemic, round=2) -> Propose [x], Critique [!], Synthesize [ ]
		const councilCritiqueDirty = renderProgressFrame(
			makeBaseProjection({
				mode: "council",
				phase: "done",
				status: "needs_you",
				round: 2,
				maxRepairs: 0,
				seats: [
					{ id: "c1", role: "council", label: "seat-a", model: "m1", status: "needs_you", epistemic: "Council · DIRTY_MUTATION", activity: "dirty" },
					{ id: "c2", role: "council", label: "seat-b", model: "m2", status: "needs_you", epistemic: "Council · DIRTY_MUTATION", activity: "dirty" },
				],
			}),
		);
		assertPureAsciiBox(councilCritiqueDirty, ASCII_WIDTH);
		assert.ok(councilCritiqueDirty.includes("[x] Propose -> [!] Critique -> [ ] Synthesize"));

		// 8. council: all seats done in round 2 -> clash failure at Synthesize
		const councilClash = renderProgressFrame(
			makeBaseProjection({
				mode: "council",
				phase: "done",
				status: "needs_you",
				round: 2,
				maxRepairs: 0,
				seats: [
					{ id: "c1", role: "council", label: "seat-a", model: "m1", status: "done", epistemic: "Ranked · 1 clash(es)", activity: "ok" },
					{ id: "c2", role: "council", label: "seat-b", model: "m2", status: "done", epistemic: "Ranked · clean", activity: "ok" },
				],
			}),
		);
		assertPureAsciiBox(councilClash, ASCII_WIDTH);
		assert.ok(councilClash.includes("[x] Propose -> [x] Critique -> [!] Synthesize"));

		// 9. parallel_lanes: failed with zero lanes -> Integration stays [ ], not [!]
		const parallelEarlyFail = renderProgressFrame(
			makeBaseProjection({
				mode: "parallel_lanes",
				phase: "done",
				status: "failed",
				lanes: [],
				seats: [],
			}),
		);
		assertPureAsciiBox(parallelEarlyFail, ASCII_WIDTH);
		assert.ok(parallelEarlyFail.includes("[!] Per-Lane Boxes -> [ ] Integration"));
	});

	test("build_review mode renders Build -> Gate -> Review -> Repair/Integrate with live T-01 turn/tool", () => {
		const frame = renderProgressFrame(
			makeBaseProjection({
				mode: "build_review",
				phase: "review",
				status: "running",
				round: 2,
				maxRepairs: 3,
			}),
		);
		assertPureAsciiBox(frame, ASCII_WIDTH);
		assert.ok(frame.includes("[x] Build -> [x] Gate -> [>] Review -> [ ] Repair/Integrate"));
		assert.ok(frame.includes("r2/3"));
		assert.ok(frame.includes("t3 Read"));
	});

	test("parallel_lanes mode renders Per-Lane Boxes -> Integration and per-lane status rows", () => {
		const frame = renderProgressFrame(
			makeBaseProjection({
				mode: "parallel_lanes",
				phase: "build",
				status: "running",
				round: 1,
				lanes: [
					{ id: "e7-02", status: "verified", phase: "done", round: 1, verdict: "APPROVED" },
					{ id: "e7-03", status: "running", phase: "review", round: 1 },
					{ id: "e7-04", status: "needs_you", phase: "gate", round: 2, needsYouReason: "check_failed" },
				],
			}),
		);
		assertPureAsciiBox(frame, ASCII_WIDTH);
		assert.ok(frame.includes("Per-Lane Boxes (1/3 verified) -> [ ] Integration"));
		assert.ok(frame.includes("[x] e7-02"));
		assert.ok(frame.includes("APPROVED"));
		assert.ok(frame.includes("[>] e7-03"));
		assert.ok(frame.includes("[!] e7-04"));
		assert.ok(frame.includes("reason=check_failed"));
	});

	test("handles adversarial inputs and custom/clamped widths cleanly", () => {
		const adversarial = makeBaseProjection({
			runId: `run-${ADVERSARIAL_TEXT}`,
			message: `${ADVERSARIAL_TEXT} ${LONG_200_PATH}`,
			seats: [
				{
					id: "s1",
					role: "builder",
					label: ADVERSARIAL_TEXT,
					model: `model/${ADVERSARIAL_TEXT}`,
					status: "working",
					epistemic: ADVERSARIAL_TEXT,
					activity: `${ADVERSARIAL_TEXT} ${LONG_200_PATH}`,
					turn: 7,
					toolName: `Bash${ADVERSARIAL_TEXT}`,
				},
			],
		});

		assertPureAsciiBox(renderProgressFrame(adversarial), ASCII_WIDTH);
		assertPureAsciiBox(renderProgressFrame(adversarial, { width: 60 }), 60);
		// Clamped minimum width (24) and maximum width (200)
		assertPureAsciiBox(renderProgressFrame(adversarial, { width: 5 }), 24);
		assertPureAsciiBox(renderProgressFrame(adversarial, { width: 999 }), 200);
	});
});

describe("E7-02: createLiveProgressRenderer", () => {
	test("deduplicates token-only updates, emits immediately on phase/turn/tool changes, zero ANSI", () => {
		const chunks: string[] = [];
		let clock = 1000;
		const renderer = createLiveProgressRenderer({
			write: (c) => chunks.push(c),
			now: () => clock,
		});

		assert.equal(renderer.lastFingerprint(), undefined);

		const p0 = makeBaseProjection();
		assert.equal(renderer.emit(p0), true);
		assert.equal(chunks.length, 1);
		assert.equal(renderer.lastFingerprint(), progressFingerprint(p0));

		// Token & elapsedMs tick ONLY -> suppressed!
		clock += 500;
		const pTokenTick = makeBaseProjection({
			metrics: { tokens: 5000, elapsedMs: 9000, cost: 0.05 },
			seats: [
				{
					...p0.seats[0]!,
					metrics: { tokens: 5000, inputTokens: 3500, outputTokens: 1500, elapsedMs: 9000, cost: 0.05 },
				},
				p0.seats[1]!,
			],
		});
		assert.equal(renderer.emit(pTokenTick), false);
		assert.equal(chunks.length, 1);

		// Turn change -> emitted immediately!
		clock += 100;
		const pTurnChange = makeBaseProjection({
			seats: [{ ...p0.seats[0]!, turn: 4 }, p0.seats[1]!],
		});
		assert.equal(renderer.emit(pTurnChange), true);
		assert.equal(chunks.length, 2);

		// Tool change -> emitted immediately!
		clock += 100;
		const pToolChange = makeBaseProjection({
			seats: [{ ...p0.seats[0]!, turn: 4, toolName: "Bash" }, p0.seats[1]!],
		});
		assert.equal(renderer.emit(pToolChange), true);
		assert.equal(chunks.length, 3);

		// Phase change -> emitted immediately!
		clock += 100;
		const pPhaseChange = makeBaseProjection({
			phase: "gate",
			seats: [{ ...p0.seats[0]!, turn: 4, toolName: "Bash" }, p0.seats[1]!],
		});
		assert.equal(renderer.emit(pPhaseChange), true);
		assert.equal(chunks.length, 4);

		// Verify every emitted chunk is pure printable ASCII with zero ANSI escapes
		const combined = chunks.join("");
		assert.match(combined, PRINTABLE_ASCII_TEXT_RE);
		assert.ok(!combined.includes("\x1B"));
	});

	test("throttles rapid non-structural bursts under minIntervalMs, flushes pending, and bypasses on phase/force/heartbeat", () => {
		const chunks: string[] = [];
		let clock = 10_000;
		const renderer = createLiveProgressRenderer({
			write: (c) => chunks.push(c),
			minIntervalMs: 1000,
			heartbeatMs: 5000,
			now: () => clock,
		});

		const p0 = makeBaseProjection();
		assert.equal(renderer.emit(p0), true);
		assert.equal(chunks.length, 1);

		// 200ms later: non-structural activity burst -> throttled (stored as pending)
		clock += 200;
		const pBurst = makeBaseProjection({
			seats: [{ ...p0.seats[0]!, activity: "Rapid activity update" }, p0.seats[1]!],
		});
		assert.equal(renderer.emit(pBurst), false);
		assert.equal(chunks.length, 1);

		// flush() emits the pending throttled frame
		renderer.flush();
		assert.equal(chunks.length, 2);
		assert.equal(renderer.lastFingerprint(), progressFingerprint(pBurst));

		// Another burst 100ms later is throttled, then phase change 50ms later bypasses throttle immediately
		clock += 100;
		assert.equal(
			renderer.emit(
				makeBaseProjection({
					seats: [{ ...p0.seats[0]!, activity: "Another burst" }, p0.seats[1]!],
				}),
			),
			false,
		);
		clock += 50;
		const pNextPhase = makeBaseProjection({ phase: "gate" });
		assert.equal(renderer.emit(pNextPhase), true);
		assert.equal(chunks.length, 3);

		// Heartbeat after 5000ms while status === "running" with identical fingerprint
		clock += 5000;
		assert.equal(renderer.emit(pNextPhase), true);
		assert.equal(chunks.length, 4);

		// force === true emits even with identical fingerprint immediately
		assert.equal(renderer.emit(pNextPhase, true), true);
		assert.equal(chunks.length, 5);

		// When not running, heartbeat does NOT fire on identical fingerprint
		const pDone = makeBaseProjection({ phase: "done", status: "verified" });
		assert.equal(renderer.emit(pDone), true);
		assert.equal(chunks.length, 6);
		clock += 20_000;
		assert.equal(renderer.emit(pDone), false);
		assert.equal(chunks.length, 6);
	});

	test("A -> B (throttled) -> A clears pending B so flush() never emits obsolete snapshot", () => {
		const chunks: string[] = [];
		let clock = 1000;
		const renderer = createLiveProgressRenderer({
			write: (c) => chunks.push(c),
			minIntervalMs: 1000,
			now: () => clock,
		});

		const stateA = makeBaseProjection({
			seats: [{ ...makeBaseProjection().seats[0]!, activity: "State A" }],
		});
		const stateB = makeBaseProjection({
			seats: [{ ...makeBaseProjection().seats[0]!, activity: "State B" }],
		});
		const stateC = makeBaseProjection({
			seats: [{ ...makeBaseProjection().seats[0]!, activity: "State C" }],
		});

		// Emit A
		assert.equal(renderer.emit(stateA), true);
		assert.equal(chunks.length, 1);
		assert.equal(renderer.lastFingerprint(), progressFingerprint(stateA));

		// B arrives within minIntervalMs -> throttled
		clock += 200;
		assert.equal(renderer.emit(stateB), false);
		assert.equal(chunks.length, 1);

		// Latest state returns to A (with different volatile metrics) -> suppressed AND clears pending B
		clock += 200;
		assert.equal(
			renderer.emit({ ...stateA, metrics: { tokens: 9999, elapsedMs: 5000, cost: 0.9 } }),
			false,
		);
		assert.equal(chunks.length, 1);

		// flush() must be a no-op and MUST NOT emit obsolete B
		clock += 2000;
		renderer.flush();
		assert.equal(chunks.length, 1);
		assert.equal(renderer.lastFingerprint(), progressFingerprint(stateA));
		assert.ok(!chunks[0]!.includes("State B"));

		// A -> B (throttled) -> C (throttled) -> flush() emits latest C, never B
		assert.equal(renderer.emit(stateB), true); // >= 1000ms since last emit
		assert.equal(chunks.length, 2);
		clock += 100;
		assert.equal(renderer.emit(stateA), false); // throttled
		clock += 100;
		assert.equal(renderer.emit(stateC), false); // overwrites pending with C
		renderer.flush();
		assert.equal(chunks.length, 3);
		assert.equal(renderer.lastFingerprint(), progressFingerprint(stateC));
		assert.ok(chunks[2]!.includes("State C"));
	});
});

describe("E7-02: renderPlanPreviewAscii", () => {
	test("renders mode, cwd, git, planHash, taskSha256, seats with substitutions, lanes, checkCommand, warnings, and blocked", () => {
		const preview: PlanPreview = {
			version: 1,
			mode: "parallel_lanes",
			cwd: LONG_200_PATH,
			isGit: true,
			planHash: "sha256:abcdef0123456789",
			taskSha256: "sha256:9876543210fedcba",
			checkCommand: "./scripts/check.sh",
			owns: ["extensions/pi-factory/cli/ascii.ts", "tests/cli-ascii.test.ts"],
			seats: [
				{
					role: "builder",
					label: "builder",
					requested: "cpro/claude-opus-4",
					resolved: "openai-codex/gpt-5",
					family: "openai",
					substituted: true,
					reason: "quota exhausted on anthropic",
				},
				{
					role: "reviewer",
					label: "correctness",
					resolved: "cpro/claude-sonnet-4",
					family: "anthropic",
				},
			],
			lanes: [
				{
					id: "e7-02",
					owns: ["extensions/pi-factory/cli/ascii.ts", "tests/cli-ascii.test.ts"],
					checkCommand: "./scripts/check.sh",
					builderModel: "openai-codex/gpt-5",
					lenses: ["correctness", "security"],
				},
			],
			warnings: [`Dirty tree detected: ${ADVERSARIAL_TEXT}`],
			blocked: "Active repo lease held by pid 4242",
		};

		const out = renderPlanPreviewAscii(preview);
		assertPureAsciiBox(out, ASCII_WIDTH);
		const flat = flattenBoxText(out);
		assert.ok(flat.includes("PLAN PREVIEW [parallel_lanes]"));
		assert.ok(flat.includes("sha256:abcdef0123456789"));
		assert.ok(flat.includes("sha256:9876543210fedcba"));
		assert.ok(flat.includes("SUBSTITUTED from cpro/claude-opus-4"));
		assert.ok(flat.includes("quota exhausted on anthropic"));
		assert.ok(flat.includes("e7-02"));
		assert.ok(flat.includes("./scripts/check.sh"));
		assert.ok(out.includes("WARNINGS (1)"));
		assert.ok(out.includes("BLOCKED"));
		assert.ok(flat.includes("Active repo lease held by pid 4242"));
	});
});

describe("E7-02: renderRunOutputAscii", () => {
	test("delegates cleanly to renderPlanPreviewAscii when output.preview is present", () => {
		const preview: PlanPreview = {
			version: 1,
			mode: "council",
			cwd: "/repo",
			isGit: true,
			planHash: "plan-1",
			taskSha256: "task-1",
			seats: [{ role: "council", label: "seat-a", resolved: "cpro/claude-sonnet-4", family: "anthropic" }],
			warnings: [],
		};
		const output: CliRunOutput = {
			ok: true,
			exitCode: EXIT_CODE.OK,
			mode: "council",
			preview,
		};

		assert.equal(renderRunOutputAscii(output), renderPlanPreviewAscii(preview));
	});

	test("renders final summary with lanes, worktree, councilReportPath, openFindings (no invented line numbers)", () => {
		const output: CliRunOutput = {
			ok: false,
			exitCode: EXIT_CODE.NEEDS_YOU,
			mode: "parallel_lanes",
			runId: "run-99",
			runDir: "/tmp/runs/run-99",
			status: "needs_you",
			needsYouReason: "blocking_findings",
			councilReportPath: "/tmp/runs/run-99/council.md",
			worktreePath: "/tmp/worktrees/lane-e7-02",
			worktreeBranch: "factory/lane-e7-02",
			lanes: [
				{
					id: "e7-02",
					status: "needs_you",
					phase: "review",
					round: 2,
					verdict: "REQUEST_CHANGES",
					needsYouReason: "blocking_findings",
					openFindings: [
						{
							severity: "P1",
							title: "Missing width clamp",
							file: "extensions/pi-factory/cli/ascii.ts",
							lens: "correctness",
						},
					],
				},
			],
			openFindings: [
				{
					severity: "P1",
					title: `Missing width clamp ${ADVERSARIAL_TEXT}`,
					file: "extensions/pi-factory/cli/ascii.ts",
					lens: "correctness",
					detail: "Clamp width cleanly for narrow terminals.",
				},
			],
			summary: "1 blocking finding remains after round 2.",
		};

		const out = renderRunOutputAscii(output);
		assertPureAsciiBox(out, ASCII_WIDTH);
		const flat = flattenBoxText(out);
		assert.ok(out.includes("exit:3"));
		assert.ok(out.includes("run-99"));
		assert.ok(out.includes("blocking_findings"));
		assert.ok(out.includes("/tmp/runs/run-99/council.md"));
		assert.ok(out.includes("/tmp/worktrees/lane-e7-02"));
		assert.ok(out.includes("factory/lane-e7-02"));
		assert.ok(out.includes("[P1]"));
		assert.ok(flat.includes("correctness | extensions/pi-factory/cli/ascii.ts"));
		// Never invent line numbers like file.ts:1 or L1
		assert.ok(!/ascii\.ts:\d+/.test(out));
	});
});

describe("E7-02: renderInspectAscii", () => {
	function makeInspectResult(withStaleLease: boolean): InspectResult {
		return {
			version: 1,
			cwd: "/repo",
			repoRoot: "/repo",
			runId: "run-inspect-1",
			runDir: "/home/user/.pi/agent/factory-runs/repo/run-inspect-1",
			mode: "build_review",
			status: "running",
			phase: "review",
			round: 2,
			message: `Inspecting ${ADVERSARIAL_TEXT}`,
			councilReportPath: "/tmp/council.md",
			worktreePath: "/tmp/wt-1",
			worktreeBranch: "factory/wt-1",
			changedPaths: ["extensions/pi-factory/cli/ascii.ts", LONG_200_PATH],
			openFindings: [
				{
					severity: "P0",
					title: "ANSI sequence leaked",
					file: "extensions/pi-factory/cli/ascii.ts",
					lens: "security",
				},
			],
			lanes: [
				{
					id: "lane-1",
					status: "verified",
					phase: "done",
					round: 1,
					verdict: "APPROVED",
					openFindings: [],
				},
			],
			seats: [
				{
					id: "builder-1",
					label: "builder",
					model: "cpro/claude-sonnet-4",
					status: "working",
					epistemic: "editing",
					activity: "Patching renderer",
					turn: 6,
					toolName: "Edit",
				},
			],
			...(withStaleLease
				? {
						staleLease: {
							version: 1,
							repoRoot: "/repo",
							repoSlug: "repo-deadbeef",
							pid: 99999,
							startedAt: "2026-12-16T10:00:00Z",
							mode: "build_review",
							runId: "run-old-crash",
							activeWorktreePaths: ["/tmp/wt-stale"],
						},
					}
				: {}),
		};
	}

	test("renders inspect result without staleLease", () => {
		const out = renderInspectAscii(makeInspectResult(false));
		assertPureAsciiBox(out, ASCII_WIDTH);
		assert.ok(out.includes("PI-FACTORY INSPECT [build_review]"));
		assert.ok(out.includes("run-inspect-1"));
		assert.ok(out.includes("t6 Edit"));
		assert.ok(out.includes("CHANGED PATHS (2)"));
		assert.ok(out.includes("OPEN FINDINGS (1)"));
		assert.ok(!out.includes("STALE LEASE"));
	});

	test("renders prominent warning block when staleLease is present", () => {
		const out = renderInspectAscii(makeInspectResult(true));
		assertPureAsciiBox(out, ASCII_WIDTH);
		assert.ok(out.includes("WARNING: STALE LEASE DETECTED"));
		assert.ok(out.includes("pid=99999"));
		assert.ok(out.includes("runId=run-old-crash"));
		assert.ok(out.includes("/tmp/wt-stale"));
	});
});

describe("E7-02: renderErrorAscii", () => {
	test("renders clean 78-col error box with exitCode, code, message, and optional detail", () => {
		const err: CliErrorEnvelope = {
			ok: false,
			exitCode: EXIT_CODE.BUSY,
			code: "REPO_BUSY",
			message: `Another factory run is active ${ADVERSARIAL_TEXT}`,
			detail: `Lease held at ${LONG_200_PATH}`,
		};
		const out = renderErrorAscii(err);
		assertPureAsciiBox(out, ASCII_WIDTH);
		assert.ok(out.includes("PI-FACTORY ERROR"));
		assert.ok(out.includes("exit:5"));
		assert.ok(out.includes("code:REPO_BUSY"));
		assert.ok(out.includes("Another factory run is active"));
		assert.ok(out.includes("detail:"));
	});
});

describe("E7-02: narrow-width content preservation", () => {
	function joinWrappedNonHeaderChars(box: string): string {
		return box
			.split("\n")
			.filter((l) => l.startsWith("| ") && l.endsWith(" |"))
			.map((l) => l.slice(2, -2).trim())
			.join("");
	}

	test("width 24 preserves full councilReportPath, worktreePath, and long paths without dropping characters", () => {
		const path1 = "/abcdefghijklmno";
		const path2 = "/0123456789abcdefghijklmnopqrstuvwxyz/nested/file.ts";

		const runOut = renderRunOutputAscii(
			{
				ok: true,
				exitCode: EXIT_CODE.OK,
				mode: "council",
				runId: "run-narrow",
				councilReportPath: path1,
				worktreePath: path2,
			},
			{ width: 24 },
		);
		assertPureAsciiBox(runOut, 24);
		const joinedRun = joinWrappedNonHeaderChars(runOut);
		assert.ok(joinedRun.includes(path1), `expected full ${path1} in narrow render:\n${runOut}`);
		assert.ok(joinedRun.includes(path2), `expected full ${path2} in narrow render:\n${runOut}`);

		const inspectOut = renderInspectAscii(
			{
				version: 1,
				cwd: "/repo",
				repoRoot: "/repo",
				runId: "run-narrow",
				runDir: "/runs/narrow",
				mode: "build_review",
				status: "running",
				phase: "build",
				round: 1,
				councilReportPath: path1,
				worktreePath: path2,
				openFindings: [],
				seats: [],
			},
			{ width: 24 },
		);
		assertPureAsciiBox(inspectOut, 24);
		const joinedInspect = joinWrappedNonHeaderChars(inspectOut);
		assert.ok(joinedInspect.includes(path1), `expected full ${path1} in narrow inspect:\n${inspectOut}`);
		assert.ok(joinedInspect.includes(path2), `expected full ${path2} in narrow inspect:\n${inspectOut}`);

		const previewOut = renderPlanPreviewAscii(
			{
				version: 1,
				mode: "build_review",
				cwd: path2,
				isGit: true,
				planHash: "sha256:0123456789abcdef0123456789abcdef",
				taskSha256: "sha256:fedcba9876543210fedcba9876543210",
				checkCommand: "./scripts/check.sh",
				seats: [],
				warnings: [],
			},
			{ width: 24 },
		);
		assertPureAsciiBox(previewOut, 24);
		const joinedPreview = joinWrappedNonHeaderChars(previewOut);
		assert.ok(joinedPreview.includes(path2), `expected full ${path2} in narrow preview:\n${previewOut}`);
		assert.ok(joinedPreview.includes("sha256:0123456789abcdef0123456789abcdef"));
		assert.ok(joinedPreview.includes("sha256:fedcba9876543210fedcba9876543210"));

		const errOut = renderErrorAscii(
			{
				ok: false,
				exitCode: EXIT_CODE.ERROR,
				code: "INTERNAL",
				message: "Failure at path",
				detail: path2,
			},
			{ width: 24 },
		);
		assertPureAsciiBox(errOut, 24);
		assert.ok(joinWrappedNonHeaderChars(errOut).includes(path2));
	});
});

describe("E7-02: isolation & zero-host-import invariant", () => {
	test("extensions/pi-factory/cli/ascii.ts imports only ./types.ts and zero host/sibling modules", () => {
		const src = fs.readFileSync(
			path.resolve(process.cwd(), "extensions/pi-factory/cli/ascii.ts"),
			"utf8",
		);
		const imports = [...src.matchAll(/^\s*import\b[\s\S]*?\bfrom\s+["']([^"']+)["']/gm)].map((m) => m[1]);
		assert.deepEqual(imports, ["./types.ts"]);
		assert.ok(!/\brequire\s*\(/.test(src), "must not use require()");
		assert.ok(!/\bimport\s*\(/.test(src), "must not use dynamic import()");
	});
});
