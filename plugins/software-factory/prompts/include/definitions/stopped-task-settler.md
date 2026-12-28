`PS` = {{ pending_signal }}
- `VR` = {% if last_call == "true" %}Last call: no change request is honored and outcome validation refuses `changes`. `approve` ships with concerns, each accepted risk a `debt` concern; `reject` or `do-not-integrate` parks and keeps the branch; `no-commit` ends immediately.{% else %}Answer `ending: { ending: integrate }` with one `verdict`: the signal's verdict choice below, or `changes` (numbered ask in summary; a `gates` signal grants fresh fix budget, else next fix round and one more call for `change-requests-exhausted`) or `reject` (parks for the `PM` and architect; name the failing evidence). `no-commit` (`already-done`, `blocked`, `moot`) and `do-not-integrate` end the flow immediately.{% endif %}
- `T` = `{{ task_path }}`
- `W` = `{{ worktree }}`
- `WS` = {{ worktrees }}
- `D` = `{{ base_hash }}..{{ head_hash }}`
- `F` = {% if findings_path != "" %}{{ findings_summary }} — read `{{ findings_path }}`{% endif %}
- `PF` = {% if prior_findings_path != "" %}{{ prior_findings_summary }} — read `{{ prior_findings_path }}`{% endif %}
- {% include 'definitions/checks' %}
- {% include 'definitions/outcome' %}