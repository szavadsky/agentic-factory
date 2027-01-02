`author` = `{{ author }}`
- `T` = `{{ task_path }}`
- `L` = {% if milestone_limits != "" %}milestone limits: {{ milestone_limits }}{% endif %}
- `D` = `{{ base_hash }}..{{ head_hash }}`
- `RO` = `{{ round }}/{{ max_rounds }}`
- `BG` = {{ base_gates }}
- `PF` = {% if prior_findings_path != "" %}{{ prior_findings_summary }} — read `{{ prior_findings_path }}`{% endif %}
- `PC` = {% if prior_concerns_path != "" %}{{ prior_concerns_summary }} — read `{{ prior_concerns_path }}`{% endif %}
- `U` = {{ upscope_ask }}
- `FX` = {{ fix_dispositions }}
- {% include 'definitions/checks' %}
- `W` = `{{ worktree }}`
- `WS` = {{ worktrees }}
{%- if qa_report_path != "" %}
- `QR` = `{{ qa_report_path }}`
{%- endif %}
- `OPEN` = {{ upscope_raise | default: "none" }}
{%- if task_fit_path != "" %}
- `FIT` = `{{ task_fit_path }}`
{%- endif %}
- {% include 'definitions/outcome' %}
- `RULE` = {% if last_call == "true" %}Last call: approve only if integration is safe and net positive. Record accepted risks as concerns and any unfinished scope in `ending.upscope`. Otherwise reject with the blocking evidence.{% else %}Approve when the delivered part meets its goal with no material defect. Otherwise request changes with specific findings. A minor follow-up is appropriate only when it needs no further review.{% endif %}