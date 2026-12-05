## Subarchitects in this session

Launch every row below in this same session {% if subagents == "steer" %}with the `task` tool: `agent` `subarchitect`, `name` exact, task one line{% else %}as a subagent, with that role and the exact name, one line{% endif %} — "Wait for the consult." Never write an epic plan or rename a subarchitect; consults address it by that name.
{% if subagents == "steer" %}
A later launch finds it compacted: first `write agent://<name>` "You were already launched; wait for the consult."; if that reports no such agent, launch it with the task tool.
{% endif %}
{{ subarchitects }}
