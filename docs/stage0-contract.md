# Stage-0 Bootstrap Kernel Contract (`pi-factory`)

Goal: Build the self-hosting Stage-0 kernel of `pi-factory` so we can load it into live Pi (`pi install ./` + `/reload`) and use `pi-factory` itself (`factory_run` + live `box-dag` TUI widget) to build and cross-family review Slices 1–3.

## 1. Authorised Files (`Owns:`)
- `extensions/pi-factory/types.ts`
- `extensions/pi-factory/store.ts`
- `extensions/pi-factory/context.ts`
- `extensions/pi-factory/runners/pi-rpc.ts`
- `extensions/pi-factory/engine.ts`
- `extensions/pi-factory/ui/widget.ts`
- `extensions/pi-factory/index.ts`
- `tests/stage0.test.ts` (plus optional `tests/fixtures/*` fake-rpc helpers)

Protected (do not edit): `package.json`, `scripts/check.sh`, `tests/_pi-loader.mjs`, `ARCHITECTURE.md`, `BRIEF.md`, `workbench/index.html`.

## 2. Authority Mechanisms & Hard Requirements

1. **Host Imports Only (`docs/packages.md`):**
   - Import only Node built-ins (`node:*`), `@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`, `@earendil-works/pi-ai`, `@earendil-works/pi-agent-core`, and `typebox`. Add zero npm dependencies.
   - Use `.ts` relative extensions on local imports (e.g. `import { ... } from "./types.ts"`).

2. **Subprocess `PiRpcRunner` (`extensions/pi-factory/runners/pi-rpc.ts`):**
   - Do **not** use `@earendil-works/pi-coding-agent`'s `RpcClient` class (`RpcClient` hardcodes `"dist/cli.js"` and pipes child `stderr` directly to `process.stderr.write`, which corrupts the parent TUI).
   - Spawn `piBin` (`opts.piBin ?? process.env.PI_FACTORY_PI_BIN ?? path.join(os.homedir(), ".pi/agent/bin/pi")`, falling back to `"pi"`), `detached: true`, passing `--no-extensions` by default for all headless RPC children and `PI_FACTORY_CHILD=1` in child `env` (early-returning in `index.ts` when `PI_FACTORY_CHILD === "1"` so children never recursively register `pi-factory`). If `piBin` ends with `.js` or `.mjs`, spawn `process.execPath` with `[piBin, "--mode", "rpc", ...args]`; otherwise spawn `piBin` directly with `["--mode", "rpc", ...args]`, `stdio: ["pipe", "pipe", "pipe"]`.
   - Split stdout strictly on `\n` (`0x0A`, stripping optional `\r`) using `TextDecoder("utf-8", { stream: true })`. Never use `node:readline` (`U+2028`/`U+2029` are valid inside JSON strings).
   - Write child `stderr` to `stderrLogPath` + keep a bounded 8 KB tail in memory; never write child `stderr` to parent `process.stderr`.
   - When child stdout emits `{"type":"extension_ui_request","id":...,"method":"select"|"confirm"|"input"|"editor"}`, immediately write `{"type":"extension_ui_response","id":req.id,"cancelled":true}\n` to child stdin so headless runs never deadlock on unexpected dialogs.
   - Send `{"id":"req-state","type":"get_state"}` after startup (to capture `sessionId` and `sessionFile`), then send `{"id":"req-prompt","type":"prompt","message":prompt}`. Wait for `agent_settled` (unless `disposition === "handled"`), then query `get_last_assistant_text` (falling back to the last assistant `message_end` text).
   - Stream live telemetry (`turn`, `activity`, `toolName`, `inputTokens`, `outputTokens`, `totalTokens`, `cost`, `sessionId`, `sessionFile`) on `turn_start`, `message_update` (`thinking_start`, `toolcall_start`, `usage`), and `tool_execution_start`/`tool_execution_end`.
   - Detect HTTP `429` / rate-limit / quota / expired-OAuth errors (from failed responses, assistant `stopReason === "error"` / `errorMessage`, or `auto_retry_end` `finalError`) and classify result as `status: "quota_paused"` with `sessionFile` preserved — never silently downgrade models.
   - Enforce wall-clock timeout, idle-event timeout, and `AbortSignal`. Shutdown cleanly: end stdin → wait up to 1500ms → `SIGTERM` → wait up to 1000ms → `SIGKILL`.

