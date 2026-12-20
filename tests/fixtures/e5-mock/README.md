# E5 Mock Project Fixture

Compact, offline, deterministic project-local workflow fixture used by
`tests/v2-e5-mock-project.test.ts` (E5-09) and reusable as the source for the
E5-10 walkthrough.

- `.factory/workflows/mock-research.json`: symmetric two-branch graph
  (`propose_a`/`propose_b` -> `smoke_a`/`smoke_b` -> conditional
  `verify_a`/`verify_b` sharing capacity-one resource `verifier` -> `report`
  with both verifiers wired via `onSkipped: "pass_outcome"`).
- `.factory/workflows/mock-repeat.json` + `.factory/subgraphs/refine-step.json`:
  bounded repeat refinement loop (`maxIterations: 4`, early stop on `pass`).
- `.factory/workflows/mock-output-guards.json`: output validation probe
  (path traversal, symlink escape, oversized artifact).
- `fake-proposer.mjs`: deterministic fake `cli:agy` NDJSON proposer executable;
  tests copy it outside the mock checkout with mode `0700` and pin it in the
  operator policy file.
- `scripts/*.mjs`: pure Node stdlib command gates with no hardcoded paths or
  network access.
