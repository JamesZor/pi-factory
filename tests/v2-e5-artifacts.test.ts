import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

import { BUILTIN_RESEARCH_WORKFLOW, GraphExecutor } from "../extensions/pi-factory/v2/graph/index.ts";
import {
	MAX_ARTIFACT_BYTES_LIMIT,
	type ArtifactHandle,
	type ArtifactKind,
	type ArtifactTypeSpec,
	type VerdictRef,
} from "../extensions/pi-factory/v2/workflow/contracts.ts";
import {
	FileArtifactStore,
	createFileArtifactStore,
} from "../extensions/pi-factory/v2/workflow/artifacts.ts";
import { sha256Hex } from "../extensions/pi-factory/v2/types.ts";

function withTmp(fn: (dir: string) => Promise<void> | void): () => Promise<void> {
	return async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v2-e5-artifacts-"));
		try {
			await fn(dir);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	};
}

function makeDir(parent: string, ...segments: string[]): string {
	const full = path.join(parent, ...segments);
	fs.mkdirSync(full, { recursive: true });
	return full;
}

function writeFile(dir: string, rel: string, data: string | Uint8Array): string {
	const full = path.join(dir, rel);
	fs.mkdirSync(path.dirname(full), { recursive: true });
	fs.writeFileSync(full, data);
	return full;
}

function makeFifo(filePath: string): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	execFileSync("mkfifo", [filePath]);
}

function countPublishedEntries(rootDir: string, flowId: string): number {
	const pubDir = path.join(rootDir, flowId, "published");
	if (!fs.existsSync(pubDir)) return 0;
	return fs.readdirSync(pubDir).length;
}

function countTmpEntries(rootDir: string, flowId: string): number {
	const tmpDir = path.join(rootDir, flowId, ".tmp");
	if (!fs.existsSync(tmpDir)) return 0;
	return fs.readdirSync(tmpDir).length;
}

function validVerdict(overrides: Partial<VerdictRef> = {}): VerdictRef {
	return {
		v: 1,
		status: "pass",
		summary: "all checks passed",
		code: "OK",
		score: 0.95,
		metrics: { latencyMs: 12, label: "fast", stable: true, note: null },
		details: { checks: ["a", "b"] },
		...overrides,
	};
}

describe("legacy baseline comparison (non-relaxed)", () => {
	test("legacy GraphExecutor.isHandleIntact lacks confinement, symlink, and path checks while FileArtifactStore rejects them", withTmp(async (dir) => {
		const outsideDir = makeDir(dir, "outside");
		const artifactsDir = makeDir(dir, "artifacts");
		const outsideFile = writeFile(outsideDir, "secret.txt", "secret-payload");
		const symlinkInArtifacts = path.join(artifactsDir, "link.txt");
		fs.symlinkSync(outsideFile, symlinkInArtifacts);
		const flowLinkDir = makeDir(artifactsDir, "flow-1");
		const symlinkInFlow = path.join(flowLinkDir, "link.txt");
		fs.symlinkSync(outsideFile, symlinkInFlow);

		const executor = new GraphExecutor({ workflow: BUILTIN_RESEARCH_WORKFLOW, handlers: {} });

		// Legacy behavior preserved intentionally (no changes to executor.ts):
		assert.equal(executor.isHandleIntact({ kind: "SpecRef", id: "p", sha256: sha256Hex("x") }, artifactsDir), true);
		assert.equal(executor.isHandleIntact({ kind: "SpecRef", id: "abs", path: outsideFile, sha256: sha256Hex("secret-payload") }, artifactsDir), true);
		assert.equal(executor.isHandleIntact({ kind: "SpecRef", id: "sym", path: "link.txt", sha256: sha256Hex("secret-payload") }, artifactsDir), true);
		assert.equal(executor.isHandleIntact({ kind: "SpecRef", id: "sym-flow", path: "flow-1/link.txt", sha256: sha256Hex("secret-payload") }, artifactsDir), true);

		// E5-03 FileArtifactStore strictly rejects all of them:
		const store = createFileArtifactStore({ flowId: "flow-1", rootDir: artifactsDir });
		const noPath = store.verifyHandle({ kind: "SpecRef", id: "p", sha256: sha256Hex("x") }, "SpecRef");
		assert.equal(noPath.ok, false);
		assert.equal(noPath.code, "invalid_handle");

		const absPath = store.verifyHandle({ kind: "SpecRef", id: "abs", path: outsideFile, sha256: sha256Hex("secret-payload") }, "SpecRef");
		assert.equal(absPath.ok, false);
		assert.equal(absPath.code, "path_escape");

		const rootSymPath = store.verifyHandle({ kind: "SpecRef", id: "sym", path: "link.txt", sha256: sha256Hex("secret-payload") }, "SpecRef");
		assert.equal(rootSymPath.ok, false);
		assert.equal(rootSymPath.code, "cross_run");

		const symPath = store.verifyHandle({ kind: "SpecRef", id: "sym-flow", path: "flow-1/link.txt", sha256: sha256Hex("secret-payload") }, "SpecRef");
		assert.equal(symPath.ok, false);
		assert.equal(symPath.code, "symlink");
	}));
});

describe("FileArtifactStore: construction", () => {
	test("validates flowId, rootDir, and maxArtifactBytes", withTmp((dir) => {
		assert.throws(() => createFileArtifactStore({ flowId: "", rootDir: dir }));
		assert.throws(() => createFileArtifactStore({ flowId: "../escape", rootDir: dir }));
		assert.throws(() => createFileArtifactStore({ flowId: "a/b", rootDir: dir }));
		assert.throws(() => createFileArtifactStore({ flowId: "a..b", rootDir: dir }));
		assert.throws(() => createFileArtifactStore({ flowId: ".hidden", rootDir: dir }));
		assert.throws(() => createFileArtifactStore({ flowId: "ok", rootDir: "" }));
		assert.throws(() => createFileArtifactStore({ flowId: "ok", rootDir: `${dir}\0bad` }));
		assert.throws(() => createFileArtifactStore({ flowId: "ok", rootDir: dir, maxArtifactBytes: 0 }));
		assert.throws(() => createFileArtifactStore({ flowId: "ok", rootDir: dir, maxArtifactBytes: -1 }));
		assert.throws(() => createFileArtifactStore({ flowId: "ok", rootDir: dir, maxArtifactBytes: 1.5 }));
		assert.throws(() => createFileArtifactStore({ flowId: "ok", rootDir: dir, maxArtifactBytes: MAX_ARTIFACT_BYTES_LIMIT + 1 }));

		const store = createFileArtifactStore({ flowId: "flow_1.0-alpha", rootDir: dir });
		assert.equal(store instanceof FileArtifactStore, true);
		assert.equal(store.flowId, "flow_1.0-alpha");
		assert.equal(store.rootDir, path.resolve(dir));
	}));
});

