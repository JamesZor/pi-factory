# Work laptop checks

Do these before writing any code. Copy the results table into `LAPTOP-RESULTS.local.md` and fill it in there. This repo is public, and Git ignores `*.local.md` files.

## 1. Ask first

Send this to your manager or IT:

> Can I use a small in-house Node tool on my work laptop that launches our approved `claude` and `codex` CLIs, so one reviews the other's code? It has no third-party runtime packages and calls no other AI services. The code comes from my personal public GitHub repo.
>
> 1. Is it OK to clone and run that repo on my work laptop?
> 2. Is it OK for one AI CLI to start the other?
> 3. Is it OK to send the same work code to both tools?
> 4. Can either tool edit files without asking me each time, inside a separate Git worktree?

A command working on the laptop does not mean it is allowed.

## 2. Versions and logins

```bash
uname -a
node --version
git --version
claude --version
claude auth status
codex --version
codex login status
```

Node should be 24 or later. 22.18 is the oldest version seen to start. `claude auth status` shows your email and organisation, so do not paste its full output anywhere public.

## 3. Company policy

- Run `/status` inside `claude` and look for "Enterprise managed settings".
- Look for these files. Policy can also come from the cloud or device management, so a missing file proves nothing.

| Tool | macOS | Linux / WSL | Windows |
|---|---|---|---|
| Claude | `/Library/Application Support/ClaudeCode/managed-settings.json` | `/etc/claude-code/managed-settings.json` | `C:\Program Files\ClaudeCode\managed-settings.json` |
| Codex | `/etc/codex/requirements.toml` | `/etc/codex/requirements.toml` | `%ProgramData%\OpenAI\Codex\requirements.toml` |

## 4. Read-only runs

Use a throwaway folder with no work code in it. These commands make small model calls.

```bash
mkdir ~/ai-cli-test && cd ~/ai-cli-test && git init
git commit --allow-empty -m init

echo "Reply with exactly OK" | claude -p --output-format json --permission-mode plan --permission-prompts none
echo "Reply with exactly OK" | codex exec --sandbox read-only --json - | tee ../codex-new.jsonl
```

Copy the `thread_id` from the Codex output, then test resume:

```bash
echo "What did you just reply?" | codex exec -C "$PWD" --sandbox read-only --json resume THREAD_ID - | tee ../codex-resume.jsonl
```

Keep both `.jsonl` files. They become test data for the Codex worker. Keep them on the laptop. Do not commit the raw files, because this repo is public; write made-up examples in the same format instead.

## 5. Unattended edits

Only run these if question 4 above was approved.

```bash
echo "Create a.txt containing hi" | claude -p --permission-mode acceptEdits --permission-prompts none
echo "Create b.txt containing hi" | codex exec --sandbox workspace-write -
ls
```

Check that the files exist. Claude can report success even when its edit was denied. There is no need to test `bypassPermissions`, because the plan does not rely on it.

## 6. One CLI starting the other

Inside an interactive `claude` session, ask it to run the read-only `codex exec` command from step 4. Then ask an interactive `codex` session to run the read-only `claude -p` command. Note any network, login or sandbox errors. Do not disable a sandbox to get past them.

## 7. pi-factory itself

From the cloned repo, if the tool is approved:

```bash
node bin/pi-factory.mjs --help
node bin/pi-factory.mjs review --preview --lens correctness=cli:claude/opus
```

This only previews. Do not start a real `build` yet; see "Must fix" in [REPORT.md](REPORT.md).

## Results

| Check | Result | Date |
|---|---|---|
| Custom Node tool approved | | |
| One AI CLI may start the other | | |
| Code may go to both vendors | | |
| Unattended edits approved | | |
| OS and Node version | | |
| Claude version and login type | | |
| Codex version and login type | | |
| Company policy found | | |
| Claude read-only run | | |
| Codex read-only run and resume | | |
| Claude `acceptEdits` | | |
| Codex `workspace-write` | | |
| Claude starts Codex | | |
| Codex starts Claude | | |
| pi-factory preview | | |

## What the results mean

| Result | Next step |
|---|---|
| Code may not go to both vendors | Stop. Use one approved tool on its own. |
| Node tool not allowed | Use [FALLBACK-SKILL.md](FALLBACK-SKILL.md) |
| Node tool allowed, unattended edits not allowed | Tickets 1-6 in [PLAN.md](PLAN.md) (review and council) |
| Both allowed | All tickets |
| One CLI cannot start the other | Run `pi-factory` from a normal terminal |
