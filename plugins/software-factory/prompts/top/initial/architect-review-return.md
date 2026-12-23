{%- comment -%}scope: iteration{%- endcomment -%}
{% include 'architect/assignment' %}
{% include 'rules/no-ceremony' %}

## Plan review return

The plan review raised technical concerns. This is your one turn on them; no consult, no goal decision.

{% include 'architect/review-return' %}

## This turn

- iteration: IT; intent: IN; plan: PL; context pack: PK
- reviewers: RV

{% addendum %}
{%- comment -%}definitions{%- endcomment -%}

- `OU` = `{{ outcome_path }}`
- `V` = `{{ validate_cmd }}`
- `IT` = `{{ iteration }}`
- `IN` = `{{ intent_path }}`
- `PL` = `{{ plan_path }}`
- `PK` = `{{ pack_path }}`
- `RV` = `{{ reviewers }}`
- `TF` = {{ technical_findings_summary }}
- `TL` = `{{ technical_findings_path }}`
- `PN` = {{ plan_notes }}
- `FC` = `{{ finding_count }}`
  {%- comment -%}enddefinitions{%- endcomment -%}
