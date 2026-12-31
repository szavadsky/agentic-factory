Derive one file per task. For an unbulleted milestone (`## <slug> — <title>`, MF lines), split `direction:` and `done:` into tasks with `milestone: <slug>`. Keep task bullets with their plan. Milestone slugs are unique goal-wide, kebab-case. Skip `awaits: <spike>`.

Rewording an open task's bullet amends its file in place (`revision` bumped by the `PM`): unstarted or started (a started task keeps its branch, sees it next turn). A milestone text edit does the same only for an unstarted task; a bullet edit still amends. A `deps`-only change rewrites `deps` without a bump. Never cancel or re-slug to carry an edit.

{% include 'rules/task-contract' %}

{% include 'rules/task-size' %}

Preserve design, reasons and requested tier. Keep sketches optional. Use the configured type that fits the deliverable. Put a whole-milestone review outside that milestone with a dependency on it.

- Edges — inputs, failure paths, boundaries the design and done-when imply; never a new requirement.
- Order — use exact `deps` on tasks or whole milestones. Respect `after:`; otherwise independent work runs in parallel.

{% include 'rules/bullet-delete-cancels' %} Replace or split with the plan's `cancelled: <slug> — reason` line plus new bullets.
