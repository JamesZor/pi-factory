import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { parseCouncilBallot, stripJsonTrailingCommas } from "../extensions/pi-factory/council.ts";
import { FactoryEngine, parseReviewerVerdict } from "../extensions/pi-factory/engine.ts";
import type { RunOptions, RunnerResult } from "../extensions/pi-factory/types.ts";
import { canonicalJson, sha256Hex, V2_LOCKED_SPEC } from "../extensions/pi-factory/v2/types.ts";

const fenced = (body: string, language = "json") => `\`\`\`${language}\n${body}\n\`\`\``;

const trickyText = 'Keep ,} and ,] and the escaped quote " and trailing slash \\';
const encodedText = JSON.stringify(trickyText);
const ballotBody = `{"critiques":{"A":${encodedText},"B":"Good alternative",},
"ranking":["A","B",],"clashes":[{"topic":"Trade-off","positions":["A: One", "B: Two",],},],}`;
const verdictBody = `{"verdict":"APPROVED","findings":[{"severity":"P2","title":${encodedText}}]}`;

test("trailing comma normalizer removes only external commas in nested containers", () => {
	const oddEscape = JSON.stringify('backslash then quote \\" ,]');
	const raw = `{"nested":[{"text":${encodedText},\r\n },${oddEscape}, true, false, null, 1e2,\t],\n}`;
	const expected = `{"nested":[{"text":${encodedText}\r\n },${oddEscape}, true, false, null, 1e2\t]\n}`;
	assert.equal(stripJsonTrailingCommas(raw), expected);
	assert.equal(stripJsonTrailingCommas(expected), expected);
	assert.deepEqual(JSON.parse(expected).nested, [{ text: trickyText }, 'backslash then quote \\" ,]', true, false, null, 100]);
});

test("trailing comma normalizer does not repair leading or repeated commas", () => {
	for (const body of ['[,1]', '{,"a":1}', '[1,,2]', '[,]', '{,}', '[1, , ]', '{"a":1,,}', '[1,\u00a0]']) {
		assert.equal(stripJsonTrailingCommas(body), body);
		assert.throws(() => JSON.parse(stripJsonTrailingCommas(body)), SyntaxError);
	}
});

test("council ballots accept trailing commas in labeled, unlabeled, and bare JSON", () => {
	for (const input of [fenced(ballotBody), fenced(ballotBody, ""), ballotBody]) {
		const parsed = parseCouncilBallot(input, ["A", "B"]);
		assert.ok(parsed.ok, JSON.stringify(parsed));
		assert.deepEqual(parsed.ballot.critiques, { A: trickyText, B: "Good alternative" });
		assert.deepEqual(parsed.ballot.ranking, ["A", "B"]);
		assert.deepEqual(parsed.ballot.clashes[0].positions, ["A: One", "B: Two"]);
	}
});

test("council normalization does not bypass ballot syntax, duplicate checks or key order", () => {
	for (const [body, detail] of [
		['{,"critiques":{"A":"a"},"ranking":["A",],}', /malformed JSON/],
		['{"critiques":{"A":"a"},"ranking":["A",,],}', /malformed JSON/],
		['{"critiques":{"A":"a","A":"b",},"ranking":["A",],}', /duplicate JSON key/],
		['{"ranking":["A",],"critiques":{"A":"a",},}', /critique-before-ranking/],
		['{"critiques":{"A":"a","Proposal A":"b",},"ranking":["A",],}', /duplicate proposal label in critiques/],
		['{"critiques":{"A":"a","_unused":"x",},"ranking":["A",],}', /_unused/],
		['{"critiques":{"A":"a","_unused":"","_note":"Ranking is A.",},"ranking":["A",],}', /multiple/],
	] as const) {
		const parsed = parseCouncilBallot(fenced(body), ["A"]);
		assert.equal(parsed.ok, false);
		if (!parsed.ok) assert.match(parsed.detail, detail);
	}
});

test("reviewer verdicts accept strict JSON in labeled and unlabeled fences", () => {
	for (const language of ["json", ""]) {
		const parsed = parseReviewerVerdict(fenced(verdictBody, language));
		assert.ok(parsed.ok, JSON.stringify(parsed));
		assert.equal(parsed.verdict, "APPROVED_WITH_NOTES");
		assert.equal(parsed.findings[0].title, trickyText);
	}
});

