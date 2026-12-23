# Orchestration library probe

Measured facts and docs references for orchestration library candidates. All numbers were measured on 2026-12-19 UTC with the then-pinned Bun. Packages were installed separately under `xstate/` and `langgraph/` so package counts and `node_modules` sizes stay isolated.

Version, license, weekly-download, and GitHub-star figures were measured on 2026-12-19 UTC with `npm view <package> version license time dist-tags dependencies peerDependencies`, weekly downloads from `https://api.npmjs.org/downloads/point/last-week/<package>` (via `curl -s https://api.npmjs.org/downloads/point/last-week/<package>`), and stars from `curl -s https://api.github.com/repos/<owner>/<repo>` (`stargazers_count`).

## How to run

```sh
bun run setup     # bun install --cwd xstate && bun install --cwd langgraph
bun run test      # runs both samples (bun run xstate && bun run langgraph)
bun run xstate    # bun run --cwd xstate xstate-sample.ts
bun run langgraph # bun run --cwd langgraph langgraph-sample.ts
```

The root `package.json` has no dependencies; `bun run test` output matches `xstate/xstate-sample.out` and `langgraph/langgraph-sample.out` (`diff` returned no output).

Bundle commands:

```sh
(cd xstate && bun build --target=bun --minify xstate-sample.ts --outfile /tmp/xs-b.js)
(cd langgraph && bun build --target=bun --minify langgraph-sample.ts --outfile /tmp/lg-b.js)
```

## Measured comparison: XState v5 and LangGraph.js

| Metric | XState v5 | LangGraph.js |
| --- | --- | --- |
| Dependencies in `package.json` | `xstate@5.33.5` | `@langchain/langgraph@1.8.1`, `@langchain/core@1.5.6` (peer `^1.3.4`; `zod` is a peer `^3.25.32 \|\| ^4.2.0` and was installed by bun) |
| Latest version / publish time (npm) | `xstate@5.33.5`, 2026-12-06T10:34:56Z (`latest`; also `beta=6.0.0-beta.13`, `alpha=6.0.0-alpha.73`) | `@langchain/langgraph@1.8.1`, 2026-12-14T19:14:08Z; `@langchain/core@1.5.6`, 2026-12-16T23:08:41Z |
| License (installed `package.json` / npm) | MIT | MIT |
| GitHub stars (API, 2026-12-19 UTC) | 30,671 (`statelyai/xstate`) | 3,474 (`langchain-ai/langgraphjs`) |
| npm weekly downloads (last week) | 9,592,584 (`xstate`); 219,872 (`@xstate/graph`) | 6,117,050 (`@langchain/langgraph`); 9,542,463 (`@langchain/core`) |
| Installed packages | 1 (`xstate`); `bun install`: `1 package installed` | 22 packages installed (`bun install`), 19 distinct names; 3 nested duplicate copies (`p-queue`, `eventemitter3`, `p-timeout`) under `@langchain/langgraph-sdk/node_modules` |
| `node_modules` size (`du -sb`) | 2,322,626 bytes (132 files) | 54,535,838 bytes (5,991 files) |
| `node_modules` size (`du -sh`) | 2.7M | 69M |
| `bun build --target=bun --minify` bytes | 57,008 bytes (57.0 KB; 9 modules, 18 ms) | 1,126,891 bytes (1.13 MB; 622 modules, 70 ms) |
| `bun <sample>` run | exit 0, stderr 0 bytes, output matches `xstate/xstate-sample.out` | exit 0, stderr 0 bytes, output matches `langgraph/langgraph-sample.out`; no Bun warnings or issues observed |

Largest `langgraph/node_modules` directories (`du -sh`): `@langchain` 29M, `js-tiktoken` 22M, `langsmith` 9.2M, `zod` 8.2M, `@cfworker` 672K.

## XState v5

