# `pi-factory` — Architecture & Design Specification

Status: Round 1–3 Grill Settled (2026-12-12) · Next Gate: Interactive TUI HTML Workbench (`:8765`).

## 1. Core Principles

1. **Respect the Coordination Tax (Solo by Default):** Grounded in Kim et al. (*Nature Mach. Intell.* 2026), CooperBench (`arXiv:2601.13295`), and Li et al. (`arXiv:2610.10263`), multi-agent orchestration hurts routine or tightly sequential edits once solo capability exceeds ~45%. `pi-factory` stays **0-overhead Solo** unless explicitly invoked or structurally warranted (disjoint parallel work, multi-family design council, or cross-family verification on changes that matter).
2. **Zero Night-Job Bureaucracy:** No mandatory multi-file Markdown ceremony in the target repo. Run state defaults to `~/.pi/agent/factory-runs/<repo-slug>/<run-id>/` (surviving `/compact`, `/reload`, and 5-hour quota resets with zero git tree noise), with opt-in `docs/work/` sync for multi-ticket epics.
3. **Deterministic Control Plane (`FactoryEngine`):** Automated transitions (`recon` → `build` → `<2s` mechanical check → `review_team` ⇄ delta repair loops) execute inside a deterministic TypeScript state machine with **verbatim user instructions + file-backed artifacts** (Pattern 6: zero middle-manager paraphrasing or inter-step parent-LLM token burn). The engine yields to the user / parent session *only* at HITL gates, Council clashes, `NEEDS YOU` escalations, or verified completion.
4. **Kill the Black Box:** Automated nodes run over Pi 1.10.0 `RpcClient` (`--mode rpc`), streaming live turn count, active tool + args, thinking phase, token/cost usage, loop round, and two-part epistemic status (`Code · reported` vs `Check · verified`) into a 3-tier TUI mission control (`"pi-factory"` `aboveEditor` widget + `ctx.ui.custom` Overlay Inspector).

---

## 2. Induction & Pre-Launch Alignment ("Launch Grill")

Three low-friction entry paths (`Q2`, `Q8`):

1. **Warm-Session Guided Launch Grill (`/factory <recipe> <notes>` or chat request):**
   - Leverages the parent session's already-warm prompt cache + `<1s` git inspection (`git status --porcelain`, `base...HEAD` diff stat/paths).
   - Presents **1–3 sharp `ask_user_question` alignment cards** with `(Recommended)` inferred defaults at the top (1-key Enter accepts defaults immediately):
     - *Scope & Mode:* e.g. dirty + branch diff · `Report findings only` vs `Auto-repair P0/P1 loop`.
     - *Lenses, Seat Count & Custom Focus:* inferred cross-family specialist lenses (`1..4`) + optional task-specific watch-outs.
     - *Thresholds & Isolation:* loop cap, severity threshold, or branch/worktree mode (plus full multi-round Grill Me on greenfield `design-build` runs).
   - Freezes a self-contained **Run Packet** (*verbatim user prompt + ≤40-line session Decisions/Context card + exact diff/file scope + aligned rules*) and hands execution to `FactoryEngine` via `factory_run`.
2. **0-Token Quick Composer (`/factory` or `/factory --quick`):**
   - Pure-TUI keyboard launcher to pick a preset recipe or spacebar-toggle composable blocks (`[x] Recon  [ ] Council  [x] HTML Gate  [x] Build⇄Verify  [x] Host Smoke`) with zero parent-LLM turns.
3. **Agent-Recommended Proposal (`factory_propose` tool + `skills/factory/SKILL.md`):**
   - Guided by the 7-pattern decision flowchart; renders a compact TUI confirm/tweak card showing proposed nodes, model routing, and coordination-tax estimate before spawning anything.

---

## 3. V1 Composable Building Blocks (`NodeSpec → Artifact + EpistemicStatus`)

1. **`recon` (`Q3`):**
   - `<1s` deterministic `ast-grep` structural outline at `HEAD` + optional targeted read-only code/web scout (`gemini-3.5-flash-lite` / `claude-haiku-5-5`).
   - Outputs a compact *Context, Signatures & Conflicts Card* feeding **Lead Defaults** (replacing stale upfront prose batch-scouting).
