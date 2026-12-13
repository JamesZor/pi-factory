# `pi-factory` — Multi-Agent Orchestration, Durable Ticket Swimlanes & Controlled Memory for Pi

`pi-factory` is a standalone, zero-runtime-dependency **Pi 1.10+ package** combining:

1. **V1 Zero-Ceremony Ad-Hoc Orchestration** *(works in any repo with zero setup or repo files)*:
   - **`review_only`** — Parallel read-only cross-family specialist reviewers with `DIRTY_MUTATION` working-tree digest guards.
   - **`build_review`** — Isolated scratch `git worktree` builder → mechanical check gate → cross-family reviewers ⇄ bounded repair loop (`P0`/`P1` only).
   - **`council`** — 3- or 4-seat blind-anonymized cross-family Model Council (`Proposal A..D` + Borda ranking + clash-preserving synthesis + optional `ShowMe` HTML comparator).
   - **`parallel_lanes`** — `2..8` provably `Owns:`-disjoint scratch worktree lanes built concurrently, merged through a staging integration gate, and applied atomically.
2. **V2 Opt-In Durable Project Workflow & Ticket DAG** *(activated per repo via `/factory init`)*:
   - **Pluggable `ProjectStore` (3 built-in presets):** `git-hybrid` *(default)*, `sqlite-git` *(Node `v26` built-in `node:sqlite` `DatabaseSync` + `.factory/export.jsonl`)*, and native `trackercheck` *(`# NN: Title` + `**Field:**` bold headers)*.
   - **4-Node Graph Kernel & Non-Blocking `tmux` HITL:** Strictly acyclic `WorkflowSpec` / `SubGraphSpec` (`agent`, `gate`, `loop`, `memory`) over 6 typed `ArtifactHandle`s, `TmuxTicketRunner` + `worker-hook.ts` JSONL sidecar IPC (zero screen-scraping, zero `send-keys`), lazy rebase outside paused worker worktrees (`H0 → H1`), moved-base gate + delta re-review, and `git update-ref` CAS onto `refs/heads/factory/<flow>` + `/factory land`.
   - **3-Tier Controlled Memory & Read-Only `mockup_gate`:** Auto `STATE.md`, evidence-verified `FINDINGS.md` (`file:line` / attested command), human-settled `DECISIONS.md` (`provisional → settled` with supersession chains), and loopback HTML visual comparators (`/factory mockup`).
   - **Interactive V1–V7 TUI Overlays:** `<10ms` zero-token `V5:ready-card` at `session_start`, `V1:box-swimlanes | V2:split-accordion` (`/factory board`), `V6:dual-wizard` (`/factory add-ticket`), `V3:inline-container | V4:flow-tabs` (`/factory manager`), and `V7:tri-ledger` (`/factory memory`).

---

## Installation

Add `/home/james/Projects/pi-factory` to your Pi `packages` list in `~/.pi/agent/settings.json` (or install via `pi install /home/james/Projects/pi-factory`), then run `/reload` inside Pi.

Verify the full test suite (`574` tests across `103` suites):

```bash
./scripts/check.sh
```

---

## Command & Keyboard Quick Reference

### Global Shortcuts
| Shortcut | Action |
|---|---|
| **`Alt+W`** | Cycle live V1 Mission Control widget (`drawer` → `compact` → `hidden`) |
| **`Alt+I`** *(or `Alt+Shift+W`)* | Open `D4:split` V1 Run Overlay Inspector (`/factory inspect`) |
| **`Alt+M`** | Open V2 Project Swimlane Board (`/factory board`) |

