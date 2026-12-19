# E5 — Project-local workflows

**Status:** ready-for-tickets

Sprint `v2-stage2-extensibility` · branch `feat/e5-project-local-workflows` · baseline `c4a4bc3` (793 tests, 162 suites). The native factory tracker is authoritative for ticket state. This is a design for review, not permission to launch or merge.

## Problem statement

A downstream project can describe a typed graph, but cannot run its own proposer, smoke check and verifier through the existing ticket bootstrap. It needs parallel cheap work without competing for a scarce verifier or paying twice after a crash. A tracked approval record alone cannot establish that the operator approved the code that is about to run.

## Solution

Extend the existing graph engine with an artifact-only workflow entrypoint. The project supplies declarative specs, scripts and prompts; the operator controls approvals, programs, agent roles and resource limits. No repository code loads into the manager process.

```text
preview -> human approval -> run/resume pinned bundle
                              |
               +--------------+--------------+
               v                             v
           propose A                     propose B
               |                             |
             smoke                         smoke
               | pass                        | pass
           verify A  <--- one shared ---> verify B
               |          slot               |
               +----------> report <---------+
```

A smoke rejection contributes a recorded rejection to the report without a verifier invocation. A process error is not a scientific rejection. The project, not the engine, defines the report and scoring.

## User stories

1. As a project author, I can describe typed stages and bounded refinement without modifying the factory.
2. As an operator, I can see all executable inputs and limits before consenting, and know when approval is stale.
3. As a runner owner, I control the model, executable and capacity used by a project role.
4. As a researcher, I can run independent proposals together while two processes respect one shared verifier slot.
5. As an operator, I can inspect, cancel and resume a flow without rerunning completed work or guessing whether a costly attempt finished.
6. As a maintainer, I can verify the whole feature in a separate mock project before merging.

## Implementation decisions for the draft

- Keep the four node families. Add declarative agent and command-gate adapters, declared size-bounded `x-*` file types with exact edge matching, and a structured `VerdictRef`. Reuse the validator, executor, store interfaces and runner registry. Restrict adapters to `read_research`; no checkout writes or publication. Preserve existing built-ins, ticket loops and all storage presets.
- Keep the graph acyclic. Support static parallel branches, sequential by default, and bounded repeat with typed carry, an early-stop verdict and at most eight iterations. Bound total expansion. Define rejection, skipped dependencies and join behavior before implementing scheduling.
- Resolve only the reachable bundle from a committed snapshot. Refuse dirty referenced files and unsafe paths. Bind approval to repository identity, launch revision, reachable specs, exact scripts, prompts, adapter declarations and effective capabilities. Bind input hashes to the run. Execute private copies, not live checkout paths. Never trust a checkpoint as authority.
- Require existing spec approval checks **and** a local receipt outside version control for adapter execution. Preview first and confirm interactively as a human; no agent-facing approval, unattended confirmation or test-only bypass. Invalidate on drift before any adapter starts. Node scripts by default; other programs require trusted opt-in. No shell interpolation. This is not a sandbox against hostile approved code or another process running as the same user.
- Share named capacity across processes and linked worktrees of one repository, default one per name. Record intent and ownership before admitting work. Do not reclaim on manager death alone. Persist verified results before releasing dependents. Block on uncertain effects until reconciled; only explicitly proven replay-safe attempts may retry. Cancellation stops admissions and tears down managed children before safe release.
- Provide list, preview, interactive approval, run, status, cancel and resume through the operator surfaces. Keep the headless CLI free of Pi runtime imports. The mock project must exercise the same launch and confirmation code as a real operator.

## Testing decisions

Start with the existing graph, loop, store, CLI and crash-recovery test patterns. Each ticket adds focused observable tests and passes `./scripts/check.sh`. The release gate is a black-box test of the installed-style CLI in a temporary Git repository with isolated home/config, deterministic fake runners and a simulated verifier. No paid models, network, SSH or scientific workloads in tests.

Require reproducible report contents and hashes, smoke rejection without verifier work, overlapping proposers, exactly one active verifier across two flows, no launches after forged approvals or drift, confined outputs, safe cancellation, clean restart and explicit handling of an uncertain attempt. Use synchronization barriers and durable counters, not sleep-based timing guesses. Re-run the full suite on the integrated branch and present evidence to James before any merge to main.

## Out of scope

No downstream edits, live cluster or queue, scientific logic, dynamic plugins, unbounded loops, arbitrary shell strings, host-wide scheduler, new runtime dependencies or branch-publishing adapters. Do not change the council parser as part of E5.

## Further notes

James's scope and design selections:

> 1. Reusable workflow engine + local proof (Recommended)
> plus some test in order to make sure it correct ( like mock project ) before we merge to main

> 1. Opus architecture + Astra recovery (Recommended)

Council `20261219-201841-8456f5` stopped at `NEEDS_YOU` because Sonnet repeated its ranking under `critiques._note`. Independent replay using the stock parser and Borda scorer: D/B/A/C = 8/6/4/0 on the three accepted ballots; 11/7/6/0 dropping only that redundant field from the fourth. Original run unchanged. D = Opus, B = Astra, A = Neon, C = Sonnet.

Factory route: `cli:agy/gemini-helium-high` builds in isolation, `cpro/claude-opus-5-5:high` reviews after the gate. At most two repairs; stop on unresolved blockers or quota issues. No silent model substitution. Review the ticket graph and commit the planning files on the feature branch before dispatch.
