# Troubleshooting

Terse **symptom / code → meaning → safe next action** reference for CLI, planning, approval, workflow trust/drift, and recovery.

[Integration Index](README.md) · [CLI Contract](cli-contract.md) · [Pi Harness](pi-harness.md) · [Operator Guide](operator-guide.md)

> **Raw vs normalized workflow codes:** `mapWorkflowErrorToCliError` in [`cli/cmd-workflow.ts`](../../extensions/pi-factory/cli/cmd-workflow.ts) uppercases `WorkflowManagerError.code` in `CliErrorEnvelope.code` (e.g. raw `bundle_drift` → normalized `BUNDLE_DRIFT`). Inside `workflow preview` (`authorization.code`), `workflow status` (`artifacts.issues`, `teardown.unconfirmedReasons`), and `workflow run`/`resume` (`issues[].code`), codes stay raw lowercase `snake_case`.

---

## 1. CLI & Transport

| Symptom / Code | Exit | Meaning | Safe Next Action |
|---|---:|---|---|
| `GIT_REQUIRED` | `7` | Command requires a Git repository (`build`, `review`, `lanes`, `prune`, `init`, `workflow`). | Pass `--cwd` pointing inside a valid Git repo (or use `council`/`inspect`/`runners`). |
| `SPEC_FLAG_CONFLICT` | `2` | `--spec` was mixed with inline run flags. | Put all run fields inside the `--spec` JSON or drop `--spec`. |
| `UNSAFE_OUT_PATH` | `7` | `--out` preflight rejected an existing symlink, directory, non-regular file, or invalid parent. | Choose a regular file path under an existing directory; no command side effects ran. |
| `INVALID_OUT_PATH` | `2` | `--out` path is empty or contains NUL bytes. | Pass a valid non-empty file path. |
| `OUT_WRITE_FAILED` (stderr) | `1` (or original non-0/signal) | Command completed, stdout emitted output, but writing `--out` failed afterward. | Capture `stdout` already returned; fix the output path. **Do not blindly replay** the command. |
| `RECURSION_GUARD` | `7` | `PI_FACTORY_DEPTH >= 1` (or invalid non-integer value). | Stop. Do not unset or zero `PI_FACTORY_DEPTH` inside a worker lane. |
| `RUN_NOT_FOUND` | `6` | Missing `runId` or no recorded runs for `--cwd`. | Check `--cwd` and verify a real `runId` was returned before calling `inspect`. |
| `FILE_NOT_FOUND` | `6` | Referenced `--task-file`, `--spec`, or input file does not exist. | Fix the path and retry. |
| `INTERNAL_ERROR` / `WORKFLOW_ERROR` | `1` | Unexpected runtime error not mapped to a specific code. | Inspect `stderr` / `message` and `workflow status` or `inspect` before retrying. |
| Helper `transportError`: `spawn_error` / `timeout` / `output_limit` | `null` | Subprocess failed to start, exceeded `timeoutMs`, or exceeded `maxBytes`. | Check executable path, logs, and current state; do not auto-retry. |
| Helper `signal` (without a timeout or output limit) | `null` | A signal ended the subprocess before it returned an exit code. | Check state before deciding whether to retry. |
| Helper `parseError`: `empty_stdout` / `invalid_json` / `non_object_json` | any | `stdout` was empty, unparseable JSON, or not a JSON object. | Log truncated `stdout`, `stderr`, and `exitCode`; confirm `--format json` was passed. |
| `SIGINT` / `SIGTERM` | `130` / `143` | Process interrupted; `run`/`resume` requests cancellation. | Check `inspect` or `workflow status <flowId>` for partial state/teardown. |

---

## 2. Planning & Runners

