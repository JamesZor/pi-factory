# E5-05: Run approved commands and arbitrate scarce verifier slots

**Blocked by:** E5-01, E5-03
**Owns:** `extensions/pi-factory/v2/workflow/command.ts`, `extensions/pi-factory/v2/workflow/slots.ts`, `tests/v2-e5-command-slots.test.ts`

## What to build
Execute a declared command from a private snapshot and enforce resource capacity across competing processes and linked worktrees.

## Context card
Read `docs/work/e5-project-local-workflows/spec.md` and the E5-01 contracts. Use the E5-01 policy and attempt interfaces with v2/workflow/artifacts.ts. See v2/locks.ts and runners/external-cli.ts for prior art. Manager PID death alone is not safe reclamation.

## Acceptance Criteria
- [ ] Use explicit argv, no shell expansion, trusted program selection, minimal environment, private cwd, bounded output and timeouts. Collect typed outputs only on success; distinguish rejection from an execution failure.
- [ ] Competing processes share trusted named capacity (default one). Test contention, cancellation while waiting and safe release. An orphaned or uncertain child keeps capacity unavailable until reconciled.
- [ ] Use a deterministic local child with a grandchild. Prove timeout/abort teardown and safe restart after manager death; no second verifier starts while the first may be alive.

## Non-Goals
No SSH, queue service, host-wide scheduler or claim of OS sandboxing. No new runtime dependencies or edits outside Owns. Stop and report a missing dependency rather than weakening checks.

## Done when
- [ ] Demonstrate the missing behavior before the change, then pass `node --import ./tests/_pi-loader.mjs --test tests/v2-e5-command-slots.test.ts`.
- [ ] `./scripts/check.sh` exits 0 with existing coverage preserved. Report evidence and remaining risks to the lead.
