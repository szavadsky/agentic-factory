Select `packFullSections` for the current goal. Start with `PACK` and consult only relevant keys in `DATA`. Use `INTENT`, `PLAN` and `CHECKOUT` as read-only references. For missing or unreadable data, report `blocked` with the cause.

{% include 'rules/pack-sections' %}
{% include 'outcome/report' %}

{% comment -%}definitions{%- endcomment -%}

- `PACK` = `{{ pack_path }}`
- `DATA` = `{{ context_data_path }}`
- `INTENT` = `{{ intent_path }}`
- `PLAN` = `{{ plan_path }}`
- `CHECKOUT` = `{{ checkout }}`
- `OUTCOME_SCHEMA` = `{{ outcome_schema_path }}`
  {%- comment -%}enddefinitions{%- endcomment -%}
