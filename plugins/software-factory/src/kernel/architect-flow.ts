/**
 * The architect consult as a configured step list: one flow per launch
 * reason, selected from `process.architecture.flows`. Flows that name a
 * `parity` rotate by iteration, so two flows sharing a reason alternate.
 * Built-in ids run the kernel's architect, plan-review and PM stages; any
 * other id runs one agent turn with the prompt and alias it names.
 */
import type { SessionRef } from "../harness/types.js";
import { runAgentTurn } from "./agent.js";
import { architectureReason } from "./architect-reason.js";
import {
  ARCHITECT_COMPACT_STEP,
  lastOwnerSession,
  planOwnerSelector,
  resolveResumableSession,
} from "./architect-session.js";
import { runArchitectStage } from "./boundary-architect.js";
import { boundaryPassPlan } from "./boundary-context.js";
import { infraCause } from "./cause.js";
import { skipCodereview } from "./codereview-skip.js";
import { reloadConfigsIfChanged } from "./config-reload.js";
import { boundaryResult } from "./boundary-state.js";
import { writePack } from "./boundary-stage.js";
import type { BoundaryResult, ConsultContext } from "./boundary-types.js";
import {
  reconcileArchitectPlans,
  reviewChangedPlans,
  returnStepFindings,
  runPmStage,
  settleArchitectStage,
} from "./boundary-tail.js";
import { runConsults, runReportPass } from "./boundary-saga.js";
import { assessmentRelPath, contextDataRelPath } from "./context-pack.js";
import {
  compactSession,
  resolveTurn,
  type TurnTarget,
} from "./flow-context.js";
import { repairFields } from "./flow-context-targets.js";
import { resolveRoleAlias } from "./role-alias.js";
import { runBoundaryTurn } from "./integration-lock.js";
import { hasStopFile } from "./launch-bounds.js";
import { formatSteers } from "./mailbox.js";
import { architectStepOutcomeSchema, stepExpectation } from "./outcome.js";
import { ownerOnlyFault, ownerOnlyFaultStop } from "./owner-only-faults.js";
import { runWithOutageRetry } from "./outage-retry.js";
import { recordReviewNotRun } from "./review-not-run.js";
import { packFullSectionsOf } from "./pack-prep.js";
import { loadPriceTable } from "./openrouter.js";
import { pricedUsage, aliasEffortLevels } from "./pricing.js";
import { scriptMeta } from "./record.js";
import { MAIN_ARCHITECT } from "./tasks.js";
import type {
  ArchitectReason,
  ArchitectureFlow,
  ArchitectureFlowStep,
  FlowParity,
  KernelRuntime,
  Outcome,
  PlanReviewFinding,
} from "./types.js";
import {
  DEFAULT_ARCHITECTURE_FLOWS,
  DEFAULT_HIERARCHY_DEPTH,
} from "./types.js";

/** The parity of an iteration; iteration numbers start at 1. */
function iterationParity(iteration: number): FlowParity {
  return iteration % 2 === 0 ? "even" : "odd";
}

/**
 * The flow a reason and iteration select. Among the flows naming the reason, a
 * parity-matching flow wins over one without a parity; a reason no flow names
 * runs the `initial` flow; a config with no flow naming initial runs the
 * shipped default consult.
 */
export function architectureFlowForReason(
  process: KernelRuntime["configs"]["process"],
  reason: ArchitectReason,
  iteration: number,
): ArchitectureFlow {
  const flows = process.architecture.flows ?? [];
  const parity = iterationParity(iteration);
  const matching = flows.filter((flow) => flow.when.includes(reason));
  const selected =
    matching.find((flow) => flow.parity === parity) ??
    matching.find((flow) => flow.parity === undefined) ??
    matching[0] ??
    flows.find((flow) => flow.when.includes("initial")) ??
    DEFAULT_ARCHITECTURE_FLOWS[0]!;
  return selected;
}

/** The flow this consult's own inputs select. */
export function architectureFlowFor(context: ConsultContext): ArchitectureFlow {
  return architectureFlowForReason(
    context.runtime.configs.process,
    architectureReason(context),
    context.iteration,
  );
}

