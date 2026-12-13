# Findings

- **2026-12-13** `215c79f7-3b82-4ac5-82db-db51f3ae7964` @ `0ddfd5e` (file_line: `extensions/pi-factory/v2/graph/executor.ts:331-345`) [`ticket:E1-02`] — Object spread on GraphExecutionContext drops prototype-defined callbacks; explicit field capture with .bind(callerCtx) preserves class-backed isSpecApproved and onCheckpoint methods.
