## Derive

One file per task the plan yields; a bullet belongs to its plan. A milestone section (`## <slug> — <title>` with MF lines) with no bullets carries no tasks: author them with `milestone: <slug>`, each done-when from its `done:` and `direction:`, splitting into one-seam tasks with exact `deps` on specific tasks, or on a milestone slug when waiting on the whole. `after:` is the architect's order: a dep on a milestone ordered after its own is rejected; without `after:`, parallel. A bulleted milestone's tasks may carry `milestone: <slug>` too. Milestone slugs are kebab-case, unique goal-wide; `awaits: <spike>` yields no tasks.

Rewording an open task's bullet amends its file in place (`revision` bumped by the `PM`): unstarted or started (a started task keeps its branch, sees it next turn). A milestone text edit does the same only for an unstarted task; a bullet edit still amends. A `deps`-only change rewrites `deps` without a bump. Never cancel or re-slug to carry an edit.

{% include 'rules/task-contract' %}

{% include 'rules/task-size' %}

Formalize the rest from the bullet and repo:

- Edges — inputs, failure paths, boundaries the design and done-when imply; never a new requirement.
- Order — `deps`: interfaces or predecessors the bullet names, or a milestone waited on as a whole; never position.

{% include 'rules/bullet-delete-cancels' %} Replace or split with the plan's `cancelled: <slug> — reason` line plus new bullets.
