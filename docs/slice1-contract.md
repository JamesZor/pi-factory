# Slice 1 Contract — JIT Structural `recon`, Pre-Launch Guided Alignment (`D5:hybrid`), `factory_propose` & `SKILL.md`

Goal: Self-host Slice 1 of `pi-factory` (built and cross-family reviewed by `pi-factory` itself) adding `<1s` JIT structural recon, interactive `D5:hybrid` Pre-Launch Alignment (`/factory` composer + `factory_propose` tool), prompt templates, and `skills/factory/SKILL.md`.

## 1. Authorised Files (`Owns:`)
- `extensions/pi-factory/**`
- `skills/**`
- `prompts/**`
- `tests/**`

Protected (do not edit): `package.json`, `scripts/check.sh`, `ARCHITECTURE.md`, `BRIEF.md`, `workbench/index.html`, `docs/**`.

## 2. Requirements & Invariants

1. **Node TypeScript & Package Constraints:**
   - Do **not** use TypeScript constructor parameter properties (`constructor(private x)`); Node's native TypeScript strip mode rejects them. Declare fields explicitly.
   - Only import `node:*` and host-provided Pi peer packages (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`, `@earendil-works/pi-ai`, `@earendil-works/pi-agent-core`, `typebox`). Use `.ts` extensions on relative TypeScript imports.
   - All existing 81 tests in `tests/stage0.test.ts` must continue passing without weakening any invariant.

2. **JIT Structural Recon (`extensions/pi-factory/recon.ts`):**
   - `runStructuralRecon(opts: { cwd: string; targetPaths?: string[]; maxLines?: number; timeoutMs?: number }): Promise<ReconResult>`
   - Inspects git state from `gitTopLevel(cwd)` (`--no-optional-locks -c core.fsmonitor=false`): current branch, short `HEAD` (or `"UNBORN"`), dirty/untracked paths (`git status --porcelain=v1 -z -uall`), and recent diff paths (`HEAD~1..HEAD` when clean and `HEAD~1` exists).
   - Candidate files: explicit `targetPaths` if provided, else dirty/changed source files, else top-level source files under `extensions/`, `src/`, `lib/` (up to 12 files, skipping `node_modules`, `.git`, binaries, files `>256 KB`, and paths outside `root` via `lstat`/containment check so symlinks escaping the repo are never read!).
   - Extracts structural signatures (`export function/class/interface/type/const`, Python `def`/`class`, Go/Rust `fn`/`struct`) with 1-indexed line numbers — using `/usr/bin/ast-grep` only with safe `--` path termination or a fast deterministic pure-Node line/signature scanner (pure-Node scanner is preferred or automatic fallback so `<1s` speed holds even without language grammars installed).
   - Formats a compact `contextCard` capped strictly to `maxLines` (default `40` lines, `<= 3500` chars).
   - Integration with `FactoryEngine` (`engine.ts` / `types.ts`):
     - Support `autoRecon?: boolean` in `FactoryRunInput` (default `true` when `contextCard` is empty/omitted; `false` if `contextCard` is explicitly supplied or `autoRecon === false`).
     - When `autoRecon` runs, add a `recon` seat (`id: "recon"`, `role: "recon"` — add `"recon"` to `SeatRole` in `types.ts`, `label: "JIT Recon"`, `model: "local/ast-outline"`, `epistemic: "Recon · verified"`) that runs `runStructuralRecon` before `build` / `review` and populates `packet.contextCard` (and writes `packet.json` with the enriched card). Ensure `widget.ts` renders the `recon` seat/upstream label cleanly across all widths `40..200`.

3. **Shared Modal UI Lock & `D5:hybrid` Pre-Launch Alignment (`extensions/pi-factory/ui/launcher.ts`, `extensions/pi-factory/index.ts`):**
   - Implement `withUiLock` using `Symbol.for("james.pi.extensions.ui-lock.v1")` on `globalThis` (exact FIFO promise-chain contract compatible with other installed Pi extensions: always releases its link on throw/abort so later modals never deadlock).
   - `alignAndBuildRunInput(ctx, opts)` implementing `D5:hybrid`:
     - Guard on `ctx.mode === "tui" && ctx.hasUI`; in non-TUI modes (`rpc`, `json`, `print`) return `{ kind: "unavailable", reason: "Interactive TUI required for launch alignment" }` without blocking.
     - Run `runStructuralRecon({ cwd })` first to infer dirty/changed file count, recommended lenses (e.g. `correctness` + `security` when `>1` file or boundary/process/git paths touched; `correctness` for tiny 1-file diffs), and default check command (e.g. `./scripts/check.sh` if executable, else `npm test` if `package.json` has `scripts.test`).
     - Under `withUiLock(..., { signal })`, present a concise guided choice via `ctx.ui.select`:
       1. `"Launch inferred plan (Recommended)"` — 1-key Enter immediately confirms inferred mode, lenses, and scope!
       2. `"Customise lenses / watch-out focus…"` — lets the user pick lens preset (`Correctness only`, `Correctness + Security`, `3-Lens: Correctness + Security + Simplicity/UX`) and enter an optional custom watch-out via `ctx.ui.input` (appended verbatim to `task` / `contextCard`).
       3. `"Switch mode (Review Report-Only vs Build ⇄ Repair Loop)"` — toggles `review_only` vs `build_review` (prompting for `owns` / `checkCommand` defaults if switching to `build_review`).
       4. `"Stay Solo (0x coordination tax — cancel)"` — returns `{ kind: "solo" }`.
   - Register **`factory_propose`** tool in `index.ts`:
     - Parameters: `recommendedRecipe` (`"solo" | "review_only" | "build_review"`), `task` (verbatim user task), `reason` (1-sentence coordination-tax rationale), `estimatedTax` (e.g. `"~2.1x tokens, 2 parallel read-only lenses"`), optional `lenses`, `owns`, `checkCommand`, `builderModel`, `maxRepairs`.
     - If `recommendedRecipe === "solo"`, immediately return `{ content: [{ type: "text", text: ... }], details: { decision: "solo" } }` without opening a modal.
     - If a run is already active, return busy notice.
     - Otherwise run `alignAndBuildRunInput` in TUI (`unavailable` structured result if non-TUI); if user confirms launch, start the background `FactoryEngine` run (wiring completion `pi.sendMessage` steer just like `factory_run`) and return `{ decision: "launched", runId, runDir }`; if user picks Solo/Esc, return `{ decision: "solo" }`.
   - Upgrade **`/factory` command** in `index.ts`:
     - `/factory` (bare) or `/factory launch`: if no run is active (or user wants a new run when prior run settled), open `alignAndBuildRunInput` quick launcher! (If `/factory` bare is run while a run *is* currently `"running"`, show `statusText()` notification so active runs aren't interrupted accidentally; `/factory launch` explicitly reports busy if running).
     - `/factory review [notes...]` and `/factory build [notes...]`: run `alignAndBuildRunInput` pre-seeded with `mode: "review_only"` or `"build_review"` and verbatim `[notes...]` (prompting via `ctx.ui.input` for task if `build` has empty notes) and launch!
     - Preserve `/factory status`, `/factory surface <mode>`, `/factory clear`, `/factory abort`, and argument completions for all subcommands.

4. **Skill & Prompt Templates (`skills/factory/SKILL.md`, `prompts/factory-review.md`, `prompts/factory-build.md`):**
   - `skills/factory/SKILL.md`: Valid YAML frontmatter (`name: factory`, `description: ...`). Documents the 7-Pattern Coordination-Tax Decision Flowchart (Stay Solo default for small/sequential/<45%-headroom edits; `review_only` for medium/high-stakes verification; `build_review` for autonomous build+gate+specialist review; upcoming `council` and `parallel_lanes`), verbatim instruction rule (Pattern 6: never paraphrase user requirements), and how to use `factory_propose` vs `factory_run`.
   - `prompts/factory-review.md` & `prompts/factory-build.md`: Concise Pi prompt templates (`description:` frontmatter) that inspect git state + session context, align with the user on focus/lenses if ambiguous, and invoke `factory_run` with the user's verbatim words.

5. **Tests (`tests/slice1.test.ts`):**
   - `runStructuralRecon`: extracts real TS/JS declarations with line numbers, caps lines/bytes, ignores `node_modules`/`.git`, refuses symlinks pointing outside the repo root, and handles non-git or unborn repos safely.
   - `FactoryEngine` `autoRecon`: populates `packet.contextCard` when omitted, skips when explicit `contextCard` or `autoRecon: false` is passed, and renders `[✓ JIT Recon]` cleanly in `renderFactoryWidget` across `40..200` cols.
   - `withUiLock`: FIFO serialization across concurrent callers + rejection recovery (a throwing modal does not poison subsequent lock waiters) + `AbortSignal` cancellation while queued.
   - `factory_propose` & `/factory review` / `/factory build` / `/factory launch`: TUI 1-key launch, custom watch-out focus injection, Solo cancellation, non-TUI structured `unavailable` fallback, and `SKILL.md` / `prompts/*.md` existence & frontmatter check.
