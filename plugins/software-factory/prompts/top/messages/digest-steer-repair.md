## Unreadable artifacts (repair turn {{ repair_turn }} of {{ repair_turns }})

Repair each under a `task` route: rewrite the file readably, or file a replacement task with `replaces: [<slug>]` and `source: "steer: <id>"`, and repoint every task that names the old one. An artifact still broken after the last turn stops the launch.

{{ broken_artifacts }}

{%- comment -%}definitions{%- endcomment -%}
{%- comment -%}enddefinitions{%- endcomment -%}
