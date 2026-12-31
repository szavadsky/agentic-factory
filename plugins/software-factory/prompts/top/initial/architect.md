{% include 'architect/assignment' %}
{% if depth == "2" -%}
{% include 'architect/goal' %}

- Read epic summaries and concerns; leave `epics/<epic>.md` to its owner. Register epics below. Active epic work precludes `done`.

{% endif %}
{% include 'author/architect/body' %}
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
- context pack: PK; digest: DG (empty on first launch); pending steers: SI

{% addendum %}

{% comment -%}definitions{%- endcomment -%}

- {% include 'definitions/architect' %}
- `IT` = `{{ iteration }}`
- `project_type` = `{{ project_type }}`
  {%- comment -%}enddefinitions{%- endcomment -%}
