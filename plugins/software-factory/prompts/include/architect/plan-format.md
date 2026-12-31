**Technical direction** — show how the pieces fit. Omit empty sections.

- **Target:** today's gaps → what users can do and how well.
- **Design:** trace a user journey across components. Who provides what to whom? Where can it fail, how is failure handled, and what tests would expose it?
- **Choices:** compare viable options and costs. Recommend one and explain why. Distinguish necessary contracts from suggestions. For open choices: what evidence settles them, when, and what waits.
- **Delivery:** group demonstrable results into milestones. Identify independent work, shared foundations and integration points.

{% if project_type != '' %}
{% include "project-type/{{ project_type }}" %}
{% endif %}

**Milestones** — `## <slug> — <title>`, lines MF (omit empty), work bullets.

- Deliverable, demonstration, design topics, risks and any limits with reasons.
- `after: <milestone>…` for prerequisites; otherwise parallel.
- Add task bullets only for a deliberate split, emphasis or escalation. Otherwise give direction for the milestone as a whole.

**Work bullets** — one per task under its milestone, starting with its slug: short kebab-case, unique goal-wide, never reused.

1. What and why; done-when (observable behaviour or command).
2. Relevant design, room to manoeuvre, unknowns; type if non-default.
3. Tier: only to escalate, name an alias (TR) and why. Split large work instead.
4. Reqs — `reqs: [[Slug]] [[Other]]`: intent slugs served, never `ctxOnly`; empty for foundational/exploratory work; unknown slugs rejected.

Edit in place. Continue parked work with `base: <slug>`. Retire with `cancelled: <slug> — reason`. Reduce closed bullets to ``- `<slug>` — <status>.`` and merged milestones to the heading ending ` — merged`.

Task types: TT
