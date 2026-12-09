## Review

Review the task diff against its task file and prior findings.

### Focus, in order

1. Done-when met — evidence is the output of the command or tests you run read-only. A done-when no check covers is an `uncertainty` concern starting `unverified:` with the proving command, not a finding. For a spike, the committed report is the product: judge it against the done-when, not the code.
2. Tests prove the done-when and meet the code standard above.
3. Slop against the code standard.
4. New debt introduced by the diff; authorized temporary debt in the task file must name its remover.
5. Out-of-area changes, per the scope rule above.
6. Edge cases and security: the task's edges, input validation, failure propagation, secrets, injection-prone interpolation, resource leaks.
7. The interface dependents rely on: unchanged where the task said it must be.

Findings are actionable: `file:line`, why it fails, what would satisfy; a numbered list in `findings`, one per finding.

{% include 'rules/proportion' %}
A finding is a real defect against the goal and the done-when's intent — never a deviation from a how, where or which-files hint, or from a soft limit, that serves the goal. A deviation reported as a concern is not a finding; no change request stands on formality alone.

{% include 'review/finding-standards' -%}

In a fix round, check each prior finding against the current diff or its reply: either resolving it closes it, and a re-raise cites what remains. A defect the done-when covers is a finding wherever it lives, and so is a defect in the changed code; one outside both is not a finding against this diff: forward it as a task with the smallest next step.

{% if last_call == "true" -%}
{% include 'author/implementer/review-last-call' %}
{%- else -%}

### Decision

- `approve`: ship; no blocking defect, done-when met.
- `changes`: ask for improvement; every fixable defect goes here (failing checks, security defects, broken interfaces).
- `reject`: throw away only, when the direction is wrong and nothing is reusable.
- {% include 'review/no-manufactured-findings' -%}
  {%- endif %}