describe("FileArtifactStore: round-trip, hashes, and VerdictRef", () => {
	test("round-trips opaque binary, text, json x-* artifacts and VerdictRef with stable hashes", withTmp(async (dir) => {
		const rootDir = makeDir(dir, "store");
		const attemptDir = makeDir(dir, "attempt-1");
		const downstreamDir = makeDir(dir, "attempt-2");

		const binData = new Uint8Array([0x00, 0xff, 0x10, 0x80, 0xfe, 0x01]);
		const textData = "proposal text\nwith unicode: π ≈ 3.14\n";
		const jsonObj = { candidate: "alpha", params: [1, 2, 3] };
		const jsonBytes = Buffer.from(JSON.stringify(jsonObj), "utf8");
		const verdict = validVerdict({ status: "reject", reason: "smoke failed", score: 0.25 });
		const verdictBytes = Buffer.from(JSON.stringify(verdict), "utf8");

		writeFile(attemptDir, "raw.bin", binData);
		writeFile(attemptDir, "note.txt", textData);
		writeFile(attemptDir, "proposal.json", jsonBytes);
		writeFile(attemptDir, "verdict.json", verdictBytes);

		const store = createFileArtifactStore({ flowId: "flow-rt", rootDir });
		const artifactTypes: Record<string, ArtifactTypeSpec> = {
			"x-blob": { maxBytes: 1024, format: "binary", mediaType: "application/octet-stream" },
			"x-note": { maxBytes: 1024, format: "text", mediaType: "text/plain" },
			"x-proposal": { maxBytes: 1024, format: "json", mediaType: "application/json" },
		};
		const declaredOutputs: Record<string, ArtifactKind> = {
			blob: "x-blob",
			note: "x-note",
			proposal: "x-proposal",
			verdict: "VerdictRef",
		};

		const collected = await store.collectAttemptOutputs({
			attemptId: "att-1",
			nodeKey: "once/propose",
			declaredOutputs,
			artifactTypes,
			defaultMaxBytes: 4096,
			attemptDir,
			outputPaths: {
				blob: "raw.bin",
				note: "note.txt",
				proposal: "proposal.json",
				verdict: "verdict.json",
			},
		});

		assert.equal(collected.ok, true);
		assert.equal(collected.handles.blob.sha256, sha256Hex(binData));
		assert.equal(collected.handles.blob.bytes, binData.byteLength);
		assert.equal(collected.handles.note.sha256, sha256Hex(textData));
		assert.equal(collected.handles.note.bytes, Buffer.byteLength(textData, "utf8"));
		assert.equal(collected.handles.proposal.sha256, sha256Hex(jsonBytes));
		assert.equal(collected.handles.verdict.sha256, sha256Hex(verdictBytes));
		assert.deepEqual(collected.verdicts.verdict, verdict);
		assert.equal(collected.handles.verdict.summary, verdict.summary);
		assert.equal(countPublishedEntries(rootDir, "flow-rt"), 1);
		assert.equal(countTmpEntries(rootDir, "flow-rt"), 0);

		// Verify and read back exact bytes:
		const vBlob = store.verifyHandle(collected.handles.blob, "x-blob");
		assert.equal(vBlob.ok, true);
		assert.equal(vBlob.bytes, binData.byteLength);

		const rBlob = await store.readVerifiedBytes(collected.handles.blob, "x-blob");
		assert.equal(rBlob.ok, true);
		assert.deepEqual(rBlob.bytes, binData);

		const vVerdict = store.verifyHandle(collected.handles.verdict, "VerdictRef");
		assert.equal(vVerdict.ok, true);
		assert.deepEqual(vVerdict.verdict, verdict);

		const rVerdict = await store.readVerifiedBytes(collected.handles.verdict, "VerdictRef");
		assert.equal(rVerdict.ok, true);
		assert.deepEqual(Buffer.from(rVerdict.bytes), verdictBytes);
		assert.deepEqual(rVerdict.verdict, verdict);

		// Stage into downstream attemptDir and verify staged bytes match:
		const staged = await store.stageAttemptInputs({
			attemptDir: downstreamDir,
			inputs: collected.handles,
			declaredInputs: declaredOutputs,
			artifactTypes,
			defaultMaxBytes: 4096,
		});
		assert.equal(staged.ok, true);
		assert.deepEqual(new Uint8Array(fs.readFileSync(staged.stagedPaths.blob)), binData);
		assert.equal(fs.readFileSync(staged.stagedPaths.note, "utf8"), textData);
		assert.deepEqual(fs.readFileSync(staged.stagedPaths.proposal), jsonBytes);
		assert.deepEqual(JSON.parse(fs.readFileSync(staged.stagedPaths.verdict, "utf8")), verdict);

		// Collecting identical content again yields identical sha256 hashes in an isolated publish dir:
		const collected2 = await store.collectAttemptOutputs({
			attemptId: "att-1-copy",
			nodeKey: "once/propose",
			declaredOutputs,
			artifactTypes,
			defaultMaxBytes: 4096,
			attemptDir,
			outputPaths: {
				blob: "raw.bin",
				note: "note.txt",
				proposal: "proposal.json",
				verdict: "verdict.json",
			},
		});
		assert.equal(collected2.ok, true);
		assert.equal(collected2.handles.blob.sha256, collected.handles.blob.sha256);
		assert.equal(collected2.handles.verdict.sha256, collected.handles.verdict.sha256);
		assert.notEqual(collected2.handles.blob.path, collected.handles.blob.path);
	}));

	test("supports zero-byte opaque artifacts and all built-in artifact kinds", withTmp(async (dir) => {
		const rootDir = makeDir(dir, "store");
		const attemptDir = makeDir(dir, "att");
		writeFile(attemptDir, "empty.bin", new Uint8Array(0));

		const store = createFileArtifactStore({ flowId: "flow-empty", rootDir });
		const res = await store.collectAttemptOutputs({
			attemptId: "att-0",
			nodeKey: "n",
			declaredOutputs: { empty: "x-empty" },
			defaultMaxBytes: 16,
			attemptDir,
			outputPaths: { empty: "empty.bin" },
		});
		assert.equal(res.ok, true);
		assert.equal(res.handles.empty.bytes, 0);
		assert.equal(res.handles.empty.sha256, sha256Hex(new Uint8Array(0)));
		const read = await store.readVerifiedBytes(res.handles.empty, "x-empty");
		assert.equal(read.ok, true);
		assert.equal(read.bytes.byteLength, 0);

		const builtins: ArtifactKind[] = ["SpecRef", "TicketBatch", "WorktreeRef", "DecisionRef", "MemoryPatch"];
		for (const kind of builtins) {
			const pub = await store.publishArtifact({
				port: "in",
				kind,
				id: `id-${kind}`,
				data: JSON.stringify({ kind }),
			});
			assert.equal(pub.ok, true, kind);
			const check = store.verifyHandle(pub.handle, kind);
			assert.equal(check.ok, true, kind);
		}
		const vp = await store.publishArtifact({
			port: "v",
			kind: "VerdictRef",
			id: "id-verdict",
			data: validVerdict({ status: "pass" }),
		});
		assert.equal(vp.ok, true);
		assert.equal(vp.verdict?.status, "pass");
		const vc = store.verifyHandle(vp.handle, "VerdictRef");
		assert.equal(vc.ok, true);
		assert.equal(vc.verdict?.status, "pass");
	}));
});

