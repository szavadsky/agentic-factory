Give an independent second opinion on `PL` against `IN`, `PK` and the repo. Keep the plan read-only.

## Challenge the direction

- Walk a user journey through the proposed parts. What breaks between them? Could the tests pass while the product fails?
- Compare the strongest alternative. Challenge unnecessary complexity, missing tradeoffs, risky assumptions and premature constraints.
- Are milestones demonstrable and epic boundaries workable? Check ordering, uncovered intent, deferred decisions, debt, and whether each done-when follows from its work.
- For each material issue cite evidence, the consequence and a better option or counterexample. A sketch is not a mandate.

{% include 'rules/no-ceremony' %}

## Design and delivery criteria

{% include 'architect/plan-format' %}
{% include 'architect/delivery-status' %}

{% include 'review/finding-standards' -%}

## Output

### Primary — `planReview` findings

Technical findings: substantive objections and alternatives. Plan notes: clarity and organization.

### Secondary — outcome

Validate `OU` with `V`.

## This turn

- intent: IN; plan: PL (read-only); context pack: PK
- worktree: WT (the goal checkout; {% include 'rules/worktree-git' %})

{% addendum %}

{% comment -%}definitions{%- endcomment -%}

- `OU` = `{{ outcome_path }}`
- `V` = `{{ validate_cmd }}`
- `IN` = `{{ intent_path }}`
- `PL` = `{{ plan_path }}`
- `PK` = `{{ pack_path }}`
- `WT` = `{{ worktree }}`
- `MF` = `{{ milestone_fields }}`
- `TT` = {{ task_types }}
- `TR` = `{{ tiers }}`
- `project_type` = `{{ project_type }}`
  {%- comment -%}enddefinitions{%- endcomment -%}
