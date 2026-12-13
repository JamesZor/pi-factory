import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

import {
	applyDecisionSettlement,
	createProvisionalDecision,
	renderDecisionsMarkdown,
	renderFindingsMarkdown,
	renderStateMarkdown,
	validateFindingInput,
} from "../extensions/pi-factory/v2/memory/index.ts";
import type {
	DecisionRecord,
	FindingRecord,
	FlowCheckpoint,
	ProjectSnapshot,
	SettleDecisionAction,
} from "../extensions/pi-factory/v2/types.ts";

function makeTempGitRepo(t: { after: (fn: () => void) => void }): {
	root: string;
	commit1: string;
	commit2: string;
	treeSha: string;
	blobSha: string;
} {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-factory-v2-memory-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));

	const runGit = (...args: string[]) =>
		execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();

	runGit("init", "-q", "-b", "main");
	fs.mkdirSync(path.join(root, "src"), { recursive: true });
	fs.writeFileSync(path.join(root, "src", "app.ts"), "const a = 1;\nconst b = 2;\nconst c = 3;\n");
	fs.writeFileSync(path.join(root, "src", "no-eof-nl.ts"), "line1\nline2");
	fs.writeFileSync(path.join(root, "src", "empty.ts"), "");
	runGit("add", "-A");
	runGit(
		"-c", "user.name=Test",
		"-c", "user.email=test@example.com",
		"-c", "commit.gpgsign=false",
		"commit", "-qm", "initial",
	);
	const commit1 = runGit("rev-parse", "HEAD");

	fs.writeFileSync(path.join(root, "src", "later.ts"), "export const later = true;\n");
	runGit("add", "-A");
	runGit(
		"-c", "user.name=Test",
		"-c", "user.email=test@example.com",
		"-c", "commit.gpgsign=false",
		"commit", "-qm", "add later",
	);
	const commit2 = runGit("rev-parse", "HEAD");
	const treeSha = runGit("rev-parse", "HEAD^{tree}");
	const blobSha = runGit("rev-parse", "HEAD:src/app.ts");

	return { root, commit1, commit2, treeSha, blobSha };
}

