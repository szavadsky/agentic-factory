---
name: run-self-improve
description: Operate a self-improvement campaign on the host repository — install the self-improvement flows, launch one bounded iteration at a time, triage records as facts, drop steers, recover from incidents, and land each iteration. Use when asked to run the factory on itself, assess a self-run, install the self-improvement plugin, or write an incident report.
---

# Run a self-improvement campaign

The owner's intent binds; the architect owns the plan; this skill owns the operator loop.

Machine specifics — checkout and pin paths, worktree and session roots, model aliases — belong to the operator's own files, never this skill. The fences below show a shape to copy, not a requirement.

## 1. Role

The operator:

1. Keeps `INTENT.md` the owner's consolidated intent: owner input only, latest wins, no history.
2. Decides the current phase's requirements from the intent.
3. Launches and lands: goal branch → integration branch → `main`.
4. Recovers from major issues.
5. Reports bugs and incidents to the architect as steers: observations with evidence.
6. Reports to the owner.

The operator never edits the plan, task files, prompts or kernel code (recovery excepted), sets the architect's build order or split, judges plan or task design, or hand-writes factory deliverables. Question the intent, phase requirements or plan answer: the architect decides the last two, the owner the intent.

## 2. Install

Install the plugin with the harness's plugin manager (Claude Code, omp and Codex read `.claude-plugin/plugin.json`; a SKILL.md-only harness still gets this runbook). Then copy the flow files in:

```bash self-improve-install
mkdir -p "$REPO/.factory/prompts/top/initial"
cp "$PLUGIN/config/process.yaml" "$REPO/.factory/process.yaml"
cp "$PLUGIN/prompts/top/initial/assess-run.md" "$REPO/.factory/prompts/top/initial/assess-run.md"
cp "$PLUGIN/prompts/top/initial/status-review.md" "$REPO/.factory/prompts/top/initial/status-review.md"
cp "$PLUGIN/prompts/top/initial/codebase-review.md" "$REPO/.factory/prompts/top/initial/codebase-review.md"
mkdir -p "$REPO/.factory/prompts/include"
cp -r "$PLUGIN/prompts/include/." "$REPO/.factory/prompts/include/"
```

- `config/process.yaml` is a process-layer overlay: it states only its differences from the package default, whose architect flow already runs code and delivery reviews before planning. Later consults (`concerns`, `iteration-done`, `steer`, `relaunch`) run `assess-run` before the architect. `assess-run` writes the assessment and the pack the architect reads (`preparesPack: true`, so no separate pack-preparer turn runs). Flows rotate by iteration parity: odd iterations replace the ordinary code review with the adversarial architect-level `status-review` (tests the previous status claims) and `codebase-review` (current code and tests against the goal, including pre-existing gaps) between assessment and architect. The architect answers every numbered finding in `statusReviewAnswers`, keyed by review step id and finding number.
- The overlay names a shared `pre-architect-review` alias for the pre-architect review steps, with optional per-role overrides (`codereviewer`, `deliveryreviewer`, `statusreviewer`, `codebasereviewer`) to bind any one review role separately, alongside `assess` for the assessment; bind them in the run layer to models suited to each role — assessment on a cheap model, reviews on a model strong enough to judge the product, never silently the architect's model:

```yaml self-improve-run-example
aliases:
  pre-architect-review: { harness: omp, model: opencode-go/deepseek-v4.1-flash }
  assess: { harness: omp, model: opencode-go/deepseek-v4.1-flash }
```

- `factory validate <repo>/.factory/process.yaml` and `factory prompts --dry-run --repo <repo>` must both come back clean before the first launch; a flow step whose prompt does not resolve is a config error, not a runtime surprise.

## 3. Stages

| Stage | Goal | Ends when |
|---|---|---|
| A. Phase 1 | the phase requirements | the evidence the phase lists exists |
| B. Standalone tasks | one or two small goals outside the campaign | both merged or correctly escalated |
| C. Everything | the whole intent | architect `done`, benchmark run and compared, owner confirms |

The stage is an owner decision, read from the intent. Do not widen it.

## 4. One iteration

Before anything: no launch live (`pgrep -af "factory.ts run"` prints nothing) and `git -C "$V3" status --short` empty.