describe("FileArtifactStore: declared ports, kinds, limits, and VerdictRef schema", () => {
	test("rejects missing outputs, extra outputs, and invalid artifact kinds", withTmp(async (dir) => {
		const rootDir = makeDir(dir, "store");
		const attemptDir = makeDir(dir, "att");
		writeFile(attemptDir, "a.bin", "aaa");
		writeFile(attemptDir, "b.bin", "bbb");
		const store = createFileArtifactStore({ flowId: "flow-ports", rootDir });

		// Missing port in outputPaths
		const missingKey = await store.collectAttemptOutputs({
			attemptId: "att-1",
			nodeKey: "n",
			declaredOutputs: { a: "x-a", b: "x-b" },
			defaultMaxBytes: 64,
			attemptDir,
			outputPaths: { a: "a.bin" },
		});
		assert.equal(missingKey.ok, false);
		assert.equal(missingKey.code, "missing_output");
		assert.equal(missingKey.port, "b");

		// Missing file on disk
		const missingFile = await store.collectAttemptOutputs({
			attemptId: "att-2",
			nodeKey: "n",
			declaredOutputs: { a: "x-a" },
			defaultMaxBytes: 64,
			attemptDir,
			outputPaths: { a: "nope.bin" },
		});
		assert.equal(missingFile.ok, false);
		assert.equal(missingFile.code, "missing_output");
		assert.equal(missingFile.port, "a");

		// Extra undeclared output
		const extra = await store.collectAttemptOutputs({
			attemptId: "att-3",
			nodeKey: "n",
			declaredOutputs: { a: "x-a" },
			defaultMaxBytes: 64,
			attemptDir,
			outputPaths: { a: "a.bin", b: "b.bin" },
		});
		assert.equal(extra.ok, false);
		assert.equal(extra.code, "extra_output");
		assert.equal(extra.port, "b");

		// Invalid kinds
		for (const badKind of ["Blob", "X-upper", "x-", "x-bad space", ""]) {
			const res = await store.collectAttemptOutputs({
				attemptId: "att-bad-kind",
				nodeKey: "n",
				declaredOutputs: { a: badKind as ArtifactKind },
				defaultMaxBytes: 64,
				attemptDir,
				outputPaths: { a: "a.bin" },
			});
			assert.equal(res.ok, false, badKind);
			assert.equal(res.code, "bad_kind", badKind);
		}

		// Exact kind mismatch on verify/read/stage
		const ok = await store.collectAttemptOutputs({
			attemptId: "att-ok",
			nodeKey: "n",
			declaredOutputs: { a: "x-a" },
			defaultMaxBytes: 64,
			attemptDir,
			outputPaths: { a: "a.bin" },
		});
		assert.equal(ok.ok, true);
		assert.equal(store.verifyHandle(ok.handles.a, "x-b").ok, false);
		const mismatch = store.verifyHandle(ok.handles.a, "x-b");
		assert.equal(mismatch.ok, false);
		assert.equal(mismatch.code, "bad_kind");
		const readMismatch = await store.readVerifiedBytes(ok.handles.a, "SpecRef");
		assert.equal(readMismatch.ok, false);
		assert.equal(readMismatch.code, "bad_kind");
		const stageMismatch = await store.stageAttemptInputs({
			attemptDir: makeDir(dir, "stage"),
			inputs: { a: ok.handles.a },
			declaredInputs: { a: "x-b" },
			defaultMaxBytes: 64,
		});
		assert.equal(stageMismatch.ok, false);
		assert.equal(stageMismatch.code, "bad_kind");

		// Zero partial sets from failed attempts (only att-ok published):
		assert.equal(countPublishedEntries(rootDir, "flow-ports"), 1);
	}));

	test("enforces exact byte limits on collect, verify, read, and stage", withTmp(async (dir) => {
		const rootDir = makeDir(dir, "store");
		const attemptDir = makeDir(dir, "att");
		writeFile(attemptDir, "ten.bin", Buffer.alloc(10, 0x41));
		writeFile(attemptDir, "eleven.bin", Buffer.alloc(11, 0x42));
		const store = createFileArtifactStore({ flowId: "flow-size", rootDir, maxArtifactBytes: 100 });

		// Exactly maxBytes succeeds:
		const exact = await store.collectAttemptOutputs({
			attemptId: "att-10",
			nodeKey: "n",
			declaredOutputs: { d: "x-data" },
			defaultMaxBytes: 10,
			attemptDir,
			outputPaths: { d: "ten.bin" },
		});
		assert.equal(exact.ok, true);

		// maxBytes + 1 fails:
		const over = await store.collectAttemptOutputs({
			attemptId: "att-11",
			nodeKey: "n",
			declaredOutputs: { d: "x-data" },
			defaultMaxBytes: 10,
			attemptDir,
			outputPaths: { d: "eleven.bin" },
		});
		assert.equal(over.ok, false);
		assert.equal(over.code, "size_exceeded");

		// artifactTypes maxBytes overrides defaultMaxBytes downward:
		const typedOver = await store.collectAttemptOutputs({
			attemptId: "att-typed",
			nodeKey: "n",
			declaredOutputs: { d: "x-small" },
			artifactTypes: { "x-small": { maxBytes: 5 } },
			defaultMaxBytes: 50,
			attemptDir,
			outputPaths: { d: "ten.bin" },
		});
		assert.equal(typedOver.ok, false);
		assert.equal(typedOver.code, "size_exceeded");

		// Store hard cap overrides larger artifactTypes maxBytes:
		writeFile(attemptDir, "cap-ok.bin", Buffer.alloc(100, 0x43));
		const hardCapOk = await store.collectAttemptOutputs({
			attemptId: "att-cap-ok",
			nodeKey: "n",
			declaredOutputs: { d: "x-big" },
			artifactTypes: { "x-big": { maxBytes: 500 } },
			defaultMaxBytes: 500,
			attemptDir,
			outputPaths: { d: "cap-ok.bin" },
		});
		assert.equal(hardCapOk.ok, true);

		writeFile(attemptDir, "big.bin", Buffer.alloc(101, 0x43));
		const hardCap = await store.collectAttemptOutputs({
			attemptId: "att-cap",
			nodeKey: "n",
			declaredOutputs: { d: "x-big" },
			artifactTypes: { "x-big": { maxBytes: 500 } },
			defaultMaxBytes: 500,
			attemptDir,
			outputPaths: { d: "big.bin" },
		});
		assert.equal(hardCap.ok, false);
		assert.equal(hardCap.code, "size_exceeded");

		// Invalid defaultMaxBytes / opts.maxBytes:
		for (const bad of [0, -1, NaN, Infinity, 2.5, MAX_ARTIFACT_BYTES_LIMIT + 1]) {
			const res = await store.collectAttemptOutputs({
				attemptId: "att-bad-max",
				nodeKey: "n",
				declaredOutputs: { d: "x-data" },
				defaultMaxBytes: bad,
				attemptDir,
				outputPaths: { d: "ten.bin" },
			});
			assert.equal(res.ok, false, String(bad));
			assert.equal(res.code, "size_exceeded", String(bad));

			const vRes = store.verifyHandle(exact.handles.d, "x-data", { maxBytes: bad });
			assert.equal(vRes.ok, false, String(bad));
			assert.equal(vRes.code, "size_exceeded", String(bad));
		}

		// Smaller opts.maxBytes on verify/read/stage rejects:
		const vSmall = store.verifyHandle(exact.handles.d, "x-data", { maxBytes: 9 });
		assert.equal(vSmall.ok, false);
		assert.equal(vSmall.code, "size_exceeded");
		const rSmall = await store.readVerifiedBytes(exact.handles.d, "x-data", { maxBytes: 9 });
		assert.equal(rSmall.ok, false);
		assert.equal(rSmall.code, "size_exceeded");
		const sSmall = await store.stageAttemptInputs({
			attemptDir: makeDir(dir, "stage-small"),
			inputs: { d: exact.handles.d },
			declaredInputs: { d: "x-data" },
			defaultMaxBytes: 9,
		});
		assert.equal(sSmall.ok, false);
		assert.equal(sSmall.code, "size_exceeded");
	}));

	test("enforces VerdictRef schema and declared artifact formats", withTmp(async (dir) => {
		const rootDir = makeDir(dir, "store");
		const attemptDir = makeDir(dir, "att");
		const store = createFileArtifactStore({ flowId: "flow-verdict", rootDir });

		const badPayloads: Array<[string, string | Uint8Array]> = [
			["empty", ""],
			["not-json", "{bad"],
			["invalid-utf8", new Uint8Array([0xff, 0xfe])],
			["array", "[]"],
			["wrong-v", JSON.stringify({ v: 2, status: "pass", summary: "ok" })],
			["wrong-status", JSON.stringify({ v: 1, status: "error", summary: "ok" })],
			["missing-summary", JSON.stringify({ v: 1, status: "pass" })],
			["extra-key", JSON.stringify({ v: 1, status: "pass", summary: "ok", extra: true })],
			["bad-score", JSON.stringify({ v: 1, status: "pass", summary: "ok", score: "high" })],
			["bad-metrics", JSON.stringify({ v: 1, status: "pass", summary: "ok", metrics: { nested: {} } })],
			["bad-details", JSON.stringify({ v: 1, status: "pass", summary: "ok", details: [1, 2] })],
			["proto-key", '{"v":1,"status":"pass","summary":"ok","__proto__":{"polluted":true}}'],
		];

		for (const [name, data] of badPayloads) {
			writeFile(attemptDir, `${name}.json`, data);
			const res = await store.collectAttemptOutputs({
				attemptId: `att-${name}`,
				nodeKey: "gate",
				declaredOutputs: { v: "VerdictRef" },
				defaultMaxBytes: 4096,
				attemptDir,
				outputPaths: { v: `${name}.json` },
			});
			assert.equal(res.ok, false, name);
			assert.equal(res.code, "invalid_verdict", name);
			assert.equal(res.port, "v", name);
		}

		// Format validation for non-VerdictRef artifacts:
		writeFile(attemptDir, "bad.json", "{nope");
		const badJson = await store.collectAttemptOutputs({
			attemptId: "att-fmt-json",
			nodeKey: "n",
			declaredOutputs: { j: "x-json" },
			artifactTypes: { "x-json": { maxBytes: 1024, format: "json" } },
			defaultMaxBytes: 1024,
			attemptDir,
			outputPaths: { j: "bad.json" },
		});
		assert.equal(badJson.ok, false);
		assert.equal(badJson.code, "invalid_handle");

		writeFile(attemptDir, "bad.txt", new Uint8Array([0xc3, 0x28]));
		const badText = await store.collectAttemptOutputs({
			attemptId: "att-fmt-txt",
			nodeKey: "n",
			declaredOutputs: { t: "x-text" },
			artifactTypes: { "x-text": { maxBytes: 1024, format: "text" } },
			defaultMaxBytes: 1024,
			attemptDir,
			outputPaths: { t: "bad.txt" },
		});
		assert.equal(badText.ok, false);
		assert.equal(badText.code, "invalid_handle");
		assert.equal(countPublishedEntries(rootDir, "flow-verdict"), 0);
	}));
});

