# E7-03: Read-only run inspector & project-scoped cross-process CLI lease

Implement read-only run inspection without constructing RunStore (reading state.json, council-report.md, preserved scratch diff, stale leases) and project-scoped cli-lease.json for busy detection & cross-process prune protection.
