# Bootstrap — operator files

Self-build runbooks and the machinery a launch runs from. Read `SELF-IMPROVE.md`
(the campaign: stages, decision rules, pitfalls), then `RUN-SELF.md` (one
launch); the journal is `LOG.md`. Owner intent: `INTENT.md` at the repo root.

## Files

- `promote.sh` — gate one commit on a clean export, write `<pin>/gate.yaml`,
  link `current` only on an all-pass pin (`src/cli/commands/promote.ts`).
- `dispatch.sh <assignment> [model]` — run one assignment file through the
  harness CLI; shared rules in `assignments/RULES.md`.
- `shakedown/` — toy `kv` goal for a zero-cost launch of every role.
- `run/` — run configs: `base.yaml` (shared aliases, limits, roots, prices),
  `self.yaml` (the default self-run), `self-quota.yaml` (Go quota exhausted),
  `shakedown.yaml` (zero-cost shakedown).
- `goal-self/intent.md` — versioned copy of the live goal intent; the goal
  itself lives under `.factory/artifacts/self/`.
- `context/` — `benchmark.md` (stage-C benchmark protocol), `factory.v2.md`
  (the v2 spec that benchmark goal implements), `acpx-probe.md` and
  `compaction-probe.md` (evidence cited by
  `plugins/software-factory/config/acpx-verify.md`).

Iteration-0 documents (KERNEL0, the slice briefs, the slice reports, the
2026-11-13 review, the scout briefs without a live citation, the status
snapshot) are gone; each is recoverable from git history at commit `801fd44c`.
