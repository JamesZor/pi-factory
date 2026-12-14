# T-03: Add /factory prune command to clean up old preserved scratch worktrees and branches

Goal: Add `/factory prune [--dry-run]` to safely list and remove preserved `pi-factory/*` scratch worktrees and temporary branches from completed or abandoned runs (never touching an active run's worktree or checked-out user branches). Verify: ./scripts/check.sh
