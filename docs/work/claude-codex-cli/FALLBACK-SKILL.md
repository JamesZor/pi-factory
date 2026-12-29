# Fallback: skill only, no custom tool

Use this if custom Node tools are not allowed at work, but one approved CLI may call the other. It is a draft: the Codex commands have not been run with a real login.

**What you lose:** nothing enforces the rules. There is no plan approval lock, automatic file-change guard or truly blind council voting.

To install it, save the block below as `SKILL.md` in both of these folders:

- `~/.claude/skills/cross-model-review-council/`
- `~/.agents/skills/cross-model-review-council/`

````markdown
---
name: cross-model-review-council
description: Get a second opinion from the other approved AI CLI (Claude or Codex), either as a code review or a design council. Use only when the user asks for one.
---

# Cross-model review and council

Rules:
- Before the first call, tell the user what will be sent and to which tool. Wait for a yes.
- Use the user's own words for the task.
- The other tool is read-only. Never give it wider permissions, even if a command fails.
- If you were started by this skill, do the work yourself. Do not call another AI CLI.
- If a command is blocked by policy, stop and tell the user.

Commands (prompt on stdin):
- From Claude, call Codex: `codex exec --sandbox read-only - < PROMPT_FILE`
- From Codex, call Claude: `claude -p --permission-mode plan --permission-prompts none < PROMPT_FILE`

Create PROMPT_FILE with `mktemp`, outside the repo. Delete it afterwards.

## Review
1. Save the output of `git status --porcelain` and `git diff HEAD`.
2. Write a prompt with the task, the diff and the names of any new files. Ask for bugs only, each with severity, file, line and how to reproduce it.
3. Run the other CLI from the repo root.
4. Repeat step 1. If anything changed, tell the user and do not trust the review.
5. Check each finding against the code. Report which are real, which are not, and which you could not confirm.

## Council
1. Write your own proposal to a temporary file before asking the other tool.
2. Send the other tool the question, without your proposal.
3. Ask each tool, in a new session, to criticise both proposals, labelled A and B.
4. Report what they agree on, where they disagree and your recommendation. Do not hide disagreements. The user decides.
````

For builds, make the edits yourself with either CLI in the normal way, then use the review steps above.

If one CLI may not call the other, run the second command yourself in a normal terminal and paste the result back.
