# `pi-factory` V2 Design Brief — Durable Node/Edge Workflows, Ticket Swimlanes, Controlled Memory & `tmux` HITL

## 1. Locked Visual & UX Spec (from Interactive `v2.html` Workbench)

```text
V1:box-swimlanes | V2:split-accordion | V3:inline-container | V4:flow-tabs | V5:ready-card | V6:dual-wizard | V7:tri-ledger
```

*Inherits V1 baseline:* `D1:box-dag | D2:topbar | D3:urgency | D4:split | D5:hybrid | D6:sticky | G1:spacer` (`Alt+W` fold cycle, `Alt+Shift+W` Mission Control).

- **`V1:box-swimlanes`** — `/factory board` renders parent Epics as swimlane boxes (`┌─ Epic E1: ... ─┐`) containing horizontal 2D ASCII dependency wires (`[✓ E1-01] ──┬──▶ [! E1-03 %14]`), plus standalone research/backlog tickets below.
- **`V2:split-accordion`** — Master 2D Box-Swimlanes on the left │ Live Selected Ticket & Sub-Graph Detail on the right (degrading to inline accordion below `86` columns).
- **`V3:inline-container`** — In `/factory manager` Flow view, expanding a `[⊞ Sub-Graph]` node unfolds a double-bordered `╔══ ⊟ Expanded Sub-Graph ══╗` container directly beneath the parent workflow canvas so parent + inner loop stay visible together.
- **`V4:flow-tabs`** — Top Flow Tab Bar (`[● flow:sprint-1 · branch:main · 2 tmux] [◉ flow:research · read_research · %18]`) with cross-flow `! HITL` amber alert badges.
- **`V5:ready-card`** — Zero-token `session_start` in initialized repos renders a **3-line Ready Queue + Next Action Card** above the editor (`0` model calls, `<10ms` FS read; `0` lines in uninitialized repos).
- **`V6:dual-wizard`** — `/factory add-ticket` runs a pre-flight repo/duplicate check, then offers `[1 · Quick Basic Ticket (0 tokens)]` and `[2 · Grill-Me Scoped Ticket / Sub-Tree]`.
- **`V7:tri-ledger`** — 3-tier Controlled Memory Browser: **Provisional Inbox** (`[y] Settle [e] Edit [x] Decline`), **Settled Decisions/ADRs** (append-only with `superseded-by`), and **Verified Findings** (requiring `verifiedBy` proof).

---

## 2. Settled Grill Decisions (`Q1–Q14`)

- **Q1 (Unified in `pi-factory`):** Keep everything in `pi-factory` by elevating **Nodes, Edges & Sub-Graphs** as the core abstraction; V1's 4 modes (`review_only`, `build_review`, `council`, `parallel_lanes`) remain zero-ceremony built-in sub-graphs in uninitialized repos. *(James: "q1:A since if we think about it, its all nodes and edges, so creating the correct abstraction which i think we sort of have in v1 allows us to put it in pi-factory.")*
- **Q2 & Q6 (Pluggable `ProjectStore` + 3 Standard Presets):** Single typed `ProjectStore` interface (`tickets`, `deps`, `sprints`, `memory`, `workflows`, `checkpoints`) with 3 built-in presets (zero external npm deps; Node `v26.10.0` `node:sqlite` `DatabaseSync` verified):
  1. `git-hybrid` *(default)*: `.factory/tickets.jsonl` + `.factory/checkpoints/<flowId>.json` + `.factory/tickets/<key>-<name>.md` + `.factory/memory/{STATE,DECISIONS,FINDINGS}.md` (runtime PIDs/panes in gitignored `.factory/runtime/`).
  2. `sqlite-git`: `.factory/local.db` (`node:sqlite`, gitignored) synced to/from git-tracked `.factory/export.jsonl`.
  3. `trackercheck`: Direct adapter for `work/<epic>/tickets/NN-slug.md` + `decisions.md` + `findings.md` + `STATE.md`.
- **Q3 & Q8 (Declarative 4-Family Node DAG + Custom Sub-Graphs + Typed Artifact Handles):**
  - 4 node families: **Agent/Skill**, **Control/Iterator** (`ticket_loop`: `sequential` | `disjoint_parallel` | `sprint_filter`; `condition_gate`; `human_gate`), **Sub-Graph** (`.factory/subgraphs/*.json` + built-in presets), and **Memory** (`memory_read` / `memory_write`).
  - Edges carry compact typed **Artifact Handles** (`SpecRef`, `TicketBatch`, `WorktreeRef`, `VerdictRef`, `DecisionRef`, `MemoryPatch`), never raw transcripts.
