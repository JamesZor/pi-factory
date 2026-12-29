# Build plan

Finish [LAPTOP-CHECKS.md](LAPTOP-CHECKS.md) first. The reasons and code locations are in [REPORT.md](REPORT.md).

Use fake `claude` and `codex` programs in the automated tests, so they need no login and cost nothing.

## Stage 1: review and council

### 1. Tests that run without pi
- Add a `check:work` command for tests that do not need pi.
- Move the engine and worktree tests out of files that import pi's UI, so they can run at work too.
- Ignore Node 22's SQLite warning if Node 22 must be supported.

**Done when:** it passes with an empty home folder and no pi or `agy`, and covers the engine and worktree code.

### 2. Work profile
- Add `PI_FACTORY_PROFILE=work`, which registers only Claude and Codex.
- Add `PI_FACTORY_HOME` for all saved state. The existing specific variables still take priority.
- Stop with an error for any unknown or disallowed model. Never substitute a different runner.
- Let the council use exactly the seats configured. Require Git for all three modes.

**Done when:** no preview shows a pi, `agy` or Google seat, an unknown model exits non-zero, and nothing is written to `~/.pi`.

### 3. Support for a third backend (done 2026-12-29)
- Replace every "Claude or else `agy`" check with one that handles each backend by name.
- Give Codex its own family (OpenAI), quota record and blind-voting name filter.

**Done when:** plain `cli:codex` and `cli:codex/<model>` are both treated as OpenAI, and the existing Claude and `agy` tests still pass.

### 4. Codex worker (done 2026-12-29)
- Build it as described in the report, using made-up JSONL in the same format as the laptop check output. Never commit the raw output.

**Done when:** tests cover success, resume, logged out, quota reached, failed turn, cut-off output, timeout and a 200 KB prompt.

### 5. Claude worker fixes (done 2026-12-29)
- Send prompts on stdin, stream output, and pass the effort level properly.

**Done when:** a 200 KB prompt arrives intact, a long run that keeps streaming is not killed, and `cli:claude/opus:high` runs `opus` at high effort.

### 6. Skills and first real runs
- Write one short skill, installed in `~/.claude/skills/` and `~/.agents/skills/`.
- Name it `cross-model-review-build-council`. By default, recent Codex versions show the model only skill names and locations, not descriptions.
- Steps: preview, show the models and permissions, wait for approval, run with `--expect-plan`, explain the result.
- Until stage 2 is finished, the skill must refuse `build`.

**Done when:** a real review finds a planted bug, a real council finishes, and neither changes the repo.

## Stage 2: build

Only start this if unattended edits are approved.

### 7. Safe build permissions
- Add a setting for the Claude builder's mode, defaulting to `acceptEdits` in the work profile.
- Show the mode in the preview and include it in the plan hash.
- Always use a separate worktree. Never fall back to editing the live checkout.

**Done when:** `bypassPermissions` is never used by default, and changing the mode after approval stops the run.

### 8. Stop on empty builds
- If the builder changed nothing, stop with `needs_you` and list any denied actions.

**Done when:** a fake builder with denied edits can no longer finish as `VERIFIED`.

### 9. First real build
- Try it in a throwaway repo, including one failed check that needs a repair.

**Done when:** the repair resumes the same session, the other vendor reviews it, and only approved changes reach the checkout.

## Later, if useful

- A `doctor` command that runs the laptop checks
- JSON schemas for verdicts
- A manual approval step before changes are applied
- Resuming a stopped run from the command line
- Native Windows support
