# Bootstrap — operator files

The machinery a self-build launch runs from. Launch commands: `RUN-SELF.md`;
operator runbook: `plugins/self-improve/skills/run-self-improve/SKILL.md`;
owner intent: `INTENT.md` at the repo root.

## Files

- `run/self.yaml` — the default self-run config.
- `promote.sh` — gate one commit on a clean export, write `<pin>/gate.yaml`,
  link `current` only on an all-pass pin (`src/cli/commands/promote.ts`).
- `shakedown/` — toy `kv` goal for a launch of every role.

