`PS` = {{ pending_signal }}
- `VR` = {% if last_call == "true" %}Approve a safe, net-positive result with accepted risks recorded as debt concerns and any unfinished scope in `ending.upscope`. Otherwise reject with evidence or use the applicable non-integration ending.{% else %}Choose a supported disposition for the signal. For changes, give a numbered, actionable request. For rejection, cite the blocking evidence.{% endif %}
- `T` = `{{ task_path }}`
- `W` = `{{ worktree }}`
- `WS` = {{ worktrees }}
- `D` = `{{ base_hash }}..{{ head_hash }}`
- `F` = {% if findings_path != "" %}{{ findings_summary }} — read `{{ findings_path }}`{% endif %}
- `PF` = {% if prior_findings_path != "" %}{{ prior_findings_summary }} — read `{{ prior_findings_path }}`{% endif %}
- {% include 'definitions/checks' %}
- {% include 'definitions/outcome' %}