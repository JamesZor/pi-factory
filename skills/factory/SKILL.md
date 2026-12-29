---
name: factory
description: Decide whether a coding task deserves multi-agent orchestration (pi-factory) or should stay solo, using the 7-pattern coordination-tax flowchart, then launch cross-family review or build⇄review loops via factory_propose / factory_run. Use when the user asks for a review team, cross-family verification, a build-and-review loop, "factory", "council", parallel lanes, or when a change is large or high-stakes enough that an independent verifier would pay for itself.
---

# pi-factory: coordination-tax decision guide

Multi-agent orchestration has a **coordination tax**: extra tokens, latency and hand-off loss. Research
(Kim et al. 2026; CooperBench arXiv:2601.13295; Li et al. arXiv:2610.10263) shows it *hurts* routine or
tightly sequential edits once a solo agent is already capable (≳45% solo success). **Solo is the default.**
Only orchestrate when the structure of the work pays for the tax.

## The 7-pattern decision flowchart

Walk the questions top to bottom and stop at the first "yes".

```
0. Did the user EXPLICITLY ask for an independent review, council, or factory loop?
      └─ yes → honour the request (`review_only`, `build_review`, or `council`), even on a small diff.
1. Is the edit small, routine, or tightly sequential (one file, one idea, obvious check),
   or is solo capability clearly above ~45% headroom for this task?
      └─ yes → STAY SOLO (0x tax). Just do the work. Do not call any factory tool.
2. Does the user explicitly ask for an independent review / second opinion of EXISTING changes,
   or are the changes medium/high-stakes (security boundaries, subprocesses, data loss, concurrency)?
      └─ yes → review_only  (Pattern 1 separate verifier + Pattern 5 specialist lenses; read-only, no loop)
3. Does the task need an autonomous builder whose output must pass a mechanical gate AND
   cross-family specialist review before it is accepted (a well-specified feature/slice with a check command)?
      └─ yes → build_review (Pattern 1 + 5 + 7: isolated scratch git worktree build → check → reviewers ⇄ bounded repair loop)
4. Is it an open design question with real trade-offs where independent model families should weigh in?
      └─ yes → council       (Pattern 4: 3 cross-family proposals → blind Proposal A..D critique + Borda rank → clash-preserving synthesis)
5. Can the work be split into DISJOINT lanes with non-overlapping Owns: paths?
      └─ yes → parallel_lanes (Pattern 2: concurrent per-lane scratch worktrees → staging integration gate → one atomic apply)
6. Several candidate solutions scored by a deterministic eval?  → best_of_n (Pattern 3 — reserved, V1.1)
7. Otherwise → STAY SOLO.
```

Rule of thumb for the estimate you report: `review_only` ≈ 1.5–2.5x tokens (one read-only pass per lens);
`build_review` ≈ 3–6x (isolated scratch-worktree builder + gate + lenses, up to 2 repair rounds);
`council` ≈ 3–5x (3–4 parallel proposals + blind peer critique/ranking wave);
`parallel_lanes` ≈ N × build_review (wall-clock ≈ slowest lane + staging check).

## Pattern 6 — pass instructions verbatim (hard rule)

**Never paraphrase, summarise, "clean up" or re-scope the user's requirements.** Copy the user's own words
into `task` exactly as written (typos included). Put your additions — decisions made in the session,
constraints, file pointers — in the separate `contextCard` (≤40 lines), never inside `task`. Each seat
receives both verbatim; a middle-manager rewrite is exactly the telephone game this tool exists to avoid.

## Which tool to call

- **`factory_propose`** (preferred when *you* are recommending orchestration): pass
  `recommendedRecipe` (`solo` | `review_only` | `build_review` | `council`), the verbatim `task`, a one-sentence `reason`
  grounded in the flowchart, and `estimatedTax` (e.g. `"~2.1x tokens, 2 parallel read-only lenses"`), plus
  optional `lenses`, `owns`, `checkCommand`, `builderModel`, `maxRepairs`.
  - `solo` returns immediately with no UI — use it to record that you considered and declined orchestration.
  - Otherwise the user sees a 1-key alignment card (Enter = launch the inferred plan; or customise
    lenses/watch-outs, switch mode, or stay solo). Result `details.decision` is `launched` (with `runId`,
    `runDir`), `solo`, `busy`, or `unavailable` (non-TUI: ask in chat, then use `factory_run`).
