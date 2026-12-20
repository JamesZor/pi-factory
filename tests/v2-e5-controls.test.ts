/**
 * E5-08 tests: CLI and Pi workflow controls, real PTY interactive digest confirmation,
 * drift/recursion/non-TTY refusal, lifecycle + durable file inputs, signals, and
 * human-only reconciliation.
 *
 * CRITICAL:
 * - Standalone CLI subprocess tests spawn `node bin/pi-factory.mjs` WITHOUT
 *   `--import ./tests/_pi-loader.mjs` and with `NODE_OPTIONS` stripped.
 * - Real terminal confirmation tests run inside real offline PTYs via stdlib
 *   Python `pty` (zero new npm dependencies, zero production bypass hooks).
 * - Zero network, paid models, SSH, or real user state.
 */

import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { promisify } from "node:util";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ASCII_WIDTH } from "../extensions/pi-factory/cli/ascii.ts";
import { parseCliArgv, parseWorkflowCommand } from "../extensions/pi-factory/cli/args.ts";
import { EXIT_CODE } from "../extensions/pi-factory/cli/types.ts";
import { createV2Controller } from "../extensions/pi-factory/v2/index.ts";
import { FileLeaseManager, resolveGitCommonLocksDir } from "../extensions/pi-factory/v2/locks.ts";
import { openPresetStore } from "../extensions/pi-factory/v2/presets/index.ts";
import { specSha256 } from "../extensions/pi-factory/v2/graph/executor.ts";
import type {
	AgentAdapterSpec,
	CommandAdapterSpec,
	FlowCheckpoint,
	SubGraphSpec,
	WorkflowSpec,
} from "../extensions/pi-factory/v2/types.ts";
import {
	WorkflowManager,
	createDefaultLocalPolicy,
	createTrustStore,
} from "../extensions/pi-factory/v2/workflow/index.ts";
import { splitWorkflowArgs } from "../extensions/pi-factory/v2/ui/workflow.ts";

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const BIN_PATH = path.join(REPO_ROOT, "bin", "pi-factory.mjs");
const CMD_WF_PATH = path.join(REPO_ROOT, "extensions", "pi-factory", "cli", "cmd-workflow.ts");
const UI_WF_PATH = path.join(REPO_ROOT, "extensions", "pi-factory", "v2", "ui", "workflow.ts");
const EXT_INDEX_PATH = path.join(REPO_ROOT, "extensions", "pi-factory", "index.ts");

const PURE_ASCII_RE = /^[\x20-\x7E]*$/;
const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "pi-factory-e5-08-"));
const trackedPids = new Set<number>();
const trackedChildren = new Set<ChildProcess>();

after(() => {
	for (const child of trackedChildren) {
		try {
			if (child.pid) process.kill(-child.pid, "SIGKILL");
		} catch {
			// exited
		}
		try {
			child.kill("SIGKILL");
		} catch {
			// exited
		}
	}
	for (const pid of trackedPids) {
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			// exited
		}
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// exited
		}
	}
	fs.rmSync(TEST_ROOT, { recursive: true, force: true });
});

function assertPureAscii78(text: string, label: string): void {
	const lines = text.replace(/\n$/, "").split("\n");
	assert.ok(lines.length > 0, `${label}: expected non-empty output`);
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		assert.match(line, PURE_ASCII_RE, `${label} line ${i + 1} non-ASCII/control: ${JSON.stringify(line)}`);
		assert.ok(line.length <= ASCII_WIDTH, `${label} line ${i + 1} > ${ASCII_WIDTH} cols (${line.length}): ${JSON.stringify(line)}`);
	}
}

function makeEnv(homeDir: string, stateDir: string, policyPath: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
	return {
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		HOME: homeDir,
		XDG_CONFIG_HOME: path.join(homeDir, ".config"),
		XDG_STATE_HOME: path.join(homeDir, ".local", "state"),
		PI_FACTORY_WORKFLOW_STATE_DIR: stateDir,
		PI_FACTORY_WORKFLOW_POLICY_PATH: policyPath,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_TERMINAL_PROMPT: "0",
		...extra,
	};
}

function git(cwd: string, homeDir: string, args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], {
		encoding: "utf8",
		env: {
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			HOME: homeDir,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_TERMINAL_PROMPT: "0",
			GIT_AUTHOR_NAME: "Test",
			GIT_AUTHOR_EMAIL: "test@example.invalid",
			GIT_COMMITTER_NAME: "Test",
			GIT_COMMITTER_EMAIL: "test@example.invalid",
		},
		timeout: 10_000,
	}).trim();
}

function commitFiles(repoDir: string, homeDir: string, files: Record<string, string>, message = "commit"): string {
	for (const [rel, content] of Object.entries(files)) {
		const abs = path.join(repoDir, rel);
		fs.mkdirSync(path.dirname(abs), { recursive: true });
		fs.writeFileSync(abs, content, { mode: 0o644 });
	}
	git(repoDir, homeDir, ["add", "-A"]);
	git(repoDir, homeDir, ["commit", "-q", "-m", message]);
	return git(repoDir, homeDir, ["rev-parse", "HEAD"]);
}

function writePrivateJson(filePath: string, value: unknown): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
	fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

function readCount(filePath: string): number {
	if (!fs.existsSync(filePath)) return 0;
	const raw = fs.readFileSync(filePath, "utf8").trim();
	return raw.length === 0 ? 0 : raw.split("\n").length;
}

interface SpawnResult {
	code: number;
	stdout: string;
	stderr: string;
}

async function runCliSubprocess(
	args: readonly string[],
	opts: { cwd: string; env: NodeJS.ProcessEnv; input?: string; timeoutMs?: number },
): Promise<SpawnResult> {
	return new Promise((resolvePromise, reject) => {
		const child = spawn(process.execPath, [BIN_PATH, ...args], {
			cwd: opts.cwd,
			env: opts.env,
			stdio: ["pipe", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error(`CLI timed out: ${args.join(" ")}`));
		}, opts.timeoutMs ?? 20_000);
		child.stdout.setEncoding("utf8").on("data", (d) => { stdout += d; });
		child.stderr.setEncoding("utf8").on("data", (d) => { stderr += d; });
		child.on("error", (err) => {
			clearTimeout(timer);
			reject(err);
		});
		child.on("close", (code, signal) => {
			clearTimeout(timer);
			if (signal) {
				reject(new Error(`CLI exited via unexpected signal ${signal}: ${args.join(" ")}\nstderr=${stderr}`));
				return;
			}
			resolvePromise({ code: code ?? -1, stdout, stderr });
		});
		if (opts.input !== undefined) {
			child.stdin.write(opts.input);
		}
		child.stdin.end();
	});
}

/**
 * Runs `node bin/pi-factory.mjs <args>` inside a real offline PTY using Python's
 * stdlib `pty` module. Optionally executes a drift callback right after the prompt
 * string appears and before sending the human confirmation response.
 */
async function runCliInPty(
	args: readonly string[],
	opts: {
		cwd: string;
		env: NodeJS.ProcessEnv;
		waitFor: string;
		send?: string;
		sendCtrlC?: boolean;
		sendEof?: boolean;
		beforeSend?: () => void;
		separateStdout?: boolean;
		timeoutMs?: number;
	},
): Promise<{ code: number; ptyOutput: string; stdout?: string }> {
	const pyDriver = `
import os, pty, select, signal, subprocess, sys, termios, fcntl, time, json

cfg = json.loads(sys.argv[1])
cmd = cfg["cmd"]
cwd = cfg["cwd"]
wait_for = cfg["waitFor"]
separate_stdout = cfg.get("separateStdout", False)
timeout_s = cfg.get("timeoutMs", 20000) / 1000.0

master, slave = pty.openpty()
def make_ctty():
    os.setsid()
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)

stdout_fd = subprocess.PIPE if separate_stdout else slave
proc = subprocess.Popen(
    cmd,
    cwd=cwd,
    stdin=slave,
    stdout=stdout_fd,
    stderr=slave,
    close_fds=True,
    preexec_fn=make_ctty,
)
os.close(slave)

buf = b""
stdout_buf = b""
ready_signalled = False
deadline = time.monotonic() + timeout_s

def drain_stdout():
    global stdout_buf
    if separate_stdout and proc.stdout:
        while True:
            r, _, _ = select.select([proc.stdout], [], [], 0)
            if not r:
                break
            chunk = os.read(proc.stdout.fileno(), 65536)
            if not chunk:
                break
            stdout_buf += chunk

try:
    while time.monotonic() < deadline:
        rlist = [master]
        if separate_stdout and proc.stdout:
            rlist.append(proc.stdout)
        ready, _, _ = select.select(rlist, [], [], 0.05)
        if master in ready:
            try:
                chunk = os.read(master, 65536)
            except OSError:
                chunk = b""
            if chunk:
                buf += chunk
        if separate_stdout and proc.stdout and proc.stdout in ready:
            try:
                chunk = os.read(proc.stdout.fileno(), 65536)
            except OSError:
                chunk = b""
            if chunk:
                stdout_buf += chunk

        if not ready_signalled and wait_for.encode("utf-8") in buf:
            ready_signalled = True
            sys.stdout.write("READY\\n")
            sys.stdout.flush()
            action_line = sys.stdin.readline()
            action = json.loads(action_line) if action_line else {"kind": "eof"}
            kind = action.get("kind")
            if kind == "send":
                os.write(master, action["data"].encode("utf-8"))
            elif kind == "ctrlc":
                os.write(master, b"\\x03")
            elif kind == "eof":
                os.write(master, b"\\x04")

        if proc.poll() is not None:
            # Drain any trailing output from master/stdout.
            for _ in range(10):
                r, _, _ = select.select([master], [], [], 0.02)
                if not r:
                    break
                try:
                    chunk = os.read(master, 65536)
                    if not chunk:
                        break
                    buf += chunk
                except OSError:
                    break
            drain_stdout()
            break
    else:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except OSError:
            pass
        proc.wait(timeout=2)
finally:
    try:
        os.close(master)
    except OSError:
        pass

code = proc.returncode if proc.returncode is not None else -1
if code < 0:
    code = 128 + (-code)
result = {
    "code": code,
    "ptyOutput": buf.decode("utf-8", errors="replace"),
}
if separate_stdout:
    result["stdout"] = stdout_buf.decode("utf-8", errors="replace")
sys.stdout.write("RESULT:" + json.dumps(result) + "\\n")
sys.stdout.flush()
`;
	const cfg = {
		cmd: [process.execPath, BIN_PATH, ...args],
		cwd: opts.cwd,
		waitFor: opts.waitFor,
		separateStdout: opts.separateStdout ?? false,
		timeoutMs: opts.timeoutMs ?? 20_000,
	};

	return new Promise((resolvePromise, reject) => {
		const driver = spawn("python3", ["-u", "-c", pyDriver, JSON.stringify(cfg)], {
			env: opts.env,
			stdio: ["pipe", "pipe", "pipe"],
		});
		let out = "";
		let err = "";
		let sentAction = false;
		const timer = setTimeout(() => {
			driver.kill("SIGKILL");
			reject(new Error(`PTY driver timed out: ${args.join(" ")}\nerr=${err}\nout=${out}`));
		}, (opts.timeoutMs ?? 20_000) + 5_000);

		driver.stdout.setEncoding("utf8").on("data", (chunk: string) => {
			out += chunk;
			if (!sentAction && out.includes("READY\n")) {
				sentAction = true;
				try {
					if (opts.beforeSend) opts.beforeSend();
					if (opts.sendCtrlC) {
						driver.stdin.write(`${JSON.stringify({ kind: "ctrlc" })}\n`);
					} else if (opts.sendEof) {
						driver.stdin.write(`${JSON.stringify({ kind: "eof" })}\n`);
					} else {
						driver.stdin.write(`${JSON.stringify({ kind: "send", data: opts.send ?? "\n" })}\n`);
					}
					driver.stdin.end();
				} catch (callbackErr) {
					clearTimeout(timer);
					driver.kill("SIGKILL");
					reject(callbackErr);
				}
			}
		});
		driver.stderr.setEncoding("utf8").on("data", (d: string) => { err += d; });
		driver.on("error", (e) => {
			clearTimeout(timer);
			reject(e);
		});
		driver.on("close", () => {
			clearTimeout(timer);
			const idx = out.lastIndexOf("RESULT:");
			if (idx === -1) {
				reject(new Error(`PTY driver produced no result for ${args.join(" ")}\nerr=${err}\nout=${out}`));
				return;
			}
			const parsed = JSON.parse(out.slice(idx + "RESULT:".length).trim()) as {
				code: number;
				ptyOutput: string;
				stdout?: string;
			};
			resolvePromise(parsed);
		});
	});
}

