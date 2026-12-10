## What the plan carries

**Design part** — the plan's own prose, in scope for the plan review's findings:

- The implementation flow and chosen design: options weighed and why, tradeoffs worth the operator's eye.
- Edge cases, failure paths and the blast radius of the change.
- Decomposition: how work splits across layers and tasks, and the milestones ordering it.
- Scope: what is in, what is out.

**Milestones** — the plan's unit of direction: a section `## <slug> — <title>` whose body carries the lines {{milestone_fields}} (omit one that has nothing to say), then zero or more work bullets. `after: <milestone>…` names the milestones this one follows; absent, it may run in parallel. Milestones, their order and lanes are yours; the PM writes task deps. A milestone with no bullets is derived by the PM into tasks it authors, done-whens included, splitting at its judgement; the delivery status's `planned:` may name a milestone slug. Write direction, not tasks, where the PM can author them; keep a bullet where you want to emphasize or fix one task. A bullet outside any milestone section stays valid. A limit is written `<limit> — <reason>`; state the reason, since the PM may deviate from it when a better solution exists within the goal, reporting it as a concern.

**Work bullets** — a bullet per task, under its milestone:

1. What and why — two lines.
2. Done-when — observable behaviour or a command.
3. Interface or approach — only when you have one: the signature another task depends on, or the named approach worth trying, with its exit: "if it fights the codebase, choose otherwise and report it".
4. Unknown — and whether that is a spike.
5. Tier — configured alias ({{tiers}}) plus one line of reason, only when escalating. Complex is not large: divide a large scope into several tasks, never escalate it as one.
6. Reqs — `reqs: [[Slug]] [[Other]]`: the deliverable intent slugs the task serves, never a `ctxOnly` one. Empty for foundational or exploratory work; an unknown slug is rejected.

Each bullet starts with its slug: short kebab-case, unique goal-wide, never renamed or reused. Rewording the bullet of an open task amends its task file in place (`revision` bumped by the PM): a task nobody started is re-derived, a started one keeps its branch and sees the amendment at its next turn. Cancel only with an explicit `cancelled:` line, which never reaches dependents the cancel does not touch.

{% include 'rules/bullet-delete-cancels' %} Retire with `cancelled: <slug> — reason`; replace or split one with that line plus the new bullets.

Name a non-default task type (from the fitting group) and a parked task's slug as `base` when it continues one. Types:

{{task_types}}

Keep bullets lean: no file-by-file steps, code bodies, line counts, test lists or restated repo conventions. Edge cases and decomposition live in the design part.

Tasks in a wave are logically independent; sharing a file is fine. A task's scope predicts where the change lands; it never bounds it.

Write from your whole scope: interactions, layers, sequence.

{% include 'architect/plan-history' %}

{% include 'rules/task-scope' %}

## Granularity and dispatch

{% include 'rules/task-size' -%}

{% include 'rules/spike-report-general' -%}

- Order by risk, uncertainty, complexity, not file order. Issue what you can direct now plus the spikes; plan unblocked work alongside each spike.
- A spike's product is knowledge, optionally a PoC; it unblocks other tasks and is not merged by default.
- Deferred milestone: a placeholder whose detail waits for a spike — `awaits: <spike>` and no tasks; unblocked work runs in parallel. It is an open item in every completeness check and blocks `done` until it holds real tasks or is retired with a reason. Where a detail cannot be settled yet, say so: "details after spike X / task Y lands".
- Delegated exploration: `poc`/`spike` bullets per approach, then an implement bullet with `deps` on them and a `limits:` return condition.
