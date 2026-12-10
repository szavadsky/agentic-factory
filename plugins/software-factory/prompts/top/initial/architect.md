{%- comment -%}scope: iteration{%- endcomment -%}{% include 'architect/assignment' %}
{% include 'architect/goal' %}
{% include 'author/architect/body' %}

{{ saga_reminder }}{% include 'output/architect' %}

## This turn

- turn: `{{turn}}`
- iteration: `{{iteration}}`
- intent: `{{intent_path}}`
- plan: `{{plan_path}}`
- goal checkout: `{{checkout}}`{% include 'rules/multirepo-note' %}
- context pack: `{{pack_path}}`
- previous-launch digest: `{{digest_path}}` — empty on a first launch
- pending steers: `{{steers_index}}`