1. Launch from the checkout's own factory code — dogfooding runs the live checkout (`bun run "$FACTORY/bin/factory.ts" run …`), not a promoted build. Pinning is for recovery only, rarely used: when the live code is broken and a known-good build is needed to recover, promote a commit (`bootstrap/promote.sh <rev>`) whose gate records typecheck and suite verdicts in the pin's `gate.yaml` (a red build stays recorded, never linked as current; `run` refuses a recorded-red pin) and launch from `$PIN/bin/factory.ts`.
2. Launch one iteration in the background, no deadline. The result arrives on exit; never poll.
3. On exit, triage the summary (§5) and land what merged: merge the goal branch into the integration branch, run the gates from a clean checkout, then merge into `main`.
4. Journal the numbers and operator acts, drop steers recorded for the next launch, launch the next iteration.
5. Report to the owner: merged, parked with cause, cost, and what is next.

Exit codes: `0` done, `1` failure, `2` blocked, `3` normal bounded stop, `130`/`143` signal. A bounded launch stopping with `3` is continued by the same command; a promote stop (rc 3, reason promote) is continued by relaunching from current W, exercising the new W code; promoting W to main or pinning a build is a separate CI task, never a precondition.

```bash self-improve-example
V3=$HOME/src/agentic-swarm
MAIN=$HOME/src/agentic-swarm-main
FACTORY=$V3/plugins/software-factory
GOAL=delta
bun run "$FACTORY/bin/factory.ts" run --repo "$V3" --goal "$GOAL" \
  --run-config "$V3/.factory/run.yaml" --iterations 1
```

## 4a. Dogfooding live mode

Dogfooding runs the goal's own branch `W` (`factory/<goal>`) as the live integration branch, one bounded iteration at a time. Keep it observable with the Bun scripts under `scripts/`; each takes machine paths from `FACTORY_*` environment variables and prints them with `--help`.

- `dogfood-loop.ts` launches one iteration from the current `W` worktree against the target checkout, relaunching on exit 3 (`iteration-limit` or promote barrier) and stopping on architect `done`, a `STOP` file, or any unexpected exit. It refuses to relaunch while `STOP` is present and logs a graceful `STOP` drain. Because `W` is the goal integration checkout, each iteration starts from the commits the previous one produced. It prints `EXIT` on each launch exit, `DONE` on architect `done`, and `TROUBLE` on any unexpected exit. A promote stop relaunches from current W; never push W to main as promotion.
- `w-autopush.ts` pushes `W` to its remote whenever the local branch advances, printing `TROUBLE` when a push fails and `CLEAR` when a retry succeeds.
- `main-sync-watch.ts` watches upstream `main`, printing `MAIN_ADVANCED` when commits are missing from `W`, `MAIN_INTEGRATED` once they are integrated, and `TROUBLE`/`CLEAR` on fetch failure/recovery. With `FACTORY_MAIN_SYNC_AUTO_TOPOLOGY=1`, topology-only merges (those whose resulting tree is identical to `W`) are auto-recorded by the script as `MAIN_INTEGRATED`; content merges still go through operator/subagent integration. When it reports commits missing from `W`, integrate them into `W` between launches: commit a clean merge directly to `W`; hand a conflict or non-trivial integration to a subagent. Push `W` afterwards.
- `run-watch.ts` tails the newest run log.
- `status.ts` snapshots `W`, goal status, plan and tasks, recent records, and whether upstream `main` is contained in `W`.
- `monitor.ts` prints a periodic snapshot as `REPORT`, `TROUBLE` on a dead factory pid, parked tasks, stale run log, unpushed `W` or a non-done turn stop, `CLEAR` when resolved, and `DONE` on architect `done`. Its cadence comes from `FACTORY_MONITOR_REPORT_SECONDS`: 300 (5 min) until the architect flow has run and task dispatch is steady, then 1200 (20 min).
- Notifications are driven by the scripts' output tokens through the operator's supervised-service notification regexes: `REPORT|TROUBLE|CLEAR|DONE` on monitor, `MAIN_ADVANCED|MAIN_INTEGRATED|TROUBLE` on main-sync-watch, `EXIT|DONE|TROUBLE` on dogfood-loop. Keep the 5-min → 20-min cadence switch once the architect flow has run and task dispatch is steady; report each factory exit immediately. Investigate stalled turns, parked tasks and integration failures with subagents rather than waiting.
- **Safe restart** — create `<repo>/.factory/artifacts/<goal>/STOP` (or the `--stop-file` path) at any time; the kernel halts new launches gracefully and exits `3`. Wait for the drain, remove `STOP`, and relaunch the identical command from the current `W`: resume is idempotent from persisted task files and records, and interrupted turns recover. Use for operator fixes and emergency restarts; never `kill -9` for a planned restart, and send one interrupt only if the drain wedges.