/** One custom step's variables: the same boundary facts the architect reads. */
function customStepVars(context: ConsultContext): Record<string, string> {
  const { runtime } = context;
  return {
    turn: "boundary",
    iteration: String(context.iteration),
    intent_path: runtime.store.pathOf({ area: "goal", rel: "intent.md" }),
    records_dir: runtime.store.pathOf({ area: "records" }),
    plan_path: context.plan.path,
    checkout: runtime.paths.goalCheckout,
    pack_path: runtime.store.pathOf({
      area: "goal",
      rel: context.packRel!,
    }),
    context_data_path: runtime.store.pathOf({
      area: "goal",
      rel: contextDataRelPath(context.iteration),
    }),
    assessment_path: runtime.store.pathOf({
      area: "goal",
      rel: assessmentRelPath(context.iteration),
    }),
    digest_path: context.digestPath ?? "",
    steers_index: formatSteers(context.forArchitect),
    depth: String(
      runtime.configs.process.hierarchy?.depth ?? DEFAULT_HIERARCHY_DEPTH,
    ),
  };
}

/** The blocked result when a custom step dies on infrastructure. */
function customStepInfraBlocked(
  context: ConsultContext,
  step: ArchitectureFlowStep,
  stop: { cause: string; details?: string },
): BoundaryResult {
  return boundaryResult(context, "blocked", {
    cause: `${step.id} turn stopped on infrastructure: ${infraCause(stop)}`,
    stop: { cause: stop.cause, details: stop.details },
  });
}

/** The architect's latest session, when the step continues it. */
async function sharedSession(
  context: ConsultContext,
  step: ArchitectureFlowStep,
): Promise<{
  target: TurnTarget;
  session?: SessionRef;
  priorSessionDropped?: boolean;
}> {
  const { runtime } = context;
  const select = planOwnerSelector(context.flow, MAIN_ARCHITECT);
  const records = step.session ? await runtime.store.listRecords() : [];
  const target = {
    ...resolveTurn(
      runtime,
      step.prompt!,
      resolveRoleAlias(step, runtime.configs.run.aliases)!,
      undefined,
      lastOwnerSession(records, select),
    ),
    ...repairFields(step),
  };
  const resolved = step.session
    ? await resolveResumableSession(
        runtime,
        records,
        select,
        target,
        `the ${step.id} step`,
      )
    : {};
  return {
    target,
    ...(resolved.session ? { session: resolved.session } : {}),
    ...(resolved.dropped !== undefined ? { priorSessionDropped: true } : {}),
  };
}

/** The step's numbered findings, each tagged with the step that raised it. */
function collectStepFindings(
  context: ConsultContext,
  step: ArchitectureFlowStep,
  outcome: Outcome | undefined,
): void {
  if (!context.architect || outcome?.status !== "done" || !outcome.planReview) {
    return;
  }
  const tagged = (findings: readonly PlanReviewFinding[]) =>
    findings.map((finding) => ({ ...finding, source: step.id }));
  const collected = context.stepFindings ?? { technical: [], planNotes: [] };
  collected.technical.push(...tagged(outcome.planReview.technical));
  collected.planNotes.push(...tagged(outcome.planReview.planNotes));
  context.stepFindings = collected;
}

/**
 * Compacts the architect session a flow's sharing steps deferred when the span
 * ends without the last sharing step's settle: the consult blocked after the
 * architect's turn, or the sharing step died before its settle returned. The
 * compacted ref and its priced usage land on an `architect-compact` record the
 * next resume reads, so the next turn's usage excludes the compaction. A
 * session an earlier consult already compacted is left alone.
 */
