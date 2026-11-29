# Saga live proof

The depth-2 hierarchy is proven on the fake harness by the test suite. The
intent's `[[SagaDepthAndLiveProof]]` asks for more: one live multi-epic goal
that plans one epic per software layer and runs a subarchitect for each. This
page is that launch.

Pass condition: one live launch in which the top architect registers at least
two epics `architect subarchitect`, every such epic has its own `subarchitect`
record and `iterations/<n>/epics/<epic>/summary.md`, and the goal reaches
`done` or parks with a cause that is not the hierarchy. A register that keeps
an epic on `architect main` is not depth-2 evidence; a depth-1 launch shows no
`subarchitect` record at all.

Paths below: `$PIN` is the current pin, `$PLUGIN` this plugin's directory
(`$V3/plugins/self-improve`, or the installed copy this page came from),
`$FACTORY` the software-factory package checkout, `$REPO` the scratch proof
repository, and `$RUN` your live run layer — the campaign run config, outside
the proof repo. A pin carries only the software-factory package, so copy the
fixture from the plugin checkout, never from `$PIN`.

## 1. The fixture

`fixtures/saga/` is the goal and the two config layers the proof repo needs:

| File | Role |
|---|---|
| `intent.md` | the multi-epic goal: three layers of a bookmarks CLI, each with its own acceptance and `[[Slug]]` |
| `process.yaml` | the process overlay that sets `hierarchy.depth: 2` |
| `repo.yaml` | the proof repo's layer: one green gate, no setup |

The process layer is repo-wide: while this overlay is installed, every goal on
that repository plans with the architect register. Run the proof on a scratch
repository unless you intend that, and restore the previous overlay when the
proof ends. A campaign repository keeps its own overlay and merges the
`hierarchy` block into it for the proof.

## 2. Smoke it on the fake harness

Before spending live models, run the fixture's own test:

```bash saga-live-proof-smoke
cd "$FACTORY" && bun test test/cli/self-improve-saga.test.ts
```

The test prepares the same scratch repo, validates both configs against a
stand-in run layer, dry-runs the prompts, and launches the fixture intent on
the fake harness until a `subarchitect` record exists for every layer. It also
runs step 5's `records` and `status` commands.

## 3. Prepare the proof repo

Start from a pinned build (`$PIN`), your live run layer (`$RUN`), and a scratch
repository on `main`. Point `$RUN` at the run layer you launch campaigns with,
e.g. `export RUN="$V3/.factory/run.yaml"`. The run layer stays outside the
repo's history; every command below passes it explicitly, so the proof repo
needs no `.factory/run.yaml`. Bind the usual aliases, with `architect` on a live
harness; depth 2 needs no extra alias — a subarchitect turn runs on the
architect alias. If you merge the depth-2 block into a campaign overlay that
names `assess`, that alias must resolve too.

```bash saga-live-proof-repo
test -s "$RUN" || { echo "set RUN to your live run layer" >&2; exit 1; }
git init -b main "$REPO"
mkdir -p "$REPO/.factory"
cp "$PLUGIN/fixtures/saga/repo.yaml" "$REPO/.factory/repo.yaml"
cp "$PLUGIN/fixtures/saga/process.yaml" "$REPO/.factory/process.yaml"
printf '# bookmarks\n' > "$REPO/README.md"
git -C "$REPO" add README.md .factory
git -C "$REPO" commit -m "saga live proof: repo and process layers"
```

Then init the goal and validate the layers against the run layer:

```bash saga-live-proof-goal
bun run "$PIN/bin/factory.ts" init --repo "$REPO" --goal bookmarks \
  --intent "$PLUGIN/fixtures/saga/intent.md"
bun run "$PIN/bin/factory.ts" validate --repo "$REPO" --run-config "$RUN" \
  "$REPO/.factory/repo.yaml"
bun run "$PIN/bin/factory.ts" validate --repo "$REPO" --run-config "$RUN" \
  "$REPO/.factory/process.yaml"
bun run "$PIN/bin/factory.ts" prompts --dry-run --repo "$REPO" \
  --run-config "$RUN" --out "$REPO/.factory/rendered"
```

All four commands must be clean before the launch: a missing alias or a prompt
that does not resolve is a config error, not a runtime surprise. The dry run's
`architect.md` carries `## Architect register` only when the merged process
layer has `hierarchy.depth: 2`, and `subarchitect.md` renders from the package
prompts, so an overlay that does not replace it needs no prompt file of its
own.

## 4. Launch one bounded iteration

Launch in the background, with no deadline, and read the tail; never poll.
Start with one iteration: the first iteration registers the epics and runs
their written direction consults, so depth 2 is visible before the goal
spends a second iteration.

```bash saga-live-proof-launch
bun run "$PIN/bin/factory.ts" run --repo "$REPO" --goal bookmarks \
  --run-config "$RUN" --iterations 1
```

Exit `3` is the normal bounded stop; relaunch the same command to continue.
Exit `0` means the goal decided `done` — still check the proof below. Triage
parks like a campaign iteration: a park whose cause is not the task's own work
is an incident.

## 5. Prove depth 2

```bash saga-live-proof-records
bun run "$PIN/bin/factory.ts" records --repo "$REPO" --goal bookmarks \
  --run-config "$RUN" --step subarchitect
bun run "$PIN/bin/factory.ts" status --repo "$REPO" --goal bookmarks \
  --run-config "$RUN"
```

Both readers need the run layer because it names the records root the launch
wrote under.

- One `subarchitect` record per `architect subarchitect` register row, with
  `architect: <epic>`. Its outcome carries that epic's boundary brief.
- `plan.md` carries the `## Architect register`, one row per epic, with
  `plan: epics/<epic>.md` and `scope` for the layer. The top architect owns
  the goal-level plan; the subarchitect edits only `epics/<epic>.md`.
- `iterations/<n>/epics/<epic>/summary.md` holds each epic architect's
  paragraph and `iterations/<n>/epics/<epic>/context-pack.md` its pack.

Read `plan.md` first. No `## Architect register` means the merged process
layer is not depth 2: check the dry run's rendered `architect.md` and the
overlay's `hierarchy.depth`, then relaunch. A row with `architect main` is an
epic the top architect kept; it needs no subarchitect record and is not
depth-2 evidence — for the proof, every epic must be `architect subarchitect`.
A subarchitect-owned row without a `subarchitect` record did not get its
direction pass: read the launch's records and stop reason for the cause. A
record whose epic has no `epics/<epic>.md` or summary names its own failure
cause in the record.

## 6. Land the proof

Land it like a campaign iteration: merge the goal branch, run the gates from a
clean checkout, then report to the owner with the record ids that carry the
subarchitect turns. Keep the scratch repository or delete it; on a campaign
repository remove the `hierarchy` block and re-run step 3's two validations
with `$RUN`.
