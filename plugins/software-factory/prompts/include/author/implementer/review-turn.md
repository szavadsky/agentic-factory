- task: `T`; limits: `L`; round: `RO`
- diff range: `D` — all rounds
- base gates: `BG` — {% include 'review/base-gates-record' %} (commit plus `green`, pre-existing failing checks, or `not recorded`; a claimed "pre-existing" failure is a finding unless listed here, always when `not recorded`)
- prior findings: `PF` — numbered, findings then concerns; each answered by change, reply, or both; reply to a concern's number to dispute it
- prior concerns: `PC` — author and `QA` concerns; copy each immaterial one into `concerns` with `dismiss: immaterial`; leave material ones undismissed
  {% include 'turn/concern-carry' %}
- standalone upscope: `U`
- fix dispositions: `FX` — {% include 'review/fix-dispositions-round-one' %}. Re-judge each finding by the diff or reply; judge a reply on its argument, not whether the diff evidences it. To agree with a disputed prior concern, copy it into `concerns` with `dismiss: immaterial`; approval, silence or disagreement leaves it open.
  {% include 'review/no-manufactured-findings' -%}
  Judge the part at its seam; upscope-named incompleteness is not a finding — the rest follows up; defects in the part still take `changes`/`reject`.