async function compactDeferredSharedSession(
  context: ConsultContext,
): Promise<void> {
  if (!context.sharedArchitectSession || context.sharedSessionCompacted) return;
  const { runtime } = context;
  const session = lastOwnerSession(
    await runtime.store.listRecords(),
    planOwnerSelector(context.flow, MAIN_ARCHITECT),
  );
  // `compactedFrom` marks a compaction whose proof is still pending.
  if (!session || session.compacted || session.compactedFrom !== undefined)
    return;
  const compacted = await compactSession(runtime, session);
  if (!compacted) return;
  const compactUsage = compacted.usage
    ? pricedUsage(
        compacted.usage,
        compacted.session.model.id,
        await loadPriceTable(runtime.priceSource),
        {
          cachedPrefix: true,
          priceIds: runtime.configs.run.priceIds,
          effortLevels: aliasEffortLevels(runtime.configs.run),
        },
      ).usage
    : undefined;
  await runtime.store.appendRecord(
    scriptMeta(context.iteration, ARCHITECT_COMPACT_STEP),
    {
      ok: true,
      model: compacted.session.model,
      session: compacted.session,
      ...(compactUsage ? { compactUsage } : {}),
    },
  );
}

/**
 * Runs one non-built-in step as an ordinary agent turn. A step sharing the
 * architect's session resumes it; the last such step compacts it, since the
 * architect's own settle deferred that.
 */
async function runCustomStep(
  context: ConsultContext,
  step: ArchitectureFlowStep,
  compactsSharedSession: boolean,
): Promise<BoundaryResult | undefined> {
  const { runtime } = context;
  reloadConfigsIfChanged(runtime);
  const fresh =
    architectureFlowFor(context).steps.find((entry) => entry.id === step.id) ??
    step;
  if (fresh.prompt === "codereview" && (await skipCodereview(context)))
    return undefined;
  const preparesPack = fresh.preparesPack === true;
  const { target, session, priorSessionDropped } = await sharedSession(
    context,
    fresh,
  );
  const result = await runBoundaryTurn(
    runtime,
    { iteration: context.iteration, step: fresh.id },
    () =>
      runWithOutageRetry(runtime, () =>
        runAgentTurn(runtime, {
          target,
          session,
          ...(priorSessionDropped ? { priorSessionDropped: true } : {}),
          ...(compactsSharedSession
            ? {
                settle: async (_record, _outcome, live) => {
                  if (!live) return {};
                  const compacted = await compactSession(runtime, live);
                  context.sharedSessionCompacted = true;
                  if (!compacted) return {};
                  return {
                    session: compacted.session,
                    ...(compacted.usage
                      ? { compactUsage: compacted.usage }
                      : {}),
                  };
                },
              }
            : {}),
          cwd: runtime.paths.goalCheckout,
          meta: {
            iteration: context.iteration,
            step: fresh.id,
            round: 1,
            ...(fresh.prompt ? { prompt: fresh.prompt } : {}),
            architect: MAIN_ARCHITECT,
          },
          vars: customStepVars(context),
          expectation: stepExpectation(fresh),
          outcomeSchema: architectStepOutcomeSchema(fresh),
          ...(preparesPack ? { exampleFields: ["packFullSections"] } : {}),
        }),
      ),
  );
  const stop = result.record.stop;
  const outcome = result.outcome;
  const undelivered =
    (!outcome && stop?.kind !== "cancelled") || outcome?.status === "failed";
  if (undelivered) {
    const fault = ownerOnlyFault(runtime);
    if (fault) {
      return customStepInfraBlocked(context, fresh, ownerOnlyFaultStop(fault));
    }
    const reason =
      stop?.kind === "infra"
        ? infraCause(stop)
        : (outcome?.summary ?? "turn returned no outcome");
    await recordReviewNotRun(runtime, context.iteration, fresh.id, reason);
    return undefined;
  }
  if (stop?.kind === "cancelled" && !outcome) {
    const stopped = earlyFlowResult(context);
    if (stopped) return stopped;
  }
  collectStepFindings(context, fresh, result.outcome);
  if (preparesPack && result.outcome?.status === "done") {
    context.packFullSections = packFullSectionsOf(result.outcome);
    await writePack(context, { prepare: false });
  }
  return undefined;
}

/**
 * Runs the architect's post-turn ownership checks and the pass around it: the
 * bottom-up report pass, the top turn, then the top-down direction pass for the
 * subset the top chose. The goal's last iteration reports upward and takes no
 * direction; the first has nothing to report and runs top-down only.
 */
