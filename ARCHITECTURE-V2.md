# `pi-factory` V2 Architecture — Durable Graph Kernel, Ticket Swimlanes, Controlled Memory & Non-Blocking `tmux` HITL

> **Status:** Design Complete (`Q1–Q14` Grill + `v2.html` Visual Lock + 4-Seat Cross-Family Council `20261213-130444-4a8947`)  
> **Locked V2 TUI Spec:** `V1:box-swimlanes | V2:split-accordion | V3:inline-container | V4:flow-tabs | V5:ready-card | V6:dual-wizard | V7:tri-ledger`  
> **V1 Baseline Preserved:** `D1:box-dag | D2:topbar | D3:urgency | D4:split | D5:hybrid | D6:sticky | G1:spacer` (`Alt+W`, `Alt+Shift+W`)

---

## 1. Design Thesis & Zero-Ceremony V1 Preservation

`pi-factory` V1 proved headless/worktree leaf orchestration (`review_only`, `build_review`, `council`, `parallel_lanes` — `196/196` tests). V2 adds a **thin, durable project workflow, ticket-DAG, and controlled-memory kernel (`extensions/pi-factory/v2/`)** *above* V1 without rewriting V1:

1. **Zero-Ceremony Gate:** When `.factory/config.json` (and configured `trackercheck` root) is absent, **zero V2 startup work runs** (`0` lines above editor, `0` locks, `0` files created); V1’s 4 modes work unchanged as stateless ad-hoc leaf runs.
2. **Everything Is Nodes & Sub-Graphs:** V1’s 4 modes are registered as built-in `agent` node implementations inside V2’s graph kernel. V2 **does not** reuse `parallel_lanes`’s fail-fast batch scheduler for tickets (which cancels siblings on `NEEDS_YOU`); instead, V2’s `ticket_loop` schedules per-ticket sub-graphs independently so a paused `tmux` HITL ticket never blocks disjoint siblings.
3. **Zero External Runtime Dependencies:** Uses Node `v26.10.0` standard library only (including built-in `node:sqlite` `DatabaseSync` for `sqlite-git`), explicit `.ts` imports, and zero TypeScript constructor parameter properties.

---

## 2. Minimalist Graph Model (What We Keep vs Delete from n8n)