test("reviewer verdicts reject trailing commas without falling back to earlier prose in labeled fences", () => {
	const prefix = "Quoting an earlier review:\nVerdict: APPROVED\n\nMy review:\n";
	for (const body of ['{"verdict":"APPROVED","findings":[],}', '{"verdict":"REQUEST_CHANGES","findings":[{"severity":"P1","title":"Race"},]}']) {
		const labeled = parseReviewerVerdict(prefix + fenced(body));
		assert.equal(labeled.ok, false);
		if (!labeled.ok) assert.match(labeled.detail, /malformed JSON/);
		assert.equal(parseReviewerVerdict(fenced(body, "")).ok, false);
	}
});

test("locked V2 tokens match the visual spec", () => {
	assert.equal(V2_LOCKED_SPEC, "V1:box-swimlanes | V2:split-accordion | V3:inline-container | V4:flow-tabs | V5:ready-card | V6:dual-wizard | V7:tri-ledger");
});

test("canonical JSON sorts all object keys but preserves array order and JSON value semantics", () => {
	const a = { z: [2, { b: 1, a: 2, omit: undefined }, undefined], a: { 2: "two", 10: "ten" }, drop: undefined };
	const b = { a: { 10: "ten", 2: "two" }, z: [2, { a: 2, b: 1 }, null] };
	const expected = '{"a":{"10":"ten","2":"two"},"z":[2,{"a":2,"b":1},null]}';
	assert.equal(canonicalJson(a), expected);
	assert.equal(canonicalJson(b), expected);
	assert.notEqual(canonicalJson({ ...b, z: [...b.z].reverse() }), expected);
	assert.equal(canonicalJson(JSON.parse('{"z":1,"__proto__":{"b":1,"a":2}}')), '{"__proto__":{"a":2,"b":1},"z":1}');
	assert.equal(canonicalJson(null), "null");
	assert.throws(() => canonicalJson(undefined), TypeError);
	assert.equal(sha256Hex(canonicalJson(a)), sha256Hex(canonicalJson(b)));
});

test("SHA-256 accepts UTF-8 strings and byte views", () => {
	const expected = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
	assert.equal(sha256Hex("abc"), expected);
	assert.equal(sha256Hex(new Uint8Array([0, 97, 98, 99, 0]).subarray(1, 4)), expected);
	assert.equal(sha256Hex("é"), sha256Hex(new Uint8Array([0xc3, 0xa9])));
});

for (const mode of ["review_only", "build_review", "parallel_lanes", "council"] as const) {
	for (const reviewerThinking of [undefined, "off"] as const) {
		test(`${mode}: read-only runner calls use ${reviewerThinking ?? "default medium"} thinking`, async (t) => {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-factory-v2-types-"));
			t.after(() => fs.rmSync(root, { recursive: true, force: true }));
			const cwd = path.join(root, "repo");
			fs.mkdirSync(cwd);
			const git = (...args: string[]) => execFileSync("git", args, { cwd });
			git("init", "-q", "-b", "main");
			git("-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "init", "--allow-empty");

			const calls: RunOptions[] = [];
			const engine = new FactoryEngine({
				runsRoot: path.join(root, "runs"),
				reviewerThinking,
				runner: {
					async run(opts): Promise<RunnerResult> {
						calls.push(opts);
						const text = mode === "council"
							? opts.prompt.startsWith("You are blind peer judge")
								? fenced('{"critiques":{"A":"Solid","B":"Less convincing",},"ranking":["A","B",],}')
								: "Independent proposal"
							: fenced('{"verdict":"APPROVED","findings":[]}');
						return {
							status: "ok", text, stderrTail: "", exitCode: 0, signal: null,
							telemetry: { turn: 1, activity: "done", inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: 0 },
						};
					},
				},
			}, {
				cwd, mode, task: "Test reviewer thinking", autoRecon: false, builderThinking: "high",
				councilSeats: ["a=cpro/claude-opus-5-5", "b=openai-codex/gpt-6.2-sol"],
				lanes: [{ id: "a", task: "A", owns: ["a.txt"] }, { id: "b", task: "B", owns: ["b.txt"] }],
			});
			const result = await engine.run();
			assert.equal(result.status, "verified", result.message);
			const reviewers = calls.filter((call) => call.readOnly);
			const builders = calls.filter((call) => !call.readOnly);
			assert.equal(reviewers.length, mode === "council" ? 4 : mode === "parallel_lanes" ? 2 : 1);
			assert.equal(builders.length, mode === "parallel_lanes" ? 2 : mode === "build_review" ? 1 : 0);
			for (const call of reviewers) assert.equal(call.thinking, reviewerThinking ?? "medium");
			for (const call of builders) assert.equal(call.thinking, "high");
		});
	}
}
