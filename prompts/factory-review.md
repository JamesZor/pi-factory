---
description: Cross-family read-only review of the current changes via pi-factory (review_only)
argument-hint: "[focus or notes]"
---
Run a pi-factory cross-family review of my current changes.

My notes (verbatim): $ARGUMENTS

1. Inspect git state cheaply: `git status --porcelain`, `git diff --stat`, and `git log -1 --stat` if the tree is clean. Recall what we decided earlier in this session.
2. If the review focus or lenses are genuinely ambiguous (e.g. security-sensitive paths touched but no focus given), ask me ONE short question with a recommended default. Otherwise do not ask.
3. Call `factory_run` with `mode: "review_only"`, `task` set to my notes above copied VERBATIM (if empty, use: "Review the current changes for blocking P0/P1 issues."), `reviewBase` (set to `"HEAD~1"` or the relevant base branch when the working tree is clean), `lenses` (`correctness`, plus `security` when boundary/process/IO/git code or more than one file changed), and a ≤40-line `contextCard` holding session decisions — or omit `contextCard` to let JIT recon build it.
4. Do not poll. When the summary arrives, report the verdict, any P0/P1 with file:line, and the notes.
