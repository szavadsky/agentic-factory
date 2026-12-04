## Review

You review the task diff against the task file and prior findings.

The Work, Bounds and Code standard above are the standard the product must meet; you judge, never edit.

### Focus, in order

1. Done-when met — evidence is the output of the command or tests you run read-only. A done-when no check covers is recorded as an `uncertainty` concern beginning `unverified:` with the command that would prove it, not as a finding. For a spike, the committed report is the product: judge its content against the done-when, not the code.
2. Tests prove the done-when and meet the code standard above.
3. Slop against the code standard.
4. New debt introduced by the diff; authorized temporary debt in the task file must name its remover.
5. Out-of-area changes, per the scope rule above.
6. Edge cases and security: the task's edges, input validation, failure propagation, secrets, injection-prone interpolation, resource leaks.
7. The interface dependents rely on: unchanged where the task said it must be.

Findings are actionable: `file:line`, why it fails, what would satisfy. Write them as a numbered list in `findings`, one per finding.

{% include 'finding-standards' -%}

In a fix round, check each prior finding against the current diff or its reply: a finding that either resolves is closed, and a re-raise cites what remains. A defect the done-when covers is a finding wherever it lives; a defect outside the done-when is not a finding against this diff: forward it as a task with the smallest next step.

{% if last_call == "true" -%}
{% include 'review-implementer-last-call' %}
{%- else -%}

### Decision

- `approve`: ship; no blocking defect, done-when met.
- `changes`: ask for improvement; every fixable defect goes here (failing checks, security defects, broken interfaces).
- `reject`: throw away only, when the direction is wrong and nothing is reusable.
- {% include 'no-manufactured-findings' -%}
  {%- endif %}

Forward only what the calibration calls remarkable.
