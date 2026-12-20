/**
 * E5-09: Offline black-box release gate for project-local workflows.
 *
 * Strictly black-box at the CLI product boundary:
 * - Zero imports from `extensions/` (Node stdlib only).
 * - Spawns real `node bin/pi-factory.mjs` in fresh subprocesses with NO loader
 *   hook and scrubbed `NODE_OPTIONS`, credentials, Git config, and agent vars.
 * - Uses disposable Git repositories outside this checkout with isolated
 *   `HOME`, `XDG_*`, state dir, policy path, and pinned fake executables.
 * - Uses real offline PTYs (stdlib Python `pty`) for human digest confirmation
 *   and explicit reconciliation, and a stdlib Python Linux subreaper helper
 *   for deterministic orphan tracking/reaping during the SIGKILL crash proof.
 * - Zero network, paid models, SSH, live scientific runs, or real user state.
 */

import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN_PATH = path.join(REPO_ROOT, "bin", "pi-factory.mjs");
const FIXTURE_DIR = path.join(REPO_ROOT, "tests", "fixtures", "e5-mock");

const EXIT_OK = 0;
const EXIT_NEEDS_YOU = 3;
const EXIT_REFUSED = 7;

const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "pi-factory-e5-09-"));
const trackedChildren = new Set<ChildProcess>();
const trackedPids = new Set<number>();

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

// --- Pure helpers (no product imports) --------------------------------------

function sha256Hex(data: Buffer | string): string {
	return createHash("sha256").update(data).digest("hex");
}

function makeCleanEnv(
	homeDir: string,
	stateDir: string,
	policyPath: string,
	extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
	// Construct a minimal scrubbed environment: no NODE_OPTIONS, no credentials,
	// no ambient agent or git overrides, no PI_FACTORY_DEPTH.
	return {
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		HOME: homeDir,
		XDG_CONFIG_HOME: path.join(homeDir, ".config"),
		XDG_STATE_HOME: path.join(homeDir, ".local", "state"),
		PI_FACTORY_WORKFLOW_STATE_DIR: stateDir,
		PI_FACTORY_WORKFLOW_POLICY_PATH: policyPath,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_TERMINAL_PROMPT: "0",
		LANG: "C.UTF-8",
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
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_TERMINAL_PROMPT: "0",
			GIT_AUTHOR_NAME: "Mock Operator",
			GIT_AUTHOR_EMAIL: "operator@example.invalid",
			GIT_COMMITTER_NAME: "Mock Operator",
			GIT_COMMITTER_EMAIL: "operator@example.invalid",
		},
		timeout: 10_000,
	}).trim();
}

function copyDirRecursive(src: string, dst: string, skipNames: Set<string> = new Set()): void {
	fs.mkdirSync(dst, { recursive: true });
	for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
		if (skipNames.has(entry.name)) continue;
		const srcPath = path.join(src, entry.name);
		const dstPath = path.join(dst, entry.name);
		if (entry.isDirectory()) {
			copyDirRecursive(srcPath, dstPath, skipNames);
		} else {
			fs.copyFileSync(srcPath, dstPath);
			fs.chmodSync(dstPath, 0o644);
		}
	}
}

function commitFiles(repoDir: string, homeDir: string, files: Record<string, string>, message: string): string {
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

function readJsonLines(filePath: string): Array<Record<string, unknown>> {
	if (!fs.existsSync(filePath)) return [];
	return fs
		.readFileSync(filePath, "utf8")
		.split("\n")
		.filter((line) => line.trim().length > 0)
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

async function waitForCondition(
	label: string,
	predicate: () => boolean | Promise<boolean>,
	opts: { timeoutMs?: number; intervalMs?: number; diagnostics?: () => string } = {},
): Promise<void> {
	const timeoutMs = opts.timeoutMs ?? 12_000;
	const intervalMs = opts.intervalMs ?? 25;
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, intervalMs));
	}
	const extra = opts.diagnostics ? `\ndiagnostics:\n${opts.diagnostics()}` : "";
	throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}${extra}`);
}

function findFilesByName(rootDir: string, predicate: (filePath: string) => boolean): string[] {
	const results: string[] = [];
	if (!fs.existsSync(rootDir)) return results;
	const walk = (dir: string): void => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (predicate(full)) results.push(full);
		}
	};
	walk(rootDir);
	return results;
}

// --- Real CLI subprocess & PTY drivers --------------------------------------

interface CliResult {
	code: number;
	stdout: string;
	stderr: string;
}

async function runCli(
	args: readonly string[],
	opts: { cwd: string; env: NodeJS.ProcessEnv; input?: string; timeoutMs?: number },
): Promise<CliResult> {
	return new Promise((resolvePromise, reject) => {
		const child = spawn(process.execPath, [BIN_PATH, ...args], {
			cwd: opts.cwd,
			env: opts.env,
			stdio: ["pipe", "pipe", "pipe"],
			detached: true,
		});
		trackedChildren.add(child);
		let stdout = "";
		let stderr = "";
		const timer = setTimeout(() => {
			try {
				if (child.pid) process.kill(-child.pid, "SIGKILL");
			} catch {
				// exited
			}
			reject(new Error(`CLI timed out: ${args.join(" ")}\nstdout=${stdout}\nstderr=${stderr}`));
		}, opts.timeoutMs ?? 20_000);
		child.stdout.setEncoding("utf8").on("data", (d) => { stdout += d; });
		child.stderr.setEncoding("utf8").on("data", (d) => { stderr += d; });
		child.on("error", (err) => {
			clearTimeout(timer);
			trackedChildren.delete(child);
			reject(err);
		});
		child.on("close", (code, signal) => {
			clearTimeout(timer);
			trackedChildren.delete(child);
			if (signal) {
				reject(new Error(`CLI exited via unexpected signal ${signal}: ${args.join(" ")}\nstderr=${stderr}`));
				return;
			}
			resolvePromise({ code: code ?? -1, stdout, stderr });
		});
		if (opts.input !== undefined) child.stdin.write(opts.input);
		child.stdin.end();
	});
}

function spawnCli(
	args: readonly string[],
	opts: { cwd: string; env: NodeJS.ProcessEnv },
): {
	child: ChildProcess;
	getStdout: () => string;
	getStderr: () => string;
	done: Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>;
} {
	const child = spawn(process.execPath, [BIN_PATH, ...args], {
		cwd: opts.cwd,
		env: opts.env,
		stdio: ["ignore", "pipe", "pipe"],
		detached: true,
	});
	trackedChildren.add(child);
	let stdout = "";
	let stderr = "";
	child.stdout?.setEncoding("utf8").on("data", (d) => { stdout += d; });
	child.stderr?.setEncoding("utf8").on("data", (d) => { stderr += d; });
	const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>((resolve) => {
		child.on("close", (code, signal) => {
			trackedChildren.delete(child);
			resolve({ code, signal, stdout, stderr });
		});
	});
	return { child, getStdout: () => stdout, getStderr: () => stderr, done };
}

/**
 * Runs `node bin/pi-factory.mjs <args>` inside a real offline PTY using Python's
 * stdlib `pty` module. With `separateStdout: true`, prompts render on the stderr
 * PTY while machine-readable JSON stays clean on stdout.
 */
async function runCliInPty(
	args: readonly string[],
	opts: {
		cwd: string;
		env: NodeJS.ProcessEnv;
		waitFor: string;
		send: string;
		separateStdout?: boolean;
		timeoutMs?: number;
	},
): Promise<{ code: number; ptyOutput: string; stdout: string }> {
	const pyDriver = `
import fcntl, json, os, pty, select, signal, subprocess, sys, termios, time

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
sent = False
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
        if not sent and wait_for.encode("utf-8") in buf:
            sent = True
            os.write(master, cfg["send"].encode("utf-8"))
        if proc.poll() is not None:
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
sys.stdout.write("RESULT:" + json.dumps({
    "code": code,
    "ptyOutput": buf.decode("utf-8", errors="replace"),
    "stdout": stdout_buf.decode("utf-8", errors="replace"),
}) + "\\n")
sys.stdout.flush()
`;
	const cfg = {
		cmd: [process.execPath, BIN_PATH, ...args],
		cwd: opts.cwd,
		waitFor: opts.waitFor,
		send: opts.send,
		separateStdout: opts.separateStdout ?? false,
		timeoutMs: opts.timeoutMs ?? 20_000,
	};
	return new Promise((resolvePromise, reject) => {
		const driver = spawn("python3", ["-u", "-c", pyDriver, JSON.stringify(cfg)], {
			env: opts.env,
			stdio: ["ignore", "pipe", "pipe"],
			detached: true,
		});
		trackedChildren.add(driver);
		let out = "";
		let err = "";
		const timer = setTimeout(() => {
			try {
				if (driver.pid) process.kill(-driver.pid, "SIGKILL");
			} catch {
				// exited
			}
			reject(new Error(`PTY driver timed out: ${args.join(" ")}\nerr=${err}\nout=${out}`));
		}, (opts.timeoutMs ?? 20_000) + 5_000);
		driver.stdout.setEncoding("utf8").on("data", (d) => { out += d; });
		driver.stderr.setEncoding("utf8").on("data", (d) => { err += d; });
		driver.on("error", (e) => {
			clearTimeout(timer);
			trackedChildren.delete(driver);
			reject(e);
		});
		driver.on("close", () => {
			clearTimeout(timer);
			trackedChildren.delete(driver);
			const idx = out.lastIndexOf("RESULT:");
			if (idx === -1) {
				reject(new Error(`PTY driver produced no result for ${args.join(" ")}\nerr=${err}\nout=${out}`));
				return;
			}
			resolvePromise(JSON.parse(out.slice(idx + "RESULT:".length).trim()) as {
				code: number;
				ptyOutput: string;
				stdout: string;
			});
		});
	});
}

/**
 * Linux subreaper helper using stdlib Python `ctypes.CDLL("libc.so.6").prctl(36, 1)`.
 * Spawns the real CLI manager process so any orphaned verifier child created when
 * the manager is SIGKILLed is reparented to this subreaper (never PID 1) and can
 * be deterministically observed alive, cleanly reaped after termination, and force-
 * cleaned in `finally` on any failed assertion.
 */
interface SubreaperHandle {
	managerPid: number;
	killManager: () => Promise<{ managerExit: number }>;
	stopAndReapChild: (pid: number) => Promise<{ reaped: boolean; exitStatus: number | null }>;
	shutdown: () => Promise<void>;
}

async function startUnderSubreaper(
	args: readonly string[],
	opts: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<SubreaperHandle> {
	const pyHelper = `
