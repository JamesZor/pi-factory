---
name: pi-factory-agy
description: Orchestrate structured multi-model builds, cross-family reviews, parallel-lanes sprints, or 3-family councils via the `pi-factory` CLI from `agy` or a terminal.
---

> **GUARD — No Recursive Orchestration:** Never invoke `pi-factory` when `PI_FACTORY_DEPTH >= 1` (the CLI refuses with exit `7` / `RECURSION_GUARD`). If you are running as a builder, reviewer, or council seat inside a factory lane, work directly in the worktree and never shell out to `pi-factory`.

# pi-factory CLI Playbook (`agy`)

Use `pi-factory` when independent cross-family verification, parallel disjoint lanes, or a blind 3-family council justifies the coordination tax. Keep routine solo edits solo. Always pass user requirements **verbatim** via `--task`, `--task-file`, or `--spec` (positional task text is rejected with exit `2`).

## Preferred Economical Seats

| Role | Exact Model / Flag |
|---|---|
| Builder | `--builder cli:agy/gemini-4-neon-medium --builder-thinking medium` |
| Single Reviewer | `--lens correctness=openai-codex/gpt-6.3-astra:medium --reviewer-thinking medium` |
| 3-Family Council | `--seat openai-codex/gpt-6.3-astra:medium --seat cli:agy/gemini-4-neon-medium --seat cli:agy/claude-opus-5-5-medium` |

## Align-Before-Spend Workflow (`--preview` → `--expect-plan`)

1. **Preview first (zero side effects):** Run `pi-factory <council|review|build|lanes> --preview ...` (`--dry-run` alias). Creates zero run directories and prints a 78-col ASCII plan + `planHash` (`--format json` for structured output).
2. **Confirm plan & scope:** Share the seat plan, `owns`, and `check` command with the user before spending tokens. For `lanes` (2–8 disjoint lanes) or complex runs, pass `--spec <file.json>` (`--spec -` for stdin). Mixing `--spec` with any inline run flag exits `2` (`SPEC_FLAG_CONFLICT`).
3. **Execute with plan lock:** Re-run with `--expect-plan <sha256>` in the background via `run_command` (without `--preview`). Use `schedule(..., TimerCondition: 'any')` for 2–3m milestone check-ins and print the 78-col ASCII flow diagram at each stage transition.

### Copy-Pasteable Commands

```bash
# 3-Family Council (works anywhere, even outside Git)
pi-factory council --preview --task "<verbatim question>" \
  --seat openai-codex/gpt-6.3-astra:medium \
  --seat cli:agy/gemini-4-neon-medium \
  --seat cli:agy/claude-opus-5-5-medium

# Cross-Family Review of current working tree
pi-factory review --preview \
  --lens correctness=openai-codex/gpt-6.3-astra:medium --reviewer-thinking medium

# Build ⇄ Review loop (isolated worktree)
pi-factory build --preview --task "<verbatim task>" \
  --builder cli:agy/gemini-4-neon-medium --builder-thinking medium \
  --lens correctness=openai-codex/gpt-6.3-astra:medium --reviewer-thinking medium \
  --owns src/ --check "./scripts/check.sh"

# Parallel Lanes (requires --spec JSON v1 with 2..8 disjoint lanes)
pi-factory lanes --preview --spec /tmp/lanes-spec.json
pi-factory lanes --spec /tmp/lanes-spec.json --expect-plan <64-hex-planHash>
```

Common flags on all commands: `--cwd <dir>`, `--format <ascii|json>`, `--out <path>` (refuses symlinks), `--live-interval-ms <n>` (run modes, default `5000`).

## Capability Matrix

| Context | Commands |
|---|---|
| Works anywhere (non-Git OK) | `council`, `runners` (`status\|sync\|metrics\|note`), `inspect [runId]` |
| Requires Git repo (exit `7` otherwise) | `build`, `review`, `lanes`, `prune`, `init` |
| Requires `.factory/` (exit `6` otherwise) | `board`, `sprint`, `ticket`, `decision` |

## Exit-Code Action Table

