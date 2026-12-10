{%- comment -%}scope: iteration{%- endcomment -%}
{% include 'architect/subarchitects' %}

Wait for every subarchitect above to finish before answering.

{% include 'outcome/outcome' %}

## This turn

- iteration: `{{iteration}}`
- checkout: `{{checkout}}`
- outcome path: `{{outcome_path}}`