import ctypes, errno, json, os, signal, subprocess, sys, time

PR_SET_CHILD_SUBREAPER = 36
libc = ctypes.CDLL("libc.so.6")
rc = libc.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0)
if rc != 0:
    sys.stderr.write(f"prctl failed: {rc}\\n")
    sys.exit(2)

cfg = json.loads(sys.argv[1])
proc = subprocess.Popen(
    cfg["cmd"],
    cwd=cfg["cwd"],
    stdin=subprocess.DEVNULL,
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
    close_fds=True,
)
sys.stdout.write(json.dumps({"event": "started", "managerPid": proc.pid}) + "\\n")
sys.stdout.flush()

def reap_nonblocking():
    reaped = []
    while True:
        try:
            pid, status = os.waitpid(-1, os.WNOHANG)
            if pid == 0:
                break
            reaped.append((pid, status))
        except ChildProcessError:
            break
    return reaped

def terminate_pid(pid, sig):
    try:
        os.killpg(pid, sig)
    except OSError:
        pass
    try:
        os.kill(pid, sig)
    except OSError:
        pass

for raw in sys.stdin:
    line = raw.strip()
    if not line:
        continue
    msg = json.loads(line)
    op = msg["op"]
    if op == "kill_manager":
        try:
            os.kill(proc.pid, signal.SIGKILL)
        except OSError:
            pass
        code = proc.wait(timeout=5)
        sys.stdout.write(json.dumps({"event": "manager_killed", "managerExit": code}) + "\\n")
        sys.stdout.flush()
    elif op == "stop_child":
        target = int(msg["pid"])
        terminate_pid(target, signal.SIGTERM)
        deadline = time.monotonic() + 5.0
        exit_status = None
        reaped = False
        while time.monotonic() < deadline:
            try:
                pid, status = os.waitpid(target, os.WNOHANG)
                if pid == target:
                    reaped = True
                    exit_status = status
                    break
            except ChildProcessError:
                # Not a direct child (already exited & reaped or reparented elsewhere).
                break
            time.sleep(0.02)
        if not reaped:
            terminate_pid(target, signal.SIGKILL)
            try:
                pid, status = os.waitpid(target, 0)
                if pid == target:
                    reaped = True
                    exit_status = status
            except ChildProcessError:
                pass
        reap_nonblocking()
        sys.stdout.write(json.dumps({"event": "child_stopped", "reaped": reaped, "exitStatus": exit_status}) + "\\n")
        sys.stdout.flush()
    elif op == "shutdown":
        break

# Final bounded cleanup: kill manager if still running and reap all descendants.
if proc.poll() is None:
    terminate_pid(proc.pid, signal.SIGKILL)
    try:
        proc.wait(timeout=3)
    except Exception:
        pass
