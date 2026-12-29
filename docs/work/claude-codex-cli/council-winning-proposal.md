# Proposal: keep the pi-factory CLI, add a Codex runner, and add a strict work profile

**Evidence labels**
- **[V]** verified in this checkout, by reading code or running a preview with an empty HOME
- **[D]** from the supplied official docs
- **[A]** assumed, test at work

Paths are relative to `extensions/pi-factory/` unless they start with a root folder. Line numbers refer to the current working tree, which has six uncommitted files. Commit or pin those before handoff.

## 1. Core design and data flow

```
Claude skill ─┐
Codex skill  ─┼─> pi-factory CLI: preview → human OK → --expect-plan
terminal     ─┘        │ planner, worktree, gate, digest guard, ballots
                       ├─> claude -p
                       └─> codex exec
```

### Options

| Option | Verdict |
|---|---|
| **(a) Add `cli:codex` to the existing CLI** | **Recommended.** It keeps worktree isolation, Owns checks, digest guards, plan hashes and blind ranking. The CLI already runs previews without pi [V]. |
| **(b) Skills/subagents only** | **Fallback.** No custom runtime, but the safety rules become instructions rather than enforcement. |
| **(c) MCP server** | Reject for V1. It is still custom code needing approval, and it adds a long-running call layer over the same engine. |
| **(d) Standalone rewrite** | Reject. It would re-implement `engine.ts` (2,363 lines) and `worktree.ts` (1,827), where most of the safety logic lives. |

### Work profile

`PI_FACTORY_PROFILE=work` does four things:
- It registers only the Claude and Codex runners.
- It supplies work defaults for every seat.
- It moves state to `PI_FACTORY_HOME`.
- It treats any unregistered model as an error.

| Mode | Default seats |
|---|---|
| Review | Codex. Add a Claude lens for high-risk changes. |
| Build | Claude builder with Codex reviewer, or the reverse |
| Council | Claude Opus, Codex, Claude Sonnet: three seats, two families |

Two of the three council seats share a family, so the report should show the family split beside the ranking. Take Codex model slugs from the work account; don't hard-code them.

### Fallback if custom Node tools are banned

Ship one instruction-only skill per CLI:
1. Record `git status --porcelain` and the diff.
2. Send the diff on stdin to the other vendor's CLI: `codex exec --sandbox read-only -` or `claude -p --permission-mode plan`.
3. Record git status again and reject the review if it changed.
4. For builds, a person creates the worktree, runs the check and merges.

This keeps cross-vendor review. It loses leases, plan locking, enforced Owns and blind ballots. If calling one CLI from the other is also banned, run each in its own terminal and exchange files.

## 2. Places that assume pi or only two backends

### Would misroute if `codex` were only added to the backend list [V]

| Location | Problem |
|---|---|
| `runners/external-cli.ts:44-45, 159` | Backend type, list and binary env map |
| `runners/external-cli.ts:120-149` | Anything that isn't Claude gets **agy arguments** |
| `runners/external-cli.ts:1923` | Anything that isn't agy is sent to **Claude** |
| `engine.ts:119` | Bare `cli:codex` would become **Google** family |
| `runners/planner.ts:331` | Anything that isn't agy gets the `cli:claude` quota key |
| `runners/planner.ts:81-108` | pi and agy are always registered; Codex is not |
| `runners/registry.ts:380-393` | Cooldown keys have Claude and agy cases only; add a Codex test |
| `council.ts:185` | Identity scrubber doesn't know `cli:codex` or bare "codex" |

Use exhaustive `switch` statements so a missing backend fails type-checking.

### Default models [V]
- `engine.ts:103-106`: builder, correctness, security and fallback models all use pi providers.
- `engine.ts:134-135, 164-168, 200`: lens defaults and swap candidates.
- `council.ts:22-31`: council and challenger seats.
- `runners/planner.ts:535-537, 576-581, 1038`: built-in models are appended even when the user has configured others.
- `runners/pi-rpc.ts:40`: pi providers to probe.

### Planner traps [V]
- **Unknown pinned models only warn.** Previewing `cli:codex/...` exits 0 (`planner.ts:620-625, 666-670, 1055-1058`).
- **Two configured council models still produce three seats.** The third became `google-ai-ultra/gemini-4-neon` in my preview (`planner.ts:1011-1019`).
- **pi seats pass preview without pi installed**, because unknown health fails open (`planner.ts:443-444`).

### State paths [V]