interface Fixture {
	base: string;
	repoDir: string;
	homeDir: string;
	stateDir: string;
	policyPath: string;
	countFile: string;
	agentBin: string;
	env: NodeJS.ProcessEnv;
	workflowId: string;
	subgraphId: string;
	commitSha: string;
}

function createWorkflowFixture(
	name: string,
	opts: {
		initStore?: boolean;
		ansiLabel?: boolean;
		withInput?: boolean;
		withSubgraph?: boolean;
		slowMs?: number;
		pidFile?: string;
		secretEnv?: Record<string, string>;
		commandArgs?: string[];
		rejectExitCodes?: number[];
		envAllowlist?: string[];
	} = {},
): Fixture {
	const base = fs.mkdtempSync(path.join(TEST_ROOT, `${name}-`));
	const repoDir = path.join(base, "repo");
	const homeDir = path.join(base, "home");
	const stateDir = path.join(base, "state");
	const binDir = path.join(base, "bin");
	const policyPath = path.join(homeDir, ".config", "pi-factory", "workflow-policy.json");
	const countFile = path.join(base, "runs.log");
	const agentBin = path.join(binDir, "fake-agent.mjs");

	fs.mkdirSync(repoDir, { recursive: true });
	fs.mkdirSync(homeDir, { recursive: true });
	fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });

	git(repoDir, homeDir, ["init", "-q", "-b", "main"]);

	// Fake pinned agent binary outside repo
	fs.writeFileSync(
		agentBin,
		`#!/usr/bin/env node
import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(countFile)}, "agent\\n");
const outDir = process.env.PI_FACTORY_OUTPUT_DIR || process.cwd();
fs.writeFileSync(outDir + "/summary.md", "# Agent Summary\\n", "utf8");
process.stdout.write(JSON.stringify({ ok: true }) + "\\n");
`,
		{ mode: 0o700 },
	);

	const policy = createDefaultLocalPolicy({
		roles: {
			proposer: {
				role: "proposer",
				runner: "fake-cli",
				model: "offline/fake-1",
				binaryPath: agentBin,
				timeoutMs: 10_000,
				maxPromptBytes: 64 * 1024,
				maxOutputBytes: 64 * 1024,
				...(opts.envAllowlist ? { envAllowlist: opts.envAllowlist } : {}),
			},
		},
		resources: { verifier: 1 },
		limits: {
			maxConcurrency: 2,
			maxTotalExpansions: 16,
			maxDepth: 4,
			maxArtifactBytes: 64 * 1024,
		},
	});
	writePrivateJson(policyPath, policy);

	const workflowId = "wf-controls-demo";
	const subgraphId = "sg-report";

	const reportScript = `import fs from "node:fs";
import path from "node:path";
const outDir = process.env.PI_FACTORY_OUTPUT_DIR || process.cwd();
const inputManifest = process.env.PI_FACTORY_INPUT_MANIFEST;
const countFile = ${JSON.stringify(countFile)};
const pidFile = ${JSON.stringify(opts.pidFile ?? "")};
const slowMs = ${opts.slowMs ?? 0};
if (pidFile) {
  fs.writeFileSync(pidFile, String(process.pid), "utf8");
}
fs.appendFileSync(countFile, "cmd:" + process.pid + "\\n");
const done = () => {
  let briefText = "no-brief";
  if (inputManifest && fs.existsSync(inputManifest)) {
    const manifest = JSON.parse(fs.readFileSync(inputManifest, "utf8"));
    const briefPath = manifest.inputs && manifest.inputs.brief && manifest.inputs.brief.path;
    if (briefPath && fs.existsSync(briefPath)) {
      briefText = fs.readFileSync(briefPath, "utf8").trim();
    }
  }
  fs.writeFileSync(path.join(outDir, "report.txt"), "report=" + briefText + "\\n", "utf8");
  fs.writeFileSync(path.join(outDir, "outputs.json"), JSON.stringify({ report: "out/report.txt" }) + "\\n", "utf8");
};
if (slowMs > 0) {
  const timer = setTimeout(() => { done(); process.exit(0); }, slowMs);
  process.on("SIGTERM", () => { clearTimeout(timer); process.exit(143); });
  process.on("SIGINT", () => { clearTimeout(timer); process.exit(130); });
} else {
  done();
}
`;

	const withVerdict = Boolean(opts.rejectExitCodes && opts.rejectExitCodes.length > 0);
	const reportAdapter: CommandAdapterSpec = {
		id: "cmd-report",
		kind: "command",
		script: "scripts/report.mjs",
		runtime: "node",
		args: opts.commandArgs ?? [],
		inputs: opts.withInput ? { brief: "x-brief" } : {},
		outputs: { report: "x-report", ...(withVerdict ? { verdict: "VerdictRef" } : {}) },
		resource: "verifier",
		timeoutMs: 15_000,
		maxOutputBytes: 64 * 1024,
		...(opts.rejectExitCodes ? { rejectExitCodes: opts.rejectExitCodes } : {}),
	};

	const agentAdapter: AgentAdapterSpec = {
		id: "agent-draft",
		kind: "agent",
		role: "proposer",
		prompt: "prompts/draft.md",
		inputs: {},
		outputs: { summary: "x-brief" },
		readOnly: true,
		timeoutMs: 10_000,
		maxPromptBytes: 16 * 1024,
		maxOutputBytes: 64 * 1024,
	};

	const label = opts.ansiLabel
		? "Demo \x1b[31mRED\x1b[0m \x07bell \u2603 snow\nline2"
		: "Controls demo workflow";

	const files: Record<string, string> = {
		"scripts/report.mjs": reportScript,
		"prompts/draft.md": "Summarize offline input deterministically.\n",
	};

	if (opts.withSubgraph) {
		const sgSpec: SubGraphSpec = {
			version: 1,
			id: subgraphId,
			label: "Report Subgraph",
			inputs: opts.withInput ? { brief: "x-brief" } : {},
			outputs: { report: "x-report" },
			artifacts: {
				"x-brief": { format: "text", maxBytes: 16 * 1024 },
				"x-report": { format: "text", maxBytes: 16 * 1024 },
			},
			adapters: {
				"cmd-report": reportAdapter,
			},
			nodes: [
				{
					id: "run-report",
					kind: "gate",
					via: "cmd",
					adapter: "cmd-report",
					inputs: opts.withInput ? { brief: "x-brief" } : {},
					outputs: { report: "x-report", ...(withVerdict ? { verdict: "VerdictRef" } : {}) },
				},
			],
			edges: [
				...(opts.withInput ? ([["$in.brief", "run-report.brief"]] as Array<[string, string]>) : []),
				["run-report.report", "$out.report"],
			],
		};
		const wfSpec: WorkflowSpec = {
			version: 1,
			id: workflowId,
			label,
			isolation: "read_research",
			maxConcurrency: 2,
			inputs: opts.withInput ? { brief: "x-brief" } : {},
			outputs: { report: "x-report" },
			artifacts: {
				"x-brief": { format: "text", maxBytes: 16 * 1024 },
				"x-report": { format: "text", maxBytes: 16 * 1024 },
			},
			adapters: {
				"agent-draft": agentAdapter,
			},
			nodes: [
				{
					id: "stage",
					kind: "loop",
					over: "once",
					subgraph: subgraphId,
					inputs: opts.withInput ? { brief: "x-brief" } : {},
					outputs: { report: "x-report" },
				},
			],
			edges: [
				...(opts.withInput ? ([["$in.brief", "stage.brief"]] as Array<[string, string]>) : []),
				["stage.report", "$out.report"],
			],
		};
		files[`.factory/subgraphs/${subgraphId}.json`] = `${JSON.stringify(sgSpec, null, 2)}\n`;
		files[`.factory/workflows/${workflowId}.json`] = `${JSON.stringify(wfSpec, null, 2)}\n`;
	} else {
		const wfSpec: WorkflowSpec = {
			version: 1,
			id: workflowId,
			label,
			isolation: "read_research",
			maxConcurrency: 1,
			inputs: opts.withInput ? { brief: "x-brief" } : {},
			outputs: { report: "x-report" },
			artifacts: {
				"x-brief": { format: "text", maxBytes: 16 * 1024 },
				"x-report": { format: "text", maxBytes: 16 * 1024 },
			},
			adapters: {
				"cmd-report": reportAdapter,
			},
			nodes: [
				{
					id: "report",
					kind: "gate",
					via: "cmd",
					adapter: "cmd-report",
					inputs: opts.withInput ? { brief: "x-brief" } : {},
					outputs: { report: "x-report" },
				},
			],
			edges: [
				...(opts.withInput ? ([["$in.brief", "report.brief"]] as Array<[string, string]>) : []),
				["report.report", "$out.report"],
			],
		};
		files[`.factory/workflows/${workflowId}.json`] = `${JSON.stringify(wfSpec, null, 2)}\n`;
	}

	const commitSha = commitFiles(repoDir, homeDir, files, "add workflow fixture");

	if (opts.initStore !== false) {
		const leases = new FileLeaseManager(resolveGitCommonLocksDir(repoDir));
		const store = openPresetStore(repoDir, leases, "git-hybrid");
		store.init({ version: 1, preset: "git-hybrid", createdAt: new Date().toISOString() });
	}

	const env = makeEnv(homeDir, stateDir, policyPath, opts.secretEnv);
	return {
		base,
		repoDir,
		homeDir,
		stateDir,
		policyPath,
		countFile,
		agentBin,
		env,
		workflowId,
		subgraphId,
		commitSha,
	};
}

