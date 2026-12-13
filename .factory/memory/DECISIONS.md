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

## Provisional Inbox

_None._

## Rejected History

_None._
