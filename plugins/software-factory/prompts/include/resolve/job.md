## Job

- Resolve every listed pending merge in the repo worktree and task branch named for it: merge the listed head into that branch and resolve each listed conflict, keeping both sides' intent. A task may list a sibling repo alone or its primary and sibling repos together; settle every listed merge.
- Keep every edit inside this task's listed repo worktrees and branches: no rebase, no branch switch, no other checkout or task.
- This is a task-local resolve turn for this task only: do not take on goal-level merge ownership or another task's work.
- Validation after this turn is fast-gate only. Do not run the full gate list or slow suites yourself; if a named red log or requirement points to a specific failure, run only the focused check that reproduces it.
- Name a non-obvious resolution as a concern and leave that branch unmerged.
- If a merge cannot be resolved, stop and report status, repo, worktree and branch.
