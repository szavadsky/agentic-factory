/**
 * The subarchitect consult: one epic's pack and one turn on the architect
 * alias, its ownership reconcile, and the failure it reports instead of a
 * consult. The main architect's pack and turn stay in `boundary.ts`; both use
 * the ownership reconcile here.
 */
import path from "node:path";
import type { SessionRef } from "../harness/types.js";
import { runAgentTurn } from "./agent.js";
import {
  lastOwnerSession,
  missingPlanFinding,
  planOwnerSelector,
  resolveResumableSession,
  snapshotPlan,
} from "./architect-session.js";
import { recordedBaseGates, withUnrunGates } from "./baseline.js";
import {
  discardForeignPlanWrites,
  epicPlan,
  openRecords,
  previousEpicSummary,
  recordedPackHashes,
  snapshotDiff,
  spikeFindings,
  taskSnapshot,
} from "./boundary-context.js";
import type {
  ConsultFailure,
  EpicConsult,
  EpicConsultOptions,
  EpicPack,
  EpicPackOptions,
} from "./boundary-types.js";
import { infraCause, makeCause } from "./cause.js";
import {
  CONCERN_HISTORY_DIR,
  concernHistoryPack,
  writeConcernHistory,
} from "./concern-history.js";
import {
  type ConcernAudience,
  type ContextPackInput,
  epicContextDataRelPath,
  epicContextPackRelPath,
  funnelSections,
  recordsForAudience,
  renderContextData,
  renderContextPack,
} from "./context-pack.js";
import { compactSession, subarchitectTarget } from "./flow-context.js";
import { gateConfigPointer, packGates, resolveGates } from "./infra.js";
import { contextCodeMapFields } from "./ingestion.js";
import { runBoundaryTurn } from "./integration-lock.js";
import { type Hold, readHolds } from "./mailbox.js";
import { KERNEL_TURN_STEPS } from "./outcome.js";
import { architectureTurnOutcomeSchema } from "./outcome.js";
import type { PlanFile } from "./plan-file.js";
import { type PlanSnapshot, snapshotPlans } from "./pm.js";
import { scriptMeta } from "./record.js";
import { testRuntimeComparison } from "./test-runtimes.js";
import type { KernelRuntime, StepRecord, TaskFile } from "./types.js";
import { integrationHead } from "./worktree.js";

/** The epic's pack input: its tasks, its plan, and the goal's shared facts. */
async function epicPackInput(
  runtime: KernelRuntime,
  opts: EpicPackOptions,
  epicTasks: readonly TaskFile[],
  plan: PlanFile,
  openForEpic: readonly string[],
  holds: readonly Hold[],
): Promise<ContextPackInput> {
  const audience: ConcernAudience = { kind: "epic", epic: opts.epic };
  const testRuntimes = testRuntimeComparison(opts.records);
  const gates = packGates(runtime.store.goalDir, runtime.configs.repo.gates, [
    ...opts.records,
  ]);
  return {
    goal: path.basename(runtime.paths.goalDir),
    iteration: opts.iteration,
    epic: opts.epic,
    intentPath: runtime.store.pathOf({ area: "goal", rel: "intent.md" }),
    planPath: plan.path,
    dataPath: runtime.store.pathOf({
      area: "goal",
      rel: epicContextDataRelPath(opts.iteration, opts.epic),
    }),
    checkout: runtime.paths.goalCheckout,
    integrationBranch: runtime.paths.integrationBranch,
    headHash: await integrationHead(runtime),
    ...(await recordedPackHashes(runtime.store, opts.records, opts.iteration)),
    tasksDir: runtime.store.tasks.dir,
    previousSummary: await previousEpicSummary(
      runtime.store,
      opts.iteration - 1,
      opts.epic,
    ),
    tasks: [...epicTasks],
    concernHistoryPath: runtime.store.pathOf({
      area: "goal",
      rel: CONCERN_HISTORY_DIR,
    }),
    concernHistory: concernHistoryPack(opts.records, {
      tasks: opts.tasks,
      holds,
      flows: runtime.configs.process.flows,
      audience,
    }),
    state: opts.state,
    spikeFindings: await spikeFindings(
      runtime.store,
      runtime.paths.repoRoot,
      [...opts.records],
      [...epicTasks],
      runtime.configs.process.flows,
    ),
    ...(await contextCodeMapFields(runtime)),
    steers: [...(opts.steers ?? [])],
    setup: runtime.configs.repo.setup,
    gates,
    repoConfigPath: gateConfigPointer(runtime, gates),
    baseGates: withUnrunGates(
      recordedBaseGates(opts.records),
      opts.records,
      resolveGates(runtime.store.goalDir, runtime.configs.repo.gates),
    ),
    ...(testRuntimes ? { testRuntimes } : {}),
    ...funnelSections({
      concernRecords: opts.records,
      debtRecords: recordsForAudience(opts.records, opts.tasks, audience),
      tasks: opts.tasks,
      scope: { audience, holds },
      planText: opts.planText,
    }),
    openRecords: [...openForEpic],
    ...(opts.runConfigPath ? { runConfigPath: opts.runConfigPath } : {}),
  };
}

