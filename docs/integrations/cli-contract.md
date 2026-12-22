# CLI Subprocess Contract

Use this contract when driving `pi-factory` from an external agent harness or script. There is no SDK, MCP server, or REST API; the stable integration surface is `node /path/to/pi-factory/bin/pi-factory.mjs` invoked directly via argv array with `shell: false`.

[Integration Index](README.md) · [Pi Harness](pi-harness.md) · [Operator Guide](operator-guide.md) · [Troubleshooting](troubleshooting.md)

---

## Key Rules for External Harnesses

- **Always use argv arrays and `shell: false`.** Never build shell command strings (user tasks and paths can contain spaces or metacharacters).
- **Pass `--cwd <dir>` explicitly and separately from the absolute `binPath`.** Never rely on inheriting the `pi-factory` checkout as your target repo.
- **Preserve `PI_FACTORY_DEPTH`.** Pass the caller's environment through without deleting, zeroing, or resetting `PI_FACTORY_DEPTH`.
- **Bound timeout and output buffers.** Kill hung or runaway subprocesses cleanly; never retry automatically after a timeout, signal, or transport error.
- **Parse JSON on non-zero exits too.** With `--format json`, error envelopes (`CliErrorEnvelope`) are written to **`stdout`**, not `stderr` (`runCli` in [`cli/main.ts`](../../extensions/pi-factory/cli/main.ts)). Diagnostic live progress and interactive human prompts go to `stderr`.
- **Do not assume every success JSON object has `ok: true`.** Read-only views such as `inspect`, `workflow list`, `workflow preview`, and `workflow status` omit a top-level `ok` field. Check `transportError`, `parseError`, and `exitCode` first, then inspect `data.ok === false` and view-specific fields.
- **Read success ≠ underlying run success.** `inspect` and `workflow status` exit `0` whenever the read itself succeeds — always inspect `status`, `effectiveStatus`, and `artifacts.state`.
- **Keep read-only automation separate from spending and approval.** Never wrap `approve`, `reconcile`, or live execution into an auto-retrying helper.

---

## Defensive Read-Only Helper (`.mjs`, Node Stdlib Only)

Save this snippet as `pi-factory-readonly.mjs`. Choose the trusted CLI path and environment in your harness, not from model output. It allows only read-only discovery and inspection actions, rejects mutating or spending actions before spawning, refuses option-like IDs, preserves `PI_FACTORY_DEPTH`, bounds runtime and buffers, separates `stdout` and `stderr`, safely parses JSON even on non-zero exit codes, and never retries.

```js
import { spawn } from "node:child_process";
import path from "node:path";

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 1024 * 1024;

function assertSafeValue(name, value) {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    throw new Error(`${name} must be a non-empty string`);
  }
  if (value.startsWith("-")) {
    throw new Error(`${name} must not start with '-'`);
  }
  return value;
}

function assertAbsolutePath(name, value) {
  if (typeof value !== "string" || !path.isAbsolute(value) || value.includes("\0")) {
    throw new Error(`${name} must be an absolute path`);
  }
  return path.resolve(value);
}

function buildReadOnlyCall(action, opts) {
  if (action === "help") {
    return { argv: ["--help"], expectJson: false };
  }
  if (action === "help-workflow") {
    return { argv: ["help", "workflow"], expectJson: false };
  }

  const cwd = assertAbsolutePath("cwd", opts.cwd);
  if (cwd === assertAbsolutePath("binPath", opts.binPath)) {
    throw new Error("cwd must be distinct from binPath");
  }

  switch (action) {
    case "workflow-list": {
      const argv = ["workflow", "list", "--cwd", cwd, "--format", "json"];
      if (opts.rev !== undefined) argv.push("--rev", assertSafeValue("rev", opts.rev));
      return { argv, expectJson: true };
    }
    case "workflow-preview": {
      const workflowId = assertSafeValue("workflowId", opts.workflowId);
      const argv = ["workflow", "preview", workflowId, "--cwd", cwd, "--format", "json"];
      if (opts.rev !== undefined) argv.push("--rev", assertSafeValue("rev", opts.rev));
      return { argv, expectJson: true };
    }
    case "workflow-status": {
      const argv = ["workflow", "status"];
      if (opts.flowId !== undefined) argv.push(assertSafeValue("flowId", opts.flowId));
      argv.push("--cwd", cwd, "--format", "json");
      return { argv, expectJson: true };
    }
    case "inspect": {
      const argv = ["inspect"];
      if (opts.runId !== undefined) argv.push(assertSafeValue("runId", opts.runId));
      argv.push("--cwd", cwd, "--format", "json");
      return { argv, expectJson: true };
    }
    default:
      throw new Error(`Unsupported read-only action: ${String(action)}`);
  }
}

function parseJsonObject(stdout) {
  const trimmed = stdout.trim();
  if (!trimmed) return { data: null, parseError: "empty_stdout" };
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { data: null, parseError: "invalid_json" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { data: null, parseError: "non_object_json" };
  }
  return { data: parsed, parseError: null };
}

export async function runReadOnlyCli(opts) {
  const binPath = assertAbsolutePath("binPath", opts?.binPath);
  const { argv, expectJson } = buildReadOnlyCall(opts?.action, opts);
  const timeoutMs = Number.isFinite(opts?.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
  const maxBytes = Number.isFinite(opts?.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : DEFAULT_MAX_BYTES;
  // Preserve PI_FACTORY_DEPTH (never strip, delete, or reset it).
  const env = { ...(opts.env ?? process.env) };
  if (process.env.PI_FACTORY_DEPTH !== undefined) {
    env.PI_FACTORY_DEPTH = process.env.PI_FACTORY_DEPTH;
  }

  return await new Promise((resolve) => {
    const stdoutChunks = [];
    const stderrChunks = [];
    let totalBytes = 0;
    let settled = false;
    let transportError = null;
    let spawnMessage;

    const finish = (exitCode, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (signal !== null || transportError !== null || !expectJson) {
        resolve({
          exitCode,
          signal,
          transportError,
          parseError: null,
          data: null,
          stdout,
          stderr,
          ...(spawnMessage ? { error: spawnMessage } : {}),
        });
        return;
      }
      const { data, parseError } = parseJsonObject(stdout);
      resolve({
        exitCode,
        signal,
        transportError: null,
        parseError,
        data,
        stdout,
        stderr,
      });
    };

    const child = spawn(process.execPath, [binPath, ...argv], {
      cwd: path.dirname(binPath), // Trusted launch directory; --cwd selects the project.
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });

    const timer = setTimeout(() => {
      transportError = "timeout";
      child.kill("SIGKILL");
      finish(null, "SIGKILL");
    }, timeoutMs);

    const onChunk = (target) => (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        transportError = "output_limit";
        child.kill("SIGKILL");
        finish(null, "SIGKILL");
        return;
      }
      target.push(chunk);
    };

    child.stdout.on("data", onChunk(stdoutChunks));
    child.stderr.on("data", onChunk(stderrChunks));

    child.once("error", (err) => {
      transportError = "spawn_error";
      spawnMessage = err instanceof Error ? err.message : String(err);
      finish(null, null);
    });

    child.once("close", (code, signal) => {
      finish(code, signal);
    });
  });
}
```