- **`factory_run`**: when the user has *already* told you exactly what to run (mode, lenses, owns, check),
  or in non-interactive modes. Background by default — a summary message arrives on completion; **do not
  poll**. Omit `contextCard` to let the `<1s` JIT recon seat build one (`autoRecon: false` disables it).
- **`parallel_lanes`** (via `factory_run`): pass 2..8 `lanes: [{ id, task, owns, checkCommand?, builderModel?, lenses? }]`.
  Owns must be provably disjoint — no shared path AND no file-vs-directory prefix (`src` vs `src/a.ts`). Overlaps
  stop the run before any worktree is created (`needs_you · lane_owns_overlap` with a witness path). A failing
  lane cancels its siblings; verified lanes are merged in a `staging` worktree, re-checked with the top-level
  `checkCommand` + union Owns, then applied to the live checkout exactly once. `/factory-lanes` prompt helps split.
- **`trackDir`** (`factory_run`) / **`--track <dir>`** (`/factory`): opt-in only. After the run settles, writes
  `<dir>/STATE.md` + `<dir>/DECISIONS.md` inside the repo (path-confined; never during guarded phases).
- **`factory_status`**: inspect, abort or clear the current run. Users can open the live D4:split overlay
  inspector with **Alt+Shift+W** or `/factory inspect` (tabs: telemetry/journal, findings/clashes, actions).
- **`factory_runners`** (read-only): inspect runner health, auth readiness, live quota windows, active cooldowns,
  cached models (`action: "status"`, optional `forceRefresh`), refresh the model catalog (`action: "sync"`), or
  view folded advisory per-model scorecards (`action: "metrics"`, optional `role`).
- Users can launch directly with `/factory`, `/factory review [notes]`, `/factory build [notes]`, `/factory council [question]`, `/factory lanes`, `/factory inspect`, `/factory runners [status|sync|metrics [role]|note <model> [--avoid <r1,r2>] [--clear] [text]]` (human notes and `avoidRoles` are edited only via `/factory runners note`), and `/factory prune [--dry-run]` (safely list or remove preserved `pi-factory/*` scratch worktrees and orphaned temporary branches while skipping active runs and the main checkout).
- External CLI fallback (`RunnerRegistry`): any seat (`builderModel`, `lenses`, `councilSeats`) accepts `cli:claude[/<model>[:<effort>]]`, `cli:codex[/<model>[:<effort>]]` or `cli:agy[/<model>]`, and configured role defaults auto-fallback across healthy cross-family candidates before launch.

## After a run

- `VERIFIED · APPROVED[_WITH_NOTES]`: report the outcome and any P2/NIT notes; do not re-review.
- `NEEDS YOU`: surface the reason (blocking P0/P1 findings, check failure, owns violation, quota pause)
  and ask the user how to proceed. Only P0/P1 block; never inflate severities.

## V2 Durable Project Workflow & Ticket DAG

V2 is an **opt-in** layer on top of the V1 modes above. The flowchart and V1 modes
(`solo | review_only | build_review | council | parallel_lanes`) are unchanged.

### When to initialize

- **Stay V1 zero-ceremony** for ad-hoc work: one-off tasks, reviews, councils, a single lane run. An
  uninitialized repo gets no `.factory/` files, no subprocesses and no startup widget.
- **Run `/factory init [--preset git-hybrid|sqlite-git|trackercheck]`** when work spans sessions: a ticket DAG
  with `blockedBy`/`owns`, sprints, human-in-the-loop pauses, durable memory, or flows landing onto a branch.
  `git-hybrid` is the default; `sqlite-git` adds a disposable `.factory/local.db` index rebuilt from the
  canonical export; `trackercheck` keeps native `# 01: Title` / `**Status:**` markdown prose intact.
  The preset is fixed after init.

### Slash commands (locked V1–V7 surfaces)

