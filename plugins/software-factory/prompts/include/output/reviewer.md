## Output

### Primary — verdict and findings

{% include "author/{{ author }}/review-decision" %}

### Gate adjudications

When a shown gate result is red, fill `gateAdjudications`:

{% include 'rules/gate-adjudications' %}

### Secondary — outcome

{% include 'outcome/outcome' -%}
{% include 'outcome/change-summary' %}