describe("FileArtifactStore: path escapes, symlinks, and non-regular files", () => {
	test("rejects path escapes in outputPaths and handles", withTmp(async (dir) => {
		const rootDir = makeDir(dir, "store");
		const attemptDir = makeDir(dir, "att");
		const outsideFile = writeFile(dir, "outside.txt", "nope");
		const store = createFileArtifactStore({ flowId: "flow-esc", rootDir });

		const badPaths = [
			outsideFile,
			"../outside.txt",
			"sub/../../outside.txt",
			"./file.txt",
			"sub//file.txt",
			"sub/",
			"sub\\file.txt",
			"file\0.txt",
			"file\n.txt",
			".git/config",
			"",
		];

		for (const [i, rel] of badPaths.entries()) {
			const res = await store.collectAttemptOutputs({
				attemptId: `att-${i}`,
				nodeKey: "n",
				declaredOutputs: { out: "x-out" },
				defaultMaxBytes: 1024,
				attemptDir,
				outputPaths: { out: rel },
			});
			assert.equal(res.ok, false, JSON.stringify(rel));
			assert.equal(res.code, "path_escape", JSON.stringify(rel));

			const vRes = store.verifyHandle({ kind: "x-out", id: "x", path: rel, sha256: "a".repeat(64) }, "x-out");
			assert.equal(vRes.ok, false, JSON.stringify(rel));
			assert.equal(vRes.code, rel === "" ? "invalid_handle" : "path_escape", JSON.stringify(rel));
		}
	}));

	test("rejects symlinked files, intermediate dirs, intra-dir symlinks, attemptDir, and rootDir subpaths", withTmp(async (dir) => {
		const rootDir = makeDir(dir, "store");
		const attemptDir = makeDir(dir, "att");
		const outsideDir = makeDir(dir, "outside");
		const outsideFile = writeFile(outsideDir, "real.txt", "outside");
		const insideFile = writeFile(attemptDir, "inside.txt", "inside");
		const store = createFileArtifactStore({ flowId: "flow-sym", rootDir });

		// Symlinked output file pointing outside
		fs.symlinkSync(outsideFile, path.join(attemptDir, "link-out.txt"));
		const r1 = await store.collectAttemptOutputs({
			attemptId: "att-1",
			nodeKey: "n",
			declaredOutputs: { out: "x-out" },
			defaultMaxBytes: 1024,
			attemptDir,
			outputPaths: { out: "link-out.txt" },
		});
		assert.equal(r1.ok, false);
		assert.equal(r1.code, "symlink");

		// Symlinked intra-dir link pointing to a regular file inside attemptDir
		fs.symlinkSync(insideFile, path.join(attemptDir, "link-in.txt"));
		const r2 = await store.collectAttemptOutputs({
			attemptId: "att-2",
			nodeKey: "n",
			declaredOutputs: { out: "x-out" },
			defaultMaxBytes: 1024,
			attemptDir,
			outputPaths: { out: "link-in.txt" },
		});
		assert.equal(r2.ok, false);
		assert.equal(r2.code, "symlink");

		// Symlinked intermediate directory component
		fs.symlinkSync(outsideDir, path.join(attemptDir, "linked-dir"));
		const r3 = await store.collectAttemptOutputs({
			attemptId: "att-3",
			nodeKey: "n",
			declaredOutputs: { out: "x-out" },
			defaultMaxBytes: 1024,
			attemptDir,
			outputPaths: { out: "linked-dir/real.txt" },
		});
		assert.equal(r3.ok, false);
		assert.equal(r3.code, "symlink");

		// Symlinked attemptDir itself
		const linkedAttempt = path.join(dir, "linked-att");
		fs.symlinkSync(attemptDir, linkedAttempt);
		const r4 = await store.collectAttemptOutputs({
			attemptId: "att-4",
			nodeKey: "n",
			declaredOutputs: { out: "x-out" },
			defaultMaxBytes: 1024,
			attemptDir: linkedAttempt,
			outputPaths: { out: "inside.txt" },
		});
		assert.equal(r4.ok, false);
		assert.equal(r4.code, "symlink");

		// Publish one valid handle, then swap payload file and manifest with symlinks:
		const ok = await store.collectAttemptOutputs({
			attemptId: "att-ok",
			nodeKey: "n",
			declaredOutputs: { out: "x-out" },
			defaultMaxBytes: 1024,
			attemptDir,
			outputPaths: { out: "inside.txt" },
		});
		assert.equal(ok.ok, true);

		// Symlinked attemptDir on stageAttemptInputs:
		const stageSym = await store.stageAttemptInputs({
			attemptDir: linkedAttempt,
			inputs: { out: ok.handles.out },
			declaredInputs: { out: "x-out" },
			defaultMaxBytes: 1024,
		});
		assert.equal(stageSym.ok, false);
		assert.equal(stageSym.code, "symlink");

		// Symlinked inputs subdir on stageAttemptInputs:
		const stageTarget = makeDir(dir, "stage-target");
		fs.symlinkSync(outsideDir, path.join(stageTarget, "inputs"));
		const stageSubSym = await store.stageAttemptInputs({
			attemptDir: stageTarget,
			inputs: { out: ok.handles.out },
			declaredInputs: { out: "x-out" },
			defaultMaxBytes: 1024,
		});
		assert.equal(stageSubSym.ok, false);
		assert.equal(stageSubSym.code, "symlink");

		// Replace stored payload file with a symlink:
		const payloadPath = path.join(rootDir, ok.handles.out.path!);
		fs.rmSync(payloadPath);
		fs.symlinkSync(insideFile, payloadPath);
		const vSym = store.verifyHandle(ok.handles.out, "x-out");
		assert.equal(vSym.ok, false);
		assert.equal(vSym.code, "symlink");
		const rSym = await store.readVerifiedBytes(ok.handles.out, "x-out");
		assert.equal(rSym.ok, false);
		assert.equal(rSym.code, "symlink");

		// Replace manifest.json with a symlink on a second published artifact:
		const ok2 = await store.collectAttemptOutputs({
			attemptId: "att-ok2",
			nodeKey: "n",
			declaredOutputs: { out: "x-out" },
			defaultMaxBytes: 1024,
			attemptDir,
			outputPaths: { out: "inside.txt" },
		});
		assert.equal(ok2.ok, true);
		const manifestPath = path.join(path.dirname(path.dirname(path.join(rootDir, ok2.handles.out.path!))), "manifest.json");
		const manifestCopy = writeFile(outsideDir, "manifest.json", fs.readFileSync(manifestPath));
		fs.rmSync(manifestPath);
		fs.symlinkSync(manifestCopy, manifestPath);
		const vManSym = store.verifyHandle(ok2.handles.out, "x-out");
		assert.equal(vManSym.ok, false);
		assert.equal(vManSym.code, "symlink");

		// Symlinked flowId/.tmp refuses writes without deleting symlink target:
		const tmpRoot = makeDir(dir, "tmp-sym-store");
		const symFlowDir = makeDir(tmpRoot, "flow-tmp");
		fs.symlinkSync(outsideDir, path.join(symFlowDir, ".tmp"));
		const symTmpStore = createFileArtifactStore({ flowId: "flow-tmp", rootDir: tmpRoot });
		const rTmp = await symTmpStore.collectAttemptOutputs({
			attemptId: "att-tmp",
			nodeKey: "n",
			declaredOutputs: { out: "x-out" },
			defaultMaxBytes: 1024,
			attemptDir,
			outputPaths: { out: "inside.txt" },
		});
		assert.equal(rTmp.ok, false);
		assert.equal(rTmp.code, "symlink");
		assert.equal(fs.existsSync(outsideFile), true);
	}));

	test("rejects directories, FIFOs (without hanging), and hardlinks", withTmp(async (dir) => {
		const rootDir = makeDir(dir, "store");
		const attemptDir = makeDir(dir, "att");
		const outsideFile = writeFile(dir, "outside-hard.txt", "secret");
		makeDir(attemptDir, "subdir");
		const fifoPath = path.join(attemptDir, "pipe.fifo");
		makeFifo(fifoPath);
		fs.linkSync(outsideFile, path.join(attemptDir, "hard.txt"));

		const store = createFileArtifactStore({ flowId: "flow-nonreg", rootDir });

		const dirRes = await store.collectAttemptOutputs({
			attemptId: "att-dir",
			nodeKey: "n",
			declaredOutputs: { out: "x-out" },
			defaultMaxBytes: 1024,
			attemptDir,
			outputPaths: { out: "subdir" },
		});
		assert.equal(dirRes.ok, false);
		assert.equal(dirRes.code, "not_regular_file");

		const fifoRes = await store.collectAttemptOutputs({
			attemptId: "att-fifo",
			nodeKey: "n",
			declaredOutputs: { out: "x-out" },
			defaultMaxBytes: 1024,
			attemptDir,
			outputPaths: { out: "pipe.fifo" },
		});
		assert.equal(fifoRes.ok, false);
		assert.equal(fifoRes.code, "not_regular_file");

		const hardRes = await store.collectAttemptOutputs({
			attemptId: "att-hard",
			nodeKey: "n",
			declaredOutputs: { out: "x-out" },
			defaultMaxBytes: 1024,
			attemptDir,
			outputPaths: { out: "hard.txt" },
		});
		assert.equal(hardRes.ok, false);
		assert.equal(hardRes.code, "not_regular_file");
	}));
});

describe("FileArtifactStore: cross-run, forged handles, and prototype safety", () => {
	test("rejects cross-run handles, copied publish dirs, forged handles, and tampered metadata", withTmp(async (dir) => {
		const sharedRoot = makeDir(dir, "shared-store");
		const otherRoot = makeDir(dir, "other-store");
		const attemptDir = makeDir(dir, "att");
		const body = "hello-artifact";
		writeFile(attemptDir, "out.txt", body);

		const storeA = createFileArtifactStore({ flowId: "flow-a", rootDir: sharedRoot });
		const storeBShared = createFileArtifactStore({ flowId: "flow-b", rootDir: sharedRoot });
		const storeBOther = createFileArtifactStore({ flowId: "flow-b", rootDir: otherRoot });

		const pubA = await storeA.collectAttemptOutputs({
			attemptId: "att-a",
			nodeKey: "n",
			declaredOutputs: { out: "x-out" },
			defaultMaxBytes: 1024,
			attemptDir,
			outputPaths: { out: "out.txt" },
		});
		assert.equal(pubA.ok, true);
		const handleA = pubA.handles.out;

		// Cross-run on shared root and separate root:
		const xShared = storeBShared.verifyHandle(handleA, "x-out");
		assert.equal(xShared.ok, false);
		assert.equal(xShared.code, "cross_run");
		const xOther = storeBOther.verifyHandle(handleA, "x-out");
		assert.equal(xOther.ok, false);
		assert.equal(xOther.code, "cross_run");
		const xStage = await storeBShared.stageAttemptInputs({
			attemptDir: makeDir(dir, "stage-b"),
			inputs: { out: handleA },
			declaredInputs: { out: "x-out" },
			defaultMaxBytes: 1024,
		});
		assert.equal(xStage.ok, false);
		assert.equal(xStage.code, "cross_run");

		// expectedFlowId mismatch:
		const xExpected = storeA.verifyHandle(handleA, "x-out", { expectedFlowId: "flow-z" });
		assert.equal(xExpected.ok, false);
		assert.equal(xExpected.code, "cross_run");

		// Copy entire published dir from flow-a into flow-b and rewrite handle.path -> manifest.flowId catches cross_run:
		const pubDirName = handleA.path!.split("/")[2]!;
		fs.cpSync(
			path.join(sharedRoot, "flow-a", "published", pubDirName),
			path.join(sharedRoot, "flow-b", "published", pubDirName),
			{ recursive: true },
		);
		const rewritten: ArtifactHandle = {
			...handleA,
			path: `flow-b/published/${pubDirName}/payload/out`,
		};
		const xCopied = storeBShared.verifyHandle(rewritten, "x-out");
		assert.equal(xCopied.ok, false);
		assert.equal(xCopied.code, "cross_run");

		// Forged handle dropped directly into store without manifest:
		const forgedRel = "flow-a/published/forged-dir/payload/out";
		writeFile(sharedRoot, forgedRel, body);
		const forged = storeA.verifyHandle({
			kind: "x-out",
			id: "forged",
			path: forgedRel,
			sha256: sha256Hex(body),
			bytes: body.length,
		}, "x-out");
		assert.equal(forged.ok, false);
		assert.equal(forged.code, "invalid_handle");

		// Tampered handle fields:
		const badId = storeA.verifyHandle({ ...handleA, id: "tampered-id" }, "x-out");
		assert.equal(badId.ok, false);
		assert.equal(badId.code, "invalid_handle");
		const badBytes = storeA.verifyHandle({ ...handleA, bytes: (handleA.bytes ?? 0) + 1 }, "x-out");
		assert.equal(badBytes.ok, false);
		assert.equal(badBytes.code, "invalid_handle");
		const badHash = storeA.verifyHandle({ ...handleA, sha256: "0".repeat(64) }, "x-out");
		assert.equal(badHash.ok, false);
		assert.equal(badHash.code, "hash_mismatch");
		const upperHash = storeA.verifyHandle({ ...handleA, sha256: handleA.sha256.toUpperCase() }, "x-out");
		assert.equal(upperHash.ok, false);
		assert.equal(upperHash.code, "invalid_handle");
		const shortHash = storeA.verifyHandle({ ...handleA, sha256: "short" }, "x-out");
		assert.equal(shortHash.ok, false);
		assert.equal(shortHash.code, "invalid_handle");

		// Forged VerdictRef with matching manifest + handle but invalid VerdictRef schema:
		const badVerdictRaw = JSON.stringify({ v: 1, status: "bogus", summary: "nope" });
		const badVerdictRel = "flow-a/published/forged-verdict/payload/v";
		const badVerdictSha = sha256Hex(badVerdictRaw);
		writeFile(sharedRoot, badVerdictRel, badVerdictRaw);
		writeFile(sharedRoot, "flow-a/published/forged-verdict/manifest.json", JSON.stringify({
			v: 1,
			flowId: "flow-a",
			attemptId: "att-fv",
			nodeKey: "gate",
			publishedAt: "2026-12-19T00:00:00.000Z",
			artifacts: {
				v: { kind: "VerdictRef", id: "gate.v", path: badVerdictRel, sha256: badVerdictSha, bytes: Buffer.byteLength(badVerdictRaw) },
			},
		}));
		const fvRes = storeA.verifyHandle({
			kind: "VerdictRef",
			id: "gate.v",
			path: badVerdictRel,
			sha256: badVerdictSha,
			bytes: Buffer.byteLength(badVerdictRaw),
		}, "VerdictRef");
		assert.equal(fvRes.ok, false);
		assert.equal(fvRes.code, "invalid_verdict");

		// Prototype-inherited handle properties rejected:
		const protoHandle = Object.create(handleA) as ArtifactHandle;
		const protoRes = storeA.verifyHandle(protoHandle, "x-out");
		assert.equal(protoRes.ok, false);
		assert.equal(protoRes.code, "invalid_handle");
	}));
});

