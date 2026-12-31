/**
 * The goal-wide policy and evidence sections the pack templates render:
 * setup and gates, the CI/CD orphan-pack wiring, forwarded concerns and
 * debts, open records, and the plan review. Split from `boundary-stage.ts`
 * so that file stays under the file-size gate.
 */
import { recordedBaseGates, withUnrunGates } from "./baseline.js";
import { openRecords } from "./boundary-context.js";
import type { ConsultContext } from "./boundary-types.js";
import { cicdSkipsForArchitect } from "./cicd-repair.js";
import { lastShownSeqs } from "./concern-architect-turn.js";
import {
  type ContextPackInput,
  funnelSections,
  goalDebtRecords,
  type PlanReviewPack,
  upscopeEscalation,
} from "./context-pack.js";
import type { ForwardedConcern } from "./context-pack/types.js";
import { gateConfigPointer, packGates, resolveGates } from "./infra.js";
import type { Hold } from "./mailbox.js";
import { packPlanChecks } from "./pack-plan-checks.js";
import { latestPlanReview } from "./plan-review-latest.js";
import { planBulletEditFindings } from "./pm.js";
import { testRuntimeComparison } from "./test-runtimes.js";

type PackGovernance = Pick<
  ContextPackInput,
  | "setup"
  | "gates"
  | "baseGates"
  | "cicdConcern"
  | "cicdCoalesced"
  | "cicdOrphanedSkips"
  | "testRuntimes"
  | "forwarded"
  | "repoConfigPath"
  | "debts"
  | "openRecords"
  | "planReview"
  | "runConfigPath"
  | "escalation"
> &
  ReturnType<typeof packPlanChecks>;

/** The goal-wide policy and evidence sections the pack templates render. */
export async function packGovernance(
  context: ConsultContext,
  planText: string,
  holds: readonly Hold[],
): Promise<PackGovernance> {
  const { runtime } = context;
  const testRuntimes = testRuntimeComparison(context.records);
  const orphans = cicdSkipsForArchitect(runtime.store.goalDir, context.state);
  const gates = packGates(
    runtime.store.goalDir,
    runtime.configs.repo.gates,
    context.records,
  );
  return {
    setup: runtime.configs.repo.setup,
    gates,
    baseGates: withUnrunGates(
      recordedBaseGates(context.records),
      context.records,
      resolveGates(runtime.store.goalDir, runtime.configs.repo.gates),
    ),
    cicdConcern: context.state.cicdConcern,
    ...(context.state.cicdCoalesced && context.state.cicdCoalesced.length > 0
      ? { cicdCoalesced: context.state.cicdCoalesced }
      : {}),
    ...(orphans.length > 0 ? { cicdOrphanedSkips: orphans } : {}),
    ...(testRuntimes ? { testRuntimes } : {}),
    ...turnBudgetFunnel(context, holds, planText),
    runConfigPath: context.opts.runConfigPath,
    repoConfigPath: gateConfigPointer(runtime, gates),
    escalation: upscopeEscalation(context),
    openRecords: await openRecords(runtime.store),
    ...packPlanChecks(context.records, context.opts.drainedEpics),
    planReview: await planReviewWithKernel(context),
  };
}

/**
 * The funnel's forwarded set plus the FI-107 turn-budget signal: an
 * over-envelope re-plan turn reaches the architect as a forwarded concern.
 * The measurement lives in the archive report; the pack only routes the
 * reject.
 */
function turnBudgetFunnel(
  context: ConsultContext,
  holds: readonly Hold[],
  planText: string,
): Pick<ContextPackInput, "forwarded" | "debts"> {
  const funnel = funnelSections({
    concernRecords: context.records,
    debtRecords: goalDebtRecords(
      context.records,
      context.tasks,
      context.state.epics,
    ),
    tasks: context.tasks,
    scope: { audience: { kind: "goal" }, holds },
    planText,
  });
  return {
    ...funnel,
    forwarded: [...funnel.forwarded, ...turnBudgetConcerns(context)],
  };
}

const TURN_BUDGET_ID = "archive-turn-budget";
/** One architect concern when the re-plan turn read over the 24.2M baseline. The reading is brought once: a pack built after the measured turn ran already showed it. */
function turnBudgetConcerns(context: ConsultContext): ForwardedConcern[] {
  const budget = context.archiveReport?.turnBudget;
  if (
    budget?.status !== "reject" ||
    budget.cachedInputTokens === null ||
    budget.iteration === null ||
    budget.seq === null
  ) {
    return [];
  }
  const shownSeq = lastShownSeqs(context.records, { kind: "goal" }).get(
    TURN_BUDGET_ID,
  );
  if (shownSeq !== undefined && shownSeq > budget.seq) return [];
  const packBytes = context.archiveReport?.packBytes ?? null;
  return [
    {
      id: TURN_BUDGET_ID,
      source: "goal archive",
      kind: "risk",
      text: `turn budget over envelope: the iteration ${budget.iteration} architect re-plan turn read ${budget.cachedInputTokens} cached input tokens, over the 24.2M baseline; the archive has not shrunk the re-plan turn's context`,
      evidence: `archive/report-${context.iteration}.json${packBytes === null ? "" : ` (pack ${packBytes} bytes)`}`,
    },
  ];
}

/**
 * The latest reviewer findings plus the kernel's open-bullet edits. A plan
 * return answers the reviewer findings; an edit no reviewer raised still has
 * to reach the architect, and a config without a return turn reads it here.
 */
async function planReviewWithKernel(
  context: ConsultContext,
): Promise<PlanReviewPack | undefined> {
  const review = latestPlanReview(context.records);
  const kernel = await planBulletEditFindings(
    context.runtime,
    context.tasks,
    context.state,
  );
  if (!review && kernel.length === 0) return undefined;
  return {
    iteration: review?.iteration ?? context.iteration,
    reviewers: review?.reviewers ?? [],
    technical: [...(review?.technical ?? []), ...kernel],
    planNotes: review?.planNotes ?? [],
    ...(review?.notRun ? { notRun: review.notRun } : {}),
  };
}