### Call the helper

Save this alongside the helper as `list.mjs`. Run `node list.mjs /absolute/path/to/pi-factory/bin/pi-factory.mjs "/absolute/path/to/target repo"`.

```js
import { runReadOnlyCli } from "./pi-factory-readonly.mjs";
const [binPath, cwd] = process.argv.slice(2);
const res = await runReadOnlyCli({ binPath, cwd, action: "workflow-list" });
if (res.transportError || res.signal || res.parseError || res.exitCode !== 0 || !Array.isArray(res.data?.workflows)) {
  console.error(res.transportError || res.signal || res.parseError || res.data?.code || "unexpected response");
  process.exitCode = res.exitCode || 1;
} else {
  console.log(res.data.workflows.map(workflow => workflow.id));
}
```

### Handling Helper Results

1. **Transport failure or signal:** Check `res.transportError` (`"spawn_error"`, `"timeout"`, or `"output_limit"`) and `res.signal` before parsing. Do **not** blindly re-run; inspect logs/state and surface the error.
2. **Parse failure (`res.parseError !== null`):** `"empty_stdout"`, `"invalid_json"`, or `"non_object_json"`. Log truncated `stdout`/`stderr` and `exitCode`.
3. **CLI error envelope (`res.exitCode !== 0`):** Check `res.data?.ok === false`, `res.data?.code`, and `res.data?.message`.
4. **Read-only success (`res.exitCode === 0`):** Inspect view-specific fields (`workflows`, `flows`, `effectiveStatus`, `artifacts.state`, `status`).

---

## Exit Codes (`EXIT_CODE` in [`cli/types.ts`](../../extensions/pi-factory/cli/types.ts))

| Code | Constant | Meaning |
|---:|---|---|
| `0` | `OK` | Command succeeded (`inspect` and `workflow status` exit `0` on read success, regardless of underlying run status) |
| `1` | `ERROR` | Unexpected internal/runtime error, failed flow, or post-completion `--out` write failure |
| `2` | `USAGE` | Invalid flags, positional task text, malformed `--spec`, or `--spec` + inline flag conflict |
| `3` | `NEEDS_YOU` | Triage required (`PLAN_CHANGED` before a `runId` exists, or settled `needs_you` with a `runId`) |
| `4` | `QUOTA_BLOCKED` | Blocked plan (`preview.blocked` or `SEAT_PLAN_BLOCKED`) or runtime `needsYouReason: "quota_paused"` |
| `5` | `BUSY` | Repository lease, tracker revision or flow conflict; see [specific error codes](troubleshooting.md) |
| `6` | `NOT_FOUND` | Missing `runId`, `flowId`, `workflowId`, ticket, file, or uninitialized `.factory/` |
| `7` | `REFUSED` | Recursion guard (`PI_FACTORY_DEPTH >= 1`), non-Git directory, unsafe `--out` symlink, human-only op, workflow auth/drift/liveness refusal |
| `130` | `SIGINT` | Interrupted by `SIGINT` (requests cancellation on `run`/`resume`) |
| `143` | `SIGTERM` | Interrupted by `SIGTERM` (requests cancellation on `run`/`resume`) |