async function getPreviewJson(fx: Fixture) {
	const res = await runCliSubprocess(["workflow", "preview", fx.workflowId, "--cwd", fx.repoDir, "--format", "json"], {
		cwd: fx.repoDir,
		env: fx.env,
	});
	assert.equal(res.code, EXIT_CODE.OK, `preview failed: stdout=${res.stdout} stderr=${res.stderr}`);
	return JSON.parse(res.stdout) as {
		repoId: string;
		workflowId: string;
		commitSha: string;
		bundleSha256: string;
		workflowSha256: string;
		policySha256: string;
		requiredSpecApprovals: Array<{ kind: string; id: string; sha256: string; approved: boolean }>;
		authorization: { ok: boolean; code?: string };
		pinnedAgentBinaries: Record<string, string>;
		reapprovalTriggers: string[];
	};
}

async function approveViaPty(fx: Fixture): Promise<string> {
	const preview = await getPreviewJson(fx);
	const res = await runCliInPty(["workflow", "approve", fx.workflowId, "--cwd", fx.repoDir], {
		cwd: fx.repoDir,
		env: fx.env,
		waitFor: "bundleSha256> ",
		send: `${preview.bundleSha256}\n`,
	});
	assert.equal(res.code, EXIT_CODE.OK, `approve PTY failed:\n${res.ptyOutput}`);
	return preview.bundleSha256;
}

function createFakePiCtx(
	cwd: string,
	opts: { hasUI?: boolean; onInput?: (title: string) => string | undefined | Promise<string | undefined> } = {},
) {
	const notifications: Array<{ text: string; level: string }> = [];
	const inputs: string[] = [];
	const ctx = {
		cwd,
		hasUI: opts.hasUI ?? false,
		ui: {
			notify(text: string, level = "info") {
				notifications.push({ text, level });
			},
			setWidget() {},
			async input(title: string) {
				inputs.push(title);
				return opts.onInput ? opts.onInput(title) : undefined;
			},
		},
	} as unknown as ExtensionContext;
	return { ctx, notifications, inputs };
}

// --- 1. Parsing, help, isolation & uninitialized behavior ----------------------------

