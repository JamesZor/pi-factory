# Operator Guide: Human-Only Authority & Workflow Recovery

Read this page before approving, running, cancelling, or reconciling a project-local workflow (`read_research`). For the disposable end-to-end fixture commands (`tests/fixtures/e5-mock/`), follow the single canonical walkthrough in [`README.md`](../../README.md#offline-walkthrough-testsfixturese5-mock-modeled-on-createmockproject).

[Integration Index](README.md) · [CLI Contract](cli-contract.md) · [Pi Harness](pi-harness.md) · [Troubleshooting](troubleshooting.md)

---

## Read-Only Agent Diagnostics vs Human-Only Actions

| Safe for Agents (Read-Only) | **Human-Only** (Interactive TTY or Pi UI) |
|---|---|
| `workflow list`, `workflow preview`, `workflow status` | `workflow approve` |
| `inspect [runId]`, `runners status` / `metrics` | `workflow reconcile` (including `keep_blocked`) |
| `board`, `ticket list` / `show`, `decision list` | `decision settle` / `reject` (CLI refuses with exit `7` / `HUMAN_ONLY_SETTLEMENT`) |
| Inspect the proposed UI | `/factory mockup lock <SPEC>` |

`decision propose` is **a write**, not a diagnostic. An agent may record a provisional proposal when requested, but only a human can settle it.

### Hard Prohibitions

- **Never** automate or bypass `workflow approve` or `workflow reconcile`.
- **Never** pass unattended flags (`-y`, `--yes`, `--force`, `--approve`, `--non-interactive`, `--noninteractive`, `--auto-approve`, `--skip-confirm`, `--bypass`, `--digest`).
- **Never** have an agent fill interactive prompts, wrap approval in a PTY/`expect`/`script`, or pipe stdin into `approve`/`reconcile`.
- **Never** create, copy, edit, delete, or truncate approval receipts, `checkpoint.json`, slot files, or lockdirs (`pi-factory-locks`).
- **Never** bypass `PI_FACTORY_DEPTH` recursion guards.

---

## How Human Workflow Approval Works

Approval uses **dual authorization**: tracked spec approvals in the project store (`store.isSpecApproved`) **plus** a private local receipt (`0600` file in a non-group/world-writable directory outside the repo). `approve` records tracked spec approvals and writes the local receipt, but **never runs `git commit` or changes branches**.

### What to enter at the approval prompt

1. **Inspect before approving.** Review the reachable scripts, `args`, prompt files, pinned agent binaries, and local policy shown by `workflow preview` (and inside `workflow approve` before the prompt).
2. **Use plain ASCII in your terminal.** Prefer omitting `--format json` when approving interactively:
   ```bash
   node /path/to/pi-factory/bin/pi-factory.mjs workflow approve mock-research --rev HEAD --cwd "/path/to/repo"
   ```
   *(If you pass `--format json`, the preview and `bundleSha256> ` prompt go to `stderr` while structured JSON goes to `stdout`.)*
3. **Enter ONLY the full 64-hex bundle digest** at the `bundleSha256> ` input prompt:
   - Copy **only** the 64 lowercase hex characters printed after ASCII `bundle:` (JSON field `bundleSha256`).
   - Do **not** include the `bundle:` label, pipes `|`, `wf:`, `policy:`, `rcpt:`, or the banner line `WORKFLOW APPROVED: <workflowId>`.
   - `bundleSha256> ` is the **input prompt**. `WORKFLOW APPROVED: <workflowId>` is the **output banner** printed *after* approval succeeds.
4. **If you see `DIGEST_MISMATCH`:** Neither tracked spec approvals nor local receipts were written. Run `workflow preview` to check current authorization and digest before trying again.

### Trust, Pinning, and Re-Approval

- **Exact commit binding:** Execution snapshots the committed revision outside the checkout; dirty referenced files, symlinks, and submodules are refused.
- **Approval is NOT a sandbox:** It binds *which* committed bytes and pinned executables you approved, but approved code still runs with your OS user's permissions.
- **Receipt reuse vs replacement:** Re-approving an identical valid bundle (same repo, commit, workflow, bundle, policy, unexpired receipt) preserves the existing receipt in both main and linked worktrees. Replacing an existing receipt with a different bundle/policy/commit can prevent earlier runs pinned to the prior receipt from resuming.
- **Re-approval triggers:** HEAD/commit change, workflow or reachable subgraph spec change, script/prompt/file change, local policy/role/binary pin/runtime/limit change, or receipt revocation/expiry.
- **Post-approval drift guards:** `--expect-bundle <sha>` and `--expect-policy <sha>` on `run`/`resume` are optional runtime drift guards — they are **not** consent and never substitute for `workflow approve`.

---

## Workflow Lifecycle Summary (`mock-research` / `mock-repeat`)

Use the disposable [`tests/fixtures/e5-mock/` walkthrough in `README.md`](../../README.md#offline-walkthrough-testsfixturese5-mock-modeled-on-createmockproject) for the exact isolated environment setup (`HOME`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, `PI_FACTORY_WORKFLOW_STATE_DIR`, `PI_FACTORY_WORKFLOW_POLICY_PATH`, mode `0700` dirs, mode `0600` policy):

1. **Initialize & discover:** `init --preset git-hybrid`, then `workflow list` and `workflow preview`.
2. **Human approve:** Inspect inputs and enter the exact 64-hex `bundleSha256` at `bundleSha256> `.
3. **Run:** `workflow run mock-research --flow <flowId> --input brief=<path>` (typed rejections via `rejectExitCodes` differ from unexpected process failures; `mock-repeat` stops on `untilVerdict` pass or `maxIterations` with `not_converged`).
4. **Inspect report & status:** Read the `report` output under `artifactsDir` and verify its SHA-256 matches `entry.sha256`. Run `workflow status <flowId>` — remember `status` is read-only, **not** execution authorization.
5. **Fresh-process resume:** After authorized inputs are copied into `artifactsDir`, `workflow resume <flowId>` can continue in a fresh process even after the original input file is deleted.

---

## Cancellation, PID Uncertainty, and Human Reconciliation

### Cancellation Is a Request, Not Instant Teardown

```bash
node /path/to/pi-factory/bin/pi-factory.mjs workflow cancel "${FLOW_ID:?set the active flow ID}" --reason operator_cancelled --cwd "/path/to/repo"
```

Valid `--reason` values: `operator_cancelled`, `timeout`, `upstream_failure`, `shutdown`. Cancellation sets teardown intent; `teardown.state` reaches `confirmed_stopped` only once ownership, child liveness, attempts, and retained leases clear. Otherwise it stays `unconfirmed` and keeps capacity leases reserved.

### Human-Only Reconciliation

Inspect `workflow status <flowId>` first. An open attempt may still be running. If an uncertain attempt needs a decision, use its exact flow ID, node key and attempt ID. The example records `keep_blocked` without authorizing a retry or releasing capacity. Only choose `mark_failed_safe_to_retry` or `mark_aborted_safe` after verifying the child has exited and the action is safe given any external effects.

```bash
node /path/to/pi-factory/bin/pi-factory.mjs workflow reconcile "${FLOW_ID:?set flow ID}" \
  --node "${NODE_KEY:?set node key}" --attempt "${ATTEMPT_ID:?set attempt ID}" \
  --action keep_blocked \
  --note "Child exit not confirmed; keep this attempt blocked" \
  --cwd "/path/to/repo"
```

At the `confirm> ` prompt, type the exact displayed phrase:

```text
<flowId>/<nodeKey>/<attemptId>:<action>
```

### Liveness Refusals & Unleased Attempts

- **`child_still_alive`:** Refused while the recorded PID/PGID may still be running. Confirm the process has stopped before retrying reconciliation.
- **`child_liveness_unknown` (missing-PID quarantine):** If dispatch could have started without a recorded child PID, the attempt stays quarantined **with no supported override** and may remain blocked indefinitely. This also applies to **unleased** adapters (such as proposers without a resource slot): neither retry nor abort clears that attempt. Use `keep_blocked` to record your decision without releasing capacity.
- **No fresh-flow blanket retry:** Do **not** start a new `--flow` ID simply to bypass a blocked or uncertain flow. A fresh flow repeats upstream work and can duplicate side effects. Only consider starting a new flow after independently verifying prior work has stopped and repetition is safe; it does not clear the original flow or release reserved slots.
- **No automatic retries:** Failed or uncertain attempts never auto-retry.
