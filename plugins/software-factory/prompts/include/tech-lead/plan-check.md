Check the plans `PA` against the product. Give a read-only status and the work that still moves them forward within the architect's technical direction.

{% include 'tech-lead/approval' %}

{% include 'rules/proportion' %}
Over-prescription — a done-when, limit or check its work does not require — is a concern in your outcome: never a follow-up, never a re-plan.

## Procedure

1. List every plan's milestones, outline pieces, bullets, done-whens, interfaces and edge cases.
2. Trace each item through checkout `WT`: read code, inspect `git log` and `git diff` on the integration branch, open named artifacts.
3. Compare recorded failures at `GR` with baseline and retry evidence. Distinguish regressions from pre-existing or flaky failures. Report missing evidence as `unverifiable`.
4. Record one evidence entry per plan item.

## Dependencies

A task's status accounts for its `deps`; a continuation names the parked or cancelled slug as `base`. A dep is satisfied when it or a task continuing it through `base` is `merged` or `finished`; a milestone slug when at least one member task is satisfied and every non-cancelled member is. Never report `missing-dep` for a satisfied dep: it is for a dep no task declares as task or `milestone`, a cancelled one with no merged/finished continuation, or an all-cancelled milestone with no continuation that can land. A parked dep without continuation is live work: name it under `cancel`.

## Concerns

Judge each listed concern by id. For `cicd-escalation`, propose repair or quarantine within the design; escalate only a required change of direction.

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
- existing tasks: ET — read `EX`; open concerns: CS — read `CP`
- context pack: PK; gate record: GR
- task types and selection criteria: TT
