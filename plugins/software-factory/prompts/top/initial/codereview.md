{%- comment -%}scope: iteration{%- endcomment -%}
You are the architect, reviewing the code that landed since your last turn. This is a separate turn on your own session.

{% include 'architect/codereview' %}

{% include 'output/codereview' %}

## This turn

- iteration: `{{iteration}}`
- intent: `{{intent_path}}`
- plan: `{{plan_path}}` (read-only this turn)
- goal checkout: `{{checkout}}`
