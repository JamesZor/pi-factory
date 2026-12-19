# E5-02: Preview committed execution bundles and verify local trust

**Blocked by:** E5-01
**Owns:** `extensions/pi-factory/v2/workflow/bundle.ts`, `extensions/pi-factory/v2/workflow/trust.ts`, `extensions/pi-factory/v2/workflow/policy.ts`, `tests/v2-e5-bundle-trust.test.ts`

## What to build
Produce a reproducible preview manifest, private executable snapshot and repository-scoped approval receipt. Authorize only the exact reviewed bundle.

## Context card
Read `docs/work/e5-project-local-workflows/spec.md` and the E5-01 contracts. Use v2/graph/executor.ts specSha256, v2/store/git-hybrid.ts isSpecApproved and v2/locks.ts common Git identity. Tracked spec_approve is not proof of local consent. E5-08 owns the human interaction.

## Acceptance Criteria
- [ ] Resolve reachable specs, adapters, scripts, prompts and declared files from one commit, including modes, effective programs, roles and limits. Reject dirty referenced paths, traversal, symlinks, submodules and shadowing. No child adapters during preview.
- [ ] Private execution bytes match preview even after checkout edits. Changing a script alone, nested spec, prompt, policy or resolved capability invalidates authorization on launch or resume.
- [ ] Use atomic, private receipts outside the repo. Prove a tracked approval alone, copied receipt from another repo, malformed receipt or policy escalation cannot authorize. Tests use isolated user state.
- [ ] Node only by default; authority for additional executable paths, resource capacities and upper limits is trusted local configuration, never repository data.

## Non-Goals
No live approvals, command execution or changes to built-in trust policy. No new runtime dependencies or edits outside Owns. Stop and report a missing dependency rather than weakening checks.

## Done when
- [ ] Demonstrate the missing behavior before the change, then pass `node --import ./tests/_pi-loader.mjs --test tests/v2-e5-bundle-trust.test.ts`.
- [ ] `./scripts/check.sh` exits 0 with existing coverage preserved. Report evidence and remaining risks to the lead.