2. **`council` (`Q3`, `Q9`):**
   - Default 3 cross-family seats (`cpro/claude-opus-5-5`, `openai-codex/gpt-6.2-sol`, `google-ai-ultra/gemini-4-neon`), with Launch-Grill toggles for:
     - `[ ] Unanchored First Pass` (problem/stories before existing code/design),
     - `[ ] Minimalist Challenger Seat` (`cpro/claude-sonnet-5-5` / `gpt-6.3-astra` constrained to radical simplicity + Ousterhout *Design It Twice* breaking point).
   - **Blind Anonymized Critique & Ranking:** Proposals stripped to `Proposal A..D`; free-text critique required before ranking.
   - **Clash-Preserving Synthesis:** Emits *(1) Unanimous Rulings*, *(2) Traps Caught*, and *(3) Open Architectural Clashes* (routed to a `NEEDS YOU` human ruling gate rather than flattened), plus optional **`ShowMe` HTML Comparator** (`:8765`).
3. **`hitl_gate` (`Q3`, `Q11`):**
   - Modes: *Grill Q&A*, *Interactive HTML Workbench* (auto-served on LAN/Tailscale `:8765` with paste-back spec token), and *Real-Host Integration Smoke Gate*.
   - **Two-Step Smoke Gate:** *(a)* Automated non-mocked boot probe (e.g. headless `pi --mode rpc` with real user `settings.json` extensions/packages to detect hook/registration clashes), followed by *(b)* Interactive human A/B & runtime checklist (`Pass` → `VERIFIED`, or `Fail + Observation` → resumes the existing Builder session for bounded repair).
4. **`build` (`Q3`, `Q10`):**
   - Runs via `PiRpcRunner` (autonomous) or `InteractiveRunner` (`worker-live` in an owned `factory` tmux window). Preserves native `read`/`edit` tools on owned files.
   - Followed automatically by a **`<2s` Mechanical Gate**: unpiped check command `rc === 0`, `Owns:` file-scope verification, and ≤30-line shaped failure output before any LLM reviewer is dispatched.
5. **`review_team` (`Q3`, `Q5`, `Q10`):**
   - 1 Cross-Family Verifier (Pattern 1) or $K$ Parallel Specialist Lenses (Pattern 5).
   - **Dirty-Tree-Safe Digest Guard:** Hashes `git status --porcelain` + SHA-256 of modified/untracked files before & after every read-only seat so mid-session uncommitted edits are safely reviewable while any reviewer write trips `DIRTY_MUTATION`.
   - **Anti-"Onion-Peeling" Rules:**
     1. `reviewer.family !== builder.family` + cyber-filter-safe lens routing (*Correctness / Spec / State / Test-Honesty* → `openai-codex`; *Security / Secret-Boundary / Sandbox / Runtime-UX* → `google-ai-ultra` or `cpro`).
     2. Structured verdict bound to `head_sha`: findings tagged `P0`, `P1`, `P2`, `NIT`. **Only `P0`/`P1` block**; zero `P0/P1` with `P2/NIT`s resolves as **`APPROVED_WITH_NOTES`**.
     3. Repair briefs resume the *same* builder session targeting the **invariant & bug class** (repros as examples only).
     4. **Round 2+ Delta-Only Re-Review:** Inspects `git diff <prev_reviewed_sha>..HEAD` + open `P0/P1` ledger only.
     5. Hard cap of **2 repair rounds** before pausing in `NEEDS YOU`.
6. **`parallel_lanes` (`Q3`, `Q10`):**
   - Rejects overlapping `Owns:` globs at graph-freeze time; isolates each lane in its own `git worktree` + branch; runs post-join integration check on a staging merge branch before main-checkout merge.
7. **`best_of_n` (Schema Reserved for V1.1):**
   - $N$ competing worktrees scored by a pre-committed deterministic eval command.

---

## 4. Runners, Default Model Routing & Quota Resilience (`Q4`, `Q12`)

- **Runners:**
  - `PiRpcRunner`: Primary subprocess runner via `@earendil-works/pi-coding-agent` `RpcClient` (strict LF JSONL stream, `--no-extensions` + explicit tool allowlist, hard wall/idle/cost budgets).
  - `InteractiveRunner`: In-session dialogs/workbenches + dedicated owner-tagged `factory` tmux window for `worker-live`.
  - `ExternalCliRunner`: Poka-yoked `< /dev/null` fallback adapter for official `claude -p` and `agy -p --sandbox`.
