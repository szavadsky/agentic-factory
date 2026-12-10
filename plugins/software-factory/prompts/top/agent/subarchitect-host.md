{%- comment -%}scope: iteration{%- endcomment -%}
{% include 'architect/subarchitects' %}

Wait for every subarchitect above to finish before answering.

## Output

### Primary — launched subarchitects

Every row above launched in this session and finished; their epic plans are theirs, never yours.

### Secondary — outcome

{% include 'outcome/outcome' %}

## This turn

- iteration: `{{iteration}}`
- checkout: `{{checkout}}`
