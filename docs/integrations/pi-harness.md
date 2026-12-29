# Pi Harness Integration

How `pi-factory` exposes tools, slash commands, skills, and runner routing inside Pi — and how that differs from standalone external clients.

Grounded in [`package.json`](../../package.json), [`extensions/pi-factory/index.ts`](../../extensions/pi-factory/index.ts), [`extensions/pi-factory/cli/args.ts`](../../extensions/pi-factory/cli/args.ts), [`extensions/pi-factory/runners/`](../../extensions/pi-factory/runners/), and [`skills/`](../../skills/).

[Integration Index](README.md) · [CLI Contract](cli-contract.md) · [Operator Guide](operator-guide.md) · [Troubleshooting](troubleshooting.md)

---

## Exactly Four Callable Pi Tools

`extensions/pi-factory/index.ts` registers **four** agent-callable tools. **There is no native workflow tool** for Pi agents — project-local workflows are driven via `/factory workflow` (user command) or `pi-factory workflow` (CLI).

| Tool | Purpose | Key Parameters |
|---|---|---|
| `factory_propose` | Recommend `solo`, `review_only`, `build_review`, or `council`; opens a 1-key alignment card for non-solo recipes (`solo` returns immediately with no UI). | `recommendedRecipe`, `task` (verbatim), `reason`, `estimatedTax`; optional `lenses`, `owns`, `checkCommand`, `builderModel`, `maxRepairs` |
| `factory_run` | Execute `review_only`, `build_review`, `council`, or `parallel_lanes` (background by default; summary message arrives on completion). | `mode`, `task` (verbatim); optional `lanes` (2–8 disjoint `Owns:`), `trackDir`, `contextCard`, `cwd`, `owns`, `checkCommand`, `builderModel`, `lenses`, `maxRepairs`, `background`, `autoRecon`, `reviewBase`, `isolation`, `builderThinking`, `resumeSessionFile`, `resumeWorktreePath`, `councilSeats`, `unanchored`, `challenger`, `showMe` |
| `factory_status` | Inspect, abort, or clear the current in-process run. | Optional `action` (`status` \| `abort` \| `clear`), `runId` |
| `factory_runners` | **Read-only** runner inspection: health, quota windows, auth readiness, cooldowns, catalog sync, and advisory per-model metrics. | Optional `action` (`status` \| `sync` \| `metrics`), `role`, `forceRefresh` |

- Human model notes and `avoidRoles` cannot be modified via `factory_runners`; only the user command `/factory runners note` (or CLI `pi-factory runners note`) writes them.
- Always pass the user's request **verbatim** into `task`; put session notes or file pointers in `contextCard`.

---

## Slash Commands and Shortcuts

Registered via `pi.registerCommand("factory", ...)` and `pi.registerShortcut(...)` in [`extensions/pi-factory/index.ts`](../../extensions/pi-factory/index.ts) (V2 subcommands from `V2_SUBCOMMANDS` in [`v2/index.ts`](../../extensions/pi-factory/v2/index.ts)):

| Surface | Commands / Keys |
|---|---|
| Shortcuts | `Alt+W` (cycle widget view), `Alt+I` / `Alt+Shift+W` (live run inspector), `Alt+M` (V2 project board) |
| V1 orchestration & ops | `/factory`, `launch [task]`, `review [notes]`, `build [notes]`, `council [question]`, `lanes <task>`, `inspect`, `resume [notes]`, `runners [status\|sync\|metrics\|note]`, `prune [--dry-run]`, `status`, `surface <mode>`, `clear`, `abort` (optional `--track <dir>` on launch/run modes) |
| V2 tracker, UI & workflows | `/factory init`, `board`, `add-ticket`, `manager`, `memory`, `mockup`, `land`, `import`, `workflow [list\|preview\|approve\|run\|status\|cancel\|resume\|reconcile]` |

---

## Skills & Package Manifest Isolation

[`package.json`](../../package.json) declares only two Pi-bundled skills under `pi.skills`:

