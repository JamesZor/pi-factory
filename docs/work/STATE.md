# `pi-factory` — Build State & Final V1 Checkpoint (2026-12-13)

## V1 Complete & Merged on `main` (`196/196` tests across 44 suites)

1. **Recon + Grill (`Q1–Q14`) + Interactive TUI Workbench (`caf4c94`):**
   - Architecture settled in `ARCHITECTURE.md`; TUI spec locked via `workbench/index.html`:
     `D1:box-dag | D2:topbar | D3:urgency | D4:split | D5:hybrid | D6:sticky | G1:spacer` (`alt+w` fold toggle, `alt+shift+w` Overlay Inspector).
2. **Stage-0 Self-Hosting Kernel (`81bef07`, 81 tests):**
   - `PiRpcRunner`, dirty-tree SHA-256 + git-index + nested-repo digest guard, `GIT_INDEX_FILE` tree-snapshot delta diffs, `Owns:` + `<2s` unpiped mechanical gate, deterministic `FactoryEngine`, and live `"pi-factory"` `aboveEditor` widget (`box-dag` + `topbar` + 6 runtime surfaces), installed in `~/.pi/agent/settings.json`.
3. **Self-Hosted Slice 1 — JIT `recon`, `D5:hybrid` Pre-Launch Alignment, `factory_propose` & `SKILL.md` (`bc3d7ec`, 146 tests):**
   - `recon.ts`, `autoRecon` seat, `sanitize.ts`, `ui/launcher.ts` (`Symbol.for("james.pi.extensions.ui-lock.v1")`), `factory_propose`, `/factory`, `skills/factory/SKILL.md`, `prompts/factory-{review,build}.md`.
4. **Self-Hosted Slice 2 — Scratch `git worktree` Isolation, Model Council (`ShowMe`), `ExternalCliRunner`, & Dogfood Progress Policy (`7a6bedb`, 159 tests):**
   - `worktree.ts` (default scratch `git worktree` isolation, live-index mirroring, transactional CAS apply + file↔dir rollback journal, symbolic-branch & staged-index protection, private `<wtGitDir>/pi-factory-meta.json` + linked-worktree validated `reattachScratchWorktree`, `/factory resume`).
   - `council.ts` + `ui/html-server.ts` + `prompts/factory-council.md` (3-stage cross-family `council`, SHA-256 Fisher-Yates blind `Proposal A..H` critique with custom-first identity scrubbing + raw duplicate-key/key-order scanner, clash-preserving Borda synthesis, and `Host`-header/128-bit-token/CSP-hardened `ShowMe`).
   - `runners/external-cli.ts` (`cli:claude` / `cli:agy` `--print=...`, 50ms process-group pipe reaper, `quota_paused` preservation) + `runners/pi-rpc.ts` (`--thinking medium` default + 12m scouting `steer` + `+15m` soft checkpoint extensions up to `60m`).
5. **Self-Hosted Slice 3 — Disjoint `parallel_lanes`, `Alt+Shift+W` `D4:split` Overlay Inspector, Opt-in Repo Tracker Sync, & Final V1 Smoke Gate (196 tests):**
   - **`extensions/pi-factory/lanes.ts` + `engine.ts` (`parallel_lanes` + `BestOfNReservation`):**
     - Freeze-time product-automaton `validateDisjointLanes` (`O(N)` queue pointer, UTF-16 code-unit aligned with `globToRegExp`) rejecting both direct `Owns:` overlap `L(A) ∩ L(B) ≠ ∅` and git blob-vs-tree ancestor collisions (`p ∈ L(A)` prefix of `p/... ∈ L(B)`) with concrete witness paths.
     - Concurrent per-lane `ScratchWorktree` `build → gate → review ⇄ repair` execution, sibling fast-fail cancellation, preservation of reattached worktrees on resume conflicts/sibling failures, null-prototype `resumeLanes` map (`__proto__`-safe whole-run resume through staging gate), tree-snapshot + digest live-baseline verification (`assume-unchanged`-safe), and post-join `staging` worktree gate + pinned-branch combined commit + atomic `integrateScratchWorktree`.
   - **`extensions/pi-factory/ui/overlay.ts` (`Alt+Shift+W` / `/factory inspect`):**
     - Responsive `D4:split` master-detail Overlay Inspector (`>=86c` scrolling master rail + detail pane; `<86c` stacked single-column), serialized behind `withUiLock` (`session_shutdown`-aware), full Kitty CSI-u / xterm `modifyOtherKeys` / legacy key parsing, cached `(file, size, mtimeMs)` event-journal tailing, ANSI/control sanitization + `truncateToWidth` width invariants, and live `a` abort / `r` resume / `f`/`F` CLI fallback / `c` clear / `o` `ShowMe` actions.
   - **`extensions/pi-factory/tracker.ts` (`trackDir` / `--track <dir>`):**
     - Zero ceremony by default; opt-in post-settlement atomic `<trackDir>/STATE.md` + `<trackDir>/DECISIONS.md` sync strictly confined inside `repoRoot` (lexical + component-by-component `lstat` no-symlink + post-`mkdir` `.git`/`baseRoot` check), `$`-safe regex replacement on re-sync, and pre-write + post-write (including mode) baseline verification in `recordFactoryLiveWrites`.
   - **Self-Hosted Dogfooding & Cross-Family Audit (`20261213-003542-b30eef`):**
     - Built inside an isolated scratch `git worktree` by `cpro/claude-opus-5-5` (`--thinking medium`, 0 timeouts, 0 API errors) and audited across 3 rounds by `openai-codex/gpt-6.2-sol` (`correctness`) and `google-ai-ultra/gemini-4-neon` (`security`); all Round-3 P0/P1 findings and P2/NIT notes resolved with dedicated regression tests in `tests/slice3.test.ts`.

