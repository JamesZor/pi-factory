# E5-01: Validate typed project workflows and freeze execution contracts

**Blocked by:** None
**Owns:** `extensions/pi-factory/v2/types.ts`, `extensions/pi-factory/v2/graph/validator.ts`, `extensions/pi-factory/v2/graph/index.ts`, `extensions/pi-factory/v2/workflow/contracts.ts`, `tests/v2-e5-contracts.test.ts`

## What to build
Validate an artifact-only pilot before execution. Freeze the interfaces used by parallel tickets for adapter resolution, snapshots, receipts, artifact I/O, scheduling, attempts, resources and cancellation.

## Context card
Read `docs/work/e5-project-local-workflows/spec.md` and the E5-01 contracts. Under extensions/pi-factory/v2, start with types.ts, graph/validator.ts (validateWorkflowSpec, validateSubGraphSpec) and graph/executor.ts (current validation call). Preserve callers that supply no adapter registry. Prior art: tests/v2-graph.test.ts.

## Acceptance Criteria
- [ ] Accept a read_research graph with a nested agent adapter, command gate, bounded x-* files and typed verdict. Preserve all four node families and existing built-ins.
- [ ] Reject unknown or ambiguous adapters, undeclared/mismatched ports, unbounded sizes, cycles, recursion, unsafe limits and adapter reachability from branch_build. No execution on validation.
- [ ] Define repeat carry, first input, until verdict, final outputs, cap 8 and total expansion bound. Specify rejection versus failure and how joins receive skipped-branch outcomes.
- [ ] Export additive contracts including durable attempt identity, receipt binding, replay policy and checkpoint compatibility so dependent tickets can compile independently.

## Non-Goals
No scheduling, launching, trust writes or CLI. No new runtime dependencies or edits outside Owns. Stop and report a missing dependency rather than weakening checks.

## Done when
- [ ] Demonstrate the missing behavior before the change, then pass `node --import ./tests/_pi-loader.mjs --test tests/v2-e5-contracts.test.ts`.
- [ ] `./scripts/check.sh` exits 0 with existing coverage preserved. Report evidence and remaining risks to the lead.