---

## Result Variants & Top-Level `ok` Field

Defined in [`cli/types.ts`](../../extensions/pi-factory/cli/types.ts) and emitted by [`cli/main.ts`](../../extensions/pi-factory/cli/main.ts), [`cli/cmd-workflow.ts`](../../extensions/pi-factory/cli/cmd-workflow.ts), and [`cli/cmd-run.ts`](../../extensions/pi-factory/cli/cmd-run.ts):

| Command (`--format json`) | Top-level `ok`? | Key Fields |
|---|---|---|
| Any error (`CliErrorEnvelope`) | **Yes (`false`)** | `exitCode`, `code`, `message`, optional `detail` |
| `inspect [runId]` (`InspectResult`) | **No** | `version`, `repoRoot`, `runId`, `runDir`, `mode`, `status`, `phase`, `openFindings`, `seats` |
| `workflow list` (`WorkflowListView`) | **No** | `repoRoot`, `repoId`, `rev`, `commitSha?`, `storeInitialized`, `workflows`, `flows` |
| `workflow preview` (`WorkflowPreviewView`) | **No** (`authorization.ok` is nested) | `commitSha`, `bundleSha256`, `policySha256`, `authorization`, `graph`, `files`, `adapters`, `effectiveLimits` |
| `workflow status <flowId>` (`WorkflowStatusView`) | **No** | `flowId`, `recordedStatus`, `effectiveStatus`, `ownership`, `teardown`, `artifacts`, `retainedCapacity`, `processIdentity`, `openAttempts`, `uncertainAttempts` |
| `workflow status` (all flows) | **No** | `repoId`, `repoRoot`, `flows` |
| `workflow run` / `resume` (`WorkflowRunView`) | **Yes** | `exitCode`, `flowId`, `status`, `commitSha`, `bundleSha256`, `policySha256`, `receiptDigest`, `issues`, `outputs`, `artifactsDir`, `checkpointPath` |
| `council` / `review` / `build` / `lanes` (`CliRunOutput`) | **Yes** | `exitCode`, `mode`, `planHash`, optional `preview`, `runId`, `runDir`, `status`, `needsYouReason`, `openFindings`, `lanes` |
| `runners` / `prune` / tracker commands | **Yes** | Action-specific payload |

### `--out <path>` Semantics

- **Preflight before execution (`preflightOutPath`):** Existing symlinks, directories, non-regular files, or non-directory parent paths are refused with exit `7` (`UNSAFE_OUT_PATH`) before running side effects.
- **Late write failure (`emitFinalOutput`):** If writing `--out` fails *after* the command already completed, `stdout` still receives the completed output, `stderr` receives `OUT_WRITE_FAILED`, signal exits (`130`/`143`) and non-zero exits are preserved, and an otherwise `0` exit becomes `1`. **Do not blindly replay** the command after `OUT_WRITE_FAILED` — capture `stdout` first.

---

## Opt-In Orchestration Lifecycle

Orchestration commands (`council`, `review`, `build`, `lanes`) spend tokens and must **not** be placed in the read-only helper above. Always use the two-step plan-lock flow (`executeRunCommand` in [`cli/cmd-run.ts`](../../extensions/pi-factory/cli/cmd-run.ts)):

```bash
# 1. Preview seat plan and planHash (creates zero run directories).
#    Note: --preview can probe live runners via registry.probeAll(), so it is NOT strictly offline.
node /path/to/pi-factory/bin/pi-factory.mjs build --preview \
  --task "<verbatim task>" \
  --owns "src/" \
  --check "./scripts/check.sh" \
  --cwd "/path/to/target repo" \
  --format json

# 2. Pause for independent human alignment on seats, owns, check command, and planHash.

# 3. Execute with UNCHANGED arguments plus --expect-plan <64-hex-planHash>.
node /path/to/pi-factory/bin/pi-factory.mjs build \
  --task "<verbatim task>" \
  --owns "src/" \
  --check "./scripts/check.sh" \
  --expect-plan "<64-hex-planHash>" \
  --cwd "/path/to/target repo" \
  --format json
```

- **`PLAN_CHANGED` (exit `3`, no `runId`):** Thrown *before* a run starts if the live seat plan or `planHash` differs from `--expect-plan`. Do not call `inspect <runId>`; re-run `--preview` and re-align with the human.
- **Settled `needs_you` (exit `3`, has `runId`):** A real run ran and stopped for triage (e.g. `max_repairs`, `check_failed`). Only call `inspect <runId>` when the JSON output included a real `runId`.
- **No automatic approval:** Never chain `--preview` straight into execution or approval without human review.