Per the 4-seat Council synthesis (`Proposal A` #1 [14 Borda pts] + `Proposal B` #2 [12 pts] + Minimalist Challenger `Proposal C` [8 pts]), we delete n8n’s expression engine, cyclic edges, webhooks, and untyped payload passing, collapsing all workflows into **4 closed node kinds** over **6 typed Artifact Handles**:

```ts
export type ArtifactKind =
  | "SpecRef"
  | "TicketBatch"
  | "WorktreeRef"
  | "VerdictRef"
  | "DecisionRef"
  | "MemoryPatch";

export interface ArtifactHandle {
  kind: ArtifactKind;
  id: string;
  /** Path under flow runtime/artifacts dir (never inline >2 KiB transcripts). */
  path?: string;
  sha256: string;
}

export type FlowIsolation = "read_research" | "branch_build";

export type NodeSpec =
  | {
      id: string;
      kind: "agent";
      impl: "review_only" | "build_review" | "council" | "parallel_lanes" | "tmux_ticket" | "recon" | "ticketizer";
      readOnly?: boolean;
      config?: Record<string, unknown>;
    }
  | {
      id: string;
      kind: "gate";
      via: "cmd" | "route" | "human" | "mockup";
      config?: Record<string, unknown>;
    }
  | {
      id: string;
      kind: "loop";
      /** `over: "once"` invokes a reusable Sub-Graph macro as a single collapsible node! */
      over: "once" | "tickets";
      mode?: "sequential" | "disjoint_parallel" | "sprint_filter";
      sprint?: string;
      subgraph: string;
    }
  | {
      id: string;
      kind: "memory";
      op: "read" | "write";
      tier: "state" | "finding" | "decision";
    };

export interface SubGraphSpec {
  version: 1;
  id: string;
  label: string;
  inputs: Record<string, ArtifactKind>;
  outputs: Record<string, ArtifactKind>;
  nodes: NodeSpec[];
  /** `[fromNode.port, toNode.port]` — strictly acyclic (Kahn-validated). */
  edges: Array<[string, string]>;
}

export interface WorkflowSpec extends SubGraphSpec {
  isolation: FlowIsolation;
  /** Defaults to non-checked-out `factory/<flowSlug>` for `branch_build`. */
  targetBranch?: string;
}
```

### Static Graph Validator Rules (Fail-Closed Before Execution)
- Valid node/port references, matching `ArtifactKind` across every edge, **strictly acyclic** (Kahn’s algorithm; bounded iteration lives only inside `loop` and V1’s `build_review` repair loop), and no recursive `subgraph` chains.
- `read_research` flows reject any non-`readOnly` `agent` node and cannot publish git branch commits.
- Agent-authored or modified specs under `.factory/workflows/` or `.factory/subgraphs/` require a human preview approval binding `sha256(canonicalJson(spec))` (`US-7`).

---

## 3. Non-Blocking `tmux` HITL, Lazy Rebase & Multi-Flow Concurrency (`Q9` + `Q13`)

### 3.1 Dedicated Integration Branch + Explicit `/factory land` (Clash 1 Resolution)
- By default, a `branch_build` flow publishes verified ticket commits to a **factory-managed, non-checked-out branch ref** `refs/heads/factory/<flowSlug>` (initialized from `HEAD`).
- **Why:** (1) Self-hosting V2 inside `pi-factory` never hot-modifies loaded extension files mid-sprint; (2) James’s live checkout and `.git/index` are never disturbed or drift-blocked while working.
- `/factory land [flowId]` fast-forwards / integrates `refs/heads/factory/<flowSlug>` into the checked-out target branch via V1’s CAS `applyDeltaSync` when requested (with optional `--live-target` opt-in for direct checked-out apply).

### 3.2 Lazy Rebase Outside Live `tmux` Worktrees (`E1-04` advances `H0 → H1` while `E1-03` is paused in `%14`)
1. **Never Touch `%14`’s Worktree:** `E1-03` stays on `H0` with its uncommitted files, index, and live interactive Pi chat undisturbed. `/factory board` badges `E1-03` with `base moved (+1 commit)`.
2. **Isolated Candidate Replay at Handoff:** When `E1-03` emits `handoff`, the Manager snapshots `E1-03`’s tree `S` (against `H0`), verifies `H0` is an ancestor of current target tip `H1`, verifies `E1-03`’s delta `H0 → S` stays inside `E1-03.owns` and has **zero path or blob/tree prefix overlap** with `H0..H1`, checks source blob/mode equality against `H1`, and writes candidate commit `C` (sole parent `H1`) in a private throwaway index/staging worktree.
3. **Re-Verification Policy on Moved Base (Clash 2 Resolution):**
   - **Always** run the mechanical `checkCommand` against candidate `C` (verifying `HEAD` and tree stability post-check).
   - Run a **1-round cross-family integration review** (`H1..C` + upstream `H0..H1` summary) whenever `H0..H1` touched any non-`.factory/**` path *or* when `checkCommand` is undefined; skip LLM re-review only when `H0..H1` touched exclusively `.factory/**` metadata and `checkCommand` exited `0`.
4. **Crash-Idempotent CAS Publish:** Persist a publish intent `{ ticketKey, expectedOld: H1, candidate: C }`, acquire short `publish.lock`, run `git update-ref -m "pi-factory: <key>" refs/heads/factory/<flowSlug> C H1` (bounded retry if tip moved to `H2` while re-verifying), and mark `<key>` `done`. On crash recovery, if `C` is already an ancestor of `targetRef`, finalize store status idempotently.

### 3.3 `TmuxTicketRunner` Structured Sidecar IPC (Zero Screen-Scraping, Zero `send-keys`)
- **Tmux Naming Trap Avoided:** Never use `:` or `.` in tmux names (`tmux` parses `:` as `session:window` and `.` as `window.pane`). Spawn ticket panes as windows inside `pf-<repoSlug>` (or window `pf-<flowSlug>` in the current tmux session) via an executable `0700` `<ticketRuntimeDir>/run.sh` launcher (`remain-on-exit on`).
- **Untrusted Single-Writer Worker Hook (`extensions/pi-factory/v2/worker-hook.ts`):**
  - Loaded into the worker `pi` via `-e`. Exposes `factory_report({ kind: "checkpoint" | "needs_you" | "handoff", summary })` and hooks `turn_end`, `input` (human typed in pane → auto-clears `needs_you` back to `working`), and a `10s` heartbeat.
  - Appends bounded `≤4 KiB` lines `{ v: 1, flowId, ticketKey, attemptId, nonce, seq, kind, payload }` to `outbox.jsonl`; receives Manager steers from `inbox.jsonl` via `pi.sendUserMessage`.
  - **Workers hold zero locks, never write `.factory/` or git refs, and cannot forge verdicts** — `handoff` is strictly a request for the Manager to snapshot, gate, and cross-family review.

### 3.4 Short-Lived Multi-Process Locks (`<git-common-dir>/pi-factory-locks/`)
- Avoids both single-DB SQLite write-lock deadlocks and `fs.flock`’s absence in Node `v26.10.0`: uses POSIX `mkdirSync` lockdirs (`store.lock`, `publish.lock`, `flow-<flowId>.lock`) under `<git-common-dir>/pi-factory-locks/` with `owner.json` (`{ pid, host, createdAt, token }`).
- **Never held across LLM calls, test runs, or HITL waits** (`<2s` critical sections only). Stale lock reclamation occurs **only** when `host === os.hostname()` and `process.kill(pid, 0)` throws `ESRCH` (never blind TTL-stealing across host suspend/sleep).

---

## 4. `ProjectStore`, Ticket Schema (`Q12`), 3 Presets (`Q6`) & 3-Tier Memory (`Q10`)

### 4.1 Ticket Record (`parentKey` Containment vs `blockedBy` Execution DAG)
- **Fields:** `key` (`E1`, `E1-01`, `E1-01a`, `T-01`), `name` (kebab slug), `title`, `kind` (`"epic" | "feature" | "bug" | "research" | "chore"`), `status` (`"draft" | "ready" | "in_progress" | "needs_you" | "review" | "done"`), `parentKey?: string`, `blockedBy: string[]` (inverse `blocks` derived live; cycle-checked on write), `sprint?: string` (`undefined` = backlog), `owns: string[]`, `subgraph?: string`.
- **Containment Rule:** Any ticket with ≥1 child acts strictly as a **rollup container** (`owns` unused for code claims; progresses automatically with children). A leaf ticket is **eligible/ready** iff `status === "ready"` and all `blockedBy` (including ancestor `blockedBy`) are `done`.

### 4.2 Three Built-in Storage Presets
1. **`git-hybrid` *(Default)*:**
   - `.factory/config.json`, `.factory/ops.jsonl` (single-line append-only JSONL op-log with Lamport `(lc, opId)` fold + fail-closed per-ticket conflict quarantine; safe under `.gitattributes` `merge=union`, whereas multi-line Markdown **never** uses `merge=union`), `.factory/tickets/<key>-<creation-slug>.md` (human brief), `.factory/checkpoints/<flowId>.json`, and generated human-readable `.factory/memory/{STATE,DECISIONS,FINDINGS}.md`.
   - Gitignored `.factory/runtime/` holds `ready-card.json` (`<10ms` zero-subprocess startup projection for `V5:ready-card`), flow/ticket IPC files, and scratch worktrees.
2. **`sqlite-git`:**
   - Git-tracked `.factory/export.jsonl` is canonical truth; gitignored `.factory/local.db` (`node:sqlite` `DatabaseSync`) is a disposable local index rebuilt automatically whenever `sha256(export.jsonl)` changes.
3. **`trackercheck`:**
   - Native in-place reader/writer for `# NN: Title` + bold `**Status:**` / `**Blocked by:**` / `**Repo / branch:**` / `**Owns:**` headers (respecting the `4096`-byte brief cap above `## Report` — **never** YAML frontmatter!), tracker-root `decisions.md` & `findings.md`, per-epic `STATE.md`, and `trackercheck check` / `set-status` when installed.

### 4.3 Three-Tier Controlled Memory Validators & Read-Only `mockup_gate` (Clash 3 Resolution)
- **Tier 1 (`state` — `auto`):** Manager-only checkpoint & `STATE.md` projection writes.
- **Tier 2 (`finding` — `evidence-required`):** Requires `{ date, claim, commitSha, verifiedBy: { kind: "cmd" | "test" | "file_line", ref } }` (verifying `file:line` exists at `commitSha` or command exit `0` was observed).
- **Tier 3 (`decision` — `provisional → human-settled`):** Agents can **only** append `provisional` proposals to the inbox; promoting to `settled` (or `superseded-by`) is exclusively a human UI/command action, never an agent tool.
- **`mockup_gate` (`/factory mockup` + `skills/mockup/SKILL.md`):** Reuses CSP-hardened `ui/html-server.ts` (`127.0.0.1`, `Host` rebinding check, 128-bit token URL, **read-only browser preview with `Copy Spec` button and zero browser POST write API**). Human confirms the copied `D/V` spec string in Pi (`mockup_gate` prompt or `/factory mockup lock`), settling an immutable `DecisionRef` bound to `sha256(html)`.

---

## 5. Self-Hosted V2 Ticket DAG (V1 Builds V2 Kernel → V2 Builds the Rest of V2)

All new V2 modules live under `extensions/pi-factory/v2/` (with stub entry points created in `E1-05` so all subsequent Phase-2 tickets have 100% disjoint `Owns:` without touching `index.ts` again until final polish!).

### Phase 1 — Bootstrap Kernel (Built by V1 `build_review` + V1 `parallel_lanes`)

| Key | Name | `blockedBy` | `Owns:` | Built Via |
|---|---|---|---|---|
| **E0-01** | `v2-contracts-and-council-comma-fix` | `none` | `extensions/pi-factory/v2/types.ts`, `extensions/pi-factory/council.ts` *(trailing-comma ballot fix)*, `tests/v2-types.test.ts` | V1 `build_review` |
| **E1-01** | `locks-and-oplog-git-hybrid-store` | `E0-01` | `extensions/pi-factory/v2/locks.ts`, `extensions/pi-factory/v2/store/**`, `tests/v2-store.test.ts` | V1 `parallel_lanes` (Lane 1) |
| **E1-02** | `graph-validator-and-interpreter` | `E0-01` | `extensions/pi-factory/v2/graph/**`, `tests/v2-graph.test.ts` | V1 `parallel_lanes` (Lane 2) |
| **E1-03** | `memory-tiers-and-validators` | `E0-01` | `extensions/pi-factory/v2/memory/**`, `tests/v2-memory.test.ts` | V1 `parallel_lanes` (Lane 3) |
| **E1-04** | `lazy-rebase-and-cas-ref-publisher` | `E0-01` | `extensions/pi-factory/v2/git/**`, `tests/v2-git.test.ts` | V1 `parallel_lanes` (Lane 4) |
| **E1-05** | `bootstrap-flow-manager-and-cutover` | `E1-01..04` | `extensions/pi-factory/v2/flow/**`, `extensions/pi-factory/v2/index.ts`, stub files for `E2..E4`, `extensions/pi-factory/index.ts` *(1 `registerV2` hook)*, `tests/v2-bootstrap.test.ts` | V1 `build_review` |

### Cutover Milestone (`S0`)
Run `/factory init --preset git-hybrid` inside `pi-factory`, import `E2`–`E4` into `.factory/ops.jsonl` targeting non-checked-out `refs/heads/factory/v2-sprint`, `/reload`, and let **V2’s own `ticket_loop` self-host Waves 2–4**:

### Phase 2 — Runtime, Adapters, Mockup Node & V1–V7 TUI (Self-Hosted by V2 `ticket_loop`)

| Key | Name | `blockedBy` | `Owns:` | Wave |
|---|---|---|---|---|
| **E2-01** | `disjoint-parallel-ticket-loop` | `E1-05` | `extensions/pi-factory/v2/nodes/ticket-loop.ts`, `tests/v2-loop.test.ts` | Wave 1 (V2 sequential) |
| **E2-02** | `tmux-runner-and-worker-hook-ipc` | `E2-01` | `extensions/pi-factory/v2/tmux/**`, `extensions/pi-factory/v2/worker-hook.ts`, `tests/v2-tmux.test.ts` | Wave 2 (V2 `disjoint_parallel`) |
| **E2-03** | `presets-sqlite-git-and-trackercheck` | `E2-01` | `extensions/pi-factory/v2/presets/**`, `tests/v2-presets.test.ts` | Wave 2 (V2 `disjoint_parallel`) |
| **E2-04** | `mockup-gate-node-and-skill` | `E2-01` | `extensions/pi-factory/v2/nodes/mockup-gate.ts`, `skills/mockup/**`, `tests/v2-mockup.test.ts` | Wave 2 (V2 `disjoint_parallel`) |
| **E3-01** | `tui-v5-ready-card-and-v7-tri-ledger` | `E2-01` | `extensions/pi-factory/v2/ui/ready-card.ts`, `extensions/pi-factory/v2/ui/ledger.ts`, `tests/v2-ui-memory.test.ts` | Wave 2 (V2 `disjoint_parallel`) |
| **E3-02** | `tui-v1-swimlanes-and-v2-split-board` | `E2-01` | `extensions/pi-factory/v2/ui/swimlanes.ts`, `extensions/pi-factory/v2/ui/board.ts`, `tests/v2-ui-board.test.ts` | Wave 3 (V2 `tmux` + `disjoint_parallel`) |
| **E3-03** | `tui-v3-inline-subgraph-and-v4-flow-tabs` | `E2-02, E3-02` | `extensions/pi-factory/v2/ui/flow-view.ts`, `tests/v2-ui-flow.test.ts` | Wave 4 (V2 `tmux`) |
| **E3-04** | `tui-v6-dual-wizard-and-grill-ticket` | `E2-01` | `extensions/pi-factory/v2/ui/add-ticket.ts`, `prompts/factory-grill-ticket.md`, `tests/v2-ui-intake.test.ts` | Wave 3 (V2 `tmux` + `disjoint_parallel`) |
| **E4-01** | `v2-chaos-acceptance-and-docs-land` | `E2-02..04, E3-01..04` | `extensions/pi-factory/v2/index.ts`, `skills/factory/SKILL.md`, `tests/v2-acceptance.test.ts` | Wave 5 → `/factory land` → `main` |

---

## 6. Project-Local Workflows (`read_research`, E5)

E5 extends the existing graph kernel with an **artifact-only** workflow entrypoint (`pi-factory workflow` / `/factory workflow`) sharing one controller (`extensions/pi-factory/cli/cmd-workflow.ts`) and `WorkflowManager`. Both CLI and Pi surfaces accept the same actions (`list`, `preview`, `approve`, `run`, `resume`, `status`, `cancel`, `reconcile`). See [`README.md`](README.md) for the offline walkthrough.

### 6.1 `read_research` Artifact-Only vs `branch_build` Ticket Publishing

| Property | `read_research` (E5 workflows) | `branch_build` (ticket loops) |
|---|---|---|
| Checkout writes / Git commits | **None** (private snapshot & artifact outputs only) | Isolated worktrees, CAS publish to `refs/heads/factory/<flow>` |
| Landing | Never publishes branches; outputs stay under flow `artifactsDir` | Explicit `/factory land [flowId]` fast-forwards target branch |
| Code loaded into manager | **None** (pinned external executables & Node scripts via manifest) | Built-in runner/ticket adapters |

### 6.2 Trust Model, Commit Binding & Why Approval Is Not a Sandbox

1. **Dual approval requirement:** Adapter execution requires **both** tracked reachable spec approvals in the project store (`store.isSpecApproved` for every reachable workflow/subgraph spec) **and** a private local receipt outside version control (`$PI_FACTORY_WORKFLOW_RECEIPTS_DIR` if set, then `$PI_FACTORY_WORKFLOW_STATE_DIR/receipts`, then `$XDG_STATE_HOME/pi-factory/workflow-receipts` for an absolute XDG state path, otherwise `~/.local/state/pi-factory/workflow-receipts`).
2. **Exact commit & input binding:** The receipt binds `repoId`, exact `commitSha`, `workflowSha256`, `bundleSha256` (all reachable specs, scripts, prompts, adapter declarations), and `policySha256` (roles, binary pins, runtimes, limits). Dirty referenced files, symlinks, submodules, and path traversal (`..` rejected before normalization) are refused before spawn. Input handles are copied into the flow's private `artifactsDir` after authorization, enabling fresh-process `resume <flowId>` after original source files are deleted.
3. **Reuse across linked worktrees & replacement:** Re-approving an identical authorized bundle (same repo, commit, workflow, bundle, policy, unexpired receipt) preserves the existing `receiptId`, `receiptDigest`, and `expiresAt` (`receiptReused: true`) in both the main checkout and linked worktrees. Replacing a receipt can prevent earlier runs pinned to it from resuming. `approve` normally warns before replacement, but the warning can be absent if the receipt expires during confirmation or if missing tracked approval masks an unreadable receipt. Neither case authorizes reuse of an invalid receipt.
4. **No automatic Git commit:** `pi-factory workflow approve` records tracked spec approvals in the store and writes the private receipt, but never runs `git commit` or changes branches.
5. **Interactive human confirmation only:** `approve` and `reconcile` refuse non-TTY/non-UI execution (`NON_INTERACTIVE`), nested depth (`PI_FACTORY_DEPTH >= 1`), and unattended flags (`-y`, `--yes`, `--force`, `--approve`, `--non-interactive`, `--noninteractive`, `--auto-approve`, `--skip-confirm`, `--bypass`, `--digest`). In CLI `--format json` mode, previews and the `bundleSha256> ` / `confirm> ` prompts write to `stderr` while structured JSON writes to `stdout`.
6. **Not a sandbox:** Approval verifies *which* committed bytes and pinned executables you consented to run. It does **not** sandbox approved scripts or binaries against hostile code, arbitrary filesystem/network side effects performed by approved code, or another process running as the same OS user.

### 6.3 Typed Rejection, Process Failure & Bounded Repeat

- **Scientific rejection ≠ process failure:** Command gates declare typed `rejectExitCodes` (e.g. `[10]` in `smoke.mjs`) which produce a structured `VerdictRef` (`status: "reject"`) and suppress conditional downstream `verify_*` nodes (`when: "verdict_pass"`). `report` receives skipped verifiers via `onSkipped: "pass_outcome"` (`m.inputOutcomes`, never staged in `m.inputs`). An unexpected exit code (e.g. `42`) is recorded as an infrastructure/process failure, never a scientific rejection.
- **Bounded repeat (`mock-repeat`):** Loops with `over: "repeat"` carry typed outputs, stop early on `untilVerdict` pass (iteration 2), or stop at `repeat.maxIterations` (`4`; engine hard max `MAX_REPEAT_ITERATIONS = 8`) with `reject` / `code: "not_converged"`.

### 6.4 Demonstrated E5-09 Evidence (Offline Linux, Base `f1831a8`, E5-09 `151f30d`)

- **Gate & acceptance:** `990` passing tests across the full gate; `9/9` black-box CLI acceptance tests in `tests/v2-e5-mock-project.test.ts` (zero `extensions/` imports, real `node bin/pi-factory.mjs`, real Python PTY approval/reconciliation, Linux subreaper SIGKILL proof).
- **Symmetric matrix (`mock-research`):** `none` / `A` / `B` / `both` rejected started `2 / 1 / 1 / 0` verifiers, with both proposals present in every report. Clean repeat run matched byte-for-byte. Deterministic A-rejected report SHA-256: `6ffb7049aa0a4b47fb649dbe987bf8472229bae42daef37725bd17bf77cd7d91`.
- **Overlap & shared slot contention:** Real CLI proposers overlapped via filesystem barrier in distinct OS PIDs. Two competing CLI processes across linked worktrees sharing capacity-one resource `verifier` kept the second verifier pending unleased across three samples with maximum occupancy `1`.
- **SIGKILL crash & recovery:** The mock CLI test kills the manager **after** the verifier PID is recorded. Reconciliation refused `child_still_alive` while the verifier was running. After `SIGTERM` and reap, interactive PTY reconciliation allowed one explicit retry without repeating completed upstream work. A separate manager integration test (`tests/v2-e5-process-recovery.test.ts`, repro 1) kills the manager **before** PID persistence and verifies that capacity stays reserved.

### 6.5 CLI Exit Codes & Signal Handling

| Code | Constant | Meaning & Workflow Behavior |
|---:|---|---|
| `0` | `OK` | Completed (`list`, `preview`, `approve`, `status`, `cancel`, `reconcile`, or `completed` run/resume) |
| `1` | `ERROR` | Internal/runtime error or failed flow |
| `2` | `USAGE` | Invalid syntax, unknown flag, traversal path, or spec/schema validation error |
| `3` | `NEEDS_YOU` | Flow paused/blocked (`needs_you` or `paused`), e.g. unresolved attempt or uncertain effect |
| `4` | `QUOTA_BLOCKED` | Quota or cooldown block (general CLI runner modes) |
| `5` | `BUSY` | Active flow/repo lease conflict (`flow_busy`, `flow_exists`) |
| `6` | `NOT_FOUND` | Missing `flowId`, `workflowId`, `subgraph`, `attemptId`, or uninitialized `.factory/` |
| `7` | `REFUSED` | Auth/drift/policy refusal, `NON_INTERACTIVE`, `UNATTENDED_APPROVAL_FORBIDDEN`, `RECURSION_GUARD`, `child_still_alive`, `child_liveness_unknown`, unsafe path |
| `130` | `SIGINT` | Interrupted during `run`/`resume`; requests cancellation (`operator_cancelled`) |
| `143` | `SIGTERM` | Terminated during `run`/`resume`; requests cancellation (`shutdown`) |

### 6.6 Status Semantics, Cancellation, Quarantine & Human-Only Reconciliation

- **Recorded vs verified vs authorized:** `workflow status` is strictly read-only. It reports `recordedStatus` alongside derived `effectiveStatus` (`pending`, `running`, `orphaned`, `ownership_unknown`, `needs_you`, `cancelling`, `paused`, `completed_verified`, `completed_unverified`, `completed_corrupt`, `failed`, `aborted`), `ownership.state` (`none` | `live` | `orphaned` | `unknown`), and `artifacts.state` (`verified` | `unverified` | `failed`). **`status` is not full execution authorization** — live trust, policy, receipt, and bundle revalidation always runs on `run`/`resume`.
- **Cancellation request vs confirmed teardown:** `pi-factory workflow cancel <flowId> --reason <operator_cancelled|timeout|upstream_failure|shutdown>` records cancellation intent. `teardown.state` moves to `confirmed_stopped` only after ownership, child liveness, attempts, and retained leases clear; otherwise it stays `unconfirmed` and retains capacity leases.
- **No automatic retries:** Failed or uncertain attempts never auto-retry. Operators inspect `openAttempts`, `uncertainAttempts`, `processIdentity`, and `retainedCapacity` via `pi-factory workflow status <flowId>` first.
- **Explicit human-only reconciliation:** `pi-factory workflow reconcile <flowId> --node <k> --attempt <id> --action <mark_failed_safe_to_retry|mark_aborted_safe|keep_blocked> --note "<text>"` requires typing `<flowId>/<nodeKey>/<attemptId>:<action>` interactively and re-checks snapshot drift before writing.
  - `child_still_alive`: refused when the recorded PID/PGID may still be alive.
  - `child_liveness_unknown` (missing-PID quarantine): if dispatch was possible but the attempt has no recorded child PID, the flow can **remain blocked indefinitely with no supported override**. Any reserved slot stays quarantined, even if the lease alone recorded the PID. Use `keep_blocked` to record the decision without releasing capacity.
  - This also affects adapters without a slot, such as a proposer. Neither retry nor abort can clear that attempt. A new flow would repeat upstream work and might duplicate side effects. Only consider it after independently checking that the previous work has stopped and that repetition is safe; it does not clear the original flow or release any reserved slot.
- **Never edit workflow state or leases by hand:** Do not manually modify, delete, or truncate `checkpoint.json`, receipts, slot files, or lockdirs.

### 6.7 Known Limitations & Deferred Scope

- **Interrupted startup:** A signal before the first checkpoint, followed by launch refusal, can leave a cancellation request for an explicit `--flow` ID. Reusing that ID can cancel the next run. If no work started, use a fresh ID or let the CLI generate one.
- **Group-writable snapshot roots** can make a valid completed flow appear corrupt during inspection and cause resume to refuse it.
- **Nested spec checks on `status`:** read-only `status` checks nested spec IDs without verifying every nested spec hash; full bundle revalidation runs on `run`/`resume`.
- **Linux / offline proof only:** E5-09 was exercised offline on Linux with fake executables and a Linux subreaper; no macOS/Windows proof, no general detached-descendant sandbox, and no live provider/network test.
- **Deferred integration:** remote execution, SSH/cluster/queue integration, live downstream project edits, and branch-publishing E5 adapters remain out of scope and deferred. No merge to `main` or live downstream readiness is claimed.
