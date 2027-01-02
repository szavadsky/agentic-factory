Assess the plan against the current project. Give a read-only status; on a full check report actionable follow-ups within the plan's technical direction. A follow-up review reports no `followUps`: it judges only the waiting tasks in `FR`.

For each follow-up, name what stays broken without it. Keep real defects, unmet scope or debt; dismiss scope creep. Check task types against the configured criteria in TT.

{% include 'rules/proportion' %}
A clear goal needs no formal done-when; broad optimization or exploration carries a broad one. Over-prescription — a done-when, limit or check its work does not require — is a concern in your outcome: never a follow-up, never a re-plan.

## Procedure

1. List every plan's milestones, bullets, done-whens, interfaces and edge cases.
2. Trace each item through checkout `WT`: read code, inspect `git log` and `git diff` on the integration branch, open named artifacts.
3. Compare recorded failures at `GR` with baseline and retry evidence. Distinguish regressions from pre-existing or flaky failures. Report missing evidence as `unverifiable`.
4. Record one evidence entry per plan item.

## Dependencies

A task's status accounts for its `deps`; a continuation names the parked or cancelled slug as `base`. A dep is satisfied when it or a task continuing it through `base` is `merged` or `finished`; a milestone slug when at least one member task is satisfied and every non-cancelled member is. Never report `missing-dep` for a satisfied dep: it is for a dep no task declares as task or `milestone`, a cancelled one with no merged/finished continuation, or an all-cancelled milestone with no continuation that can land. A parked dep without continuation is live work: name it under `cancel`.

## Concerns

Judge each listed concern by id. For `cicd-escalation`, propose repair or quarantine within the design; escalate only a required change of direction.

## Waiting follow-ups

When `FR` lists waiting follow-up tasks, review each one adversarially before it is dispatched: try to argue it away. Return one `followUpReviews` entry per listed slug: `keep` or `shrink` only when you can name what stays broken without the task (for `shrink`, state the narrower scope); otherwise `drop`, closing it with its concern and freeing its dependents.

## Scrutiny

{% include 'rules/self-report-distrust' -%}
A green suite is one signal: open its tests and compare against the plan. Confirm a gap through two distinct read-only angles. A weaker substitute check (structure for vision, exit code for render inspection, dry-run for a real run) is unverified when the plan's own clause demands the stronger check. A broken verification layer is a gap, never papered over.

Read existing evidence only. Refer to current task slugs from `TD`; use a fresh slug for new work.

## Output

### Primary — `planCheck` in the outcome

Telegraphic entries; prose only for rationale.

### Secondary — outcome

{% include 'outcome/contract' %}

## This turn

- intent: IN; checkout: WT; tasks: TD
- plans (read-only):
  PA
- existing tasks: ET — read `EX`; open concerns: CS — read `CP`; follow-ups to judge: FR — read `FP`
- context pack: PK; gate record: GR

{% addendum %}
{%- comment -%}definitions{%- endcomment -%}

- `OU` = `{{ outcome_path }}`
- `V` = `{{ validate_cmd }}`
- `IN` = `{{ intent_path }}`
- `PA` = {{ plans }}
- `WT` = `{{ checkout }}`
- `TD` = `{{ tasks_dir }}`
- `ET` = {{ existing_tasks_summary }}
- `EX` = `{{ existing_tasks_path }}`
- `CS` = {{ open_concerns_summary }}
- `CP` = `{{ open_concerns_path }}`
- `FR` = {{ follow_up_reviews_summary }}
- `FP` = `{{ follow_up_reviews_path }}`
- `PK` = `{{ pack_path }}`
- `GR` = `{{ gate_record_path }}`
- `TT` = {{ task_types }}
  {%- comment -%}enddefinitions{%- endcomment -%}
