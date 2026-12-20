{%- comment -%}scope: turn{%- endcomment -%}

# Turn context map

Context map prepared for you; starting point in building context. Start with the Sections index, which gives the exact 1-based inclusive map line ranges and UTF-8 byte sizes for each section; read only the needed ranges, not the whole map. Trust the Sections index over payload Markdown headings when locating a section. The instruction carries the delivery contract; a follow-up that names no assignment finds it in the entry points below. Prepared evidence is below by reference.

{% if tasks_dir != "" %}- tasks root: `{{tasks_dir}}`
{% endif %}{% if plans != "" %}- owned plans: `{{plans}}`
{% endif %}{% if intent_path != "" %}- intent doc: `{{intent_path}}`
{% endif %}{% if plan_path != "" %}- plan doc: `{{plan_path}}`
{% endif %}{% if pack_path != "" %}- context bundle: `{{pack_path}}`
{% endif %}{% if front_pack != "" %}- front pack: `{{front_pack}}`
{% endif %}{% if task_path != "" %}- task file: `{{task_path}}`
{% endif %}

- step: `{{context_map_step}}` — instruction template `{{context_map_prompt}}`
- worktree: `{{context_map_cwd}}`
- outcome: `{{outcome_path}}`{% if validate_invocation != "" %}
- validate before ending the turn: `{{validate_invocation}}`{% endif %}
- full rendered ask: §{{context_map_instruction_section}} — read its indexed line range in full before acting

{{context_map_sections}}
