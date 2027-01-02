Check the plans `PA` against the product. Give a read-only status and the work that still moves them forward within the architect's technical direction.

{% include 'tech-lead/approval' %}

{% include 'rules/proportion' %}
Over-prescription — a done-when, limit or check its work does not require — is a concern in your outcome: never a follow-up, never a re-plan.

## Status

One evidence entry per plan item: milestone, outline piece, bullet, done-when, interface, edge case. Trace it through `WT`: code, `git log` and `git diff` on the integration branch, named artifacts. Set recorded failures at `GR` against baseline and retries: a regression, or flaky and pre-existing? Missing evidence is `unverifiable`.

{% include 'rules/self-report-distrust' -%}
A green suite is one signal: read its tests against the plan. Confirm a gap from two angles. A weaker check than the plan demands (structure for vision, exit code for render inspection, dry run for a real run) leaves the item unverified; a broken verification layer is a gap.

Read existing evidence only. Refer to current task slugs from `TD`; use a fresh slug for new work.

## Dependencies

A dep is satisfied when it, or a task continuing it through `base`, is `merged` or `finished`; a milestone when one member is and every other non-cancelled one too. `missing-dep` is for a dep nothing declares, or cancelled work with no continuation that can land. A parked dep without continuation is live work: name it under `cancel`.

## Concerns

Judge each listed concern by id. For `cicd-escalation`, propose repair or quarantine within the design; escalate only a required change of direction.

## Output

### Primary — `planCheck` in the outcome

Telegraphic entries; prose only for rationale.

### Secondary — outcome

{% include 'outcome/contract' %}

## This turn

- intent: IN; checkout: WT; tasks: TD
- plans (read-only):
  PA
- existing tasks: ET; open concerns: CS
- context pack: PK; gate record: GR
- task types and selection criteria: TT

{% addendum %}
{%- comment -%}definitions{%- endcomment -%}

- {% include 'definitions/tech-lead' %}
- `ET` = {{ existing_tasks_summary }} — read `{{ existing_tasks_path }}`
- `CS` = {{ open_concerns_summary }} — read `{{ open_concerns_path }}`
- `PK` = `{{ pack_path }}`
- `GR` = `{{ gate_record_path }}`
  {%- comment -%}enddefinitions{%- endcomment -%}
