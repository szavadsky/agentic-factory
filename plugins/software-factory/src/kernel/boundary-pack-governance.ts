/**
 * The goal-wide policy and evidence sections the pack templates render:
 * setup and gates, the CI/CD orphan-pack wiring, forwarded concerns and
 * debts, open records, and the plan review. Split from `boundary-stage.ts`
 * so that file stays under the file-size gate.
 */
import { recordedBaseGates } from "./baseline.js";
import { openRecords } from "./boundary-context.js";
import type { ConsultContext } from "./boundary-types.js";
import { cicdSkipsForArchitect } from "./cicd-repair.js";
import {
  type ContextPackInput,
  funnelSections,
  goalDebtRecords,
  outsideChanges,
  type PlanReviewPack,
  upscopeEscalation,
} from "./context-pack.js";
import { packGates } from "./infra.js";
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
  | "cicdOrphanedSkips"
  | "testRuntimes"
  | "forwarded"
  | "handled"
  | "debts"
  | "outsideChanges"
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
  return {
    setup: runtime.configs.repo.setup,
    gates: packGates(
      runtime.store.goalDir,
      runtime.configs.repo.gates,
      context.records,
    ),
    baseGates: recordedBaseGates(context.records),
    cicdConcern: context.state.cicdConcern,
    ...(orphans.length > 0 ? { cicdOrphanedSkips: orphans } : {}),
    ...(testRuntimes ? { testRuntimes } : {}),
    ...funnelSections({
      concernRecords: context.records,
      debtRecords: goalDebtRecords(
        context.records,
        context.tasks,
        context.state.epics,
      ),
      tasks: context.tasks,
      scope: { audience: { kind: "goal" }, holds },
      planText,
    }),
    outsideChanges: outsideChanges(context.records),
    runConfigPath: context.opts.runConfigPath,
    escalation: context.opts.upscope ? upscopeEscalation(context) : undefined,
    openRecords: await openRecords(runtime.store),
    ...packPlanChecks(context.records, context.opts.drainedEpics),
    planReview: await planReviewWithKernel(context),
  };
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
  };
}