| Command | Surface | What it does |
|---|---|---|
| `/factory board` | `V1:box-swimlanes` \| `V2:split-accordion` | Ticket board by sprint/status; open one ticket with its brief. |
| `/factory add-ticket` | `V6:dual-wizard` | `--quick` Quick Form (0 tokens, direct write) or `--grill` Grill-Me (scoped ticket via a grilling prompt). |
| `/factory manager` | `V3:inline-container` \| `V4:flow-tabs` | Flow/checkpoint view: per-flow ticket status, `needs_you` reasons. |
| `/factory memory` | `V7:tri-ledger` | `STATE` (auto), `FINDINGS` (evidence required), `DECISIONS` (provisional → human-settled). |
| `/factory mockup` | `mockup_gate` | Read-only loopback HTML comparator; `/factory mockup lock <SPEC>` records the human decision. |
| `/factory land` | — | Lands the non-checked-out `refs/heads/factory/<flow>` onto the target branch (fast-forward). |

Also: `/factory import <path.jsonl>` bulk-loads tickets.

- **Add ticket:** `/factory add-ticket --quick --title "…" [--key K --owns src/a/ --blocked-by K1,K2 --sprint S]`.
- **Memory:** agents may only *propose* decisions (provisional) and record findings with evidence. Settlement is a
  human act: `/factory memory settle <id> [--supersedes <id>]` or `reject <id>`. Never self-settle.
- **Mockup:** `/factory mockup <path.html>` serves the repo-confined file on loopback (use an SSH local port-forward
  to view it); `/factory mockup lock V1:box-swimlanes | V2:split-accordion` settles the spec and closes the server.
  The server is also closed when the Pi session ends.
- **Ready card (V5):** the 3-line above-editor widget shows ready/active/need-you/done counts; it refreshes after every
  mutating command.

### Ticket DAG execution and safety

- Tickets run in isolated detached worktrees off the flow's base; the checked-out branch is never touched.
  Results publish to `refs/heads/factory/<flow>` by compare-and-swap; `/factory land` then fast-forwards the target.
  A checked-out target is refused (`target_checked_out`).
- `disjoint_parallel` only admits tickets with provably disjoint `owns`. A ticket parked in `needs_you` keeps its
  worktree on its old base and does not block disjoint siblings.
- If the base moved while a ticket was parked, its candidate is replayed onto the new base and **re-verified**
  (check command and, outside `.factory/`, integration re-review). A path-disjoint semantic regression is refused,
  not published.
- Crashes are recoverable: a saved publish intent reconciles idempotently (`alreadyPublished`) without re-running
  the builder; dead-PID leases are reclaimed and live ones are never stolen.

### Project-local workflows (`read_research`, E5)

E5 workflows (`pi-factory workflow` / `/factory workflow`) are **artifact-only** (`read_research`: no checkout writes or
branch commits — distinct from `branch_build` ticket publishing via `/factory land`).

- **Safe read-only diagnosis for agents:** You may inspect state using `/factory workflow list`, `/factory workflow preview`, and
  `/factory workflow status` (or the equivalent `pi-factory workflow` CLI commands; `status` is read-only and not
  execution authorization). Surface `effectiveStatus`, `teardown.state`, `retainedCapacity`, `openAttempts`, and
  `uncertainAttempts` to the human operator, and explain whether a failure is `child_still_alive`,
  `child_liveness_unknown` (missing-PID quarantine with no override), or a typed rejection vs process failure.
- **Strict human-only authority (hard rules):**
  - **NEVER** perform or automate `workflow approve` or `workflow reconcile` (including `keep_blocked`). Defer both to
    the human operator in an interactive terminal or Pi UI.
  - **NEVER** create, copy, modify, or forge local approval receipts or tracked spec approvals.
  - **NEVER** manipulate PTYs, pipe stdin, or script interactive confirmation prompts (`bundleSha256> `, `confirm> `).
  - **NEVER** pass unattended flags (`-y`, `--yes`, `--force`, `--approve`, `--non-interactive`, `--noninteractive`,
    `--auto-approve`, `--skip-confirm`, `--bypass`, `--digest`).
  - **NEVER** bypass the recursion guard (`PI_FACTORY_DEPTH`).
  - **NEVER** edit, delete, or truncate workflow state, `checkpoint.json`, receipts, slot files, or leases by hand.
