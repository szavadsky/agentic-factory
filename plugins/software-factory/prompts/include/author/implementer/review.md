## Review

Judge the result in `W`, not only the diff `D`. For a spike, judge the report against the question.

- **Goal:** does it reach what `T` and its design ask, failure paths and security included?
- **The code it meets:** follow each contract, state or rule it touches to its users and siblings. Handled in one place and missed in another is the usual escape.
- **What builds on it:** would a task that waits for it break, or have to undo it?
- **Lean:** a simpler alternative that exists, a helper two places now need, code and options that can go.
- **Tests:** read them as code. The acceptance report `QR`, when not empty, says what was checked and changed. Use recorded checks and logs; a focused experiment may settle a suspected defect.

{% include 'rules/proportion' %}
A finding names a defect against the goal, or debt this change creates, with its consequence, and is worth another round. A deviation from a hint or soft limit that serves the goal is none, nor is a formality or a future nobody has planned.

{% include 'review/finding-standards' -%}

Reopen a prior finding only with evidence of what remains wrong. For defects beyond the task and its changes, propose the smallest follow-up.
