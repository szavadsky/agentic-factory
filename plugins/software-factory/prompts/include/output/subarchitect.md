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
