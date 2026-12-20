# E5-07b: Deliver skipped verifier outcomes to real report adapters

**Blocked by:** E5-07a
**Owns:** `extensions/pi-factory/v2/types.ts`, `extensions/pi-factory/v2/workflow/contracts.ts`, `extensions/pi-factory/v2/workflow/scheduler.ts`, `extensions/pi-factory/v2/workflow/attempts.ts`, `extensions/pi-factory/v2/workflow/artifacts.ts`, `extensions/pi-factory/v2/workflow/command.ts`, `extensions/pi-factory/v2/workflow/agent.ts`, `extensions/pi-factory/v2/workflow/manager.ts`, `tests/v2-e5-branch-outcomes.test.ts`, `tests/v2-e5-manager.test.ts`, `tests/v2-e5-scheduler.test.ts`, `tests/v2-e5-artifacts.test.ts`, `tests/v2-e5-command-slots.test.ts`, `tests/v2-e5-agent.test.ts`

## What to build
Make one unchanged workflow produce a report for every combination of accepted and rejected proposals. Only verified smoke passes start verifiers. An infrastructure failure is never a scientific rejection.

## Context card
Council 20261220-111753-b74e86; read docs/work/e5-project-local-workflows/spec.md. The existing manager pilot omits verify_b -> report. Adding both verifier ports with onSkipped: pass_outcome fails staging whenever either verifier was skipped. Trace evaluateIncoming -> executeLeafNode -> real adapter -> stageAttemptInputs, not fake fallbackHandlers.join.

## Acceptance Criteria
- [ ] Preserve typed BranchInputOutcome across adapter requests, input manifest/agent framing and attempt identity. Supply verified present artifacts and explicit skipped outcomes with reason and rejecting verdict where available. Stage only genuinely present files. Never fabricate a successful artifact, silently accept a missing required input or accept caller-forged skip data. Preserve default skip semantics.
- [ ] Run a real manager with deterministic offline proposers and real command smoke, verifier and report stages. Exercise the same graph with neither, A, B and both rejected. Assert expected report contents, verifier counts 2/1/1/0, stable digests, safe resume and no execution after infrastructure failure. Cover skipped-outcome integrity and invalidation on changed evidence.

## Non-Goals
No weakening artifact confinement, changing built-in edge behavior, per-branch hardcoded report wiring or introducing a new node family.

## Done when
- [ ] Demonstrate each regression before the fix, then pass `node --import ./tests/_pi-loader.mjs --test tests/v2-e5-branch-outcomes.test.ts` and relevant existing suites.
- [ ] Run `./scripts/check.sh` with prior coverage preserved. Use real collaborators, bounded offline fixtures, deterministic barriers and cleanup. No new runtime dependencies, live models, network, SSH, downstream changes or edits outside Owns. Report blockers instead of weakening checks.