| Exit | Constant | Meaning & Required Action |
|---:|---|---|
| `0` | `OK` | Verified / succeeded (`inspect` always exits `0` on read). Run `pi-factory inspect` if needed, verify mechanical gate, commit locally. |
| `1` | `ERROR` | Runtime/internal error. Inspect run logs and state via `pi-factory inspect`. |
| `2` | `USAGE` | Invalid flags, positional task text, malformed `--spec`, or `--spec` + inline flag conflict. Fix invocation/JSON and retry. |
| `3` | `NEEDS_YOU` | Triage required (`max_repairs`, `plan_changed`, `check_failed`, `parse_error`, `worktree_conflict`). Run `pi-factory inspect`: for narrow reproducer-backed P0/P1s in a preserved worktree, extract & apply a surgical fix + regression test; for architectural issues or scope drift, escalate to the user. |
| `4` | `QUOTA_BLOCKED` | Quota or cooldown block (`SeatPlanError` or `quota_paused`). Run `pi-factory runners status`, pick an alternate healthy family, or wait. |
| `5` | `BUSY` | Active repo lease conflict. Run `pi-factory inspect` to identify the active PID/run; wait for it to finish or resolve stale state. |
| `6` | `NOT_FOUND` | Missing `runId`, ticket, file, or uninitialized `.factory/`. Verify ID/path or run `pi-factory init`. |
| `7` | `REFUSED` | Recursion guard (`PI_FACTORY_DEPTH >= 1`), non-Git directory for Git-only command, unsafe `--out` symlink, or human-only op. Stop and obey the rule. |
| `130`/`143` | `SIGINT`/`SIGTERM` | Interrupted run. Inspect partial state (`pi-factory inspect`) and run `pi-factory prune` when done. |

## V2 Tracker & Human-Only Decision Settlement

```bash
# Initialize & inspect board
pi-factory init [--preset git-hybrid|sqlite-git|trackercheck]
pi-factory board [--sprint <id>] [--status <draft|ready|in_progress|needs_you|review|done>]

# Sprints (terminal status is ALWAYS 'completed', NEVER 'closed')
pi-factory sprint list
pi-factory sprint upsert --id <id> --name "<name>" [--goal "<g>"] [--status planned|active|completed]
pi-factory sprint close <id> [--expected-rev <n>]

# Tickets (use --expected-rev for optimistic concurrency)
pi-factory ticket list [--sprint <id>] [--status <s>]
pi-factory ticket show <key>
pi-factory ticket upsert --key <k> --name <n> --title "<t>" [--kind feature] [--sprint <id>] [--owns <p>] [--expected-rev <n>]
pi-factory ticket move <key> --status <draft|ready|in_progress|needs_you|review|done> [--expected-rev <n>]

# Decisions (agents may ONLY list or propose — settlement is human-only)
pi-factory decision list [--status provisional|settled|rejected]
pi-factory decision propose --title "<title>" --text "<proposal>" [--ticket <key>] [--flow <id>]
```

- **Human-only settlement:** Never attempt `decision settle` or `decision reject` (refused with exit `7` / `HUMAN_ONLY_SETTLEMENT`). Present proposals to the user so the human settles them.

## Project-Local Workflows (`read_research`, E5)

E5 project-local workflows (`pi-factory workflow <action>`) are **artifact-only** (`read_research`: no checkout writes or branch publishing — distinct from `branch_build` ticket publishing via `/factory land`). Run `pi-factory help workflow` for exact syntax.

```bash
# Safe read-only diagnosis (allowed for agents)
pi-factory workflow list --format json
pi-factory workflow preview <workflowId> --rev HEAD --format json
pi-factory workflow status [flowId] --format json
```

- **Human-only workflow operations (hard rules):**
  - **NEVER** perform or automate `workflow approve` or `workflow reconcile` (including `keep_blocked`). Defer both to a human in an interactive TTY or Pi UI; approval is not a sandbox.
  - **NEVER** create, copy, modify, or forge approval receipts or tracked spec approvals.
  - **NEVER** manipulate PTYs, pipe stdin, or script `bundleSha256> ` / `confirm> ` prompts.
  - **NEVER** pass unattended flags (`-y`, `--yes`, `--force`, `--approve`, `--non-interactive`, `--noninteractive`, `--auto-approve`, `--skip-confirm`, `--bypass`, `--digest`).
  - **NEVER** bypass `PI_FACTORY_DEPTH` / recursion guards.
  - **NEVER** edit, delete, or truncate workflow state, `checkpoint.json`, receipts, slot files, or leases by hand.
- **Recovery diagnosis:** Report `effectiveStatus` vs `recordedStatus`, `teardown.state`, `retainedCapacity`, and whether an attempt is blocked on `child_still_alive` or `child_liveness_unknown` (missing-PID quarantine has no supported override). Remember: `status` is read-only and is **not** full execution authorization.

## Post-Run Hygiene

```bash
pi-factory prune --dry-run   # preview stale scratch worktrees & pi-factory/* branches
pi-factory prune             # clean up preserved scratch worktrees/branches safely
```

1. Run `pi-factory prune --dry-run`, then `pi-factory prune` once any needed worktree diffs are extracted.
2. Update affected tickets (`ticket move ... --expected-rev <n>`) and sprint (`sprint close <id>` → `completed`).
3. Verify the repo's mechanical gate, then commit locally on `main`. **NEVER `git push` unless the user explicitly asks.**