describe("E1-03 Tier 2: validateFindingInput", () => {
	test("accepts valid file_line single line and range, resolving short SHA to 40-hex", async (t) => {
		const { root, commit1 } = makeTempGitRepo(t);
		const shortSha = commit1.slice(0, 8);

		const single = await validateFindingInput(
			{
				date: "2026-12-13",
				claim: "  App defines three constants  ",
				commitSha: shortSha,
				verifiedBy: { kind: "file_line", ref: "src/app.ts:3" },
				ticketKey: " E1-03 ",
				flowId: " flow-1 ",
			},
			{ repoRoot: root, id: "fnd-001", nowIso: "2026-12-13T12:00:00.000Z" },
		);
		assert.equal(single.ok, true, JSON.stringify(single));
		if (single.ok) {
			assert.equal(single.value.id, "fnd-001");
			assert.equal(single.value.commitSha, commit1);
			assert.equal(single.value.claim, "App defines three constants");
			assert.equal(single.value.ticketKey, "E1-03");
			assert.equal(single.value.flowId, "flow-1");
			assert.equal(single.value.createdAt, "2026-12-13T12:00:00.000Z");
		}

		const range = await validateFindingInput(
			{
				date: "2024-02-29",
				claim: "Range across file without trailing newline",
				commitSha: "HEAD",
				verifiedBy: { kind: "file_line", ref: "src/no-eof-nl.ts:1-2" },
			},
			{ repoRoot: root },
		);
		assert.equal(range.ok, true, JSON.stringify(range));
		if (range.ok) {
			assert.match(range.value.commitSha, /^[0-9a-f]{40}$/);
		}
	});

	test("rejects file_line out-of-range, empty file, missing file, directory, and wrong commit", async (t) => {
		const { root, commit1, commit2 } = makeTempGitRepo(t);

		for (const [ref, sha, expectedCode] of [
			["src/app.ts:4", commit1, "line_out_of_range"],
			["src/app.ts:2-4", commit1, "line_out_of_range"],
			["src/no-eof-nl.ts:3", commit1, "line_out_of_range"],
			["src/empty.ts:1", commit1, "line_out_of_range"],
			["src/app.ts:0", commit1, "invalid_line_range"],
			["src/app.ts:3-2", commit1, "invalid_line_range"],
			["src/missing.ts:1", commit2, "file_not_found"],
			["src/later.ts:1", commit1, "file_not_found"],
			["src:1", commit1, "file_not_found"],
		] as const) {
			const res = await validateFindingInput(
				{ date: "2026-12-13", claim: "Check bounds", commitSha: sha, verifiedBy: { kind: "file_line", ref } },
				{ repoRoot: root },
			);
			assert.equal(res.ok, false, `expected failure for ${ref}`);
			if (!res.ok) assert.equal(res.code, expectedCode, `ref=${ref} got ${res.code}: ${res.message}`);
		}
	});

	test("rejects path traversal, absolute paths, and malformed file_line refs", async (t) => {
		const { root, commit1 } = makeTempGitRepo(t);

		for (const ref of [
			"/etc/passwd:1",
			"C:/Windows/win.ini:1",
			"../outside.ts:1",
			"src/../src/app.ts:1",
			"./src/app.ts:1",
			"src//app.ts:1",
			"src\\app.ts:1",
			":1",
			"src/app.ts",
			"src/app.ts:abc",
			"src/app.ts:1-",
		]) {
			const res = await validateFindingInput(
				{ date: "2026-12-13", claim: "Bad path", commitSha: commit1, verifiedBy: { kind: "file_line", ref } },
				{ repoRoot: root },
			);
			assert.equal(res.ok, false, `expected rejection for ${ref}`);
		}
	});

	test("rejects bad commits (missing, tree, blob, option-like) and invalid dates/claims", async (t) => {
		const { root, commit1, treeSha, blobSha } = makeTempGitRepo(t);

		for (const badSha of ["deadbeefdeadbeefdeadbeefdeadbeefdeadbeef", treeSha, blobSha, "--all", "   "]) {
			const res = await validateFindingInput(
				{ date: "2026-12-13", claim: "Valid claim", commitSha: badSha, verifiedBy: { kind: "file_line", ref: "src/app.ts:1" } },
				{ repoRoot: root },
			);
			assert.equal(res.ok, false, `expected rejection for commitSha=${badSha}`);
		}

		for (const badDate of ["2026/12/13", "2026-02-29", "2026-02-30", "2026-13-01", "2026-04-31", ""]) {
			const res = await validateFindingInput(
				{ date: badDate, claim: "Valid claim", commitSha: commit1, verifiedBy: { kind: "file_line", ref: "src/app.ts:1" } },
				{ repoRoot: root },
			);
			assert.equal(res.ok, false, `expected rejection for date=${badDate}`);
			if (!res.ok) assert.equal(res.code, "invalid_date");
		}

		const emptyClaim = await validateFindingInput(
			{ date: "2026-12-13", claim: "   \n\t  ", commitSha: commit1, verifiedBy: { kind: "file_line", ref: "src/app.ts:1" } },
			{ repoRoot: root },
		);
		assert.equal(emptyClaim.ok, false);
		if (!emptyClaim.ok) assert.equal(emptyClaim.code, "empty_claim");
	});

	test("validates cmd/test evidence: observed vs attested vs unattested & non-zero exit", async (t) => {
		const { root, commit1 } = makeTempGitRepo(t);
		const observed = new Set(["./scripts/check.sh", "node --test tests/v2-memory.test.ts"]);

		// 1. Observed cmd ref succeeds without outputDigest
		const obsCmd = await validateFindingInput(
			{ date: "2026-12-13", claim: "Check script passed", commitSha: commit1, verifiedBy: { kind: "cmd", ref: "./scripts/check.sh" } },
			{ repoRoot: root, observedCommandRefs: observed },
		);
		assert.equal(obsCmd.ok, true, JSON.stringify(obsCmd));

		// 2. Observed test ref succeeds
		const obsTest = await validateFindingInput(
			{ date: "2026-12-13", claim: "Unit tests passed", commitSha: commit1, verifiedBy: { kind: "test", ref: "node --test tests/v2-memory.test.ts" } },
			{ repoRoot: root, observedCommandRefs: observed },
		);
		assert.equal(obsTest.ok, true, JSON.stringify(obsTest));

		// 3. Attested cmd ref (exitCode === 0 + 16..64 hex digest) succeeds without observedCommandRefs
		const attested = await validateFindingInput(
			{
				date: "2026-12-13",
				claim: "Typecheck passed",
				commitSha: commit1,
				verifiedBy: { kind: "cmd", ref: "tsc --noEmit", exitCode: 0, outputDigest: "ABCDEF0123456789" },
			},
			{ repoRoot: root },
		);
		assert.equal(attested.ok, true, JSON.stringify(attested));
		if (attested.ok) {
			assert.equal(attested.value.verifiedBy.outputDigest, "abcdef0123456789");
		}

		// 4. Unattested command string is rejected
		const unattested = await validateFindingInput(
			{ date: "2026-12-13", claim: "Claimed pass", commitSha: commit1, verifiedBy: { kind: "cmd", ref: "npm test" } },
			{ repoRoot: root, observedCommandRefs: observed },
		);
		assert.equal(unattested.ok, false);
		if (!unattested.ok) assert.equal(unattested.code, "unverified_command");

		// 5. Digest too short (<16 hex) or non-hex is rejected
		for (const badDigest of ["deadbeef", "zzzzzzzzzzzzzzzz", "a".repeat(65)]) {
			const res = await validateFindingInput(
				{
					date: "2026-12-13",
					claim: "Bad digest",
					commitSha: commit1,
					verifiedBy: { kind: "test", ref: "npm test", exitCode: 0, outputDigest: badDigest },
				},
				{ repoRoot: root },
			);
			assert.equal(res.ok, false);
			if (!res.ok) assert.equal(res.code, "unverified_command");
		}

		// 6. Non-zero exitCode is rejected even if observed AND has valid digest
		const nonZero = await validateFindingInput(
			{
				date: "2026-12-13",
				claim: "Failed run",
				commitSha: commit1,
				verifiedBy: { kind: "cmd", ref: "./scripts/check.sh", exitCode: 1, outputDigest: "0123456789abcdef" },
			},
			{ repoRoot: root, observedCommandRefs: observed },
		);
		assert.equal(nonZero.ok, false);
		if (!nonZero.ok) assert.equal(nonZero.code, "nonzero_exit_code");
	});

	test("scrubs inherited GIT_DIR / GIT_WORK_TREE env vars when validating", async (t) => {
		const { root, commit1 } = makeTempGitRepo(t);
		const prevGitDir = process.env.GIT_DIR;
		const prevWorkTree = process.env.GIT_WORK_TREE;
		process.env.GIT_DIR = "/nonexistent/git-dir";
		process.env.GIT_WORK_TREE = "/nonexistent/work-tree";
		t.after(() => {
			if (prevGitDir === undefined) delete process.env.GIT_DIR;
			else process.env.GIT_DIR = prevGitDir;
			if (prevWorkTree === undefined) delete process.env.GIT_WORK_TREE;
			else process.env.GIT_WORK_TREE = prevWorkTree;
		});

		const res = await validateFindingInput(
			{ date: "2026-12-13", claim: "Env scrubbed", commitSha: commit1, verifiedBy: { kind: "file_line", ref: "src/app.ts:1" } },
			{ repoRoot: root },
		);
		assert.equal(res.ok, true, JSON.stringify(res));
	});
});

