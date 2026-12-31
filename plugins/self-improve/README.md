# Self-improve plugin

The operator side of a self-improvement campaign: run the factory on its own
repository, one bounded iteration at a time, and keep the owner's intent and
the record facts straight.

It ships ten things:

- `skills/run-self-improve/SKILL.md` — the operator runbook: role, stages, the
  iteration loop, fact-only triage, steers, recovery, operator launches and
  pitfalls. A harness that reads only `SKILL.md` gets the whole flow.
- `skills/run-self-improve/scripts/` — the dogfooding live-mode scripts: bounded
  iteration loop, W autopush, upstream-main watcher, run-log follower, status
  snapshot and operator monitor (periodic reports, trouble/clear signals and
  notification tokens for main drift and factory exits); each prints its
  environment with `--help`.
- `skills/release/SKILL.md` — the maintainer release runbook: fold
  `CHANGELOG.unreleased` into the next `CHANGELOG.md` section, bump the
  version and open the `Release` PR.
- `config/process.yaml` — a process-layer overlay that puts the previous-run
  assessment before the architect, on every consult after a goal's first. The
  assessment step is the flow's pack preparer (`preparesPack`), so no separate
  pack-preparer turn runs. Its two later flows rotate by iteration parity:
  code and delivery reviews precede planning from the first consult. On odd
  later iterations, adversarial status and codebase reviews replace the ordinary
  code review. The architect adjudicates each numbered finding of both in
  `statusReviewAnswers`, keyed by the review step id and the finding number.
- `prompts/top/initial/assess-run.md` — the previous-run assessment and the flow's pack
  preparer: friction, waste and interventions from the run that ended,
  each no-outcome turn attributed to containment, infra or agent failure,
  written beside the context pack, with `packFullSections` naming what
  the architect reads whole.
- `prompts/top/initial/status-review.md` — the adversarial status reviewer: the previous
  architecture turn's status claims tested against the records and the plan,
  numbered so the architect can uphold or dismiss each one.
- `prompts/top/initial/codebase-review.md` — the adversarial codebase reviewer: the current
  code and tests judged against the goal for interfaces, edge cases, ArchClean,
  ArchCompact and ArchTest, numbered so the architect can uphold or dismiss
  each one.
- `prompts/include/` — text those prompts share; install it with them.
- `fixtures/saga/` — the saga live proof: a multi-epic intent (three layers of
  a small CLI), the `hierarchy.depth: 2` process overlay, and a proof repo
  layer with one green gate.
- `skills/run-self-improve/saga-live-proof.md` — the live launch that proves
  depth 2 on a real harness: prepare the scratch repo, validate the fixture,
  launch one bounded iteration, and read the `subarchitect` records.

## Install

Install the plugin with the harness's plugin manager, then copy the overlay and
prompts into the repo the campaign runs on:

```bash
mkdir -p "$REPO/.factory/prompts/top/initial"
cp config/process.yaml "$REPO/.factory/process.yaml"
cp prompts/top/initial/assess-run.md "$REPO/.factory/prompts/top/initial/assess-run.md"
cp prompts/top/initial/status-review.md "$REPO/.factory/prompts/top/initial/status-review.md"
cp prompts/top/initial/codebase-review.md "$REPO/.factory/prompts/top/initial/codebase-review.md"
mkdir -p "$REPO/.factory/prompts/include"
cp -r prompts/include/. "$REPO/.factory/prompts/include/"
```

An older flat install must move its files under `.factory/prompts/top/initial/`; the loader rejects a flat `*.md` and names the path to move it to.

The overlay names the `assess` alias, so bind it in the self-run's run config —
on a cheap model, never the architect's. Both reviews run on the architect's
own alias: separate turns, but architect-level work. The run layer, worktree
root, session root and model choices stay machine-specific and live outside
this plugin.

The assessor replaces the boundary pack preparer on those flows, so the script
renders the pack after its turn.

The installed flows validate with `factory validate .factory/process.yaml` and
render with `factory prompts --dry-run --repo <repo>`; the test suite runs the
same install and launches the assessment, both adversarial reviews and both
parity flows on the fake harness.
