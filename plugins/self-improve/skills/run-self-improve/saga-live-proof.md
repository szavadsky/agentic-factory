# Saga live proof

The intent's `[[SagaDepthAndLiveProof]]` asks for one live multi-epic goal: one epic per software layer, a subarchitect for each.

Pass: one live launch where the top architect registers at least two epics `architect subarchitect`, each with its own `subarchitect` record and `iterations/<n>/epics/<epic>/summary.md`, and the goal reaches `done` or parks with a cause that is not the hierarchy. `architect main` epics are not depth-2 evidence; a depth-1 launch shows no `subarchitect` record.

Paths: `$FACTORY` the software-factory checkout; `$PLUGIN` this plugin's directory (`$V3/plugins/self-improve` or the installed copy); `$REPO` the scratch proof repo; `$RUN` your live run layer (campaign run config, outside the proof repo); `$PIN` a promoted pin (recovery only). The live checkout runs the proof; copy the fixture from the plugin checkout.

## 1. The fixture

`fixtures/saga/` holds the goal and both config layers:

| File | Role |
|---|---|
| `intent.md` | the multi-epic goal: three layers of a bookmarks CLI, each with its own acceptance and `[[Slug]]` |
| `process.yaml` | the process overlay that sets `hierarchy.depth: 2` |
| `repo.yaml` | the proof repo's layer: one green gate, no setup |

The process layer is repo-wide: every goal there plans with the architect register while installed. Use a scratch repository unless you intend that, and restore the previous overlay after. A campaign repository merges the `hierarchy` block into its own overlay.

## 2. Smoke it on the fake harness

Run the fixture test before live models:

```bash saga-live-proof-smoke
cd "$FACTORY" && bun test test/cli/self-improve-saga.test.ts
```

The test prepares the scratch repo, validates both configs against a stand-in run layer, dry-runs the prompts, and runs the fixture intent on the fake harness until every layer has a `subarchitect` record; it also runs step 5's `records` and `status`.

## 3. Prepare the proof repo

Start from `$FACTORY`, `$RUN` (e.g. `export RUN="$V3/.factory/run.yaml"`), and a scratch repository on `main`. The run layer stays outside the repo's history; every command passes it explicitly, so the proof repo needs no `.factory/run.yaml`. Bind the usual aliases with `architect` on a live harness; depth 2 needs no extra alias (a subarchitect turn runs on the architect alias). A campaign overlay merged with the depth-2 block and naming `assess` must resolve that alias too.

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

Then init the goal and validate against the run layer:

```bash saga-live-proof-goal
bun run "$FACTORY/bin/factory.ts" init --repo "$REPO" --goal bookmarks \
  --intent "$PLUGIN/fixtures/saga/intent.md"
bun run "$FACTORY/bin/factory.ts" validate --repo "$REPO" --run-config "$RUN" \
  "$REPO/.factory/repo.yaml"
bun run "$FACTORY/bin/factory.ts" validate --repo "$REPO" --run-config "$RUN" \
  "$REPO/.factory/process.yaml"
bun run "$FACTORY/bin/factory.ts" prompts --dry-run --repo "$REPO" \
  --run-config "$RUN" --out "$REPO/.factory/rendered"
```

All four must be clean before the launch: a missing alias or unresolved prompt is a config error, not a runtime surprise. The dry run's `architect.md` carries `## Architect register` only when the merged process layer has `hierarchy.depth: 2`; `subarchitect.md` renders from the package prompts, so an overlay that does not replace it needs no prompt file.

## 4. Launch one bounded iteration

Launch in the background, no deadline; read the tail; never poll. Start with one iteration: it registers the epics and runs their written direction consults, making depth 2 visible before a second iteration.

```bash saga-live-proof-launch
bun run "$FACTORY/bin/factory.ts" run --repo "$REPO" --goal bookmarks \
  --run-config "$RUN" --iterations 1
```

Exit `3`: normal bounded stop, relaunch the same command. Exit `0`: goal decided `done` — still check the proof. Triage parks like a campaign iteration: a park not caused by the task's own work is an incident.

## 5. Prove depth 2

```bash saga-live-proof-records
bun run "$PIN/bin/factory.ts" records --repo "$REPO" --goal bookmarks \
  --run-config "$RUN" --step subarchitect
bun run "$PIN/bin/factory.ts" status --repo "$REPO" --goal bookmarks \
  --run-config "$RUN"
```

Both readers need the run layer: it names the launch's records root.

- One `subarchitect` record per `architect subarchitect` register row, with `architect: <epic>`; its outcome carries that epic's boundary brief.
- `plan.md` carries the `## Architect register`, one row per epic with `plan: epics/<epic>.md` and `scope` for the layer. The top architect owns the goal-level plan; the subarchitect edits only `epics/<epic>.md`.
- `iterations/<n>/epics/<epic>/summary.md` holds each epic architect's paragraph; `iterations/<n>/epics/<epic>/context-pack.md` its pack.

Read `plan.md` first. No `## Architect register` means the merged process layer is not depth 2: check the dry run's `architect.md` and the overlay's `hierarchy.depth`, then relaunch. An `architect main` row is an epic the top architect kept: no subarchitect record, no depth-2 evidence — every epic must be `architect subarchitect`. A subarchitect-owned row without a record did not get its direction pass: read the launch's records and stop reason. A record whose epic has no `epics/<epic>.md` or summary names its own failure cause.

## 6. Land the proof

Land it like a campaign iteration: merge the goal branch, run the gates from a clean checkout, then report the record ids carrying the subarchitect turns to the owner. Keep or delete the scratch repository; on a campaign repository remove the `hierarchy` block and re-run step 3's two validations with `$RUN`.