reap_nonblocking()
sys.stdout.write(json.dumps({"event": "shutdown"}) + "\\n")
sys.stdout.flush()
`;
	const cfg = { cmd: [process.execPath, BIN_PATH, ...args], cwd: opts.cwd };
	const helper = spawn("python3", ["-u", "-c", pyHelper, JSON.stringify(cfg)], {
		env: opts.env,
		stdio: ["pipe", "pipe", "pipe"],
		detached: true,
	});
	trackedChildren.add(helper);

	let buf = "";
	let stderr = "";
	const lineWaiters: Array<(line: string) => void> = [];
	helper.stderr.setEncoding("utf8").on("data", (d) => { stderr += d; });
	helper.stdout.setEncoding("utf8").on("data", (chunk: string) => {
		buf += chunk;
		while (true) {
			const nl = buf.indexOf("\n");
			if (nl === -1) break;
			const line = buf.slice(0, nl).trim();
			buf = buf.slice(nl + 1);
			if (!line) continue;
			const waiter = lineWaiters.shift();
			if (waiter) waiter(line);
		}
	});
	const nextJson = (): Promise<Record<string, unknown>> =>
		new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				reject(new Error(`Subreaper helper timed out\nstderr=${stderr}`));
			}, 10_000);
			lineWaiters.push((line) => {
				clearTimeout(timer);
				resolve(JSON.parse(line) as Record<string, unknown>);
			});
		});

	const started = await nextJson();
	assert.equal(started.event, "started", `unexpected subreaper start event: ${JSON.stringify(started)} stderr=${stderr}`);
	const managerPid = Number(started.managerPid);
	assert.ok(Number.isInteger(managerPid) && managerPid > 0);

	let closed = false;
	const shutdown = async (): Promise<void> => {
		if (closed) return;
		closed = true;
		try {
			helper.stdin.write(`${JSON.stringify({ op: "shutdown" })}\n`);
			helper.stdin.end();
		} catch {
			// closed
		}
		await new Promise<void>((resolve) => {
			const timer = setTimeout(() => {
				try {
					if (helper.pid) process.kill(-helper.pid, "SIGKILL");
				} catch {
					// exited
				}
				resolve();
			}, 3_000);
			helper.once("close", () => {
				clearTimeout(timer);
				resolve();
			});
		});
		trackedChildren.delete(helper);
	};

	return {
		managerPid,
		async killManager() {
			helper.stdin.write(`${JSON.stringify({ op: "kill_manager" })}\n`);
			const msg = await nextJson();
			assert.equal(msg.event, "manager_killed");
			return { managerExit: Number(msg.managerExit) };
		},
		async stopAndReapChild(pid: number) {
			helper.stdin.write(`${JSON.stringify({ op: "stop_child", pid })}\n`);
			const msg = await nextJson();
			assert.equal(msg.event, "child_stopped");
			return { reaped: Boolean(msg.reaped), exitStatus: typeof msg.exitStatus === "number" ? msg.exitStatus : null };
		},
		shutdown,
	};
}

// --- Disposable mock project fixture builder --------------------------------

interface MockProject {
	base: string;
	repoDir: string;
	homeDir: string;
	stateDir: string;
	policyPath: string;
	binDir: string;
	proposerABin: string;
	proposerBBin: string;
	eventsLog: string;
	env: NodeJS.ProcessEnv;
	commitSha: string;
}

function createMockProject(name: string, opts: { initProject?: boolean } = {}): MockProject {
	const base = fs.mkdtempSync(path.join(TEST_ROOT, `${name}-`));
	const repoDir = path.join(base, "repo");
	const homeDir = path.join(base, "home");
	const stateDir = path.join(base, "state");
	const binDir = path.join(base, "bin");
	const policyPath = path.join(homeDir, ".config", "pi-factory", "workflow-policy.json");
	const eventsLog = path.join(base, "events.jsonl");

	fs.mkdirSync(repoDir, { recursive: true });
	fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
	fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
	fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });

	// Copy static fixture project files into the disposable repo.
	copyDirRecursive(FIXTURE_DIR, repoDir, new Set(["fake-proposer.mjs", "README.md"]));

	// Install pinned fake proposer executables OUTSIDE the mock checkout (mode 0700).
	const proposerABin = path.join(binDir, "fake-proposer-a.mjs");
	const proposerBBin = path.join(binDir, "fake-proposer-b.mjs");
	fs.copyFileSync(path.join(FIXTURE_DIR, "fake-proposer.mjs"), proposerABin);
	fs.copyFileSync(path.join(FIXTURE_DIR, "fake-proposer.mjs"), proposerBBin);
	fs.chmodSync(proposerABin, 0o700);
	fs.chmodSync(proposerBBin, 0o700);

	// Write operator local policy OUTSIDE the mock checkout.
	writePrivateJson(policyPath, {
		version: 1,
		allowNodeRuntime: true,
		runtimes: {},
		roles: {
			researcher_a: {
				role: "researcher_a",
				runner: "cli:agy",
				model: "cli:agy/gemini-helium-high",
				binaryPath: proposerABin,
				timeoutMs: 15_000,
				maxPromptBytes: 64 * 1024,
				maxOutputBytes: 64 * 1024,
			},
			researcher_b: {
				role: "researcher_b",
				runner: "cli:agy",
				model: "cli:agy/gemini-helium-high",
				binaryPath: proposerBBin,
				timeoutMs: 15_000,
				maxPromptBytes: 64 * 1024,
				maxOutputBytes: 64 * 1024,
			},
		},
		resources: { verifier: 1 },
		limits: {
			maxConcurrency: 2,
			maxTotalExpansions: 64,
			maxDepth: 8,
			maxArtifactBytes: 64 * 1024,
			maxPromptBytes: 64 * 1024,
			maxAdapterTimeoutMs: 60_000,
			maxStdioBytes: 64 * 1024,
		},
	});

	// Initialize isolated git repository and commit fixture files.
	git(repoDir, homeDir, ["init", "-q", "-b", "main"]);
	git(repoDir, homeDir, ["add", "-A"]);
	git(repoDir, homeDir, ["commit", "-q", "-m", "initial mock project"]);
	const commitSha = git(repoDir, homeDir, ["rev-parse", "HEAD"]);

	const env = makeCleanEnv(homeDir, stateDir, policyPath);

	if (opts.initProject !== false) {
		const initOut = execFileSync(
			process.execPath,
			[BIN_PATH, "init", "--preset", "git-hybrid", "--cwd", repoDir, "--format", "json"],
			{ encoding: "utf8", env, timeout: 10_000 },
		);
		const initJson = JSON.parse(initOut) as { ok?: boolean };
		assert.equal(initJson.ok !== false, true, `pi-factory init failed: ${initOut}`);
	}

	return {
		base,
		repoDir,
		homeDir,
		stateDir,
		policyPath,
		binDir,
		proposerABin,
		proposerBBin,
		eventsLog,
		env,
		commitSha,
	};
}

interface PreviewJson {
	repoId: string;
	workflowId: string;
	commitSha: string;
	bundleSha256: string;
	policySha256: string;
	files: Array<{ relPath: string; sha256: string }>;
	authorization: { ok: boolean; code?: string };
}

interface ApproveJson {
	ok: boolean;
	bundleSha256: string;
	receiptId: string;
	receiptDigest: string;
	receiptReused: boolean;
}

interface RunJson {
	ok: boolean;
	exitCode: number;
	flowId: string;
	status: string;
	error?: string;
	issues: Array<{ code: string; message: string; nodeId?: string }>;
	outputs: Array<{ port: string; path: string; sha256: string }>;
	artifactsDir: string;
	receiptDigest: string;
}

interface StatusJson {
	flowId: string;
	workflowId: string;
	recordedStatus: string;
	effectiveStatus: string;
	ownership: { state: string; pid?: number };
	teardown: { requested: boolean; state: string };
	artifacts: { state: string };
	retainedCapacity: {
		count: number;
		resources: string[];
		leases: Array<{
			leaseId: string;
			resourceName: string;
			attemptId: string;
			childPid?: number;
			liveness: string;
			uncertain: boolean;
		}>;
	};
	processIdentity: {
		liveCount: number;
		unknownCount: number;
		exitedCount: number;
		entries: Array<{ attemptId: string; nodeKey: string; pid?: number; liveness: string }>;
	};
	openAttempts: Array<{
		attemptId: string;
		nodeKey: string;
		status: string;
		spawnState?: string;
		pid?: number;
		pgid?: number;
		resourceLeaseId?: string;
		effectUncertain?: boolean;
	}>;
	uncertainAttempts: Array<{
		attemptId: string;
		nodeKey: string;
		status: string;
		spawnState?: string;
		pid?: number;
	}>;
}

async function previewJson(proj: MockProject, workflowId: string, cwd = proj.repoDir): Promise<PreviewJson> {
	const res = await runCli(["workflow", "preview", workflowId, "--cwd", cwd, "--format", "json"], {
		cwd,
		env: proj.env,
	});
	assert.equal(res.code, EXIT_OK, `preview failed: stdout=${res.stdout} stderr=${res.stderr}`);
	return JSON.parse(res.stdout) as PreviewJson;
}

async function approveViaPty(proj: MockProject, workflowId: string, cwd = proj.repoDir): Promise<ApproveJson> {
	const prev = await previewJson(proj, workflowId, cwd);
	const res = await runCliInPty(["workflow", "approve", workflowId, "--cwd", cwd, "--format", "json"], {
		cwd,
		env: proj.env,
		waitFor: "bundleSha256> ",
		send: `${prev.bundleSha256}\n`,
		separateStdout: true,
	});
	assert.equal(res.code, EXIT_OK, `PTY approve failed:\npty=${res.ptyOutput}\nstdout=${res.stdout}`);
	const parsed = JSON.parse(res.stdout) as ApproveJson;
	assert.equal(parsed.ok, true);
	assert.equal(parsed.bundleSha256, prev.bundleSha256);
	return parsed;
}

async function getStatusJson(proj: MockProject, flowId: string, cwd = proj.repoDir): Promise<StatusJson> {
	const res = await runCli(["workflow", "status", flowId, "--cwd", cwd, "--format", "json"], {
		cwd,
		env: proj.env,
	});
	assert.equal(res.code, EXIT_OK, `status failed: stdout=${res.stdout} stderr=${res.stderr}`);
	return JSON.parse(res.stdout) as StatusJson;
}

function writeInputFile(dir: string, filename: string, payload: unknown): string {
	fs.mkdirSync(dir, { recursive: true });
	const filePath = path.join(dir, filename);
	fs.writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
	return filePath;
}

function readVerifiedReport(run: RunJson): { bytes: Buffer; sha256: string; json: { branches: { a: Record<string, unknown>; b: Record<string, unknown> } } } {
	const entry = run.outputs.find((o) => o.port === "report");
	assert.ok(entry, `missing report output port in ${JSON.stringify(run.outputs)}`);
	const abs = path.join(run.artifactsDir, entry.path);
	const bytes = fs.readFileSync(abs);
	const actualSha = sha256Hex(bytes);
	assert.equal(actualSha, entry.sha256, "report bytes SHA-256 must match CLI output handle digest");
	return {
		bytes,
		sha256: actualSha,
		json: JSON.parse(bytes.toString("utf8")) as { branches: { a: Record<string, unknown>; b: Record<string, unknown> } },
	};
}

// --- 1. Symmetric matrix, report bytes/hashes, overlap, resume, infra error -

describe("E5-09 mock project: symmetric workflow, overlap, hashes, and resume", () => {
	it("runs all four rejection combinations (2/1/1/0 verifier starts) with identical report hashes and input-less fresh resume", async () => {
		const proj = createMockProject("matrix");
		const listRes = await runCli(["workflow", "list", "--cwd", proj.repoDir, "--format", "json"], {
			cwd: proj.repoDir,
			env: proj.env,
		});
		assert.equal(listRes.code, EXIT_OK, listRes.stderr);
		const listJson = JSON.parse(listRes.stdout) as { workflows: Array<{ id: string }> };
		assert.ok(listJson.workflows.some((w) => w.id === "mock-research"));

		await approveViaPty(proj, "mock-research");

		const cases = [
			{ flowId: "m-none", rejectA: false, rejectB: false, expectedVerifiers: ["verify_a", "verify_b"] },
			{ flowId: "m-a", rejectA: true, rejectB: false, expectedVerifiers: ["verify_b"] },
			{ flowId: "m-b", rejectA: false, rejectB: true, expectedVerifiers: ["verify_a"] },
			{ flowId: "m-both", rejectA: true, rejectB: true, expectedVerifiers: [] },
		];

		const inputsDir = path.join(proj.base, "inputs");
		const cleanReportHashes = new Map<string, string>();
		const cleanReportBytes = new Map<string, Buffer>();

		for (const c of cases) {
			const briefPath = writeInputFile(inputsDir, `${c.flowId}.json`, {
				tag: "stable-matrix",
				rejectA: c.rejectA,
				rejectB: c.rejectB,
				eventsLog: proj.eventsLog,
			});
			const runRes = await runCli(
				[
					"workflow",
					"run",
					"mock-research",
					"--flow",
					c.flowId,
					"--input",
					`brief=${briefPath}`,
					"--cwd",
					proj.repoDir,
					"--format",
					"json",
				],
				{ cwd: proj.repoDir, env: proj.env },
			);
			assert.equal(runRes.code, EXIT_OK, `${c.flowId} failed: stdout=${runRes.stdout} stderr=${runRes.stderr}`);
			const runJson = JSON.parse(runRes.stdout) as RunJson;
			assert.equal(runJson.ok, true);
			assert.equal(runJson.status, "completed");

			const events = readJsonLines(proj.eventsLog).filter((e) => e.flowId === c.flowId);
			const verifiers = events
				.filter((e) => e.stage === "verify_enter")
				.map((e) => `verify_${String(e.branch)}`)
				.sort();
			assert.deepEqual(verifiers, c.expectedVerifiers, `${c.flowId} verifier invocations`);

			const report = readVerifiedReport(runJson);
			cleanReportHashes.set(c.flowId, report.sha256);
			cleanReportBytes.set(c.flowId, report.bytes);

			for (const branch of ["a", "b"] as const) {
				const actual = report.json.branches[branch];
				const rejected = branch === "a" ? c.rejectA : c.rejectB;
				assert.equal(actual.branch, branch);
				assert.equal(actual.proposal, `proposal-${branch}`);
				assert.equal(actual.smokeStatus, rejected ? "reject" : "pass");
			}
			assert.equal(report.json.branches.a.verifierState, c.rejectA ? "skipped" : "present");
			assert.equal(report.json.branches.b.verifierState, c.rejectB ? "skipped" : "present");
			assert.equal(report.json.branches.a.skipReason, c.rejectA ? "upstream_skipped" : null);
			assert.equal(report.json.branches.b.skipReason, c.rejectB ? "upstream_skipped" : null);
			assert.equal(report.json.branches.a.rejectingCode, c.rejectA ? "smoke_rejected_a" : null);
			assert.equal(report.json.branches.b.rejectingCode, c.rejectB ? "smoke_rejected_b" : null);
			assert.equal(report.json.branches.a.rejectingReason, c.rejectA ? "threshold_a" : null);
			assert.equal(report.json.branches.b.rejectingReason, c.rejectB ? "threshold_b" : null);
			assert.equal(report.json.branches.a.score, c.rejectA ? null : 0.91);
			assert.equal(report.json.branches.b.score, c.rejectB ? null : 0.87);

			// Delete original input file and resume by flow ID ALONE in a fresh CLI process.
			fs.rmSync(briefPath);
			assert.equal(fs.existsSync(briefPath), false);
			const eventsBeforeResume = readJsonLines(proj.eventsLog).length;
			const resumeRes = await runCli(
				["workflow", "resume", c.flowId, "--cwd", proj.repoDir, "--format", "json"],
				{ cwd: proj.repoDir, env: proj.env },
			);
			assert.equal(resumeRes.code, EXIT_OK, `${c.flowId} resume failed: ${resumeRes.stdout} ${resumeRes.stderr}`);
			const resumeJson = JSON.parse(resumeRes.stdout) as RunJson;
			assert.equal(resumeJson.status, "completed");
			assert.deepEqual(resumeJson.outputs, runJson.outputs, "resume must reuse the exact report handle");
			assert.equal(
				readJsonLines(proj.eventsLog).length,
				eventsBeforeResume,
				`${c.flowId} resume must perform zero repeated work`,
			);
		}

		// Clean equivalent repeat run produces byte-identical report and matching SHA-256.
		const eqBrief = writeInputFile(inputsDir, "m-a-repeat.json", {
			tag: "stable-matrix",
			rejectA: true,
			rejectB: false,
			eventsLog: proj.eventsLog,
		});
		const eqRes = await runCli(
			[
				"workflow",
				"run",
				"mock-research",
				"--flow",
				"m-a-repeat",
				"--input",
				`brief=${eqBrief}`,
				"--cwd",
				proj.repoDir,
				"--format",
				"json",
			],
			{ cwd: proj.repoDir, env: proj.env },
		);
		assert.equal(eqRes.code, EXIT_OK, eqRes.stderr);
		const eqReport = readVerifiedReport(JSON.parse(eqRes.stdout) as RunJson);
		assert.equal(eqReport.sha256, cleanReportHashes.get("m-a"));
		assert.equal(Buffer.compare(eqReport.bytes, cleanReportBytes.get("m-a")!), 0);
	});

	it("proves genuine concurrent proposer overlap via bounded filesystem barrier", async () => {
		const proj = createMockProject("overlap");
		await approveViaPty(proj, "mock-research");

		const barrierDir = path.join(proj.base, "proposer-barrier");
		const briefPath = writeInputFile(proj.base, "overlap-brief.json", {
			tag: "overlap-proof",
			rejectA: true,
			rejectB: true,
			eventsLog: proj.eventsLog,
			proposerBarrierDir: barrierDir,
			proposerBarrierTimeoutMs: 8_000,
		});
		const res = await runCli(
			[
				"workflow",
				"run",
				"mock-research",
				"--flow",
				"overlap-flow",
				"--input",
				`brief=${briefPath}`,
				"--cwd",
				proj.repoDir,
				"--format",
				"json",
			],
			{ cwd: proj.repoDir, env: proj.env },
		);
		assert.equal(res.code, EXIT_OK, `overlap run failed: stdout=${res.stdout} stderr=${res.stderr}`);
		assert.equal((JSON.parse(res.stdout) as RunJson).status, "completed");

		const events = readJsonLines(proj.eventsLog);
		const enterA = events.findIndex((e) => e.stage === "propose_enter" && e.branch === "a");
		const enterB = events.findIndex((e) => e.stage === "propose_enter" && e.branch === "b");
		const relA = events.findIndex((e) => e.stage === "propose_released" && e.branch === "a");
		const relB = events.findIndex((e) => e.stage === "propose_released" && e.branch === "b");
		assert.ok(enterA >= 0 && enterB >= 0 && relA >= 0 && relB >= 0, `missing proposer events: ${JSON.stringify(events)}`);
		assert.ok(enterA < relB && enterB < relA, `proposers did not overlap: ${JSON.stringify(events)}`);
		assert.notEqual(events[enterA]!.pid, events[enterB]!.pid, "parallel proposers must run in distinct OS processes");
		assert.equal(fs.existsSync(path.join(barrierDir, "a.arrived")), true);
		assert.equal(fs.existsSync(path.join(barrierDir, "b.arrived")), true);
	});

	it("never reports infrastructure failure as a scientific rejection", async () => {
		const proj = createMockProject("infra-fail");
		await approveViaPty(proj, "mock-research");

		const briefPath = writeInputFile(proj.base, "infra-brief.json", {
			tag: "infra-crash",
			failSmokeA: true,
			rejectA: false,
			rejectB: false,
			eventsLog: proj.eventsLog,
		});
		const res = await runCli(
			[
				"workflow",
				"run",
				"mock-research",
				"--flow",
				"infra-flow",
				"--input",
				`brief=${briefPath}`,
				"--cwd",
				proj.repoDir,
				"--format",
				"json",
			],
			{ cwd: proj.repoDir, env: proj.env },
		);
		assert.equal(res.code, 1, "infrastructure failure must be an execution error");
		const runJson = JSON.parse(res.stdout) as RunJson;
		assert.equal(runJson.status, "failed");
		assert.equal((await getStatusJson(proj, "infra-flow")).recordedStatus, "failed");
		assert.equal(runJson.outputs.some((o) => o.port === "report"), false, "no scientific report may be emitted");
		const events = readJsonLines(proj.eventsLog);
		assert.equal(events.some((e) => e.stage === "smoke" && e.branch === "a"), true, "smoke_a must have actually executed");
		assert.equal(events.some((e) => e.stage === "verify_enter" && e.branch === "a"), false);
		const failureText = JSON.stringify({ error: runJson.error, issues: runJson.issues });
		assert.match(runJson.error ?? "", /node 'smoke_a' failed: command 'smoke_a_cmd' exited with code 42\b/);
		assert.doesNotMatch(failureText, /smoke_rejected_a/, "infrastructure failure must not be labelled as scientific rejection");
	});
});

// --- 2. Bounded repeat -------------------------------------------------------

describe("E5-09 mock project: bounded repeat", () => {
	it("stops early on verdict pass and stops at maxIterations when always rejecting", async () => {
		const proj = createMockProject("repeat");
		await approveViaPty(proj, "mock-repeat");

		// Early stop at iteration 2 (maxIterations is 4).
		const earlySeed = writeInputFile(proj.base, "seed-early.json", {
			iteration: 0,
			history: [],
			stopAtIteration: 2,
			eventsLog: proj.eventsLog,
		});
		const earlyRes = await runCli(
			[
				"workflow",
				"run",
				"mock-repeat",
				"--flow",
				"rep-early",
				"--input",
				`seed=${earlySeed}`,
				"--cwd",
				proj.repoDir,
				"--format",
				"json",
			],
			{ cwd: proj.repoDir, env: proj.env },
		);
		assert.equal(earlyRes.code, EXIT_OK, `early repeat failed: ${earlyRes.stdout} ${earlyRes.stderr}`);
		const earlyJson = JSON.parse(earlyRes.stdout) as RunJson;
		assert.equal(earlyJson.status, "completed");
		const earlyEvents = readJsonLines(proj.eventsLog).filter((e) => e.flowId === "rep-early" && e.stage === "refine");
		assert.deepEqual(earlyEvents.map((e) => e.iteration), [1, 2]);
		const earlyDraftEntry = earlyJson.outputs.find((o) => o.port === "finalDraft")!;
		const earlyDraft = JSON.parse(fs.readFileSync(path.join(earlyJson.artifactsDir, earlyDraftEntry.path), "utf8")) as {
			iteration: number;
			history: number[];
		};
		assert.equal(earlyDraft.iteration, 2);
		assert.deepEqual(earlyDraft.history, [1, 2]);

		// Max cap stop at iteration 4 when stopAtIteration never triggers.
		const capSeed = writeInputFile(proj.base, "seed-cap.json", {
			iteration: 0,
			history: [],
			stopAtIteration: 99,
			eventsLog: proj.eventsLog,
		});
		const capRes = await runCli(
			[
				"workflow",
				"run",
				"mock-repeat",
				"--flow",
				"rep-cap",
				"--input",
				`seed=${capSeed}`,
				"--cwd",
				proj.repoDir,
				"--format",
				"json",
			],
			{ cwd: proj.repoDir, env: proj.env },
		);
		const capEvents = readJsonLines(proj.eventsLog).filter((e) => e.flowId === "rep-cap" && e.stage === "refine");
		assert.deepEqual(capEvents.map((e) => e.iteration), [1, 2, 3, 4], "repeat loop must stop at maxIterations=4");
		assert.equal(capRes.code, EXIT_OK, capRes.stdout);
		const cap = JSON.parse(capRes.stdout) as RunJson;
		assert.equal(cap.status, "completed");
		const readFinal = (port: string) => {
			const entry = cap.outputs.find((o) => o.port === port);
			assert.ok(entry, `missing ${port} at iteration cap`);
			const bytes = fs.readFileSync(path.join(cap.artifactsDir, entry.path));
			assert.equal(sha256Hex(bytes), entry.sha256);
			return JSON.parse(bytes.toString("utf8"));
		};
		const draft = readFinal("finalDraft");
		assert.equal(draft.iteration, 4);
		assert.deepEqual(draft.history, [1, 2, 3, 4]);
		const verdict = readFinal("finalVerdict");
		assert.equal(verdict.status, "reject");
		assert.equal(verdict.code, "not_converged");
		assert.match(verdict.summary, /iteration 4$/);
	});
});

// --- 3. Linked-worktree contention & capacity-one serialization --------------

describe("E5-09 mock project: linked-worktree capacity-one contention", () => {
	it("serializes two real competing CLI flows across linked worktrees with proven wait before release", async () => {
		const proj = createMockProject("worktrees");
		const wt2Dir = path.join(proj.base, "linked-wt2");
		const barrierDir = path.join(proj.base, "wt-barrier");
		const releasePath = path.join(barrierDir, "release-wt-flow-1");
		git(proj.repoDir, proj.homeDir, ["worktree", "add", "--detach", wt2Dir, proj.commitSha]);
		try {
			// Initialize tracker in linked worktree 2 via real CLI.
			const init2 = await runCli(["init", "--preset", "git-hybrid", "--cwd", wt2Dir, "--format", "json"], {
				cwd: wt2Dir,
				env: proj.env,
			});
			assert.equal(init2.code, EXIT_OK, init2.stderr);

			// PTY-approve in worktree 1, then in linked worktree 2 (E5-08 reuses identical receipt).
			const app1 = await approveViaPty(proj, "mock-research", proj.repoDir);
			const app2 = await approveViaPty(proj, "mock-research", wt2Dir);
			assert.equal(app2.receiptReused, true, "linked worktree at same commit must reuse receipt");
			assert.equal(app2.receiptId, app1.receiptId);
			assert.equal(app2.receiptDigest, app1.receiptDigest);

			const occupancyDir = path.join(proj.base, "wt-occupancy");
			fs.mkdirSync(barrierDir, { recursive: true });
			fs.mkdirSync(occupancyDir, { recursive: true });

			const brief1 = writeInputFile(proj.base, "wt-brief-1.json", {
				tag: "wt-1",
				rejectA: false,
				rejectB: true,
				eventsLog: proj.eventsLog,
				occupancyDir,
				verifierBarrierDir: barrierDir,
				holdVerifier: "a",
				barrierTimeoutMs: 15_000,
			});
			const brief2 = writeInputFile(proj.base, "wt-brief-2.json", {
				tag: "wt-2",
				rejectA: false,
				rejectB: true,
				eventsLog: proj.eventsLog,
				occupancyDir,
			});

			const flow1 = spawnCli(
				["workflow", "run", "mock-research", "--flow", "wt-flow-1", "--input", `brief=${brief1}`, "--cwd", proj.repoDir, "--format", "json"],
				{ cwd: proj.repoDir, env: proj.env },
			);

			// Wait until flow 1 genuinely holds the capacity-one verifier slot.
			await waitForCondition(
				"wt-flow-1 enters verifier barrier and retains capacity 1",
				async () => {
					if (!fs.existsSync(path.join(barrierDir, "wt-flow-1-a.entered"))) return false;
					const st = await getStatusJson(proj, "wt-flow-1", proj.repoDir);
					return st.retainedCapacity.count === 1 && st.openAttempts.some((a) => a.nodeKey === "verify_a" && typeof a.pid === "number");
				},
				{ timeoutMs: 12_000, diagnostics: () => `stderr=${flow1.getStderr()}\nevents=${JSON.stringify(readJsonLines(proj.eventsLog))}` },
			);

			// Now launch competing flow 2 from linked worktree 2.
			const flow2 = spawnCli(
				["workflow", "run", "mock-research", "--flow", "wt-flow-2", "--input", `brief=${brief2}`, "--cwd", wt2Dir, "--format", "json"],
				{ cwd: wt2Dir, env: proj.env },
			);

			// Require the same unleased intent across separate CLI inspections, not
			// just the transient record every attempt writes before acquisition.
			let waitingId: string | undefined;
			let waitingSamples = 0;
			await waitForCondition(
				"wt-flow-2 finishes smoke_a and waits on verifier slot with intent persisted",
				async () => {
					const events = readJsonLines(proj.eventsLog);
					const smoke2Done = events.some((e) => e.flowId === "wt-flow-2" && e.stage === "smoke" && e.branch === "a");
					if (!smoke2Done) return false;
					const verify2Entered = events.some((e) => e.flowId === "wt-flow-2" && e.stage === "verify_enter");
					assert.equal(verify2Entered, false, "wt-flow-2 MUST NOT enter verifier while wt-flow-1 holds slot");
					const st2 = await getStatusJson(proj, "wt-flow-2", wt2Dir);
					const pending = st2.openAttempts.find((a) => a.nodeKey === "verify_a");
					if (!pending && !waitingId) return false;
					assert.ok(pending);
					waitingId ??= pending.attemptId;
					assert.equal(pending.attemptId, waitingId);
					assert.equal(pending.status, "pending");
					assert.equal(pending.resourceLeaseId, undefined);
					assert.equal(pending.pid, undefined);
					assert.equal(st2.retainedCapacity.count, 0);
					assert.equal(st2.ownership.state, "live");
					return ++waitingSamples >= 3;
				},
				{ timeoutMs: 12_000, diagnostics: () => `flow2.stderr=${flow2.getStderr()}\nevents=${JSON.stringify(readJsonLines(proj.eventsLog))}` },
			);

			// Double-check BEFORE releasing flow 1: flow 1 still holds slot 1, flow 2 still waiting, zero violations.
			const st1Before = await getStatusJson(proj, "wt-flow-1", proj.repoDir);
			assert.equal(st1Before.retainedCapacity.count, 1);
			assert.equal(fs.existsSync(path.join(occupancyDir, "violations.jsonl")), false);

			// Release flow 1 only after contention is proven.
			assert.equal(readJsonLines(proj.eventsLog).some((e) => e.flowId === "wt-flow-2" && e.stage === "verify_enter"), false);
			fs.writeFileSync(releasePath, "release\n", "utf8");

			const [res1, res2] = await Promise.all([flow1.done, flow2.done]);
			assert.equal(res1.signal, null);
			assert.equal(res2.signal, null);
			assert.equal(res1.code, EXIT_OK, `flow1 failed: stdout=${res1.stdout} stderr=${res1.stderr}`);
			assert.equal(res2.code, EXIT_OK, `flow2 failed: stdout=${res2.stdout} stderr=${res2.stderr}`);

			// Validate durable event ordering and exclusive occupancy counters.
			const events = readJsonLines(proj.eventsLog);
			const f1Exit = events.findIndex((e) => e.flowId === "wt-flow-1" && e.stage === "verify_exit");
			const f2Enter = events.findIndex((e) => e.flowId === "wt-flow-2" && e.stage === "verify_enter");
			assert.ok(f1Exit >= 0 && f2Enter >= 0 && f1Exit < f2Enter, `expected wt-flow-1 exit before wt-flow-2 enter: ${JSON.stringify(events)}`);

			const samples = readJsonLines(path.join(occupancyDir, "samples.jsonl"));
			assert.ok(samples.length >= 4, `expected enter+exit samples for both flows, got ${samples.length}`);
			const maxActive = Math.max(...samples.map((s) => Number(s.liveCount)));
			assert.equal(maxActive, 1, `max concurrent verifier occupancy must be 1, got ${maxActive}`);
			assert.equal(fs.existsSync(path.join(occupancyDir, "violations.jsonl")), false);
			const liveDir = path.join(occupancyDir, "live");
			assert.deepEqual(fs.existsSync(liveDir) ? fs.readdirSync(liveDir) : [], []);

			// Validate actual report bytes from both flows match cleanly.
			const r1 = readVerifiedReport(JSON.parse(res1.stdout) as RunJson);
			const r2 = readVerifiedReport(JSON.parse(res2.stdout) as RunJson);
			assert.equal(r1.sha256, r2.sha256);
		} finally {
			// Unblock the separately grouped verifier even if an assertion failed.
			if (fs.existsSync(barrierDir) && !fs.existsSync(releasePath)) fs.writeFileSync(releasePath, "cleanup\n");
			try {
				git(proj.repoDir, proj.homeDir, ["worktree", "remove", "--force", wt2Dir]);
			} catch {
				// best effort
			}
		}
	});
});

// --- 4. Approval, drift, graph, output guards, and artifact tamper ----------

describe("E5-09 mock project: authorization, drift, graph, output, and tamper guards", () => {
	it("refuses unapproved, tracked-only, tampered receipt, dirty input, and script/prompt/nested-spec drift before invocation", async () => {
		const proj = createMockProject("drift");
		const briefPath = writeInputFile(proj.base, "brief.json", { tag: "drift-check", eventsLog: proj.eventsLog });

		// 1. Unapproved run refused before invocation.
		const unapp = await runCli(
			["workflow", "run", "mock-research", "--input", `brief=${briefPath}`, "--cwd", proj.repoDir, "--format", "json"],
			{ cwd: proj.repoDir, env: proj.env },
		);
		assert.equal(unapp.code, EXIT_REFUSED, `expected exit 7 for unapproved, got ${unapp.code}: ${unapp.stdout}`);
		assert.equal((JSON.parse(unapp.stdout) as { code: string }).code, "SPEC_UNAPPROVED");
		assert.equal(readJsonLines(proj.eventsLog).length, 0);

		// 2. Real PTY approval, then remove outside-repo receipt so ONLY tracked spec approvals remain.
		await approveViaPty(proj, "mock-research");
		await approveViaPty(proj, "mock-repeat");
		const receiptFiles = findFilesByName(proj.stateDir, (p) => p.includes("receipts") && p.endsWith(".json"));
		assert.ok(receiptFiles.length >= 1, `expected private receipt file under ${proj.stateDir}`);
		for (const rf of receiptFiles) {
			fs.rmSync(rf);
		}
		const trackedOnly = await runCli(
			["workflow", "run", "mock-research", "--input", `brief=${briefPath}`, "--cwd", proj.repoDir, "--format", "json"],
			{ cwd: proj.repoDir, env: proj.env },
		);
		assert.equal(trackedOnly.code, EXIT_REFUSED, "tracked approval alone without private receipt must be refused");
		assert.equal((JSON.parse(trackedOnly.stdout) as { code: string }).code, "MISSING_RECEIPT");
		assert.equal(readJsonLines(proj.eventsLog).length, 0);

		// 3. Tampered receipt refused before invocation.
		await approveViaPty(proj, "mock-research");
		const receiptsAfter = findFilesByName(proj.stateDir, (p) => p.includes("receipts") && p.endsWith(".json"));
		assert.ok(receiptsAfter.length >= 1);
		const researchReceipt = receiptsAfter.find((p) => p.includes("mock-research")) ?? receiptsAfter[0]!;
		fs.writeFileSync(researchReceipt, JSON.stringify({ forged: true }), { mode: 0o600 });
		const tamperedRcpt = await runCli(
			["workflow", "run", "mock-research", "--input", `brief=${briefPath}`, "--cwd", proj.repoDir, "--format", "json"],
			{ cwd: proj.repoDir, env: proj.env },
		);
		assert.equal(tamperedRcpt.code, EXIT_REFUSED, "tampered receipt must be refused");
		assert.equal((JSON.parse(tamperedRcpt.stdout) as { code: string }).code, "MALFORMED_RECEIPT");
		assert.equal(readJsonLines(proj.eventsLog).length, 0);

		// Re-approve clean baseline before testing drift mutations.
		await approveViaPty(proj, "mock-research");
		await approveViaPty(proj, "mock-repeat");

		// 4. Dirty referenced file refused before invocation.
		const smokeAbs = path.join(proj.repoDir, "scripts", "smoke.mjs");
		const smokeOrig = fs.readFileSync(smokeAbs, "utf8");
		fs.writeFileSync(smokeAbs, `${smokeOrig}\n// uncommitted drift\n`, "utf8");
		const dirtyRes = await runCli(
			["workflow", "run", "mock-research", "--input", `brief=${briefPath}`, "--cwd", proj.repoDir, "--format", "json"],
			{ cwd: proj.repoDir, env: proj.env },
		);
		assert.equal(dirtyRes.code, EXIT_REFUSED, `expected exit 7 for dirty input, got ${dirtyRes.code}: ${dirtyRes.stdout}`);
		assert.equal((JSON.parse(dirtyRes.stdout) as { code: string }).code, "DIRTY_INPUT");
		assert.equal(readJsonLines(proj.eventsLog).length, 0);
		fs.writeFileSync(smokeAbs, smokeOrig, "utf8");

		// Commit pinning alone would also reject an unrelated edit. Check the
		// changed file's own digest against Git's checked-out bytes as well.
		const assertFileDrift = async (before: PreviewJson, relPath: string) => {
			const after = await previewJson(proj, before.workflowId);
			const digest = (p: PreviewJson) => p.files.find((f) => f.relPath === relPath)?.sha256;
			assert.ok(digest(before), `missing approved file ${relPath}`);
			assert.equal(digest(after), sha256Hex(fs.readFileSync(path.join(proj.repoDir, relPath))));
			assert.notEqual(digest(after), digest(before));
			assert.notEqual(after.bundleSha256, before.bundleSha256);
		};

		// 5. Committed script drift refused before invocation.
		const beforeScript = await previewJson(proj, "mock-research");
		commitFiles(
			proj.repoDir,
			proj.homeDir,
			{ "scripts/verify.mjs": `${fs.readFileSync(path.join(proj.repoDir, "scripts", "verify.mjs"), "utf8")}\n// script drift\n` },
			"script drift",
		);
		const scriptDrift = await runCli(
			["workflow", "run", "mock-research", "--input", `brief=${briefPath}`, "--cwd", proj.repoDir, "--format", "json"],
			{ cwd: proj.repoDir, env: proj.env },
		);
		assert.equal(scriptDrift.code, EXIT_REFUSED);
		assert.equal(JSON.parse(scriptDrift.stdout).code, "COMMIT_MISMATCH");
		await assertFileDrift(beforeScript, "scripts/verify.mjs");
		assert.equal(readJsonLines(proj.eventsLog).length, 0);

		// Re-approve, then test prompt drift.
		await approveViaPty(proj, "mock-research");
		const beforePrompt = await previewJson(proj, "mock-research");
		commitFiles(
			proj.repoDir,
			proj.homeDir,
			{ "prompts/propose.md": "Drifted prompt content.\n" },
			"prompt drift",
		);
		const promptDrift = await runCli(
			["workflow", "run", "mock-research", "--input", `brief=${briefPath}`, "--cwd", proj.repoDir, "--format", "json"],
			{ cwd: proj.repoDir, env: proj.env },
		);
		assert.equal(promptDrift.code, EXIT_REFUSED);
		assert.equal(JSON.parse(promptDrift.stdout).code, "COMMIT_MISMATCH");
		await assertFileDrift(beforePrompt, "prompts/propose.md");
		assert.equal(readJsonLines(proj.eventsLog).length, 0);

		// Re-approve repeat, then test nested-spec drift.
		await approveViaPty(proj, "mock-repeat");
		const beforeNested = await previewJson(proj, "mock-repeat");
		const seedPath = writeInputFile(proj.base, "seed.json", { iteration: 0, stopAtIteration: 2, eventsLog: proj.eventsLog });
		const sgAbs = path.join(proj.repoDir, ".factory", "subgraphs", "refine-step.json");
		const sgObj = JSON.parse(fs.readFileSync(sgAbs, "utf8")) as { label: string };
		sgObj.label = "Drifted Nested Subgraph Label";
		commitFiles(proj.repoDir, proj.homeDir, { ".factory/subgraphs/refine-step.json": `${JSON.stringify(sgObj, null, 2)}\n` }, "nested spec drift");
		const nestedDrift = await runCli(
			["workflow", "run", "mock-repeat", "--input", `seed=${seedPath}`, "--cwd", proj.repoDir, "--format", "json"],
			{ cwd: proj.repoDir, env: proj.env },
		);
		assert.equal(nestedDrift.code, EXIT_REFUSED);
		assert.equal(JSON.parse(nestedDrift.stdout).code, "SPEC_UNAPPROVED");
		await assertFileDrift(beforeNested, ".factory/subgraphs/refine-step.json");
		assert.equal(readJsonLines(proj.eventsLog).length, 0);
	});

	it("rejects invalid cyclic graphs, traversal/symlink/oversized outputs, and detects artifact tampering without replay", async () => {
		const proj = createMockProject("guards");

		// 1. Invalid cyclic graph rejected on preview and run.
		const cyclicSpec = {
			version: 1,
			id: "mock-cycle",
			label: "Invalid Cycle",
			isolation: "read_research",
			inputs: {},
			outputs: {},
			artifacts: { "x-v": { maxBytes: 1024, format: "json" } },
			adapters: {
				noop: {
					id: "noop",
					kind: "command",
					script: "scripts/smoke.mjs",
					inputs: { v: "x-v" },
					outputs: { v: "x-v" },
					timeoutMs: 5000,
					maxOutputBytes: 1024,
				},
			},
			nodes: [
				{ id: "n1", kind: "gate", via: "cmd", adapter: "noop", inputs: { v: "x-v" }, outputs: { v: "x-v" } },
				{ id: "n2", kind: "gate", via: "cmd", adapter: "noop", inputs: { v: "x-v" }, outputs: { v: "x-v" } },
			],
			edges: [["n1.v", "n2.v"], ["n2.v", "n1.v"]],
		};
		commitFiles(
			proj.repoDir,
			proj.homeDir,
			{ ".factory/workflows/mock-cycle.json": `${JSON.stringify(cyclicSpec, null, 2)}\n` },
			"add cyclic workflow",
		);
		const cycPrev = await runCli(["workflow", "preview", "mock-cycle", "--cwd", proj.repoDir, "--format", "json"], {
			cwd: proj.repoDir,
			env: proj.env,
		});
		assert.equal(cycPrev.code, EXIT_REFUSED, `expected exit 7 for cycle preview, got ${cycPrev.code}: ${cycPrev.stdout}`);
		assert.equal((JSON.parse(cycPrev.stdout) as { code: string }).code, "GRAPH_CYCLE");
		const cycRun = await runCli(["workflow", "run", "mock-cycle", "--cwd", proj.repoDir, "--format", "json"], {
			cwd: proj.repoDir,
			env: proj.env,
		});
		assert.equal(cycRun.code, EXIT_REFUSED, `expected exit 7 for cycle run, got ${cycRun.code}: ${cycRun.stdout}`);
		assert.equal((JSON.parse(cycRun.stdout) as { code: string }).code, "GRAPH_CYCLE");
		assert.equal(readJsonLines(proj.eventsLog).length, 0);

		// 2. Output guards: positive control first, then traversal (against a REAL
		// existing outside file), symlink (to the same real file), and oversized.
		await approveViaPty(proj, "mock-output-guards");
		const outsideTarget = path.join(proj.base, "secret-target.txt");
		fs.writeFileSync(outsideTarget, "SECRET\n", "utf8");

		// Positive control: prove mock-output-guards completes and publishes 'artifact'.
		const okModePath = writeInputFile(proj.base, "out-ok.json", { kind: "ok" });
		const okRes = await runCli(
			[
				"workflow",
				"run",
				"mock-output-guards",
				"--flow",
				"out-ok",
				"--input",
				`mode=${okModePath}`,
				"--cwd",
				proj.repoDir,
				"--format",
				"json",
			],
			{ cwd: proj.repoDir, env: proj.env },
		);
		assert.equal(okRes.code, EXIT_OK, `out-ok control failed: stdout=${okRes.stdout} stderr=${okRes.stderr}`);
		const okJson = JSON.parse(okRes.stdout) as RunJson;
		assert.equal(okJson.status, "completed");
		const okEntry = okJson.outputs.find((o) => o.port === "artifact");
		assert.ok(okEntry, `out-ok control must publish 'artifact': ${JSON.stringify(okJson.outputs)}`);
		const okBytes = fs.readFileSync(path.join(okJson.artifactsDir, okEntry.path));
		assert.equal(okBytes.toString("utf8"), "ok\n");
		assert.equal(sha256Hex(okBytes), okEntry.sha256);

		// Negative probes: each must fail for its SPECIFIC guard reason (never missing_output or graph_invalid).
		const outputProbes = [
			{
				flowId: "out-traversal",
				payload: { kind: "traversal", target: outsideTarget },
				expectedRe: /path_escape|escapes attemptDir|is unsafe/i,
			},
			{
				flowId: "out-symlink",
				payload: { kind: "symlink", target: outsideTarget },
				expectedRe: /escapes attemptDir|symlink/i,
			},
			{
				flowId: "out-symlink-internal",
				payload: { kind: "symlink_internal" },
				expectedRe: /symlink/i,
			},
			{
				flowId: "out-oversized",
				payload: { kind: "oversized", sizeBytes: 1024 },
				expectedRe: /size_exceeded|exceeds/i,
			},
		];
		for (const probe of outputProbes) {
			const modePath = writeInputFile(proj.base, `${probe.flowId}.json`, probe.payload);
			const res = await runCli(
				[
					"workflow",
					"run",
					"mock-output-guards",
					"--flow",
					probe.flowId,
					"--input",
					`mode=${modePath}`,
					"--cwd",
					proj.repoDir,
					"--format",
					"json",
				],
				{ cwd: proj.repoDir, env: proj.env },
			);
			assert.notEqual(res.code, EXIT_OK, `${probe.flowId} must be rejected`);
			const parsed = JSON.parse(res.stdout) as RunJson;
			assert.notEqual(parsed.status, "completed", `${probe.flowId} must not complete`);
			assert.equal(parsed.outputs.length, 0, `${probe.flowId} must not publish rejected output`);
			const diag = JSON.stringify({ error: parsed.error, issues: parsed.issues });
			assert.doesNotMatch(diag, /missing_output|graph_invalid|unsafe_limit/i, `${probe.flowId} failed for wrong reason: ${diag}`);
			assert.match(diag, probe.expectedRe, `${probe.flowId} did not report expected guard error: ${diag}`);
			// Ensure outsideTarget bytes were never leaked into any published artifact directory.
			const publishedFiles = findFilesByName(path.join(parsed.artifactsDir, "published"), () => true);
			assert.deepEqual(publishedFiles, [], `${probe.flowId} must not publish any file into published/`);
		}
		assert.equal(fs.readFileSync(outsideTarget, "utf8"), "SECRET\n", "outside target must remain untouched");

		// 3. Artifact tampering detection without replay or silent overwrite.
		await approveViaPty(proj, "mock-research");
		const briefPath = writeInputFile(proj.base, "tamper-brief.json", {
			tag: "tamper",
			rejectA: true,
			rejectB: true,
			eventsLog: proj.eventsLog,
		});
		const cleanRes = await runCli(
			["workflow", "run", "mock-research", "--flow", "tamper-flow", "--input", `brief=${briefPath}`, "--cwd", proj.repoDir, "--format", "json"],
			{ cwd: proj.repoDir, env: proj.env },
		);
		assert.equal(cleanRes.code, EXIT_OK, cleanRes.stderr);
		const cleanJson = JSON.parse(cleanRes.stdout) as RunJson;
		const reportFile = path.join(cleanJson.artifactsDir, cleanJson.outputs.find((o) => o.port === "report")!.path);
		fs.writeFileSync(reportFile, "{\"tampered\":true}\n", "utf8");

		const st = await getStatusJson(proj, "tamper-flow");
		assert.equal(st.recordedStatus, "completed");
		assert.equal(st.effectiveStatus, "completed_corrupt");
		assert.equal(st.artifacts.state, "failed");

		const eventsBefore = readJsonLines(proj.eventsLog).length;
		const resumed = await runCli(["workflow", "resume", "tamper-flow", "--cwd", proj.repoDir, "--format", "json"], {
			cwd: proj.repoDir,
			env: proj.env,
		});
		assert.equal(resumed.code, 1, "resume on tampered artifact must fail verification");
		const failed = JSON.parse(resumed.stdout) as RunJson;
		assert.equal(failed.status, "failed");
		assert.match(failed.error ?? "", /^hash_mismatch: node 'report' output 'report':/);
		assert.equal(readJsonLines(proj.eventsLog).length, eventsBefore, "tamper must not trigger replay");
		assert.equal(fs.readFileSync(reportFile, "utf8"), "{\"tampered\":true}\n", "tampered artifact must not be silently overwritten");
	});
});