```bash self-improve-dogfood-example
GOAL=<goal>
BRANCH="factory/$GOAL"
REPO=<target-checkout>
W=<goal-branch-worktree>
SKILL=$W/plugins/self-improve/skills/run-self-improve/scripts
export FACTORY_DOGFOOD_W="$W" FACTORY_DOGFOOD_REPO="$REPO" FACTORY_DOGFOOD_GOAL="$GOAL"
export FACTORY_AUTOPUSH_W="$REPO" FACTORY_AUTOPUSH_BRANCH="$BRANCH"
export FACTORY_MAIN_SYNC_W="$REPO" FACTORY_MAIN_SYNC_BRANCH="$BRANCH"
export FACTORY_MAIN_SYNC_AUTO_TOPOLOGY=1
export FACTORY_RUN_LOGS="<records-root>/$GOAL/logs"
export FACTORY_STATUS_REPO="$REPO" FACTORY_STATUS_GOAL="$GOAL" FACTORY_STATUS_BRANCH="$BRANCH"
export FACTORY_STATUS_RECORDS="<records-root>/$GOAL" FACTORY_STATUS_PID_FILE="<records-root>/$GOAL/run.pid"
export FACTORY_MONITOR_REPORT_SECONDS=300
bun run "$SKILL/w-autopush.ts" &
bun run "$SKILL/main-sync-watch.ts" &
bun run "$SKILL/run-watch.ts" &
bun run "$SKILL/monitor.ts" &
bun run "$SKILL/dogfood-loop.ts"
```

## 4b. Rotate the launch config

Rotate the machine's launch config between launches; `factory rotate list` renders the dimension table, never restated. The live policy sits alongside the run configs (shipped: `plugins/self-improve/config/rotation-policy.yaml`), adapted to live model ids, paths and relative weights. The journal is machine-local and must exist before `propose`.

```bash self-improve-rotate-example
FACTORY=$V3/plugins/software-factory
POLICY=$V3/plugins/self-improve/config/rotation-policy.yaml
RUN=$V3/bootstrap/run/self.yaml
JOURNAL=$V3/.factory/rotation-journal.md
touch "$JOURNAL"
bun run $FACTORY/bin/factory.ts rotate list --policy $POLICY --run-config $RUN --repo $V3
bun run $FACTORY/bin/factory.ts rotate propose --policy $POLICY --run-config $RUN --journal $JOURNAL
bun run $FACTORY/bin/factory.ts rotate render --policy $POLICY --run-config $RUN --journal $JOURNAL --out $V3/bootstrap/run/self-next.yaml --probe
```

`list` resolves the `extends` chain, process/repo layers and quota state; prints each dimension's layer, location, value set and current value. `propose` names the next single dimension/value change from the last journal rotation entry, in policy order. `render --probe` writes the minimal `extends` child at `--out`, validates it and probes legs, writing nothing on failure. Launch that child with `--run-config`; writers (`render`, `record`) refuse a live goal lock, readers (`list`, `propose`) don't.

For the umbrella repo switch, launch with `--repo <umbrella>`; build or fast-forward it with `bun run $FACTORY/bin/factory.ts rotate fixture multirepo --dir <path>` (a `--dir` inside a git worktree is refused). After a goal lands, bring it back by hand: `git fetch <umbrella>/self factory/<goal>`, merge, re-run the fixture.

Before a launch against the umbrella, validate it with the rendered child (the umbrella has no `run.yaml`, so `--run-config` names the file to validate):

```bash self-improve-validate-umbrella-example
bun run $FACTORY/bin/factory.ts validate --repo <umbrella> --run-config $V3/bootstrap/run/self-next.yaml
```

After the launch, record the yardsticks with the rendered child the launch ran with (`record` requires `--run-config`):

```bash self-improve-record-example
bun run $FACTORY/bin/factory.ts rotate record --policy $POLICY --repo $V3 --goal "$GOAL" --launch <runId> --journal $JOURNAL --run-config $V3/bootstrap/run/self-next.yaml
```

`record` appends one fenced `rotation` YAML block to the journal and prints the yardstick delta against the previous entry. The verdict is that delta with the iteration summary; there is no verdict subcommand, and the next `propose` reads the recorded entry. If the price table is cold and the fetch fails, validate with `factory validate --offline`: it never fetches and downgrades the model-price coverage check to a warning naming the skipped check.

Fixed unless the policy says otherwise: the sandbox is a run-layer dimension whose `present` value is the `/usr/bin/bwrap` fragment with the operator's writable binds; `--repo` selects the repo mode, not a run fragment; warm starts are unconfigurable (hold: unconfigurable, not built).

## 5. Triage: facts, not judgement

Read inside a checkpoint; give deep record or transcript reads to a scout. Keep only:

- exit code; merged/parked with cause/cancelled/pending counts; cost table; base gate state;
- `forward` lines addressed to the operator;
- an assumption in the summary that contradicts a line of the intent — quote both;
- incidents: infrastructure failures, parks not caused by the task's own work, repair turns that repeat, turns that ended without delivering, anything that held dispatch, a flaky test at the landing gates. One line each, with the record id.

Do not evaluate the plan, the task split or the code; that is the architect's consult. What you drop needs no record.

## 6. Steers

A steer is the operator's whole channel to the architect; use it only for observations and owner changes.

- **Incident report** — observations only, one line per incident with evidence:

```markdown
# Incident report — iteration N (operator)
Observed, not prescribed; what to do about it is yours.
- <what happened> — evidence: <record id, path or log line>
```

- **Intent change** — one line naming the section and change, with the diff path.
- **A question** (exit `2`) — answer only when the intent or the phase requirements answer it, quoting the line; otherwise ask the owner.

Drop steers between launches; never during a launch that lacks steer handling without holding dispatch.

## 7. Recovery

Major issues only, each act journaled and reported as an incident:

| Symptom | Act |
|---|---|
| Launch cannot start, or exits `1` before its first record | Read the log tail. Environment (lock, stale worktree, auth): fix and relaunch; quota: factory handles it in-launch (configured fallbacks/holds) — operator takes no action; only if stalled/exited on quota with no fallback left, wait for reset or STOP-drain and stop — never relaunch on a config downgraded beyond the intended one. Kernel defect: smallest fix with a test on the factory branch; journal and report it. |
| Live checkout code cannot launch (broken build at HEAD) | Recovery: promote the last green commit (`bootstrap/promote.sh <rev>`) and launch `$PIN/bin/factory.ts`; journal and report the break as an incident. |
| Gates red after merging the goal branch | Rerun once. Still red: no land; incident report; keep launching from the checkout (a recovery pin of the last green build is the fallback only). Still not fixed that iteration: stop and report. |
| Merge conflict | Abort; stop and report. |
| Run must be stopped | Create `<repo>/.factory/artifacts/<goal>/STOP` (or the `--stop-file` path); wait for exit `3`; journal; remove `STOP`; relaunch the same command from the current `W` (idempotent from persisted task files and records). One interrupt signal only if the drain wedges. |

Stop and report to the owner, do not relaunch: two consecutive iterations with zero merges; one over the day's bound; the same failure twice in a row; an architect turn that fails to deliver twice in a row. Operator rule, not owner intent.

## 8. Operator launches

- **Interrupt test** (test only — planned restarts use the STOP drain above) — during a launch with at least one task running and one queued, send one interrupt to the run process, wait for exit `130`, relaunch the same command. Journal the first record ids of the relaunch.
- **Small goals** — `init` with a small intent, then one bounded `run`, landed like a campaign iteration. A misclassification is an incident, never a hand-written class file.
- **Steer answer** — a steer dropped while tasks run must get its answer while dispatch continues, record ids journaled; a steer that arrives before a plan waits for it.
- **Benchmark** — run once at the end of the phase, and compare with the previous baseline.
- **Quota exhaustion in dogfooding** — the factory handles it in-launch (configured fallbacks, infra wait-and-retry / quota holds): the operator does nothing — no relaunch, no STOP, no config change, no alias or model substitution. Never move a launch to weaker or off-subscription aliases or models to dodge quota. Only if a launch actually stalls or exits on quota with no fallback left: wait for the pool/subscription reset on the same command, or STOP-drain and stop until reset, then resume the same intended config. `rotate` remains for planned, owner/architect-intended config rotation between launches, not as operator exhaustion handling during dogfooding; see `run-config-example.md`.
- **Saga live proof** — one live multi-epic launch with `hierarchy.depth: 2`, from the shipped `fixtures/saga/` intent and process overlay. It passes when the top architect registers at least two epics and every registered epic has its own `subarchitect` record. Run it as [saga-live-proof.md](saga-live-proof.md) says.

## 9. Pitfalls

- While a run is live: no edits, commits, merges, checkouts or steers in any worktree of the repository. A commit parks a task; a steer holds dispatch.
- Never print gate, test or run logs whole into the conversation; read tails.
- The owner's checkout may hold untracked files: never clean or delete them.
- The goal intent and its versioned copy must stay in step; the goal directory lives under the artifact root and is not committed by the run.
- Model changes only on measured failure (a step failing twice on one alias); journal every run-config change.
- One known flake and one sleep-prone machine are facts of the runbook, not reasons to thin the suite: relaunch rather than weakening a check.