| Symptom / Code | Exit | Meaning | Safe Next Action |
|---|---:|---|---|
| `PLAN_CHANGED` (no `runId`) | `3` | Live seat plan or `planHash` differed from `--expect-plan` before starting. | Re-run `--preview` (note: can probe runners), re-align with human, then re-run with updated `--expect-plan`. |
| Settled `needs_you` (has `runId`) | `3` | Run started and stopped for triage (`max_repairs`, `check_failed`, etc.). | Call `inspect <runId>` to read findings/worktree state; escalate scope drift or architectural issues. |
| `preview.blocked` (preview) or `code: "SEAT_PLAN_BLOCKED"` (launch) | `4` | The planner could not seat the requested run. No run started. | Read `preview.blocked` or `message`, check `runners status`, then preview again after resolving the block. |
| `needsYouReason: "quota_paused"` | `4` | An existing run paused on quota. | Inspect its `runId` and preserved state; wait for the cooldown rather than launching a duplicate. |
| `REPO_LEASE_BUSY` / `REPO_LEASE_LOST` | `5` | Another process holds the repository lease, or ownership was lost. | Check for active work before continuing; never delete the lease by hand. |
| `STORE_BUSY` / `REVISION_CONFLICT` | `5` | The tracker is locked or the supplied revision is stale. | Wait for the writer, then reload the record and review changes before retrying. |
| `authStatus: "unknown"` / quota `"unknown"` | `0` | Readiness or exhaustion could not be confirmed; planner fails open. | Treat as **unknown**, not healthy; run `runners status --refresh` or verify CLI auth directly. |
| `authStatus: "not_ready"` / `"invalid"` | `0` / `4` | Runner auth failed or expired. | Re-authenticate that runner or select a different ready family. |

---

## 3. Human Approval & Authority

| Symptom / Code | Exit | Meaning | Safe Next Action |
|---|---:|---|---|
| Pasted `WORKFLOW APPROVED: <id>` at prompt | `7` (`DIGEST_MISMATCH`) | That banner is confirmation **output**, not the input digest. | Enter **only** the 64-hex string after `bundle:` (JSON `bundleSha256`) at `bundleSha256> `. |
| `DIGEST_MISMATCH` | `7` | Entered text did not match preview `bundleSha256`. | Nothing was written (no spec approvals, no receipt). Check `workflow preview` and re-try manually. |
| `NON_INTERACTIVE` | `7` | `approve` or `reconcile` called without a real interactive TTY or Pi UI. | Have a human run the command directly in an interactive terminal or Pi. |
| `UNATTENDED_APPROVAL_FORBIDDEN` | `7` | Forbidden unattended flag passed (`-y`, `--yes`, `--force`, `--approve`, `--digest`, etc.). | Remove the flag; approval and reconciliation are strictly interactive. |
| `APPROVAL_CANCELLED` | `7` | Human cancelled at `bundleSha256> `. | Nothing was written. Re-run `workflow approve` when ready. |
| `APPROVAL_DRIFT` | `7` | Commit, bundle, policy, config, or competing receipt changed during prompt. | Nothing was written. Re-run `workflow preview` and inspect the updated bundle before re-approving. |
| `FACTORY_NOT_INITIALIZED` | `6` | `.factory/config.json` missing during `workflow approve`. | Run `init --preset <preset>` before approving workflows. |
| `HUMAN_ONLY_SETTLEMENT` / `HUMAN_ONLY` | `7` | Agent/CLI attempted `decision settle` or `reject`. | Only propose via `decision propose`; human settles in Pi UI. |

---

## 4. Workflow Trust & Drift (Raw → Normalized)