describe("E5-08 CLI parsing, help, and isolation", () => {
	it("contains zero Pi SDK or typebox imports in cmd-workflow.ts and registers no workflow agent tool", () => {
		const cmdSrc = fs.readFileSync(CMD_WF_PATH, "utf8");
		const forbiddenImportRe =
			/(?:import\s+(?:type\s+)?[\s\S]*?from\s+|import\s*\(\s*|require\s*\(\s*)["'](@earendil-works\/pi-[^"']*|typebox(?:\/[^"']*)?)["']/g;
		assert.equal([...cmdSrc.matchAll(forbiddenImportRe)].length, 0);
		const extSrc = fs.readFileSync(EXT_INDEX_PATH, "utf8");
		assert.doesNotMatch(extSrc, /name:\s*["']factory_workflow/);
		assert.ok(fs.existsSync(UI_WF_PATH));
	});

	it("renders pure <=78-col ASCII help with examples for workflow commands", async () => {
		const fx = createWorkflowFixture("help", { initStore: false });
		const res = await runCliSubprocess(["help", "workflow"], { cwd: fx.repoDir, env: fx.env });
		assert.equal(res.code, EXIT_CODE.OK);
		assertPureAscii78(res.stdout, "help workflow");
		assert.match(res.stdout, /list/);
		assert.match(res.stdout, /preview/);
		assert.match(res.stdout, /approve/);
		assert.match(res.stdout, /reconcile/);
		assert.match(res.stdout, /--input/);

		const bare = await runCliSubprocess(["workflow"], { cwd: fx.repoDir, env: fx.env });
		assert.equal(bare.code, EXIT_CODE.OK);
		assertPureAscii78(bare.stdout, "bare workflow");
		assert.equal(bare.stdout, res.stdout);
	});

	it("parses repeatable --input port=file including spaces and '=', rejecting duplicates/invalid forms", () => {
		const parsed = parseWorkflowCommand(
			[
				"run",
				"my-wf",
				"--input",
				"brief=docs/my brief=v1.md",
				"--input",
				"data=/tmp/with spaces/a.txt",
			],
			"/work/repo",
		);
		assert.equal(parsed.kind, "workflow");
		assert.equal(parsed.action, "run");
		assert.deepEqual(parsed.inputFiles, {
			brief: path.resolve("/work/repo", "docs/my brief=v1.md"),
			data: "/tmp/with spaces/a.txt",
		});

		assert.throws(
			() => parseWorkflowCommand(["run", "my-wf", "--input", "brief=a.md", "--input", "brief=b.md"], "/work"),
			(err: unknown) => (err as { exitCode?: number; code?: string }).exitCode === EXIT_CODE.USAGE &&
				(err as { code?: string }).code === "DUPLICATE_INPUT",
		);
		assert.throws(
			() => parseWorkflowCommand(["run", "my-wf", "--input", "noequals"], "/work"),
			(err: unknown) => (err as { exitCode?: number }).exitCode === EXIT_CODE.USAGE,
		);
		assert.throws(
			() => parseWorkflowCommand(["run", "my-wf", "--input", "1bad=a.md"], "/work"),
			(err: unknown) => (err as { exitCode?: number }).exitCode === EXIT_CODE.USAGE,
		);
		assert.throws(
			() => parseWorkflowCommand(["preview", "my-wf", "--rev", "--exec=bad"], "/work"),
			(err: unknown) => (err as { exitCode?: number }).exitCode === EXIT_CODE.USAGE,
		);
		assert.throws(
			() => parseCliArgv(["workflow", "bogus"], { cwd: "/work" }),
			(err: unknown) => (err as { exitCode?: number }).exitCode === EXIT_CODE.USAGE,
		);
	});

	it("refuses unattended approval flags and malformed/nonzero PI_FACTORY_DEPTH", async () => {
		const fx = createWorkflowFixture("guards");
		for (const flag of ["--yes", "-y", "--force", "--approve", "--non-interactive", "--digest", "--bypass"]) {
			const res = await runCliSubprocess(["workflow", "approve", fx.workflowId, flag, "--cwd", fx.repoDir, "--format", "json"], {
				cwd: fx.repoDir,
				env: fx.env,
			});
			assert.equal(res.code, EXIT_CODE.REFUSED, `expected exit 7 for ${flag}, got ${res.code}: ${res.stdout}`);
			const envJson = JSON.parse(res.stdout) as { code: string };
			assert.equal(envJson.code, "UNATTENDED_APPROVAL_FORBIDDEN");
		}

		for (const depth of ["1", "2", "", "abc", "-1", "1.5"]) {
			const res = await runCliSubprocess(["workflow", "approve", fx.workflowId, "--cwd", fx.repoDir, "--format", "json"], {
				cwd: fx.repoDir,
				env: { ...fx.env, PI_FACTORY_DEPTH: depth },
			});
			assert.equal(res.code, EXIT_CODE.REFUSED, `expected exit 7 for PI_FACTORY_DEPTH=${JSON.stringify(depth)}`);
			assert.equal((JSON.parse(res.stdout) as { code: string }).code, "RECURSION_GUARD");

			const recRes = await runCliSubprocess(
				[
					"workflow",
					"reconcile",
					"flow-1",
					"--node",
					"n1",
					"--attempt",
					"a1",
					"--action",
					"keep_blocked",
					"--note",
					"check",
					"--cwd",
					fx.repoDir,
					"--format",
					"json",
				],
				{ cwd: fx.repoDir, env: { ...fx.env, PI_FACTORY_DEPTH: depth } },
			);
			assert.equal(recRes.code, EXIT_CODE.REFUSED);
			assert.equal((JSON.parse(recRes.stdout) as { code: string }).code, "RECURSION_GUARD");
		}
	});

	it("keeps read-only list/preview working on uninitialized repos without creating state, refuses non-git", async () => {
		const nonGit = fs.mkdtempSync(path.join(TEST_ROOT, "nongit-"));
		const ngRes = await runCliSubprocess(["workflow", "list", "--cwd", nonGit, "--format", "json"], {
			cwd: nonGit,
			env: makeEnv(path.join(nonGit, "h"), path.join(nonGit, "s"), path.join(nonGit, "p.json")),
		});
		assert.equal(ngRes.code, EXIT_CODE.REFUSED);
		assert.equal((JSON.parse(ngRes.stdout) as { code: string }).code, "GIT_REQUIRED");

		const fx = createWorkflowFixture("uninit", { initStore: false });
		assert.equal(fs.existsSync(path.join(fx.repoDir, ".factory", "config.json")), false);

		const listRes = await runCliSubprocess(["workflow", "list", "--cwd", fx.repoDir, "--format", "json"], {
			cwd: fx.repoDir,
			env: fx.env,
		});
		assert.equal(listRes.code, EXIT_CODE.OK);
		const listJson = JSON.parse(listRes.stdout) as { storeInitialized: boolean; workflows: Array<{ id: string }> };
		assert.equal(listJson.storeInitialized, false);
		assert.ok(listJson.workflows.some((w) => w.id === fx.workflowId));
		assert.equal(fs.existsSync(path.join(fx.repoDir, ".factory", "config.json")), false);

		const prevRes = await runCliSubprocess(["workflow", "preview", fx.workflowId, "--cwd", fx.repoDir], {
			cwd: fx.repoDir,
			env: fx.env,
		});
		assert.equal(prevRes.code, EXIT_CODE.OK);
		assertPureAscii78(prevRes.stdout, "uninit preview");
		assert.equal(fs.existsSync(path.join(fx.repoDir, ".factory", "config.json")), false);
	});
});

// --- 2. Sanitized ASCII display, list dirty markers, and secret non-leakage -----------

describe("E5-08 sanitized display and preview details", () => {
	it("strips ANSI/control/non-ASCII chars, displays full digests & graph, and leaks no secret env values", async () => {
		const secret = "TOP_SECRET_VALUE_987654321";
		const fx = createWorkflowFixture("sanitize", {
			ansiLabel: true,
			withSubgraph: true,
			secretEnv: { SUPER_SECRET_TOKEN: secret },
		});
		// Add an untracked workflow to confirm list marks it cleanly.
		fs.writeFileSync(
			path.join(fx.repoDir, ".factory", "workflows", "wf-untracked.json"),
			JSON.stringify({ id: "wf-untracked", isolation: "read_research", label: "Untracked" }),
			"utf8",
		);

		const listAscii = await runCliSubprocess(["workflow", "list", "--cwd", fx.repoDir], {
			cwd: fx.repoDir,
			env: fx.env,
		});
		assert.equal(listAscii.code, EXIT_CODE.OK);
		assertPureAscii78(listAscii.stdout, "workflow list ascii");
		assert.match(listAscii.stdout, /wf-untracked \[untracked, dirty/);
		assert.equal(listAscii.stdout.includes(secret), false);

		const prevAscii = await runCliSubprocess(["workflow", "preview", fx.workflowId, "--cwd", fx.repoDir], {
			cwd: fx.repoDir,
			env: fx.env,
		});
		assert.equal(prevAscii.code, EXIT_CODE.OK, `stdout=${prevAscii.stdout}\nstderr=${prevAscii.stderr}`);
		assertPureAscii78(prevAscii.stdout, "workflow preview ascii");
		assert.equal(prevAscii.stdout.includes("\x1b"), false);
		assert.equal(prevAscii.stdout.includes(secret), false);
		assert.match(prevAscii.stdout, /PINNING & REAPPROVAL/);
		assert.match(prevAscii.stdout, /GRAPH/);
		assert.match(prevAscii.stdout, /REACHABLE SPECS \(2\)/);
		assert.match(prevAscii.stdout, /REACHABLE FILES/);
		assert.match(prevAscii.stdout, /ADAPTERS & ROLES/);
		assert.match(prevAscii.stdout, /EFFECTIVE LIMITS/);
		assert.match(prevAscii.stdout, /bundle: [0-9a-f]{64}/);
		assert.match(prevAscii.stdout, /policy: [0-9a-f]{64}/);
		assert.match(prevAscii.stdout, /wf: [0-9a-f]{64}/);
		assert.match(prevAscii.stdout, new RegExp(fx.commitSha));
	});
});

// --- 3. Real PTY interactive approval: negative, drift, and positive ------------------

describe("E5-08 real PTY approval and negative authorization", () => {
	it("refuses piped stdin, wrong digest, prefix digest, EOF, and Ctrl-C with zero writes", async () => {
		const fx = createWorkflowFixture("pty-neg", { withSubgraph: true });
		const preview = await getPreviewJson(fx);

		// Piped non-TTY stdin
		const piped = await runCliSubprocess(["workflow", "approve", fx.workflowId, "--cwd", fx.repoDir, "--format", "json"], {
			cwd: fx.repoDir,
			env: fx.env,
			input: `${preview.bundleSha256}\n`,
		});
		assert.equal(piped.code, EXIT_CODE.REFUSED);
		assert.equal((JSON.parse(piped.stdout) as { code: string }).code, "NON_INTERACTIVE");

		// Wrong digest in real PTY
		const wrong = await runCliInPty(["workflow", "approve", fx.workflowId, "--cwd", fx.repoDir], {
			cwd: fx.repoDir,
			env: fx.env,
			waitFor: "bundleSha256> ",
			send: `${"0".repeat(64)}\n`,
		});
		assert.equal(wrong.code, EXIT_CODE.REFUSED);
		assert.match(wrong.ptyOutput, /DIGEST_MISMATCH/);

		// Prefix-only digest in real PTY
		const prefix = await runCliInPty(["workflow", "approve", fx.workflowId, "--cwd", fx.repoDir], {
			cwd: fx.repoDir,
			env: fx.env,
			waitFor: "bundleSha256> ",
			send: `${preview.bundleSha256.slice(0, 12)}\n`,
		});
		assert.equal(prefix.code, EXIT_CODE.REFUSED);
		assert.match(prefix.ptyOutput, /DIGEST_MISMATCH/);

		// EOF in real PTY
		const eof = await runCliInPty(["workflow", "approve", fx.workflowId, "--cwd", fx.repoDir], {
			cwd: fx.repoDir,
			env: fx.env,
			waitFor: "bundleSha256> ",
			sendEof: true,
		});
		assert.equal(eof.code, EXIT_CODE.REFUSED);
		assert.match(eof.ptyOutput, /APPROVAL_CANCELLED/);

		// Ctrl-C in real PTY (either cleanly caught as APPROVAL_CANCELLED exit 7 or SIGINT exit 130; zero writes either way)
		const ctrlc = await runCliInPty(["workflow", "approve", fx.workflowId, "--cwd", fx.repoDir], {
			cwd: fx.repoDir,
			env: fx.env,
			waitFor: "bundleSha256> ",
			sendCtrlC: true,
		});
		assert.equal(ctrlc.code, EXIT_CODE.REFUSED, `ctrlc ptyOutput=${ctrlc.ptyOutput}`);
		assert.match(ctrlc.ptyOutput, /APPROVAL_CANCELLED/);

		// Confirm zero tracked spec approvals and zero receipts exist
		const leases = new FileLeaseManager(resolveGitCommonLocksDir(fx.repoDir));
		const store = openPresetStore(fx.repoDir, leases, "git-hybrid");
		for (const spec of preview.requiredSpecApprovals) {
			assert.equal(store.isSpecApproved(spec.id, spec.sha256), false);
		}
		const manager = new WorkflowManager(fx.repoDir, { env: fx.env });
		const trust = createTrustStore({ receiptsDir: manager.paths.receiptsDir, repoRoot: fx.repoDir });
		assert.equal(trust.readReceipt(preview.repoId, fx.workflowId), undefined);

		// Unapproved run refused with exit 7 and zero launches
		const runRefused = await runCliSubprocess(["workflow", "run", fx.workflowId, "--cwd", fx.repoDir, "--format", "json"], {
			cwd: fx.repoDir,
			env: fx.env,
		});
		assert.equal(runRefused.code, EXIT_CODE.REFUSED);
		assert.equal(readCount(fx.countFile), 0);
	});

	it("refuses approval when HEAD moves or local policy drifts during confirmation", async () => {
		const fxHead = createWorkflowFixture("drift-head");
		const prevHead = await getPreviewJson(fxHead);
		const driftHead = await runCliInPty(["workflow", "approve", fxHead.workflowId, "--cwd", fxHead.repoDir], {
			cwd: fxHead.repoDir,
			env: fxHead.env,
			waitFor: "bundleSha256> ",
			send: `${prevHead.bundleSha256}\n`,
			beforeSend: () => {
				commitFiles(fxHead.repoDir, fxHead.homeDir, { "README.md": "head moved during consent\n" }, "move HEAD");
			},
		});
		assert.equal(driftHead.code, EXIT_CODE.REFUSED, `expected drift refusal:\n${driftHead.ptyOutput}`);
		assert.match(driftHead.ptyOutput, /APPROVAL_DRIFT/);
		const headMgr = new WorkflowManager(fxHead.repoDir, { env: fxHead.env });
		assert.equal(
			createTrustStore({ receiptsDir: headMgr.paths.receiptsDir, repoRoot: fxHead.repoDir }).readReceipt(prevHead.repoId, fxHead.workflowId),
			undefined,
		);

		const fxPol = createWorkflowFixture("drift-policy");
		const prevPol = await getPreviewJson(fxPol);
		const driftPol = await runCliInPty(["workflow", "approve", fxPol.workflowId, "--cwd", fxPol.repoDir], {
			cwd: fxPol.repoDir,
			env: fxPol.env,
			waitFor: "bundleSha256> ",
			send: `${prevPol.bundleSha256}\n`,
			beforeSend: () => {
				const driftedPolicy = createDefaultLocalPolicy({
					roles: {
						proposer: {
							role: "proposer",
							runner: "fake-cli",
							model: "offline/fake-1",
							binaryPath: fxPol.agentBin,
							timeoutMs: 10_000,
							maxPromptBytes: 64 * 1024,
							maxOutputBytes: 64 * 1024,
						},
					},
					resources: { verifier: 1 },
					limits: {
						maxConcurrency: 4,
						maxTotalExpansions: 16,
						maxDepth: 4,
						maxArtifactBytes: 64 * 1024,
					},
				});
				writePrivateJson(fxPol.policyPath, driftedPolicy);
			},
		});
		assert.equal(driftPol.code, EXIT_CODE.REFUSED, `expected policy drift refusal:\n${driftPol.ptyOutput}`);
		assert.match(driftPol.ptyOutput, /APPROVAL_DRIFT/);
		const polMgr = new WorkflowManager(fxPol.repoDir, { env: fxPol.env });
		assert.equal(
			createTrustStore({ receiptsDir: polMgr.paths.receiptsDir, repoRoot: fxPol.repoDir }).readReceipt(prevPol.repoId, fxPol.workflowId),
			undefined,
		);
	});

	it("approves ALL reachable specs and writes private receipt via real PTY without git commit or branch change", async () => {
		const fx = createWorkflowFixture("pty-pos", { withSubgraph: true });
		const headBefore = git(fx.repoDir, fx.homeDir, ["rev-parse", "HEAD"]);
		const branchBefore = git(fx.repoDir, fx.homeDir, ["rev-parse", "--abbrev-ref", "HEAD"]);
		const preview = await getPreviewJson(fx);
		assert.equal(preview.requiredSpecApprovals.length, 2);

		const approved = await runCliInPty(["workflow", "approve", fx.workflowId, "--cwd", fx.repoDir, "--format", "json"], {
			cwd: fx.repoDir,
			env: fx.env,
			waitFor: "bundleSha256> ",
			send: `${preview.bundleSha256}\n`,
			separateStdout: true,
		});
		assert.equal(approved.code, EXIT_CODE.OK, `ptyOutput=${approved.ptyOutput}\nstdout=${approved.stdout}`);
		const approveJson = JSON.parse(approved.stdout!) as {
			ok: boolean;
			bundleSha256: string;
			commitSha: string;
			approvedSpecs: Array<{ id: string; sha256: string; newlyApproved: boolean }>;
			receiptDigest: string;
		};
		assert.equal(approveJson.ok, true);
		assert.equal(approveJson.bundleSha256, preview.bundleSha256);
		assert.equal(approveJson.commitSha, fx.commitSha);
		assert.equal(approveJson.approvedSpecs.length, 2);
		assert.equal(git(fx.repoDir, fx.homeDir, ["rev-parse", "HEAD"]), headBefore);
		assert.equal(git(fx.repoDir, fx.homeDir, ["rev-parse", "--abbrev-ref", "HEAD"]), branchBefore);

		const leases = new FileLeaseManager(resolveGitCommonLocksDir(fx.repoDir));
		const store = openPresetStore(fx.repoDir, leases, "git-hybrid");
		for (const spec of preview.requiredSpecApprovals) {
			assert.equal(store.isSpecApproved(spec.id, spec.sha256), true);
		}
		const afterPreview = await getPreviewJson(fx);
		assert.equal(afterPreview.authorization.ok, true);
	});
});

// --- 4. Ordinary lifecycle, file input with spaces, fresh-process resume, corruption --

describe("E5-08 lifecycle, durable input resume, status, and drift refusal", () => {
	it("runs noninteractively after PTY approval, resumes after deleting input, and reports corruption read-only", async () => {
		const fx = createWorkflowFixture("lifecycle", { withInput: true, withSubgraph: true });
		const preview = await getPreviewJson(fx);
		await approveViaPty(fx);

		const inputDir = path.join(fx.base, "dir with spaces");
		fs.mkdirSync(inputDir, { recursive: true });
		const briefPath = path.join(inputDir, "my brief.md");
		fs.writeFileSync(briefPath, "hello durable workflow\n", "utf8");

		// Reject unknown input port before launching
		const badPort = await runCliSubprocess(
			["workflow", "run", fx.workflowId, "--input", `unknown=${briefPath}`, "--cwd", fx.repoDir, "--format", "json"],
			{ cwd: fx.repoDir, env: fx.env },
		);
		assert.equal(badPort.code, EXIT_CODE.USAGE);
		assert.equal(readCount(fx.countFile), 0);

		// Reject mismatched --expect-bundle before launching
		const badBundle = await runCliSubprocess(
			[
				"workflow",
				"run",
				fx.workflowId,
				"--input",
				`brief=${briefPath}`,
				"--expect-bundle",
				"a".repeat(64),
				"--cwd",
				fx.repoDir,
				"--format",
				"json",
			],
			{ cwd: fx.repoDir, env: fx.env },
		);
		assert.equal(badBundle.code, EXIT_CODE.REFUSED);
		assert.equal(readCount(fx.countFile), 0);

		// Ordinary noninteractive run with spaces in --input path
		const runRes = await runCliSubprocess(
			["workflow", "run", fx.workflowId, "--input", `brief=${briefPath}`, "--cwd", fx.repoDir, "--format", "json"],
			{ cwd: fx.repoDir, env: fx.env },
		);
		assert.equal(runRes.code, EXIT_CODE.OK, `stdout=${runRes.stdout} stderr=${runRes.stderr}`);
		const runJson = JSON.parse(runRes.stdout) as {
			ok: boolean;
			flowId: string;
			status: string;
			outputs: Array<{ port: string; path: string; sha256: string }>;
			artifactsDir: string;
		};
		assert.equal(runJson.ok, true);
		assert.equal(runJson.status, "completed");
		assert.equal(runJson.outputs.length, 1);
		assert.equal(readCount(fx.countFile), 1);

		// Delete original input file and resume by flow ID alone in a fresh process
		fs.rmSync(briefPath);
		const resumeRes = await runCliSubprocess(
			["workflow", "resume", runJson.flowId, "--cwd", fx.repoDir, "--format", "json"],
			{ cwd: fx.repoDir, env: fx.env },
		);
		assert.equal(resumeRes.code, EXIT_CODE.OK, `stdout=${resumeRes.stdout} stderr=${resumeRes.stderr}`);
		const resumeJson = JSON.parse(resumeRes.stdout) as {
			ok: boolean;
			flowId: string;
			outputs: Array<{ port: string; path: string; sha256: string }>;
		};
		assert.equal(resumeJson.ok, true);
		assert.equal(resumeJson.outputs[0]!.sha256, runJson.outputs[0]!.sha256);
		assert.equal(readCount(fx.countFile), 1, "completed stage must not rerun on resume");

		// Read-only status: verified
		const stRes = await runCliSubprocess(["workflow", "status", runJson.flowId, "--cwd", fx.repoDir, "--format", "json"], {
			cwd: fx.repoDir,
			env: fx.env,
		});
		assert.equal(stRes.code, EXIT_CODE.OK);
		const stJson = JSON.parse(stRes.stdout) as {
			recordedStatus: string;
			effectiveStatus: string;
			artifacts: { state: string };
			ownership: { state: string };
			retainedCapacity: { count: number };
		};
		assert.equal(stJson.recordedStatus, "completed");
		assert.equal(stJson.effectiveStatus, "completed_verified");
		assert.equal(stJson.artifacts.state, "verified");
		assert.equal(stJson.ownership.state, "none");
		assert.equal(stJson.retainedCapacity.count, 0);

		const stAscii = await runCliSubprocess(["workflow", "status", runJson.flowId, "--cwd", fx.repoDir], {
			cwd: fx.repoDir,
			env: fx.env,
		});
		assert.equal(stAscii.code, EXIT_CODE.OK);
		assertPureAscii78(stAscii.stdout, "workflow status ascii");
		assert.match(stAscii.stdout, /completed_verified/);
		assert.match(stAscii.stdout, /NOT execution authorization/);

		// Flow discovery without flowId
		const allSt = await runCliSubprocess(["workflow", "status", "--cwd", fx.repoDir, "--format", "json"], {
			cwd: fx.repoDir,
			env: fx.env,
		});
		assert.equal(allSt.code, EXIT_CODE.OK);
		assert.ok((JSON.parse(allSt.stdout) as { flows: Array<{ flowId: string }> }).flows.some((f) => f.flowId === runJson.flowId));

		// Missing flowId -> exit 6
		const missingSt = await runCliSubprocess(["workflow", "status", "does-not-exist", "--cwd", fx.repoDir, "--format", "json"], {
			cwd: fx.repoDir,
			env: fx.env,
		});
		assert.equal(missingSt.code, EXIT_CODE.NOT_FOUND);

		// Tamper with output file -> status reports completed_corrupt vs recorded completed without repairing
		const reportFile = path.join(runJson.artifactsDir, runJson.outputs[0]!.path);
		fs.writeFileSync(reportFile, "TAMPERED\n", "utf8");
		const corruptSt = await runCliSubprocess(["workflow", "status", runJson.flowId, "--cwd", fx.repoDir, "--format", "json"], {
			cwd: fx.repoDir,
			env: fx.env,
		});
		assert.equal(corruptSt.code, EXIT_CODE.OK);
		const corruptJson = JSON.parse(corruptSt.stdout) as { recordedStatus: string; effectiveStatus: string; artifacts: { state: string } };
		assert.equal(corruptJson.recordedStatus, "completed");
		assert.equal(corruptJson.effectiveStatus, "completed_corrupt");
		assert.equal(corruptJson.artifacts.state, "failed");
		assert.equal(fs.readFileSync(reportFile, "utf8"), "TAMPERED\n");

		// Confirm policy drift after approval refuses a new run with zero launches
		const rawPol = JSON.parse(fs.readFileSync(fx.policyPath, "utf8")) as { limits: { maxConcurrency: number } };
		rawPol.limits.maxConcurrency = 3;
		writePrivateJson(fx.policyPath, rawPol);
		const driftedRun = await runCliSubprocess(["workflow", "run", fx.workflowId, "--cwd", fx.repoDir, "--format", "json"], {
			cwd: fx.repoDir,
			env: fx.env,
		});
		assert.equal(driftedRun.code, EXIT_CODE.REFUSED);
		assert.equal(readCount(fx.countFile), 1);
		assert.ok(preview.bundleSha256.length === 64);
	});

	it("returns exit 5 BUSY when flow lock is already held", async () => {
		const fx = createWorkflowFixture("busy");
		await approveViaPty(fx);
		const manager = new WorkflowManager(fx.repoDir, { env: fx.env });
		fs.mkdirSync(manager.paths.repoLocksDir, { recursive: true, mode: 0o700 });
		const leases = new FileLeaseManager(manager.paths.repoLocksDir);
		const lock = leases.acquire("flow-busy-flow");
		try {
			const res = await runCliSubprocess(
				["workflow", "run", fx.workflowId, "--flow", "busy-flow", "--cwd", fx.repoDir, "--format", "json"],
				{ cwd: fx.repoDir, env: fx.env },
			);
			assert.equal(res.code, EXIT_CODE.BUSY);
			assert.equal((JSON.parse(res.stdout) as { code: string }).code, "FLOW_BUSY");
		} finally {
			lock.release();
		}
	});
});

// --- 5. Signals (SIGINT/SIGTERM) and managed cleanup ----------------------------------

describe("E5-08 SIGINT/SIGTERM managed cancellation", () => {
	async function waitForFile(filePath: string, timeoutMs = 8_000): Promise<string> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (fs.existsSync(filePath)) {
				const content = fs.readFileSync(filePath, "utf8").trim();
				if (content.length > 0) return content;
			}
			await new Promise((r) => setTimeout(r, 30));
		}
		throw new Error(`Timed out waiting for file ${filePath}`);
	}

	function isPidAlive(pid: number): boolean {
		try {
			process.kill(pid, 0);
			return true;
		} catch (err) {
			return (err as NodeJS.ErrnoException).code === "EPERM";
		}
	}

	for (const sig of ["SIGTERM", "SIGINT"] as const) {
		it(`handles ${sig} cleanly by cancelling flow, tearing down child, and returning ${sig === "SIGINT" ? 130 : 143}`, async () => {
			const pidFile = path.join(TEST_ROOT, `child-${sig}.pid`);
			const fx = createWorkflowFixture(`sig-${sig}`, { slowMs: 12_000, pidFile });
			await approveViaPty(fx);

			const child = spawn(
				process.execPath,
				[BIN_PATH, "workflow", "run", fx.workflowId, "--flow", `sig-${sig}`, "--cwd", fx.repoDir, "--format", "json"],
				{ cwd: fx.repoDir, env: fx.env, stdio: ["ignore", "pipe", "pipe"], detached: true },
			);
			trackedChildren.add(child);
			let stdout = "";
			let stderr = "";
			child.stdout.setEncoding("utf8").on("data", (d) => { stdout += d; });
			child.stderr.setEncoding("utf8").on("data", (d) => { stderr += d; });

			const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolvePromise) => {
				child.on("close", (code, signal) => resolvePromise({ code, signal }));
			});

			const adapterPid = Number(await waitForFile(pidFile));
			assert.ok(Number.isInteger(adapterPid) && adapterPid > 0);
			trackedPids.add(adapterPid);

			child.kill(sig);
			const res = await exitPromise;
			trackedChildren.delete(child);
			assert.equal(res.signal, null, `expected handled exit code, got signal=${res.signal} stderr=${stderr}`);
			assert.equal(res.code, sig === "SIGINT" ? EXIT_CODE.SIGINT : EXIT_CODE.SIGTERM, `stdout=${stdout} stderr=${stderr}`);

			// Confirm managed child was torn down (brief grace window for kernel reaping).
			const deadDeadline = Date.now() + 2_000;
			while (isPidAlive(adapterPid) && Date.now() < deadDeadline) {
				await new Promise((r) => setTimeout(r, 25));
			}
			assert.equal(isPidAlive(adapterPid), false, `adapter PID ${adapterPid} should be terminated`);
			trackedPids.delete(adapterPid);
		});
	}
});

