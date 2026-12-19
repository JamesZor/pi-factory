# E5-06: Resolve trusted agent roles and collect typed results

**Blocked by:** E5-01, E5-03
**Owns:** `extensions/pi-factory/v2/workflow/agent.ts`, `tests/v2-e5-agent.test.ts`

## What to build
Run the proposal stage through an operator-selected runner profile, using approved prompt bytes and confined inputs and outputs.

## Context card
Read `docs/work/e5-project-local-workflows/spec.md` and the E5-01 contracts. Inspect runners/planner.ts createDefaultRunnerRegistry, runners/registry.ts RunnerRegistry and tests/runner-cli-probes.test.ts. Use E5-01 contracts and E5-03 artifacts. Establish the real fake-executable route needed by E5-09 before coding.

## Acceptance Criteria
- [ ] Resolve only approved local roles. Reject unknown roles, repository model/binary overrides and unapproved substitutions before calling a runner.
- [ ] Exercise a deterministic fake executable through trusted runner configuration without a production test flag or paid call. Bound prompt, result, time and recursion depth; keep the checkout untouched.
- [ ] Validate outputs; test malformed or empty success, cancellation, timeout and quota pause. Preserve attempt identity and do not auto-replay an uncertain agent call.

## Non-Goals
No new runner backend, credentials, real model calls or repository-selected external CLI flags. No new runtime dependencies or edits outside Owns. Stop and report a missing dependency rather than weakening checks.

## Done when
- [ ] Demonstrate the missing behavior before the change, then pass `node --import ./tests/_pi-loader.mjs --test tests/v2-e5-agent.test.ts`.
- [ ] `./scripts/check.sh` exits 0 with existing coverage preserved. Report evidence and remaining risks to the lead.