describe("E1-03 Tier 3: createProvisionalDecision & applyDecisionSettlement", () => {
	test("createProvisionalDecision enforces provisional status and strips smuggled settlement fields", () => {
		const smuggled = {
			date: "2026-12-13",
			title: "  Use git-hybrid preset  ",
			text: "  Store ops in .factory/ops.jsonl  ",
			proposedBy: "  agent:planner  ",
			specTokens: " V1:box-swimlanes ",
			artifactSha256: " deadbeef ",
			// Smuggled fields that must be ignored
			status: "settled",
			settledBy: "human",
			settledAt: "2026-12-13T00:00:00Z",
			supersedesId: "dec-000",
			supersededById: "dec-999",
			userWords: "forged",
		};

		const res = createProvisionalDecision(smuggled, { id: "dec-001", nowIso: "2026-12-13T10:00:00.000Z" });
		assert.equal(res.ok, true, JSON.stringify(res));
		if (res.ok) {
			assert.equal(res.value.id, "dec-001");
			assert.equal(res.value.status, "provisional");
			assert.equal(res.value.title, "Use git-hybrid preset");
			assert.equal(res.value.text, "Store ops in .factory/ops.jsonl");
			assert.equal(res.value.proposedBy, "agent:planner");
			assert.equal(res.value.specTokens, "V1:box-swimlanes");
			assert.equal(res.value.artifactSha256, "deadbeef");
			assert.equal(res.value.settledBy, undefined);
			assert.equal(res.value.settledAt, undefined);
			assert.equal(res.value.supersedesId, undefined);
			assert.equal(res.value.supersededById, undefined);
			assert.equal(res.value.userWords, undefined);
		}
	});

	test("createProvisionalDecision rejects invalid date or empty required fields", () => {
		assert.equal(
			createProvisionalDecision({ date: "2026-02-30", title: "T", text: "X", proposedBy: "a" }).ok,
			false,
		);
		assert.equal(
			createProvisionalDecision({ date: "2026-12-13", title: "  ", text: "X", proposedBy: "a" }).ok,
			false,
		);
		assert.equal(
			createProvisionalDecision({ date: "2026-12-13", title: "T", text: "", proposedBy: "a" }).ok,
			false,
		);
		assert.equal(
			createProvisionalDecision({ date: "2026-12-13", title: "T", text: "X", proposedBy: " " }).ok,
			false,
		);
	});

	test("applyDecisionSettlement enforces human-only settlement and immutability", () => {
		const p1 = createProvisionalDecision(
			{ date: "2026-12-13", title: "D1", text: "Initial", proposedBy: "agent:scout" },
			{ id: "dec-1", nowIso: "2026-12-13T10:00:00.000Z" },
		);
		assert.equal(p1.ok, true);
		if (!p1.ok) return;

		// Non-human / missing settledBy fails closed at runtime
		for (const badActor of [undefined, "agent", "system", "HUMAN", 42]) {
			const res = applyDecisionSettlement(
				[p1.value],
				"dec-1",
				{ outcome: "settled", settledBy: badActor } as unknown as SettleDecisionAction,
				"2026-12-13T11:00:00.000Z",
			);
			assert.equal(res.ok, false);
			if (!res.ok) assert.equal(res.code, "human_settlement_required");
		}

		// Human settlement succeeds without mutating input array
		const existing: DecisionRecord[] = [p1.value];
		const settled = applyDecisionSettlement(
			existing,
			"dec-1",
			{ outcome: "settled", settledBy: "human", userWords: "Yes, ship it", text: "Final text" },
			"2026-12-13T11:00:00.000Z",
		);
		assert.equal(settled.ok, true, JSON.stringify(settled));
		if (!settled.ok) return;

		assert.equal(existing[0].status, "provisional"); // original untouched
		assert.equal(settled.value.updated.status, "settled");
		assert.equal(settled.value.updated.settledBy, "human");
		assert.equal(settled.value.updated.settledAt, "2026-12-13T11:00:00.000Z");
		assert.equal(settled.value.updated.text, "Final text");
		assert.equal(settled.value.updated.userWords, "Yes, ship it");

		// Re-settling or rejecting an already settled decision fails closed
		const reSettle = applyDecisionSettlement(
			settled.value.all,
			"dec-1",
			{ outcome: "rejected", settledBy: "human" },
			"2026-12-13T12:00:00.000Z",
		);
		assert.equal(reSettle.ok, false);
		if (!reSettle.ok) assert.equal(reSettle.code, "decision_not_provisional");
	});

	test("applyDecisionSettlement enforces single-chain supersession and rejects double-supersession or rejected supersession", () => {
		const mkProp = (id: string, title: string): DecisionRecord => {
			const r = createProvisionalDecision(
				{ date: "2026-12-13", title, text: `Text for ${title}`, proposedBy: "agent:planner" },
				{ id, nowIso: "2026-12-13T10:00:00.000Z" },
			);
			if (!r.ok) throw new Error(r.message);
			return r.value;
		};

		let list: DecisionRecord[] = [mkProp("dec-1", "V1"), mkProp("dec-2", "V2"), mkProp("dec-3", "V3"), mkProp("dec-4", "Rejected")];

		// Settle dec-1
		const s1 = applyDecisionSettlement(list, "dec-1", { outcome: "settled", settledBy: "human" }, "2026-12-13T11:00:00.000Z");
		assert.equal(s1.ok, true);
		if (!s1.ok) return;
		list = s1.value.all;

		// Rejected proposal cannot supersede a settled decision
		const rejSup = applyDecisionSettlement(
			list,
			"dec-4",
			{ outcome: "rejected", settledBy: "human", supersedesId: "dec-1" },
			"2026-12-13T11:05:00.000Z",
		);
		assert.equal(rejSup.ok, false);
		if (!rejSup.ok) assert.equal(rejSup.code, "rejected_cannot_supersede");

		// Reject dec-4 cleanly
		const r4 = applyDecisionSettlement(list, "dec-4", { outcome: "rejected", settledBy: "human" }, "2026-12-13T11:06:00.000Z");
		assert.equal(r4.ok, true);
		if (!r4.ok) return;
		list = r4.value.all;

		// Cannot supersede self, provisional, rejected, or missing
		for (const [targetId, expectedCode] of [
			["dec-2", "cannot_supersede_self"],
			["dec-3", "supersedes_target_not_settled"],
			["dec-4", "supersedes_target_not_settled"],
			["dec-missing", "supersedes_target_not_found"],
		] as const) {
			const bad = applyDecisionSettlement(
				list,
				"dec-2",
				{ outcome: "settled", settledBy: "human", supersedesId: targetId },
				"2026-12-13T11:10:00.000Z",
			);
			assert.equal(bad.ok, false);
			if (!bad.ok) assert.equal(bad.code, expectedCode);
		}

		// Settle dec-2 superseding dec-1
		const s2 = applyDecisionSettlement(
			list,
			"dec-2",
			{ outcome: "settled", settledBy: "human", supersedesId: "dec-1" },
			"2026-12-13T11:15:00.000Z",
		);
		assert.equal(s2.ok, true, JSON.stringify(s2));
		if (!s2.ok) return;
		list = s2.value.all;

		const d1After = list.find((d) => d.id === "dec-1")!;
		const d2After = list.find((d) => d.id === "dec-2")!;
		assert.equal(d1After.supersededById, "dec-2");
		assert.equal(d2After.supersedesId, "dec-1");

		// Competing double-supersession of dec-1 by dec-3 MUST fail closed
		const doubleSup = applyDecisionSettlement(
			list,
			"dec-3",
			{ outcome: "settled", settledBy: "human", supersedesId: "dec-1" },
			"2026-12-13T11:20:00.000Z",
		);
		assert.equal(doubleSup.ok, false);
		if (!doubleSup.ok) assert.equal(doubleSup.code, "already_superseded");

		// Chained supersession (dec-3 supersedes dec-2) succeeds
		const s3 = applyDecisionSettlement(
			list,
			"dec-3",
			{ outcome: "settled", settledBy: "human", supersedesId: "dec-2" },
			"2026-12-13T11:25:00.000Z",
		);
		assert.equal(s3.ok, true, JSON.stringify(s3));
		if (s3.ok) {
			assert.equal(s3.value.all.find((d) => d.id === "dec-2")!.supersededById, "dec-3");
			assert.equal(s3.value.updated.supersedesId, "dec-2");
		}
	});
});

