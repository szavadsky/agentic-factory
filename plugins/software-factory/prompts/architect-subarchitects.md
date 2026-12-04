## Subarchitects in this session

Launch every row below in this same session {% if subagents == "steer" %}with the `task` tool: `agent` is `subarchitect`, `name` is exactly as given, and the task is one line{% else %}as a subagent, with the agent role and the name exactly as given, and give it one line{% endif %} — "Wait for the consult." Do not write an epic plan yourself and never rename a subarchitect; consults address it by that name.
{% if subagents == "steer" %}
On a later launch it was already launched and compacted: first send it `write agent://<name>` with "You were already launched; wait for the consult." If that reports no such agent, launch it with the task tool instead.
{% endif %}
{{ subarchitects }}
