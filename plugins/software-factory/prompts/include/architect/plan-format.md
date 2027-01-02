**Technical direction** — show how the pieces fit. Omit empty sections.

- **Target:** today's gaps → what users can do and how well.
- **Design:** trace a user journey across components. Who provides what to whom? Where can it fail, how is failure handled, and what tests would expose it?
- **Choices:** compare viable options and costs. Recommend one and explain why. Distinguish necessary contracts from suggestions. For open choices: what evidence settles them, when, and what waits.
- **Execution:** the road from today to the target. What comes first and why, what runs in parallel, which foundations several milestones share, where results are integrated. What the goal stands or falls with, what can wait, what to give up first.

Add a small mermaid diagram where it says more than a list.

{% if project_type != '' %}
{% include "project-type/{{ project_type }}" %}
{% endif %}

**Milestones** — `## <slug> — <title>`, most important first, lines MF (omit empty).

- `serves:` goal slugs. For a foundation, an analysis or a clean-up: what it enables, and for which slugs.
- `done:` the deliverable and how to demonstrate it. `direction:` design topics, risks, solution space. `limits:` each with its reason.
- `outline:` the pieces of work as a numbered list: what each achieves and why, what it builds on, who builds on it. Where the way is not obvious add guidance: the hard part, the options and their price, the trap, what settles a doubt.
- `after: <milestone>…` for prerequisites; otherwise parallel. Say where an order is a preference, not a need.

The outline proposes the cut: the tech lead may split, merge, reorder or retype its pieces, and implementers choose the solution. A good piece lets a competent engineer start without asking why, for whom and where it bites. Steps, file lists, test lists and code are theirs.

{% include 'architect/plan-standard' %}
{% include 'architect/scope' %}

Task types and selection criteria: TT.
