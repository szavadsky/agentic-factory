# How to run factory for self improvement

Operator runbook (role, triage, incidents, pitfalls): `plugins/self-improve/skills/run-self-improve/SKILL.md`. Intent: `INTENT.md`.

The factory runs from a source checkout of this repo, on this repo, one iteration per
launch. The commands below share these variables:

```bash
REPO=/home/slava/aiexp/agentic-swarm     # the checkout to run from and build
GOAL=self                                # or the goal to resume
BIN=$REPO/plugins/software-factory/bin/factory.ts
RUN=$REPO/bootstrap/run/self.yaml
```

## Pre-flight: no run live

- `pgrep -af "factory.ts run"` must print nothing.
- `git -C "$REPO" status --short` must be clean.
- `bun "$BIN" validate --repo "$REPO" --run-config "$RUN"` must pass.
- From a coding agent's shell, unset the harness variables it exports
  (`BUN_OPTIONS`, `NODE_OPTIONS` and its own session variables).

## Launch one iteration

```bash
bun "$BIN" init --repo "$REPO" --goal "$GOAL" --intent "$REPO/INTENT.md"   # a new goal only
bun "$BIN" run --repo "$REPO" --goal "$GOAL" --run-config "$RUN" --iterations 1 > "/tmp/$GOAL.log" 2>&1
bun "$BIN" status --repo "$REPO" --goal "$GOAL" --run-config "$RUN"
```

The same `run` command resumes a stopped goal; remove
`$REPO/.factory/artifacts/$GOAL/STOP` first when that file ended the last launch.
Takes ~2–6 h. Exit `3` (`iteration-limit`) is the normal ending.

A pin is optional: `./bootstrap/promote.sh [rev]` gates a clean export of one commit,
records `<pin>/gate.yaml` and links `~/.local/share/factory/pins/current` when every gate
passes. Run its `bin/factory.ts` as `BIN` to keep a last-good build to fall back to.

Test gates and test runs of every launch, agent and person on the machine share one lease
queue (`plugins/software-factory/skills/run-factory/leases.md`); `status` shows what holds and what waits.

## Rotate the next launch

The shipped rotation policy is `plugins/self-improve/config/rotation-policy.yaml`; point
`POLICY` at a machine-local copy to change it. The journal is the machine-local `.factory/rotation-journal.md`.

```bash
POLICY=$REPO/plugins/self-improve/config/rotation-policy.yaml
JOURNAL=$REPO/.factory/rotation-journal.md
touch "$JOURNAL"
bun "$BIN" rotate list --policy $POLICY --run-config $RUN --repo $REPO
bun "$BIN" rotate propose --policy $POLICY --run-config $RUN --journal $JOURNAL
bun "$BIN" rotate render --policy $POLICY --run-config $RUN --journal $JOURNAL --out $REPO/bootstrap/run/self-next.yaml --probe
```

`list` prints each dimension with its layer, location, value set and current value;
`propose` reads the last journal rotation entry and names the single dimension and
value to change next; `render --probe` writes the minimal `extends` child at `--out`,
validates it and runs pre-flight leg probes, writing nothing on failure. Writers
(`render`, `record`) are refused while a run holds the goal lock; readers (`list`,
`propose`) never are. Launch the rendered child with `factory run --run-config` as
above, and pass the same child to `record`. For the launch-layer repo switch, pass `--repo <umbrella>` instead of the
self checkout; build or fast-forward the umbrella first with
`factory rotate fixture multirepo --dir <path>` (a `--dir` inside any git worktree
is refused), and after a goal lands in the umbrella bring the work back by hand
(`git fetch <umbrella>/self factory/<goal>`, merge, then re-run the fixture to
fast-forward the clone). Before a launch against the umbrella, validate it with the rendered child (the
umbrella has no `run.yaml`, so `--run-config` names the file to validate):

```bash
bun "$BIN" validate --repo <umbrella> --run-config $REPO/bootstrap/run/self-next.yaml
```

After the launch, record with the rendered child the launch ran with (`record`
requires `--run-config`; without it the run log and recorded values resolve against
the wrong config):

```bash
bun "$BIN" rotate record --policy $POLICY --repo $REPO --goal "$GOAL" --launch <runId> --journal $JOURNAL --run-config $REPO/bootstrap/run/self-next.yaml
```

`record` appends one fenced `rotation` YAML block to the journal and prints the
yardstick delta against the previous entry. That delta plus the iteration summary is
the verdict: it is what the next `propose` reads, so there is no separate verdict
subcommand. If the price table is cold and the fetch fails, validate with
`--offline` (`factory validate --offline`) to downgrade the model-price coverage
check to a warning instead of a failure; `--offline` never fetches.

Decisions that stay fixed unless the policy says otherwise: the sandbox is a run-layer
dimension whose `present` value is the `/usr/bin/bwrap` fragment
(`present` is the default); `--repo` selects the repo mode, it is not a run
fragment; `allowParallelArchitectFlows` stays off (hold: on-evidence); warm starts
are unconfigurable (hold: unconfigurable, not built, spike-gated outside dogfeed
rotation). The dimension table itself is rendered by `rotate list`; do not restate
it here.

## After it finishes

1. Read `$REPO/.factory/artifacts/$GOAL/iterations/N/summary.md` (outcome, parks, metrics).
2. Open a pull request from `factory/$GOAL` to `main` and fix what CI finds; the launch
   itself ran only the fast suite.
3. Bring the merged `main` into `factory/$GOAL`, then relaunch (above).

## Steering

- `bun "$BIN" steer --repo "$REPO" --goal "$GOAL" note.md` posts a steer; a running launch
  picks it up, and `urgent: true` in its front matter drains dispatch first.
- Run config: `bootstrap/run/self.yaml`.

## If it breaks

- Read the tail of `/tmp/$GOAL.log`, then `iterations/N/summary.md`, then `records/` for the failed turn.
- Fix between runs and relaunch. Never commit mid-run.
