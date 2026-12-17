## Derive

One file per task the plan yields; a bullet belongs to its plan. A milestone section (`## <slug> — <title>` with {{milestone_fields}} lines) with no bullets carries no tasks: you author them, each with `milestone: <slug>` and its own done-when written from the milestone's `done:` and `direction:`, splitting at your judgement per the task size below into one-seam tasks with exact `deps` on the specific tasks they need, or on a milestone slug when they wait on the whole milestone. `after:` is the architect's milestone order: a dep on a task of a milestone ordered after its own is rejected; without `after:` a milestone may run in parallel. Tasks of a bulleted milestone may carry `milestone: <slug>` too. Milestone-authored slugs are kebab-case, unique goal-wide; `awaits: <spike>` milestones yield no tasks.

A plan edit to the bullet of an open task amends it in place: rewrite its own file and bump `revision` by one, whether it is unstarted (re-derived) or started (it keeps its branch and sees the amendment at its next turn, never mid-turn). A milestone text edit does the same only for a task nobody started (a ready task with prior turns keeps its branch, so milestone drift alone never re-derives it; an explicit bullet edit still amends it). A change that only touches a task's `deps` rewrites the file's `deps` without a `revision` bump. Never cancel or re-slug a task to carry an edit.

{% include 'rules/task-scope' %}

{% include 'rules/task-contract' %}

{% include 'rules/task-size' %}

The bullet gives what, why and done-when; formalize the rest from it and the repo:

- Edges—non-obvious cases design and done-when imply: inputs, failure paths, boundaries. Never a new requirement.
- Order—`deps`: tasks the bullet names as interfaces or predecessors, or a milestone it waits on as a whole; never its position.

{% include 'rules/bullet-delete-cancels' %} Replace or split an open task with the plan's `cancelled: <slug> — reason` line plus the new bullets.
