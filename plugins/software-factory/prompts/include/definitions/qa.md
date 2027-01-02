`T` = `{{ task_path }}`
- `L` = {% if milestone_limits != "" %}milestone limits: {{ milestone_limits }}{% endif %}
- `W` = `{{ worktree }}`
- `WS` = {{ worktrees }}
- `D` = `{{ base_hash }}..{{ head_hash }}`
- `RO` = `{{ round }}/{{ max_rounds }}`
- `BG` = {{ base_gates }}
- {% include 'definitions/checks' %}
- `PF` = {% if prior_findings_path != "" %}{{ prior_findings_summary }} — read `{{ prior_findings_path }}`{% endif %}
- `FX` = {{ fix_dispositions }}
- `U` = {{ upscope_ask }}
- `slow_gates` = {{ slow_gates }}
{%- if task_fit_path != "" %}
- `FIT` = `{{ task_fit_path }}`
{%- endif %}
- {% include 'definitions/outcome' %}
- `OPEN` = {{ upscope_raise | default: "none" }}
- `RULE` = {% if last_call == "true" %}Accept a verified result with any residual concerns. Otherwise use the applicable non-integration ending with evidence.{% else %}Accept a verified result or request changes for specific failures.{% endif %}