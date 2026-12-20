# E5-07c: Reopen verified workflow inputs by flow ID and report recovery state

**Blocked by:** E5-07b
**Owns:** `extensions/pi-factory/v2/types.ts`, `extensions/pi-factory/v2/workflow/contracts.ts`, `extensions/pi-factory/v2/workflow/manager.ts`, `extensions/pi-factory/v2/workflow/artifacts.ts`, `extensions/pi-factory/v2/workflow/attempts.ts`, `extensions/pi-factory/v2/workflow/scheduler.ts`, `extensions/pi-factory/v2/workflow/slots.ts`, `tests/v2-e5-durable-inputs.test.ts`, `tests/v2-e5-manager.test.ts`, `tests/v2-e5-scheduler.test.ts`, `tests/v2-e5-artifacts.test.ts`

## What to build
Supply a manager-level input and status contract that thin operator controls can use. Reopen in a fresh process with the flow ID alone, not a caller's in-memory handles.

## Context card
Council 20261220-111753-b74e86, docs/work/e5-project-local-workflows/spec.md. Current WorkflowManager.resume defaults inputs to {}, so a flow with a brief fails checkpoint_mismatch. Existing tests pass handles manually. status currently echoes the saved state even after manager death or a later integrity failure.

## Acceptance Criteria
- [ ] Accept bounded typed input files only after authorization, publish private copies, persist verified handle bindings and hashes, and revalidate on resume. Preserve existing handle callers. Do not trust unchecked paths, caller overrides or a checkpoint as authority. Refuse drift/tampering or missing required evidence before new work; define safe behavior for legacy checkpoints.
- [ ] Run then resume by flow ID alone in another process without originals. Test zero repeated completed work, tampered payloads/handles and mismatched inputs. Preserve approval binding to exact committed revision, policy and receipt.
- [ ] Read-only status distinguishes recorded outcome, owner/lease liveness or unknown, cancellation requested vs teardown, retained capacity, and verified vs unverified artifacts. An orphan is not a healthy running flow. Never execute or change state to inspect it.
- [ ] Integration checkpoint: run the two-proposer pilot with real offline adapters, rejection reporting, scarce capacity and fresh-process recovery; demonstrate the usable manager contract before closing E5-07.

## Non-Goals
No separate CLI engine, new trust model, checkout writes, blanket policy relaxation or dashboard.

## Done when
- [ ] Demonstrate each regression before the fix, then pass `node --import ./tests/_pi-loader.mjs --test tests/v2-e5-durable-inputs.test.ts` and relevant existing suites.
- [ ] Run `./scripts/check.sh` with prior coverage preserved. Use real collaborators, bounded offline fixtures, deterministic barriers and cleanup. No new runtime dependencies, live models, network, SSH, downstream changes or edits outside Owns. Report blockers instead of weakening checks.
