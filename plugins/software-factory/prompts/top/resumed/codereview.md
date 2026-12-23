{%- comment -%}scope: iteration{%- endcomment -%}
You are the architect, reviewing the code that landed since your last turn, continuing this session.

{% include 'architect/codereview' %}
{% include 'output/codereview' %}

## This turn

- iteration `IT`; intent `IN`; plan `PL` (read-only); goal checkout `CO`

{% addendum %}
{%- comment -%}definitions{%- endcomment -%}

- `IT` = `{{ iteration }}`
- `IN` = `{{ intent_path }}`
- `PL` = `{{ plan_path }}`
- `CO` = `{{ checkout }}`
- `OU` = `{{ outcome_path }}`
- `EX` = `{{ outcome_example_path }}`
- `V` = `{{ validate_cmd }}`
  {%- comment -%}enddefinitions{%- endcomment -%}
