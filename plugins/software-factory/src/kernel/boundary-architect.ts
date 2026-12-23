/**
 * The architect phase: one turn (with a de-novo retry after an infra death),
 * its steered-subarchitect lifecycle and the infra boundary check. The rest of
 * the boundary's first half lives in `boundary-stage.ts`.
 */
import type { LiveAgents, SessionRef } from "../harness/types.js";
import { runAgentTurn } from "./agent.js";
import { architectureReason } from "./architect-reason.js";
import {
  lastOwnerSession,
  planOwnerSelector,
  resolveResumableSession,
  snapshotPlan,
} from "./architect-session.js";
import { reconcileForeignPlans } from "./boundary-consult.js";
import {
  ownedPlanText,
  snapshotDiff,
  taskSnapshot,
} from "./boundary-context.js";
import { infraCause } from "./cause.js";
import { boundaryResult } from "./boundary-state.js";
import {
  collectSteered,
  recordSteerFailures,
  steeredHosting,
} from "./boundary-steer.js";
import { answerEpicSteers } from "./boundary-tail.js";
import type { ConsultContext } from "./boundary-types.js";
import {
  boundaryTarget,
  compactSession,
  subarchitectTarget,
} from "./flow-context.js";
import { subarchitectDelivery } from "./hierarchy.js";
import { runBoundaryTurn } from "./integration-lock.js";
import { hasStopFile } from "./launch-bounds.js";
import { architectDeliveryFindings } from "./delivery-status.js";
import { formatSteers } from "./mailbox.js";
import { KERNEL_TURN_STEPS } from "./outcome.js";
import { kernelStepOutcomeSchema } from "./outcome-schemas.js";
import { openRegisterTasks } from "./derive.js";
import { snapshotPlans } from "./pm.js";
import { reviewAnswerFindings } from "./review-coverage.js";
import { sagaReminderVar } from "./saga-reminder.js";
import { MAIN_ARCHITECT } from "./tasks.js";
import { DEFAULT_HIERARCHY_DEPTH } from "./types.js";
import type { ArchitectureFlowStep } from "./types.js";

/** The architect's turn with one de-novo retry after an infra death. */
async function architectTurn(
  context: ConsultContext,
  steps: readonly ArchitectureFlowStep[],
  session: SessionRef | undefined,
  turn: string,
  priorSessionDropped = false,
) {
  return runBoundaryTurn(
    context.runtime,
    { iteration: context.iteration, step: "architect" },
    () =>
      runAgentTurn(context.runtime, {
        // Resolved per attempt: a quota death exhausts the alias; a resumed
        // session still keeps the harness that owns it.
        target: boundaryTarget(
          context.runtime,
          "architect",
          undefined,
          session,
        ),
        cwd: context.runtime.paths.goalCheckout,
        meta: {
          iteration: context.iteration,
          step: "architect",
          round: 1,
          architect: MAIN_ARCHITECT,
          launchReason: architectureReason(context),
          shownConcerns: [...(context.packShownConcerns ?? [])],
        },
        vars: {
          turn,
          iteration: String(context.iteration),
          intent_path: context.runtime.store.pathOf({
            area: "goal",
            rel: "intent.md",
          }),
          plan_path: context.plan.path,
          checkout: context.runtime.paths.goalCheckout,
          pack_path: context.runtime.store.pathOf({
            area: "goal",
            rel: context.packRel!,
          }),
          digest_path: context.digestPath ?? "",
          steers_index: formatSteers(context.forArchitect),
          depth: String(
            context.runtime.configs.process.hierarchy?.depth ??
              DEFAULT_HIERARCHY_DEPTH,
          ),
          saga_reminder: sagaReminderVar(
            context.runtime.prompts,
            context.tasks.length,
            context.runtime.configs.process.sagaTaskCount,
          ),
        },
        expectation: KERNEL_TURN_STEPS.architect,
        outcomeSchema: kernelStepOutcomeSchema("architect"),
        validate: async (outcome) => [
          ...(await architectDeliveryFindings(context.runtime.store, outcome, {
            checkout: context.runtime.paths.goalCheckout,
            depth:
              context.runtime.configs.process.hierarchy?.depth ??
              DEFAULT_HIERARCHY_DEPTH,
            tasks: openRegisterTasks(context.tasks, context.state.tasks),
          })),
          ...(context.packRel
            ? reviewAnswerFindings({
                packPath: context.runtime.store.pathOf({
                  area: "goal",
                  rel: context.packRel,
                }),
                goalDir: context.runtime.store.pathOf({ area: "goal" }),
                steps,
                outcome,
              })
            : []),
        ],
        session,
        ...(priorSessionDropped ? { priorSessionDropped: true } : {}),
        settle: async (_record, outcome, live) => {
          if (
            !live ||
            outcome?.decision !== "continue" ||
            context.sharedArchitectSession
          ) {
            return {};
          }
          const compacted = await compactSession(context.runtime, live);
          if (!compacted) return {};
          return {
            session: compacted.session,
            ...(compacted.usage ? { compactUsage: compacted.usage } : {}),
          };
        },
      }),
  );
}

