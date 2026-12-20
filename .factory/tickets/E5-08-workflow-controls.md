# E5-08: Expose workflow preview, human approval and lifecycle controls

**Blocked by:** E5-07
**Owns:** `extensions/pi-factory/cli/args.ts`, `extensions/pi-factory/cli/types.ts`, `extensions/pi-factory/cli/main.ts`, `extensions/pi-factory/cli/cmd-workflow.ts`, `extensions/pi-factory/cli/ascii.ts`, `extensions/pi-factory/v2/index.ts`, `extensions/pi-factory/v2/ui/workflow.ts`, `extensions/pi-factory/index.ts`, `tests/v2-e5-controls.test.ts`

## What to build
Give operators consistent workflow controls through the standalone CLI and Pi. Make approval an explicit human action, not an agent-facing tool.

## Context card
Read `docs/work/e5-project-local-workflows/spec.md` and the E5-01 contracts. See cli/main.ts runCli, cli/args.ts parseCliArgv and recursion guard, v2/index.ts createV2Controller and tests/cli-e2e.test.ts. Keep standalone imports independent of Pi.

## Acceptance Criteria
- [ ] CLI first; Pi uses the same thin manager controls. Support --input port=file, resume by flow ID alone, and explicit interactive human-only reconcile. No agent reconciliation, unattended override or release on unknown liveness. Distinguish recorded vs verified status, live vs orphaned work and retained slots. Explain exact commit pinning and drift.
- [ ] Provide list, preview, interactive approve, run, status, cancel and resume, including uncertainty handling. Display a sanitized ASCII graph, effective capabilities, limits, digest and drift reasons. Preserve machine-readable output.
- [ ] Require interactive digest confirmation with a fresh bundle check before recording approval. Prove cancellation, wrong digest, missing TTY and nested agent depth cannot authorize. No unattended approval flag.
- [ ] Test noninteractive run after human approval, appropriate exit codes (2 invalid, 3 needs_you, 5 busy, 7 refused), signals, and uninitialized V1 behavior. Prove a test terminal can exercise the real confirmation path.

## Non-Goals
No agent approval tool, new runtime dependency, overlay redesign or changes to V1 semantics. No new runtime dependencies or edits outside Owns. Stop and report a missing dependency rather than weakening checks.

## Done when
- [ ] Demonstrate the missing behavior before the change, then pass `node --import ./tests/_pi-loader.mjs --test tests/v2-e5-controls.test.ts`.
- [ ] `./scripts/check.sh` exits 0 with existing coverage preserved. Report evidence and remaining risks to the lead.
