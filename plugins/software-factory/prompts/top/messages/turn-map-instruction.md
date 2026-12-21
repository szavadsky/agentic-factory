{%- comment -%}scope: turn{%- endcomment -%}
Context map prepared for you: `{{context_map_path}}` — starting point in building context.

Read §{{context_map_instruction_section}} in that map in full before acting — its indexed line range in the map's Sections index: it is the complete rendered ask. Start with the map's Sections index for exact 1-based inclusive line ranges and byte sizes, and fetch only the ranges you need (§name) instead of the whole map. Other prepared inputs are sections there.

{% if task_path != "" %}- task file: `{{task_path}}`
{% endif %}{% if front_pack != "" %}- front pack: `{{front_pack}}`
{% endif %}{% if pack_path != "" %}- context pack: `{{pack_path}}`
{% endif %}{% if plan_path != "" %}- plan: `{{plan_path}}`
{% endif %}{% if intent_path != "" %}- intent: `{{intent_path}}`
{% endif %}{% if plans != "" %}- plans: `{{plans}}`
{% endif %}{% if tasks_dir != "" %}- tasks dir: `{{tasks_dir}}`
{% endif %}{% if context_map_cwd != "" %}- worktree: `{{context_map_cwd}}`
{% endif %}{% if context_map_step != "" %}- step: `{{context_map_step}}` — instruction template `{{context_map_prompt}}`
{% endif %}- outcome: `{{outcome_path}}`

- If the outcome file cannot be written, end the reply with one fenced YAML block holding the same outcome.{% if validate_invocation != "" %}

- Validate before ending the turn: `{{validate_invocation}}`{% endif %}{% if context_map_section_names != "" %}
- sections: {{context_map_section_names}}{% endif %}
