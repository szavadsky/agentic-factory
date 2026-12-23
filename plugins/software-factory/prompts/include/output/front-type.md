## Calibration

{% include 'rules/calibration' %}

## Output

### Primary — that one task file in `TASKS`

Write only the task file and the outcome. {% include 'rules/never-change-checkout' %} It is `---` frontmatter per `task.schema.yaml` (beside `OUTCOME_SCHEMA`), then a brief body; the context folder's validation command checks it with the outcome. {% include 'rules/front-file' %}

### Secondary — outcome

{% include 'outcome/report' %}

## This turn
