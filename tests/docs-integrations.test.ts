/**
 * Guard tests for the versioned integration wiki (`docs/integrations/`) and
 * canonical `README.md` handoff:
 * - Pure Node stdlib only (no host `@earendil-works/pi-*` imports).
 * - Extracts and executes the real documented read-only JS helper from
 *   `docs/integrations/cli-contract.md` against `bin/pi-factory.mjs` in an
 *   offline temporary Git directory whose path contains spaces.
 * - Verifies internal relative Markdown links and anchors, registered Pi tools,
 *   exact CLI prompt/output labels, exit codes, and safety boundaries.
 */

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { EXIT_CODE } from "../extensions/pi-factory/cli/types.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN_PATH = path.join(REPO_ROOT, "bin", "pi-factory.mjs");
const PKG_PATH = path.join(REPO_ROOT, "package.json");
const INDEX_PATH = path.join(REPO_ROOT, "extensions", "pi-factory", "index.ts");
const CMD_WORKFLOW_PATH = path.join(REPO_ROOT, "extensions", "pi-factory", "cli", "cmd-workflow.ts");
const ASCII_PATH = path.join(REPO_ROOT, "extensions", "pi-factory", "cli", "ascii.ts");
const README_PATH = path.join(REPO_ROOT, "README.md");
const WIKI_DIR = path.join(REPO_ROOT, "docs", "integrations");

const EXPECTED_WIKI_FILES = [
	"README.md",
	"cli-contract.md",
	"pi-harness.md",
	"operator-guide.md",
	"troubleshooting.md",
].sort();

const FORBIDDEN_UNATTENDED_FLAGS = [
	"-y",
	"--yes",
	"--force",
	"--approve",
	"--non-interactive",
	"--noninteractive",
	"--auto-approve",
	"--skip-confirm",
	"--bypass",
	"--digest",
];

function readUtf8(filePath: string): string {
	return fs.readFileSync(filePath, "utf8");
}

function extractFencedBlocks(markdown: string): Array<{ lang: string; body: string }> {
	const blocks: Array<{ lang: string; body: string }> = [];
	const re = /^```([a-zA-Z0-9_-]*)\n([\s\S]*?)^```/gm;
	for (const m of markdown.matchAll(re)) {
		blocks.push({ lang: m[1] ?? "", body: m[2] ?? "" });
	}
	return blocks;
}