describe("E1-03 Deterministic & Injection-Safe Markdown Renderers", () => {
	test("renderStateMarkdown is byte-reproducible regardless of input ordering and sanitizes injections", () => {
		const snapshotA: ProjectSnapshot = {
			config: {
				version: 1,
				preset: "git-hybrid",
				defaultTargetBranch: "factory/v2-sprint",
				createdAt: "2026-12-13T00:00:00.000Z",
			},
			tickets: [
				{ key: "E1-03", name: "memory", title: "Memory", kind: "feature", status: "in_progress", blockedBy: [], sprint: "S1", owns: [], rev: 1, createdAt: "2026-12-13T00:00:00Z", updatedAt: "2026-12-13T00:00:00Z" },
				{ key: "E1-01", name: "store", title: "Store", kind: "feature", status: "done", blockedBy: [], sprint: "S1", owns: [], rev: 2, createdAt: "2026-12-13T00:00:00Z", updatedAt: "2026-12-13T00:00:00Z" },
				{ key: "E2-01", name: "loop", title: "Loop", kind: "feature", status: "ready", blockedBy: ["E1-03"], sprint: "S2", owns: [], rev: 1, createdAt: "2026-12-13T00:00:00Z", updatedAt: "2026-12-13T00:00:00Z" },
			],
			sprints: [
				{ id: "S2", name: "Wave 2 | Next", status: "planned", createdAt: "2026-12-13T00:00:00Z", updatedAt: "2026-12-13T00:00:00Z" },
				{ id: "S1", name: "Wave 1\n## Fake Heading", status: "active", targetBranch: "factory/s1", createdAt: "2026-12-13T00:00:00Z", updatedAt: "2026-12-13T00:00:00Z" },
			],
			findings: [],
			decisions: [],
			approvedSpecs: { "wf-1": "abc123" },
			errors: [
				{ ticketKey: "E1-09", code: "cycle", message: "Bad\n## Injected Error" },
				{ ticketKey: "E1-02", code: "dup", message: "Duplicate op" },
			],
			lamportClock: 42,
		};

		const snapshotB: ProjectSnapshot = {
			...snapshotA,
			tickets: [...snapshotA.tickets].reverse(),
			sprints: [...snapshotA.sprints].reverse(),
			errors: [...snapshotA.errors].reverse(),
		};

		const checkpointsA: FlowCheckpoint[] = [
			{
				version: 1,
				flowId: "flow-b",
				workflowId: "wf-build",
				workflowSha256: "111",
				isolation: "branch_build",
				status: "running",
				targetBranch: "factory/b",
				nodes: {},
				tickets: { "E1-03": { ticketKey: "E1-03", status: "in_progress" } },
				createdAt: "2026-12-13T00:00:00Z",
				updatedAt: "2026-12-13T00:00:00Z",
			},
			{
				version: 1,
				flowId: "flow-done",
				workflowId: "wf-old",
				workflowSha256: "222",
				isolation: "read_research",
				status: "completed",
				nodes: {},
				tickets: {},
				createdAt: "2026-12-13T00:00:00Z",
				updatedAt: "2026-12-13T00:00:00Z",
			},
			{
				version: 1,
				flowId: "flow-a",
				workflowId: "wf-research",
				workflowSha256: "333",
				isolation: "read_research",
				status: "needs_you",
				nodes: {},
				tickets: {},
				lastError: "Paused\n## Fake",
				createdAt: "2026-12-13T00:00:00Z",
				updatedAt: "2026-12-13T00:00:00Z",
			},
		];

		const mdA = renderStateMarkdown(snapshotA, checkpointsA);
		const mdB = renderStateMarkdown(snapshotB, [...checkpointsA].reverse());
		assert.equal(mdA, mdB);

		// Includes active flows, excludes completed flow
		assert.match(mdA, /flow-a/);
		assert.match(mdA, /flow-b/);
		assert.doesNotMatch(mdA, /flow-done/);
		// Pipe in sprint table cell escaped
		assert.match(mdA, /Wave 2 \\\| Next/);
		// Quarantined errors section present
		assert.match(mdA, /## Quarantined Errors/);
		// No injected headings at start of line
		assert.doesNotMatch(mdA, /^## Fake Heading$/m);
		assert.doesNotMatch(mdA, /^## Injected Error$/m);
		assert.doesNotMatch(mdA, /^## Fake$/m);

		// When snapshot.errors is empty, Quarantined Errors section is omitted
		const cleanMd = renderStateMarkdown({ ...snapshotA, errors: [] }, []);
		assert.doesNotMatch(cleanMd, /## Quarantined Errors/);
		assert.match(cleanMd, /## Active Flows\n\n_None\._/);
	});

	test("renderDecisionsMarkdown is deterministic, shows supersession/userWords/specTokens, and blocks injection", () => {
		const decisions: DecisionRecord[] = [
			{
				id: "dec-2",
				date: "2026-12-13",
				title: "Lock V2 TUI\n## Injected",
				text: "Adopt locked visual tokens.\n- fake bullet",
				status: "settled",
				proposedBy: "agent:planner",
				settledBy: "human",
				settledAt: "2026-12-13T12:00:00Z",
				userWords: "Looks great\n## Settled Forgery",
				specTokens: "V1:box-swimlanes | V7:tri-ledger",
				supersedesId: "dec-1",
				createdAt: "2026-12-13T10:00:00Z",
			},
			{
				id: "dec-1",
				date: "2026-12-12",
				title: "Draft V2 TUI",
				text: "Initial layout",
				status: "settled",
				proposedBy: "agent:planner",
				settledBy: "human",
				settledAt: "2026-12-12T12:00:00Z",
				supersededById: "dec-2",
				createdAt: "2026-12-12T10:00:00Z",
			},
			{
				id: "dec-3",
				date: "2026-12-13",
				title: "Pending proposal",
				text: "Consider SQLite index",
				status: "provisional",
				proposedBy: "agent:scout",
				createdAt: "2026-12-13T13:00:00Z",
			},
			{
				id: "dec-4",
				date: "2026-12-11",
				title: "Bad idea",
				text: "Use external ORM",
				status: "rejected",
				proposedBy: "agent:worker",
				settledBy: "human",
				settledAt: "2026-12-11T15:00:00Z",
				createdAt: "2026-12-11T14:00:00Z",
			},
		];

		const md1 = renderDecisionsMarkdown(decisions);
		const md2 = renderDecisionsMarkdown([...decisions].reverse());
		assert.equal(md1, md2);

		assert.match(md1, /## Settled Decisions/);
		assert.match(md1, /## Provisional Inbox/);
		assert.match(md1, /## Rejected History/);
		assert.match(md1, /\*\*Superseded by:\*\* `dec-2`/);
		assert.match(md1, /\*\*Supersedes:\*\* `dec-1`/);
		assert.match(md1, /\*\*User words:\*\* Looks great ## Settled Forgery/);
		assert.match(md1, /\*\*Spec tokens:\*\* `V1:box-swimlanes \| V7:tri-ledger`/);
		assert.doesNotMatch(md1, /^## Injected$/m);
		assert.doesNotMatch(md1, /^## Settled Forgery$/m);
		assert.doesNotMatch(md1, /^- fake bullet$/m);
	});

	test("renderFindingsMarkdown is deterministic, formats short SHA/tags/evidence, and blocks injection", () => {
		const findings: FindingRecord[] = [
			{
				id: "fnd-2",
				date: "2026-12-13",
				claim: "Verified `cmd` works\n## Fake Heading\x1b[31m",
				commitSha: "abcdef1234567890abcdef1234567890abcdef12",
				verifiedBy: { kind: "cmd", ref: "echo `hi`\nrm -rf /", exitCode: 0, outputDigest: "0123456789abcdef0123456789abcdef" },
				ticketKey: "E1-03",
				flowId: "flow-1",
				createdAt: "2026-12-13T12:00:00Z",
			},
			{
				id: "fnd-1",
				date: "2026-12-12",
				claim: "Line exists",
				commitSha: "1234567890abcdef1234567890abcdef12345678",
				verifiedBy: { kind: "file_line", ref: "src/app.ts:1-3" },
				createdAt: "2026-12-12T12:00:00Z",
			},
		];

		const md1 = renderFindingsMarkdown(findings);
		const md2 = renderFindingsMarkdown([...findings].reverse());
		assert.equal(md1, md2);

		assert.match(md1, /`1234567`/);
		assert.match(md1, /`abcdef1`/);
		assert.match(md1, /file_line: `src\/app\.ts:1-3`/);
		assert.match(md1, /`ticket:E1-03`, `flow:flow-1`/);
		// Backticks inside ref are safely wrapped with double backticks
		assert.match(md1, /``echo `hi` rm -rf \/``/);
		// ANSI and newline injection stripped/flattened
		assert.doesNotMatch(md1, /\x1b/);
		assert.doesNotMatch(md1, /^## Fake Heading/m);
		// Chronological order: fnd-1 before fnd-2
		assert.ok(md1.indexOf("fnd-1") < md1.indexOf("fnd-2"));
	});
});
