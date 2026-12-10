## Output

### Primary — that one task file in `{{tasks_dir}}`

Write only the task file and the outcome. {% include 'rules/never-change-checkout' %} Schema `{{ schemas_dir }}/task.schema.json`; validate it before ending the turn: `{{validate_cmd}} <file>`.

{% include 'rules/task-frontmatter' %}

For the front's file: `type` ({{class_types}}). {% include 'rules/front-file' %}

### Secondary — outcome

{% include 'outcome/outcome' %}

{% include 'turn/front' %}
