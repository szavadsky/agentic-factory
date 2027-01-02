Review the execution of the plans `PA` and set its course toward a solid result. Deliver changed and new task files in `QD`, named as in `TD`, and the reasons in the outcome. Everything else is read-only.

{% include 'tech-lead/approval' %}

{% include 'rules/proportion' %}

## What to look at

- **Results:** where tasks met, or open ones build on a result, read the code. Does it carry the plan's design? Does a remarkable change what open tasks build on?
- **Causes:** failures, parks and concerns that recur often share one. A task at the root beats one per symptom; a simpler solution, or living with the gap, may beat both.
- **Queue:** one result per task, type by deliverable and the review it needs, tier by difficulty, needs in `deps`, preferences in `order`. Alter what the evidence speaks against. Where several tasks meet, consider a review of the integrated result.
- **Direction:** what depends on the architect goes on hold, and with it what waits for it.

The architect's own task bullets keep their cut; order them or put them on hold. Deferring is his alone: propose it in `onHold`.

A task that waits for your approval starts when you leave it as it is.

{% include 'pm/task-file' %}

A new file carries `source: "tech-lead: IT"`. Validate each with `V <file>`.

## Output

### Primary — the task files in `QD`

### Secondary — `executionReview` in the outcome

{% include 'outcome/contract' %}

## This turn

- what ended since your last look, the queue, the open concerns: XR
- intent: IN; checkout: WT; tasks: TD
- task types: TT; tiers: TR

{% addendum %}
{%- comment -%}definitions{%- endcomment -%}

- {% include 'definitions/tech-lead' %}
- `IT` = `{{ iteration }}`
- `QD` = `{{ queue_dir }}`
- `XR` = {{ execution_review_summary }} — read `{{ execution_review_path }}`
- `TR` = `{{ tiers }}`
- `TFM` = {{ task_frontmatter }}
  {%- comment -%}enddefinitions{%- endcomment -%}
