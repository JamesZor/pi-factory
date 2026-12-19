# E5-04: Schedule bounded parallel stages and reconcile interrupted attempts

**Blocked by:** E5-01
**Owns:** `extensions/pi-factory/v2/graph/executor.ts`, `extensions/pi-factory/v2/workflow/scheduler.ts`, `extensions/pi-factory/v2/workflow/attempts.ts`, `tests/v2-e5-scheduler.test.ts`

## What to build
Run eligible stages concurrently within limits, keep deterministic joins and recover completed work without duplicating an uncertain attempt.

## Context card
Read `docs/work/e5-project-local-workflows/spec.md` and the E5-01 contracts. Use v2/graph/executor.ts GraphExecutor.run, inline once expansion, checkpoint persistence and invalidation. Use injected E5-01 interfaces and deterministic fakes; concrete slot management is E5-05.

## Acceptance Criteria
- [ ] With default parallelism one, preserve built-in ordering and checkpoints. Barrier tests demonstrate independent overlap, capped admission, exactly-once joins and no new starts after cancellation.
- [ ] Exercise carry, early exit and cap, smoke rejection with no verifier, report fan-in and a distinct hard failure. Never let a skipped input masquerade as a valid output.
- [ ] Persist attempt intent before dispatch and verified results before successors. Serialize concurrent checkpoint updates. Include bundle and input identity in reuse decisions.
- [ ] Crash at controlled boundaries: reuse intact completed nodes, block ambiguous effects as needs_you, retry only proven replay-safe work after release, and never trust a forged or stale result.

## Non-Goals
No real subprocesses, slot implementation or branch publishing. No new runtime dependencies or edits outside Owns. Stop and report a missing dependency rather than weakening checks.

## Done when
- [ ] Demonstrate the missing behavior before the change, then pass `node --import ./tests/_pi-loader.mjs --test tests/v2-e5-scheduler.test.ts`.
- [ ] `./scripts/check.sh` exits 0 with existing coverage preserved. Report evidence and remaining risks to the lead.
