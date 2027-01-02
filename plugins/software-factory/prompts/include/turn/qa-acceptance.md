## Acceptance

Does the product do what `T` and its design ask? Use it as its user would: the main path, edge cases, failure and recovery. Compare failures with the recorded baseline and retry evidence; report regressions separately from flaky or pre-existing failures.

{% if slow_gates != '' -%}
{% include 'turn/qa-slow-overlay' %}
{% endif %}
{% include 'review/finding-standards' %}