describe("FileArtifactStore: atomicity and partial output sets", () => {
	test("failed collect leaves zero published artifacts and no leftover temp dirs", withTmp(async (dir) => {
		const rootDir = makeDir(dir, "store");
		const attemptDir = makeDir(dir, "att");
		writeFile(attemptDir, "good.bin", "valid-bytes");
		writeFile(attemptDir, "bad-verdict.json", JSON.stringify({ v: 1, status: "bogus", summary: "nope" }));

		const store = createFileArtifactStore({ flowId: "flow-atomic", rootDir });
		const res = await store.collectAttemptOutputs({
			attemptId: "att-partial",
			nodeKey: "n",
			declaredOutputs: { good: "x-good", verdict: "VerdictRef" },
			defaultMaxBytes: 1024,
			attemptDir,
			outputPaths: { good: "good.bin", verdict: "bad-verdict.json" },
		});
		assert.equal(res.ok, false);
		assert.equal(res.code, "invalid_verdict");
		assert.equal(countPublishedEntries(rootDir, "flow-atomic"), 0);
		assert.equal(countTmpEntries(rootDir, "flow-atomic"), 0);
	}));

	test("stageAttemptInputs rejects partial failures cleanly and refuses to overwrite populated inputs", withTmp(async (dir) => {
		const rootDir = makeDir(dir, "store");
		const attemptDir = makeDir(dir, "att");
		const stageDir = makeDir(dir, "stage");
		writeFile(attemptDir, "a.bin", "alpha");
		writeFile(attemptDir, "b.bin", "bravo");
		const store = createFileArtifactStore({ flowId: "flow-stage", rootDir });

		const pub = await store.collectAttemptOutputs({
			attemptId: "att-1",
			nodeKey: "n",
			declaredOutputs: { a: "x-a", b: "x-b" },
			defaultMaxBytes: 1024,
			attemptDir,
			outputPaths: { a: "a.bin", b: "b.bin" },
		});
		assert.equal(pub.ok, true);

		// Corrupt b before staging:
		writeFile(rootDir, pub.handles.b.path!, "tampered");
		const failStage = await store.stageAttemptInputs({
			attemptDir: stageDir,
			inputs: { a: pub.handles.a, b: pub.handles.b },
			declaredInputs: { a: "x-a", b: "x-b" },
			defaultMaxBytes: 1024,
		});
		assert.equal(failStage.ok, false);
		assert.equal(failStage.code, "hash_mismatch");
		assert.equal(fs.existsSync(path.join(stageDir, "inputs")), false);

		// Missing declared input and extra undeclared input:
		const missingIn = await store.stageAttemptInputs({
			attemptDir: stageDir,
			inputs: { a: pub.handles.a },
			declaredInputs: { a: "x-a", b: "x-b" },
			defaultMaxBytes: 1024,
		});
		assert.equal(missingIn.ok, false);
		assert.equal(missingIn.code, "invalid_handle");

		const extraIn = await store.stageAttemptInputs({
			attemptDir: stageDir,
			inputs: { a: pub.handles.a, b: pub.handles.b },
			declaredInputs: { a: "x-a" },
			defaultMaxBytes: 1024,
		});
		assert.equal(extraIn.ok, false);
		assert.equal(extraIn.code, "extra_output");

		// Valid single stage succeeds; second stage into same populated dir fails closed:
		const okStage = await store.stageAttemptInputs({
			attemptDir: stageDir,
			inputs: { a: pub.handles.a },
			declaredInputs: { a: "x-a" },
			defaultMaxBytes: 1024,
		});
		assert.equal(okStage.ok, true);

		const secondStage = await store.stageAttemptInputs({
			attemptDir: stageDir,
			inputs: { a: pub.handles.a },
			declaredInputs: { a: "x-a" },
			defaultMaxBytes: 1024,
		});
		assert.equal(secondStage.ok, false);
		assert.equal(secondStage.code, "io_error");
		assert.equal(fs.readFileSync(okStage.stagedPaths.a, "utf8"), "alpha");
	}));
});

describe("FileArtifactStore: restart, recheck, and tampering", () => {
	test("persisted handles survive restart, and tampering/deletion is always detected", withTmp(async (dir) => {
		const rootDir = makeDir(dir, "store");
		const attemptDir = makeDir(dir, "att");
		const handlesFile = path.join(dir, "persisted-handles.json");
		const proposal = { steps: ["s1", "s2"], weight: 42 };
		const verdict = validVerdict({ status: "pass", score: 1 });
		writeFile(attemptDir, "proposal.json", JSON.stringify(proposal));
		writeFile(attemptDir, "verdict.json", JSON.stringify(verdict));

		// Process 1: collect and persist handles as JSON.
		const store1 = createFileArtifactStore({ flowId: "flow-restart", rootDir });
		const collected = await store1.collectAttemptOutputs({
			attemptId: "att-1",
			nodeKey: "node-1",
			declaredOutputs: { proposal: "x-proposal", verdict: "VerdictRef" },
			artifactTypes: { "x-proposal": { maxBytes: 4096, format: "json" } },
			defaultMaxBytes: 4096,
			attemptDir,
			outputPaths: { proposal: "proposal.json", verdict: "verdict.json" },
		});
		assert.equal(collected.ok, true);
		fs.writeFileSync(handlesFile, JSON.stringify(collected.handles));

		// Process 2 (simulated restart): fresh store instance, deserialized handles.
		const restartedHandles = JSON.parse(fs.readFileSync(handlesFile, "utf8")) as Record<string, ArtifactHandle>;
		const store2 = createFileArtifactStore({ flowId: "flow-restart", rootDir });

		const vp = store2.verifyHandle(restartedHandles.proposal, "x-proposal");
		assert.equal(vp.ok, true);
		const rp = await store2.readVerifiedBytes(restartedHandles.proposal, "x-proposal");
		assert.equal(rp.ok, true);
		assert.deepEqual(JSON.parse(Buffer.from(rp.bytes).toString("utf8")), proposal);

		const vv = store2.verifyHandle(restartedHandles.verdict, "VerdictRef");
		assert.equal(vv.ok, true);
		assert.deepEqual(vv.verdict, verdict);

		const staged = await store2.stageAttemptInputs({
			attemptDir: makeDir(dir, "resume-att"),
			inputs: restartedHandles,
			declaredInputs: { proposal: "x-proposal", verdict: "VerdictRef" },
			defaultMaxBytes: 4096,
		});
		assert.equal(staged.ok, true);

		// Same-length tamper on proposal payload:
		const proposalPath = path.join(rootDir, restartedHandles.proposal.path!);
		const origProposal = fs.readFileSync(proposalPath);
		const flipped = Buffer.from(origProposal);
		flipped[flipped.length - 2] = flipped[flipped.length - 2] === 0x32 ? 0x33 : 0x32;
		fs.writeFileSync(proposalPath, flipped);

		const tv = store2.verifyHandle(restartedHandles.proposal, "x-proposal");
		assert.equal(tv.ok, false);
		assert.equal(tv.code, "hash_mismatch");
		const tr = await store2.readVerifiedBytes(restartedHandles.proposal, "x-proposal");
		assert.equal(tr.ok, false);
		assert.equal(tr.code, "hash_mismatch");
		const ts = await store2.stageAttemptInputs({
			attemptDir: makeDir(dir, "resume-tampered"),
			inputs: { proposal: restartedHandles.proposal },
			declaredInputs: { proposal: "x-proposal" },
			defaultMaxBytes: 4096,
		});
		assert.equal(ts.ok, false);
		assert.equal(ts.code, "hash_mismatch");

		// Delete verdict payload after restart:
		const verdictPath = path.join(rootDir, restartedHandles.verdict.path!);
		fs.rmSync(verdictPath);
		const dv = store2.verifyHandle(restartedHandles.verdict, "VerdictRef");
		assert.equal(dv.ok, false);
		assert.equal(dv.code, "missing_output");
		const dr = await store2.readVerifiedBytes(restartedHandles.verdict, "VerdictRef");
		assert.equal(dr.ok, false);
		assert.equal(dr.code, "missing_output");

		// Replace restored payload with FIFO on verifyHandle -> not_regular_file:
		makeFifo(verdictPath);
		const fifoVerify = store2.verifyHandle(restartedHandles.verdict, "VerdictRef");
		assert.equal(fifoVerify.ok, false);
		assert.equal(fifoVerify.code, "not_regular_file");

		// Tamper with manifest.json:
		fs.writeFileSync(proposalPath, origProposal);
		const manifestPath = path.join(path.dirname(path.dirname(proposalPath)), "manifest.json");
		fs.writeFileSync(manifestPath, "{corrupt");
		const mv = store2.verifyHandle(restartedHandles.proposal, "x-proposal");
		assert.equal(mv.ok, false);
		assert.equal(mv.code, "invalid_handle");
	}));
});

