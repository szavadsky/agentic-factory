{%- comment -%}scope: turn{%- endcomment -%}You are the {{role}}. Your turn settled no {{deliverable}} and did not finish the task. Describing the work is not delivering it.

Work in `{{worktree}}` on the task at `{{task_path}}`{% if worktrees != '' %}, and in these repository worktrees:{{worktrees}}{% endif %}. Read that task file now, make the edits its done-when asks for, run the gates, then deliver the outcome. Do the work in this session.

{{repair_findings}}

Deliver the outcome file at `{{outcome_path}}`: schema `{{outcome_schema_path}}`; filled example `{{outcome_example_path}}` (read it before writing); validate with `{{validate_cmd}} {{outcome_path}}`.
Verified facts only; mark inference `[INFERENCE]` or drop it. No files beyond the step's ask; no narration.

{%- comment -%}definitions{%- endcomment -%}

- `outcome_path` = `{{ outcome_path }}`
- `outcome_schema_path` = `{{ outcome_schema_path }}`
- `outcome_example_path` = `{{ outcome_example_path }}`
- `validate_cmd` = `{{ validate_cmd }}`
  {%- comment -%}enddefinitions{%- endcomment -%}