// --- 5. Cancel with real managed child --------------------------------------

describe("E5-09 mock project: cancel with real managed child", () => {
	it("cancels an active flow and tears down the real managed verifier child", async () => {
		const proj = createMockProject("cancel");
		await approveViaPty(proj, "mock-research");

		const barrierDir = path.join(proj.base, "cancel-barrier");
		const briefPath = writeInputFile(proj.base, "cancel-brief.json", {
			tag: "cancel-me",
			rejectA: false,
			rejectB: true,
			eventsLog: proj.eventsLog,
			verifierBarrierDir: barrierDir,
			holdVerifier: "a",
			barrierTimeoutMs: 20_000,
		});

		const run = spawnCli(
			["workflow", "run", "mock-research", "--flow", "cancel-flow", "--input", `brief=${briefPath}`, "--cwd", proj.repoDir, "--format", "json"],
			{ cwd: proj.repoDir, env: proj.env },
		);

		const pidFile = path.join(barrierDir, "cancel-flow-a.pid");
		await waitForCondition("cancel-flow verifier PID recorded and live", () => {
			if (!fs.existsSync(pidFile)) return false;
			const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
			return Number.isInteger(pid) && pid > 0 && isPidAlive(pid);
		}, { timeoutMs: 12_000 });

		const childPid = Number(fs.readFileSync(pidFile, "utf8").trim());
		trackedPids.add(childPid);

		const cancelRes = await runCli(
			["workflow", "cancel", "cancel-flow", "--reason", "operator_cancelled", "--cwd", proj.repoDir, "--format", "json"],
			{ cwd: proj.repoDir, env: proj.env },
		);
		assert.equal(cancelRes.code, EXIT_OK, `cancel failed: ${cancelRes.stdout} ${cancelRes.stderr}`);
		assert.equal((JSON.parse(cancelRes.stdout) as { cancelled: boolean }).cancelled, true);

		const runExit = await run.done;
		assert.equal(runExit.code, EXIT_NEEDS_YOU, `interrupted verifier requires reconciliation: ${runExit.stdout} ${runExit.stderr}`);

		await waitForCondition(
			`managed verifier child ${childPid} terminated`,
			() => !isPidAlive(childPid),
			{ timeoutMs: 5_000 },
		);
		trackedPids.delete(childPid);

		const st = await getStatusJson(proj, "cancel-flow");
		assert.equal(st.teardown.requested, true);
		// Terminating an in-flight adapter records abort_uncertain and quarantines
		// the slot lease until explicit human reconciliation rather than silently
		// dropping the slot (verify child liveness is confirmed exited).
		assert.equal(st.effectiveStatus, "needs_you");
		assert.equal(st.retainedCapacity.count, 1, "in-flight abort_uncertain must quarantine retained verifier slot");
		assert.equal(st.retainedCapacity.leases[0]?.liveness, "exited");
		assert.equal(st.retainedCapacity.leases[0]?.uncertain, true);
		assert.equal(st.processIdentity.liveCount, 0);
		assert.ok(st.uncertainAttempts.some((a) => a.nodeKey === "verify_a" && a.pid === childPid));
	});
});

