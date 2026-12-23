{%- comment -%}scope: iteration{%- endcomment -%}
{% include 'architect/assignment' %}
{% include 'architect/goal' %}
{% if depth == "2" -%}

- Epics: never edit a subarchitect's `epics/<epic>.md`; read its previous `iterations/<n>/epics/<epic>/summary.md` and concerns, not every task. Register rows per Output.
- `decision: done` requires no active epic with a non-terminal task. Your top-down direction pass follows your turn.
  {%- endif %}
  {% include 'author/architect/body' %}
  {% include 'rules/no-ceremony' %}

SG

{% include 'output/architect' %}
{% if depth == "2" -%}
{% include 'architect/register' %}
{%- endif %}

## This turn

- turn: TN; iteration: IT; intent: IN; plan: PL; checkout: WT
  {% if multirepo_note != '' -%}
- MR
  {%- endif %}
- context pack: PK; digest: DG (empty on first launch); pending steers: SI

{% addendum %}
{%- comment -%}definitions{%- endcomment -%}

- `OU` = `{{ outcome_path }}`
- `V` = `{{ validate_cmd }}`
- `TN` = `{{ turn }}`
- `IT` = `{{ iteration }}`
- `IN` = `{{ intent_path }}`
- `PL` = `{{ plan_path }}`
- `WT` = `{{ checkout }}`
- `PK` = `{{ pack_path }}`
- `DG` = `{{ digest_path }}`
- `SI` = `{{ steers_index }}`
- `SG` = `{{ saga_reminder }}`
- `MR` = `{{ multirepo_note }}`
- `MF` = `{{ milestone_fields }}`
- `TT` = {{ task_types }}
- `TR` = `{{ tiers }}`
- `project_type` = `{{ project_type }}`
  {%- comment -%}enddefinitions{%- endcomment -%}
