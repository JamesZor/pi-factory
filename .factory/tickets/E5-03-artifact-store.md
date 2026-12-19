# E5-03: Confine, validate and recheck workflow artifacts

**Blocked by:** E5-01
**Owns:** `extensions/pi-factory/v2/workflow/artifacts.ts`, `tests/v2-e5-artifacts.test.ts`

## What to build
Collect bounded typed outputs from private attempts and expose verified inputs to downstream nodes without trusting repository paths or serialized handles.

## Context card
Read `docs/work/e5-project-local-workflows/spec.md` and the E5-01 contracts. Compare v2/graph/executor.ts isHandleIntact and tests/v2-graph.test.ts resume cases. Implement the stricter E5 artifact interface without relaxing legacy paths.

## Acceptance Criteria
- [ ] Round-trip opaque project artifacts and structured VerdictRef with stable hashes; enforce declared ports, exact kinds, byte limits and the verdict schema.
- [ ] Reject missing or extra outputs, non-regular files, path escapes, symlinked components, cross-run or forged handles, bad sizes and partial output sets.
- [ ] Publish atomically only after validation. Recheck content on consumption and resume; a tampered artifact is never silently reused. Test restart from persisted handles.

## Non-Goals
No scheduler policy, network transport or scientific scoring. No new runtime dependencies or edits outside Owns. Stop and report a missing dependency rather than weakening checks.

## Done when
- [ ] Demonstrate the missing behavior before the change, then pass `node --import ./tests/_pi-loader.mjs --test tests/v2-e5-artifacts.test.ts`.
- [ ] `./scripts/check.sh` exits 0 with existing coverage preserved. Report evidence and remaining risks to the lead.