// --- 6. Real SIGKILL crash recovery, quarantine, PTY reconcile, safe restart -

describe("E5-09 mock project: real SIGKILL crash recovery and PTY reconciliation", () => {
	it("preserves orphan + retained capacity across SIGKILL, refuses live reconciliation, reconciles after proven exit, and restarts with exact counts", async () => {
		const proj = createMockProject("sigkill");
		await approveViaPty(proj, "mock-research");

		// Capture clean reference report hash for rejectA:false, rejectB:true.
		const refBrief = writeInputFile(proj.base, "ref-brief.json", {
			tag: "crash-proof",
			rejectA: false,
			rejectB: true,
		});
		const refRes = await runCli(
			["workflow", "run", "mock-research", "--flow", "ref-flow", "--input", `brief=${refBrief}`, "--cwd", proj.repoDir, "--format", "json"],
			{ cwd: proj.repoDir, env: proj.env },
		);
		assert.equal(refRes.code, EXIT_OK, refRes.stderr);
		const refReport = readVerifiedReport(JSON.parse(refRes.stdout) as RunJson);

		const barrierDir = path.join(proj.base, "crash-barrier");
		const occupancyDir = path.join(proj.base, "crash-occupancy");
		const briefPath = writeInputFile(proj.base, "crash-brief.json", {
			tag: "crash-proof",
			rejectA: false,
			rejectB: true,
			eventsLog: proj.eventsLog,
			occupancyDir,
			verifierBarrierDir: barrierDir,
			holdVerifier: "a",
			holdVerifierOnce: true,
			barrierTimeoutMs: 25_000,
		});

		const sub = await startUnderSubreaper(
			["workflow", "run", "mock-research", "--flow", "crash-flow", "--input", `brief=${briefPath}`, "--cwd", proj.repoDir, "--format", "json"],
			{ cwd: proj.repoDir, env: proj.env },
		);
		let activeOrphanPid = 0;
		try {
			const pidFile = path.join(barrierDir, "crash-flow-a.pid");
			let orphanPid = 0;
			let verifyAttemptId = "";

			// Wait until upstreams completed AND verify_a child PID is persisted in checkpoint + retains slot.
			await waitForCondition(
				"crash-flow upstreams completed and verify_a PID persisted with retained slot",
				async () => {
					const events = readJsonLines(proj.eventsLog);
					const upstreamsOk =
						events.some((e) => e.stage === "propose_released" && e.branch === "a") &&
						events.some((e) => e.stage === "propose_released" && e.branch === "b") &&
						events.some((e) => e.flowId === "crash-flow" && e.stage === "smoke" && e.branch === "a") &&
						events.some((e) => e.flowId === "crash-flow" && e.stage === "smoke" && e.branch === "b");
					if (!upstreamsOk || !fs.existsSync(pidFile)) return false;
					const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
					if (!Number.isInteger(pid) || pid <= 0 || !isPidAlive(pid)) return false;
					const st = await getStatusJson(proj, "crash-flow");
					const att = st.openAttempts.find((a) => a.nodeKey === "verify_a" && a.pid === pid);
					if (!att || st.retainedCapacity.count !== 1) return false;
					orphanPid = pid;
					activeOrphanPid = pid;
					verifyAttemptId = att.attemptId;
					return true;
				},
				{ timeoutMs: 12_000, diagnostics: () => `events=${JSON.stringify(readJsonLines(proj.eventsLog))}` },
			);
			trackedPids.add(orphanPid);

			// Real SIGKILL of the actual CLI manager process!
			const killed = await sub.killManager();
			assert.equal(killed.managerExit, -9, `expected manager SIGKILL exit -9, got ${killed.managerExit}`);

			// Orphan verifier child MUST still be alive!
			assert.equal(isPidAlive(orphanPid), true, `orphan verify_a PID ${orphanPid} must survive manager SIGKILL`);

			// Status reflects dead manager, retained capacity 1, and alive orphan child
			// (entries include both the attempt and lease views of the same alive PID).
			const stAfterKill = await getStatusJson(proj, "crash-flow");
			assert.equal(stAfterKill.ownership.state, "orphaned");
			assert.equal(stAfterKill.retainedCapacity.count, 1);
			assert.equal(stAfterKill.processIdentity.liveCount, 2, `expected attempt+lease alive entries, got ${JSON.stringify(stAfterKill.processIdentity)}`);
			assert.equal(stAfterKill.processIdentity.exitedCount, 0);
			assert.equal(stAfterKill.processIdentity.unknownCount, 0);
			const aliveEntries = stAfterKill.processIdentity.entries.filter((e) => e.liveness === "alive");
			assert.equal(aliveEntries.length, 2);
			assert.ok(aliveEntries.every((e) => e.pid === orphanPid), `unexpected alive PIDs: ${JSON.stringify(aliveEntries)}`);
			assert.equal(stAfterKill.retainedCapacity.leases[0]?.childPid, orphanPid);
			assert.equal(stAfterKill.retainedCapacity.leases[0]?.liveness, "alive");

			// Remove original brief to also confirm input-less recovery.
			fs.rmSync(briefPath);

			// Fresh-process resume with NO inputs returns needs_you (exit 3) with zero duplicate work.
			const eventsBeforeResume1 = readJsonLines(proj.eventsLog).length;
			const resume1 = await runCli(["workflow", "resume", "crash-flow", "--cwd", proj.repoDir, "--format", "json"], {
				cwd: proj.repoDir,
				env: proj.env,
			});
			assert.equal(resume1.code, EXIT_NEEDS_YOU, `expected exit 3 needs_you, got ${resume1.code}: ${resume1.stdout} ${resume1.stderr}`);
			assert.equal(readJsonLines(proj.eventsLog).length, eventsBeforeResume1, "resume while orphan live must run zero new work");

			// Explicit PTY reconciliation while orphan is STILL LIVE must be refused (CHILD_STILL_ALIVE).
			const liveRec = await runCliInPty(
				[
					"workflow",
					"reconcile",
					"crash-flow",
					"--node",
					"verify_a",
					"--attempt",
					verifyAttemptId,
					"--action",
					"mark_failed_safe_to_retry",
					"--note",
					"attempt while still alive",
					"--cwd",
					proj.repoDir,
				],
				{
					cwd: proj.repoDir,
					env: proj.env,
					waitFor: "confirm> ",
					send: `crash-flow/verify_a/${verifyAttemptId}:mark_failed_safe_to_retry\n`,
				},
			);
			assert.equal(liveRec.code, EXIT_REFUSED, `expected exit 7 for live child reconcile:\n${liveRec.ptyOutput}`);
			assert.match(liveRec.ptyOutput, /CHILD_STILL_ALIVE/);
			assert.equal((await getStatusJson(proj, "crash-flow")).retainedCapacity.count, 1);

			// Terminate orphan child and reap cleanly through the subreaper so exit is proven.
			const stopped = await sub.stopAndReapChild(orphanPid);
			assert.equal(stopped.reaped, true, "the subreaper must collect the actual orphan");
			assert.ok(readJsonLines(proj.eventsLog).some((e) =>
				e.stage === "verify_exit" && e.pid === orphanPid && e.reason === "SIGTERM"
			), "orphan must still handle SIGTERM after reconciliation was refused, not just be a zombie");
			await waitForCondition("orphan verify_a fully exited", () => !isPidAlive(orphanPid), { timeoutMs: 3_000 });
			trackedPids.delete(orphanPid);
			activeOrphanPid = 0;

			// Explicit PTY human reconciliation after proven exit succeeds with NO auto-replay.
			const eventsBeforeRec = readJsonLines(proj.eventsLog).length;
			const recOk = await runCliInPty(
				[
					"workflow",
					"reconcile",
					"crash-flow",
					"--node",
					"verify_a",
					"--attempt",
					verifyAttemptId,
					"--action",
					"mark_failed_safe_to_retry",
					"--note",
					"verified orphan exited",
					"--cwd",
					proj.repoDir,
					"--format",
					"json",
				],
				{
					cwd: proj.repoDir,
					env: proj.env,
					waitFor: "confirm> ",
					send: `crash-flow/verify_a/${verifyAttemptId}:mark_failed_safe_to_retry\n`,
					separateStdout: true,
				},
			);
			assert.equal(recOk.code, EXIT_OK, `reconcile PTY failed:\npty=${recOk.ptyOutput}\nstdout=${recOk.stdout}`);
			const recJson = JSON.parse(recOk.stdout) as { ok: boolean; flowStatus: string; attemptStatus: string };
			assert.equal(recJson.ok, true);
			assert.equal(recJson.attemptStatus, "reconciled");
			assert.equal(recJson.flowStatus, "paused");
			assert.equal(readJsonLines(proj.eventsLog).length, eventsBeforeRec, "reconcile must never auto-replay");

			// Safe fresh-process resume with NO inputs completes without repeating any completed stage.
			const resume2 = await runCli(["workflow", "resume", "crash-flow", "--cwd", proj.repoDir, "--format", "json"], {
				cwd: proj.repoDir,
				env: proj.env,
			});
			assert.equal(resume2.code, EXIT_OK, `post-reconcile resume failed: stdout=${resume2.stdout} stderr=${resume2.stderr}`);
			const finalJson = JSON.parse(resume2.stdout) as RunJson;
			assert.equal(finalJson.status, "completed");

			// Verify exact invocation counts: authorized retry of verify_a only (2), zero replays of upstreams.
			const events = readJsonLines(proj.eventsLog);
			assert.equal(events.filter((e) => e.stage === "propose_released" && e.branch === "a").length, 1);
			assert.equal(events.filter((e) => e.stage === "propose_released" && e.branch === "b").length, 1);
			assert.equal(events.filter((e) => e.flowId === "crash-flow" && e.stage === "smoke" && e.branch === "a").length, 1);
			assert.equal(events.filter((e) => e.flowId === "crash-flow" && e.stage === "smoke" && e.branch === "b").length, 1);
			assert.equal(events.filter((e) => e.flowId === "crash-flow" && e.stage === "verify_enter" && e.branch === "a").length, 2);
			assert.equal(events.filter((e) => e.flowId === "crash-flow" && e.stage === "verify_enter" && e.branch === "b").length, 0);

			// Final report matches clean equivalent reference run byte-for-byte.
			const finalReport = readVerifiedReport(finalJson);
			assert.equal(finalReport.sha256, refReport.sha256);
			assert.equal(Buffer.compare(finalReport.bytes, refReport.bytes), 0);

			// No concurrency violations occurred during crash + retry.
			assert.equal(fs.existsSync(path.join(occupancyDir, "violations.jsonl")), false);
		} finally {
			if (activeOrphanPid > 0) {
				try {
					await sub.stopAndReapChild(activeOrphanPid);
				} catch {
					// fallback handled by after()
				}
				trackedPids.delete(activeOrphanPid);
			}
			await sub.shutdown();
		}
	});
});
