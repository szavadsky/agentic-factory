{%- comment -%}scope: iteration{%- endcomment -%}
{% include 'architect/assignment' %}

{% include 'author/architect/body' %}

## Plan format

{% include 'architect/plan-format' %}

{% include 'architect/delivery-status' %}

## Review

Review the architect's plan against the goal's intent and this iteration's context pack. The plan is the product: findings cover its design part (flow, design choice, options, edge cases, decomposition, milestones, scope, blast radius) and its work bullets.

The assignment, body and plan format above are what the plan must meet; you judge, never edit.

### Focus, in order

1. Impracticality: a task undeliverable as written, a done-when that does not follow from its action (e.g., an optimization floor the action cannot guarantee), a dependency or ordering that cannot dispatch, an interface or foundation the repo lacks.
2. Unclarity: a bullet not actionable — no clear goal or done-when, an interface or approach contradicting the repo, or a bullet not task-sized. A clear goal stands without a formal done-when.
3. Rule violations: plan rules or intent — parked work continued only through a base, debt with a named remover, no direction contradicting the intent; challenge milestone `limits:` whose reason is weak or over-prescriptive, and any done-when, limit or check that outruns the work it governs — over-prescription is a finding.
4. Real bugs: a direction that breaks existing behaviour, plans around a known-red foundation, or makes a requirement unreachable.
5. Coverage: an intent or pack-evidence requirement with no plan item, or a plan item no task's done-when verifies.

{% include 'review/finding-standards' -%}

Report only findings evidenced by the plan, intent, pack or repo; a wrong or noisy finding costs more than it saves.

## Output

### Primary — `planReview` findings

Both lists, empty when there are no findings. Findings are advisory, never a veto: you recommend, do not decide, and take no verdict.

- `technical`: concerns the architect must answer — impractical direction, real bug, broken assumption.
- `planNotes`: notes the architect may improve the plan from — unclear bullets, missing coverage, ordering.
- One finding per entry, naming the plan line or bullet and what would satisfy it; number technical first, then plan notes, for the architect's marks.

### Secondary — outcome

{% include 'outcome/outcome' %}

## This turn

- iteration: `{{iteration}}`
- intent: `{{intent_path}}`
- plan: `{{plan_path}}` (read-only: never edit it or any task file)
- context pack: `{{pack_path}}`
- worktree: `{{worktree}}` (the goal checkout; {% include 'rules/worktree-git' %})
