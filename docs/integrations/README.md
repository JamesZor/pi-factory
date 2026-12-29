# Integration Wiki

Versioned guide for integrating `pi-factory` into Pi, external AI agent harnesses, and operator terminals.

- **No native MCP server or REST API is provided.** External harnesses integrate by spawning the headless CLI (`bin/pi-factory.mjs`) as a subprocess.
- **No package install or provider auth is required** for headless discovery commands (`--help`, `help workflow`, `workflow list`).
- **Tested runtime:** Node 26 (zero runtime dependencies; no minimum Node version floor is asserted here).

[Repository README](../../README.md) · [CLI Contract](cli-contract.md) · [Pi Harness](pi-harness.md) · [Operator Guide](operator-guide.md) · [Troubleshooting](troubleshooting.md)

---

## Choose an Interface by Task

| Goal | Interface | Where to Start |
|---|---|---|
| Discover commands, workflows, or run status from an external harness | Headless CLI subprocess (`--format json`) | [5-Minute Quickstart](#5-minute-read-only-offline-quickstart) · [CLI Contract](cli-contract.md) |
| Run ad-hoc review, build, council, or parallel lanes inside Pi | Pi native tools (`factory_propose`, `factory_run`, `factory_status`, `factory_runners`) | [Pi Harness](pi-harness.md) |
| Drive orchestration from an external client (`agy`, Claude, CI script) | Headless CLI (`--preview` → human alignment → `--expect-plan`) | [CLI Contract](cli-contract.md#opt-in-orchestration-lifecycle) |
| Manage durable tickets, sprints, or provisional decisions | CLI tracker (`init`, `board`, `sprint`, `ticket`, `decision`) or `/factory` TUI | [Pi Harness](pi-harness.md#slash-commands-and-shortcuts) |
| Approve or reconcile a project-local workflow (`read_research`) | **Human-only** interactive TTY or `/factory workflow` in Pi | [Operator Guide](operator-guide.md) |
| Inspect visual HTML comparators and lock UI decisions | **Human-only** `/factory mockup` loopback preview + lock | [Pi Harness](pi-harness.md#slash-commands-and-shortcuts) |
| Run the end-to-end offline workflow example | Disposable `tests/fixtures/e5-mock/` walkthrough | [Canonical README Walkthrough](../../README.md#offline-walkthrough-testsfixturese5-mock-modeled-on-createmockproject) |
| Decode an error code, mismatch, or blocked flow | Reference tables (raw vs normalized codes) | [Troubleshooting](troubleshooting.md) |

---

## Architecture: Controllers, Workers, and Adapters

```text
  IN-PROCESS (Pi)                       EXTERNAL HARNESS (standalone)
  ┌──────────────────────────────┐      ┌──────────────────────────────┐
  │ Pi Agent (4 native tools)    │      │ External controller          │
  │  factory_propose / _run      │      │ (e.g. agy, Claude, script)   │
  │  factory_status / _runners   │      │                              │
  │                              │      │ Spawns subprocess via argv   │
  │ Operator (/factory slash)    │      │ (shell: false, preserves     │
  │  interactive TUI + prompts   │      │  PI_FACTORY_DEPTH)           │
  └──────────────┬───────────────┘      └──────────────┬───────────────┘
                 │                                     │
                 ▼                                     ▼
        ┌──────────────────────────────────────────────────────┐
        │                  pi-factory engine                   │
        │  bin/pi-factory.mjs  ·  extensions/pi-factory/cli/   │
        └────────┬────────────────────────────────────┬────────┘
                 │                                    │
                 ▼                                    ▼
  ┌──────────────────────────────┐      ┌──────────────────────────────┐
  │ Worker runners               │      │ Workflow adapters (E5)       │
  │  pi · cli:agy|claude|codex   │      │  Pinned scripts / binaries   │
  │  (PI_FACTORY_DEPTH >= 1;     │      │  in read_research snapshots; │
  │   no nested launches)        │      │  not a sandbox               │
  └──────────────────────────────┘      └──────────────────────────────┘
```

External harnesses acting as **controllers** invoke `pi-factory` from outside (`PI_FACTORY_DEPTH` unset or `0`). Worker seats (`cli:agy`, `cli:claude`, `cli:codex`, `pi`) spawned *by* `pi-factory` run with `PI_FACTORY_DEPTH >= 1` and are blocked from calling back into mutating CLI commands (`RECURSION_GUARD`, exit `7`).

---

## Three Distinct Systems

Do not conflate these three command families:

1. **Factory orchestration (`council`, `review`, `build`, `lanes`)** — Ad-hoc multi-agent runs with their own run records (isolated scratch worktrees for writes, read-only digest guards for reviews). Require zero `.factory/` setup.
2. **Project tracker (`init`, `board`, `sprint`, `ticket`, `decision`)** — Durable ticket DAG, sprints, and controlled memory (`STATE.md`, `FINDINGS.md`, `DECISIONS.md`) backed by `.factory/` (`git-hybrid` or `sqlite-git`) or native `trackercheck` Markdown.
3. **Project-local workflows (`workflow ...`, `read_research`)** — Artifact-only declarative graphs pinned to committed Git bytes and a private local policy/receipt outside the checkout. They write **no** checkout edits and publish **no** Git branches — distinct from `branch_build` ticket publishing to `refs/heads/factory/<flow>` and `/factory land`.

For design internals and trust architecture, see [`ARCHITECTURE.md`](../../ARCHITECTURE.md) and [`ARCHITECTURE-V2.md`](../../ARCHITECTURE-V2.md).

---

## 5-Minute Read-Only Offline Quickstart

Start at the root of the `pi-factory` checkout. These commands inspect the checkout itself. To inspect another Git repository, set `TARGET` to its absolute path. No `npm install`, provider credentials or network access required.

```bash
TARGET="$PWD"
node bin/pi-factory.mjs --help
node bin/pi-factory.mjs help workflow
node bin/pi-factory.mjs workflow list --cwd "$TARGET" --format json
```

### Expected Result for `workflow list --format json`

Expect exit `0` and a JSON object on `stdout` with **no** top-level `ok` field. The values below illustrate a new Git repository without a tracker or commits. In the factory checkout, expect `storeInitialized: true` and a `commitSha`. An empty workflow list is normal; the example workflows belong to a separate fixture project.

```json
{
  "repoRoot": "/path/to/target repo",
  "repoId": "<64-hex-sha256>",
  "rev": "HEAD",
  "storeInitialized": false,
  "workflows": [],
  "flows": []
}
```

- `commitSha` appears only when `--rev` resolves to a commit (an empty repo with no commits omits it).
- Passing a non-Git directory exits `7` with `{ "ok": false, "exitCode": 7, "code": "GIT_REQUIRED", "message": "..." }` on `stdout`.
- Listing never authorizes execution.

### Next Steps

- Embedding `pi-factory` in an external harness? Read [CLI Contract](cli-contract.md) for the tested read-only `.mjs` wrapper and `--preview` → `--expect-plan` lifecycle.
- Working inside Pi or routing `cli:agy` / `cli:claude` / `cli:codex`? Read [Pi Harness](pi-harness.md).
- Running the full offline `mock-research` walkthrough? Follow the single canonical guide in [`README.md`](../../README.md#offline-walkthrough-testsfixturese5-mock-modeled-on-createmockproject), then keep [Operator Guide](operator-guide.md) open for human-only approval and reconciliation rules.
