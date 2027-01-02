`OU` = `{{ outcome_path }}`
- `V` = `{{ validate_cmd }}`
- `IN` = `{{ intent_path }}`
- `PA` = {{ plans }}
- `WT` = `{{ checkout }}`
- `TD` = `{{ tasks_dir }}`
- `TT` = {{ task_types }}
- `CH` = `{{ concern_history_path }}`
{%- if tech_lead_job == "review" %}
- `IT` = `{{ iteration }}`
- `QD` = `{{ queue_dir }}`
- `XR` = {{ execution_review_summary }} — read `{{ execution_review_path }}`
- `TR` = `{{ tiers }}`
- `TFM` = {{ task_frontmatter }}
{%- else %}
- `ET` = {{ existing_tasks_summary }}
- `EX` = `{{ existing_tasks_path }}`
- `CS` = {{ open_concerns_summary }}
- `CP` = `{{ open_concerns_path }}`
- `PK` = `{{ pack_path }}`
- `GR` = `{{ gate_record_path }}`
{%- endif %}
