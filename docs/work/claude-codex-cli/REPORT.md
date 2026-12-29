# Report: pi-factory with only Claude and Codex

> **Update, 2026-12-29: the Codex worker now exists.** `cli:codex/<model>` works for `review`, `council` and `build`, and the three "Existing Claude worker problems" below are fixed. All were tested with real Codex 0.180.0 and Claude runs on Linux, using a ChatGPT login. Still open: the strict work profile, the `bypassPermissions` default, and empty builds finishing as `VERIFIED`. The rest of this report describes the code before that change.

Date: 2026-12-29. Code paths are relative to `extensions/pi-factory/` unless they start with a root folder. Line numbers match commit `1d51d4a`.

## Recommendation

**Keep the existing `pi-factory` command-line tool and add Codex as a worker.** Add a strict "work" profile so it can never pick pi or `agy`, and a thin skill for each of Claude and Codex. Ship `review` and `council` first, then `build`.

If work does not allow custom Node tools, use the [fallback skill](FALLBACK-SKILL.md) instead.

```
Claude skill ─┐
Codex skill  ─┼─> pi-factory: preview → you approve → run
terminal     ─┘        ├─> claude -p
                       └─> codex exec
```

| Option | Verdict | Why |
|---|---|---|
| Add Codex to the existing CLI | **Recommended** | Keeps the isolated worktrees, change checks, plan approval and blind ranking |
| Skills only | Fallback | Needs no custom tool, but the safety rules become instructions the model could miss |
| MCP server | Not for now | Still needs the same tool and Codex worker, plus a server to run and approve |
| Rewrite | No | Repeats the hardest safety code (`engine.ts` and `worktree.ts`, about 4,200 lines) |

All five council seats chose the first option, with skills as the fallback.

## What works today without pi

Tested on Linux with an empty home folder:

- The CLI starts, and previews run.
- Claude is already a supported worker.
- 32 of the 46 test files pass without pi. The other 14 import pi packages, including the main engine tests (`stage0`, `slice1` to `slice3`).
- Review findings and council rankings are combined by ordinary code, and so is the initial repo scan. None of them needs a model.

| Node version | Result |
|---|---|
| 20.20.2, 22.15.1 | Does not start |
| 22.18.0, 22.24.0 | Starts. Three CLI tests fail; on 22.24.0 the cause is an SQLite warning on stderr. |
| 24.24.0 | Starts, and all 145 CLI and runner tests I ran pass |

**Use Node 24 or later if you can. 22.18 is the oldest version I saw start.**

## Problems to fix

### Must fix before using it at work

1. **It can silently switch to pi models.** With Claude and Codex set as the preferred models, but Claude logged out and Codex unsupported, previews replaced both with pi models and exited 0.
2. **A build can be "verified" when nothing changed.** I ran a build with a fake Claude whose edits were all denied and a fake reviewer that approved. It finished `VERIFIED`, exit 0, with 0 files changed. This matters at work, where policy may block edits.
3. **The Claude builder always asks for `bypassPermissions`** (`runners/external-cli.ts:114-135`). With bypass disabled in settings, Claude's edit was denied but the run still reported success.
4. **Unknown models only cause a warning.** A `cli:codex/...` reviewer passes preview with exit 0, although no such worker exists.
5. **Approval does not cover the permission mode.** It is missing from the plan hash (`cli/cmd-run.ts:524-562`). It must be added once the mode can be changed.

### Adding "codex" to the backend list is not enough

Several places assume there are only two CLI backends:

| Location | What would happen to Codex |
|---|---|
| `runners/external-cli.ts:120-149` | Gets `agy` arguments |
| `runners/external-cli.ts:1923` | Is sent to Claude |
| `engine.ts:119` | Plain `cli:codex` counts as a Google model |
| `runners/planner.ts:331` | Shares Claude's quota record |
| `runners/planner.ts:81-108` | Is never registered |
| `runners/registry.ts:380-393` | Has no cooldown rule of its own |
| `council.ts:185` | "Codex" is not hidden in blind voting |

### pi assumptions