3. **Dirty-Tree-Safe Digest Guard & Mechanical Gate (`extensions/pi-factory/context.ts`):**
   - `captureWorkingTreeDigest(cwd)`: Run `git -C <cwd> status --porcelain=v1 -z -uall` (`--no-optional-locks -c core.fsmonitor=false`) + `git -C <cwd> rev-parse --verify HEAD` (return `"UNBORN"` if no commits). For every path reported by status (including rename source/target in `-z` output), record `lstat` kind (`missing`, `symlink` + `readlink`, `file` + mode + streaming `sha256`, `other`).
   - `verifyWorkingTreeUnchanged(cwd, before)`: Compare every entry in `before` and `after`; return `{ ok: boolean; changedPaths: string[] }`. Must pass when the tree starts dirty and stays identically dirty, and fail if a reviewer modifies an already-dirty file, creates an untracked file, deletes a file, or swaps a symlink.
   - `runMechanicalGate({ cwd, checkCommand, owns, baselineDigest, logPath, timeoutMs })`:
     1. Compute paths whose digest changed relative to `baselineDigest`. If `owns` is non-empty, verify every changed path matches at least one `owns` pattern (prefix directory like `"extensions/"`, exact file, or `*`/`**` glob). Fail immediately with `{ ok: false, reason: "owns_violation", violatingPaths }` if violated.
     2. If `checkCommand` is provided, execute via `sh -c <checkCommand>` with `stdio: ["ignore", "pipe", "pipe"]` (`< /dev/null` equivalent!), write full output to `logPath`, gate strictly on unpiped `exitCode === 0`, and return a `≤30`-line shaped tail on failure.

4. **Run Store (`extensions/pi-factory/store.ts`):**
   - Root: `process.env.PI_FACTORY_RUNS_DIR || path.join(os.homedir(), ".pi/agent/factory-runs")`, subdir `<repoSlug>/<runId>/` (`0o700`).
   - Persist `packet.json`, append-only `events.jsonl`, and atomic `state.json` (write unique `.tmp` `0o600` + `renameSync`).

5. **Deterministic `FactoryEngine` (`extensions/pi-factory/engine.ts`):**
   - Modes: `"review_only"` and `"build_review"`.
   - Always pass `packet.verbatimPrompt` and `packet.contextCard` verbatim into builder and reviewer prompts (Pattern 6).
   - Model family helper: `providerFamily("cpro/claude-opus-5-5") -> "anthropic"`, `"openai-codex/..." -> "openai"`, `"google-ai-ultra/..." -> "google"`. Enforce `reviewer.family !== builder.family` in `"build_review"` (auto-swapping default correctness lens from `openai-codex/gpt-6.2-sol` to `cpro/claude-opus-5-5` if builder is `"openai"`, and routing security/boundary lens to `google-ai-ultra/gemini-4-neon`).
   - Reviewer structured verdict parser: parse fenced ```` ```json ... ``` ```` or structured `Verdict: APPROVED | APPROVED_WITH_NOTES | REQUEST_CHANGES` + findings `[P0|P1|P2|NIT]`. Deterministic override: **only `P0` or `P1` findings block**. If a reviewer outputs `REQUEST_CHANGES` with zero `P0`/`P1` findings (only `P2`/`NIT`), downgrade verdict to `APPROVED_WITH_NOTES`! If unparseable or missing explicit verdict, fail closed (`needs_you` / `parse_error`).
   - Wrap each parallel `review_team` wave in `captureWorkingTreeDigest` → parallel read-only runs (`--no-extensions --tools read,grep,find,ls,bash --exclude-tools edit,write`) → `verifyWorkingTreeUnchanged`. Any `DIRTY_MUTATION` fails closed to `needs_you`.
   - Repair loop (`"build_review"`): On `P0`/`P1` findings, if `round <= maxRepairs` (default `2`), resume the **same** builder (`--session <builderSessionFile>`) with an **invariant-class repair prompt** (instructing the builder to fix the invariant/bug class and prove with tests, treating repros as examples), re-run `runMechanicalGate`, and run **Round 2+ delta-only re-review** (`git diff <prevReviewedSha>..HEAD` + open `P0/P1` ledger). If `P0/P1` remain after `maxRepairs`, transition to `status: "needs_you"`.

