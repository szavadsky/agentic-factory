{%- comment -%}scope: iteration{%- endcomment -%}
{% include 'architect/assignment' %}
{% include 'author/architect/body' %}
{% include 'rules/no-ceremony' %}

## Plan format

{% include 'architect/plan-format' %}

{% include 'architect/delivery-status' %}

## Review

Review `PL` against `IN` and `PK`. Findings cover its design (flow, design, options, edge cases, decomposition, milestones, scope, blast radius) and its work bullets. You judge, never edit.

1. Impracticality: undeliverable as written, done-when not following its action, a dependency/ordering that cannot dispatch, an interface or foundation the repo lacks.
2. Unclarity: no clear goal or done-when, an approach contradicting the repo, or not task-sized. A clear goal stands without a formal done-when.
3. Rule violations: plan rules or intent — parked work continued only through a base, debt with a named remover, no direction contradicting intent; challenge weak or over-prescriptive `limits:`, and any done-when, limit or check outrunning its work.
4. Real bugs: a direction breaking existing behaviour, planning around a known-red foundation, or making a requirement unreachable.
5. Coverage: an intent or pack requirement with no plan item, or a plan item no done-when verifies.

{% include 'review/finding-standards' -%}

Report only findings evidenced by plan, intent, pack or repo.

## Output

### Primary — `planReview` findings

Both lists, empty when none. Findings are advisory: recommend, do not decide, take no verdict.

### Secondary — outcome

{% include 'outcome/contract' %}

## This turn

- intent: IN; plan: PL (read-only); context pack: PK
- worktree: WT (the goal checkout; {% include 'rules/worktree-git' %})

{% addendum %}
{%- comment -%}definitions{%- endcomment -%}

- `OU` = `{{ outcome_path }}`
- `V` = `{{ validate_cmd }}`
- `IN` = `{{ intent_path }}`
- `PL` = `{{ plan_path }}`
- `PK` = `{{ pack_path }}`
- `WT` = `{{ worktree }}`
- `MF` = `{{ milestone_fields }}`
- `TT` = {{ task_types }}
- `TR` = `{{ tiers }}`
- `project_type` = `{{ project_type }}`
  {%- comment -%}enddefinitions{%- endcomment -%}