// --- 6. Human-only reconciliation via real PTY ----------------------------------------

describe("E5-08 human-only interactive reconciliation", () => {
	function seedUncertainCheckpoint(
		fx: Fixture,
		flowId: string,
		attemptId: string,
		attemptPatch: Record<string, unknown>,
	): void {
		const manager = new WorkflowManager(fx.repoDir, { env: fx.env });
		const fp = manager.flowPaths(flowId);
		fs.mkdirSync(fp.artifactsDir, { recursive: true, mode: 0o700 });
		const now = new Date().toISOString();
		const cp: FlowCheckpoint = {
			version: 1,
			flowId,
			workflowId: fx.workflowId,
			workflowSha256: "1".repeat(64),
			isolation: "read_research",
			status: "needs_you",
			nodes: {
				report: { nodeId: "report", status: "needs_you", lastError: "uncertain" },
			},
			tickets: {},
			createdAt: now,
			updatedAt: now,
			workflowMeta: {
				repoId: manager.repoId,
				commitSha: fx.commitSha,
				bundleSha256: "2".repeat(64),
				policySha256: "3".repeat(64),
				receiptDigest: "4".repeat(64),
				attempts: {
					[attemptId]: {
						identity: {
							flowId,
							nodeKey: "report",
							attemptId,
							attemptNumber: 1,
							inputDigest: "5".repeat(64),
							bundleSha256: "2".repeat(64),
							policySha256: "3".repeat(64),
						},
						status: "uncertain",
						replayPolicy: "never",
						effectUncertain: true,
						startedAt: now,
						...attemptPatch,
					},
				},
			},
		};
		writePrivateJson(fp.checkpointPath, cp);
	}

	it("enforces interactive confirmation, refuses unknown/live children, and reconciles dead child safely", async () => {
		const fx = createWorkflowFixture("reconcile");
		const unknownFlow = "rec-unknown";
		const unknownAttempt = "att-unk-1";
		seedUncertainCheckpoint(fx, unknownFlow, unknownAttempt, { spawnState: "dispatch_possible" });

		// Non-TTY refused
		const piped = await runCliSubprocess(
			[
				"workflow",
				"reconcile",
				unknownFlow,
				"--node",
				"report",
				"--attempt",
				unknownAttempt,
				"--action",
				"mark_failed_safe_to_retry",
				"--note",
				"checked",
				"--cwd",
				fx.repoDir,
				"--format",
				"json",
			],
			{ cwd: fx.repoDir, env: fx.env, input: `${unknownFlow}/report/${unknownAttempt}:mark_failed_safe_to_retry\n` },
		);
		assert.equal(piped.code, EXIT_CODE.REFUSED);
		assert.equal((JSON.parse(piped.stdout) as { code: string }).code, "NON_INTERACTIVE");

		// Wrong confirmation phrase in PTY refused
		const badPhrase = await runCliInPty(
			[
				"workflow",
				"reconcile",
				unknownFlow,
				"--node",
				"report",
				"--attempt",
				unknownAttempt,
				"--action",
				"mark_failed_safe_to_retry",
				"--note",
				"checked",
				"--cwd",
				fx.repoDir,
			],
			{
				cwd: fx.repoDir,
				env: fx.env,
				waitFor: "confirm> ",
				send: "yes\n",
			},
		);
		assert.equal(badPhrase.code, EXIT_CODE.REFUSED);
		assert.match(badPhrase.ptyOutput, /CONFIRMATION_MISMATCH/);

		// EOF on reconcile in real PTY cancels without changing state
		const eofRec = await runCliInPty(
			[
				"workflow",
				"reconcile",
				unknownFlow,
				"--node",
				"report",
				"--attempt",
				unknownAttempt,
				"--action",
				"keep_blocked",
				"--note",
				"hold quarantine",
				"--cwd",
				fx.repoDir,
			],
			{
				cwd: fx.repoDir,
				env: fx.env,
				waitFor: "confirm> ",
				sendEof: true,
			},
		);
		assert.equal(eofRec.code, EXIT_CODE.REFUSED);
		assert.match(eofRec.ptyOutput, /RECONCILE_CANCELLED/);

		// keep_blocked preserves quarantine (needs_you) without releasing
		const keepOk = await runCliInPty(
			[
				"workflow",
				"reconcile",
				unknownFlow,
				"--node",
				"report",
				"--attempt",
				unknownAttempt,
				"--action",
				"keep_blocked",
				"--note",
				"still investigating",
				"--cwd",
				fx.repoDir,
				"--format",
				"json",
			],
			{
				cwd: fx.repoDir,
				env: fx.env,
				waitFor: "confirm> ",
				send: `${unknownFlow}/report/${unknownAttempt}:keep_blocked\n`,
				separateStdout: true,
			},
		);
		assert.equal(keepOk.code, EXIT_CODE.OK, `ptyOutput=${keepOk.ptyOutput}\nstdout=${keepOk.stdout}`);
		assert.equal((JSON.parse(keepOk.stdout!) as { flowStatus: string }).flowStatus, "needs_you");

		// Exact phrase on unknown liveness still refused by manager (no force release!)
		const unkRefused = await runCliInPty(
			[
				"workflow",
				"reconcile",
				unknownFlow,
				"--node",
				"report",
				"--attempt",
				unknownAttempt,
				"--action",
				"mark_failed_safe_to_retry",
				"--note",
				"checked",
				"--cwd",
				fx.repoDir,
			],
			{
				cwd: fx.repoDir,
				env: fx.env,
				waitFor: "confirm> ",
				send: `${unknownFlow}/report/${unknownAttempt}:mark_failed_safe_to_retry\n`,
			},
		);
		assert.equal(unkRefused.code, EXIT_CODE.REFUSED);
		assert.match(unkRefused.ptyOutput, /CHILD_LIVENESS_UNKNOWN/);

		// Live child refused by manager
		const liveChild = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
			stdio: "ignore",
			detached: true,
		});
		assert.ok(liveChild.pid);
		trackedChildren.add(liveChild);
		try {
			const liveFlow = "rec-live";
			const liveAttempt = "att-live-1";
			seedUncertainCheckpoint(fx, liveFlow, liveAttempt, {
				spawnState: "child_registered",
				pid: liveChild.pid,
				pgid: liveChild.pid,
			});
			const liveRefused = await runCliInPty(
				[
					"workflow",
					"reconcile",
					liveFlow,
					"--node",
					"report",
					"--attempt",
					liveAttempt,
					"--action",
					"mark_aborted_safe",
					"--note",
					"try abort",
					"--cwd",
					fx.repoDir,
				],
				{
					cwd: fx.repoDir,
					env: fx.env,
					waitFor: "confirm> ",
					send: `${liveFlow}/report/${liveAttempt}:mark_aborted_safe\n`,
				},
			);
			assert.equal(liveRefused.code, EXIT_CODE.REFUSED);
			assert.match(liveRefused.ptyOutput, /CHILD_STILL_ALIVE/);
		} finally {
			try {
				process.kill(-liveChild.pid, "SIGKILL");
			} catch {
				// exited
			}
			trackedChildren.delete(liveChild);
		}

		// Dead child reconciled safely with no automatic replay
		const deadFlow = "rec-dead";
		const deadAttempt = "att-dead-1";
		const deadChild = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
		await new Promise((r) => deadChild.on("close", r));
		assert.ok(deadChild.pid);
		seedUncertainCheckpoint(fx, deadFlow, deadAttempt, {
			spawnState: "child_registered",
			pid: deadChild.pid,
			pgid: deadChild.pid,
		});

		const recOk = await runCliInPty(
			[
				"workflow",
				"reconcile",
				deadFlow,
				"--node",
				"report",
				"--attempt",
				deadAttempt,
				"--action",
				"mark_failed_safe_to_retry",
				"--note",
				"verified child exited",
				"--cwd",
				fx.repoDir,
				"--format",
				"json",
			],
			{
				cwd: fx.repoDir,
				env: fx.env,
				waitFor: "confirm> ",
				send: `${deadFlow}/report/${deadAttempt}:mark_failed_safe_to_retry\n`,
				separateStdout: true,
			},
		);
		assert.equal(recOk.code, EXIT_CODE.OK, `ptyOutput=${recOk.ptyOutput}\nstdout=${recOk.stdout}`);
		const recJson = JSON.parse(recOk.stdout!) as { ok: boolean; flowStatus: string; attemptStatus: string };
		assert.equal(recJson.ok, true);
		assert.equal(recJson.flowStatus, "paused");
		assert.equal(recJson.attemptStatus, "reconciled");
		assert.equal(readCount(fx.countFile), 0, "reconcile must never auto-replay");
	});
});

