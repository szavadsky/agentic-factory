{%- comment -%}scope: iteration{%- endcomment -%}
Continue this goal: completeness check, stop decision, edit `PL`. If context was compacted, `IN`, `PL` and `PK` are authoritative — re-read them; never read `archive/`.

- Completeness: weigh the whole scope against intent — quality and correctness of what exists, not only the last iteration. Record in `PL` what is incomplete and to redo.
- Relaunch (`TN` = `relaunch`): review implementation debt and gaps from digest, pack hashes, diffs via scouts and sampled artifacts. Debt may need fixing to unblock the goal; that fixing adds none. Put open debt in the direction or known issues of the milestone that removes it; drop it with a reason when nothing needs removing. Write a task bullet only where you want that one task fixed.
- Stop decision: scope complete and no open debt -> `decision: done`; continuing without owner feedback makes no sense -> `decision: blocked`; else `decision: continue`, naming the next dispatch. Criteria: scope met, no new debt, no slop in reviewer findings; never invent work.
- Edit only `PL` and its delivery status (Output). Chart the road as far ahead as uncertainty allows.
- Answer every pending steer in the outcome; silence is not an answer.

{% include 'rules/proportion' %}
{% include 'rules/calibration' %}
{% include 'rules/no-ceremony' %}

SG

{% include 'output/architect' %}
{% if depth == "2" -%}
{% include 'architect/register' %}
{%- endif %}

## This turn

- turn: TN; intent: IN; plan: PL; checkout: WT
  {% if multirepo_note != '' -%}
- MR
  {%- endif %}
- context pack: PK; digest: DG; pending steers: SI

{% addendum %}
{%- comment -%}definitions{%- endcomment -%}

- `OU` = `{{ outcome_path }}`
- `V` = `{{ validate_cmd }}`
- `TN` = `{{ turn }}`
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
  {%- comment -%}enddefinitions{%- endcomment -%}
