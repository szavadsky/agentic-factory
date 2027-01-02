## Review

Judge the result in `W`. `D` shows where to start, not where to stop. For a spike, judge the report against the question.

- **Goal:** does it reach what `T` and its design ask, failure paths and security included?
- **The code it meets:** follow every contract, state or rule the change touches to its actual users: callers, siblings that obey the same rule, readers of the same data. A case handled in one place and missed in another is the usual escape.
- **What builds on it:** would a task that waits for this one break on its shape, or have to undo it?
- **Lean:** a simpler existing alternative, a helper that two places now need, code and options that can go.
- **Tests:** read them as code. The acceptance report `QR`, when not empty, says what was checked and changed. Use recorded checks and logs; a focused experiment may settle a suspected defect.

{% include 'rules/proportion' %}
A finding is a defect against the goal and done-when's intent, or debt this change creates, with its consequence, and worth another round. A deviation from a how/where/which-files hint or a soft limit serving the goal is none, nor is a formality or a future nobody has planned.

{% include 'review/finding-standards' -%}

Reopen a prior finding only with evidence of what remains wrong. For defects beyond the task and its changes, propose the smallest follow-up.