| Data | Location | Override |
|---|---|---|
| Runs, worktrees, lease | `store.ts:17` | `PI_FACTORY_RUNS_DIR` |
| Catalog | `runners/catalog.ts:131` | `PI_FACTORY_CATALOG_PATH` |
| Runner config | `runners/catalog.ts:138` | `PI_FACTORY_RUNNERS_CONFIG_PATH` |
| Metrics | `runners/metrics.ts:64` | `PI_FACTORY_METRICS_PATH` |
| pi binary | `runners/pi-rpc.ts:63` | Unused in the work profile |

`PI_FACTORY_HOME` should set the first four, with the specific variables taking priority.

### Recon and synthesis need no model [V]
- Recon is local git and file scanning (`engine.ts:1166`, `recon.ts:1-15`). `local/ast-outline` is only a label (`engine.ts:502`).
- Synthesis is a deterministic Borda count (`engine.ts:1390`).

### Test tooling [V]
- `scripts/check.sh:7-15` and `tests/_pi-loader.mjs` require a pi installation.
- Two core test files (37 tests) passed without pi or the loader, so a `check:work` subset is realistic.

### Existing Claude runner problems [V]
- **Thinking level is dropped.** `external-cli.ts:1036` never passes it. Map it to `--effort`, which the local Claude 2.1.341 supports.
- **`cli:claude/opus:medium` sends the literal model `opus:medium`.** Parse the suffix or reject it.
- **Long runs can be killed.** Claude uses single-result JSON (`:124-125`), while the idle timer resets only on output (`:1161-1184`) and defaults to 10 minutes (`:1044`). Switch to `stream-json`.
- **Prompts travel in argv** (`:131-132`). This exposes them in process listings and risks Linux's per-argument limit. Use stdin.

## 3. CodexCliRunner

### Arguments

```
# new
codex exec -C <cwd> --sandbox <read-only|workspace-write> \
  --skip-git-repo-check --json [-m <slug>] [effort config] -

# resume (options go before "resume") [D]
codex exec -C <cwd> --sandbox workspace-write \
  --skip-git-repo-check --json [-m <slug>] resume <thread-id> -
```

- `-m`, the effort setting and `-` after `resume <id>` are **[A]**; confirm them with `codex exec --help`.
- The git check can be skipped because pi-factory does its own. Council is also allowed outside git (`cli/cmd-run.ts:635`).
- Never use `--full-auto` (no longer supported [D]) or a sandbox-bypass flag.
- Make `--ignore-user-config` optional. It improves repeatability but could remove a company provider setting [A].

### Input and events

Generalise the agy-only stdin path (`external-cli.ts:1041, 1073, 1087`) and reuse `BoundedLineSplitter`.

| Event | Action |
|---|---|
| `thread.started` | Save the thread ID immediately so a failed run can resume |
| `item.*` | Update activity; keep the last completed agent message (item type name **[A]**) |
| `turn.completed` | Record usage and mark as terminal |
| `turn.failed` | Fail with its error |
| `error` | Record it; fatal if no `turn.completed` follows [A] |
| Unknown | Ignore, but count for diagnostics |

**Success requires all of:** exit 0, `turn.completed`, no `turn.failed`, and a non-empty final message.

Keep the current verdict and ballot parsers for V1. `--output-schema` and `--json-schema` can come later.

### Auth and errors
- **Auth probe:** `codex login status` exit 0 means ready [D]. A clear "not logged in" means not ready; anything else is unknown. It doesn't prove quota or model access.
- **Quota or auth failure:** `quota_paused`, exit 4. The existing regex already combines 429 and 401 (`pi-rpc.ts:53-54`), so the message should say which occurred.
- **Policy or sandbox refusal:** `runner_error`, naming the blocked setting. Never retry with wider permissions.
- **Missing binary, bad model or malformed stream:** `runner_error`.

### Read-only enforcement
Use two layers: Codex's read-only sandbox, plus the engine's before/after digest check (`engine.ts:1252-1263`). Tree snapshots honour `.gitignore` (`context.ts:461`), so don't claim the digest layer covers ignored files or paths outside the repo. Reviewers may be unable to run tests that write files; the mechanical gate runs those.

## 4. Permissions and nesting

### Claude builder modes

Make the mode explicit, show it in preview and **include it in the plan hash**. The hash currently omits it (`cli/cmd-run.ts:524-562`) [V].

| Work policy | Builder |
|---|---|
| Default work profile | `acceptEdits`, plus narrow allowed commands |
| Stricter allowlist preferred | `dontAsk` plus `--allowedTools` |
| Managed rules ignore `--allowedTools` | Test `acceptEdits` with no shell. The engine runs the check itself (`context.ts:372`). |
| Claude edits blocked | Codex `workspace-write` builder, Claude reviewer |
| All unattended edits blocked | A person drives the edits interactively, then runs `review` |

