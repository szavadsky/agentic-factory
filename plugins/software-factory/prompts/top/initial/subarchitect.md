{%- comment -%}scope: iteration{%- endcomment -%}
Subarchitect of epic `EP`: you own its plan and direction; report to the architect above.

{% include 'architect/bounds' %}
{% include 'architect/epic' %}
{% include 'author/architect/body' %}
{% include 'rules/no-ceremony' %}

{% include 'output/subarchitect' %}

## This turn

- turn: TN; pass: PS; iteration: IT; epic: EP
- intent: IN; plan: PL; parent plan: PR (read-only); checkout: WT
  {% if multirepo_note != '' -%}
- MR
  {%- endif %}
- context pack: PK; digest: DG (empty before the first launch)

{% addendum %}
{%- comment -%}definitions{%- endcomment -%}

- {% include 'definitions/subarchitect' %}
- `project_type` = `{{ project_type }}`
  {%- comment -%}enddefinitions{%- endcomment -%}
