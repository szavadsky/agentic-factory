# How to run factory for self improvement

Campaign (stages, decision rules, pitfalls): `SELF-IMPROVE.md`. Intent: `INTENT.md`; current scope: `Phase1.md`.

Goal `self` in `/home/slava/aiexp/agentic-swarm.wt/v3` (branch `factory-v3`). Product: `plugins/software-factory`. The factory runs from a pin; one iteration per launch.

## Pre-flight: no run live

- `pgrep -af "factory.ts run"` must print nothing.
- `cd /home/slava/aiexp/agentic-swarm.wt/v3 && git status --short` must be clean.
- HARD RULE: no edits and no commits in this worktree while a run is live — the containment check parks the running turn (it.13: my mid-run commit parked `rotation-threaded`).

## Launch one iteration

```bash
cd /home/slava/aiexp/agentic-swarm.wt/v3
./bootstrap/promote.sh > /tmp/promote.log 2>&1   # typecheck + tests, records <pin>/gate.yaml, links HEAD
PIN=$HOME/.local/share/factory/pins/current
bun run $PIN/bin/factory.ts run --repo /home/slava/aiexp/agentic-swarm.wt/v3 --goal self --run-config /home/slava/aiexp/agentic-swarm.wt/v3/bootstrap/run/self.yaml --iterations 1 > /tmp/self-iN.log 2>&1
```

The launch refuses a pin whose `gate.yaml` is missing or red. A red promote
leaves `current` on the previous pin, so there is nothing to fix; if the owner
rules to launch a recorded-red pin anyway, add `--pin-gate-override <reason>`
and the reason lands in the run's records.

Takes ~2–6 h, ~$2. Exit 3 (`iteration-limit`) is the normal ending. Use absolute paths and redirect output; `cd` does not survive across commands.

## Rotate the next launch

The rotation policy lives at `bootstrap/run/rotation-policy.yaml` (the machine's copy
alongside the run configs; `plugins/self-improve/config/rotation-policy.yaml` is the
shipped example). The journal is `bootstrap/LOG.md`. Run these through the pinned build:

```bash
cd /home/slava/aiexp/agentic-swarm.wt/v3
PIN=$HOME/.local/share/factory/pins/current
POLICY=/home/slava/aiexp/agentic-swarm.wt/v3/bootstrap/run/rotation-policy.yaml
RUN=/home/slava/aiexp/agentic-swarm.wt/v3/bootstrap/run/self.yaml
JOURNAL=/home/slava/aiexp/agentic-swarm.wt/v3/bootstrap/LOG.md
bun run $PIN/bin/factory.ts rotate list --policy $POLICY --run-config $RUN --repo /home/slava/aiexp/agentic-swarm.wt/v3
bun run $PIN/bin/factory.ts rotate propose --policy $POLICY --run-config $RUN --journal $JOURNAL
bun run $PIN/bin/factory.ts rotate render --policy $POLICY --run-config $RUN --journal $JOURNAL --out /home/slava/aiexp/agentic-swarm.wt/v3/bootstrap/run/self-next.yaml --probe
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
bun run $PIN/bin/factory.ts validate --repo <umbrella> --run-config /home/slava/aiexp/agentic-swarm.wt/v3/bootstrap/run/self-next.yaml
```

After the launch, record with the rendered child the launch ran with (`record`
requires `--run-config`; without it the run log and recorded values resolve against
the wrong config):

```bash
bun run $PIN/bin/factory.ts rotate record --policy $POLICY --repo /home/slava/aiexp/agentic-swarm.wt/v3 --goal self --launch <runId> --journal $JOURNAL --run-config /home/slava/aiexp/agentic-swarm.wt/v3/bootstrap/run/self-next.yaml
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

1. Read `.factory/artifacts/self/iterations/N/summary.md` (outcome, parks, metrics).
2. `git merge --no-ff factory/self -m "merge self-run iteration N: ..."`
3. `cd plugins/software-factory && bun run typecheck && bun test`
4. Land on main: `git -C /home/slava/aiexp/agentic-swarm merge --no-ff factory-v3`.
5. Journal in `bootstrap/LOG.md`, commit, land on main again.
6. Promote + relaunch (above).

## Steering

- Drop a file in `.factory/artifacts/self/mailbox/inbox/`; the next boundary reads it. The live iteration cannot be steered — the mailbox is read at boundaries only.
- Run config: `bootstrap/run/self.yaml` (PM deepseek, `escalateTo` escalation/sonnet, beam-free at max).

## If it breaks

- Read `/tmp/self-iN.log` tail, then `iterations/N/summary.md`, then `records/` for the failed turn.
- Fix between runs, promote, relaunch. Never commit mid-run.
