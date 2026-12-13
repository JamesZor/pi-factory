import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { FlowManager } from "../extensions/pi-factory/v2/flow/index.ts";
import { createFlowCheckpoint, GraphExecutor, specSha256 } from "../extensions/pi-factory/v2/graph/index.ts";
import {
	closeActiveMockupServers,
	getActiveMockupSession,
	lockMockupDecision,
	mockupGate,
	openMockup,
	parseMockupSpecTokens,
	startLoopbackHtmlServer,
} from "../extensions/pi-factory/v2/nodes/mockup-gate.ts";
import { canonicalJson, sha256Hex, V2_LOCKED_SPEC, type NodeSpec, type WorkflowSpec } from "../extensions/pi-factory/v2/types.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const REAL_V2_HTML = path.join(REPO_ROOT, "workbench", "v2.html");

function gitSync(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function makeTempRepo(t: TestContext): string {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pf-v2-mockup-"));
	t.after(async () => {
		await closeActiveMockupServers(cwd);
		fs.rmSync(cwd, { recursive: true, force: true });
	});
	gitSync(cwd, "init", "-q", "-b", "main");
	gitSync(cwd, "config", "user.name", "Mockup test");
	gitSync(cwd, "config", "user.email", "test@example.com");
	gitSync(cwd, "config", "commit.gpgsign", "false");
	fs.writeFileSync(path.join(cwd, "README.md"), "base\n");
	gitSync(cwd, "add", "README.md");
	gitSync(cwd, "commit", "-qm", "initial");
	return cwd;
}

function makeUiCtx(cwd: string) {
	const notices: Array<{ text: string; level?: string }> = [];
	const ctx = {
		cwd,
		hasUI: true,
		ui: {
			notify: (text: string, level?: string) => {
				notices.push({ text, level });
			},
		},
	} as unknown as ExtensionContext;
	return { ctx, notices };
}

function rawHttpRequest(opts: {
	host: string;
	port: number;
	method: string;
	path: string;
	headers?: Record<string, string>;
	body?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
	return new Promise((resolveReq, reject) => {
		const req = http.request(
			{
				hostname: opts.host,
				port: opts.port,
				method: opts.method,
				path: opts.path,
				headers: opts.headers,
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
				res.on("end", () => {
					resolveReq({
						status: res.statusCode ?? 0,
						headers: res.headers,
						body: Buffer.concat(chunks).toString("utf8"),
					});
				});
			},
		);
		req.on("error", reject);
		if (opts.body !== undefined) req.write(opts.body);
		req.end();
	});
}

describe("parseMockupSpecTokens", () => {
	test("accepts valid single and pipe-separated tokens and normalizes spacing", () => {
		const res = parseMockupSpecTokens("  V1:box-swimlanes  |V2:split-accordion|  D1:box_dag | G1:spacer.v2  ");
		assert.equal(res.ok, true);
		if (!res.ok) return;
		assert.equal(res.normalized, "V1:box-swimlanes | V2:split-accordion | D1:box_dag | G1:spacer.v2");
		assert.deepEqual(res.tokens, [
			{ key: "V1", value: "box-swimlanes" },
			{ key: "V2", value: "split-accordion" },
			{ key: "D1", value: "box_dag" },
			{ key: "G1", value: "spacer.v2" },
		]);

		const locked = parseMockupSpecTokens(V2_LOCKED_SPEC);
		assert.equal(locked.ok, true);
		if (locked.ok) {
			assert.equal(locked.normalized, V2_LOCKED_SPEC);
			assert.equal(locked.tokens.length, 7);
		}
	});

	test("rejects duplicate keys", () => {
		const res = parseMockupSpecTokens("V1:box-swimlanes | V2:split | V1:compact");
		assert.equal(res.ok, false);
		if (!res.ok) assert.match(res.message, /Duplicate token key/i);
	});

	test("rejects empty, malformed, and invalid key/value tokens", () => {
		const badInputs = [
			"",
			"   ",
			"V1",
			"V1:",
			":box-swimlanes",
			"V1:box | ",
			"| V1:box",
			"V1:box | | V2:split",
			"1V:box", // key must start with letter
			"V1:-box", // value must start with alnum
			"V1:box:extra", // colon not allowed in value
			"V1:box swimlanes", // space not allowed in value
			`${"A".repeat(17)}:ok`, // key > 16 chars
			`V1:${"a".repeat(65)}`, // value > 64 chars
			"V1:box\x1b[31m", // terminal escape
		];
		for (const input of badInputs) {
			const res = parseMockupSpecTokens(input);
			assert.equal(res.ok, false, `expected rejection for ${JSON.stringify(input)}`);
		}
	});
});

describe("read-only loopback HTML server (real workbench/v2.html)", () => {
	test("serves real workbench/v2.html on valid token, rejects bad token, POST, and non-loopback Host", async (t) => {
		const html = fs.readFileSync(REAL_V2_HTML, "utf8");
		const expectedSha = sha256Hex(Buffer.from(html, "utf8"));
		const server = await startLoopbackHtmlServer({ html, title: "pi-factory V2 Workbench" });
		t.after(() => server.close());

		assert.equal(server.host, "127.0.0.1");
		assert.match(server.token, /^[0-9a-f]{32}$/);
		assert.equal(server.url, `http://127.0.0.1:${server.port}/${server.token}`);

		// 1. GET with valid token -> 200 + exact HTML + security headers
		const okRes = await rawHttpRequest({
			host: "127.0.0.1",
			port: server.port,
			method: "GET",
			path: `/${server.token}`,
			headers: { Host: `127.0.0.1:${server.port}` },
		});
		assert.equal(okRes.status, 200);
		assert.equal(okRes.body, html);
		assert.match(String(okRes.headers["content-type"]), /text\/html/);
		assert.match(String(okRes.headers["content-security-policy"]), /connect-src 'none'/);
		assert.match(String(okRes.headers["content-security-policy"]), /form-action 'none'/);
		assert.equal(okRes.headers["x-content-type-options"], "nosniff");
		assert.equal(okRes.headers["cache-control"], "no-store");

		// 2. GET healthz with valid token -> 200 JSON with sha256
		const healthRes = await rawHttpRequest({
			host: "127.0.0.1",
			port: server.port,
			method: "GET",
			path: `/${server.token}/healthz`,
			headers: { Host: `127.0.0.1:${server.port}` },
		});
		assert.equal(healthRes.status, 200);
		const healthJson = JSON.parse(healthRes.body) as { ok: boolean; sha256: string };
		assert.equal(healthJson.ok, true);
		assert.equal(healthJson.sha256, expectedSha);

		// 3. GET with bad token -> 404
		const badTokenRes = await rawHttpRequest({
			host: "127.0.0.1",
			port: server.port,
			method: "GET",
			path: "/00000000000000000000000000000000",
			headers: { Host: `127.0.0.1:${server.port}` },
		});
		assert.equal(badTokenRes.status, 404);

		// 4. POST -> 405 Method Not Allowed (zero browser POST write API!)
		const postRes = await rawHttpRequest({
			host: "127.0.0.1",
			port: server.port,
			method: "POST",
			path: `/${server.token}`,
			headers: { Host: `127.0.0.1:${server.port}`, "Content-Type": "application/json" },
			body: JSON.stringify({ specTokens: "V1:evil" }),
		});
		assert.equal(postRes.status, 405);
		assert.equal(postRes.headers.allow, "GET, HEAD");

		// 5. Non-loopback Host header (DNS rebinding) -> 403
		const rebindRes = await rawHttpRequest({
			host: "127.0.0.1",
			port: server.port,
			method: "GET",
			path: `/${server.token}`,
			headers: { Host: `evil.example.com:${server.port}` },
		});
		assert.equal(rebindRes.status, 403);
	});

	test("refuses non-loopback bind host", async () => {
		await assert.rejects(
			() => startLoopbackHtmlServer({ html: "<h1>no</h1>", host: "0.0.0.0" }),
			/loopback host/i,
		);
	});
});

describe("/factory mockup command confinement, lifecycle, and lock", () => {
	test("rejects path traversal, outside absolute paths, symlink escapes, and non-.html files", async (t) => {
		const cwd = makeTempRepo(t);
		const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-v2-outside-"));
		t.after(() => fs.rmSync(outsideDir, { recursive: true, force: true }));
		const outsideHtml = path.join(outsideDir, "escape.html");
		fs.writeFileSync(outsideHtml, "<h1>outside</h1>\n");

		fs.mkdirSync(path.join(cwd, "workbench"), { recursive: true });
		fs.symlinkSync(outsideHtml, path.join(cwd, "workbench", "symlink-escape.html"));
		fs.writeFileSync(path.join(cwd, "workbench", "notes.txt"), "not html\n");

		const manager = new FlowManager(cwd);
		manager.initProject();
		const { ctx } = makeUiCtx(cwd);

		await assert.rejects(() => openMockup(manager, "../escape.html", ctx), /traversal/i);
		await assert.rejects(() => openMockup(manager, "workbench/../../escape.html", ctx), /traversal/i);
		await assert.rejects(() => openMockup(manager, outsideHtml, ctx), /escapes repository root/i);
		await assert.rejects(() => openMockup(manager, "workbench/symlink-escape.html", ctx), /symlink escapes repository root/i);
		await assert.rejects(() => openMockup(manager, "workbench/notes.txt", ctx), /\.html/i);
		assert.equal(getActiveMockupSession(cwd), undefined);
	});

	test("opens real workbench/v2.html, supports status/reopen/close, and locks human-settled DecisionRecord into DECISIONS.md", async (t) => {
		const cwd = makeTempRepo(t);
		fs.mkdirSync(path.join(cwd, "workbench"), { recursive: true });
		const html = fs.readFileSync(REAL_V2_HTML, "utf8");
		const htmlSha = sha256Hex(Buffer.from(html, "utf8"));
		fs.writeFileSync(path.join(cwd, "workbench", "v2.html"), html);

		const manager = new FlowManager(cwd);
		manager.initProject();
		const { ctx, notices } = makeUiCtx(cwd);

		// Open preview server
		await openMockup(manager, "workbench/v2.html", ctx);
		const session1 = getActiveMockupSession(cwd);
		assert.ok(session1, "expected active mockup session");
		assert.equal(session1.htmlRelPath, "workbench/v2.html");
		assert.equal(session1.artifactSha256, htmlSha);
		assert.match(notices[0].text, new RegExp(session1.server.url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
		assert.match(notices[0].text, new RegExp(`ssh -N -L ${session1.server.port}:127\\.0\\.0\\.1:${session1.server.port}`));
		assert.match(notices[0].text, new RegExp(htmlSha.slice(0, 12)));
		assert.match(notices[0].text, /\/factory mockup lock <TOKENS>/);

		// Status command reports active server
		await openMockup(manager, "status", ctx);
		assert.match(notices[1].text, new RegExp(session1.server.url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

		// Re-opening replaces and closes the previous server
		await openMockup(manager, "open workbench/v2.html", ctx);
		const session2 = getActiveMockupSession(cwd);
		assert.ok(session2);
		assert.notEqual(session2.server.token, session1.server.token);

		// Verify live GET works on session2
		const getRes = await rawHttpRequest({
			host: "127.0.0.1",
			port: session2.server.port,
			method: "GET",
			path: `/${session2.server.token}`,
			headers: { Host: `127.0.0.1:${session2.server.port}` },
		});
		assert.equal(getRes.status, 200);
		assert.equal(getRes.body, html);

		// Lock spec tokens -> settles DecisionRecord bound to sha256(html), closes server, writes DECISIONS.md
		await openMockup(manager, "lock V1:box-swimlanes  |  V2:split-accordion", ctx);
		assert.equal(getActiveMockupSession(cwd), undefined, "server should close after lock");

		const snap = manager.store.loadSnapshot();
		assert.equal(snap.decisions.length, 1);
		const dec = snap.decisions[0];
		assert.equal(dec.status, "settled");
		assert.equal(dec.settledBy, "human");
		assert.equal(dec.specTokens, "V1:box-swimlanes | V2:split-accordion");
		assert.equal(dec.artifactSha256, htmlSha);

		const decisionsMd = fs.readFileSync(path.join(cwd, ".factory", "memory", "DECISIONS.md"), "utf8");
		assert.match(decisionsMd, /## Settled Decisions/);
		assert.match(decisionsMd, /V1:box-swimlanes \| V2:split-accordion/);
		assert.match(decisionsMd, new RegExp(htmlSha));

		// Status/close after lock report inactive
		await openMockup(manager, "close", ctx);
		assert.match(notices[notices.length - 1].text, /No active mockup preview server/i);
	});
});

describe("mockupGate NodeHandler", () => {
	test("transitions needs_you -> done (DecisionRef) once locked, and returns needs_you if HTML hash changes", async (t) => {
		const cwd = makeTempRepo(t);
		fs.mkdirSync(path.join(cwd, "workbench"), { recursive: true });
		const htmlV1 = "<!doctype html><html><head><title>Workbench v1</title></head><body>v1</body></html>\n";
		const htmlPath = path.join(cwd, "workbench", "ui.html");
		fs.writeFileSync(htmlPath, htmlV1);
		const shaV1 = sha256Hex(Buffer.from(htmlV1, "utf8"));

		const manager = new FlowManager(cwd);
		manager.initProject();

		const workflow: WorkflowSpec = {
			version: 1,
			id: "ui-design",
			label: "UI Design Flow",
			isolation: "read_research",
			inputs: {},
			outputs: { decision: "DecisionRef" },
			nodes: [
				{
					id: "visual-lock",
					kind: "gate",
					via: "mockup",
					outputs: { decision: "DecisionRef" },
					config: {
						repoRoot: cwd,
						artifactPath: "workbench/ui.html",
						requiredKeys: ["V1", "V2"],
						title: "TUI Layout Lock",
					},
				},
			],
			edges: [["visual-lock.decision", "$out.decision"]],
		};
		manager.store.approveSpec(workflow.id, specSha256(workflow));

		const executor = new GraphExecutor({
			workflow,
			handlers: { gate: mockupGate },
		});

		// 1. Before any decision -> needs_you (never auto-approves!)
		const cp1 = createFlowCheckpoint("flow-ui-1", workflow);
		const run1 = await executor.run({
			flowId: "flow-ui-1",
			isolation: "read_research",
			checkpoint: cp1,
			subgraphs: new Map(),
			isSpecApproved: (id, sha) => manager.store.isSpecApproved(id, sha),
		});
		assert.equal(run1.status, "needs_you");
		assert.match(run1.error ?? "", /\/factory mockup workbench\/ui\.html/);
		assert.match(run1.error ?? "", /\/factory mockup lock V1:<value> \| V2:<value>/);

		// 2. Provisional (agent-proposed) decision is NOT enough -> still needs_you
		manager.store.proposeDecision({
			date: "2026-12-13",
			title: "Agent guess",
			text: "Provisional",
			proposedBy: "agent:planner",
			specTokens: "V1:box-swimlanes | V2:split-accordion",
			artifactSha256: shaV1,
		});
		const cp2 = createFlowCheckpoint("flow-ui-2", workflow);
		const run2 = await executor.run({
			flowId: "flow-ui-2",
			isolation: "read_research",
			checkpoint: cp2,
			subgraphs: new Map(),
			isSpecApproved: (id, sha) => manager.store.isSpecApproved(id, sha),
		});
		assert.equal(run2.status, "needs_you");

		// 3. Human locks with missing required key V2 -> still needs_you
		lockMockupDecision(manager, {
			specTokens: "V1:box-swimlanes",
			artifactSha256: shaV1,
		});
		const cp3 = createFlowCheckpoint("flow-ui-3", workflow);
		const run3 = await executor.run({
			flowId: "flow-ui-3",
			isolation: "read_research",
			checkpoint: cp3,
			subgraphs: new Map(),
			isSpecApproved: (id, sha) => manager.store.isSpecApproved(id, sha),
		});
		assert.equal(run3.status, "needs_you");

		// 4. Human locks with all required keys bound to shaV1 -> done with DecisionRef!
		const settled = lockMockupDecision(manager, {
			specTokens: "V1:box-swimlanes | V2:split-accordion",
			artifactSha256: shaV1,
		});
		const cp4 = createFlowCheckpoint("flow-ui-4", workflow);
		const run4 = await executor.run({
			flowId: "flow-ui-4",
			isolation: "read_research",
			checkpoint: cp4,
			subgraphs: new Map(),
			isSpecApproved: (id, sha) => manager.store.isSpecApproved(id, sha),
		});
		assert.equal(run4.status, "completed");
		assert.deepEqual(run4.outputs.decision, {
			kind: "DecisionRef",
			id: settled.id,
			sha256: sha256Hex(canonicalJson(settled)),
			summary: "V1:box-swimlanes | V2:split-accordion",
		});

		// 5. HTML file is edited -> hash changes -> mockupGate returns needs_you again!
		const htmlV2 = "<!doctype html><html><head><title>Workbench v2</title></head><body>v2 edited</body></html>\n";
		fs.writeFileSync(htmlPath, htmlV2);
		const cp5 = createFlowCheckpoint("flow-ui-5", workflow);
		const run5 = await executor.run({
			flowId: "flow-ui-5",
			isolation: "read_research",
			checkpoint: cp5,
			subgraphs: new Map(),
			isSpecApproved: (id, sha) => manager.store.isSpecApproved(id, sha),
		});
		assert.equal(run5.status, "needs_you");
		assert.match(run5.error ?? "", new RegExp(sha256Hex(Buffer.from(htmlV2, "utf8")).slice(0, 12)));
	});

	test("fails closed on unsafe artifactPath in node.config", async (t) => {
		const cwd = makeTempRepo(t);
		const manager = new FlowManager(cwd);
		manager.initProject();

		const node: NodeSpec = {
			id: "bad-gate",
			kind: "gate",
			via: "mockup",
			config: { repoRoot: cwd, artifactPath: "../../etc/passwd.html" },
		};
		const outcome = await mockupGate(node, {}, {
			flowId: "f1",
			isolation: "read_research",
			checkpoint: {
				version: 1,
				flowId: "f1",
				workflowId: "wf",
				workflowSha256: "0".repeat(64),
				isolation: "read_research",
				status: "running",
				nodes: {},
				tickets: {},
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
			},
			subgraphs: new Map(),
		});
		assert.equal(outcome.status, "failed");
		if (outcome.status === "failed") assert.match(outcome.error, /traversal/i);
	});
});

describe("skills/mockup/SKILL.md", () => {
	test("exists with valid frontmatter and covers read-only workbench + lock workflow", () => {
		const skillPath = path.join(REPO_ROOT, "skills", "mockup", "SKILL.md");
		const content = fs.readFileSync(skillPath, "utf8");
		assert.match(content, /^---\nname:\s*mockup\ndescription:/);
		assert.match(content, /dark\.json/);
		assert.match(content, /Copy Spec/);
		assert.match(content, /\/factory mockup/);
		assert.match(content, /\/factory mockup lock/);
		assert.match(content, /ssh -N -L/);
	});
});
