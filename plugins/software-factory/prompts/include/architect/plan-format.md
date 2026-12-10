**Design part** — the plan's own prose; the plan review judges it:

- Implementation flow and chosen design: options weighed and why, tradeoffs worth the operator's eye.
- Edge cases, failure paths and the blast radius of the change.
- Decomposition: how work splits across layers and tasks, and the milestones ordering it.
- Scope: what is in, what is out.

**Milestones** — the unit of direction: a section `## <slug> — <title>`, then the lines {{milestone_fields}} (omit one with nothing to say), then zero or more work bullets.

- `after: <milestone>…` names the milestones it follows; absent, it may run in parallel. Milestones, their order and lanes are yours; the PM writes task deps.
- A milestone with no bullets is derived by the PM into tasks it authors, done-whens included, splitting at its judgement; the delivery status's `planned:` may name a milestone slug. Write direction, not tasks, where the PM can author them; keep a bullet to emphasize or fix one task. A bullet outside any milestone stays valid.
- A limit is `<limit> — <reason>`: state the reason, since the PM may deviate when a better solution exists within the goal, reporting it as a concern.

**Work bullets** — one per task, under its milestone, each starting with its slug: short kebab-case, unique goal-wide, never renamed or reused.

1. What and why — two lines.
2. Done-when — observable behaviour or a command.
3. Interface or approach — only when you have one: the signature another task depends on, or the named approach worth trying, with its exit: "if it fights the codebase, choose otherwise and report it".
4. Unknown — and whether that is a spike.
5. Tier — configured alias ({{tiers}}) plus one line of reason, only when escalating. Complex is not large: divide a large scope into several tasks, never escalate it as one.
6. Reqs — `reqs: [[Slug]] [[Other]]`: the deliverable intent slugs the task serves, never a `ctxOnly` one. Empty for foundational or exploratory work; an unknown slug is rejected.

- Lean: no file-by-file steps, code bodies, line counts, test lists or restated repo conventions; edge cases and decomposition live in the design part.
- Amend: rewording the bullet of an open task amends its task file in place (`revision` bumped by the PM): a task nobody started is re-derived, a started one keeps its branch and sees the amendment at its next turn.
- Cancel: {% include 'rules/bullet-delete-cancels' %} Retire only with an explicit `cancelled: <slug> — reason` line, which never reaches dependents the cancel does not touch; replace or split one with that line plus the new bullets.
- Merged: a merged bullet is history, the plan carries open work only — collapse it to `` - `<slug>` — merged. ``, dropping its what, why, done-when, interface and unknown; a milestone whose every task merged keeps only its heading, ending ` — merged`.

Edit it in place; never re-issue it whole for a schema, and never let anyone else edit it in flight.

**Type and base:** name a non-default task type (from the fitting group) and a parked task's slug as `base` when the task continues it. Types:

{{task_types}}
