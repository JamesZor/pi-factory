# T-05: Avoid spawn E2BIG for large cli:agy prompts via one stream-json stdin message

## Problem and repro

In council 20261222-134351-77f08d all four proposals and two completed ballots were saved. The two cli:agy judges could not launch. On 8483151 the reconstructed prompts were 134332 and 134333 UTF-8 bytes. The --print= argument including NUL was 134341/134342 bytes, over the Linux 32 × 4096 byte single-argument limit. Both reproduce spawn E2BIG offline with a harmless executable, before Agy or a model can start. This does not establish a Pi version regression.

## Acceptance

- In the shared cli:agy runner, route large prompts by UTF-8 byte size, not JS length, with headroom below 128 KiB. Keep ordinary --print= calls, probe behavior, cli:claude and Pi RPC unchanged. Preserve argument validation (including NUL), sandbox, --disable-slash-commands, read-only settings, model, resume, child isolation, timeout/abort, streaming output and quota classification.
- Agy 1.6.2 supports --input-format stream-json --output-format stream-json without --print. Send exactly one NDJSON user message {"event":"user","message":{"content":prompt}} then EOF. Reference: https://antigravity.google/docs/cli/headless/#stream-prompts-from-stdin . No truncation, shell, files, prompt in argv/env, extra turns or retries. Handle early pipe failure without crashing, hanging, or false success.
- Offline child-process tests demonstrate full round trips for an oversized four-seat critique and multibyte text containing newlines, quotes and flag-like content. Verify small input, settings, model, session, status, early close and cancellation. Run focused tests and timeout -k 5s 180s ./scripts/check.sh. No live provider calls in tests or changes to council policy, saved runs or downstream code.
