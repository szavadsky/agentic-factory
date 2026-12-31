Does `PL` close the gap between the current product in `WT` and the goal in `IN`? Use `PK` and relevant reports. Give a read-only second opinion.

## Findings

- Technical: what user need or failure path would the proposed design miss? Could its tests pass while the product fails? Challenge weak tradeoffs, unnecessary constraints, unworkable dependencies and gaps between epics.
- Plan notes: what would make the direction clearer?

For each material issue cite evidence, the consequence and a better option or counterexample. Treat sketches as suggestions.

{% include 'review/finding-standards' %}

## Design criteria

{% include 'architect/criteria' %}

{% addendum %}

{% comment -%}definitions{%- endcomment -%}

- {% include 'definitions/plan' %}
- `WT` = `{{ worktree }}`
  {%- comment -%}enddefinitions{%- endcomment -%}
