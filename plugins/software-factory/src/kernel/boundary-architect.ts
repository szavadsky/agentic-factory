/**
 * The architect phase: one turn (with a de-novo retry after an infra death),
 * its steered-subarchitect lifecycle and the infra boundary check. The rest of
 * the boundary's first half lives in `boundary-stage.ts`.
 */
import type { LiveAgents, SessionRef } from "../harness/types.js";
import { runAgentTurn } from "./agent.js";
import {
  lastOwnerSession,
  planOwnerSelector,
  resumableSession,
  snapshotPlan,
} from "./architect-session.js";
import { ownedPlanText, taskSnapshot } from "./boundary-context.js";
import { infraCause } from "./cause.js";
import { boundaryResult } from "./boundary-state.js";
import {
  collectSteered,
  recordSteerFailures,
  steeredHosting,
} from "./boundary-steer.js";
import type { ConsultContext, SteeredHosting } from "./boundary-types.js";
import {
  boundaryTarget,
  compactSession,
  subarchitectTarget,
} from "./flow-context.js";
import { subarchitectDelivery } from "./hierarchy.js";
import { runBoundaryTurn } from "./integration-lock.js";
import { hasStopFile } from "./launch-bounds.js";
import { architectIntentStatusFindings } from "./intent-slugs.js";
import { formatSteers } from "./mailbox.js";
import { KERNEL_TURN_STEPS } from "./outcome.js";
import { snapshotPlans } from "./pm.js";
import { sagaReminderVar } from "./saga-reminder.js";
import { MAIN_ARCHITECT } from "./tasks.js";

/** The architect's turn with one de-novo retry after an infra death. */
async function architectTurn(
  context: ConsultContext,
  session: SessionRef | undefined,
  steered: SteeredHosting | undefined,
  turn: string,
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
          steers: formatSteers(context.forArchitect),
          depth: String(context.runtime.configs.process.hierarchy?.depth ?? 1),
          subarchitect_block: steered?.block ?? "",
          saga_reminder: sagaReminderVar(
            context.runtime.prompts,
            context.tasks.length,
            context.runtime.configs.process.sagaTaskCount,
          ),
        },
        expectation: KERNEL_TURN_STEPS.architect,
        validate: (outcome) =>
          architectIntentStatusFindings(context.runtime.store, outcome, {
            checkout: context.runtime.paths.goalCheckout,
          }),
        session,
        ...(steered
          ? {
              opaque: { agents: steered.agents },
              onLive: (agents: LiveAgents) => steered.start(agents),
            }
          : {}),
        settle: async (_record, outcome, live) => {
          if (!live || outcome?.decision !== "continue") return {};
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

/** The depth-2 delivery route: steered children or a written report. */
async function architectDelivery(
  runtime: ConsultContext["runtime"],
  context: ConsultContext,
): Promise<"steer" | "report"> {
  const depth = runtime.configs.process.hierarchy?.depth ?? 1;
  if (depth !== 2) return "report";
  return subarchitectDelivery(subarchitectTarget(runtime));
}

/** Hosts steered children when the delivery route asks for them. */
async function hostSteered(
  runtime: ConsultContext["runtime"],
  context: ConsultContext,
  turn: "first" | "relaunch" | "boundary",
  delivery: "steer" | "report",
): Promise<SteeredHosting | undefined> {
  if (delivery !== "steer") return undefined;
  return steeredHosting(runtime, {
    iteration: context.iteration,
    turn,
    goalPlanFile: context.plan,
    planText: await ownedPlanText(runtime),
    ...(context.digestPath ? { digestPath: context.digestPath } : {}),
    tasks: context.tasks,
    state: context.state,
    records: context.records,
    steers: context.forEpicArchitect,
  });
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

/**
 * Runs the architect, retrying once de novo after an infra death; a second
 * infra death ends the launch as infra, never blocked-by-user. A resumed
 * session that overflowed already spent the retry and is terminal. Steered
 * children run inside the architect's session and are collected after it closes.
 */
/** Runs the architect turn, retrying once de novo after an infra death. */
async function architectTurnWithRetry(
  context: ConsultContext,
  session: Awaited<ReturnType<typeof resumableSession>>,
  steered: Awaited<ReturnType<typeof hostSteered>>,
  turn: ReturnType<typeof architectTurnKind>,
): Promise<Awaited<ReturnType<typeof architectTurn>>> {
  let result = await architectTurn(context, session, steered, turn);
  const stop = result.record.stop;
  const overflowTerminal = overflowOnResume(session, stop);
  const infraDied = stop?.kind === "infra" && !result.outcome?.decision;
  if (!overflowTerminal && infraDied && !hasStopFile(context.runtime))
    result = await architectTurn(context, undefined, steered, turn);
  return result;
}

/** Collects a hosted child's delivery after the architect's process closed. */
async function collectArchitectChildren(
  runtime: ConsultContext["runtime"],
  context: ConsultContext,
  steered: Awaited<ReturnType<typeof hostSteered>>,
  result: Awaited<ReturnType<typeof architectTurn>>,
): Promise<Awaited<ReturnType<typeof collectSteered>> | undefined> {
  // The architect's process has closed, so the live handle is over. Whatever a
  // child delivered is a real subarchitect consult; an epic without one falls
  // through to the written-report turn in the tail.
  await recordSteerFailures(
    runtime,
    context.iteration,
    (await steered?.stop()) ?? [],
  );
  return steered
    ? await collectSteered(runtime, steered, {
        iteration: context.iteration,
        ...(result.record.session ? { parent: result.record.session } : {}),
        ...(result.record.transcript
          ? { transcript: result.record.transcript }
          : {}),
      })
    : undefined;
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
 * Runs the architect, retrying once de novo after an infra death; a second
 * infra death ends the launch as infra, never blocked-by-user. A resumed
 * session that overflowed already spent the retry and is terminal. Steered
 * children run inside the architect's session and are collected after it closes.
 */
export async function runArchitectStage(
  context: ConsultContext,
): Promise<ReturnType<typeof boundaryResult> | undefined> {
  const { runtime } = context;
  const target = boundaryTarget(
    runtime,
    "architect",
    undefined,
    lastOwnerSession(context.records, planOwnerSelector(MAIN_ARCHITECT)),
  );
  context.tasksBefore = await taskSnapshot(runtime.store);
  context.plansBefore = await snapshotPlans(
    runtime,
    runtime.store.plans.filesOnDisk(),
  );
  context.planBefore = snapshotPlan(context.plan.path);
  const session = await resumableSession(
    runtime,
    context.records,
    planOwnerSelector(MAIN_ARCHITECT),
    target,
    "the architect turn",
  );
  const turn = architectTurnKind(context.records, context.opts.relaunch);
  // Only a harness advertising `subagents: "steer"` hosts its subarchitects as
  // named children of this session; every other harness gets the written report.
  const delivery = await architectDelivery(runtime, context);
  const steered = await hostSteered(runtime, context, turn, delivery);

  const result = await architectTurnWithRetry(context, session, steered, turn);
  context.architect = result;
  const collected = await collectArchitectChildren(
    runtime,
    context,
    steered,
    result,
  );
  if (collected?.failure) {
    return boundaryResult(context, "blocked", {
      cause: collected.failure.cause,
      ...(collected.failure.stop ? { stop: collected.failure.stop } : {}),
      outcome: result.outcome,
    });
  }
  context.steeredDone = collected?.delivered ?? new Map();
  return architectInfraBlocked(context, result);
}
