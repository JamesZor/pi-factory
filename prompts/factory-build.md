---
description: Autonomous build ⇄ cross-family review loop via pi-factory (build_review)
argument-hint: "<task>"
---
Run a pi-factory build ⇄ review loop for this task.

Task (verbatim): $ARGUMENTS

1. Inspect git state cheaply (`git status --porcelain`, current branch, `git diff --stat`) and recall the decisions we made earlier in this session.
2. Infer `owns` (the paths the builder may change) and the mechanical `checkCommand` (`./scripts/check.sh` if executable, else `npm test` when package.json defines it). If the task, owns, or check is ambiguous, ask me ONE short question with recommended defaults first.
3. Call `factory_run` with `mode: "build_review"`, `task` set to the task above copied VERBATIM (never paraphrased; if empty, ask me for it), `owns`, `checkCommand`, `lenses` (`correctness`, plus `security` for boundary/process/IO work), and a ≤40-line `contextCard` with session decisions — or omit it to let JIT recon build one.
4. Do not poll. When the summary arrives, report VERIFIED or NEEDS YOU with the reason, open P0/P1 findings, and the builder session file.