- **Q4 & Q9 (Hybrid `tmux` Interactive Ticket Panes + Non-Blocking HITL):**
  - Ticket workers run as interactive `pi` sessions inside dedicated `tmux` panes (`factory:<repo>:<flow>`) on per-ticket scratch `git worktree`s, emitting structured JSONL sidecar telemetry (never screen-scraping).
  - If a ticket hits `NEEDS_YOU` or a human question, its `tmux` pane stays live so James can talk directly to that ticket's agent **without stalling the main Manager or independent disjoint sibling tickets**.
- **Q5 & Q7 (Zero-Token Board, Pre-Flight Guarded Intake & Sprints):**
  - `/factory board` (`Alt+Shift+W`), `/factory manager`, `/factory add-ticket` (pre-flight checks `.factory/` / tracker existence before writing; offers 0-token basic form + Grill-Me scoped ticket generator), and Backlog vs named Sprints.
- **Q10 (3-Tier Memory Discipline):** Tier 1 `state` (`auto` checkpoint), Tier 2 `finding` (`evidence-required`: date + `verifiedBy` cmd/test/`file:line`), Tier 3 `decision` (`provisional → human-settled`, append-only with `superseded-by`).
- **Q12 (Ticket `(key, name, kind)` Hierarchy vs Dependency DAG):**
  - Separates `parentKey?: string` (**rollup containment**: Epic `E1` → `E1-01` → `E1-01a`, parent never races its children for code edits) from cycle-checked `blockedBy: TicketKey[]` (**execution DAG**).
- **Q13 *(Provisional — settled by recommendation, verify during Council)*:**
  - `FlowRegistry` keyed by `flowId` with per-flow checkpoints/runtime and two isolation classes: `read_research` (concurrent anytime via store mutex) vs `branch_build(targetBranch)` (disjoint `Owns:` worktrees, serialized only at `<2s` live-branch integration mutex).
- **Q14 (First-Class `mockup_gate` ShowMe Node & Skill):**
  - Built-in `mockup_gate` node + `/factory mockup` command + `mockup` skill serving CSP-hardened loopback HTML comparators and recording locked spec strings straight into `DECISIONS.md`.

---

## 3. Core User Stories (`US-1` – `US-7`)

- **US-1 (Zero-Token Morning Triage):** Open `pi` in an initialized project → see the 3-line `V5:ready-card` immediately (`0` tokens, `<10ms`) → open `/factory board` to inspect `V1:box-swimlanes` and `V2:split-accordion` ticket details without running any LLM.
- **US-2 (Quick Bug / Idea Capture):** Pop into a project, run `/factory add-ticket`, pass the pre-flight check, and log a bug into `backlog` in 5 seconds (`0` tokens) — or switch to `[2 Grill-Me Scoped]` to refine an ambiguous feature into an Epic + dependency-wired child tickets.
- **US-3 (ShowMe Visual Design Gate):** Run a workflow containing `mockup_gate` (or `/factory mockup`) → compare candidate designs visually in browser → lock `D/V` spec tokens directly into `DECISIONS.md` and downstream tickets.
- **US-4 (Sprint Wave Execution & Non-Blocking `tmux` HITL):** Run `/factory manager --sprint sprint-1` → disjoint ready tickets fan out in scratch worktrees inside `tmux` panes → when `E1-03` pauses with a question in `%14`, `E1-04` keeps building/reviewing/merging in `%15`; James attaches to `%14`, answers the agent, and `E1-03` resumes cleanly.
- **US-5 (Cross-Session Durable Resume):** Close Pi (or reboot) mid-sprint → launch `pi` tomorrow → `FlowRegistry` reloads `.factory/checkpoints/<flowId>.json`, reconciles preserved scratch worktrees, and `/factory manager resume` continues from the exact interrupted node/wave.
- **US-6 (Concurrent Build + Research Flows):** Run a long `read_research` benchmark/literature flow alongside an active `branch_build` sprint flow, switching via `V4:flow-tabs` with zero git, checkpoint, or memory corruption.
- **US-7 (Agent-Composed Custom Workflows & Sub-Graphs):** Ask an agent to design a project-specific workflow (e.g. `repro-test → fix → benchmark-gate → cross-family-review`) saved under `.factory/subgraphs/` → static validator checks port types, acyclicity, and `Owns:` rules → pauses at preview gate before running.
