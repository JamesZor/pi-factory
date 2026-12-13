# `pi-factory` Slice 3 Contract — Disjoint `parallel_lanes`, `D4:split` Overlay Inspector (`Alt+Shift+W`), Opt-in Repo Tracker Sync, & Final Smoke Gate

## Scope & Goals

Slice 3 completes the V1 `pi-factory` architecture (`ARCHITECTURE.md` §10 item 7):
1. **Pillar 1 — Disjoint `parallel_lanes` (`extensions/pi-factory/lanes.ts`):**
   - Freeze-time mathematical disjointness validation (`validateDisjointLanes`) over `Owns:` patterns (`dir/`, exact path, `*`, `**`) catching BOTH direct path overlap (`L(A) ∩ L(B) ≠ ∅`) AND git blob-vs-tree ancestor collisions (`p ∈ L(A)` is a directory prefix of `p/... ∈ L(B)`) with a concrete witness path.
   - Concurrent per-lane `ScratchWorktree` execution (`build → mechanical gate → cross-family review ⇄ bounded repair`), with sibling cancellation and worktree preservation if any lane halts.
   - Post-join **Staging Integration Worktree (`laneId: "staging"`)**: combines all lanes' verified tree deltas (`baseTree → laneVerifiedTree`), re-verifies runtime delta path disjointness, executes the top-level integration `checkCommand` + union `Owns:` check inside the staging worktree, commits a combined commit if any lane advanced `HEAD`, and atomically integrates into the live checkout via `integrateScratchWorktree`.
   - Schema reservation (`BestOfNReservation` on `RunPacket`) for V1.1 `best_of_n` tournament mode without runtime bloat.
2. **Pillar 2 — `D4:split` Master-Detail Overlay Inspector (`extensions/pi-factory/ui/overlay.ts`):**
   - Invoked via **`Alt+Shift+W`** (`"alt+shift+w"`) or **`/factory inspect`**, serialized behind `Symbol.for("james.pi.extensions.ui-lock.v1")` (`withSharedUiLock`).
   - Responsive `D4:split` layout (`>= 86` columns: left seat/lane master rail + right live detail pane; `< 86` columns: compact tabbed single-column layout), caching rendered lines by `(width, renderVersion)` and clipping every output line via `truncateToWidth(line, width)` + sanitizing untrusted strings via `sanitizeLine`.
   - Live detail tabs (`1`/`Tab`: **Telemetry & Journal**, `2`: **Findings & Clashes**, `3`: **Actions**) supporting keyboard actions: `a` abort active run, `r` resume paused/needs_you run, `f` resume with `cli:claude` or `cli:agy` fallback on `quota_paused`, `c` clear finished run, `o` display/notify `ShowMe` URL, `↑/↓` select seat/lane, `PgUp/PgDn` (`j/k`) scroll detail pane, `Esc`/`q` close.
3. **Pillar 3 — Opt-in Repo Work-Tracker Sync (`extensions/pi-factory/tracker.ts`):**
   - Zero mandatory repo ceremony by default (`trackDir` omitted → zero files written inside target repository).
   - When `trackDir` is explicitly supplied (`trackDir` on `factory_run` / `FactoryRunInput`, or `--track <dir>` on `/factory`), `syncRepoTracker` validates that `trackDir` resolves strictly inside `cwd` / `repoRoot` (rejecting `..` escapes, absolute outside-repo paths, and symlink escapes) and writes sanitized `<trackDir>/STATE.md` and `<trackDir>/DECISIONS.md` **only at terminal run settlement** (after digest-guarded verification/integration finishes, never mutating the working tree while a `DIRTY_MUTATION` or worktree drift guard is active).

---

## Pillar 1 Invariants — `parallel_lanes` (`lanes.ts`)

1. **`LaneSpec` & `LaneState` (`types.ts`):**
   - `FactoryMode` expands to `"review_only" | "build_review" | "council" | "parallel_lanes"`.
   - `LaneSpec`: `{ id: string; task: string; owns: string[]; builderModel?: string; checkCommand?: string; lenses?: string[] }`.
   - Requires `lanes.length >= 2` and `<= 8`, unique lane IDs matching `^[A-Za-z0-9._-]+$` (and not `"staging"` or `"build"`), non-empty `task`, and non-empty `owns` on every lane.
2. **Exact Freeze-Time Disjointness (`validateDisjointLanes`):**
   - Normalizes each `Owns:` pattern (strips leading `./` and `/`, rejects empty patterns, control characters, or `..` path segments).
   - Compiles each normalized pattern (`dir/` matches `dir` and `dir/**`; exact `p` matches `p`; globs `*` match non-`/` chars and `**` match any chars) and proves via product-automaton BFS over all pair combinations `(laneA.owns[i], laneB.owns[j])` (`laneA !== laneB`) that:
     - No relative path `p` matches both `laneA` and `laneB`, AND
     - No relative path `p` matched by `laneA` is a directory ancestor `p/...` of a path matched by `laneB` (preventing git blob-vs-tree collisions).
   - On violation, fails closed immediately (`needs_you`, reason `"lane_owns_overlap"`) with a concrete witness path before creating worktrees or spawning builders.
