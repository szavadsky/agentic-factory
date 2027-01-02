/** The architect turn, its de-novo retry and the infrastructure boundary check. */
import type { SessionRef } from "../harness/types.js";
import type { StepCheck } from "./acceptance/types.js";
import { agentSession, compactForReuse } from "./agent-session.js";
import { runAgentTurn } from "./agent.js";
import {
  ARCHITECT_BRIEF_PROMPT,
  consultAsk,
  pendingCall,
} from "./architect-call.js";
import { architectureReason } from "./architect-reason.js";
import {
  ownerCanReuse,
  planOwnerSelector,
  snapshotPlan,
} from "./architect-session.js";
import { taskSnapshot } from "./boundary-context.js";
import { infraCause } from "./cause.js";
import { boundaryResult } from "./boundary-state.js";
import type { ConsultContext } from "./boundary-types.js";
import { boundaryTarget } from "./flow-context.js";
import { runBoundaryTurn } from "./integration-lock.js";
import { hasStopFile } from "./launch-bounds.js";
import { formatSteers } from "./mailbox.js";
import { architectureTurnOutcomeSchema, KERNEL_TURN_STEPS } from "./outcome.js";
import { openRegisterTasks } from "./derive.js";
import { snapshotPlans } from "./pm.js";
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
  const reason = architectureReason(context);
  return runBoundaryTurn(
    context.runtime,
    { iteration: context.iteration, step: "architect" },
    () =>
      runAgentTurn(context.runtime, {
        // Resolved per attempt: a quota death exhausts the alias; a resumed
        // session still keeps the harness that owns it.
        target: {
          ...boundaryTarget(context.runtime, "architect", undefined, session),
          ...(reason === "consult" ? { prompt: ARCHITECT_BRIEF_PROMPT } : {}),
        },
        cwd: context.runtime.paths.goalCheckout,
        meta: {
          iteration: context.iteration,
          step: "architect",
          round: 1,
          architect: MAIN_ARCHITECT,
          launchReason: reason,
          // A brief consult settles what the tech lead left to him; the rest of the
          // pack's concerns stay open.
          shownConcerns:
            reason === "consult"
              ? (pendingCall(context.records)?.concerns ?? []).map(
                  ({ id }) => id,
                )
              : [...(context.packShownConcerns ?? [])],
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
          consult_ask: consultAsk(
            context.records,
            context.tasks,
            context.state,
          ),
        },
        expectation: KERNEL_TURN_STEPS.architect,
        outcomeSchema: architectureTurnOutcomeSchema(
          context.runtime.configs.process,
          "architect",
          steps.find((step) => step.id === "architect"),
        ),
        checks: [
          {
            kind: "architect-delivery",
            checkout: context.runtime.paths.goalCheckout,
            depth:
              context.runtime.configs.process.hierarchy?.depth ??
              DEFAULT_HIERARCHY_DEPTH,
            tasks: openRegisterTasks(context.tasks, context.state.tasks),
          },
          ...(context.packRel
            ? ([
                {
                  kind: "review-answers",
                  packPath: context.runtime.store.pathOf({
                    area: "goal",
                    rel: context.packRel,
                  }),
                  steps,
                },
              ] satisfies StepCheck[])
            : []),
        ],
        session,
        ...(priorSessionDropped ? { priorSessionDropped: true } : {}),
        settle: (record, outcome, live) =>
          outcome?.decision === "continue" &&
          !context.sharedArchitectSession &&
          ownerCanReuse(
            context.runtime,
            {
              step: "architect",
              iteration: context.iteration,
              reason: record.launchReason,
            },
            context.flow,
          )
            ? compactForReuse(context.runtime)(record, outcome, live)
            : Promise.resolve({}),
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
 * Runs the top architect turn with one de-novo retry after an infra death;
 * a second infra death ends the launch as infra, never blocked-by-user.
 */
export async function runArchitectStage(
  context: ConsultContext,
  steps: readonly ArchitectureFlowStep[],
): Promise<ReturnType<typeof boundaryResult> | undefined> {
  const { runtime } = context;
  const { session, priorSessionDropped } = await agentSession(
    runtime,
    {
      step: "architect",
      iteration: context.iteration,
      reason: architectureReason(context),
    },
    context.records,
    (prior) => boundaryTarget(runtime, "architect", undefined, prior),
    planOwnerSelector(context.flow, MAIN_ARCHITECT),
  );
  context.tasksBefore = await taskSnapshot(runtime.store);
  context.plansBefore = await snapshotPlans(
    runtime,
    runtime.store.plans.filesOnDisk(),
  );
  context.planBefore = snapshotPlan(context.plan.path);
  const turn = architectTurnKind(context.records, context.opts.relaunch);
  const result = await architectTurnWithRetry(
    context,
    steps,
    session,
    turn,
    priorSessionDropped === true,
  );
  context.architect = result;
  return architectInfraBlocked(context, result);
}