- `./skills/factory` ([`skills/factory/SKILL.md`](../../skills/factory/SKILL.md)) — coordination-tax decision flowchart and V1/V2/E5 orchestration rules.
- `./skills/mockup` ([`skills/mockup/SKILL.md`](../../skills/mockup/SKILL.md)) — single-file read-only HTML workbench rules and `/factory mockup` lock workflow.

[`skills/pi-factory-agy/SKILL.md`](../../skills/pi-factory-agy/SKILL.md) is **intentionally not listed in `package.json`**. It is a standalone playbook for an external `agy` client driving the `pi-factory` CLI from outside.

---

## Controllers vs Worker Runners

| Role | Example | Depth (`PI_FACTORY_DEPTH`) | Authority |
|---|---|---|---|
| **Pi host** | Interactive Pi calling `factory_propose` / `factory_run` | Unset or `0` | Launches runs; human approves via TUI |
| **External controller** | Standalone `agy`, Claude, or script calling `bin/pi-factory.mjs` | Unset or `0` | Drives CLI; human still performs interactive approval/reconciliation |
| **Worker runner** | `pi`, `cli:agy`, `cli:claude`, `cli:codex` spawned inside a factory lane | `>= 1` | Works inside assigned worktree; refused from re-entering mutating CLI (`RECURSION_GUARD`, exit `7`) |

Do not confuse an external `agy` session acting as a **controller** with `cli:agy` registered inside `RunnerRegistry` (`createDefaultRunnerRegistry` in [`runners/planner.ts`](../../extensions/pi-factory/runners/planner.ts)) as a **worker runner**.

---

## Choosing a Mode

Stay solo (`0x` tax) for small, routine, or tightly sequential edits. Otherwise choose the narrowest mode that pays for its coordination tax:

| Mode | When to Use | Write Isolation |
|---|---|---|
| `review_only` | Second opinion on existing changes or high-stakes diffs | Read-only with working-tree digest guard |
| `build_review` | Well-specified slice with a mechanical check command | Isolated scratch `git worktree` (default in Git repos) → gate → cross-family review ⇄ bounded repair |
| `council` | Open design question with real trade-offs | Read-only 3–4 seat proposals + blind peer ranking + synthesis |
| `parallel_lanes` | 2–8 slices with provably disjoint `Owns:` paths | Concurrent per-lane scratch worktrees → staging integration gate → atomic apply |

---

## Model Pinning, Availability, and Quotas

Seats accept standard Pi `provider/model` IDs, an optional `:<thinking>` effort suffix (`off | minimal | low | medium | high | xhigh | max`), or external CLI runner IDs (`cli:claude[/<model>[:<thinking>]]`, `cli:codex[/<model>[:<thinking>]]`, `cli:agy[/<model>]`). Avoid hardcoding specific model defaults in external scripts — inspect live availability with `factory_runners` (`action: "status"` or `"sync"`) or `pi-factory runners status`.

- **Explicit pinning & session pinning:** Explicit seat models stay pinned unless `allowExplicitFallback` is enabled in the planner/spec (`planSeats` in [`runners/planner.ts`](../../extensions/pi-factory/runners/planner.ts)). When `resumeSessionFile` is set, the builder model/backend is **never** substituted.
- **Unpinned substitution & cross-family rule:** Unpinned role candidates can fall back to healthy candidates; `build_review` and `parallel_lanes` keep reviewers in a different model family from the builder.
- **Auth & quota states** ([`runners/registry.ts`](../../extensions/pi-factory/runners/registry.ts)):
  - `authStatus`: `ready`, `expiring_soon`, `not_ready`, `invalid`, `unknown`
  - Quota window `status`: `ok`, `low`, `exhausted`, `unknown`
- **How `unknown` behaves:** Unpinned candidates are vetoed only on confirmed `not_ready`, `invalid`, or `exhausted` states (pinned seats emit warnings). `unknown` fails open — it means readiness or exhaustion could **not** be confirmed, not that quota is healthy. When `providerFamily` is `unknown`, cross-family distinctness cannot be confirmed either.
