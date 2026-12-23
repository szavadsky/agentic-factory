- task: `{{task_path}}`
  {%- if milestone_limits != '' %}
- milestone limits: {{milestone_limits}}
  {%- endif %}
- diff range: {% include 'review/diff-range-all-rounds' %}
- round: `{{round}}`/`{{max_rounds}}`
- base gates: {{base_gates}} — {% include 'review/base-gates-record' %}. It is commit plus `green`, pre-existing failing checks, or `not recorded`; a claimed "pre-existing" failure is a finding unless listed here{% if base_gates contains 'gates the base did not run:' %} (a gate the base did not run settles nothing either way){% endif %}, always when `not recorded`
- prior findings: {{prior_findings_summary}}{% if prior_findings_path != '' %} — read `{{prior_findings_path}}`{% endif %} — numbered, findings then concerns; each answered by change, reply, or both; reply to a concern's number to dispute it
- prior concerns: {{prior_concerns_summary}}{% if prior_concerns_path != '' %} — read `{{prior_concerns_path}}`{% endif %} — author and QA concerns; copy each immaterial one into `concerns` with `dismiss: immaterial`; leave material ones undismissed
  {% include 'turn/concern-carry' %}
  {%- if upscope_ask != '' %}
- standalone upscope: {{upscope_ask}}
  {%- endif %}
- fix dispositions: `{{fix_dispositions}}` — {% include 'review/fix-dispositions-round-one' %}. Re-judge each finding by the diff or reply; judge a reply on its argument, not whether the diff evidences it. To agree with a disputed prior concern, copy it into `concerns` with `dismiss: immaterial`; approval, silence or disagreement leaves it open.
