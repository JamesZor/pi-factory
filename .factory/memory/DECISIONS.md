# Decisions

## Settled Decisions

### `0dd1ef5c-4665-4e27-a970-7aa5af6f4433` — 4-Seat Council Architecture: Non-Checked-Out Target Ref + Lazy Rebase Outside Tmux Panes (2026-12-13)

- Proposed by: `council:20261213-130444-4a8947` · Settled by: `human` · Settled at: `2026-12-13T14:58:45.851Z`
- **Decision:** Default branch_build flows to non-checked-out refs/heads/factory/<flowSlug> + /factory land; never mutate paused tmux worker worktrees on H0->H1 advance; replay in isolated candidate commit C with mechanical gate + code-delta re-review + git update-ref CAS.
- **User words:** go v2

### `d21eaacc-6928-4972-8d65-91fc55350f3e` — Locked V2 TUI Visual Layout (workbench/v2.html) (2026-12-13)

- Proposed by: `workbench/v2.html` · Settled by: `human` · Settled at: `2026-12-13T14:58:45.849Z`
- **Decision:** Adopt 7-dimension visual design spec across board, subgraph drill-down, multi-flow tabs, ready card, intake wizard, and 3-tier memory ledger.
- **User words:** Lock V1-V7 from workbench/v2.html
- **Spec tokens:** `V1:box-swimlanes | V2:split-accordion | V3:inline-container | V4:flow-tabs | V5:ready-card | V6:dual-wizard | V7:tri-ledger`

### `586d87b4-dc28-41c3-bb5b-dc71d29b3da6` — E6 Runner Registry Council Architecture: Pre-Constructor Seat Planner, RegisteredRunner Hybrid, Explicit Pinning, Trusted Config & Catalog/Metrics (2026-12-14)

- Proposed by: `council:20261214-122023-0f2cbf` · Settled by: `human` · Settled at: `2026-12-14T12:33:16.474Z` · Ticket: `E6`
- **Decision:** 1) Plan/resolve seats asynchronously before FactoryEngine construction (reserving the busy slot first), keeping new FactoryEngine() synchronous. 2) Preserve minimal AgentRunner { run } for test doubles; real backends implement RegisteredRunner extends AgentRunner with strict unambiguous canHandle, sync describe(model), async listModels, and checkQuota(model/opts) with optional QuotaReport.providers. 3) Pin explicitly requested seat models by default; auto-fallback applies to configured defaults/role preference lists unless fallback is opted into, never switching backends on resumed sessionFile and failing closed if cross-family independence cannot be met. 4) Keep role defaults, fallbacks, and modelNotes/avoidRoles in trusted user config (~/.pi/agent/factory-runners.json) + env only — never repo-local binaryPath overrides; preserve bare cli:agy legacy family mapping while requiring pinned cross-family slugs when two seats share cli:agy. 5) Add ~/.pi/agent/factory-catalog.json (async syncCatalog() + <5ms sync cached reads) and ~/.pi/agent/factory-model-metrics.jsonl (advisory per-seat telemetry + council Borda scorecard).
- **User words:** sure looks go

### `db9d9239-3a48-4df6-b54d-7e0a26d89985` — E7 Headless pi-factory CLI, Deterministic ASCII Renderer & Companion agy Skill (2026-12-16)

- Proposed by: `council:20261216-113428-cbf1a8 (Opus 5.5 #1 [5], Astra 6.3 #2 [4], Neon 4 #3 [0])` · Settled by: `human` · Settled at: `2026-12-16T11:43:31.178Z`
- **Decision:** Synthesized Council ruling (Proposal A lean 3-wave pragmatism + Proposal B strongest invariants): 1. Pure-Node CLI under extensions/pi-factory/cli/ + tiny bin/pi-factory.mjs shim (zero runtime deps, zero Pi/typebox imports, Node 26 native TS stripping). 2. Narrow package.json pi.skills to ['./skills/factory', './skills/mockup'] with a manifest test so skills/pi-factory-agy/ never leaks into Pi sessions. 3. Recursion guard via PI_FACTORY_DEPTH >= 1 (exit 7) + top-of-skill GUARD so an agy builder seat cannot launch nested factory runs. 4. Approval-bound --preview (returns canonical planHash without creating run dirs) + --expect-plan <sha256> drift check; read-only inspect never constructs FactoryEngine or RunStore. 5. Deterministic 78-col printable ASCII renderer (append-only on stderr, no Unicode/ANSI redraws, token/elapsed excluded from dedup fingerprint; stdout reserved for final ascii/json summary; atomic --out). 6. Engine cancellation via engine.abort() on SIGINT/SIGTERM + EPIPE ignored; project-scoped cli-lease.json (busy exit 5, stale reporting in inspect, cross-process active protection for prune; no /proc SIGKILL reaper). 7. Human-only decision settlement: omit decision settle from agent-facing CLI; ticket mutations support --expected-rev; V1 remains zero-ceremony in uninitialized repos; non-git directories refuse mutating/git modes (exit 7) while allowing council/runners/inspect. 8. Exit codes: 0 ok/verified (inspect always 0 on read), 1 runtime error, 2 usage/spec error, 3 needs_you, 4 quota/cooldown, 5 busy/lease, 6 not found/uninitialized, 7 refused, 130/143 signal abort. 9. 3-wave disjoint build plan: Wave 0 (E7-01 contract) -> Wave 1 (E7-02 ascii, E7-03 inspect+lease, E7-04 ops+tracker, E7-05 cmd-run) -> Wave 2 (E7-06 main+bin+package+e2e, E7-07 skills/pi-factory-agy/SKILL.md).
- **User words:** go

## Provisional Inbox

_None._

## Rejected History

_None._
