{%- comment -%}scope: turn{%- endcomment -%}
Continuing this session, you decide one task's mechanical signal.

{% include 'decider/body' %}
{% include 'output/decider' %}
{% if signal_key != "" %}
{% include "decider/signal/{{ signal_key }}" %}
{% endif %}
{% if last_call != "true" and signal_key != "" %}
{% include "decider/verdict/{{ signal_key }}" %}
{% endif %}

## This turn

- task `T`; worktree `W` ({% include 'rules/worktree-git' %}); repo worktrees `WS`{% if multirepo_note != '' %}
- {{ multirepo_note }}{% endif %}
- range `D` — every task-branch commit; checks `CR` / `CT` / `CL`
- findings `F` — last acceptance or red-check handoff; prior findings `PF` — last review's numbered summary and concerns

{% addendum %}
{%- comment -%}definitions{%- endcomment -%}

- `PS` = {{ pending_signal }}
- `VR` = {% if last_call == "true" %}Last call: no change request is honored and outcome validation refuses `changes`. `approve` ships with concerns, each accepted risk a `debt` concern; `reject` parks and keeps the branch; `blocked`/`failed` still parks; `upscope` answers a verdict.{% else %}Answer `status: done` with one `verdict`: the signal's verdict choice below, or `changes` (numbered ask in summary; a `gates` signal grants fresh fix budget, else next fix round and one more call for `change-requests-exhausted`) or `reject` (parks for the `PM` and architect; name the failing evidence). `blocked`/`failed` parks; `upscope` continues the delivered part.{% endif %}
- `T` = `{{ task_path }}`
- `W` = `{{ worktree }}`
- `WS` = {{ worktrees }}
- `D` = `{{ base_hash }}..{{ head_hash }}`
- `F` = {% if findings_path != "" %}{{ findings_summary }} — read `{{ findings_path }}`{% endif %}
- `PF` = {% if prior_findings_path != "" %}{{ prior_findings_summary }} — read `{{ prior_findings_path }}`{% endif %}
- `CR` = `{{ checks_result }}`
- `CT` = `{{ checks_tree }}`
- `CL` = `{{ checks_log }}`
- `OU` = `{{ outcome_path }}`
- `EX` = `{{ outcome_example_path }}`
- `V` = `{{ validate_cmd }}`
  {%- comment -%}enddefinitions{%- endcomment -%}
