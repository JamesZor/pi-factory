# Slice 2 Contract — Scratch Worktree Isolation, Model Council (`ShowMe`), and `ExternalCliRunner`

Self-hosted feature slice built and cross-family verified via `pi-factory` (`build_review`), grounded in `ARCHITECTURE.md` (§3.2, §3.4, §3.6, §4) and `docs/dogfood-notes-20261212.md` (Follow-up #1).

## Hard Host & Runtime Constraints (Unchanged)
1. **Zero external runtime npm dependencies:** `package.json` keeps only `peerDependencies: "*"` on `@earendil-works/pi-{agent-core,ai,coding-agent,tui}` and `typebox`. Use only Node built-ins (`node:http`, `node:child_process`, `node:crypto`, `node:fs`, `node:path`, `node:os`).
2. **Node native TypeScript strip compatibility (`tests/_pi-loader.mjs`):** Explicit `.ts` extensions on relative imports; **never** use TypeScript constructor parameter properties (`constructor(private x)`).
3. **All 146 existing Stage-0 & Slice-1 tests MUST continue to pass unchanged**, and `./scripts/check.sh` must finish cleanly under `--test-timeout=30000` with zero leaked sockets/timers/subprocesses.

---

## Pillar 1 — Scratch `git worktree` Isolation (`extensions/pi-factory/worktree.ts`)

1. **`WorktreeIsolation` (`"worktree" | "inplace"`):**
   - `build_review` is git-backed and defaults to `"worktree"` whenever `cwd` lies inside a git repository with a valid `HEAD` commit (`HEAD^{commit}` resolves and `core.sparseCheckout` is not enabled).
   - If `isolation` is omitted on an unborn `HEAD` git repository (`git init` without commits yet), `FactoryEngine` gracefully falls back to `"inplace"` (recording effective `isolation` on `RunPacket`). Non-git directories, sparse-checkout repositories, or explicit `isolation: "worktree"` on an unborn repository fail closed (`worktree_unavailable`) before running the builder.
   - `isolation: "inplace"` executes directly in `packet.cwd` (legacy Stage-0 behaviour).
2. **Baseline Mirroring & Subdirectory Preservation (`createScratchWorktree`):**
   - Resolve `repoRoot` (`git rev-parse --show-toplevel`), `relSubdir` (`path.relative(repoRoot, path.resolve(cwd))`), and `baseHead` (`git rev-parse --verify -q HEAD^{commit}`).
   - Capture `liveBaselineDigest = await captureWorkingTreeDigest(repoRoot)` and `liveBaseTree = await snapshotTree(repoRoot, tmpDir)`.
   - Place the scratch worktree under `<runDir>/worktrees/<laneId>` (mode `0o700`), **unless** `<runDir>` lies inside `repoRoot`, in which case use `fs.mkdtempSync(path.join(os.tmpdir(), "pi-factory-wt-"))` so a scratch worktree is **never** nested inside `repoRoot`.
   - Create scratch branch `pi-factory/<runId>/<laneId>` (`git worktree add -B <branch> <wtRoot> <baseHead>`).
   - Materialise uncommitted live-checkout state (tracked modifications, untracked non-ignored files, and deletions) into `<wtRoot>` via `git -C <wtRoot> read-tree --reset -u <liveBaseTree>` followed by `git -C <wtRoot> read-tree <baseHead>` (so `<wtRoot>` starts with identical working files, modes, symlinks, and git index relative to `baseHead`).
   - Run `recon` (when `build_review` uses worktree isolation, or before/on `wtCwd`), builder, repair, mechanical gate, and read-only reviewers inside `wtCwd = relSubdir ? path.join(wtRoot, relSubdir) : wtRoot`.
3. **Atomic Drift-Checked Integration & Lifecycle (`integrate` / `cleanup`):**
   - **Live checkout immutability during execution & non-verified halts:** If `build_review` stops in `needs_you`, `failed`, or `aborted`, `repoRoot` MUST be completely untouched (`diffWorkingTreeDigests(liveBaselineDigest, await captureWorkingTreeDigest(repoRoot))` is empty).
     - On `aborted` (or when zero files/commits/session changed): remove `<wtRoot>` (`git worktree remove --force`) and delete scratch `<branch>` (`git branch -D`).
     - On `needs_you` or `failed`: preserve `<wtRoot>` and `<branch>`, recording `worktreePath` and `worktreeBranch` on `FactoryState` and `FactoryResult` so no builder work or context is lost.
   - **On `verified`:**
     1. Re-check `repoRoot`: `HEAD` must still equal `baseHead` AND `diffWorkingTreeDigests(liveBaselineDigest, await captureWorkingTreeDigest(repoRoot))` must be empty. If `repoRoot` drifted while the run was in flight, **do not overwrite live files** — halt as `status: "needs_you"`, `needsYouReason: "worktree_conflict"` preserving `<wtRoot>` and `<branch>`.
     2. Check `<wtRoot>` `wtHead` (`git rev-parse HEAD`): if `wtHead !== baseHead`, verify `git merge-base --is-ancestor <baseHead> <wtHead>` (otherwise halt `worktree_conflict`).
     3. Sync the exact file delta `(wtBaseTree → wtVerifiedTree)` onto `repoRoot` (`git diff-tree -r --no-renames -z <wtBaseTree> <wtVerifiedTree>`):
        - Reject any path escaping `repoRoot` or traversing through a symlinked parent directory outside `repoRoot`.
        - Delete `"D"` paths (pruning newly empty parent dirs up to `repoRoot`); materialize `"A"`/`"M"`/`"T"` blobs/modes (`0o755` vs `0o644`) and symlinks atomically into `repoRoot`.
     4. If `wtHead !== baseHead`, advance `repoRoot` `HEAD` and index (`git update-ref HEAD <wtHead> <baseHead>` + `git read-tree <wtHead>`) so builder/repair commits land on `repoRoot` cleanly.
     5. Remove `<wtRoot>` and delete scratch `<branch>` (`worktreePath` / `worktreeBranch` cleared after successful integration).

---

## Pillar 2 — Model Council & `ShowMe` HTML Comparator (`extensions/pi-factory/council.ts`, `extensions/pi-factory/ui/html-server.ts`)

1. **`FactoryMode` adds `"council"`:**
   - Default 3 cross-family seats: `architect=cpro/claude-opus-5-5`, `systems=openai-codex/gpt-6.2-sol`, `adversary=google-ai-ultra/gemini-4-neon` (configurable via `councilSeats?: string[]`, minimum 2 seats across ≥2 known families; fail closed if <2 seats or single/unknown family).
   - Optional flags on `FactoryRunInput` / `RunPacket` / `factory_run` (note: `ProposeParams` on `factory_propose` intentionally keeps its locked 9 Slice-1 property keys and uses `COUNCIL_PRESETS` in the TUI alignment modal):
     - `unanchored?: boolean` (default `false`): Stage-1 proposal prompt omits `contextCard` and instructs seats not to read existing architecture/design files so proposals are unanchored; Stage-2 critique prompt supplies `contextCard`.
     - `challenger?: boolean` (default `false`): appends a Minimalist Challenger seat (`challenger=cpro/claude-sonnet-5-5`) tasked with radical simplicity and Ousterhout *Design It Twice* breaking-point analysis.
     - `showMe?: boolean` (default `false`): starts the ephemeral `ShowMe` HTML comparator (`ui/html-server.ts`) once synthesis finishes and records `showMeUrl` on `FactoryState` / `FactoryResult`.
2. **3-Stage Deterministic Council Execution (all seats `readOnly: true` + `captureWorkingTreeDigest` guard against `DIRTY_MUTATION`):**
   - **Stage 1 (`phase: "propose"`):** Run all council seats in parallel (`readOnly: true`). Persist `<runDir>/council-proposals.json`. Any runner quota `429` halts in `quota_paused`; any dirty mutation halts in `DIRTY_MUTATION`.
   - **Stage 2 (`phase: "critique"`):**
     - Deterministically shuffle proposals into anonymized labels `Proposal A`, `Proposal B`, `Proposal C` (, `Proposal D`), stripping seat IDs, provider/model names, and self-identifying model mentions from proposal text; persist mapping to `<runDir>/council-anonymization.json` (never included in Stage-2 prompts).
     - Run all council seats in parallel (`readOnly: true`) requiring fenced JSON:
       `{ "critiques": { "A": "...", "B": "..." }, "ranking": ["B", "A", ...], "agreements": ["..."], "traps": ["..."], "clashes": [{ "topic": "...", "positions": ["..."], "recommended"?: "..." }] }`.
     - Fail closed (`needs_you`, `parse_error`) if a ballot is malformed JSON, omits a non-empty free-text critique for any proposal `A..N`, or omits/duplicates any proposal label in `ranking` (critique-before-ranking invariant).
   - **Stage 3 (`phase: "synthesize"` — deterministic clash-preserving synthesis):**
     - Compute Borda scores (`N - 1` points for 1st .. `0` for Nth) and 1st-place vote counts, then de-anonymize `Proposal X → seat (model)`.
     - Persist `<runDir>/council-synthesis.json` and `<runDir>/council-report.md` with:
       1. *Consensus & Borda Ranking* (winner, scores, agreements),
       2. *Traps Caught* (deduped with seat attribution),
       3. *Open Architectural Clashes* (all seat-reported `clashes` preserved verbatim — never flattened — plus an automatic split-decision clash if top Borda score is tied!).
     - Terminal status:
       - If `clashes.length > 0` (including a top-rank Borda tie): `status: "needs_you"`, `needsYouReason: "council_clashes"` (surfacing clashes for human ruling).
       - Else: `status: "verified"`, `verdict: traps.length > 0 ? "APPROVED_WITH_NOTES" : "APPROVED"`.
3. **`ShowMe` Ephemeral HTML Server (`extensions/pi-factory/ui/html-server.ts`):**
   - Zero-dependency `node:http` server bound to `127.0.0.1` by default (configurable `host` and `port`, trying `8765` then falling back to `0` on `EADDRINUSE`).
   - Strict security headers: `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`. Validate `Host` header against loopback/bound authority (`403` on DNS-rebinding mismatch) and serve under an unguessable 128-bit per-server capability token `/<token>` (`/healthz` under `/<token>/healthz`; `405` / `404` otherwise).
   - Every untrusted string (task, proposal text, critiques, traps, clashes, model IDs) MUST be HTML-escaped (`& < > " '`) so `<script>` / event-handler payloads cannot execute XSS.
   - `.unref()` on TTL auto-close timer; explicit `close()` called on `session_shutdown`, `/factory clear`, and before replacement runs so sockets never leak.

---

## Pillar 3 — `ExternalCliRunner` & `CompositeRunner` (`extensions/pi-factory/runners/external-cli.ts`)

1. **Backends & Routing (`cli:claude[/<model>]`, `cli:agy[/<model>]`):**
   - `ExternalCliRunner` implements `AgentRunner` for `claude` (`~/.local/bin/claude` / `PATH`) and `agy` (`~/.local/bin/agy` / `PATH`), with injectable `binaryPath` / `env` for deterministic fixture tests.
   - `CompositeRunner` delegates `opts.model?.startsWith("cli:")` to `ExternalCliRunner` and all other models to `PiRpcRunner`, wired as the default runner in `extensions/pi-factory/index.ts`.
   - `providerFamily` recognises `cli:claude[/...]` (`"anthropic"`, unless model slug names `gpt-|o1|o3|codex` → `"openai"` or `gemini-` → `"google"`) and `cli:agy[/...]` (inferred from model slug, defaulting to `"google"` when bare `cli:agy`).
2. **Subprocess Poka-Yokes & Flag-Injection Defence:**
   - `stdio: ["ignore", "pipe", "pipe"]` (`< /dev/null` — child can never block waiting for stdin), `detached: true`, `PI_FACTORY_CHILD=1`, and `-child.pid` process-group `SIGTERM → SIGKILL` teardown on wall-timeout, idle-timeout, `AbortSignal`, or exit.
   - Reject `model` or `sessionFile` values starting with `"-"` or containing control chars (`[\x00-\x1f\x7f]`) before spawning.
   - Always pass `"--", opts.prompt` at the end of `args` so prompts starting with `"-"` cannot inject CLI flags.
   - Exact CLI flags:
     - `claude`: `["-p", "--output-format", "json", "--permission-prompts", "none", ...(readOnly ? ["--permission-mode", "plan", "--disallowedTools", "Edit", "Write", "NotebookEdit"] : ["--permission-mode", "bypassPermissions"]), ...(model ? ["--model", model] : []), ...(sessionFile ? ["--resume", sessionFile] : []), "--", prompt]`
     - `agy` (verified against installed `agy 1.5.30` Go `flag.FlagSet`, where `-p` takes an inline argument): `["--output-format", "json", "--disable-slash-commands", "--sandbox", "--mode", readOnly ? "plan" : "auto", ...(model ? ["--model", model] : []), ...(sessionFile ? ["--resume", sessionFile] : []), \`--print=\${prompt}\`]`
   - Parse JSON stdout (`result`/`response`/`text`, `session_id`/`conversation_id`, token/cost usage, `is_error`) with plain-text stdout fallback; classify HTTP `429` / rate-limit / 5-hour quota / expired OAuth as `status: "quota_paused"` preserving `sessionId` in `sessionFile`.

---

## TUI, Commands & Docs Integration
- **`extensions/pi-factory/ui/widget.ts`:** Render `"council"` mode cleanly in `D1:box-dag` & `compact` across widths `40..200` and all 6 surfaces (`[● Propose]` / `[● Blind Rank]` → council seats → `[✓ Consensus]` / `[! Clashes]`), and show `[wt]` indicator on isolated `build_review` runs.
- **`extensions/pi-factory/ui/launcher.ts` & `index.ts`:** Support `mode: "council"` in `factory_run`, `factory_propose`, `alignAndBuildRunInput`, and `/factory council [question]`; add `prompts/factory-council.md`; update `skills/factory/SKILL.md`.

## Required Verification (`tests/slice2.test.ts` + `./scripts/check.sh`)
- Scratch worktree: dirty + untracked baseline mirroring, subdirectory `cwd`, verified commit + file integration, live-checkout immutability on `owns_violation` / `max_repairs` / `quota_paused` / `aborted`, live-checkout drift detection → `worktree_conflict` (`needs_you` with `worktreePath` preserved), symlink escape rejection on integration, and nested `runsRoot` fallback to `os.tmpdir()`.
- Council + `ShowMe`: 3-seat + 4-seat (`challenger`), `unanchored` context-omission in Stage 1 + inclusion in Stage 2, anonymization stripping model self-mentions, critique-before-ranking validation (`parse_error` on missing critique or partial ranking), Borda winner (`verified`) vs open clashes / tied top Borda (`needs_you` `council_clashes`), `DIRTY_MUTATION` guard on council seats, and `ShowMe` HTTP server XSS escaping + CSP headers + `404`/`405` + clean shutdown.
- `ExternalCliRunner` + `CompositeRunner`: fake `claude` & `agy` executable fixtures verifying `< /dev/null` (`stdin` EOF immediately), `"--"` prompt flag-injection safety, `readOnly` vs build flags, `--resume` session continuity, `429` → `quota_paused` preserving session ID, timeout process-group kill, and `cli:claude/*` + `cli:agy/*` cross-family routing inside `FactoryEngine`.
