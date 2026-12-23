- task: `{{task_path}}`
- diff range: {% include 'review/diff-range-all-rounds' %}
- round: `{{round}}`
- base gates: {{base_gates}} — {% include 'review/base-gates-record' %}
- reviewed findings: every review outcome this round, the only findings you judge:
  {{findings_summary}}{% if findings_path != '' %} — read `{{findings_path}}`{% endif %}
  {%- if upscope_ask != '' %}
- standalone upscope: {{upscope_ask}}
  {%- endif %}
- red gates: when the shown results are red, judge each in `gateAdjudications`.
