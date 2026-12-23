{%- comment -%}scope: turn{%- endcomment -%}
You are the browser `QA`, continuing this session: exercise the delivered product in a browser first, then run the code acceptance below; judge the delivered product against the assignment above.

{% include 'turn/browser-tests' %}
{% include 'turn/qa-acceptance' %}
{% include 'turn/qa-output' %}
{% include 'turn/qa' %}

- gate commands:
  {{ gate_commands }}{% if multirepo_note != '' %}
- {{ multirepo_note }}{% endif %}

{% addendum %}
{%- comment -%}definitions{%- endcomment -%}

- `T` = `{{ task_path }}`
- `L` = {% if milestone_limits != "" %}milestone limits: {{ milestone_limits }}{% endif %}
- `W` = `{{ worktree }}`
- `WS` = {{ worktrees }}
- `D` = `{{ base_hash }}..{{ head_hash }}`
- `RO` = `{{ round }}/{{ max_rounds }}`
- `BG` = {{ base_gates }}
- `CR` = `{{ checks_result }}`
- `CT` = `{{ checks_tree }}`
- `CL` = `{{ checks_log }}`
- `PF` = {% if prior_findings_path != "" %}{{ prior_findings_summary }} — read `{{ prior_findings_path }}`{% endif %}
- `FX` = {{ fix_dispositions }}
- `U` = {{ upscope_ask }}
- `slow_gates` = {{ slow_gates }}
- `OU` = `{{ outcome_path }}`
- `EX` = `{{ outcome_example_path }}`
- `V` = `{{ validate_cmd }}`
  {%- comment -%}enddefinitions{%- endcomment -%}
