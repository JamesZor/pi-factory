# E5-07a: Protect running attempts and recover scarce verifier capacity

**Blocked by:** E5-02, E5-03, E5-04, E5-05, E5-06
**Owns:** `extensions/pi-factory/v2/types.ts`, `extensions/pi-factory/v2/workflow/contracts.ts`, `extensions/pi-factory/v2/workflow/attempts.ts`, `extensions/pi-factory/v2/workflow/slots.ts`, `extensions/pi-factory/v2/workflow/scheduler.ts`, `extensions/pi-factory/v2/workflow/command.ts`, `extensions/pi-factory/v2/workflow/agent.ts`, `extensions/pi-factory/v2/workflow/manager.ts`, `tests/v2-e5-process-recovery.test.ts`, `tests/v2-e5-manager.test.ts`, `tests/v2-e5-scheduler.test.ts`, `tests/v2-e5-command-slots.test.ts`, `tests/v2-e5-agent.test.ts`

## What to build
Make crash recovery safe for commands and agents, including proposers without a named resource. Stop pending work when uncertainty would otherwise block the manager. Never infer child exit from missing identity or manager death.

## Context card
Council 20261220-111753-b74e86, spec docs/work/e5-project-local-workflows/spec.md, .factory/memory/FINDINGS.md and manager baseline ea08b25. See command.ts spawn/markChild, agent.ts onSpawn, slots.ts release/reconcileLease, scheduler.ts executeLeafNode/runGraph, manager.ts reconcile/resume. Overlapping ownership with the reviewed manager and later repairs is intentional: execute serially.

## Acceptance Criteria
- [ ] Persist a distinction between definitely reserved, dispatch possible and registered child before effects. Record usable child/group identity for commands and agents, even without a slot. Keep older ambiguous records conservative. Guard the actual release and reconciliation boundaries under the resource lock, not only manager preflight. No ordinary force release, agent bypass or negative scan as proof of exit.
- [ ] Delay registration and kill a real fixture manager after spawn. Resume must pause; both safety-clearing actions must refuse unresolved liveness and competing capacity stays blocked. Preserve keep_blocked, confirmed never-spawned recovery, registration failures, confirmed exit and safe explicit reconciliation. No new OS service.
- [ ] Kill between durable success/rejection and release. Verify result, identity and exit, reclaim the matching terminal lease idempotently without another invocation or losing the outcome. Refuse unsafe cleanup.
- [ ] With two ready branches contending for capacity one, a timed-out holder stays quarantined; a queued sibling must not hang the flow, dispatch, or erase the original uncertainty. Return needs_you, unlock for reconciliation and preserve unrelated flows. Also prove safe pre-spawn cancellation and safe release. Do not change user cancellation into a retry.

## Non-Goals
No controls, input/report redesign, remote backend or broad scheduler rewrite. Explicitly report cases that must remain quarantined.

## Done when
- [ ] Demonstrate each regression before the fix, then pass `node --import ./tests/_pi-loader.mjs --test tests/v2-e5-process-recovery.test.ts` and relevant existing suites.
- [ ] Run `./scripts/check.sh` with prior coverage preserved. Use real collaborators, bounded offline fixtures, deterministic barriers and cleanup. No new runtime dependencies, live models, network, SSH, downstream changes or edits outside Owns. Report blockers instead of weakening checks.
