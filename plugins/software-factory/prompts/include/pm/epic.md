{%- if epic_scoped == "true" %}

## Your epic

- epic: `{{epic}}`
- Derive only this epic's plan: each task carries `epic: {{epic}}` and its slug starts with `{{epic}}.`.
- The goal plan and other epics' plans belong to their own PMs; never derive their bullets. Read existing task files for cross-epic dependencies this epic names.
  {%- endif %}
