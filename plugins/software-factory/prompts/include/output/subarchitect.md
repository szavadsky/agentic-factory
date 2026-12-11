## Output

### Primary

#### Epic plan `{{plan_path}}`

On this epic's first turn (`turn` = `first`) create it if missing.

{% include 'architect/plan-format' %}

#### Delivery status `epics/{{epic}}/delivery-status.md`

One full row per slug the goal's delivery status moves to you, `planned` naming this plan's bullets:

{% include 'architect/delivery-status-rows' %}

### Secondary — outcome

{% include 'outcome/outcome' -%}

- `summary`: the parent's one-paragraph brief in its pack and the iteration summary — epic status, decisions, what crosses the epic boundary.
- `concerns`: carry the detail, one per open issue the parent must act on; at your level `architect` means the parent, while `owner` concerns still reach the goal summary.
- `decision`: `done` — this epic's plan is complete, never the goal's done; `blocked` — a decision only the parent can make; `continue` — names the next epic work.
  {%- if pass == "report" %} This report pass: `done` only when the plan is complete and every task terminal, else `continue`.{%- endif %}
