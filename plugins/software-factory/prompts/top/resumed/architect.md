Update `PL` from `IN`, `PK` and pending steers. Answer each steer.

{% include 'architect/ownership' %}
{% include 'architect/turn' %}

{% include 'architect/scope' %}
{% include 'rules/no-ceremony' %}

SG

{% include 'output/architect' %}
{% if depth == "2" -%}
{% include 'architect/register' %}
{%- endif %}

## This turn

- turn: TN; iteration: IT; intent: IN; plan: PL; checkout: WT
  {% if multirepo_note != '' -%}
- MR
  {%- endif %}
- context pack: PK; digest: DG; pending steers: SI

{% addendum %}

{% comment -%}definitions{%- endcomment -%}

- {% include 'definitions/architect' %}
- `IT` = `{{ iteration }}`
- `project_type` = `{{ project_type }}`
  {%- comment -%}enddefinitions{%- endcomment -%}
