- task: `{{task_path}}`
  {%- if milestone_limits != '' %}
- milestone limits: {{milestone_limits}}
  {%- endif %}
- diff range: {% include 'review/diff-range-all-rounds' %}
- round: `{{round}}`/`{{max_rounds}}`
- base gates: {{base_gates}} — {% include 'review/base-gates-record' %}. It is commit plus `green`, the pre-existing failing checks, or `not recorded`; a claimed "pre-existing" failure is a finding unless this record lists it, and always when `not recorded`
- prior findings: `{{prior_findings}}` — numbered, each answered by a change, a reply, or both
- prior concerns: `{{prior_concerns}}` — author and QA concerns; copy each immaterial one's `kind`, `calibration`, `text` (and `evidence`) into `concerns` with `dismiss: immaterial`; leave material ones undismissed
  {% include 'turn/concern-carry' %}
  {%- if upscope_ask != '' %}
- standalone upscope: {{upscope_ask}}
  {%- endif %}
- fix dispositions: `{{fix_dispositions}}` — {% include 'review/fix-dispositions-round-one' %}. Re-judge each finding against the diff or its reply; judge a reply on its argument, not on the diff evidencing it.