3. **Concurrent Scratch Execution & Staging Merge Gate:**
   - Captures a single shared live baseline via `probeWorktreeSupport(cwd)` (must be a git repo with a valid `HEAD` commit; non-git/unborn/sparse fails closed with `worktree_unavailable`).
   - Creates per-lane scratch worktrees (`laneId: "lane-" + lane.id`) from the live baseline and executes each lane concurrently (`build → gate(lane.owns, lane.checkCommand ?? packet.checkCommand) → review ⇄ repair(packet.maxRepairs)`).
   - If any lane fails or halts (`needs_you`, `failed`, `aborted`), signals sibling lanes via a shared child `AbortController`, awaits all lane promises before cleanup, removes clean/aborted scratch worktrees while preserving paused/conflicted worktrees for inspection, and halts without touching the live checkout.
   - When all lanes verify:
     - Creates a `staging` scratch worktree (`laneId: "staging"`), computes each lane's tree delta (`laneWt.scratchBaseTree → laneVerifiedTree`), verifies zero runtime path or directory-prefix collisions across lane deltas, applies all lane deltas atomically into `stagingWt.wtRoot`, runs top-level `runMechanicalGate` (`owns = union(lanes.owns)`, `checkCommand = rewritten packet.checkCommand`) inside `stagingWt`, commits a combined commit on `stagingWt` when any lane advanced `wtHead !== baseHead` (staging only union-changed paths via `git read-tree` / `git update-index` from the verified staging tree snapshot so untracked ignored files are never staged), and calls `integrateScratchWorktree(stagingWt, stagingTree, { signal })` once into the live repository, removing all lane + staging scratch worktrees on success.

---

## Pillar 2 Invariants — `D4:split` Overlay Inspector (`ui/overlay.ts`)

1. **Keybinding & Command Registration:**
   - Registers shortcut `"alt+shift+w"` (avoiding Pi 1.10.0's built-in `Alt+F`) and `/factory inspect` subcommand.
   - Serializes opening behind `withSharedUiLock(ctx, ...)` and prevents re-entrant double-opening (`inspectorOpen` guard).
2. **Component & Width Discipline (`docs/tui.md`):**
   - Renders inside `ctx.ui.custom(..., { overlay: true, overlayOptions: { anchor: "center", width: "92%", minWidth: 50, maxHeight: "85%", margin: 1 } })`.
   - Subscribes to live `FactoryController` updates (`tui.requestRender()` + `invalidate()`) while open, unsubscribing cleanly in `done()` / `finally`.
   - Sanitizes all dynamic strings (`task`, `activity`, `finding.title`, `finding.detail`, `clash`, `message`, event payloads) with `sanitizeLine` and bounds every rendered line with `truncateToWidth(line, width)` so `visibleWidth(line) <= width` holds at all widths (`50..200` columns), switching from `D4:split` two-column (`>= 86` cols) to stacked single-column (`< 86` cols).

---

## Pillar 3 Invariants — Opt-in Repo Work-Tracker Sync (`tracker.ts`)

1. **Zero-Ceremony Default & Path Confinement:**
   - When `packet.trackDir` is `undefined` or empty, `syncRepoTracker` is a complete no-op.
   - Validates `trackDir`: rejects NUL/control chars, resolves `targetDir = path.resolve(baseRoot, trackDir)`, checks lexical confinement inside `baseRoot` (`repoRoot` when inside git, else `realpath(cwd)`), and walks existing ancestor directories with `fs.realpathSync` so a symlink inside the repo pointing outside `baseRoot` is rejected (`TrackerPathError`).
2. **Post-Guard Settlement Only:**
   - Called strictly **after** `FactoryEngine.run()` reaches its terminal `FactoryState` (`verified`, `needs_you`, `failed`, `aborted`), never during active digest-guarded phases (`propose`, `critique`, `synthesize`, `reviewing`, `building`, `checking`).
   - Writes atomic temp-then-rename `<trackDir>/STATE.md` (latest run status, mode, verdict, findings/clashes, changed files) and appends/updates `<trackDir>/DECISIONS.md` (run ID, timestamp, mode, synthesis or verdict summary).

---

## Verification & Final Real-Host Smoke Gate

1. `./scripts/check.sh` passes 100% of Stage-0 + Slice-1 + Slice-2 + Slice-3 unit/integration suites (`rc=0`, `<30s`).
2. Headless `D4:split` Overlay Inspector tests verify wide (`120c`) split layout, narrow (`60c`) stacked fallback, ANSI/OSC sanitization, `visibleWidth(line) <= width` invariant across all tabs, keyboard navigation (`↑/↓`, `Tab`/`1-3`, `j/k`, `a`, `r`, `f`, `c`, `Esc`), and shared-UI-lock serialization.
3. Real-Host Live-Settings Boot Probe (`~/.pi/agent/bin/pi --mode rpc --no-session`) verifies `/factory`, `/factory-review`, `/factory-build`, `/factory-council`, `/factory-lanes`, `skill:factory`, and `footer` (`pi-cockpit`) load together cleanly with `STDERR: ''`.
