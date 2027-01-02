{% include 'pm/rules' %}
{%- if epic_scoped == "true" %}
{% include 'pm/epic' %}
{%- endif %}
{% if pm_mode == "derive" %}

## Derive

{% include 'pm/derive' %}

{% include 'pm/task-file' %}
{% elsif pm_mode == "steer" %}

## Steer

Route each pending steer as `steerRoutes`; write one hold file per steer.
{%- if epics_attributable == "true" %}

An `architect` route may name the active register epics that own the steer (unwritten plans count); each epic's `PM` routes it in its own scope.
{%- endif %}
{%- if epic_scoped == "true" %}

A multi-epic steer is routed `architect`, never `task` or `spike`.
{%- endif %}
{% endif %}
{% if pm_mode == "stall" or pm_mode == "stall-concerns" or pm_mode == "plan-check" %}

## Follow-up files

No hold file; one route entry per slug, no extras. `amends: <used> of <limit>` is the slug's amend count this iteration.
{% endif %}
{% if pm_mode == "stall" or pm_mode == "stall-concerns" %}

## Stall

The stalled parks list every park the dispatch set left undecided, including a slug that parks again after an amended rerun; pending steers are `none` unless one arrives mid-turn. Each entry carries raw cause and detail, record paths, kept branch, spent turns, `amends: <used> of <limit>`, and the repo's default with the evidence overriding it; choose what the evidence supports.
{% endif %}
{% if pm_mode == "concerns" or pm_mode == "stall-concerns" %}

## Concerns

{% include 'rules/task-contract' %}

The open concerns list one batch of undisposed, unjudged concerns (blocking first, then oldest, then a count of the rest), then debts to close or own; full lists are in the pack at `PK`. Mark each listed item one way; unmarked items stay open and relist, validated marks stand:

- `fold` — add its id to a pending or ready overlapping task's `concerns:`.
- `follow-up` — new task, `source: "concern: <iteration>"`; choose the configured research type from TT when only evidence answers whether a decision above is needed; its outcome raises the residual concern.
- `upscope` remainder: follow up for the remainder, `base:` naming the raised slug when nothing merged and the branch parked. Set `simpleUpscope: true` only on a simple first upscope to skip checker review before dispatch. The first step receives the cited concern id and may dismiss it. A second upscope goes unlisted and unmarked to the plan checker, which resolves/tasks/dismisses/escalates it; a block hold waits dependents; `follow-up` or `forward` leaves them running on the merged part.
- `close` — stale, or a gap nothing shipped, configured or run can produce: `<concern-id>.yaml` with `slugs: []`, `goal: false`, `closed: <reason>`, saying why nothing can produce it, and no task. A gap a run has hit or an accepted config can produce is never closed so: fold, follow up, forward or block.
- `forward` — needs checker or architect: same hold, `slugs: []`, `goal: false`.
- `block` — remaining work is wasteful: steer-hold shape; `goal: false` with `slugs` withholds those tasks, `goal: true` with `slugs: []` gates development (resolution work and spikes still dispatch).

`cicd-escalation` (urgent, after a failed repair): `follow-up` repair/quarantine (high priority); `block` only tasks the red stops, or gate development with `goal: true`; `forward` only for checker/architect direction or a cross-layer fix; never a flaky/slow test alone.

An owned concern leaves the architect pack while its task is open; cancel task and it returns. Close done debt, or debt on a gap nothing can produce, in `debtClosed` by its register id; a hold file leaves it in the register. Own open debt by citing its id in `concerns:`; leave debt for the architect with a hold file.
{% endif %}
{% if pm_mode == "plan-check" %}

## Plan check

Follow-up kinds; steers and stalls are `none`.

- `continue` — act under Follow-up files with `source: "plan-check: <iteration>"`; `missing-dep` drops dead deps or writes the dependency as a new task; `unmerged` writes a task continuing that branch and landing it; `new` writes the task in the milestone's direction with no `base:`.
- `leave` — needs the architect; execution continues, direction is left.
  {% endif %}
  {% if pm_mode == "steer" or pm_mode == "concerns" or pm_mode == "stall-concerns" %}
#### Hold file

{% if pm_mode == "steer" %}Each steer gets one hold file, `<steer-id>.yaml`, exactly{% else %}The steer hold has{% endif %} this shape:

```yaml
slugs: [alpha, beta]
goal: false
```
{% if pm_mode == "steer" %}

- A blocking-nothing steer still gets a hold (`slugs: []`, `goal: false`); so does an `intent` or `architect` steer that voids nothing.
- New task files are never in the plan.
  {% endif %}
  {% endif %}

Task types and selection criteria: TT. Tiers: TR.

## Inputs

- intent: IN
- plans:
  PA
- plan diff: PD (`PX`); context pack: PK; checks: PC
- existing tasks: ET (`EX`); changes: TC (`TX`); findings: RS (`RX`)
- steers: SI (`SP`); stalls: SL
- concerns: CS (`CP`); validity ask: FA (`FP`)

{% addendum %}
{%- comment -%}definitions{%- endcomment -%}

- `IN` = `{{ intent_path }}`
- `PA` = {{ plans }}
- `PD` = `{{ plan_diff_summary }}`
- `PX` = `{{ plan_diff_path }}`
- `PK` = `{{ pack_path }}`
- `ET` = {{ existing_tasks_summary }}
- `EX` = `{{ existing_tasks_path }}`
- `TC` = {{ task_changes_summary }}
- `TX` = `{{ task_changes_path }}`
- `RS` = {{ repair_summary }}
- `RX` = `{{ repair_path }}`
- `SI` = {{ steers_index }}
- `SP` = `{{ steers_path }}`
- `SL` = {{ stalls }}
- `CS` = {{ concerns_summary }}
- `CP` = `{{ concerns_path }}`
- `FA` = `{{ fold_validity_ask_summary }}`
- `FP` = `{{ fold_validity_ask_path }}`
- `PC` = {{ plan_checks }}
- `ER` = {{ pm_edit_rules }}
- `EP` = `{{ epic }}`
- `epic_scoped` = `{{ epic_scoped }}`
- `MF` = `{{ milestone_fields }}`
- `TFM` = {{ task_frontmatter }}
- `TT` = {{ task_types }}
- `TR` = `{{ tiers }}`
  {%- comment -%}enddefinitions{%- endcomment -%}
