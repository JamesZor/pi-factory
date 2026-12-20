# E5-10: Document the tested operator workflow and agent restrictions

**Blocked by:** E5-09
**Owns:** `README.md`, `ARCHITECTURE-V2.md`, `skills/factory/SKILL.md`, `skills/pi-factory-agy/SKILL.md`, `tests/v2-e5-guide.test.ts`

## What to build
Document how operators preview, approve and run workflows, and how agents diagnose refusals without granting themselves authority.

## Context card
Read `docs/work/e5-project-local-workflows/spec.md` and the E5-01 contracts. Check production CLI help from E5-08, the E5 spec and tests/cli-e2e.test.ts manifest isolation. Keep documentation accurate for both CLI and Pi.

## Acceptance Criteria
- [ ] Base the walkthrough on the passing E5-09 fixture. Include exact commit binding, resume by flow ID, human-only reconciliation, unknown-child quarantine and limitations. Neither agents nor unattended commands may clear uncertainty.
- [ ] Provide an operator walkthrough covering trust, committed files, resource scope, typed rejection, recovery, cancellation, limits and exit codes. Explain why approval is not a sandbox.
- [ ] Add a focused guard validating documented command names against CLI help and ensuring agent instructions never direct an agent to approve or bypass confirmation. Keep agy skill isolation intact.
- [ ] Distinguish artifact-only workflows from ticket publishing and identify deferred remote integration. Keep examples offline.

## Non-Goals
No runtime changes, new agent permissions or edits to the mock fixture. No new runtime dependencies or edits outside Owns. Stop and report a missing dependency rather than weakening checks.

## Done when
- [ ] Demonstrate the missing behavior before the change, then pass `node --import ./tests/_pi-loader.mjs --test tests/v2-e5-guide.test.ts`.
- [ ] `./scripts/check.sh` exits 0 with existing coverage preserved. Report evidence and remaining risks to the lead.
