# Using pi-factory at work with only Claude and Codex

**Status (2026-12-29):** research finished, nothing built. The next step is to run the [laptop checks](LAPTOP-CHECKS.md) on the work laptop.

## Files

| File | Use it for |
|---|---|
| [LAPTOP-CHECKS.md](LAPTOP-CHECKS.md) | What to ask IT and what to run first |
| [REPORT.md](REPORT.md) | Recommendation, evidence and risks |
| [PLAN.md](PLAN.md) | Tickets, in build order |
| [FALLBACK-SKILL.md](FALLBACK-SKILL.md) | Draft skill to use if custom Node tools are not allowed |
| [council-report.md](council-report.md) | Raw output from the five-model council |
| [council-winning-proposal.md](council-winning-proposal.md) | The top-ranked proposal, in full |

## Start here on the work laptop

1. Get approval for the questions at the top of `LAPTOP-CHECKS.md`. Do this before cloning, because this is a personal repo.
2. Clone the repo and open it in Claude Code.
3. Paste this:

> Read `docs/work/claude-codex-cli/README.md`, then `LAPTOP-CHECKS.md`, `REPORT.md` and `PLAN.md`. Do not write code yet. Go through the laptop checks with me, record the results in `LAPTOP-RESULTS.local.md`, then tell me which path in `PLAN.md` applies. Never work around a company policy block. This repo is public, so never commit or push anything about my employer, its code or its policies.

**This repo is public.** `*.local.md` files are ignored by Git, so your results stay on the laptop. Check with work before publishing any code you write there.

## Decided by James (2026-12-29)

- The first version covers `review`, `build` and `council`. Parallel lanes, the ticket tracker, workflows and the pi TUI are out.
- Runs can be started from both Claude and Codex, through one shared CLI and a thin skill for each.
- This stage produces a report and handoff files, with no code changes.
- Claude on the work laptop may review the repo and build its own version, so treat the plan as a recommendation.
- `agy` was used for the research only. It is not part of the work setup.

## Still open

| Question | Recommendation |
|---|---|
| Is a custom Node tool allowed at work? | Ask IT. If not, use the fallback skill. |
| Are unattended edits allowed? | Run the checks. If not, use review and council only. |
| Which CLI builds by default? | Decide after the checks. Prefer Codex if its `workspace-write` sandbox works, otherwise Claude in `acceptEdits`. |
| How are live runs started? | From a normal terminal at first. Start them inside Claude or Codex once nested runs are shown to work. |
| How many council seats? | Two (one Claude, one Codex). Use four, split evenly, when the ranking matters. |
| Should a verified build be applied automatically? | Keep the current guarded behaviour unless work requires a manual approval step. |

The council listed 25 disagreements. They are mostly these questions repeated by different seats.
