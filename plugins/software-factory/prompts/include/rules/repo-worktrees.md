{% if worktrees != '' %}

- repo worktrees, one per repository — the only writable trees: {{worktrees}}{% endif %}{% include 'rules/multirepo-note' %}