| Area | Location |
|---|---|
| Default builder, reviewer and fallback models | `engine.ts:103-106` |
| Default council seats | `council.ts:22-31` |
| Council always fills three seats, even if two are configured | `runners/planner.ts:1011-1019` |
| Run files | `store.ts:17` |
| Model list, runner settings, metrics | `runners/catalog.ts:131,138`, `runners/metrics.ts:64` |
| Test tooling | `scripts/check.sh:7-15`, `tests/_pi-loader.mjs` |

The run, model list, settings and metrics files are stored under `~/.pi/agent`. Each location can be changed with an environment variable.

### Existing Claude worker problems

- **Prompts are passed as an argument.** Large ones can hit Linux's 128 KiB limit, and they show up in process lists. Claude 2.1.341 accepted a 200 KB prompt on stdin.
- **Long quiet runs can be killed.** Claude prints nothing until it finishes, and the tool stops a run after 10 minutes without output (`runners/external-cli.ts:1044,1164`). Use `--output-format stream-json --verbose`; Claude rejects the first flag without the second.
- **Effort settings are ignored.** `cli:claude/opus:high` is sent as a model called `opus:high`, which Claude rejects. Use Claude's `--effort` flag.

## Codex worker design

```
new:    codex exec -C <dir> --sandbox <read-only|workspace-write> --json [-m <model>] [--effort <level>] -
resume: codex exec -C <dir> --sandbox <mode> --json [-m <model>] [--effort <level>] resume <thread-id> -
```

I installed Codex 0.180.0 in a temporary folder without logging in. It accepted both argument orders. **No Codex model run has been tested.**

- Send the prompt on stdin.
- Save the thread ID from `thread.started`, so a repair round can resume.
- Count a run as successful only with exit 0, a `turn.completed` event and a non-empty final message.
- Use `codex login status` to check login. When logged out it exits 1, and `codex exec --json` prints the error on stderr with no JSON.
- Quota: Codex turns `usage_limit_reached` into "You've hit your usage limit", which the existing pattern already matches. An earlier version of this report said it did not.
- Keep company settings: do not pass `--ignore-user-config` by default.
- Do not use `--full-auto` (removed) or `-c` (deprecated). Never widen the sandbox after a refusal.
- For read-only work, use Codex's own sandbox plus the tool's before-and-after check. That check ignores files covered by `.gitignore` and anything outside the repo.

## Permissions

| What work allows | Setup |
|---|---|
| Codex edits in its sandbox | Codex builds, Claude reviews |
| Claude `acceptEdits` | Claude builds, Codex reviews |
| Only a fixed list of tools | Claude in `dontAsk` with `--allowedTools`. Company policy can make Claude ignore that flag. |
| No unattended edits | You make the edits with either CLI, then run `review` |

In my test, `acceptEdits` created a file but was denied a `node` command. That is workable, because `pi-factory` runs the `--check` command itself.

A Git worktree keeps changes separate. **It is not a security sandbox**, and the check command runs with your normal user permissions.

## Biggest unknown: one CLI starting the other

If Codex or Claude starts `pi-factory`, their own sandbox may block network access, logins or file writes for the CLI underneath. Codex inside Codex may also fail to start. A successful preview does not test any of this.

Start with a normal terminal, then test runs started inside each CLI. Do not turn off a sandbox to make it work unless work policy allows that.

## Other limits

- `build` and `council` need both vendors. If either is down or out of quota, they stop.
- If one council seat fails, the whole council stops.
- Two model families give less variety than the three used here.
- Native Windows is untested, and the check command needs `sh`. Prefer WSL2.

## How this was checked

- **Tested here:** Claude 2.1.341, previews, fake-worker build, Node versions, Codex argument parsing.
- **From official docs, untested:** Codex events, resume, sandbox behaviour and company policy files.
- **Council:** GPT-6.3 Astra, Opus 5.6, Sonnet 5.6, Gemini Neon and Gemini Carbon. Opus's proposal ranked first with 17 points; second place had 10. Two of the five seats were Claude models and two were Gemini.

Sources: [Codex non-interactive mode](https://learn.chatgpt.com/docs/non-interactive-mode), [Codex skills](https://learn.chatgpt.com/docs/build-skills), [Codex company policy](https://learn.chatgpt.com/docs/enterprise/security-cookbook), [Claude permission modes](https://code.claude.com/docs/en/permission-modes), [Claude managed settings](https://code.claude.com/docs/en/managed-settings).