/** GitHub-flavored Markdown heading slug approximation for local anchor checks. */
function slugifyHeading(heading: string): string {
	return heading
		.trim()
		.toLowerCase()
		.replace(/[`*_~]/g, "")
		.replace(/[^\p{L}\p{N}\s-]/gu, "")
		.replace(/\s+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "");
}

function collectHeadingSlugs(markdown: string): Set<string> {
	const slugs = new Set<string>();
	const counts = new Map<string, number>();
	let inFence = false;
	for (const rawLine of markdown.split(/\r?\n/)) {
		if (/^```/.test(rawLine)) {
			inFence = !inFence;
			continue;
		}
		if (inFence) continue;
		const m = /^(#{1,6})\s+(.+?)\s*$/.exec(rawLine);
		if (!m) continue;
		const base = slugifyHeading(m[2]!);
		if (!base) continue;
		const seen = counts.get(base) ?? 0;
		counts.set(base, seen + 1);
		slugs.add(seen === 0 ? base : `${base}-${seen}`);
	}
	return slugs;
}

function extractRelativeLinks(markdown: string): string[] {
	const links: string[] = [];
	const withoutFences = markdown.replace(/^```[\s\S]*?^```/gm, "");
	const withoutInlineCode = withoutFences.replace(/`[^`\n]*`/g, "");
	const re = /\[[^\]]+\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
	for (const m of withoutInlineCode.matchAll(re)) {
		const target = m[1]!;
		if (/^(?:https?:|mailto:|tel:)/i.test(target)) continue;
		links.push(target);
	}
	return links;
}

function extractRegisteredToolNames(indexSource: string): string[] {
	const names: string[] = [];
	const re = /pi\.registerTool\(\s*\{[\s\S]{0,160}?\bname:\s*"([^"]+)"/g;
	for (const m of indexSource.matchAll(re)) {
		names.push(m[1]!);
	}
	return names;
}

interface HelperResult {
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	transportError: string | null;
	parseError: string | null;
	data: Record<string, unknown> | null;
	stdout: string;
	stderr: string;
	error?: string;
}

interface HelperModule {
	runReadOnlyCli(opts: {
		binPath: string;
		action: string;
		cwd?: string;
		rev?: string;
		workflowId?: string;
		flowId?: string;
		runId?: string;
		env?: NodeJS.ProcessEnv;
		timeoutMs?: number;
		maxBytes?: number;
	}): Promise<HelperResult>;
}

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

after(() => {
	for (const dir of tempDirs) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

describe("integration wiki docs & helper guards", () => {
	it("contains exactly the five planned pages under docs/integrations/", () => {
		assert.ok(fs.existsSync(WIKI_DIR), "docs/integrations/ directory must exist");
		const entries = fs.readdirSync(WIKI_DIR).sort();
		assert.deepEqual(entries, EXPECTED_WIKI_FILES);
	});

	it("validates relative Markdown links and anchors in README.md and docs/integrations/*.md", () => {
		const files = [
			README_PATH,
			...EXPECTED_WIKI_FILES.map((f) => path.join(WIKI_DIR, f)),
		];
		const slugCache = new Map<string, Set<string>>();
		const getSlugs = (absFile: string): Set<string> => {
			let cached = slugCache.get(absFile);
			if (!cached) {
				cached = collectHeadingSlugs(readUtf8(absFile));
				slugCache.set(absFile, cached);
			}
			return cached;
		};

		const broken: string[] = [];
		for (const file of files) {
			const relFromRoot = path.relative(REPO_ROOT, file);
			const text = readUtf8(file);
			for (const rawTarget of extractRelativeLinks(text)) {
				const hashIdx = rawTarget.indexOf("#");
				const pathPart = hashIdx >= 0 ? rawTarget.slice(0, hashIdx) : rawTarget;
				const anchor = hashIdx >= 0 ? rawTarget.slice(hashIdx + 1) : "";
				const absTarget = pathPart ? path.resolve(path.dirname(file), pathPart) : file;
				if (!fs.existsSync(absTarget)) {
					broken.push(`${relFromRoot}: missing target ${rawTarget}`);
					continue;
				}
				if (anchor && absTarget.endsWith(".md")) {
					const slugs = getSlugs(absTarget);
					if (!slugs.has(anchor)) {
						broken.push(`${relFromRoot}: missing anchor #${anchor} in ${path.relative(REPO_ROOT, absTarget)}`);
					}
				}
			}
		}
		assert.deepEqual(broken, [], `Broken relative links/anchors:\n${broken.join("\n")}`);

		// README must prominently link to the integration wiki index near the top.
		const readmeTop = readUtf8(README_PATH).split(/\r?\n/).slice(0, 40).join("\n");
		assert.match(readmeTop, /docs\/integrations\/README\.md/);
		// Wiki index must link to the single canonical README offline walkthrough anchor.
		const wikiIndex = readUtf8(path.join(WIKI_DIR, "README.md"));
		assert.match(
			wikiIndex,
			/\.\.\/\.\.\/README\.md#offline-walkthrough-testsfixturese5-mock-modeled-on-createmockproject/,
		);
	});

	it("executes the documented read-only JS helper against the real CLI in a temp git cwd with spaces", async () => {
		const cliDoc = readUtf8(path.join(WIKI_DIR, "cli-contract.md"));
		const jsBlocks = extractFencedBlocks(cliDoc).filter(
			(b) => (b.lang === "js" || b.lang === "mjs") && b.body.includes("export async function runReadOnlyCli"),
		);
		assert.equal(jsBlocks.length, 1, "cli-contract.md must contain exactly one runnable runReadOnlyCli JS block");

		const workDir = makeTempDir("pf-docs-helper-");
		const helperPath = path.join(workDir, "pi-factory-readonly.mjs");
		fs.writeFileSync(helperPath, jsBlocks[0]!.body, "utf8");
		const mod = (await import(pathToFileURL(helperPath).href)) as HelperModule;
		assert.equal(typeof mod.runReadOnlyCli, "function");

		// 1. Offline git repo whose path includes spaces.
		const gitRepo = path.join(workDir, "sample repo with spaces");
		fs.mkdirSync(gitRepo, { recursive: true });
		execFileSync("git", ["-C", gitRepo, "init", "-q", "-b", "main"], {
			env: {
				...process.env,
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_TERMINAL_PROMPT: "0",
			},
		});

		const baseEnv: NodeJS.ProcessEnv = {
			PATH: process.env.PATH,
			HOME: workDir,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: "/dev/null",
		};

		// help (plain ASCII text, exit 0)
		const helpRes = await mod.runReadOnlyCli({
			binPath: BIN_PATH,
			action: "help",
			env: baseEnv,
			timeoutMs: 15_000,
		});
		assert.equal(helpRes.transportError, null);
		assert.equal(helpRes.parseError, null);
		assert.equal(helpRes.exitCode, EXIT_CODE.OK);
		assert.match(helpRes.stdout, /workflow <action>/);

		// workflow-list in temp git cwd with spaces (JSON object WITHOUT top-level ok; preserves PI_FACTORY_DEPTH)
		const listRes = await mod.runReadOnlyCli({
			binPath: BIN_PATH,
			action: "workflow-list",
			cwd: gitRepo,
			env: { ...baseEnv, PI_FACTORY_DEPTH: "1" },
			timeoutMs: 15_000,
		});
		assert.equal(listRes.transportError, null);
		assert.equal(listRes.parseError, null);
		assert.equal(listRes.exitCode, EXIT_CODE.OK);
		assert.ok(listRes.data, "workflow-list must parse JSON object");
		assert.equal(Object.hasOwn(listRes.data, "ok"), false, "workflow-list success JSON lacks top-level ok");
		assert.equal(listRes.data.repoRoot, fs.realpathSync(gitRepo));
		assert.equal(typeof listRes.data.repoId, "string");
		assert.equal(listRes.data.rev, "HEAD");
		assert.equal(listRes.data.storeInitialized, false);
		assert.ok(Array.isArray(listRes.data.workflows));
		assert.ok(Array.isArray(listRes.data.flows));

		// Non-zero exit code with valid JSON CliErrorEnvelope on stdout (non-git dir)
		const nonGitDir = path.join(workDir, "not a git repo");
		fs.mkdirSync(nonGitDir, { recursive: true });
		const errRes = await mod.runReadOnlyCli({
			binPath: BIN_PATH,
			action: "workflow-list",
			cwd: nonGitDir,
			env: baseEnv,
			timeoutMs: 15_000,
		});
		assert.equal(errRes.transportError, null);
		assert.equal(errRes.parseError, null);
		assert.equal(errRes.exitCode, EXIT_CODE.REFUSED);
		assert.equal(errRes.data?.ok, false);
		assert.equal(errRes.data?.code, "GIT_REQUIRED");

		// Reject unsupported/mutating actions before spawning.
		for (const badAction of ["approve", "reconcile", "run", "resume", "cancel", "build", "review", "council", "lanes", "prune"]) {
			await assert.rejects(
				() => mod.runReadOnlyCli({ binPath: BIN_PATH, action: badAction, cwd: gitRepo }),
				/Unsupported read-only action/i,
				`Helper must reject action '${badAction}'`,
			);
		}

		// Reject relative binPath, relative cwd, cwd equal to binPath, and option-like IDs.
		await assert.rejects(() => mod.runReadOnlyCli({ binPath: "bin/pi-factory.mjs", action: "help" }));
		await assert.rejects(() => mod.runReadOnlyCli({ binPath: BIN_PATH, action: "workflow-list", cwd: "relative/dir" }));
		await assert.rejects(() => mod.runReadOnlyCli({ binPath: BIN_PATH, action: "workflow-list", cwd: BIN_PATH }));
		await assert.rejects(() =>
			mod.runReadOnlyCli({ binPath: BIN_PATH, action: "workflow-status", cwd: gitRepo, flowId: "--format" }),
		);

		// Malformed JSON, non-object JSON, timeout, output limit, and spawn error handling via local fake scripts.
		const malformedBin = path.join(workDir, "malformed.mjs");
		fs.writeFileSync(malformedBin, 'process.stdout.write("{not json");\n', "utf8");
		const malformedRes = await mod.runReadOnlyCli({
			binPath: malformedBin,
			action: "workflow-list",
			cwd: gitRepo,
			timeoutMs: 5_000,
		});
		assert.equal(malformedRes.transportError, null);
		assert.equal(malformedRes.parseError, "invalid_json");
		assert.equal(malformedRes.data, null);

		const arrayBin = path.join(workDir, "array.mjs");
		fs.writeFileSync(arrayBin, 'process.stdout.write("[1,2,3]");\n', "utf8");
		const arrayRes = await mod.runReadOnlyCli({
			binPath: arrayBin,
			action: "workflow-list",
			cwd: gitRepo,
			timeoutMs: 5_000,
		});
		assert.equal(arrayRes.transportError, null);
		assert.equal(arrayRes.parseError, "non_object_json");
		assert.equal(arrayRes.data, null);

		const slowBin = path.join(workDir, "slow.mjs");
		fs.writeFileSync(slowBin, "setTimeout(() => {}, 10_000);\n", "utf8");
		const timeoutRes = await mod.runReadOnlyCli({
			binPath: slowBin,
			action: "workflow-list",
			cwd: gitRepo,
			timeoutMs: 150,
		});
		assert.equal(timeoutRes.transportError, "timeout");
		assert.equal(timeoutRes.data, null);

		const noisyBin = path.join(workDir, "noisy.mjs");
		fs.writeFileSync(noisyBin, 'process.stdout.write("x".repeat(4096));\n', "utf8");
		const limitRes = await mod.runReadOnlyCli({
			binPath: noisyBin,
			action: "workflow-list",
			cwd: gitRepo,
			timeoutMs: 5_000,
			maxBytes: 256,
		});
		assert.equal(limitRes.transportError, "output_limit");
		assert.equal(limitRes.data, null);

		// A missing script still launches Node; a missing launch directory prevents spawn.
		const missingScript = await mod.runReadOnlyCli({
			binPath: path.join(workDir, "does-not-exist.mjs"), action: "help", env: baseEnv,
		});
		assert.equal(missingScript.transportError, null);
		assert.equal(missingScript.exitCode, 1);
		assert.match(missingScript.stderr, /MODULE_NOT_FOUND/);
		const spawnErrRes = await mod.runReadOnlyCli({
			binPath: path.join(workDir, "missing-dir", "factory.mjs"), action: "help", env: baseEnv,
		});
		assert.equal(spawnErrRes.transportError, "spawn_error");
		assert.equal(spawnErrRes.exitCode, null);
		assert.match(spawnErrRes.error ?? "", /ENOENT/);
		assert.equal(spawnErrRes.data, null);

		const signalledBin = path.join(workDir, "signal.mjs");
		fs.writeFileSync(signalledBin, 'process.kill(process.pid, "SIGTERM");\n');
		const signalled = await mod.runReadOnlyCli({
			binPath: signalledBin, action: "workflow-list", cwd: gitRepo, env: baseEnv,
		});
		assert.equal(signalled.signal, "SIGTERM");
		assert.equal(signalled.exitCode, null);
		assert.equal(signalled.parseError, null);

		// Also verify PI_FACTORY_DEPTH env value is actually forwarded unchanged to child processes.
		const envEchoBin = path.join(workDir, "echo-depth.mjs");
		fs.writeFileSync(
			envEchoBin,
			'process.stdout.write(JSON.stringify({ depth: process.env.PI_FACTORY_DEPTH ?? null }));\n',
			"utf8",
		);
		const depthEchoRes = await mod.runReadOnlyCli({
			binPath: envEchoBin,
			action: "workflow-list",
			cwd: gitRepo,
			env: { ...baseEnv, PI_FACTORY_DEPTH: "2" },
			timeoutMs: 5_000,
		});
		assert.equal(depthEchoRes.exitCode, 0);
		assert.equal(depthEchoRes.data?.depth, process.env.PI_FACTORY_DEPTH ?? "2");

		// Run the call-site example unchanged, including propagation of a real CLI refusal.
		const example = extractFencedBlocks(cliDoc).find(b => b.lang === "js" && b.body.includes('from "./pi-factory-readonly.mjs"'));
		assert.ok(example);
		const listPath = path.join(workDir, "list.mjs");
		fs.writeFileSync(listPath, example.body);
		const call = (cwd: string) => spawnSync(process.execPath, [listPath, BIN_PATH, cwd], {
			env: baseEnv, encoding: "utf8", timeout: 20_000,
		});
		const success = call(gitRepo);
		assert.equal(success.status, 0, success.stderr);
		assert.equal(success.stdout.trim(), "[]");
		const refused = call(nonGitDir);
		assert.equal(refused.status, EXIT_CODE.REFUSED, refused.stderr);
		assert.equal(refused.stderr.trim(), "GIT_REQUIRED");
	});

	it("keeps documented Pi tools, approval labels, exit codes, and evergreen hygiene in sync with source", () => {
		const indexSrc = readUtf8(INDEX_PATH);
		const registeredTools = extractRegisteredToolNames(indexSrc).sort();
		assert.deepEqual(
			registeredTools,
			["factory_propose", "factory_run", "factory_runners", "factory_status"],
			"Pi package must register exactly the four expected factory tools",
		);

		const piHarness = readUtf8(path.join(WIKI_DIR, "pi-harness.md"));
		for (const toolName of registeredTools) {
			assert.ok(piHarness.includes(`\`${toolName}\``), `pi-harness.md must document tool ${toolName}`);
		}
		assert.match(piHarness, /no native workflow tool/i);

		const pkgRaw = readUtf8(PKG_PATH);
		assert.ok(!pkgRaw.includes("pi-factory-agy"), "package.json must not list pi-factory-agy");

		// Ground exact interactive prompt/output labels in real source before checking docs.
		const cmdWorkflowSrc = readUtf8(CMD_WORKFLOW_PATH);
		const asciiSrc = readUtf8(ASCII_PATH);
		assert.ok(cmdWorkflowSrc.includes('"bundleSha256> "'));
		assert.ok(cmdWorkflowSrc.includes('"confirm> "'));
		assert.ok(cmdWorkflowSrc.includes('"DIGEST_MISMATCH"'));
		assert.ok(asciiSrc.includes("WORKFLOW APPROVED:"));

		const readme = readUtf8(README_PATH);
		const operatorGuide = readUtf8(path.join(WIKI_DIR, "operator-guide.md"));
		for (const docName of ["README.md", "docs/integrations/operator-guide.md"]) {
			const text = docName === "README.md" ? readme : operatorGuide;
			assert.ok(text.includes("bundleSha256> "), `${docName} must document exact bundleSha256> prompt`);
			assert.ok(text.includes("WORKFLOW APPROVED:"), `${docName} must clarify WORKFLOW APPROVED: is output`);
			assert.ok(text.includes("DIGEST_MISMATCH"), `${docName} must document DIGEST_MISMATCH`);
			assert.match(text, /bundle:/);
		}
		assert.ok(operatorGuide.includes("confirm> "), "operator-guide.md must document exact confirm> prompt");

		// Verify all EXIT_CODE numbers appear in cli-contract.md.
		const cliContract = readUtf8(path.join(WIKI_DIR, "cli-contract.md"));
		for (const code of Object.values(EXIT_CODE)) {
			assert.match(
				cliContract,
				new RegExp(`\\|\\s*\`?${code}\`?\\s*\\|`),
				`cli-contract.md exit-code table missing code ${code}`,
			);
		}

		// Evergreen hygiene: no private home paths, demo.sh dependency, real E5-09 report hash, or transient PR/test tally.
		for (const name of EXPECTED_WIKI_FILES) {
			const text = readUtf8(path.join(WIKI_DIR, name));
			assert.ok(!text.includes("/home/james"), `${name} must not contain private home paths`);
			assert.ok(!text.includes("demo.sh"), `${name} must not depend on temporary demo.sh`);
			assert.ok(
				!text.includes("6ffb7049aa0a4b47fb649dbe987bf8472229bae42daef37725bd17bf77cd7d91"),
				`${name} must not embed real receipt/report hashes`,
			);
			assert.ok(!/\bnot merged\b/i.test(text), `${name} must not embed transient merge status`);
		}
		assert.ok(!readme.includes("/home/james/Projects/pi-factory"), "README.md must not hardcode machine-specific install path");
		assert.ok(!/\b574\b.*tests|\b990\b.*tests|\bnot merged\b/i.test(readme), "README.md must not keep stale test tallies or transient merge status");

		// Safety guard: no code block across docs/integrations/*.md may show unattended approval/reconcile or depth bypass.
		for (const name of EXPECTED_WIKI_FILES) {
			const blocks = extractFencedBlocks(readUtf8(path.join(WIKI_DIR, name)));
			for (const block of blocks) {
				for (const rawLine of block.body.split("\n")) {
					const line = rawLine.trim();
					if (!line || line.startsWith("#") || line.startsWith("//")) continue;
					assert.ok(
						!/unset\s+PI_FACTORY_DEPTH|PI_FACTORY_DEPTH=\s*(?:0|"")?\s+/.test(line),
						`${name} must not show PI_FACTORY_DEPTH bypass: ${line}`,
					);
					if (/\bworkflow\s+(?:approve|reconcile)\b/.test(line)) {
						for (const flag of FORBIDDEN_UNATTENDED_FLAGS) {
							assert.ok(
								!new RegExp(`(?:^|\\s)${flag.replace(/-/g, "\\-")}(?:=|\\s|$)`).test(line),
								`${name} must not pass unattended flag ${flag}: ${line}`,
							);
						}
					}
				}
			}
		}
	});
});
