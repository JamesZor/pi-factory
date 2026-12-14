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

## Provisional Inbox

_None._

## Rejected History

_None._
