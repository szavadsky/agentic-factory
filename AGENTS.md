# Coding agents

Read `CONTRIBUTING.md` (setup, gates, conventions) and `INTENT.md` (the
binding intent) before changing design.

```bash
plugins/software-factory/scripts/gates.sh plugins/software-factory all
```

- Product: `plugins/software-factory` (TypeScript, Bun); run it from source
  with `bun bin/factory.ts` inside the plugin dir.
- Gates: the command above runs every declared gate; per-gate commands are in
  `CONTRIBUTING.md`.
- Changelog: add one brief user-facing `CHANGELOG.unreleased/<task-slug>.md`
  per task (`CONTRIBUTING.md#changelog`); never edit `CHANGELOG.md` outside a
  release PR (`CONTRIBUTING.md#release`).
- Repo conventions win over generic guidance: no real harness/model names in
  code or tests; prompts stay unasserted.
