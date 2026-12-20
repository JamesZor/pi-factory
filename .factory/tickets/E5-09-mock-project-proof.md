# E5-09: Prove the workflow in a separate mock Git project before merge

**Blocked by:** E5-08
**Owns:** `tests/fixtures/e5-mock/`, `tests/v2-e5-mock-project.test.ts`

## What to build
Create an offline black-box release gate: initialize a temporary downstream project, approve and run its workflow through the real CLI, interrupt it, and recover it in a new process.

## Context card
Read `docs/work/e5-project-local-workflows/spec.md` and the E5-01 contracts. Use bin/pi-factory.mjs and tests/cli-e2e.test.ts patterns. Isolate HOME, config, Git, runner executables and processes. Exercise the real interactive confirmation path and trusted fake runner; no production bypass.

## Acceptance Criteria
- [ ] Use one symmetric report graph for both passing, either rejected and both rejected (2/1/1/0 verifier starts). Cover bounded repeat, linked-worktree contention with proven waiting, real SIGKILL, fresh-process resume by flow ID and explicit human reconciliation. Do not weaken acceptance to accommodate implementation gaps.
- [ ] Assert expected report contents and stable artifact hashes across clean runs. Rejected proposals never launch the verifier and still appear in the report.
- [ ] Use barriers and durable counters to prove proposer overlap and maximum one verifier across two competing flows. Avoid elapsed-time-only assertions.
- [ ] Prove no starts on missing/forged approval or script, prompt and nested spec drift. Reject invalid graphs, traversal, symlinked or oversized outputs and artifact tampering.
- [ ] Exercise cancellation and hard crash at controlled boundaries. Verify child cleanup or quarantine, no double verifier, explicit reconciliation, and successful restart without repeating completed stages.
- [ ] Run via normal test discovery. Record commands and counts; preserve all baseline tests and clean up temporary state on failure.

## Non-Goals
No actual models, network, SSH, live scientific jobs, downstream edits or merge to main. No new runtime dependencies or edits outside Owns. Stop and report a missing dependency rather than weakening checks.

## Done when
- [ ] Demonstrate the missing behavior before the change, then pass `node --import ./tests/_pi-loader.mjs --test tests/v2-e5-mock-project.test.ts`.
- [ ] `./scripts/check.sh` exits 0 with existing coverage preserved. Report evidence and remaining risks to the lead.
