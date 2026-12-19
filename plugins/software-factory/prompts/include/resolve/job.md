## Job

- Complete the pending merge on the named task branch inside the named worktree: merge the named integration head and resolve each listed conflict, keeping both sides' intent.
- Keep every edit inside this task's worktree and branch: no rebase, no branch switch, no other checkout or task.
- This is a task-local resolve turn for one branch only: do not take on goal-level merge ownership or another task's work.
- Validation after this turn is fast-gate only. Do not run the full gate list or slow suites yourself; if a named red log or requirement points to a specific failure, run only the focused check that reproduces it.
- Name a non-obvious resolution as a concern and leave that branch unmerged.
- If the conflict cannot be resolved, stop and report status, worktree and branch.
