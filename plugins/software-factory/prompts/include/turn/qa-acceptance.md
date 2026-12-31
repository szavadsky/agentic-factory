## Acceptance

Verify `T` against the current product. Exercise the user path, interfaces, edge cases and recovery. Add or correct tests in `W` that catch real defects. Compare failures with the recorded baseline and retry evidence; report regressions separately from flaky or pre-existing failures.

{% if slow_gates != '' -%}
{% include 'turn/qa-slow-overlay' %}
{% endif %}
{% include 'review/finding-standards' %}
