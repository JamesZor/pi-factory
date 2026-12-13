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

## V2 Design & Self-Hosted Ticket DAG Complete (`feat/v2-design-and-flow`)

- **Interactive Workbench & Visual Spec (`workbench/v2.html` + `docs/v2-design-brief.md`):**
  - Settled `Q1–Q14` Grill decisions and locked V2 TUI spec:
    `V1:box-swimlanes | V2:split-accordion | V3:inline-container | V4:flow-tabs | V5:ready-card | V6:dual-wizard | V7:tri-ledger`
- **4-Seat Cross-Family Council Synthesis (`20261213-130444-4a8947` → `ARCHITECTURE-V2.md`):**
  - 4 proposals (`Proposal A` 14 Borda pts, `Proposal B` 12 pts, Minimalist Challenger `Proposal C` 8 pts, `Proposal D` 6 pts).
  - Key traps resolved in `ARCHITECTURE-V2.md`: lazy rebase outside live `tmux` worktrees, non-checked-out default target ref (`refs/heads/factory/<flowSlug>`) + explicit `/factory land`, `pf-<repoSlug>` tmux naming (no `:`/`.`), `**Field:**` native `trackercheck` compatibility (no YAML frontmatter), single-line JSONL op-log `merge=union` (never on Markdown), short-lived POSIX `mkdirSync` lockdirs under `<git-common-dir>/pi-factory-locks/` (no single-DB SQLite deadlock, no blind TTL stealing), read-only `mockup_gate` browser preview + terminal lock, and trailing-comma ballot normalizer in `council.ts` (`E0-01`).
- **Next Step (Awaiting Green Light for V2 Phase 1):**
  - Build `E0-01` (`v2/types.ts` + `council.ts` trailing-comma fix) via V1 `build_review` → run 4-lane V1 `parallel_lanes` wave (`E1-01..04`: store/locks, graph kernel, 3-tier memory, lazy-rebase CAS publisher) → land `E1-05` bootstrap manager → cut over so **V2's own `ticket_loop` self-hosts `E2-01..E4-01`**.
