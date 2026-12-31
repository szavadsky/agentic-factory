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

{% include 'architect/plan-standard' %}
{% include 'architect/scope' %}

Task types and selection criteria: TT.
