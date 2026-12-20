# E5-07: Integrate approved workflows with durable run and resume

**Blocked by:** E5-02, E5-03, E5-04, E5-05, E5-06, E5-07c
**Owns:** `extensions/pi-factory/v2/flow/manager.ts`, `extensions/pi-factory/v2/flow/index.ts`, `extensions/pi-factory/v2/workflow/index.ts`, `extensions/pi-factory/v2/workflow/manager.ts`, `tests/v2-e5-manager.test.ts`

## What to build
Expose preview, run, status, cancellation and resume for artifact-only projects through a shared manager without routing experiments through ticket publication.

## Context card
Read `docs/work/e5-project-local-workflows/spec.md` and the E5-01 contracts. Compare v2/flow/manager.ts runTicketFlow and v2/graph/executor.ts unapprovedIn. Integrate E5-02 through E5-06. Prior art: tests/v2-bootstrap.test.ts and tests/v2-presets.test.ts.

## Acceptance Criteria
- [ ] Council checkpoint (20261220-111753-b74e86): implementation ea08b25 is in review. Close only after serial E5-07a/b/c repairs and an independently verified integrated manager pilot. Corrective work uses each repair ticket’s Owns, not this ticket’s original scope.
- [ ] Before dispatch require valid reachable specs, store.isSpecApproved and the matching local receipt. Reject drift and missing authorization with zero adapter invocations. Do not create target refs or mutate the live checkout.
- [ ] Execute a full pilot via manager calls. Reopen from another process with pinned input, bundle and attempt identity; prove completed work reuse, explicit uncertainty and safe operator reconciliation.
- [ ] Cancel a running flow from a second controller; stop admission, persist outcomes and release confirmed-safe resources. Prevent concurrent ownership of a flow.
- [ ] Exercise supported store presets and built-in ticket flows without weakening publication restrictions.

## Non-Goals
No CLI parsing, custom branch-build handlers, automatic retry of uncertain effects or changes to ticket scheduling. No new runtime dependencies or edits outside Owns. Stop and report a missing dependency rather than weakening checks.

## Done when
- [ ] Demonstrate the missing behavior before the change, then pass `node --import ./tests/_pi-loader.mjs --test tests/v2-e5-manager.test.ts`.
- [ ] `./scripts/check.sh` exits 0 with existing coverage preserved. Report evidence and remaining risks to the lead.
