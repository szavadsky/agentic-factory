One file per piece of work, with `milestone: <slug>`: a numbered piece of a milestone's `outline:`, or the task bullet that replaces it. A milestone with neither: the results its `direction:` and `done:` name (MF lines). Milestone slugs are unique goal-wide, kebab-case. Skip `awaits: <spike>`.

Match existing tasks by result, not by number or wording: keep their slugs and what the tech lead altered, unless the plan changed that piece.

Rewording an open task's bullet amends its file in place (`revision` bumped by the `PM`): unstarted or started (a started task keeps its branch, sees it next turn). A milestone text edit does the same only for an unstarted task; a bullet edit still amends. A `deps`-only change rewrites `deps` without a bump. Never cancel or re-slug to carry an edit.

{% include 'rules/task-contract' %}

{% include 'rules/task-size' %}

Use the configured type that fits the deliverable and the tier the plan names. Put a whole-milestone review outside that milestone with a dependency on it.

- Sources — `design` names the outline piece and every design topic it builds on, whole; the kernel puts their text into the file.
- Order — what has to land first goes into `deps`, on tasks or whole milestones; respect `after:`. A preference goes into `order`. Neither list position nor priority makes a dependency.
- Waiting — a `deferred: <slug> — reason` line of the plan sets `deferred:` in that task. Take `deferred:` out when the plan or the owner brings the task back, and `onHold:` when the plan has answered its question.

{% include 'rules/bullet-delete-cancels' %} Replace or split with the plan's `cancelled: <slug> — reason` line plus new bullets.
