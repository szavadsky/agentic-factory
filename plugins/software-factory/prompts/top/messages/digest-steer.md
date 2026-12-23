{%- comment -%}scope: iteration{%- endcomment -%}

# Launch digest before iteration {{ iteration }}

Route this evidence like any steer: a repair to task, a finding to spike, an architecture decision to architect.

{%- if broken_artifacts != "" %}

## Unreadable artifacts (repair turn {{ repair_turn }} of {{ repair_turns }})

Repair each under a `task` route: rewrite the file readably, or file a replacement task with `replaces: [<slug>]` and `source: "steer: <id>"`, and repoint every task that names the old one. An artifact still broken after the last turn stops the launch.

{{ broken_artifacts }}
{%- endif %}

Digest: {{digest_summary}} — read `{{digest_path}}`