6. **Live TUI Widget & Extension Entry (`extensions/pi-factory/ui/widget.ts`, `extensions/pi-factory/index.ts`):**
   - Pure `renderFactoryWidget(state, width, theme, opts)` implementing locked workbench spec **`D1:box-dag | D2:topbar | D3:urgency | D6:sticky | G1:spacer`**:
     - `D2:topbar`: Top line is `"─".repeat(width)` styled with `borderMuted` (`warning` when `needs_you`, `success` when `verified`). Also support runtime surface modes `"topbar" | "topbar-rail" | "rail" | "clean" | "shaded" | "framed"`.
     - `D1:box-dag`: In `"drawer"` mode (when `width >= 76`), render the 2D boxed fork-join schematic (`[upstream] ─┬─▶ [● seat] ─┬─▶ [downstream]` + `↺ repair loop` line on Round 2+) above urgency-sorted (`needs_you` → `working` → `done`) seat rows showing `[model T#]`, live activity, epistemic two-part status (`Code · running` / `Check · verified` / `Audit · clean`), tokens, and elapsed time. In `"compact"` mode (or `<76` fallback), render the 1-line bracketed fork-chain `[upstream]─┬▶[seats...]┴▶[downstream]`.
     - `G1:spacer`: Append one empty line `""` at the bottom so 1 blank breathing row separates the widget from the editor's top border.
     - Every returned line must satisfy `visibleWidth(line) <= width` (using `visibleWidth` & `truncateToWidth` from `@earendil-works/pi-tui`) for all widths `40..200`.
   - `index.ts`:
     - Register `"pi-factory"` widget (`placement: "aboveEditor"`), `alt+w` shortcut cycling `drawer -> compact -> hidden` (auto-popping `drawer` on `needs_you`; avoids Pi 1.10.0 built-in `alt+f` `cursorWordRight`),
     - Register `/factory` command: `/factory` or `/factory status` (notifies/prints current run summary), `/factory surface <mode>`, `/factory clear` (clears sticky completed widget), `/factory abort` (aborts active run).
     - Register `factory_run` tool (`mode`, `task`, `contextCard`, `cwd`, `owns`, `checkCommand`, `builderModel`, `lenses`, `maxRepairs`, `background` default `true`). When `background: true`, return start receipt immediately and on completion call `pi.sendMessage({ customType: "pi-factory", content: summary, display: true, details }, { triggerTurn: true, deliverAs: "steer" })`. When `background: false`, await completion and return summary + details directly.
     - Register `factory_status` tool (`action?: "status" | "abort" | "clear"`, `runId?: string`).
     - Clean up active child processes & widget refresh interval on `session_shutdown`.

## 3. Required Tests (`tests/stage0.test.ts`)
- Unit + integration tests driving a deterministic fake `pi` RPC script (testing UTF-8 chunk splits across `Buffer` boundaries, `U+2028` inside JSON strings, `extension_ui_request` auto-cancel, live tool/turn telemetry, `429` quota pause preserving `sessionFile`, and clean shutdown).
- Dirty-tree digest guard tests in a throwaway git repo (dirty file untouched → pass; dirty file modified 1 byte → fail; untracked file created → fail; symlink target swapped → fail).
- `Owns:` violation + unpiped `checkCommand` failure output shaping tests.
- Full `FactoryEngine` loop tests via fake RPC script:
  1. `review_only` where one reviewer emits `REQUEST_CHANGES` with only `[NIT]`/`[P2]` → engine deterministically resolves `APPROVED_WITH_NOTES` (zero extra loops!).
  2. `build_review` where Round 1 returns a `[P1]`, engine resumes the **same** builder `sessionFile` with invariant-class brief, runs mechanical gate, runs **delta-only** Round 2 review, and settles `verified`.
  3. Cross-family enforcement (`openai-codex` builder auto-swaps correctness reviewer off `openai`).
- `renderFactoryWidget` width-fuzzing across widths `40, 60, 72, 96, 116, 160` across all 6 surfaces verifying `visibleWidth(line) <= width`, topbar presence, box-dag rendering, urgency sorting, and trailing `G1:spacer` row.