export async function writeEpicPack(
  runtime: KernelRuntime,
  opts: EpicPackOptions,
): Promise<EpicPack> {
  const epicTasks = opts.tasks.filter((task) => task.epic === opts.epic);
  const plan = epicPlan(runtime.store.goalDir, opts.epic);
  const open = await openRecords(runtime.store);
  const openForEpic = open.filter((dir) =>
    epicTasks.some((task) => path.basename(dir).includes(`-${task.slug}-`)),
  );
  const holds = (await readHolds(runtime.store)).holds;
  const input = await epicPackInput(
    runtime,
    opts,
    epicTasks,
    plan,
    openForEpic,
    holds,
  );
  const rel = epicContextPackRelPath(opts.iteration, opts.epic);
  await writeConcernHistory(runtime.store, {
    records: opts.records,
    tasks: opts.tasks,
    holds,
    flows: runtime.configs.process.flows,
  });
  // No preparer runs for an epic pack: every present section renders as summary and pointer.
  await runtime.store.writeFile(
    epicContextDataRelPath(opts.iteration, opts.epic),
    renderContextData(input),
  );
  let carried: string[] = [];
  const pack = renderContextPack(input, runtime.prompts, (ids) => {
    carried = ids;
  });
  await runtime.store.writeFile(rel, pack);
  return { rel, shownConcerns: carried };
}

interface ConsultSetup {
  planBefore: string | undefined;
  plansBefore: PlanSnapshot[];
  tasksBefore: Map<string, string>;
  session?: SessionRef;
  priorSessionDropped?: boolean;
}

async function prepareConsult(
  runtime: KernelRuntime,
  opts: EpicConsultOptions,
  plan: PlanFile,
  target: ReturnType<typeof subarchitectTarget>,
): Promise<ConsultSetup> {
  const { session, dropped } = await resolveResumableSession(
    runtime,
    opts.records,
    planOwnerSelector(undefined, opts.epic),
    target,
    `the subarchitect "${opts.epic}"`,
  );
  return {
    planBefore: snapshotPlan(plan.path) ?? undefined,
    plansBefore: await snapshotPlans(
      runtime,
      runtime.store.plans.filesOnDisk(),
    ),
    tasksBefore: await taskSnapshot(runtime.store),
    session,
    ...(dropped !== undefined ? { priorSessionDropped: true } : {}),
  };
}

/** Every decided consult's session is compacted at its end, `done` included. */
async function compactDecidedConsult(
  runtime: KernelRuntime,
  outcome: StepRecord["outcome"],
  live: SessionRef | undefined,
) {
  if (!live || outcome?.decision === undefined) return {};
  const compacted = await compactSession(runtime, live);
  if (!compacted) return {};
  return {
    session: compacted.session,
    ...(compacted.usage ? { compactUsage: compacted.usage } : {}),
  };
}

async function runSubarchitectTurn(
  runtime: KernelRuntime,
  opts: EpicConsultOptions,
  plan: PlanFile,
  session: SessionRef | undefined,
  priorSessionDropped = false,
) {
  const target = subarchitectTarget(runtime, session);
  const turn = () =>
    runAgentTurn(runtime, {
      target,
      cwd: runtime.paths.goalCheckout,
      meta: {
        iteration: opts.iteration,
        step: "subarchitect",
        round: 1,
        architect: opts.epic,
        shownConcerns: [...opts.shownConcerns],
      },
      vars: {
        turn: opts.turn,
        pass: opts.pass,
        iteration: String(opts.iteration),
        epic: opts.epic,
        intent_path: runtime.store.pathOf({ area: "goal", rel: "intent.md" }),
        plan_path: plan.path,
        parent_plan_path: opts.goalPlanFile.path,
        checkout: runtime.paths.goalCheckout,
        pack_path: runtime.store.pathOf({ area: "goal", rel: opts.packRel }),
        digest_path: opts.digestPath ?? "",
      },
      expectation: KERNEL_TURN_STEPS.subarchitect,
      outcomeSchema: architectureTurnOutcomeSchema(
        runtime.configs.process,
        "subarchitect",
      ),
      // The goal-level delivery status is the main architect's file, which the
      // epic turn cannot edit: only the epic's own file and plan are checked.
      checks: [{ kind: "epic-delivery", epic: opts.epic }],
      session,
      ...(priorSessionDropped ? { priorSessionDropped: true } : {}),
      settle: (_record, outcome, live) =>
        compactDecidedConsult(runtime, outcome, live),
    });
  return runBoundaryTurn(
    runtime,
    { iteration: opts.iteration, step: "subarchitect" },
    turn,
  );
}