/** `first` before any architect turn, then `relaunch` or `boundary`. */
function architectTurnKind(
  records: ConsultContext["records"],
  relaunch: boolean | undefined,
): "first" | "relaunch" | "boundary" {
  if (!records.some((r) => r.step === "architect")) return "first";
  return relaunch ? "relaunch" : "boundary";
}

/** A resumed session that overflowed already spent the retry and is terminal. */
function overflowOnResume(
  session: { id: string } | undefined,
  stop: { kind: string; cause?: string } | undefined,
): boolean {
  return (
    session !== undefined && stop?.kind === "infra" && stop.cause === "overflow"
  );
}

/** Runs the architect turn, retrying once de novo after an infra death. */
async function architectTurnWithRetry(
  context: ConsultContext,
  steps: readonly ArchitectureFlowStep[],
  session: SessionRef | undefined,
  turn: ReturnType<typeof architectTurnKind>,
  priorSessionDropped: boolean,
): Promise<Awaited<ReturnType<typeof architectTurn>>> {
  let result = await architectTurn(
    context,
    steps,
    session,
    turn,
    priorSessionDropped,
  );
  const stop = result.record.stop;
  const overflowTerminal = overflowOnResume(session, stop);
  const infraDied = stop?.kind === "infra" && !result.outcome?.decision;
  if (!overflowTerminal && infraDied && !hasStopFile(context.runtime))
    result = await architectTurn(
      context,
      steps,
      undefined,
      turn,
      priorSessionDropped || session !== undefined,
    );
  return result;
}

/** The blocked result for an architect turn that died on infrastructure. */
function architectInfraBlocked(
  context: ConsultContext,
  result: Awaited<ReturnType<typeof architectTurn>>,
): ReturnType<typeof boundaryResult> | undefined {
  const stop = result.record.stop;
  if (stop?.kind !== "infra" || result.outcome?.decision) return undefined;
  return boundaryResult(context, "blocked", {
    cause: `architect turn stopped on infrastructure: ${infraCause(stop)}`,
    stop: { cause: stop.cause, details: stop.details },
    outcome: result.outcome,
  });
}

/**
 * Runs the top architect turn without hosting children yet: on a steer-capable
 * harness, children are held until the top outcome names the involved epics.
 * Retries once de novo after an infra death; a second infra death ends the
 * launch as infra, never blocked-by-user.
 */
export async function runArchitectStage(
  context: ConsultContext,
  steps: readonly ArchitectureFlowStep[],
): Promise<ReturnType<typeof boundaryResult> | undefined> {
  const { runtime } = context;
  const target = boundaryTarget(
    runtime,
    "architect",
    undefined,
    lastOwnerSession(
      context.records,
      planOwnerSelector(context.flow, MAIN_ARCHITECT),
    ),
  );
  context.tasksBefore = await taskSnapshot(runtime.store);
  context.plansBefore = await snapshotPlans(
    runtime,
    runtime.store.plans.filesOnDisk(),
  );
  context.planBefore = snapshotPlan(context.plan.path);
  const { session, dropped } = await resolveResumableSession(
    runtime,
    context.records,
    planOwnerSelector(context.flow, MAIN_ARCHITECT),
    target,
    "the architect turn",
  );
  const turn = architectTurnKind(context.records, context.opts.relaunch);
  const result = await architectTurnWithRetry(
    context,
    steps,
    session,
    turn,
    dropped !== undefined,
  );
  context.architect = result;
  return architectInfraBlocked(context, result);
}

/**
 * Hosts steered subarchitect children on the top architect's resumed session
 * after its outcome named the involved epics. Unselected epics are never
 * launched or steered; any selected epic whose child did not deliver falls
 * through to a written direction turn in `runConsults`.
 */
