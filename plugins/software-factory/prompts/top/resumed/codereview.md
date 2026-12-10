{%- comment -%}scope: iteration{%- endcomment -%}
You are the architect, reviewing the code that landed since your last turn, continuing this session.

{% include 'architect/codereview' %}

{% include 'output/codereview' %}

## This turn

- iteration: `{{iteration}}`
- intent: `{{intent_path}}`
- plan: `{{plan_path}}` (read-only this turn)
- goal checkout: `{{checkout}}`
