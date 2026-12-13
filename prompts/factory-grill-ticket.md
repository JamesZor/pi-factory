---
description: Grill-Me ticket scoping (1-2 rounds) → one leaf ticket or an epic + sub-tickets for /factory add-ticket
argument-hint: "<seed idea>"
---
Scope a new pi-factory ticket (or small sub-tree) with a focused Grill-Me session. Keep it to **1–2 question rounds**; do not turn it into a full spec interview.

Seed idea (verbatim): $ARGUMENTS

## Rules

1. Read the project context below first. Never ask about something the repo or the ticket list already answers.
2. Ask the fewest, highest-leverage questions, each with a recommended default, then converge. Round 1 covers goal and boundaries; round 2 (only if needed) covers dependencies and verification.
3. Do not edit any files and do not write tickets directly. Your only output is the final `/factory add-ticket --quick ...` command(s) (or a JSONL file for `/factory import`) for the human to run.

## What to settle

- **Goal** — one or two sentences: the observable outcome, and what is explicitly out of scope.
- **Owns** — exact repo-relative path boundaries (files or directories) this work may touch. They MUST be disjoint from the `Owns:` of every active (non-done) ticket listed below; if overlap is unavoidable, make the new ticket `blockedBy` the overlapping one instead of sharing paths.
- **blockedBy** — existing ticket keys that must be `done` first. Use only keys that exist in the context below, or keys created earlier in this same batch. Never create cycles.
- **Verification** — concrete acceptance criteria plus the mechanical check. The project context lists a *suggested* check command that was merely discovered in the repo. A command documented by the project (AGENTS.md, README, docs, existing ticket briefs) or confirmed by the human ALWAYS takes precedence; use the suggestion only after confirming it with the human. Never invent, replace or weaken the project's agreed check command; if none is evident, ask one question rather than guessing.
- **Requested constraints** — if the project context lists constraints from command flags (key, kind, `blockedBy`, `Owns`), keep them in the emitted tickets unless the human changes them.
- **Shape** — emit ONE leaf ticket when the work fits a single disjoint `Owns:` set and a single check run. Otherwise emit an **epic plus sub-tickets**: the epic first, then children with `--parent <epic>`, each with its own disjoint `Owns:` and wired `--blocked-by` dependencies.

## Output format

Emit commands the human can paste. Quote values containing spaces; lists are comma-separated with no empty items.

```
/factory add-ticket --quick --kind epic --key E7 --title "..." --sprint backlog --description "Goal: ... Verify: ..."
/factory add-ticket --quick --kind feature --parent E7 --key E7-01 --title "..." --owns path/a,path/b --blocked-by E6-02 --sprint S3 --description "Goal: ... Verify: ./scripts/check.sh"
```

For larger trees, write one JSON ticket object per line instead and tell the human to run `/factory import <path.jsonl>`.

Unknown flags and empty list items are rejected by the command, so use exactly these flags: `--quick --key --title --kind --parent --sprint --blocked-by --owns --description`.