// --- 7. Pi /factory workflow integration ----------------------------------------------

describe("E5-08 Pi /factory workflow parity", () => {
	it("splits quoted args safely and rejects unterminated quotes", () => {
		assert.deepEqual(splitWorkflowArgs('run wf --input "brief=/tmp/my folder/a b.md"'), [
			"run",
			"wf",
			"--input",
			"brief=/tmp/my folder/a b.md",
		]);
		assert.throws(() => splitWorkflowArgs('run wf --input "unterminated'));
	});

	it("routes /factory workflow without requiring V2 init and enforces human UI consent", async () => {
		const fx = createWorkflowFixture("pi-parity", { initStore: false, ansiLabel: true, withSubgraph: true });
		const controller = createV2Controller({
			openManager: () => {
				throw new Error("FlowManager must not be constructed for /factory workflow");
			},
		});
		assert.equal(controller.isV2Subcommand("workflow"), true);

		const savedEnv: Record<string, string | undefined> = {};
		for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "PI_FACTORY_WORKFLOW_STATE_DIR", "PI_FACTORY_WORKFLOW_POLICY_PATH"]) {
			savedEnv[key] = process.env[key];
			process.env[key] = fx.env[key];
		}
		try {
			// Uninitialized read-only list works without FlowManager
			const listCtx = createFakePiCtx(fx.repoDir, { hasUI: false });
			await controller.handleCommand("workflow", "list --format json", listCtx.ctx);
			assert.equal(listCtx.notifications.length, 1);
			assert.equal(listCtx.notifications[0]!.level, "info");
			assert.equal(JSON.parse(listCtx.notifications[0]!.text).workflows[0].id, fx.workflowId);

			// Preview sanitizes ANSI escapes
			const prevCtx = createFakePiCtx(fx.repoDir, { hasUI: false });
			await controller.handleCommand("workflow", `preview ${fx.workflowId}`, prevCtx.ctx);
			assert.equal(prevCtx.notifications.length, 1);
			assert.equal(prevCtx.notifications[0]!.text.includes("\x1b"), false);

			// Initialize store for approval test
			const leases = new FileLeaseManager(resolveGitCommonLocksDir(fx.repoDir));
			openPresetStore(fx.repoDir, leases, "git-hybrid").init({
				version: 1,
				preset: "git-hybrid",
				createdAt: new Date().toISOString(),
			});

			// hasUI: false refuses approve
			const noUiCtx = createFakePiCtx(fx.repoDir, { hasUI: false });
			await controller.handleCommand("workflow", `approve ${fx.workflowId}`, noUiCtx.ctx);
			assert.equal(noUiCtx.notifications[0]!.level, "error");
			assert.match(noUiCtx.notifications[0]!.text, /NON_INTERACTIVE/);

			// hasUI: true with wrong digest refuses approve
			const wrongCtx = createFakePiCtx(fx.repoDir, { hasUI: true, onInput: () => "f".repeat(64) });
			await controller.handleCommand("workflow", `approve ${fx.workflowId}`, wrongCtx.ctx);
			assert.equal(wrongCtx.notifications.at(-1)!.level, "error");
			assert.match(wrongCtx.notifications.at(-1)!.text, /DIGEST_MISMATCH/);

			// hasUI: true with cancel (undefined) refuses approve
			const cancelCtx = createFakePiCtx(fx.repoDir, { hasUI: true, onInput: () => undefined });
			await controller.handleCommand("workflow", `approve ${fx.workflowId}`, cancelCtx.ctx);
			assert.equal(cancelCtx.notifications.at(-1)!.level, "error");
			assert.match(cancelCtx.notifications.at(-1)!.text, /APPROVAL_CANCELLED/);

			// hasUI: true with exact digest from displayed preview approves all specs & writes receipt
			const preview = await getPreviewJson(fx);
			const okCtx = createFakePiCtx(fx.repoDir, {
				hasUI: true,
				onInput: (title) => {
					const m = /bundle:\s*([0-9a-f]{64})/.exec(title);
					assert.ok(m, `preview title must display full bundle sha256:\n${title}`);
					return m[1];
				},
			});
			await controller.handleCommand("workflow", `approve ${fx.workflowId}`, okCtx.ctx);
			assert.equal(okCtx.notifications.at(-1)!.level, "info", okCtx.notifications.at(-1)!.text);
			assert.match(okCtx.notifications.at(-1)!.text, /WORKFLOW APPROVED/);

			const store = openPresetStore(fx.repoDir, leases, "git-hybrid");
			for (const s of preview.requiredSpecApprovals) {
				assert.equal(store.isSpecApproved(s.id, s.sha256), true);
			}
			// Suppress unused-import warnings for specSha256 (contract reference)
			assert.equal(typeof specSha256, "function");
		} finally {
			for (const [key, val] of Object.entries(savedEnv)) {
				if (val === undefined) delete process.env[key];
				else process.env[key] = val;
			}
		}
	});
});