## V1.1 Future Backlog (Deferred by Design)
- **`best_of_n` Tournament Execution (`BestOfNReservation` reserved in `types.ts`):** Parallel candidate worktrees scored by blind cross-family judges when benchmarks justify the `N×` token multiplier.

---

## V2 Complete — Durable Project Workflow, Ticket-DAG, Controlled Memory & Non-Blocking `tmux` HITL (`feat/v2-design-and-flow`)

- **Interactive Workbench & Visual Spec (`workbench/v2.html` + `docs/v2-design-brief.md`):**
  - Settled `Q1–Q14` Grill decisions and locked V2 TUI spec:
    `V1:box-swimlanes | V2:split-accordion | V3:inline-container | V4:flow-tabs | V5:ready-card | V6:dual-wizard | V7:tri-ledger`
- **4-Seat Cross-Family Council Synthesis (`20261213-130444-4a8947` → `ARCHITECTURE-V2.md`):**
  - Synthesized `Proposal A` (14 Borda pts) + `Proposal B` (12 pts) + Minimalist Challenger `Proposal C` (8 pts) across `opus-5-5`, `gpt-6.2-sol`, `gemini-4-neon`, and `sonnet-5-5`.
- **15 / 15 Self-Hosted V2 Tickets Completed & Cross-Family Verified (`574/574` tests across `103` suites via `./scripts/check.sh`):**
  - **Epic E0 (`E0-01`):** Frozen `extensions/pi-factory/v2/types.ts` shared contracts, string-aware `stripJsonTrailingCommas` council ballot normalizer, and `medium` default reviewer thinking.
  - **Epic E1 (`E1-01..05`):** POSIX `mkdirSync` `FileLeaseManager` (`<git-common-dir>/pi-factory-locks/`), Lamport op-log `GitHybridStore` + DAG cycle quarantine & parent rollup, Kahn-validated `GraphExecutor` + built-in workflow/subgraph presets, 3-tier controlled memory validators & Markdown views (`STATE.md`, `DECISIONS.md`, `FINDINGS.md`), `GitRefIntegrator` (throwaway-index snapshot, lazy rebase `replayCandidate`, crash-idempotent `git update-ref` CAS `publishCandidate`, `landFlow`), and `FlowManager` + `/factory` V2 command wiring.
  - **Cutover `S0`:** Self-hosted `.factory/` (`git-hybrid`) initialized inside `pi-factory` itself tracking all 15 V2 tickets, settled ADRs, and evidence-linked findings.
  - **Epic E2 (`E2-01..04`):** `disjoint_parallel` & `sprint_filter` `ticket_loop` with non-blocking `needs_you` preservation; `TmuxTicketRunner` (`pf-` safe session/window naming, `0700` `run.sh` launcher) + `worker-hook.ts` (`factory_report`, `outbox.jsonl` / `inbox.jsonl` `sendUserMessage` sidecar IPC); `SqliteGitStore` (Node `v26.10.0` `node:sqlite` `DatabaseSync` + `.factory/export.jsonl`) & native `TrackercheckStore` (`# NN: Title` + `**Field:**` bold metadata + `4096`-byte brief cap); read-only loopback HTML `mockup_gate` node + `/factory mockup lock` + `skills/mockup/SKILL.md`.
  - **Epic E3 (`E3-01..04`):** `V5:ready-card` (`<10ms` zero-subprocess startup card) + `V7:tri-ledger` (`/factory memory` `[y]`/`[e]`/`[x]` human settlement overlay), `V1:box-swimlanes` + `V2:split-accordion` (`/factory board`), `V3:inline-container` + `V4:flow-tabs` (`/factory manager`), and `V6:dual-wizard` (`/factory add-ticket` 0-token Quick Form + Grill-Me scoped ticket prompt).
  - **Epic E4 (`E4-01`):** End-to-end `H0 → H1` path-disjoint semantic regression & crash-recovery chaos acceptance suite (`tests/v2-acceptance.test.ts`), session-epoch shutdown cleanup, and V2 `skills/factory/SKILL.md` documentation.