async function runArchitectAndTail(
  context: ConsultContext,
  steps: readonly ArchitectureFlowStep[],
): Promise<BoundaryResult | undefined> {
  const passPlan = boundaryPassPlan({
    plan: context.plan,
    depth:
      context.runtime.configs.process.hierarchy?.depth ??
      DEFAULT_HIERARCHY_DEPTH,
    tasks: context.tasks,
    state: context.state,
    records: context.records,
  });
  const reported = await runReportPass(context);
  if (reported) return reported;
  if (hasStopFile(context.runtime)) return undefined;
  const architect = await runArchitectStage(context, steps);
  if (architect) return architect;
  const cancelled =
    context.architect?.record.stop?.kind === "cancelled" &&
    !context.architect.outcome;
  if (cancelled) {
    await reconcileArchitectPlans(context);
    const stopped = earlyFlowResult(context);
    if (stopped) return stopped;
    return boundaryResult(context, "blocked", {
      cause: "architect turn was cancelled before an outcome",
    });
  }
  const settled = await settleArchitectStage(context);
  if (settled) return settled;
  const stopped = earlyFlowResult(context);
  if (stopped) return stopped;
  if (!passPlan.direction || hasStopFile(context.runtime)) return undefined;
  return runConsults(context);
}

/** The blocked result when the plan review stops on infrastructure. */
function infraBoundaryResult(context: ConsultContext): BoundaryResult {
  return boundaryResult(context, "blocked", {
    cause: `plan review stopped on infrastructure: ${infraCause(context.infraStop!)}`,
    stop: context.infraStop!,
    ...(context.architect?.outcome
      ? { outcome: context.architect.outcome }
      : {}),
  });
}

/** The result that ends a flow before its next step, if one already did. */
function earlyFlowResult(context: ConsultContext): BoundaryResult | undefined {
  if (context.infraStop) return infraBoundaryResult(context);
  if (!hasStopFile(context.runtime)) return undefined;
  return boundaryResult(context, "continue", {
    stoppedByFile: true,
    ...(context.architect?.outcome
      ? { outcome: context.architect.outcome }
      : {}),
  });
}

/** Runs the PM as the flow's last step, after returning earlier findings. */
async function runFlowPmStep(context: ConsultContext): Promise<BoundaryResult> {
  await returnStepFindings(context);
  if (context.infraStop) return infraBoundaryResult(context);
  return runPmStage(context);
}

/**
 * Runs the selected flow's steps in list order. The PM is the flow's last step,
 * so its result ends the consult; a flow without a PM leaves the iteration
 * continuing on whatever the earlier steps wrote.
 */
async function runFlowSteps(
  context: ConsultContext,
  flow: ArchitectureFlow,
  lastSharing: string | undefined,
): Promise<BoundaryResult> {
  for (const step of flow.steps) {
    const early = earlyFlowResult(context);
    if (early) return early;
    if (step.id === "architect") {
      const result = await runArchitectAndTail(context, flow.steps);
      if (result) return result;
      continue;
    }
    if (step.id === "planreview") {
      await reviewChangedPlans(context);
      continue;
    }
    if (step.id === "pm") {
      return runFlowPmStep(context);
    }
    const result = await runCustomStep(context, step, step.id === lastSharing);
    if (result) return result;
  }
  await returnStepFindings(context);
  const early = earlyFlowResult(context);
  if (early) return early;
  return boundaryResult(context, "continue", {
    ...(context.architect?.outcome
      ? { outcome: context.architect.outcome }
      : {}),
  });
}

/**
 * Runs the selected flow, compacting the architect session a sharing step
 * deferred when the flow leaves the shared-session span without one settle
 * doing it: the consult blocked after the architect's turn, or a sharing step
 * died before its settle returned.
 */
export async function runArchitectureFlow(
  context: ConsultContext,
): Promise<BoundaryResult> {
  reloadConfigsIfChanged(context.runtime);
  const flow = architectureFlowFor(context);
  context.flow = flow;
  const lastSharing = flow.steps.findLast((step) => step.session)?.id;
  context.sharedArchitectSession = lastSharing !== undefined;
  try {
    return await runFlowSteps(context, flow, lastSharing);
  } finally {
    await compactDeferredSharedSession(context);
  }
}
