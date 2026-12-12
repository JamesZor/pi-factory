# `pi-factory` — Build State & Checkpoint (2026-12-12)

## Completed & Merged on `main`

1. **Recon + Grill (`Q1–Q14`) + Interactive TUI Workbench (`caf4c94`):**
   - Architecture settled in `ARCHITECTURE.md`; TUI spec locked via `workbench/index.html`:
     `D1:box-dag | D2:topbar | D3:urgency | D4:split | D5:hybrid | D6:sticky | G1:spacer` (`alt+w` fold toggle).
2. **Stage-0 Self-Hosting Kernel (`81bef07`, 81 tests):**
   - `PiRpcRunner` (strict LF framing, stderr isolation, dialog auto-cancel, attempt-scoped 429/retry/abort/error handling, process-group reaper, `--no-extensions` + `PI_FACTORY_CHILD=1`),
   - Dirty-tree SHA-256 + git-index + nested-repo digest guard, `GIT_INDEX_FILE` tree-snapshot delta diffs, `Owns:` + `<2s` unpiped mechanical gate,
   - Deterministic `FactoryEngine` (`review_only`, `build_review` with invariant-class repair resume & Round 2+ delta reviews, P0/P1 blocking vs P2/NIT `APPROVED_WITH_NOTES`),
   - Live `"pi-factory"` `aboveEditor` widget (`box-dag` + `topbar` + 6 runtime surfaces), installed in `~/.pi/agent/settings.json`.
3. **Self-Hosted Slice 1 — JIT `recon`, `D5:hybrid` Pre-Launch Alignment, `factory_propose` & `SKILL.md` (146 tests):**
   - Built & cross-family reviewed via `pi-factory` itself (`20261212-212817-5d1300` + `20261212-222904-16e6af`).
   - Added `extensions/pi-factory/recon.ts` (`<1s` git + structural outline, opened-handle containment check, linear formatting), `autoRecon` seat, `sanitize.ts` (C0/C1/CSI/OSC/bidi sanitizer wired across launcher & widget), `ui/launcher.ts` (`Symbol.for("james.pi.extensions.ui-lock.v1")` + `D5:hybrid` 1-key confirmation pinning `reviewBase..reviewTarget`), `factory_propose` tool, `/factory [launch|review|build|status|surface|clear|abort]`, `skills/factory/SKILL.md`, and `prompts/factory-{review,build}.md`.
   - Dogfooding safeguards from `docs/dogfood-notes-20261212.md`: `--test-timeout=30000` in `scripts/check.sh`, `{ timeout: 4000 }` + `finally` cleanup on `R2-7`, `/tmp`-copy/`trap EXIT` mutation rule in builder prompts, and RPC `abort` sent before timeout teardown.
   - Recorded reviewer rulings (`20261212-222904-16e6af`): `gemini-4-neon` `APPROVED_WITH_NOTES` (0 P0/P1); 4 `gpt-6.2-sol` P1s fixed in code (`reviewTarget` pin, `reviewBase` tool param + clean-tree `HEAD~1` default, `sanitizeLinePreserveSpaces` in banner, `sanitizeLine` in `widget.ts`); 2 `gpt-6.2-sol` P1s downgraded to P3 (`Editor.submitValue` host TUI trim is Pi editor behaviour outside extension `registerCommand`; non-procfs microsecond double-parent-swap hypothetical on read-only local scanner where Linux `/proc/self/fd` + `realpath`+`(dev,ino)` + `hasSkippedSegment` already hold).

## Remaining Self-Hosted Slices (Next Action after `/reload` + `/compact`)

- **Slice 2 (Next — Worktree Isolation + `council` + `ExternalCliRunner`):**
  1. **`WorktreeManager` (`extensions/pi-factory/worktree.ts`)** *(Follow-up #1 from `docs/dogfood-notes-20261212.md`)*: Isolate `build_review` runs in a scratch `git worktree` + branch by default (`isolation: "worktree" | "inplace"`, default `"worktree"`) so builders never mutate the live checkout mid-run; integrate/apply onto target branch only after gate + cross-family review pass (or clean up on abort). Reused directly by `parallel_lanes`!
  2. **`council` mode (`extensions/pi-factory/council.ts`)**: 3 cross-family seats (`Opus 5.5` + `GPT-6.2-Sol` + `Gemini 4 Neon`) + toggleable *Unanchored Pass* & *Minimalist Challenger* (`Sonnet 5.5`), blind anonymized `Proposal A..D` ranking, clash-preserving synthesis (`NEEDS_YOU` on open clashes), and on-demand `ShowMe` HTML comparator (`ui/html-server.ts` on `:8765`).
  3. **`ExternalCliRunner` (`extensions/pi-factory/runners/external-cli.ts`)**: `< /dev/null` fallback adapter for official `claude -p` and `agy -p --sandbox` when a Pi provider hits 5h quota / OAuth expiry.
- **Slice 3 (`parallel_lanes` + `Alt+Shift+W` Overlay Inspector + Opt-in Repo Tracker Sync):**
  1. **`parallel_lanes`**: Disjoint `Owns:` validation at freeze time + concurrent `WorktreeManager` lanes + staging integration merge check (plus schema reservation for V1.1 `best_of_n`).
  2. **`ui/overlay.ts` (`Alt+Shift+W` / `/factory inspect`)**: Lock-serialized `ctx.ui.custom(..., { overlay: true })` `D4:split` master-detail inspector (live RPC journal, findings/clashes, steer/abort/CLI-fallback/resume controls) + opt-in `--track docs/work/` sync + final Real-Host Smoke Gate.
