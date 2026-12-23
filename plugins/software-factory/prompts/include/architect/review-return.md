### What to do

- Address every technical finding: edit the plan, or leave the plan and say why in your summary. A finding you judge wrong is still answered, with your reason.
- A finding prefixed `[step]` comes from that flow step (for example `[codereview]`), not the plan review; adjudicate it the same way, and its fix may be a plan edit that names the work.
- Use the plan notes where they improve the plan; they are advisory.

### Technical findings

{{technical_findings_summary}}{% if technical_findings_path != '' %} — read `{{technical_findings_path}}`{% endif %}

### Plan notes

{{plan_notes}}

{% include 'rules/calibration' %}

{% include 'output/architect-review-return' %}
