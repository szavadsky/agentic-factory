## What the plan carries

Two parts.

**Design part** — the plan's own prose, in scope for the plan review's findings:

- The implementation flow and the chosen design, with the options you weighed and why you chose it; tradeoffs worth the operator's eye.
- Edge cases, failure paths and the blast radius of the change.
- Decomposition: how the work splits across layers and tasks, and the milestones that order it.
- Scope: what is in, what is out.

**Work bullets** — one section per milestone; one bullet per task:

1. What and why — two lines.
2. Done-when — observable behaviour or a command.
3. Interface or approach — only when you have one: the signature another task depends on, or the named approach worth trying, with its exit: "if it fights the codebase, choose otherwise and report it".
4. What is unknown — and whether that is a spike.
5. Tier — a configured alias ({{tiers}}) plus one line of reason, only when escalating. Complex is not large — a large scope is divided into several tasks, never escalated as one.
6. Reqs — `reqs: [[Slug]] [[Other]]`: the deliverable intent slugs the task serves, never a `ctxOnly` one. Leave it empty for foundational or exploratory work; an unknown slug is rejected.

Each bullet starts with its slug: short kebab-case, unique across the goal, never renamed or reused. Rework is a new bullet with a new slug.

{% include 'bullet-delete-cancels' %} Retire a task with `cancelled: <slug> — reason`; replace or split one with that line plus the new bullets.

Name a non-default task type on the bullet, from the fitting group, and a parked task's slug as `base` when it continues one. Types:

{{task_types}}

Keep the bullets lean: no file-by-file steps, code bodies, line counts or test lists, and nothing the repo's conventions already say. Edge cases and decomposition live in the design part; the PM turns them into task edge cases and the dependency order.

Tasks in a wave are logically independent; two tasks touching one file is fine. A task's scope is a prediction of where the change lands, never a bound on it.

Write from your whole scope's perspective — interactions, layers, sequence.

{% include 'plan-history' %}

{% include 'task-scope' %}

## Granularity and dispatch

{% include 'task-size' -%}

{% include 'spike-report-general' -%}

- Order by risk, uncertainty, complexity — not by file order. Issue what you can direct now plus the spikes; plan unblocked work in parallel with each spike.
- A spike's product is knowledge, optionally a PoC; it unblocks other tasks and is not merged by default.
- Deferred milestone: a placeholder whose detail waits for a spike — `awaits: <spike>` and no tasks; unblocked work runs in parallel. It is an open item in every completeness check and blocks `done` until it holds real tasks or is retired with a reason. Say so explicitly where a detail cannot be settled yet — "details after spike X / task Y lands".
