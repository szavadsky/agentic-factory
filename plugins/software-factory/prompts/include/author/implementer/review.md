## Review

Review task diff against its task file and prior findings.

### Focus

1. Done-when met — evidence is output from the read-only command or tests you run. A done-when no check covers is an `uncertainty` concern starting `unverified:` with the proving command, not a finding. For a spike the report is the product — committed, or outside git on `nogit`: judge it against the done-when, not the code.
2. Tests prove the done-when and meet the code standard.
3. Slop against the code standard.
4. New debt from the diff; authorized temporary debt in the task file names its remover.
5. Out-of-area changes per the scope rule above.
6. Edge cases and security: the task's edges, input validation, failure propagation, secrets, injection-prone interpolation, resource leaks.
7. Interfaces dependents rely on: unchanged where the task says so.

{% include 'rules/proportion' %}
A finding is a real defect against the goal and done-when's intent, never deviation from a how/where/which-files hint or a soft limit serving the goal. A deviation reported as a concern is not a finding; no change request stands on formality alone.

{% include 'review/finding-standards' -%}

In a fix round, judge each prior finding by the diff or reply: resolving closes it; a re-raise cites what remains. A defect the done-when or changed code covers is a finding wherever it lives; one outside both is not: forward a task with the smallest next step.