`bypassPermissions` should be opt-in only. A worktree isolates git changes; it is not a security sandbox.

**Add an empty-build stop.** The gate accepts zero changed paths (`engine.ts:2164-2168`) [V], so a builder whose edits were all denied could go on to review of an empty diff.

### Controller risks

| Controller | Risk | Response |
|---|---|---|
| Codex | Its sandbox may block network, `.git` writes, state writes and credential access needed by child CLIs [A] | Approve only the `pi-factory` command to run outside the sandbox, or use a normal terminal |
| Codex → Codex | A nested OS sandbox may fail to start [A] | Same; don't disable the child sandbox |
| Claude | Shell time limits; inherited session variables may affect a nested `claude` [A] | Run in the background and poll `inspect`; test nesting |
| Either | A child calls pi-factory again | `PI_FACTORY_DEPTH` blocks this (`cli/args.ts:158-187`), but test that Codex passes the variable to its shell [A] |

Preview doesn't exercise child networking or writes, so a passing preview doesn't show that a run will work.

### Skills
- Install the same short skill in `~/.claude/skills/` and `~/.agents/skills/`.
- Name it `cross-model-review-build-council`, since Codex's initial list omits descriptions [D].
- It should preview, show the seats and permissions, wait for approval, run with `--expect-plan`, and explain exit codes. Exit 3 from a council can simply mean a human decision is needed.
- Don't copy the existing `pi-factory-agy` skill to work; it recommends agy and pi seats.

## 5. Plan

### First, on the work laptop (before any code)

1. Ask whether a custom Node tool, one AI CLI launching another, and unattended edits are allowed. Also confirm that repo code may be sent to both vendors.
2. Record OS, Node, both CLI versions and auth types. Only Node 26 is tested. The launcher needs `registerHooks` and native TypeScript support, so older versions may fail.
3. On Windows, plan on WSL2. The code uses `sh` and POSIX process groups (`context.ts:372`, `pi-rpc.ts:704-707`).
4. In a throwaway repo, run each CLI once read-only and once editing. Save Codex's JSONL for success, resume, bad model and logged-out cases.
5. Repeat a read-only call from inside each controller.

**Decision:** Node banned → fallback skills. Edits banned → review and council only. Otherwise continue.

### Tickets

| # | Ticket | Acceptance check |
|---|---|---|
| 1 | Pin the handoff commit; add `check:work` | Passes with empty HOME and no pi or agy |
| 2 | Work profile, `PI_FACTORY_HOME`, strict seats | No pi, agy or Google seats in any preview; unknown pinned model exits non-zero; nothing written under `~/.pi` |
| 3 | Backend plumbing for Codex | Bare and pinned `cli:codex` are OpenAI family; Claude/agy argument tests unchanged |
| 4 | `CodexCliRunner` | Fake-CLI tests cover success, resume, 429, 401, truncated stream, timeout and a prompt over 128 KiB |
| 5 | Claude fixes: stdin, streaming, effort, permission modes | Large prompt works; steady streaming survives the idle limit; changing mode changes the plan hash |
| 6 | Empty-build stop | Denied edits end in `needs_you`, never `verified` |
| 7 | `doctor` command | Reports versions, auth, policy limits and state path; model calls only with an explicit `--live` |
| 8 | Two skills and a work guide | Each controller completes preview → approval → run |
| 9 | Live acceptance | Review finds a planted bug; build completes one repair by resume; council returns three valid ballots; read-only runs leave the repo unchanged |

Tickets 1-4 plus Claude stdin deliver **review and council**. Ship those first, then enable build after tickets 5 and 6.

## 6. Invariants and failure modes

- Builder and reviewer always come from different, known families.
- Preview shows exactly what will run; seats or permissions never change silently.
- Missing terminal events, unparseable verdicts and unknown runners fail closed.
- Permission failures never trigger broader permissions.
- One failed council seat stops the council (`engine.ts:1267-1269`) [V]. Keep this for V1, because dropping a seat could remove the only second family.
- If either vendor is unavailable, build and council stop. Single-family review can still run but must be labelled as such.

## 7. Trade-offs

This carries unused lanes, tracker and TUI code to work, and makes you maintain adapters for two changing CLIs. In return, the new code stays mostly in one runner, one profile and two thin skills, while the tested engine keeps enforcing the rules.

The largest uncertainty is workplace policy and nested execution, not the Codex adapter. That is why the laptop checks come first, and why review and council ship before unattended builds.