export async function runSteeredHost(
  context: ConsultContext,
  epics: readonly string[],
): Promise<ReturnType<typeof boundaryResult> | undefined> {
  const { runtime } = context;
  const depth =
    runtime.configs.process.hierarchy?.depth ?? DEFAULT_HIERARCHY_DEPTH;
  if (depth !== 2 || epics.length === 0) return undefined;
  const delivery = await subarchitectDelivery(subarchitectTarget(runtime));
  if (delivery !== "steer") return undefined;

  const turn = context.opts.relaunch ? "relaunch" : "boundary";
  const steered = await steeredHosting(runtime, {
    iteration: context.iteration,
    turn,
    epics,
    goalPlanFile: context.plan,
    planText: await ownedPlanText(runtime),
    ...(context.digestPath ? { digestPath: context.digestPath } : {}),
    tasks: context.tasks,
    state: context.state,
    records: context.records,
    steers: context.forEpicArchitect,
  });
  if (!steered) return undefined;

  const plansBefore = await snapshotPlans(
    runtime,
    runtime.store.plans.filesOnDisk(),
  );
  const tasksBefore = await taskSnapshot(runtime.store);
  const records = await runtime.store.listRecords();
  const select = planOwnerSelector(context.flow, MAIN_ARCHITECT);
  const target = {
    ...boundaryTarget(
      runtime,
      "architect",
      undefined,
      lastOwnerSession(records, select),
    ),
    prompt: "subarchitect-host",
    repairPrompt: undefined,
    unfinishedPrompt: undefined,
    deliverable: "hosted subarchitects",
  };
  const { session, dropped } = await resolveResumableSession(
    runtime,
    records,
    select,
    target,
    "the steered subarchitect host",
  );
  const result = await runBoundaryTurn(
    runtime,
    { iteration: context.iteration, step: "subarchitecthost" },
    () =>
      runAgentTurn(runtime, {
        target,
        cwd: runtime.paths.goalCheckout,
        extraDirs: steered.consults.map((consult) => consult.folderPath),
        meta: {
          iteration: context.iteration,
          step: "subarchitecthost",
          round: 1,
          architect: MAIN_ARCHITECT,
        },
        vars: {
          iteration: String(context.iteration),
          checkout: runtime.paths.goalCheckout,
          subarchitects: steered.subarchitects,
          subagents: "steer",
        },
        expectation: KERNEL_TURN_STEPS.subarchitecthost,
        outcomeSchema: kernelStepOutcomeSchema("subarchitecthost"),
        session,
        ...(dropped !== undefined ? { priorSessionDropped: true } : {}),
        opaque: { agents: steered.agents },
        onLive: (agents: LiveAgents) => steered.start(agents),
        settle: async (_record, _outcome, live) => {
          if (!live || context.sharedArchitectSession) return {};
          const compacted = await compactSession(runtime, live);
          if (!compacted) return {};
          return {
            session: compacted.session,
            ...(compacted.usage ? { compactUsage: compacted.usage } : {}),
          };
        },
      }),
  );
  await recordSteerFailures(runtime, context.iteration, await steered.stop());
  const collected = await collectSteered(runtime, steered, {
    iteration: context.iteration,
    ...(result.record.session ? { parent: result.record.session } : {}),
    ...(result.record.transcript
      ? { transcript: result.record.transcript }
      : {}),
  });
  await reconcileForeignPlans(
    runtime,
    plansBefore,
    [...collected.delivered.values()].map((consult) => consult.plan.rel),
    context.iteration,
    "subarchitect-reconcile",
    "subarchitect host",
  );
  const touched = snapshotDiff(tasksBefore, await taskSnapshot(runtime.store));
  if (touched) {
    return boundaryResult(context, "blocked", {
      cause: `subarchitect host modified task file ${touched}; only the PM writes tasks`,
      outcome: context.architect?.outcome,
    });
  }
  if (collected.failure) {
    return boundaryResult(context, "blocked", {
      cause: collected.failure.cause,
      ...(collected.failure.stop ? { stop: collected.failure.stop } : {}),
      outcome: context.architect?.outcome,
    });
  }
  context.steeredDone = collected.delivered;
  if (hasStopFile(runtime)) {
    for (const delivered of collected.delivered.values())
      await answerEpicSteers(context, delivered.epic, delivered.outcome);
    return boundaryResult(context, "continue", { stoppedByFile: true });
  }
  return undefined;
}