/** A foreign plan write is rolled back and recorded, never kept. */
export async function reconcileForeignPlans(
  runtime: KernelRuntime,
  plansBefore: readonly PlanSnapshot[],
  ownedRel: string,
  iteration: number,
  step: string,
  writer: string,
  architect?: string,
  round?: number,
): Promise<void> {
  const restored = await discardForeignPlanWrites(
    runtime,
    plansBefore,
    ownedRel,
  );
  if (restored.length === 0) return;
  await runtime.store.appendRecord(
    scriptMeta(iteration, step, {
      ...(architect ? { architect } : {}),
      ...(round !== undefined ? { round } : {}),
    }),
    {
      ok: false,
      cause: makeCause(
        "invalid-outcome",
        `${writer} wrote plan(s) it does not own: ${restored.join(", ")}; restored`,
      ),
    },
  );
}

/** What the consult reports when its turn did not produce a usable decision. */
function consultFailure(
  opts: EpicConsultOptions,
  plan: PlanFile,
  planBefore: string | undefined,
  result: Awaited<ReturnType<typeof runSubarchitectTurn>>,
  touched: string | null,
): ConsultFailure | undefined {
  if (touched) {
    return {
      cause: `subarchitect ${opts.epic} modified task file ${touched}; only the PM writes tasks`,
    };
  }
  const stop = result.record.stop;
  if (stop?.kind === "infra" && !result.outcome?.decision) {
    return {
      cause: `subarchitect ${opts.epic} stopped on infrastructure: ${infraCause(stop)}`,
      stop: { cause: stop.cause, details: stop.details },
    };
  }
  const decision = result.outcome?.decision;
  if (!decision) {
    return {
      cause: `subarchitect ${opts.epic} produced no decision: ${result.outcome?.summary ?? "no outcome"}`,
    };
  }
  if (decision === "continue" && opts.pass !== "report") {
    const finding = missingPlanFinding(
      plan.path,
      decision,
      planBefore ?? null,
      "subarchitect",
    );
    if (finding) return { cause: `${opts.epic}: ${finding}` };
  }
  return undefined;
}

/**
 * One subarchitect turn for one epic: its own resumable session on the
 * architect alias, its own plan, and its own pack. It may edit only its epic
 * plan; a foreign plan write is rolled back and recorded, and a task write
 * blocks the iteration like the main architect's.
 */
export async function runEpicConsult(
  runtime: KernelRuntime,
  opts: EpicConsultOptions,
): Promise<{
  consult?: EpicConsult;
  failure?: ConsultFailure;
  cancelled?: boolean;
}> {
  const plan = epicPlan(runtime.store.goalDir, opts.epic);
  const target = subarchitectTarget(
    runtime,
    lastOwnerSession(opts.records, planOwnerSelector(undefined, opts.epic)),
  );
  const setup = await prepareConsult(runtime, opts, plan, target);
  const result = await runSubarchitectTurn(
    runtime,
    opts,
    plan,
    setup.session,
    setup.priorSessionDropped === true,
  );
  await reconcileForeignPlans(
    runtime,
    setup.plansBefore,
    plan.rel,
    opts.iteration,
    "subarchitect-reconcile",
    `subarchitect ${opts.epic}`,
    opts.epic,
  );
  const touched = snapshotDiff(
    setup.tasksBefore,
    await taskSnapshot(runtime.store),
  );
  const failure = consultFailure(opts, plan, setup.planBefore, result, touched);
  const cancelled =
    result.record.stop?.kind === "cancelled" && !result.outcome && !touched;
  if (failure) return { failure, ...(cancelled ? { cancelled: true } : {}) };
  return {
    consult: {
      epic: opts.epic,
      plan,
      changed: snapshotPlan(plan.path) !== setup.planBefore,
      ...(result.outcome ? { outcome: result.outcome } : {}),
    },
    ...(cancelled ? { cancelled: true } : {}),
  };
}
