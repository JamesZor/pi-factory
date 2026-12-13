---
description: Build disjoint parallel lanes concurrently via pi-factory (parallel_lanes) with a staging integration gate
argument-hint: "<task to split into disjoint lanes>"
---
Run a pi-factory `parallel_lanes` build for this task.

Task (verbatim): $ARGUMENTS

1. If the task above is empty, ask me for it. Inspect git state cheaply and recall decisions settled in this session.
2. Split the work into 2..8 lanes, each `{ id, task, owns }`. Lane ids match `[A-Za-z0-9._-]+` and are not `build` or `staging`. Every lane's `owns` must be DISJOINT from every other lane: no shared path, and no lane owning a file or directory that is an ancestor of another lane's path (e.g. `src` vs `src/a.ts` collides). If the work cannot be split cleanly, recommend `build_review` instead.
3. Call `factory_run` with `mode: "parallel_lanes"`, `task` copied VERBATIM, `lanes`, the top-level integration `checkCommand` (`./scripts/check.sh` if executable), optional per-lane `checkCommand`/`builderModel`/`lenses`, and optional `trackDir` only if I asked for repo tracking.
4. Do not poll. When the summary arrives, report per-lane outcome, the staging gate result, and any `lane_owns_overlap` witness path or preserved worktrees.