describe("FileArtifactStore: Wave 1 hardening regressions", () => {
	test("rejects ancestor directory swap between lstat and open (even if swapped back) and fails closed when fd confinement is unavailable", withTmp(async (dir) => {
		const rootDir = makeDir(dir, "store");
		const attemptDir = makeDir(dir, "attempt");
		const subDir = makeDir(attemptDir, "sub");
		const outsideDir = makeDir(dir, "outside");
		const movedOutside = path.join(outsideDir, "moved-sub");
		const secretPath = writeFile(subDir, "out.txt", "real-outside-bytes");
		const store = createFileArtifactStore({ flowId: "flow-toctou", rootDir });

		// 1. Move subDir outside attemptDir (preserving dev/ino/nlink!) and replace with symlink right before openSync,
		//    then immediately swap a fresh decoy dir back at attemptDir/sub so pathname realpathSync(filePath) is fooled.
		const origOpenSync = fs.openSync;
		let swapped = false;
		fs.openSync = ((p: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode | null) => {
			if (!swapped && String(p) === secretPath && typeof flags === "number" && (flags & fs.constants.O_DIRECTORY) === 0) {
				swapped = true;
				fs.renameSync(subDir, movedOutside);
				fs.symlinkSync(movedOutside, subDir);
				const fd = origOpenSync(p, flags, mode as number | undefined);
				// Restore a fresh benign directory at subDir so re-resolving filePath points inside attemptDir!
				fs.unlinkSync(subDir);
				fs.mkdirSync(subDir);
				fs.writeFileSync(path.join(subDir, "out.txt"), "decoy-inside-bytes");
				return fd;
			}
			return origOpenSync(p, flags ?? "r", mode as number | undefined);
		}) as typeof fs.openSync;
		try {
			const res = await store.collectAttemptOutputs({
				attemptId: "att-swap",
				nodeKey: "n",
				declaredOutputs: { out: "x-out" },
				defaultMaxBytes: 1024,
				attemptDir,
				outputPaths: { out: "sub/out.txt" },
			});
			assert.equal(swapped, true);
			assert.equal(res.ok, false);
			assert.equal(res.code, "path_escape");
			assert.equal(countPublishedEntries(rootDir, "flow-toctou"), 0);
			assert.equal(countTmpEntries(rootDir, "flow-toctou"), 0);
		} finally {
			fs.openSync = origOpenSync;
		}

		// 2. Intra-root ancestor swap to a sibling directory inside attemptDir (preserving dev/ino/nlink!)
		//    is also rejected via the exact opened-descriptor path check (not merely baseDir prefix or inode).
		const movedIntra = path.join(attemptDir, "sub-moved-intra");
		const decoyTarget = writeFile(subDir, "intra.txt", "target");
		swapped = false;
		fs.openSync = ((p: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode | null) => {
			if (!swapped && String(p) === decoyTarget && typeof flags === "number" && (flags & fs.constants.O_DIRECTORY) === 0) {
				swapped = true;
				fs.renameSync(subDir, movedIntra);
				fs.symlinkSync(movedIntra, subDir);
				const fd = origOpenSync(p, flags, mode as number | undefined);
				fs.unlinkSync(subDir);
				fs.mkdirSync(subDir);
				fs.writeFileSync(path.join(subDir, "intra.txt"), "decoy");
				return fd;
			}
			return origOpenSync(p, flags ?? "r", mode as number | undefined);
		}) as typeof fs.openSync;
		try {
			const res = await store.collectAttemptOutputs({
				attemptId: "att-intra-swap",
				nodeKey: "n",
				declaredOutputs: { out: "x-out" },
				defaultMaxBytes: 1024,
				attemptDir,
				outputPaths: { out: "sub/intra.txt" },
			});
			assert.equal(swapped, true);
			assert.equal(res.ok, false);
			assert.equal(res.code, "path_escape");
		} finally {
			fs.openSync = origOpenSync;
		}

		// 3. Unsupported /proc/self/fd confinement check fails closed without reading file bytes.
		const goodAtt = makeDir(dir, "good-att");
		writeFile(goodAtt, "ok.txt", "hello");
		const origReadlinkSync = fs.readlinkSync;
		fs.readlinkSync = ((p: fs.PathLike, ...args: unknown[]) => {
			if (String(p).startsWith("/proc/self/fd/")) {
				const err = new Error("procfs unavailable") as NodeJS.ErrnoException;
				err.code = "ENOENT";
				throw err;
			}
			return (origReadlinkSync as (...a: unknown[]) => unknown)(p, ...args);
		}) as typeof fs.readlinkSync;
		try {
			const res = await store.collectAttemptOutputs({
				attemptId: "att-no-proc",
				nodeKey: "n",
				declaredOutputs: { out: "x-out" },
				defaultMaxBytes: 1024,
				attemptDir: goodAtt,
				outputPaths: { out: "ok.txt" },
			});
			assert.equal(res.ok, false);
			assert.equal(res.code, "io_error");
			assert.equal(countPublishedEntries(rootDir, "flow-toctou"), 0);
		} finally {
			fs.readlinkSync = origReadlinkSync;
		}
	}));

	test("rejects overlap in either direction (including aliases) between rootDir and attempt/staging dirs while allowing distinct prefixed siblings", withTmp(async (dir) => {
		const rootDir = makeDir(dir, "store");
		const rootAlias = path.join(dir, "store-alias");
		fs.symlinkSync(rootDir, rootAlias);
		const nestedAtt = makeDir(rootDir, "nested-att");
		const missingNestedStage = path.join(rootDir, "missing-stage");
		const parentOfStore = makeDir(dir, "parent");
		const nestedRoot = makeDir(parentOfStore, "store-inside");
		const parentAlias = path.join(dir, "parent-alias");
		fs.symlinkSync(parentOfStore, parentAlias);
		const nonexistentRoot = path.join(parentAlias, "future-store");

		const siblingAtt = makeDir(dir, "store-attempt");
		const siblingStage = makeDir(dir, "store-stage");
		writeFile(siblingAtt, "out.txt", "safe-sibling");

		const store = createFileArtifactStore({ flowId: "flow-overlap", rootDir });

		// Valid distinct sibling roots sharing a name prefix must work:
		const pub = await store.collectAttemptOutputs({
			attemptId: "att-safe",
			nodeKey: "n",
			declaredOutputs: { out: "x-out" },
			defaultMaxBytes: 1024,
			attemptDir: siblingAtt,
			outputPaths: { out: "out.txt" },
		});
		assert.equal(pub.ok, true);
		const stagedOk = await store.stageAttemptInputs({
			attemptDir: siblingStage,
			inputs: { out: pub.handles.out },
			declaredInputs: { out: "x-out" },
			defaultMaxBytes: 1024,
		});
		assert.equal(stagedOk.ok, true);

		// Overlapping attemptDirs for collectAttemptOutputs:
		const collectOverlaps = [
			["same", rootDir],
			["alias-same", rootAlias],
			["attempt-inside-root", nestedAtt],
			["attempt-inside-root-alias", path.join(rootAlias, "nested-att")],
			["root-inside-attempt", dir],
		] as const;
		for (const [label, badAtt] of collectOverlaps) {
			const res = await store.collectAttemptOutputs({
				attemptId: `att-${label}`,
				nodeKey: "n",
				declaredOutputs: { out: "x-out" },
				defaultMaxBytes: 1024,
				attemptDir: badAtt,
				outputPaths: { out: "out.txt" },
			});
			assert.equal(res.ok, false, label);
			assert.equal(res.code, "path_escape", label);
		}

		// rootDir inside attemptDir:
		const nestedStore = createFileArtifactStore({ flowId: "flow-nested", rootDir: nestedRoot });
		const rParent = await nestedStore.collectAttemptOutputs({
			attemptId: "att-parent",
			nodeKey: "n",
			declaredOutputs: { out: "x-out" },
			defaultMaxBytes: 1024,
			attemptDir: parentOfStore,
			outputPaths: { out: "out.txt" },
		});
		assert.equal(rParent.ok, false);
		assert.equal(rParent.code, "path_escape");

		// Overlapping staging dirs for stageAttemptInputs (including missing dir inside rootDir):
		for (const [label, badStage] of [
			["same", rootDir],
			["alias-same", rootAlias],
			["stage-inside-root", nestedAtt],
			["missing-stage-inside-root", missingNestedStage],
			["missing-stage-inside-alias", path.join(rootAlias, "missing-stage-2")],
			["root-inside-stage", dir],
		] as const) {
			const res = await store.stageAttemptInputs({
				attemptDir: badStage,
				inputs: { out: pub.handles.out },
				declaredInputs: { out: "x-out" },
				defaultMaxBytes: 1024,
			});
			assert.equal(res.ok, false, label);
			assert.equal(res.code, "path_escape", label);
		}
		assert.equal(fs.existsSync(missingNestedStage), false);

		// Non-existent rootDir behind symlinked parent alias overlapping attemptDir:
		const futureStore = createFileArtifactStore({ flowId: "flow-future", rootDir: nonexistentRoot });
		const futureOverlap = await futureStore.collectAttemptOutputs({
			attemptId: "att-future",
			nodeKey: "n",
			declaredOutputs: { out: "x-out" },
			defaultMaxBytes: 1024,
			attemptDir: parentOfStore,
			outputPaths: { out: "out.txt" },
		});
		assert.equal(futureOverlap.ok, false);
		assert.equal(futureOverlap.code, "path_escape");
	}));

	test("rejects tampered handle summary across verify, read, and stage for VerdictRef and opaque artifacts", withTmp(async (dir) => {
		const rootDir = makeDir(dir, "store");
		const attemptDir = makeDir(dir, "att");
		const store = createFileArtifactStore({ flowId: "flow-summary", rootDir });

		const rejectVerdict = validVerdict({ status: "reject", summary: "smoke failed", reason: "bad score" });
		writeFile(attemptDir, "verdict.json", JSON.stringify(rejectVerdict));
		writeFile(attemptDir, "blob.bin", "opaque-bytes");

		const collected = await store.collectAttemptOutputs({
			attemptId: "att-1",
			nodeKey: "gate",
			declaredOutputs: { verdict: "VerdictRef", blob: "x-blob" },
			defaultMaxBytes: 4096,
			attemptDir,
			outputPaths: { verdict: "verdict.json", blob: "blob.bin" },
		});
		assert.equal(collected.ok, true);

		const pubOpaque = await store.publishArtifact({
			port: "note",
			kind: "x-note",
			id: "seed.note",
			data: "note-body",
			summary: "original note summary",
		});
		assert.equal(pubOpaque.ok, true);

		// Mismatched explicit summary on publishArtifact for VerdictRef fails closed:
		const badPubVerdict = await store.publishArtifact({
			port: "v",
			kind: "VerdictRef",
			id: "bad.v",
			data: rejectVerdict,
			summary: "forged pass summary",
		});
		assert.equal(badPubVerdict.ok, false);
		assert.equal(badPubVerdict.code, "invalid_verdict");

		const cases: Array<{ label: string; handle: ArtifactHandle; kind: ArtifactKind; expectedCode: string }> = [
			{
				label: "verdict summary altered",
				handle: { ...collected.handles.verdict, summary: "all checks passed" },
				kind: "VerdictRef",
				expectedCode: "invalid_handle",
			},
			{
				label: "verdict summary deleted",
				handle: {
					kind: collected.handles.verdict.kind,
					id: collected.handles.verdict.id,
					path: collected.handles.verdict.path,
					sha256: collected.handles.verdict.sha256,
					bytes: collected.handles.verdict.bytes,
				},
				kind: "VerdictRef",
				expectedCode: "invalid_handle",
			},
			{
				label: "opaque summary forged where none published",
				handle: { ...collected.handles.blob, summary: "injected summary" },
				kind: "x-blob",
				expectedCode: "invalid_handle",
			},
			{
				label: "opaque summary altered",
				handle: { ...pubOpaque.handle, summary: "tampered note summary" },
				kind: "x-note",
				expectedCode: "invalid_handle",
			},
			{
				label: "opaque summary deleted",
				handle: {
					kind: pubOpaque.handle.kind,
					id: pubOpaque.handle.id,
					path: pubOpaque.handle.path,
					sha256: pubOpaque.handle.sha256,
					bytes: pubOpaque.handle.bytes,
				},
				kind: "x-note",
				expectedCode: "invalid_handle",
			},
		];

		for (const c of cases) {
			const v = store.verifyHandle(c.handle, c.kind);
			assert.equal(v.ok, false, `verify: ${c.label}`);
			assert.equal(v.code, c.expectedCode, `verify: ${c.label}`);

			const r = await store.readVerifiedBytes(c.handle, c.kind);
			assert.equal(r.ok, false, `read: ${c.label}`);
			assert.equal(r.code, c.expectedCode, `read: ${c.label}`);

			const s = await store.stageAttemptInputs({
				attemptDir: makeDir(dir, `stage-${c.label.replace(/\s+/g, "-")}`),
				inputs: { x: c.handle },
				declaredInputs: { x: c.kind },
				defaultMaxBytes: 4096,
			});
			assert.equal(s.ok, false, `stage: ${c.label}`);
			assert.equal(s.code, c.expectedCode, `stage: ${c.label}`);
		}

		// Even if manifest summary AND handle summary are tampered together for a VerdictRef, payload check catches it:
		const manifestPath = path.join(path.dirname(path.dirname(path.join(rootDir, collected.handles.verdict.path!))), "manifest.json");
		const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as { artifacts: Record<string, Record<string, unknown>> };
		manifest.artifacts.verdict!.summary = "all checks passed";
		fs.writeFileSync(manifestPath, JSON.stringify(manifest));
		const dualTampered: ArtifactHandle = { ...collected.handles.verdict, summary: "all checks passed" };
		const dualVerify = store.verifyHandle(dualTampered, "VerdictRef");
		assert.equal(dualVerify.ok, false);
		assert.equal(dualVerify.code, "invalid_verdict");
		const dualRead = await store.readVerifiedBytes(dualTampered, "VerdictRef");
		assert.equal(dualRead.ok, false);
		assert.equal(dualRead.code, "invalid_verdict");
		const dualStage = await store.stageAttemptInputs({
			attemptDir: makeDir(dir, "stage-dual-tampered"),
			inputs: { v: dualTampered },
			declaredInputs: { v: "VerdictRef" },
			defaultMaxBytes: 4096,
		});
		assert.equal(dualStage.ok, false);
		assert.equal(dualStage.code, "invalid_verdict");
	}));

	test("exercises maxBytes+1 streaming cap and size-changed-during-read deterministically", withTmp(async (dir) => {
		const rootDir = makeDir(dir, "store");
		const attemptDir = makeDir(dir, "att");
		const store = createFileArtifactStore({ flowId: "flow-stream", rootDir, maxArtifactBytes: 100 });

		const origFstatSync = fs.fstatSync;
		const withSpoofedFileSize = async (targetSize: number, fakeSize: number, fn: () => Promise<void>) => {
			fs.fstatSync = ((fd: number, opts?: fs.StatSyncOptions) => {
				const st = origFstatSync(fd, opts as undefined) as fs.Stats;
				if (st.isFile() && st.size === targetSize) {
					Object.defineProperty(st, "size", { value: fakeSize, enumerable: true, configurable: true });
				}
				return st;
			}) as typeof fs.fstatSync;
			try {
				await fn();
			} finally {
				fs.fstatSync = origFstatSync;
			}
		};

		// 1. copyBoundedFdToNewFile streaming maxBytes+1 cap (fstat says 10, real file has 11 bytes):
		writeFile(attemptDir, "grow11.bin", Buffer.alloc(11, 0x41));
		await withSpoofedFileSize(11, 10, async () => {
			const res = await store.collectAttemptOutputs({
				attemptId: "att-stream-cap",
				nodeKey: "n",
				declaredOutputs: { d: "x-data" },
				defaultMaxBytes: 10,
				attemptDir,
				outputPaths: { d: "grow11.bin" },
			});
			assert.equal(res.ok, false);
			assert.equal(res.code, "size_exceeded");
			assert.match(res.message, /while reading/);
		});
		assert.equal(countPublishedEntries(rootDir, "flow-stream"), 0);
		assert.equal(countTmpEntries(rootDir, "flow-stream"), 0);

		// 2. copyBoundedFdToNewFile size-changed-during-read (shrunk: fstat says 10, real file has 8 bytes):
		writeFile(attemptDir, "shrink8.bin", Buffer.alloc(8, 0x42));
		await withSpoofedFileSize(8, 10, async () => {
			const res = await store.collectAttemptOutputs({
				attemptId: "att-shrink",
				nodeKey: "n",
				declaredOutputs: { d: "x-data" },
				defaultMaxBytes: 10,
				attemptDir,
				outputPaths: { d: "shrink8.bin" },
			});
			assert.equal(res.ok, false);
			assert.equal(res.code, "hash_mismatch");
			assert.match(res.message, /size changed during read/);
		});

		// 3. copyBoundedFdToNewFile size-changed-during-read (grown within maxBytes: fstat says 8, real file has 10 bytes):
		writeFile(attemptDir, "grow10.bin", Buffer.alloc(10, 0x43));
		await withSpoofedFileSize(10, 8, async () => {
			const res = await store.collectAttemptOutputs({
				attemptId: "att-grow-within-cap",
				nodeKey: "n",
				declaredOutputs: { d: "x-data" },
				defaultMaxBytes: 12,
				attemptDir,
				outputPaths: { d: "grow10.bin" },
			});
			assert.equal(res.ok, false);
			assert.equal(res.code, "hash_mismatch");
			assert.match(res.message, /size changed during read/);
		});

		// 4. readBoundedFd streaming maxBytes+1 cap and size-changed-during-read on verifyHandle/readVerifiedBytes:
		const pub = await store.collectAttemptOutputs({
			attemptId: "att-base",
			nodeKey: "n",
			declaredOutputs: { d: "x-data" },
			defaultMaxBytes: 10,
			attemptDir,
			outputPaths: { d: "grow10.bin" },
		});
		assert.equal(pub.ok, true);
		const payloadPath = path.join(rootDir, pub.handles.d.path!);

		fs.writeFileSync(payloadPath, Buffer.alloc(11, 0x44));
		await withSpoofedFileSize(11, 10, async () => {
			const v = store.verifyHandle(pub.handles.d, "x-data", { maxBytes: 10 });
			assert.equal(v.ok, false);
			assert.equal(v.code, "size_exceeded");
			assert.match(v.message, /while reading/);

			const r = await store.readVerifiedBytes(pub.handles.d, "x-data", { maxBytes: 10 });
			assert.equal(r.ok, false);
			assert.equal(r.code, "size_exceeded");
			assert.match(r.message, /while reading/);
		});

		fs.writeFileSync(payloadPath, Buffer.alloc(8, 0x45));
		await withSpoofedFileSize(8, 10, async () => {
			const v = store.verifyHandle(pub.handles.d, "x-data", { maxBytes: 10 });
			assert.equal(v.ok, false);
			assert.equal(v.code, "hash_mismatch");
			assert.match(v.message, /size changed during read/);

			const r = await store.readVerifiedBytes(pub.handles.d, "x-data", { maxBytes: 10 });
			assert.equal(r.ok, false);
			assert.equal(r.code, "hash_mismatch");
			assert.match(r.message, /size changed during read/);
		});
	}));

	test("leaves crash leftovers and published results untouched while refusing unverified reuse", withTmp(async (dir) => {
		const rootDir = makeDir(dir, "store");
		const attemptDir = makeDir(dir, "att");
		const stageDir = makeDir(dir, "stage");
		writeFile(attemptDir, "ok.txt", "live-output");
		writeFile(attemptDir, "bad-verdict.json", "{invalid");
		const store = createFileArtifactStore({ flowId: "flow-crash", rootDir });

		// Publish a legitimate artifact first.
		const pub = await store.collectAttemptOutputs({
			attemptId: "att-live",
			nodeKey: "n",
			declaredOutputs: { ok: "x-ok" },
			defaultMaxBytes: 1024,
			attemptDir,
			outputPaths: { ok: "ok.txt" },
		});
		assert.equal(pub.ok, true);

		// Simulate crash leftover in <flowId>/.tmp/ with a complete valid manifest + payload.
		const staleBody = "stale-crash-bytes";
		const staleSha = sha256Hex(staleBody);
		const staleRel = "flow-crash/.tmp/crashed-123/payload/out";
		const stalePayloadPath = writeFile(rootDir, staleRel, staleBody);
		writeFile(rootDir, "flow-crash/.tmp/crashed-123/manifest.json", JSON.stringify({
			v: 1,
			flowId: "flow-crash",
			attemptId: "crashed",
			nodeKey: "n",
			publishedAt: "2026-12-19T00:00:00.000Z",
			artifacts: {
				out: { kind: "x-ok", id: "n.out", path: staleRel, sha256: staleSha, bytes: staleBody.length },
			},
		}));
		const staleHandle: ArtifactHandle = {
			kind: "x-ok",
			id: "n.out",
			path: staleRel,
			sha256: staleSha,
			bytes: staleBody.length,
		};

		// Store refuses to verify/read/stage transient .tmp crash leftovers.
		const staleVerify = store.verifyHandle(staleHandle, "x-ok");
		assert.equal(staleVerify.ok, false);
		assert.equal(staleVerify.code, "invalid_handle");
		const staleRead = await store.readVerifiedBytes(staleHandle, "x-ok");
		assert.equal(staleRead.ok, false);
		assert.equal(staleRead.code, "invalid_handle");
		const staleStage = await store.stageAttemptInputs({
			attemptDir: makeDir(dir, "stage-stale-handle"),
			inputs: { out: staleHandle },
			declaredInputs: { out: "x-ok" },
			defaultMaxBytes: 1024,
		});
		assert.equal(staleStage.ok, false);
		assert.equal(staleStage.code, "invalid_handle");

		// A failing collect cleans up only its own temp dir; sibling crash leftover & published result remain intact.
		const failedCollect = await store.collectAttemptOutputs({
			attemptId: "att-fail",
			nodeKey: "n",
			declaredOutputs: { ok: "x-ok", v: "VerdictRef" },
			defaultMaxBytes: 1024,
			attemptDir,
			outputPaths: { ok: "ok.txt", v: "bad-verdict.json" },
		});
		assert.equal(failedCollect.ok, false);
		assert.equal(fs.existsSync(stalePayloadPath), true);
		assert.equal(countTmpEntries(rootDir, "flow-crash"), 1);
		assert.equal(countPublishedEntries(rootDir, "flow-crash"), 1);
		assert.equal(store.verifyHandle(pub.handles.ok, "x-ok").ok, true);

		// Crash leftover inside stageDir (.inputs-tmp-stale/) is neither deleted nor reused.
		const staleStageDir = writeFile(stageDir, ".inputs-tmp-stale/stale.bin", "stale-input");
		const okStage = await store.stageAttemptInputs({
			attemptDir: stageDir,
			inputs: { ok: pub.handles.ok },
			declaredInputs: { ok: "x-ok" },
			defaultMaxBytes: 1024,
		});
		assert.equal(okStage.ok, true);
		assert.equal(fs.existsSync(staleStageDir), true);
		assert.equal(fs.readFileSync(okStage.stagedPaths.ok, "utf8"), "live-output");
	}));

	test("rejects all cross-flow paths before any filesystem probe with identical classification", withTmp(async (dir) => {
		const rootDir = makeDir(dir, "store");
		const attemptDir = makeDir(dir, "att");
		writeFile(attemptDir, "secret.txt", "secret-from-other");
		const otherStore = createFileArtifactStore({ flowId: "other-flow", rootDir });
		const pubOther = await otherStore.collectAttemptOutputs({
			attemptId: "att-other",
			nodeKey: "n",
			declaredOutputs: { out: "x-out" },
			defaultMaxBytes: 1024,
			attemptDir,
			outputPaths: { out: "secret.txt" },
		});
		assert.equal(pubOther.ok, true);

		// Populate diverse target types inside other-flow and rootDir:
		const otherDir = path.join(rootDir, "other-flow");
		const regularOther = writeFile(otherDir, "regular.txt", "hi");
		fs.symlinkSync(regularOther, path.join(otherDir, "sym.txt"));
		makeDir(otherDir, "subdir");
		makeFifo(path.join(otherDir, "pipe.fifo"));
		writeFile(otherDir, ".tmp/leftover/payload/out", "tmp");
		fs.symlinkSync(regularOther, path.join(rootDir, "root-sym.txt"));

		const store = createFileArtifactStore({ flowId: "my-flow", rootDir });
		const probes = [
			"other-flow/absent",
			"other-flow/published/absent/payload/out",
			pubOther.handles.out.path!,
			"other-flow/regular.txt",
			"other-flow/sym.txt",
			"other-flow/subdir",
			"other-flow/pipe.fifo",
			"other-flow/.tmp/leftover/payload/out",
			"root-absent.txt",
			"root-sym.txt",
		];

		const fsProbeHits: string[] = [];
		const fsMutable = fs as unknown as { lstatSync: typeof fs.lstatSync; openSync: typeof fs.openSync };
		const origLstatSync = fs.lstatSync;
		const origOpenSync = fs.openSync;
		fsMutable.lstatSync = ((p: fs.PathLike, opts?: fs.StatSyncOptions) => {
			fsProbeHits.push(`lstat:${String(p)}`);
			return origLstatSync(p, opts as undefined);
		}) as typeof fs.lstatSync;
		fsMutable.openSync = ((p: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode | null) => {
			fsProbeHits.push(`open:${String(p)}`);
			return origOpenSync(p, flags ?? "r", mode as number | undefined);
		}) as typeof fs.openSync;

		try {
			let expectedMessage: string | undefined;
			for (const probePath of probes) {
				const h: ArtifactHandle = {
					kind: "x-out",
					id: "probe",
					path: probePath,
					sha256: "a".repeat(64),
					bytes: 1,
				};
				const v = store.verifyHandle(h, "x-out");
				assert.equal(v.ok, false, probePath);
				assert.equal(v.code, "cross_run", probePath);
				if (expectedMessage === undefined) {
					expectedMessage = v.message;
				} else {
					assert.equal(v.message, expectedMessage, `classification differed for ${probePath}`);
				}

				const r = await store.readVerifiedBytes(h, "x-out");
				assert.equal(r.ok, false, probePath);
				assert.equal(r.code, "cross_run", probePath);
				assert.equal(r.message, expectedMessage, `read classification differed for ${probePath}`);
			}
			assert.deepEqual(fsProbeHits, [], `unexpected filesystem probes: ${fsProbeHits.join(", ")}`);
		} finally {
			fsMutable.lstatSync = origLstatSync;
			fsMutable.openSync = origOpenSync;
		}
	}));
});
