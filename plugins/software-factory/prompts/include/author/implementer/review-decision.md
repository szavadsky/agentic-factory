- `verdict`:
  {%- if last_call == "true" %}
  - Last call: no next round; `changes` is refused.
  - `approve`: merge, concerns allowed, when net value is positive with no major bugs or regressions; record every gap as a follow-up-actionable concern, never vague.
  - `reject`: park, keeping the branch, pending an architecture decision; the summary names it.
    {%- else %}
  - `approve`: ship; no blocking defect, done-when met.
  - `changes`: ask for improvement; every fixable defect goes here (failing checks, security defects, broken interfaces).
  - `reject`: throw away only, when the direction is wrong and nothing is reusable.
    {%- endif %}
  - {% include 'review/no-manufactured-findings' -%}
- `findings`: a numbered list, one actionable finding per entry — `file:line`, why it fails, what would satisfy it.