- **Default Routing (`~/.pi/agent/pi-factory.json`):**
  - Builder: `cpro/claude-opus-5-5` (`high`)
  - Correctness / Test-Honesty Verifier: `openai-codex/gpt-6.2-sol` (`high`) *(auto-swaps to `cpro/claude-opus-5-5` when builder is OpenAI)*
  - Security / Sandbox / UX Reviewer: `google-ai-ultra/gemini-4-neon` (`high`)
  - Minimalist Challenger / Secondary Lens: `cpro/claude-sonnet-5-5` (`high`) or `openai-codex/gpt-6.3-astra` (`high`)
  - Targeted Scout: `google-ai-ultra/gemini-3.5-flash-lite` or `cpro/claude-haiku-5-5`
- **Quota / 429 / Auth Policy:** **Never silently downgrade.** Pause affected node in `NEEDS YOU (Quota/Auth)` with session ID preserved; offer 1-key *Retry/Resume*, *Switch to `ExternalCliRunner`*, or *Explicit model swap*.

---

## 5. TUI Live Surface & Standalone Package Layout (`Q7`, `Q13`, `Q14`)

- **TUI Integration:**
  - Widget key `"pi-factory"` (`aboveEditor`), active only during runs / pending sign-off.
    - **`Alt+W`**: Cycles *Compact Strip (1–2 lines) → Expanded Multi-Lane Drawer (4–8 lines) → Collapsed* (auto-surfaces on `NEEDS YOU`; avoids Pi 1.10.0's built-in `Alt+F` `cursorWordRight`).
  - **`Alt+Shift+W`** (or `/factory status`): Opens lock-serialized `ctx.ui.custom(..., { overlay: true })` Overlay Inspector.
  - Visual tokens & layout locked via Interactive HTML TUI Mockup Workbench (`workbench/index.html` on `:8765`):
    - **`D1:box-dag`** — Dedicated 2D boxed fork-join/loop schematic DAG canvas (`[✓ Recon] ─┬─▶ [● Sol · T4] ─┬─▶ [○ Smoke]`) above detailed telemetry rows on Expanded Drawer; bracketed streamlined fork-DAG (`[✓ Recon]─┬▶[✓Opus│●Sol:T4│●Neon:T5]┴▶[○ Verdict]`) on Compact Strip.
    - **`D2:topbar`** — Full-width thin top horizontal rule (`─`.repeat(width), semantic muted/warn/success colour matching the prompt bar aesthetic) cleanly separating chat responses above from the factory UI below (with runtime `/factory surface topbar|topbar-rail|rail|clean|shaded|framed` A/B toggle).
    - **`D3:urgency`** — Urgency-ordered seat rows (`NEEDS YOU` → `WORKING` → `DONE`) with `[model T#]`, live tool activity, tokens, elapsed time, and two-part epistemic status (`Code · reported` vs `Check · verified`).
    - **`D4:split`** — Responsive master-detail split Overlay Inspector (`Alt+Shift+F`, automatic narrow-terminal tab fallback `<86c`).
    - **`D5:hybrid`** — Warm-session inferred context banner + 1–3 guided `ask_user_question` launch alignment cards (1-key Enter to accept inferred plan).
    - **`D6:sticky`** — Completed run stays visible above editor until dismissed (`Esc` / `/factory clear`).
    - **`G1:spacer`** — 1 blank breathing row between the bottom of the widget and the violet editor top rule.
- **Package Structure (`~/Projects/pi-factory`):**
  - `package.json` (`pi-package`, `peerDependencies: "*"` on `@earendil-works/pi-{ai,agent-core,coding-agent,tui}` & `typebox`)
  - `extensions/pi-factory/{index,types,engine,context,store}.ts`
  - `extensions/pi-factory/runners/{pi-rpc,interactive,external-cli}.ts`
  - `extensions/pi-factory/ui/{widget,overlay,launcher,html-server}.ts`
  - `skills/factory/SKILL.md` & `prompts/*.md`
  - `tests/*.test.ts` (`node --test` + real-host `pi --mode rpc` smoke suite)
