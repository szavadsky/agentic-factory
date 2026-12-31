## Review

Judge the current result against `T`, including relevant pre-existing gaps. Use the diff to trace causes and regressions. For a spike, judge the report against the question.

- Check the behaviour, dependent interfaces, failure paths, security, test quality and new debt.
- Use recorded checks and logs. If verification is missing, raise `uncertainty` with `unverified:` and a proving command. A focused experiment may settle a suspected defect.
- Judge changes by the intended result, wherever the code lives.

{% include 'rules/proportion' %}
A finding is a real defect against the goal and done-when's intent, never deviation from a how/where/which-files hint or a soft limit serving the goal. A deviation reported as a concern is not a finding; no change request stands on formality alone.

{% include 'review/finding-standards' -%}

Reopen a prior finding only with evidence of what remains wrong. For defects beyond the task and its changes, propose the smallest follow-up.
