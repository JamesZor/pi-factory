# Dogfooding Note — 2026-12-12 (Run `20261212-212817-5d1300`)

## What actually happened

1. **No rate limits were hit.** Both `gemini-4-carbon` (`ultra`) and `cpro/claude-opus-5-5` (96% window, resetting at `22:29`) were unaffected by quota limits.
2. **All 145 tests passed** after the builder applied its R2 fixes.
3. **Ad-hoc mutation test hung on `M7`:** At `22:04:26Z`, the builder ran a bash script backing up 4 files to `/tmp/*.bak` and mutating them one by one to verify each new test caught its bug.
   - At `M7` (removing the shutdown guard in `extensions/pi-factory/index.ts`), `node --test --test-name-pattern="R2-7" tests/slice1.test.ts` **hung** instead of failing quickly.
   - After 10 minutes with no RPC events (`600000ms`), `FactoryEngine` aborted the builder on idle timeout at `22:14:29Z`.
   - Because the script was killed mid-`M7`, `cp /tmp/index.bak extensions/pi-factory/index.ts` never ran, leaving `extensions/pi-factory/index.ts` mutated on disk.
4. **Outer `pi` session hung on the leftover mutation:** At `22:14:57Z`, the outer `pi` session ran `./scripts/check.sh`, which hit the same hung `R2-7` test against the mutated `index.ts`.
5. **External recovery (not an orphaned subshell):** At ~`22:25Z`, we manually restored `extensions/pi-factory/index.ts` from `/tmp/index.bak` and killed the hung `check.sh` / `node` processes (`1706736`, `1706897`, `1706906`) from another terminal. There was **no** surviving grandchild subshell restoring files.
6. After recovery, `timeout 25 ./scripts/check.sh` passed in `15.3s` (145/145).

## Follow-up fixes to sort this out

1. **Isolate builder runs in a `git worktree` + scratch branch** (aligns with `ARCHITECTURE.md` thresholds/isolation & lane worktrees):
   - Never let a builder mutate the user's live checkout directly, especially when dogfooding `pi-factory` on itself.
   - If a builder aborts or times out mid-edit (or mid-mutation-test), the main working tree stays clean; only integrate changes after checks/reviews pass.
2. **Bound test & check execution time:**
   - Give shutdown/abort tests like `R2-7` an explicit short timeout (e.g., `AbortSignal.timeout` / `test(..., { timeout: ... })`) so a regression fails in ~1s instead of hanging indefinitely.
   - Consider enforcing a sensible timeout in `./scripts/check.sh` (or the factory's check runner) so a stuck test fails fast rather than blocking indefinitely.
3. **Builder prompt / hygiene for temporary mutations:**
   - Instruct builders that any script temporarily modifying source files to verify tests must wrap cleanup in `trap '...' EXIT` and run each test invocation under `timeout` (or mutate only inside a temp copy/worktree).