| Raw Code → Normalized CLI Code | Exit | Meaning | Safe Next Action |
|---|---:|---|---|
| `missing_receipt` → `MISSING_RECEIPT` | `7` | No private local receipt for this repo/workflow. | Human runs `workflow preview`, inspects inputs, and runs `workflow approve`. |
| `malformed_receipt` → `MALFORMED_RECEIPT` | `7` | Receipt JSON is corrupt or failed schema/timestamp check. | Do not edit receipts by hand. Human inspects and re-approves. |
| `spec_unapproved` → `SPEC_UNAPPROVED` | `7` | Tracked spec approval missing in project store (even if receipt exists). | Human runs `workflow approve` in this checkout to record tracked spec approvals. |
| `repo_mismatch` / `workflow_mismatch` / `commit_mismatch` → uppercased | `7` | Receipt does not match current repo, workflow ID, or exact commit SHA. | Verify `--rev` / checkout; re-approve only if the new commit is intended. |
| `bundle_drift` / `bundle_tampered` → `BUNDLE_DRIFT` / `BUNDLE_TAMPERED` | `7` | Workflow/subgraph/file bytes or `--expect-bundle` drifted, or snapshot integrity failed. | Re-run `workflow preview`, inspect diff, and have a human re-approve if intended. |
| `policy_drift` → `POLICY_DRIFT` | `7` | Local policy, roles, binary pins, limits, or `--expect-policy` changed. | Inspect policy diff; re-approve only if the policy change is intended. |
| `expired` → `EXPIRED` | `7` | Local receipt expired. | Human re-reviews and re-approves the bundle. |
| `dirty_input` → `DIRTY_INPUT` | `7` | Referenced workflow/script/prompt file has uncommitted edits. | Commit or revert referenced files; live working-tree edits are never executed. |
| `unsafe_path` / `symlink` / `submodule` / `shadowing` → uppercased | `7` | Disallowed path, traversal, symlink, submodule, or bad directory/file permissions (e.g. receipt not `0600`). | Fix the path or restore owner-only permissions (`0600` receipt / non-group-writable dir). |
| `role_unconfigured` / `missing_binary_pin` / `binary_unpinned` / `binary_unsafe` → uppercased | `7` | Agent role missing, binary path unpinned, or unsafe executable permissions/location. | Configure and pin the external binary outside the repo in local policy, then re-approve. |
| `runtime_forbidden` / `runtime_extension_forbidden` → uppercased | `7` | Policy disallows the runtime or script extension. | Update local policy explicitly if intended and re-approve. |
| `checkpoint_mismatch` → `CHECKPOINT_MISMATCH` | `7` | Resume arguments do not match recorded flow checkpoint binding. | Check `workflow status <flowId>` for the bound commit/bundle/policy. |

---

## 5. Uncertain Recovery & Concurrency

| Symptom / Raw → Normalized Code | Exit | Meaning | Safe Next Action |
|---|---:|---|---|
| `flow_busy` / `flow_exists` → `FLOW_BUSY` / `FLOW_EXISTS` | `5` | Another process owns the flow lock, or `--flow` ID already exists. | Inspect `workflow status <flowId>`. Wait for the owner; never switch IDs just to retry, as this can duplicate work. |
| `flow_not_found` / `unknown_attempt` → `FLOW_NOT_FOUND` / `UNKNOWN_ATTEMPT` | `6` | Unknown flow ID or attempt ID. | Run `workflow status` to list real IDs. |
| `identity_mismatch` / `invalid_reconciliation` → uppercased | `7` | Attempt does not belong to `(flowId, nodeKey)` or is already terminal. | Copy exact IDs from `workflow status <flowId>`. |
| `CONFIRMATION_MISMATCH` / `RECONCILE_CANCELLED` / `RECONCILE_DRIFT` | `7` | Human mistyped/cancelled `confirm> `, or attempt/lease changed during prompt. | No state changed. Re-check `workflow status <flowId>` and re-run `reconcile`. |
| `child_still_alive` → `CHILD_STILL_ALIVE` | `7` | Recorded child PID/PGID may still be running. | Wait or stop the confirmed process outside `pi-factory`; never force-release. |
| `child_liveness_unknown` → `CHILD_LIVENESS_UNKNOWN` | `7` | Dispatch may have occurred with **missing PID** (also affects unleased adapters). | Quarantined with **no supported override**; use `keep_blocked` and verify independently before considering a new flow. |
| `lease_still_active` / `lease_uncertain` → uppercased | `7` | Retained resource slot lease is still live or uncertain. | Inspect `retainedCapacity` in `workflow status <flowId>`; do not delete slot files. |
| `teardown.state: "unconfirmed"` | `0` (on `status`) | Cancellation requested, but ownership/child/leases have not cleared. | Keep monitoring `workflow status <flowId>`; resolve live or unknown attempts explicitly. |
| `effectiveStatus: "completed_unverified"` / `"completed_corrupt"` | `0` (on `status`) | Outputs or snapshot integrity could not be verified (group-writable snapshot roots can trigger this). | Treat outputs as unverified; check `artifacts.issues` and directory permissions. |
| Signal before first checkpoint with explicit `--flow` | `130`/`143` | Cancellation request can linger for that explicit `--flow` ID if launch was refused. | If no work started, use a fresh `--flow` ID or let the CLI generate one. |
| `not_converged` (typed verdict) | `0` (`status: "completed"`) | Bounded repeat loop hit `maxIterations` without reaching `untilVerdict`. | Inspect loop outputs; adjust hypothesis/inputs rather than raising limits blindly. |
