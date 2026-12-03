- task: `{{task_path}}`
- diff range: {% include 'diff-range-all-rounds' %}
- round: `{{round}}`
- base gates: {{base_gates}} — {% include 'base-gates-record' %}
- reviewed findings: the review's summary, concerns and forward lines, the only findings you judge:
  {{findings}}
  {%- if upscope_ask != '' %}
- standalone upscope: {{upscope_ask}}
  {%- endif %}