### V1 Ad-Hoc Orchestration Commands *(Zero Repo Setup Required)*
| Slash Command / Tool | What It Does |
|---|---|
| `/factory` or `/factory launch [task]` | Open 1-key `D5:hybrid` alignment launcher (`Enter` launches, or customize lenses/mode) |
| `/factory review [notes]` | Run read-only cross-family review of current diff (`HEAD~1` when clean) |
| `/factory build [task]` | Isolated scratch-worktree builder → mechanical gate → cross-family review ⇄ repair |
| `/factory council [question]` | 3–4 seat cross-family architecture/design council with blind Borda ranking |
| `/factory lanes <task>` | Ask the agent to split `<task>` into `2..8` disjoint `Owns:` lanes (`parallel_lanes`) |
| `/factory inspect` | Open `D4:split` live run inspector (`1` Telemetry · `2` Findings/Clashes · `3` Actions) |
| `/factory resume [notes]` | Reattach a `needs_you` / `quota_paused` run’s preserved scratch worktree & session |
| `/factory status` \| `clear` \| `abort` | Show run summary, clear settled widget, or abort active run |
| `--track <dir>` *(flag on `/factory`)* | Opt-in post-settlement sync to `<dir>/{STATE,DECISIONS}.md` without full V2 init |

### V2 Project Workflow Commands *(Durable Across Sessions)*
| Slash Command | TUI Surface | What It Does |
|---|---|---|
| `/factory init [--preset <p>]` | `V5:ready-card` | Initialize `.factory/` (`git-hybrid` default, `sqlite-git`, or `trackercheck`) |
| `/factory board [--sprint <id>] [key]` | `V1:box-swimlanes` + `V2:split-accordion` | Open interactive Epic/DAG swimlane board + ticket brief inspector (`j`/`k`, `s` sprint filter, `f` status filter, `[`/`]` scroll, `r` reload, `q` close) |
| `/factory add-ticket` | `V6:dual-wizard` | Pre-flight guarded dual intake: **`[1] Quick Basic Ticket`** (0 tokens) or **`[2] Grill-Me Scoped Ticket`** (`--quick` & `--grill` CLI flags supported) |
| `/factory manager [flowId]` | `V3:inline-container` + `V4:flow-tabs` | Multi-flow tabs (`1..9`/`Tab`) with cross-flow `! HITL` badges + `Enter`/`Space` inline `╔══╗` sub-graph & per-ticket `%pane` drill-down |
| `/factory memory [inbox\|decisions\|findings]` | `V7:tri-ledger` | 3-tier Controlled Memory browser (`1`/`2`/`3`/`Tab`); in Tab 1 (`Provisional Inbox`), press **`y`** to human-settle, **`e`** to edit & settle, **`x`** to reject (or `/factory memory settle <id>`) |
| `/factory mockup <path.html>` | `mockup_gate` | Serve a repo-confined HTML workbench on `127.0.0.1:<port>/<token>` (read-only, CSP-hardened); lock chosen tokens via `/factory mockup lock <K1:v1 \| K2:v2>` |
| `/factory import <path.jsonl>` | — | Bulk-import `UpsertTicketInput` JSONL lines into the store |
| `/factory land [flowId]` | — | Fast-forward your target branch to a verified flow’s `refs/heads/factory/<flow>` ref |

---

## Model, Thinking & External CLI Routing

Every builder seat, reviewer lens, and council seat accepts:

- **Standard Pi `provider/model` IDs:** e.g. `cpro/claude-opus-5-5`, `cpro/claude-sonnet-5-5`, `openai-codex/gpt-6.2-sol`, `openai-codex/gpt-6.1-terra`, `google-ai-ultra/gemini-4-neon`, `google-ai-ultra/gemini-4-hydrogen`.
- **Per-seat thinking effort suffix (`:<thinking>`):** e.g. `correctness=openai-codex/gpt-6.2-sol:high`, `correctness=google-ai-ultra/gemini-4-neon:medium`, `security=cpro/claude-opus-5-5:xhigh` (`off | minimal | low | medium | high | xhigh | max`), plus `builderThinking` on `factory_run` (defaults to `"medium"`).
- **External CLI runners (`cli:claude` & `cli:agy`) for separate quota pools:**
  - `cli:claude` or `cli:claude/<model>` (`claude -p`)
  - `cli:agy` or `cli:agy/<model>` (e.g. `cli:agy/claude-sonnet-5-5-high`, `cli:agy/claude-opus-5-5-medium`, `cli:agy/gemini-4-neon-medium`)
