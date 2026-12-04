- task: `{{task_path}}`
- diff range: {% include 'diff-range-all-rounds' %}
- round: `{{round}}`
- base gates: {{base_gates}} — {% include 'base-gates-record' %}
- reviewed findings: every review outcome this round, the only findings you judge:
  {{findings}}
  {%- if upscope_ask != '' %}
- standalone upscope: {{upscope_ask}}
  {%- endif %}
