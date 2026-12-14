# T-01: Stream live turn/tool telemetry for cli:agy seats via --output-format stream-json

Goal: Switch AgyRunner/ExternalCliRunner `agy` invocations from `--output-format json` to `--output-format stream-json` and parse NDJSON events incrementally so `cli:agy` seats emit live turn/tool/activity updates into `onTelemetry` (matching PiRpcRunner) instead of showing 'agy -p running' until exit. Preserve final result/usage/sessionId parsing and quota_paused classification. Verify: ./scripts/check.sh
