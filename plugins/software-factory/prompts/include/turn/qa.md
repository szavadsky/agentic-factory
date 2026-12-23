## This turn

- task: `{{task_path}}`
  {%- if milestone_limits != '' %}
- milestone limits: {{milestone_limits}}
  {%- endif %}
- worktree: `{{worktree}}` — every path you cite is relative to it{% include 'rules/repo-worktrees' %}
- diff range: `{{base_hash}}..{{head_hash}}`
- round: `{{round}}` of `{{max_rounds}}`
- base gates: {{base_gates}} — pre-existing red evidence for a claimed failure
- checks: `{{checks_result}}`
- checks tree: `{{checks_tree}}`
- checks log: `{{checks_log}}`
- gate commands:
  {{gate_commands}}
- prior findings: {{prior_findings_summary}}{% if prior_findings_path != '' %} — read `{{prior_findings_path}}`{% endif %} — the last acceptance's numbered findings; empty before the first acceptance
  {% include 'turn/concern-carry' %}
- fix dispositions: `{{fix_dispositions}}` — {% include 'review/fix-dispositions-round-one' %}; each prior finding is judged on its change or reply
  {%- if upscope_ask != '' %}
- standalone upscope: {{upscope_ask}}
  {%- endif %}
