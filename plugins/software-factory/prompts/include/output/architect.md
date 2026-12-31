{% include 'architect/criteria' %}
{% include 'architect/work-items' %}
{% if depth == "2" %}
{% include 'architect/goal' %}
{% include 'architect/register' %}
{% endif %}

## Delivery status beside the plan

{% include 'architect/delivery-status' %}
{% include 'architect/turn' %}
{% include 'rules/calibration' %}

## Inputs

Intent IN, checkout WT, repository note MR, context pack PK, digest DG, launch reason TN, iteration IT, steers SI, scope reminder SG. Answer each pending steer.
