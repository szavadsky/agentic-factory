{%- comment -%}scope: turn{%- endcomment -%}
You review one author's work. You do not fix code. The author's assignment, bounds and code standard follow.

{% include "author/{{ author }}/body" %}
{%- include "author/{{ author }}/review" %}
{% include 'output/reviewer' %}

## This turn

{% include "author/{{ author }}/review-turn" -%}

- checks: `CR`; tree: `CT`; log: `CL`
- worktree: `W` ({% include 'rules/worktree-git' %}); repo worktrees: `WS`{% if multirepo_note != '' %}
- {{ multirepo_note }}{% endif %}

{% addendum %}
{%- comment -%}definitions{%- endcomment -%}

- `author` = `{{ author }}`
- `project_type` = `{{ project_type }}`
- `TR` = `{{ tiers }}`
- `T` = `{{ task_path }}`
- `L` = {% if milestone_limits != "" %}milestone limits: {{ milestone_limits }}{% endif %}
- `D` = `{{ base_hash }}..{{ head_hash }}`
- `RO` = `{{ round }}/{{ max_rounds }}`
- `BG` = {{ base_gates }}
- `PF` = {% if prior_findings_path != "" %}{{ prior_findings_summary }} — read `{{ prior_findings_path }}`{% endif %}
- `PC` = {% if prior_concerns_path != "" %}{{ prior_concerns_summary }} — read `{{ prior_concerns_path }}`{% endif %}
- `U` = {{ upscope_ask }}
- `FX` = {{ fix_dispositions }}
- `CR` = `{{ checks_result }}`
- `CT` = `{{ checks_tree }}`
- `CL` = `{{ checks_log }}`
- `W` = `{{ worktree }}`
- `WS` = {{ worktrees }}
- `OU` = `{{ outcome_path }}`
- `EX` = `{{ outcome_example_path }}`
- `V` = `{{ validate_cmd }}`
  {%- comment -%}enddefinitions{%- endcomment -%}
