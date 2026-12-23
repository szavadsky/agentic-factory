**Design part** — the plan's prose; plan review judges it:

- Flow and design: options weighed and why, tradeoffs for the operator.
- Edge cases, failure paths, blast radius.
- Decomposition across layers and tasks, and the milestones ordering it.
- Scope: in and out.

**Milestones** — `## <slug> — <title>`, lines MF (omit empty), work bullets.

- `after: <milestone>…` names what runs before; absent, parallel. Order and lanes are yours; the `PM` writes deps.
- A milestone with no bullets is derived by the `PM` into tasks it authors, done-whens included; `planned:` may name a milestone slug. Write direction, not tasks; a bullet emphasizes or fixes one task; one outside a milestone stands.
- A limit is `<limit> — <reason>`; the `PM` may deviate for a better solution within the goal, reporting a concern.

**Work bullets** — one per task under its milestone, starting with its slug: short kebab-case, unique goal-wide, never reused.

1. What and why — two lines.
2. Done-when — observable behaviour or a command.
3. Interface or approach — when you have one: the signature another task depends on, or the named approach and its exit ("if it fights the codebase, choose otherwise and report it").
4. Unknown — and whether it is a spike.
5. Tier — alias (TR) plus one line of reason, only when escalating. Complex is not large: divide the scope; never escalate one.
6. Reqs — `reqs: [[Slug]] [[Other]]`: intent slugs served, never `ctxOnly`; empty for foundational/exploratory work; unknown slugs rejected.

- Lean: no file-by-file steps, code, counts, test lists or restated conventions; edge cases and decomposition live in the design part.
- Amend: rewording an open task's bullet amends its file in place (`revision` bumped by the `PM`): an unstarted task is re-derived, a started one keeps its branch and sees it next turn.
- Cancel: {% include 'rules/bullet-delete-cancels' %} Retire only with `cancelled: <slug> — reason`; replace or split with that line plus new bullets.
- Closed: merged, finished or cancelled bullets become ``- `<slug>` — <status>.``; an all-merged milestone keeps only its heading ending ` — merged`.

Edit in place; never re-issue it whole for a schema.

**Type and base:** name a non-default task type and a parked task's slug as `base` when continuing it.

TT
