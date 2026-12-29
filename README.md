# pi-factory

**Get AI models from different vendors to build, review and debate code, with checks between each step.**

One model writes the change, your own test command checks it, and a model from a different vendor reviews it. `pi-factory` runs as a [Pi](https://pi.dev) package or as a standalone command-line tool.

[Quick start](#quick-start) · [Commands](#commands) · [Limitations](#limitations) · [Integration guide](docs/integrations/README.md) · [Architecture](ARCHITECTURE.md)

## What it does

| Mode | What happens | Good for |
|---|---|---|
| `review` | One or more models review your current changes without editing them | A second opinion on a risky diff |
| `build` | One model builds in a separate Git worktree, your check command runs, then a model from another vendor reviews. Serious findings go back for repair. | A well-defined change with a test command |
| `council` | Several models answer the same question, then rank each other's answers without seeing who wrote them | Design decisions with real trade-offs |
| `lanes` | 2 to 8 builds run in parallel on files that don't overlap, then get checked together | Large work that splits cleanly |

For small, routine edits, a single agent is usually quicker and cheaper.

There is also an optional [project tracker](#project-tracker) for tickets, sprints and decisions, and [project-local workflows](#project-local-workflows) for research pipelines.

## Quick start

You need Git, Node 24 or later, and at least one supported AI tool that is already logged in. There are no runtime npm dependencies to install.

```bash
git clone https://github.com/JamesZor/pi-factory.git
cd pi-factory
node bin/pi-factory.mjs --help
```

### From the command line

Preview a review of your uncommitted changes. This shows which models would run without starting them:

```bash
node bin/pi-factory.mjs review --cwd /path/to/your/repo \
  --lens correctness=cli:claude/sonnet --preview
```

To start it, replace `--preview` with `--expect-plan` and the `planHash` from the preview. The run stops if the plan has changed since you approved it.

This is part of the output from a real run on a deliberately broken `avg` function:

```text
| PI-FACTORY RUN [review_only]  status:NEEDS_YOU  exit:3                     |
+-- OPEN FINDINGS (2) -------------------------------------------------------+
| [P1] avg divides by len(xs)-1, returning wrong mean (correctness | m.py:2) |
| [P1] avg raises ZeroDivisionError for single-element lists (correctness |  |
|   m.py:2)                                                                  |
```

`build` and `council` need models from at least two vendors:

```bash
node bin/pi-factory.mjs council --cwd /path/to/your/repo \
  --task "Should we use SQLite or Postgres here?" \
  --seat cli:claude/opus --seat cli:agy/gemini-4-neon-high --preview

node bin/pi-factory.mjs build --cwd /path/to/your/repo \
  --task "Add a rate limiter" --owns src/ --check "npm test" \
  --builder cli:claude/opus --lens correctness=cli:agy/gemini-4-neon-high --preview
```

`--owns` limits which files the builder may change. Read [Limitations](#limitations) before running `build`.

### Inside Pi

```bash
pi install /path/to/pi-factory
```

Run `/reload` in Pi, then `/factory` to open the launcher.

## Supported models

| Model name | Runs through |
|---|---|
| `cli:claude/<model>` | Claude Code (`claude -p`) |
| `cli:codex/<model>` | Codex CLI (`codex exec`) |
| `cli:agy/<model>` | Google Antigravity CLI (`agy`) |
| `<provider>/<model>` | Pi, using the providers set up there |

- The default models use Pi providers. **Without Pi, always name your models** with `--lens`, `--seat` and `--builder`.
- Add an effort level to the end of a Pi, Claude or Codex model, such as `cli:claude/opus:high`. Builds and reviews use `medium` unless you set one. For `cli:claude` and `cli:codex`, `off` and `minimal` mean `low`.
- `agy` models have the effort in their name, such as `cli:agy/gemini-4-neon-high`.
- To use only Claude and Codex, name both in every command. A strict mode that blocks everything else is [planned](docs/work/claude-codex-cli/README.md).
- `node bin/pi-factory.mjs runners status` shows which tools are logged in and how much quota is left.

## Limitations

- **A worktree is not a security sandbox.** Your check command runs with your normal user permissions.
- **The Claude builder runs with `bypassPermissions`**, so it can edit files and run commands without asking.
- **The Codex builder runs in Codex's `workspace-write` sandbox**, with no network access. Codex can still read files outside your repo.
- **A build can finish as `VERIFIED` with no changes** if the builder's edits were denied and your check already passes. Check the diff.
- **Models you set as preferences can be swapped** if they are unavailable. Always read the preview.
- **Code is sent to every vendor you select.** Make sure you're allowed to share it.
- Development and testing are on Linux. Native Windows is untested.

## Commands

### Command line

Run these as `node bin/pi-factory.mjs <command>`. Add `--format json` for scripts.

| Command | What it does |
|---|---|
| `review`, `build`, `council`, `lanes` | Start a run, or preview it with `--preview` |
| `inspect [runId]` | Show the latest run, or a specific one |
| `runners status` | Show logins and quota |
| `prune --dry-run` | List leftover worktrees. Remove `--dry-run` to delete them. |
| `init`, `board`, `ticket`, `sprint`, `decision` | Use the project tracker |
| `workflow <action>` | Use project-local workflows |

Exit code `0` means success and `3` means the run needs your decision. See the [CLI contract](docs/integrations/cli-contract.md) for the rest.

### Pi

| Command | What it does |
|---|---|
| `/factory` | Open the launcher |
| `/factory review [notes]` | Review the current changes, or the last commit if there are none |
| `/factory build [task]` | Build, check, review and repair |
| `/factory council [question]` | Ask a council |
| `/factory lanes <task>` | Split a task into parallel lanes |
| `/factory inspect` | Watch a run in detail |
| `/factory resume [notes]` | Continue a paused run |
| `/factory status`, `clear`, `abort` | Manage the current run |

| Shortcut | What it does |
|---|---|
| `Alt+W` | Change the size of the progress widget, or hide it |
| `Alt+I` or `Alt+Shift+W` | Open the run inspector |
| `Alt+M` | Open the ticket board |

## Project tracker

The tracker is optional and keeps tickets, decisions and findings in your repo between sessions. Agents can suggest decisions, but only a person can settle them.

| Pi command | What it does |
|---|---|
| `/factory init [--preset <name>]` | Set up `.factory/` in the repo |
| `/factory add-ticket` | Add a ticket quickly, or have an agent question you to scope it |
| `/factory board` | Browse tickets by sprint and status |
| `/factory manager` | Follow running flows and see what needs you |
| `/factory memory` | Accept, edit or reject suggested decisions |
| `/factory mockup <file.html>` | Preview a design mockup locally, then lock your choice |
| `/factory import <file.jsonl>` | Import tickets in bulk |
| `/factory land [flowId]` | Fast-forward your branch to a verified flow |

Choose how it stores data when you run `init`:

| Preset | Stored in Git | Best for |
|---|---|---|
| `git-hybrid` (default) | An append-only log and Markdown tickets | Most repos |
| `sqlite-git` | A JSONL export, with a local SQLite index | Large backlogs |
| `trackercheck` | Existing `trackercheck` Markdown files, edited in place | Repos already using that format |

## Project-local workflows

For artifact-only declarative graphs (no checkout writes, no branch commits — distinct from `branch_build` ticket publishing to `refs/heads/factory/<flow>` and `/factory land`), use `pi-factory workflow` from the headless CLI or `/factory workflow` inside Pi. Both share the same parser, `WorkflowManager`, and interactive confirmation rules. **Approval is not a sandbox:** it binds exact committed bytes and pinned executables, but approved code still runs as your OS user.

> **Scope note:** Project-local workflows are verified offline on Linux only (zero runtime dependencies; tested on Node 26). No live provider, network, or downstream integration claim is made, and remote/cluster execution is out of scope. See [`ARCHITECTURE-V2.md`](ARCHITECTURE-V2.md) for the trust model, recovery/exit-code tables, and known limitations, and [`docs/integrations/operator-guide.md`](docs/integrations/operator-guide.md) for human-only approval and reconciliation rules.

### Offline Walkthrough (`tests/fixtures/e5-mock/`, modeled on `createMockProject`)

Start in the root of the pi-factory checkout. Run these blocks in order in a **fresh Bash session** (the example changes `HOME` and the file creation mask). The disposable project uses local fake proposers and one verifier slot. No provider, credentials, or network are needed.

```bash
umask 077
FACTORY_REPO="$PWD"
WORK="$(mktemp -d /tmp/e5-walkthrough-XXXXXX)"
REPO="$WORK/repo"
HOME_DIR="$WORK/home"
STATE_DIR="$WORK/state"
BIN_DIR="$WORK/bin"
POLICY_PATH="$HOME_DIR/.config/pi-factory/workflow-policy.json"

mkdir -p "$REPO" "$HOME_DIR" "$STATE_DIR" "$BIN_DIR"
chmod 0700 "$HOME_DIR" "$STATE_DIR" "$BIN_DIR"

# Copy hidden .factory specs, scripts/, and prompts/ (skip fake-proposer.mjs and README.md)
cp -a "$FACTORY_REPO/tests/fixtures/e5-mock/.factory" "$REPO/"
cp -a "$FACTORY_REPO/tests/fixtures/e5-mock/scripts" "$REPO/"
cp -a "$FACTORY_REPO/tests/fixtures/e5-mock/prompts" "$REPO/"

# Install pinned fake proposer executables OUTSIDE the checkout (mode 0700).
# The "-b" suffix lets fake-proposer.mjs identify branch b automatically.
cp "$FACTORY_REPO/tests/fixtures/e5-mock/fake-proposer.mjs" "$BIN_DIR/fake-proposer-a.mjs"
cp "$FACTORY_REPO/tests/fixtures/e5-mock/fake-proposer.mjs" "$BIN_DIR/fake-proposer-b.mjs"
chmod 0700 "$BIN_DIR/fake-proposer-a.mjs" "$BIN_DIR/fake-proposer-b.mjs"

# Commit the workflow bytes (dirty referenced files are refused).
env -i PATH="$PATH" HOME="$HOME_DIR" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
  GIT_AUTHOR_NAME="Mock Operator" GIT_AUTHOR_EMAIL="operator@example.invalid" \
  GIT_COMMITTER_NAME="Mock Operator" GIT_COMMITTER_EMAIL="operator@example.invalid" \
  bash -ec "git -C '$REPO' init -q -b main && git -C '$REPO' add -A && git -C '$REPO' commit -q -m 'initial mock project'"

# Export private isolated workflow environment
export HOME="$HOME_DIR"
export XDG_CONFIG_HOME="$HOME_DIR/.config"
export XDG_STATE_HOME="$HOME_DIR/.local/state"
export PI_FACTORY_WORKFLOW_STATE_DIR="$STATE_DIR"
export PI_FACTORY_WORKFLOW_POLICY_PATH="$POLICY_PATH"
mkdir -p "$(dirname "$POLICY_PATH")"
```

Write the trusted policy outside the project. The shell expands `$BIN_DIR` to the absolute paths of the fake executables:

```bash
cat > "$POLICY_PATH" <<EOF
{
  "version": 1,
  "allowNodeRuntime": true,
  "runtimes": {},
  "roles": {
    "researcher_a": {
      "role": "researcher_a",
      "runner": "cli:agy",
      "model": "cli:agy/gemini-helium-high",
      "binaryPath": "$BIN_DIR/fake-proposer-a.mjs",
      "timeoutMs": 15000,
      "maxPromptBytes": 65536,
      "maxOutputBytes": 65536
    },
    "researcher_b": {
      "role": "researcher_b",
      "runner": "cli:agy",
      "model": "cli:agy/gemini-helium-high",
      "binaryPath": "$BIN_DIR/fake-proposer-b.mjs",
      "timeoutMs": 15000,
      "maxPromptBytes": 65536,
      "maxOutputBytes": 65536
    }
  },
  "resources": { "verifier": 1 },
  "limits": {
    "maxConcurrency": 2,
    "maxTotalExpansions": 64,
    "maxDepth": 8,
    "maxArtifactBytes": 65536,
    "maxPromptBytes": 65536,
    "maxAdapterTimeoutMs": 60000,
    "maxStdioBytes": 65536
  }
}
EOF
chmod 0600 "$POLICY_PATH"
```

Write a brief that rejects branch A at smoke and verifies branch B:

```bash
cat > "$WORK/brief.json" <<EOF
{
  "tag": "stable-matrix",
  "rejectA": true,
  "rejectB": false,
  "eventsLog": "$WORK/events.jsonl"
}
EOF
```

Initialize `.factory/`, inspect the graph, approve interactively as a human, run, inspect status, and resume from a fresh process after deleting the brief:

```bash
# 1. Initialize project tracker (required before approval records tracked spec approvals)
node "$FACTORY_REPO/bin/pi-factory.mjs" init --preset git-hybrid --cwd "$REPO" --format json

# 2. Discover workflows & preview sanitized graph, reachable files, roles, limits, and bundleSha256
node "$FACTORY_REPO/bin/pi-factory.mjs" workflow list --cwd "$REPO" --format json
node "$FACTORY_REPO/bin/pi-factory.mjs" workflow preview mock-research --rev HEAD --cwd "$REPO" --format json

# 3. Genuine human approval (interactive TTY only — do NOT automate outside isolated test PTYs).
#    Inspect scripts, args, binary pins, and policy first.
#    Plain ASCII is recommended here; if you add --format json, preview and "bundleSha256> " go to stderr
#    while stdout receives JSON only.
#    At the `bundleSha256> ` prompt, enter ONLY the full 64-hex digest printed after `bundle:`
#    (JSON field `bundleSha256`) — NOT the label, pipes, `wf:`, `policy:`, `rcpt:`, or the output
#    banner `WORKFLOW APPROVED: mock-research` (which is confirmation OUTPUT after approval succeeds).
#    On `DIGEST_MISMATCH`, neither tracked spec approvals nor local receipts are written; check
#    current authorization with `workflow preview` before retrying. No automatic git commit is made.
node "$FACTORY_REPO/bin/pi-factory.mjs" workflow approve mock-research --rev HEAD --cwd "$REPO"

# 4. Run with --input port=file (repeat --input for multiple ports)
node "$FACTORY_REPO/bin/pi-factory.mjs" workflow run mock-research --flow demo-a --input brief="$WORK/brief.json" --cwd "$REPO" --format json

# 5. Read-only status (not full execution authorization)
node "$FACTORY_REPO/bin/pi-factory.mjs" workflow status demo-a --cwd "$REPO" --format json

# 6. Delete the original brief and resume by flow ID alone in a fresh process (zero repeated work)
rm "$WORK/brief.json"
node "$FACTORY_REPO/bin/pi-factory.mjs" workflow resume demo-a --cwd "$REPO" --format json
```

**Expected report for this brief (`rejectA: true`, `rejectB: false`):** `run`/`resume` JSON includes `ok`, `exitCode`, `flowId`, `status` (`"completed"`), `outputs`, `artifactsDir`, `checkpointPath`, and `receiptDigest`. Find the entry in `outputs` with `port: "report"`, read `<artifactsDir>/<entry.path>`, and verify its SHA-256 matches `entry.sha256`. Each branch (`branches.a`, `branches.b`) contains `branch`, `proposal`, `smokeStatus` (`"reject"` / `"pass"`), `verifierState` (`"skipped"` / `"present"`), `skipReason` (`"upstream_skipped"` / `null`), `rejectingCode` (`"smoke_rejected_a"` / `null`), `rejectingReason` (`"threshold_a"` / `null`), and `score` (`null` / `0.87`). A passing A would score `0.91`. The fixture logs stage events in `$WORK/events.jsonl`. Close the temporary Bash session when finished to restore your usual environment.

**Pi equivalents:** Inside Pi (opened in `$REPO` with the same environment), run `/factory workflow list`, `/factory workflow preview mock-research --rev HEAD`, `/factory workflow approve mock-research --rev HEAD`, `/factory workflow run mock-research --flow demo-a --input brief=<path>`, `/factory workflow status demo-a`, `/factory workflow resume demo-a`, `/factory workflow cancel <flowId> --reason operator_cancelled`, and (human-only, interactive UI) `/factory workflow reconcile <flowId> --node <k> --attempt <id> --action <mark_failed_safe_to_retry|mark_aborted_safe|keep_blocked> --note "<text>"`.

Run `node bin/pi-factory.mjs help workflow` for exact syntax. Cancel requests teardown without force-releasing unconfirmed slots; stuck/uncertain attempts require interactive human `reconcile` (including `keep_blocked`).

## Development

The full check needs a local Pi installation:

```bash
./scripts/check.sh
```

## More documentation

| Document | Contents |
|---|---|
| [Integration guide](docs/integrations/README.md) | Using pi-factory from Pi, other AI tools or scripts |
| [CLI contract](docs/integrations/cli-contract.md) | JSON output, exit codes and approval steps |
| [Pi tools and routing](docs/integrations/pi-harness.md) | Tools for agents, model choice and quotas |
| [Operator guide](docs/integrations/operator-guide.md) | Approvals and recovery that only a person may do |
| [Troubleshooting](docs/integrations/troubleshooting.md) | Error codes and fixes |
| [Architecture](ARCHITECTURE.md) and [V2 architecture](ARCHITECTURE-V2.md) | How runs, the tracker and workflows work |
| [Claude and Codex only](docs/work/claude-codex-cli/README.md) | Research and plan for running without Pi |

## License

[MIT](LICENSE)
