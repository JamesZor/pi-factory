# Software Factory / Composable Agent Orchestration — Kickoff Brief

Created: 2026-12-12 (distilled from the `pi-cockpit` retro + Round 1 alignment).

## 1. Inspiration & Reference Anchors

- **Primary video:** CS Dojo — *7 agent orchestration patterns backed by research* (`https://www.youtube.com/watch?v=IA6tr2Vq-3s`), citations & prompts at `https://g.dev/ai/patterns`:
  - Core framing: **The multi-agent coordination tax** & **Flowchart for choosing the right pattern** (don't pay coordination overhead when a solo pass is better!).
  - **Pattern 1:** Separate builder and verifier
  - **Pattern 2:** Split work into parallel lanes
  - **Pattern 3:** Best of N with automated evals
  - **Pattern 4:** Council of models
  - **Pattern 5:** Team of specialist reviewers (focused on distinct concerns: security, concurrency, UX/runtime, etc.)
  - **Pattern 6:** Pass instructions verbatim (eliminate coordinator/middle-manager telephone game)
  - **Pattern 7:** Super team agent loop
- **James's prior experiments:** Recent **agy** and **Claude Code** sessions using council-of-models patterns, plus local orchestration artifacts (`~/.agents/skills/orchestrate/SKILL.md`, `~/.pi/agent/prompts/`, `~/.pi/agent/templates/workpacket.md`, `~/.pi/agent/extensions/subagents/`).

## 2. Concrete Retro Lessons from Building `pi-cockpit` (2026-12-12)

What actually worked and what broke when we ran a real Design → Build ⇄ Cross-Family Review loop (`gemini-4-neon` manager, `cpro/claude-opus-5-5` builder, `openai-codex/gpt-6.2-sol` reviewer):

1. **Grounding + external research upfront** caught 4 real local bugs before design started. Should be a first-class composable block.
2. **Design-tree grilling + interactive HTML workbench** (with exact `dark.json` colours, live toggleable options, scenarios, width slider, `Copy Spec`) was the highest-ROI human-in-the-loop gate.
3. **Cross-family review (`Sol 6.2` reviewing `Opus 5.5`) had massive catch rate** — surfaced real runtime, security, and concurrency bugs the builder was blind to.
4. **Pain points to solve in the new package:**
   - **20-minute black box:** While `footer-builder` ran, James had no visibility into active phase, turns, tool calls, or loop progress.
   - **4 review loops ("peeling the onion"):** Without an upfront pre-build checklist / specialist focus + a severity threshold (blocking critical/important vs non-blocking doc nits), review dragged across 4 cycles (the 4th triggered `REQUEST_CHANGES` over a 1-line README nit).
   - **Mocked tests missed real-host integration:** Isolated unit tests (47/47) didn't catch `@sreetej510/pi-usage` overwriting `setFooter` during real multi-extension `session_start`, nor how `shaded` looked against the real editor bottom border. Real-host smoke testing + live A/B toggles belong as explicit gates.

## 3. Aligned Direction (Round 1 Settled Decisions)

- **Q1 — Core Goal & Induction:**
  - Not for every task (respect the coordination tax).
  - A framework + skill/command that lets **James quick-select OR the agent recommend** when to apply a structured multi-agent workflow and *which* components fit the task.
- **Q2 — Packaging:**
  - **New standalone companion package** (do NOT fork `agent/extensions/subagents/` directly). Keep transport/runner separate from workflow orchestration, graphs, and UI.
- **Q3 — Live Process Display (TUI-first):**
  - Live **expandable TUI widget/interface inside pi** (similar zone to `subagent-status`), showing active method, composed graph/steps, loop iteration, completed steps, current task/activity, and expandable detail view.
  - Use an **interactive HTML design mockup workbench** during the design phase to visually compare TUI graph layouts before building!
- **Q4 — Composable Building Blocks (Abstract + Defaults):**
  - Abstract enough to apply at any level and **dynamically compose** only the components needed for the task, while offering sensible default recipes.
  - Core composable primitives to explore:
    - Research / recon loop
    - Human-in-the-loop gates (grill-me Q&A, HTML design mockup / approval)
    - Build ⇄ Verifier / **Team of Specialist Reviewers** loop (distinct focus lenses + severity thresholds + max loop budget)
    - **Council of Models** (multiple model families weighing in independently + synthesis)
    - Parallel lanes / Best-of-N with automated evals
    - Verbatim instruction handoff (no lossy middle-manager summaries)
    - Real-host integration smoke gate
- **Q5 — Hybrid Execution Transport:**
  - **Pi RPC / structured JSON** for automated nodes (researchers, councils, specialist reviewers, autonomous builders) so the TUI graph gets live telemetry (current tool, turn #, elapsed, structured JSON verdicts — killing the black box!).
  - **Live / interactive mode** (parent session or tmux pane) for human-in-the-loop nodes (grilling, design sign-off, steerable `worker-live`).
- **Q6 — First Step in the Fresh Session (Recon before Round 2 Grilling):**
  1. Fetch & digest `https://g.dev/ai/patterns` (and relevant external open-source orchestration harnesses).
  2. Inspect local assets: `~/.agents/skills/orchestrate/`, `~/.pi/agent/prompts/`, `~/.pi/agent/templates/workpacket.md`, `~/.pi/agent/extensions/subagents/`, and Pi 1.10.0's RPC mode docs (`docs/rpc.md` / `docs/sdk.md`).
  3. Mine James's recent **Claude Code** and **agy** sessions (SQLite store at `~/.gemini/antigravity-cli`, Claude sessions under `~/.claude/projects/`) for the council-of-models and factory workflows he's already been prototyping organically.
  4. Synthesize findings → run Round 2 Grill Me session → build interactive HTML TUI-mockup workbench → build & cross-family review!
