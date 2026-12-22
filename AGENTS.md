# Coding agents

Read `CONTRIBUTING.md` (setup, gates, conventions) and `INTENT.md` (the
binding intent) before changing design.

- Product: `plugins/software-factory` (TypeScript, Bun); run it from source
  with `bun bin/factory.ts` inside the plugin dir.
- Fast gates: run directly in the dirty task worktree with the installed
  `plugins/software-factory/node_modules`: from `plugins/software-factory`,
  run `bun run typecheck`, `bun run format`, `bun run lint`,
  `bun run schema-validation`, and `bun scripts/run-tests-cached.ts --suite fast`.
- Slow `package-gates` gate: runs the package-only fast-gate parity check;
  `plugins/software-factory/scripts/gates.sh plugins/software-factory all`
  runs the full promotion-parity package gate (one clean export, a fresh
  install, then every package script). Per-gate commands are in
  `CONTRIBUTING.md`.
- Changelog: add one brief user-facing `CHANGELOG.unreleased/<task-slug>.md`
  per task (`CONTRIBUTING.md#changelog`); never edit `CHANGELOG.md` outside a
  release PR (`CONTRIBUTING.md#release`).
- Repo conventions win over generic guidance: no real harness/model names in
  code or tests; prompts stay unasserted.
