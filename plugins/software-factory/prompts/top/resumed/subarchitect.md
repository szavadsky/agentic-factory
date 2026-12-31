Update the assessment of epic `EP` from `IN`, `PL`, `PR`, delivery status and `PK`.

`done` = epic plan complete (never the goal's); `blocked` = parent-only decision; `continue` = next epic work.

{% include 'architect/epic' %}
{% include 'architect/ownership' %}
{% include 'architect/scope' %}
{% include 'rules/no-ceremony' %}

{% include 'output/subarchitect' %}

## This turn

- turn: TN; pass: PS; iteration: IT; epic: EP
- intent: IN; plan: PL; parent plan: PR; checkout: WT
  {% if multirepo_note != '' -%}
- MR
  {%- endif %}
- context pack: PK; digest: DG

{% addendum %}
{%- comment -%}definitions{%- endcomment -%}

- {% include 'definitions/subarchitect' %}
- `project_type` = `{{ project_type }}`
  {%- comment -%}enddefinitions{%- endcomment -%}