- **Pure transitions**: `transition(logic, snapshot, event)` and `initialTransition(logic, input?)` were added in `xstate@5.19.0` (published 2024-11-12; [release](https://github.com/statelyai/xstate/releases/tag/xstate%405.19.0), [changelog](https://github.com/statelyai/xstate/blob/main/packages/core/CHANGELOG.md), [docs](https://stately.ai/docs/xstate/v5/pure-transitions)). Installed 5.33.5 declarations return `[nextSnapshot, actions]` / `[initialSnapshot, actions]`; both are documented as pure functions that do not execute actions (`node_modules/xstate/dist/declarations/src/transition.d.ts`).
- **`machine.resolveState(config)`**: restores a machine snapshot from `{ value, context?, historyValue?, status?, output?, error? }`; used with persistence or event sourcing ([persistence docs](https://stately.ai/docs/xstate/v5/persistence)). Verified in `xstate-sample.ts`: a value-only snapshot (`reviewing`, `returns=2`) followed by `CHANGES_REQUESTED` yields `parked`.
- **`machine.provide(implementations)`**: v5 rename of `withConfig()`; takes overrides for `actions`, `guards`, `actors`, etc. and returns a machine ([migration docs](https://stately.ai/docs/xstate/v5/migration#use-machineprovide-not-machinewithconfig); installed `StateMachine.provide` declaration). Verified: `base.provide({ guards: { allow: () => true } })` returned a new machine and the overridden guard took effect.
- **History states**: pseudostate with `type: 'history'`, shallow by default, `history: 'deep'` for deep history, optional `target` default child ([history docs](https://stately.ai/docs/xstate/v5/history-states)). Verified with pure `initialTransition`/`transition`: re-entering `work` through `work.hist` returned `{ work: "b" }`.
- **Graph utilities**: moved from `@xstate/graph` into core `xstate` in 5.20.0 (2025-06-19; [changelog](https://github.com/statelyai/xstate/blob/main/packages/core/CHANGELOG.md)); import from `xstate/graph`. Docs call `@xstate/graph` deprecated ([graph docs](https://stately.ai/docs/xstate/v5/graph)); separate npm package `@xstate/graph@3.0.4` was published 2025-05-31. Exported functions include `getShortestPaths`, `getSimplePaths`, `getPathsFromEvents`, `getAdjacencyMap`, `toDirectedGraph`, `createTestModel`. Verified against installed 5.33.5: `getShortestPaths` listed `a,b,c`; `getSimplePaths` returned 3 paths; `getPathsFromEvents` returned an array.
- **Docs mismatch (verbatim)**: the [graph docs](https://stately.ai/docs/xstate/v5/graph) show `getPathsFromEvents(...)` returning a path object (`// { state: { value: 'closed' }, steps: [...] }`). Installed `xstate@5.33.5` declares `Array<StatePath<TSnapshot, TEvent>>`, and calling `.state.value` on its result failed with:
  `TypeError: undefined is not an object (evaluating 'getPathsFromEvents(m, [{ type: "GO" }, { type: "DONE" }]).state.value')`.
- **Sample observed output**: `assign` updated snapshot context (`returns` 0 → 1 → 2) while the returned actions list was empty (`actions=-`) on every transition; the third `CHANGES_REQUESTED` hit the guard failure branch and parked in `parked`.

## LangGraph.js

Sample `langgraph/langgraph-sample.ts`: `StateGraph` with `implement` → `review` conditional edges, `MemorySaver` checkpointer, `retryPolicy` on `implement`, plus separate `Command` and `Send` probe graphs.

- **Conditional edges**: `addConditionalEdges("review", router)` returns `END` for `approved`, `implement` while `returns <= maxReturns` (2), else `parked`. Sample result: `verdict=changes returns=3 implementRuns=3 reviewRuns=3` ([control flow docs](https://docs.langchain.com/oss/javascript/langgraph/graph-api-control-flow)).
- **Retry policy**: configured on `implement` as `{ maxAttempts: 2, initialInterval: 1, jitter: false, logWarning: false }`; the first node call throws, so measured node calls were `implement=4` for `implementRuns=3` (`review=3`). Docs: retries are opt-in, default `maxAttempts` 3, `initialInterval` 500 ms, `backoffFactor` 2, `maxInterval` 128000 ms, `jitter` true; a retry re-runs the whole node (at-least-once), so external side effects need idempotency ([fault tolerance docs](https://docs.langchain.com/oss/javascript/langgraph/fault-tolerance)).
- **Checkpointer**: `MemorySaver` re-exported by `@langchain/langgraph@1.8.1` (implementation in `@langchain/langgraph-checkpoint@1.2.3`). Sample invoked with `{ configurable: { thread_id: "task-1" }, recursionLimit: 50 }`; `getState` returned `next=[]`, `metadata.step=7`, and `getStateHistory` yielded 9 checkpoints. `MemorySaver` stores checkpoints in process memory; docs list separate SQLite, Postgres, MongoDB, and Redis checkpointer packages for persistence ([checkpointers docs](https://docs.langchain.com/oss/javascript/langgraph/checkpointers), [persistence docs](https://docs.langchain.com/oss/javascript/langgraph/persistence)).
- **`BaseCheckpointSaver` methods**: docs list `.put`, `.putWrites`, `.getTuple`, `.list`. Installed `@langchain/langgraph-checkpoint@1.2.3` `BaseCheckpointSaver` declares abstract `getTuple`, `list` (returns `AsyncGenerator<CheckpointTuple>`), `put`, `putWrites`, `deleteThread`; concrete `get`, `getNextVersion`, `getDeltaChannelHistory`, `toJSON`.
- **What a checkpoint stores**: installed `Checkpoint` fields: `v` (format version; currently 4), `id` (uuid6), `ts`, `channel_values`, `channel_versions`, `versions_seen`. `CheckpointTuple` adds `config` (`thread_id`, `checkpoint_ns`, `checkpoint_id`), `metadata`, `parentConfig`, `pendingWrites`. Docs `StateSnapshot` fields: `values`, `next`, `config`, `metadata` (`source` input/loop/update/fork, `step`, `parents`, `thread_id`), `createdAt`, `parentConfig`, `tasks` (`id`, `name`, `error`, `interrupts`, optional subgraph `state`). Checkpoints are written at super-step boundaries; per-task intermediate writes are stored via `putWrites` and returned as `pendingWrites` ([checkpointers docs](https://docs.langchain.com/oss/javascript/langgraph/checkpointers)).
- **Super-steps and `Send`**: docs: nodes that run in parallel share one super-step; a checkpoint is created at each super-step boundary; parallel-superstep updates may not be ordered consistently; a failing parallel superstep discards that step's state updates, while successful task writes from a failed step are stored as pending writes so resume does not rerun completed siblings; a node `RetryPolicy` retries only the failing branch. `Send` returned from a conditional edge runs the target node once per item with its own input; shared keys need a reducer ([graph API](https://docs.langchain.com/oss/javascript/langgraph/graph-api), [control flow](https://docs.langchain.com/oss/javascript/langgraph/graph-api-control-flow), [Send/Command](https://docs.langchain.com/oss/javascript/langgraph/graph-api-send-command)). Sample probe: `send probe: seen=["send:a","send:b"]` with a `ReducedValue` reducer.
- **`Command`**: a node can return `new Command({ update, goto })` to update state and choose the next node; the node must declare reachable targets with `addNode(..., { ends: [...] })`; `Command.PARENT` routes to the parent graph from a subgraph; `new Command({ resume })` is the input form for interrupts ([Send/Command docs](https://docs.langchain.com/oss/javascript/langgraph/graph-api-send-command)). Sample probe: `command probe: seen=["command:commanded"]`.
- **Interrupt/resume**: `interrupt(value)` inside a node pauses execution, saves state through the checkpointer, surfaces payloads under `__interrupt__`, and waits indefinitely; resume with `graph.invoke(new Command({ resume: value }), config)` using the same `thread_id`; the interrupted node restarts from its beginning; parallel interrupts resume via a map of interrupt id → value; `responseSchema` validation requires `@langchain/langgraph >= 1.4.16` ([interrupts docs](https://docs.langchain.com/oss/javascript/langgraph/interrupts)).
- **Recursion limit**: default 25 (`DEFAULT_RECURSION_LIMIT` in installed `@langchain/langgraph@1.8.1/dist/pregel/utils/config.js:36`); override with `{ recursionLimit: ... }` in invoke/stream config; exceeding it raises `GRAPH_RECURSION_LIMIT` ([error docs](https://docs.langchain.com/oss/javascript/langgraph/errors/GRAPH_RECURSION_LIMIT)).
- **Subgraphs**: two composition patterns: (1) different state schemas — call `compiledSubgraph.invoke(mappedInput)` inside a parent node and map output back; (2) shared state keys — pass a compiled subgraph directly to `.addNode(...)`. Subgraph checkpoints use `checkpoint_ns` (`""` for root, `"node_name:uuid"` for a subgraph, `|`-joined for nested); streaming with `subgraphs: true` exposes nested chunks; `Command.PARENT` navigates to the parent graph ([subgraphs docs](https://docs.langchain.com/oss/javascript/langgraph/use-subgraphs), [checkpointers docs](https://docs.langchain.com/oss/javascript/langgraph/checkpointers)).

## Durable execution for TypeScript (docs only)

| Candidate (version, publish date, license) | Needs server/DB? | Determinism / versioning rules for code changes while runs are in flight |
| --- | --- | --- |
| [Temporal TypeScript SDK](https://docs.temporal.io/develop/typescript) — `@temporalio/workflow@1.28.0` (2026-12-09), MIT | Requires a Temporal Service server: local dev via `temporal server start-dev` (localhost:7233, in-memory DB) or Temporal Cloud; Worker polls a Task Queue; `@temporalio/testing` `TestWorkflowEnvironment` "Runs an external server" and downloads the test server ([setup](https://docs.temporal.io/develop/typescript/set-up-your-local-typescript), [test env](https://typescript.temporal.io/api/classes/testing.TestWorkflowEnvironment)) | Workflow code must be deterministic; sandbox replaces `Math.random`, `Date`, `setTimeout`; changes to `await`/command order need `patched()` / `deprecatePatch()`, Worker Versioning, or a new workflow type cutover; replay tests recommended ([versioning](https://docs.temporal.io/develop/typescript/workflows/versioning), [TS guide](https://docs.temporal.io/develop/typescript)) |
| [DBOS Transact TS](https://docs.dbos.dev/typescript/programming-guide) — `@dbos-inc/dbos-sdk@5.9.0` (2026-12-18), MIT | Requires Postgres (`systemDatabaseUrl` is `postgresql://...`; docs state "DBOS requires a Postgres database"); library runs in the app, no separate queue/broker/server. SQLite default appears only in DBOS Python docs, not TS docs ([config](https://docs.dbos.dev/typescript/reference/configuration), [readme](https://www.npmjs.com/package/@dbos-inc/dbos-sdk)) | Workflows recover from last completed step; breaking changes use `DBOS.patch()` / `deprecatePatch()`; `applicationVersion` (default hash of workflow source) limits recovery to matching version, with blue-green upgrades; `autoUpgrade` is in the enterprise extension ([upgrading docs](https://docs.dbos.dev/typescript/tutorials/upgrading-workflows)) |
| [Restate](https://docs.restate.dev/services/versioning) — `@restatedev/restate-sdk@1.19.1` (2026-12-18), MIT | Requires Restate server: self-hosted single binary with embedded state store in `restate-data` and persistent volume, or Restate Cloud/BYOC; tests use a Restate container via `@restatedev/restate-sdk-testcontainers` ([self-hosted](https://docs.restate.dev/server/overview), [testing](https://docs.restate.dev/develop/ts/testing)) | Immutable deployments pin each invocation to one endpoint/version (retries hit the same endpoint), so no version-compat code is needed; compatible code edits can be registered in place; fixing in-flight work uses `invocations pause` + `resume --deployment` (must replay-compatibly or fails RT0016); Virtual Object state schema must remain backward compatible; `--force` local re-register may break in-flight runs ([versioning](https://docs.restate.dev/services/versioning)) |
| [Inngest](https://www.inngest.com/docs/local-development) — `inngest@4.28.1` (2026-12-18), npm package Apache-2.0 (GitHub repo metadata GPL-3.0) | Requires Inngest Dev Server (separate `inngest dev` process, port 8288, in-memory) or Inngest Cloud; app exposes `serve()` HTTP endpoint or runs a Connect worker in `INNGEST_DEV=1` mode ([local dev](https://www.inngest.com/docs/local-development), [dev server](https://www.inngest.com/docs/dev-server)) | Step results memoized by step ID; no version markers needed for compatible changes. Docs table: add step → new code runs it; change code keep ID → saved result if completed, new code if not; change ID → runs new step; remove step → saved result unused; reorder → results returned by ID with possible order warning. Major rewrite: new function ID with mutually exclusive trigger filters ([versioning](https://www.inngest.com/docs/durable-execution/guides-and-advanced/versioning)) |
| [`@effect/workflow`](https://www.npmjs.com/package/@effect/workflow) — `0.19.1` (2026-07-31), MIT; peer deps `effect ^3.22.1`, `@effect/rpc ^0.76.2`, `@effect/platform ^0.97.1`, `@effect/experimental ^0.61.1`; `effect@4.2.1` (2026-12-06) ships `effect/workflow` in core ([API docs](https://effect.website/docs/v4/api/effect/unstable/workflow/WorkflowEngine)) | In-process library. `WorkflowEngine.layerMemory` keeps state in memory and is "not suitable for production"; npm readme production example uses `ClusterWorkflowEngine` (`@effect/cluster`) with `NodeClusterSocket` and `PgClient` (`@effect/sql-pg`, Postgres) ([readme](https://www.npmjs.com/package/@effect/workflow)) | The npm readme and reviewed source headers document no workflow-code versioning rules. Workflow has a stable name and `idempotencyKey` that derives execution IDs; `Activity` executes once unless `Activity.retry`; engine coordinates durable clocks, deferreds, interrupt/resume ([Workflow.ts](https://github.com/Effect-TS/effect/blob/main/packages/effect/src/workflow/Workflow.ts), [ClusterWorkflowEngine.ts](https://github.com/Effect-TS/effect/blob/main/packages/effect/src/cluster/ClusterWorkflowEngine.ts)) |
| [Vercel Workflow DevKit](https://workflow-sdk.dev/docs/configuration/worlds) — `workflow@5.13.1` / `@workflow/core@5.13.1` (2026-12-18), Apache-2.0; local backend `@workflow/world-local@5.7.2` | No separate server by default: Local World (default outside Vercel) stores runs/steps/events/hooks/streams in one SQLite DB `<dataDir>/world.db` (default `.workflow-data/world.db`) via `node:sqlite` (Node ≥ 22.13) or `bun:sqlite`; queue is in-memory HTTP callbacks to the app or in-process handlers; production worlds: Vercel World, or Postgres World (`@workflow/world-postgres`) ([worlds](https://workflow-sdk.dev/docs/configuration/worlds), [world-local README](https://github.com/vercel/workflow/blob/main/packages/world-local/README.md)) | `"use workflow"` functions must be deterministic; sandbox fixes `Math.random`/`Date` across replays; `"use step"` functions have full Node access, persisted results, default 3 retry attempts. Runs are pinned to the deployment that starts them (on Vercel; Postgres World only when `WORKFLOW_POSTGRES_DEPLOYMENT_ID` is set, otherwise a deploy continues existing runs on new code). In-flight fixes: cancel + rerun on latest; self-upgrade via `start(..., { deploymentId: "latest" })` (Vercel-specific) ([workflows/steps](https://workflow-sdk.dev/docs/foundations/workflows-and-steps), [versioning](https://workflow-sdk.dev/docs/foundations/versioning)) |
| [Mastra workflows](https://mastra.ai/docs/workflows/overview) — `@mastra/core@1.91.0` (2026-12-18), npm Apache-2.0 (repo LICENSE.md: Apache-2.0 except `ee/` dirs under `ee/LICENSE`) | Built-in execution engine runs in the app; no separate server required (managed workflow runners such as Inngest optional). Storage default is in-memory (lost on process exit); persistent adapters include libSQL file `file:./mastra.db` (no separate DB server) and Postgres/Mongo/etc. ([storage](https://mastra.ai/docs/storage), [overview](https://mastra.ai/docs/workflows/overview)) | The workflow docs reviewed (overview, snapshots, suspend/resume, time travel) state no deterministic-replay or code version-pinning rule. Suspension persists a snapshot (`runId`, input, step statuses, outputs, execution path, suspended/active paths, retry attempts, `serializedStepGraph`, suspend/resume payloads) to `workflow_snapshots`; `run.resume({ step, resumeData })` continues from the step; time travel fails with a descriptive error if the workflow definition changed since the run was recorded (e.g. renamed step); `autoRestartActiveRuns` defaults to true and can be false for workflows whose side effects must not be re-driven by blanket recovery ([snapshots](https://mastra.ai/docs/workflows/snapshots), [suspend/resume](https://mastra.ai/docs/workflows/suspend-and-resume), [time travel](https://mastra.ai/docs/workflows/time-travel), [workflow reference](https://mastra.ai/reference/workflows/workflow)) |

## BPMN and Amazon States Language

| Package | Version / publish | Maintenance | State persistence / resume | Verdict facts |
| --- | --- | --- | --- | --- |
| [`bpmn-engine`](https://github.com/paed01/bpmn-engine) | `26.0.6`, 2026-11-06; MIT; 981 stars; 5,549 weekly downloads | Repo pushed 2026-11-13; changelog 26.0.5 (2026-09-14), 25.0.1 (2025-11-14); README status "Active"; 5 peer dependencies to install/pin (`bpmn-elements >=18.0.25`, `bpmn-moddle >=9`, `moddle-context-serializer >=6`, `smqp >=15`, `debug >=4`) | Yes, host-managed: `await engine.getState()` serializes `name`, `state`, `stopped`, `engineVersion`, `environment`, `definitions` (with `source`, `processes`, `variables`, `services`, `children`); `new Engine().recover(state)` then `engine.resume({ listener }, cb)`; no built-in storage/server. Saved v25 state is migrated on v26 recovery (`stateVersion`); a script is documented for state before v14 ([API](https://github.com/paed01/bpmn-engine/blob/master/docs/API.md), [upgrade](https://github.com/paed01/bpmn-engine/blob/master/docs/Upgrade.md)) | Standalone BPMN 2.0 execution engine; exposes serializable execution state so the host can persist and resume it. |
| [`aws-local-stepfunctions`](https://github.com/nibble-4bits/aws-local-stepfunctions) | `3.0.0`, 2026-04-11; MIT; 20 stars; 5,365 weekly downloads | Last repo push 2026-04-11 (same day as 3.0.0); 3 open issues; prior release 2.0.1 was 2024-11-17 | No persistence/resume API: README API lists constructor `new StateMachine(definition[, options])` and `StateMachine.run(input[, options])` returning `{ result, abort, eventLogs }`; API verified from packed 3.0.0 `build/main.d.ts` (`StateMachine` declares only `run`); `Wait` and `Retry` pauses can be overridden; runs in Node.js and browsers ([README](https://github.com/nibble-4bits/aws-local-stepfunctions/blob/develop/README.md)) | Local/browser ASL interpreter for testing state machines and Lambda handlers; no durable state store or suspend/resume. |

## Sample outputs

`xstate/xstate-sample.ts`:

```text
start: implementing returns=0
IMPLEMENTED -> reviewing returns=0 actions=-
CHANGES_REQUESTED -> implementing returns=1 actions=-
IMPLEMENTED -> reviewing returns=1 actions=-
CHANGES_REQUESTED -> implementing returns=2 actions=-
IMPLEMENTED -> reviewing returns=2 actions=-
CHANGES_REQUESTED -> parked returns=2 actions=-
resolved reviewing -> parked
```

`langgraph/langgraph-sample.ts`:

```text
final: changes returns=3 implementRuns=3 reviewRuns=3
node calls: implement=4 review=3
checkpointer: next=[] checkpoints=9 step=7
command probe: seen=["command:commanded"]
send probe: seen=["send:a","send:b"]
```

## Not covered

- No model, subscription, or harness calls: both samples use scripted functions and alias states (`implementing`, `reviewing`, `parked`).
- LangGraph persistent checkpointers (SQLite/Postgres/MongoDB/Redis), time travel/replay, streaming, `responseSchema` interrupt validation: documented from docs only; only `MemorySaver` was installed and run.
- Durable execution candidates (Temporal, DBOS, Restate, Inngest, Effect workflow, Vercel Workflow DevKit, Mastra) and BPMN/ASL packages were checked from official docs and npm/GitHub metadata, not installed or executed (assignment specifies docs only for items 3 and 4).
- XState v6 pre-releases (`6.0.0-beta.13`, `6.0.0-alpha.73`) were not installed or tested; measurements use latest stable `5.33.5`.
- XState actor/invoke/spawn execution, `createTestModel` traversal beyond the three verified path functions, and `@xstate/graph` as a separate install were not covered.
- Measurements are from one machine on 2026-12-19 UTC; stars, downloads, and publish timestamps move over time.