// --- 8. Lead-finding regressions (idempotence, traversal, --declared-file, preview) --

describe("E5-08 lead-finding regressions", () => {
	it("reuses matching valid private receipt across re-approval in same checkout and linked worktree, warns on replacement, and never reuses expired receipt", async () => {
		const fx = createWorkflowFixture("receipt-idemp", { withInput: true, withSubgraph: true });
		const preview1 = await getPreviewJson(fx);

		const approve1 = await runCliInPty(["workflow", "approve", fx.workflowId, "--cwd", fx.repoDir, "--format", "json"], {
			cwd: fx.repoDir,
			env: fx.env,
			waitFor: "bundleSha256> ",
			send: `${preview1.bundleSha256}\n`,
			separateStdout: true,
		});
		assert.equal(approve1.code, EXIT_CODE.OK, `approve1 failed: ${approve1.ptyOutput}\n${approve1.stdout}`);
		const approve1Json = JSON.parse(approve1.stdout!) as {
			ok: boolean;
			receiptId: string;
			receiptDigest: string;
			receiptReused?: boolean;
		};
		assert.equal(approve1Json.receiptReused, false);

		// Run flow "one" with relative filename containing spaces and "="
		const briefFile = path.join(fx.repoDir, "input file=1.md");
		fs.writeFileSync(briefFile, "idempotent input\n", "utf8");
		const run1 = await runCliSubprocess(
			["workflow", "run", fx.workflowId, "--flow", "one", "--input", "brief=input file=1.md", "--cwd", fx.repoDir, "--format", "json"],
			{ cwd: fx.repoDir, env: fx.env },
		);
		assert.equal(run1.code, EXIT_CODE.OK, `run1 failed: ${run1.stdout} ${run1.stderr}`);
		const run1Json = JSON.parse(run1.stdout) as { outputs: Array<{ sha256: string }> };
		assert.equal(readCount(fx.countFile), 1);

		// Delete brief and confirm resume works
		fs.rmSync(briefFile);
		const resume1 = await runCliSubprocess(["workflow", "resume", "one", "--cwd", fx.repoDir, "--format", "json"], {
			cwd: fx.repoDir,
			env: fx.env,
		});
		assert.equal(resume1.code, EXIT_CODE.OK, `resume1 failed: ${resume1.stdout} ${resume1.stderr}`);
		assert.equal(readCount(fx.countFile), 1);

		// Re-approve exact same bundle in SAME checkout: must reuse receiptId & receiptDigest
		const approve2 = await runCliInPty(["workflow", "approve", fx.workflowId, "--cwd", fx.repoDir, "--format", "json"], {
			cwd: fx.repoDir,
			env: fx.env,
			waitFor: "bundleSha256> ",
			send: `${preview1.bundleSha256}\n`,
			separateStdout: true,
		});
		assert.equal(approve2.code, EXIT_CODE.OK, `approve2 failed: ${approve2.ptyOutput}\n${approve2.stdout}`);
		const approve2Json = JSON.parse(approve2.stdout!) as {
			ok: boolean;
			receiptId: string;
			receiptDigest: string;
			receiptReused?: boolean;
		};
		assert.equal(approve2Json.receiptReused, true);
		assert.equal(approve2Json.receiptId, approve1Json.receiptId);
		assert.equal(approve2Json.receiptDigest, approve1Json.receiptDigest);

		// Resume "one" must STILL succeed with exact hash and zero repeated work
		const resume2 = await runCliSubprocess(["workflow", "resume", "one", "--cwd", fx.repoDir, "--format", "json"], {
			cwd: fx.repoDir,
			env: fx.env,
		});
		assert.equal(resume2.code, EXIT_CODE.OK, `resume2 failed after same-checkout re-approve: ${resume2.stdout} ${resume2.stderr}`);
		assert.equal((JSON.parse(resume2.stdout) as { outputs: Array<{ sha256: string }> }).outputs[0]!.sha256, run1Json.outputs[0]!.sha256);
		assert.equal(readCount(fx.countFile), 1);

		// Linked Git worktree at the SAME commit: lacks tracked approval, identical bundle
		const wtDir = path.join(fx.base, "linked-wt");
		git(fx.repoDir, fx.homeDir, ["worktree", "add", "--detach", wtDir, fx.commitSha]);
		try {
			const wtLeases = new FileLeaseManager(resolveGitCommonLocksDir(wtDir));
			openPresetStore(wtDir, wtLeases, "git-hybrid").init({
				version: 1,
				preset: "git-hybrid",
				createdAt: new Date().toISOString(),
			});

			const wtPrevRes = await runCliSubprocess(["workflow", "preview", fx.workflowId, "--cwd", wtDir, "--format", "json"], {
				cwd: wtDir,
				env: fx.env,
			});
			assert.equal(wtPrevRes.code, EXIT_CODE.OK, wtPrevRes.stderr);
			const wtPrev = JSON.parse(wtPrevRes.stdout) as {
				bundleSha256: string;
				authorization: { ok: boolean; code?: string };
			};
			assert.equal(wtPrev.bundleSha256, preview1.bundleSha256);
			assert.equal(wtPrev.authorization.ok, false);
			assert.equal(wtPrev.authorization.code, "spec_unapproved");

			const wtApprove = await runCliInPty(["workflow", "approve", fx.workflowId, "--cwd", wtDir, "--format", "json"], {
				cwd: wtDir,
				env: fx.env,
				waitFor: "bundleSha256> ",
				send: `${wtPrev.bundleSha256}\n`,
				separateStdout: true,
			});
			assert.equal(wtApprove.code, EXIT_CODE.OK, `wtApprove failed: ${wtApprove.ptyOutput}\n${wtApprove.stdout}`);
			const wtApproveJson = JSON.parse(wtApprove.stdout!) as {
				ok: boolean;
				receiptId: string;
				receiptDigest: string;
				receiptReused?: boolean;
			};
			assert.equal(wtApproveJson.receiptReused, true);
			assert.equal(wtApproveJson.receiptId, approve1Json.receiptId);
			assert.equal(wtApproveJson.receiptDigest, approve1Json.receiptDigest);

			// Resume "one" from BOTH main checkout and linked worktree must succeed without rerun
			for (const dir of [fx.repoDir, wtDir]) {
				const r = await runCliSubprocess(["workflow", "resume", "one", "--cwd", dir, "--format", "json"], {
					cwd: dir,
					env: fx.env,
				});
				assert.equal(r.code, EXIT_CODE.OK, `resume in ${dir} failed: ${r.stdout} ${r.stderr}`);
				assert.equal((JSON.parse(r.stdout) as { outputs: Array<{ sha256: string }> }).outputs[0]!.sha256, run1Json.outputs[0]!.sha256);
			}
			assert.equal(readCount(fx.countFile), 1);

			// Different bundle (new commit) must warn before replacing prior receipt and issue a fresh receipt
			commitFiles(fx.repoDir, fx.homeDir, { "README.md": "new commit\n" }, "change HEAD");
			const previewNew = await getPreviewJson(fx);
			assert.notEqual(previewNew.bundleSha256, preview1.bundleSha256);
			const approveNew = await runCliInPty(["workflow", "approve", fx.workflowId, "--cwd", fx.repoDir, "--format", "json"], {
				cwd: fx.repoDir,
				env: fx.env,
				waitFor: "bundleSha256> ",
				send: `${previewNew.bundleSha256}\n`,
				separateStdout: true,
			});
			assert.equal(approveNew.code, EXIT_CODE.OK, `approveNew failed: ${approveNew.ptyOutput}\n${approveNew.stdout}`);
			assert.match(approveNew.ptyOutput, /WARNING:.*prior receipt|may no longer resume/i);
			const approveNewJson = JSON.parse(approveNew.stdout!) as {
				receiptId: string;
				receiptDigest: string;
				receiptReused?: boolean;
			};
			assert.equal(approveNewJson.receiptReused, false);
			assert.notEqual(approveNewJson.receiptDigest, approve1Json.receiptDigest);

			// Expired receipt matching exact bundle must NEVER be reused
			const mgr = new WorkflowManager(fx.repoDir, { env: fx.env });
			const trust = createTrustStore({ receiptsDir: mgr.paths.receiptsDir, repoRoot: fx.repoDir });
			const expired = trust.writeReceipt({
				version: 1,
				receiptId: "expired-rcpt-1",
				repoId: previewNew.repoId,
				commitSha: previewNew.commitSha,
				workflowId: previewNew.workflowId,
				workflowSha256: previewNew.workflowSha256,
				bundleSha256: previewNew.bundleSha256,
				policySha256: previewNew.policySha256,
				approvedBy: "human",
				approvedAt: "2020-01-01T00:00:00.000Z",
				expiresAt: "2020-01-02T00:00:00.000Z",
			});
			const approveAfterExp = await runCliInPty(["workflow", "approve", fx.workflowId, "--cwd", fx.repoDir, "--format", "json"], {
				cwd: fx.repoDir,
				env: fx.env,
				waitFor: "bundleSha256> ",
				send: `${previewNew.bundleSha256}\n`,
				separateStdout: true,
			});
			assert.equal(approveAfterExp.code, EXIT_CODE.OK, `approveAfterExp failed: ${approveAfterExp.ptyOutput}\n${approveAfterExp.stdout}`);
			const approveAfterExpJson = JSON.parse(approveAfterExp.stdout!) as {
				receiptId: string;
				receiptDigest: string;
				receiptReused?: boolean;
			};
			assert.equal(approveAfterExpJson.receiptReused, false);
			assert.notEqual(approveAfterExpJson.receiptId, expired.receiptId);
			assert.notEqual(approveAfterExpJson.receiptDigest, expired.digest);
		} finally {
			git(fx.repoDir, fx.homeDir, ["worktree", "remove", "--force", wtDir]);
		}
	});

	it("rejects traversal segments in --input BEFORE normalization on run and resume while allowing explicit absolute paths and names with '..'", async () => {
		for (const action of ["run", "resume"] as const) {
			const target = action === "run" ? "demo" : "flow-1";
			for (const bad of ["../outside.md", "sub/../outside.md", "sub/..", "/tmp/../outside.md", "..\\outside.md"]) {
				assert.throws(
					() => parseWorkflowCommand([action, target, "--input", `brief=${bad}`], "/work/repo"),
					(err: unknown) =>
						(err as { exitCode?: number; code?: string }).exitCode === EXIT_CODE.USAGE &&
						(err as { code?: string }).code === "INVALID_INPUT_PATH",
					`expected INVALID_INPUT_PATH for ${action} --input brief=${bad}`,
				);
			}
			// Legitimate absolute path, spaces, '=', and filename containing '..' substring remain valid
			const ok = parseWorkflowCommand(
				[action, target, "--input", "brief=/tmp/dir with spaces/notes..v2=1.md"],
				"/work/repo",
			);
			assert.equal(ok.kind, "workflow");
			assert.equal(ok.action, action);
			assert.deepEqual(ok.inputFiles, { brief: "/tmp/dir with spaces/notes..v2=1.md" });
		}

		// End-to-end CLI refusal with zero dispatch
		const fx = createWorkflowFixture("traversal", { withInput: true });
		await approveViaPty(fx);
		const outsidePath = path.join(fx.base, "outside.md");
		fs.writeFileSync(outsidePath, "outside secret\n", "utf8");
		const res = await runCliSubprocess(
			["workflow", "run", fx.workflowId, "--input", "brief=../outside.md", "--cwd", fx.repoDir, "--format", "json"],
			{ cwd: fx.repoDir, env: fx.env },
		);
		assert.equal(res.code, EXIT_CODE.USAGE, `stdout=${res.stdout} stderr=${res.stderr}`);
		assert.equal((JSON.parse(res.stdout) as { code: string }).code, "INVALID_INPUT_PATH");
		assert.equal(readCount(fx.countFile), 0);
	});

	it("removes --declared-file from workflow CLI, Pi parser, and help (fails with exit 2 USAGE)", async () => {
		const fx = createWorkflowFixture("no-declared");
		for (const argv of [
			["workflow", "preview", fx.workflowId, "--declared-file", "rules.json"],
			["workflow", "approve", fx.workflowId, "--declared-file", "rules.json"],
			["workflow", "run", fx.workflowId, "--declared-file", "rules.json"],
			["workflow", "resume", "flow-1", "--declared-file", "rules.json"],
		]) {
			const res = await runCliSubprocess([...argv, "--cwd", fx.repoDir, "--format", "json"], {
				cwd: fx.repoDir,
				env: fx.env,
			});
			assert.equal(res.code, EXIT_CODE.USAGE, `expected exit 2 for ${argv.join(" ")}, got ${res.code}: ${res.stdout}`);
		}
		const helpRes = await runCliSubprocess(["help", "workflow"], { cwd: fx.repoDir, env: fx.env });
		assert.equal(helpRes.code, EXIT_CODE.OK);
		assert.doesNotMatch(helpRes.stdout, /--declared-file/);
	});

	it("displays sanitized command script, literal argv, rejectExitCodes, stdio bound, and agent role/model/env allowlist names without values", async () => {
		const envSecret = "SUPER_SECRET_ROLE_TOKEN_XYZ";
		const fx = createWorkflowFixture("adapter-caps", {
			withSubgraph: true,
			commandArgs: ["--test-label", "analysis-only"],
			rejectExitCodes: [2],
			envAllowlist: ["MY_ROLE_TOKEN"],
			secretEnv: { MY_ROLE_TOKEN: envSecret },
		});

		const prevAscii = await runCliSubprocess(["workflow", "preview", fx.workflowId, "--cwd", fx.repoDir], {
			cwd: fx.repoDir,
			env: fx.env,
		});
		assert.equal(prevAscii.code, EXIT_CODE.OK, `stdout=${prevAscii.stdout}\nstderr=${prevAscii.stderr}`);
		assertPureAscii78(prevAscii.stdout, "adapter caps preview");
		assert.match(prevAscii.stdout, /--test-label/);
		assert.match(prevAscii.stdout, /analysis-only/);
		assert.match(prevAscii.stdout, /scripts\/report\.mjs/);
		assert.match(prevAscii.stdout, /maxStdio=/);
		assert.match(prevAscii.stdout, /reject=\[2\]/);
		assert.match(prevAscii.stdout, /offline\/fake-1/);
		assert.match(prevAscii.stdout, /fake-cli/);
		assert.match(prevAscii.stdout, /MY_ROLE_TOKEN/);
		assert.equal(prevAscii.stdout.includes(envSecret), false);

		const prevJson = await runCliSubprocess(["workflow", "preview", fx.workflowId, "--cwd", fx.repoDir, "--format", "json"], {
			cwd: fx.repoDir,
			env: fx.env,
		});
		assert.equal(prevJson.code, EXIT_CODE.OK);
		assert.equal(prevJson.stdout.includes(envSecret), false);
		const parsed = JSON.parse(prevJson.stdout) as {
			adapters: Array<{
				id: string;
				kind: string;
				scriptRelPath?: string;
				args?: string[];
				rejectExitCodes?: number[];
				maxStdioBytes?: number;
				runtimeId?: string;
				role?: string;
				runner?: string;
				model?: string;
				promptRelPath?: string;
				envAllowlist?: string[];
			}>;
		};
		const cmd = parsed.adapters.find((a) => a.id === "cmd-report");
		assert.ok(cmd);
		assert.equal(cmd.runtimeId, "node");
		assert.equal(cmd.scriptRelPath, "scripts/report.mjs");
		assert.deepEqual(cmd.args, ["--test-label", "analysis-only"]);
		assert.deepEqual(cmd.rejectExitCodes, [2]);
		assert.ok((cmd.maxStdioBytes ?? 0) > 0);

		const agent = parsed.adapters.find((a) => a.id === "agent-draft");
		assert.ok(agent);
		assert.equal(agent.role, "proposer");
		assert.equal(agent.runner, "fake-cli");
		assert.equal(agent.model, "offline/fake-1");
		assert.equal(agent.promptRelPath, "prompts/draft.md");
		assert.deepEqual(agent.envAllowlist, ["MY_ROLE_TOKEN"]);
	});
});