- **Cross-Family Anti-Collusion & Quota Safety:** `build_review` and `parallel_lanes` automatically ensure reviewers come from a different model family (`anthropic` vs `openai` vs `google`) than the builder, and `429` / OAuth expiry pauses cleanly (`quota_paused`) preserving the exact builder session & scratch worktree — never silently downgrading models.

---

## V2 Quickstart Walkthrough

```text
1. /factory init --preset git-hybrid
   └─ Creates .factory/ and activates the 3-line V5:ready-card (<10ms, 0 tokens on startup).

2. /factory add-ticket
   └─ Choose [1] Quick Basic Ticket (0 tokens) for known bugs/chores, or [2] Grill-Me to scope a feature into leaf tickets with disjoint Owns: and blockedBy edges.
   └─ Or non-interactively:
      /factory add-ticket --quick --key E1-01 --title "Add rate limiter" --kind feature --owns src/limiter/,tests/limiter.test.ts

3. /factory board
   └─ Inspect Epic swimlanes, dependency wires, blocked vs eligible-ready leaves, and ticket briefs.

4. /factory mockup workbench/v2.html
   └─ Preview interactive HTML comparators (over SSH: ssh -N -L <port>:127.0.0.1:<port> user@host), click Copy Spec, then settle into DECISIONS.md:
      /factory mockup lock V1:box-swimlanes | V2:split-accordion

5. /factory memory
   └─ Review agent-proposed provisional decisions ([y] settle / [e] edit / [x] reject) and evidence-verified findings.

6. /factory manager  →  /factory land
   └─ Monitor concurrent branch_build (refs/heads/factory/<flow>) and read_research flows, drill into sub-graphs and live tmux worker panes, and fast-forward onto your branch when ready.
```

---

## Storage Presets Comparison

| Preset | Canonical Git-Tracked Files | Local Gitignored Cache | Best For |
|---|---|---|---|
| **`git-hybrid`** *(default)* | `.factory/ops.jsonl` (`merge=union`-safe Lamport op-log), `.factory/tickets/<key>-<slug>.md`, `.factory/checkpoints/<flow>.json`, `.factory/memory/*.md` | `.factory/runtime/ready-card.json` & flow IPC | Most repositories — zero binary files in Git, merge-friendly op-log + readable Markdown |
| **`sqlite-git`** | `.factory/export.jsonl` + `.factory/memory/*.md` | `.factory/local.db` (`node:sqlite` `DatabaseSync`, auto-rebuilt when `sha256(export.jsonl)` changes) | Large backlogs wanting local SQLite indexing without committing binary `.db` files |
| **`trackercheck`** | Native `work/<epic>/epic.md`, `work/<epic>/tickets/NN-slug.md` (`# NN: Title` + `**Status:**` bold fields, `≤4096`-byte brief cap), `decisions.md`, `findings.md`, `STATE.md` | `.factory/runtime/` | Existing `trackercheck` repos — edits native Markdown in place with zero YAML frontmatter |

---

## Documentation Map

- **`README.md`** *(this file)* — Operator quickstart, commands, shortcuts, model routing, and presets.
- **`ARCHITECTURE-V2.md`** — V2 4-seat Council synthesis, 4-node Graph Kernel, `TmuxTicketRunner` sidecar IPC protocol, lazy rebase (`H0 → H1`) + `git update-ref` CAS contract, multi-process locking, and 3-tier memory rules.
- **`ARCHITECTURE.md`** — V1 architecture (`review_only`, `build_review`, `council`, `parallel_lanes`, `ScratchWorktree`, `PiRpcRunner`, `ExternalCliRunner`).
- **`docs/v2-design-brief.md` & `workbench/v2.html`** — `Q1–Q14` Grill decisions, User Stories `US-1..US-7`, and the interactive Pi `dark.json` HTML simulator for `V1–V7` (`workbench/index.html` for V1 `D1–D6`).
- **`skills/factory/SKILL.md`** — Agent skill: 7-pattern coordination-tax decision flowchart + V1/V2 orchestration rules.
- **`skills/mockup/SKILL.md`** — Agent skill: building read-only Pi-themed HTML visual comparators for `mockup_gate` / `/factory mockup`.
- **`docs/work/STATE.md`** — Project completion & verification ledger.
