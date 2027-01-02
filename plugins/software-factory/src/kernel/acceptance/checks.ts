/** The hard acceptance of a delivered outcome, beyond its schema. */

import { missingPlanFinding } from "../architect-session.js";
import {
  architectDeliveryFindings,
  epicDeliveryFindings,
} from "../delivery-status.js";
import { executionReviewFindings } from "../execution-review-validation.js";
import { frontTypeFindings } from "../front-type.js";
import { infraIncidentFindings } from "../infra-incident-evidence.js";
import { intentFindings } from "../intent-findings.js";
import { validateExpectation } from "../outcome-expectation.js";
import { outcomeSchema, qaOutcomeSchema } from "../outcome-schemas.js";
import {
  legacyOutputKindName,
  type OutputKind,
  outputKindForName,
} from "../output-kind.js";
import type { OutputKindName } from "../output-kind-types.js";
import { validatePlanCheck } from "../plan-check-outcome.js";
import {
  validatePlanReturnDelivery,
  validatePlanReviewDelivery,
} from "../plan-review-interface.js";
import { reviewAnswerFindings } from "../review-coverage.js";
import { concernDismissalFindings } from "../simple-upscope.js";
import type { Outcome } from "../types.js";
import type { PlanEdit, StepCheck, StepEnv, TurnContract } from "./types.js";

async function stepFindings(
  env: StepEnv,
  check: StepCheck,
  outcome: Outcome,
): Promise<string[]> {
  switch (check.kind) {
    case "architect-delivery":
      return architectDeliveryFindings(env.store, outcome, check);
    case "review-answers":
      return reviewAnswerFindings({
        packPath: check.packPath,
        goalDir: env.store.pathOf({ area: "goal" }),
        steps: check.steps,
        outcome,
      });
    case "epic-delivery":
      return epicDeliveryFindings(env.store, check.epic, outcome);
    case "plan-check":
      return validatePlanCheck(
        check.plans,
        outcome,
        check.concernIds,
        check.takenSlugs,
        check.followUpReviewSlugs,
      );
    case "plan-review":
      return validatePlanReviewDelivery(outcome);
    case "plan-return":
      return validatePlanReturnDelivery(check.findings, outcome);
    case "front-types":
      return frontTypeFindings(env);
    case "intent":
      return intentFindings(env, check.turn, outcome);
    case "infra-incident":
      return infraIncidentFindings(env.paths.goalDir, outcome);
    case "concern-dismissals":
      return concernDismissalFindings(outcome, check.concernIds);
    case "execution-review":
      return executionReviewFindings(env, check, outcome);
  }
}

/** Legacy facts may name review/qa without a schema; use the loose schema they parsed with. */
function legacyKindFor(output: OutputKindName): OutputKind {
  if (output === "qa") return outputKindForName("qa", qaOutcomeSchema);
  if (output === "review") return outputKindForName("review", outcomeSchema);
  return outputKindForName(output);
}

/** The expectation's findings, then each step check's, in repair-ask order. */
export async function acceptanceFindings(
  env: StepEnv,
  turn: TurnContract & {
    checks: readonly StepCheck[];
    debtIds?: ReadonlySet<string>;
    /** The turn's task slug; absent on a turn that works no task. */
    slug?: string;
  },
  outcome: Outcome,
  kind?: OutputKind,
): Promise<string[]> {
  const output = turn.output ?? legacyOutputKindName(turn.expectation);
  const resolvedKind =
    kind ?? (output !== undefined ? legacyKindFor(output) : undefined);
  const findings =
    resolvedKind !== undefined
      ? resolvedKind.check(outcome, {
          lastCall: turn.lastCall,
          taskKind: turn.taskKind,
          knownDebts: turn.debtIds,
        })
      : validateExpectation(outcome, turn.expectation ?? "any", {
          taskStep: Boolean(turn.slug),
          knownDebts: turn.debtIds,
        });
  for (const check of turn.checks) {
    findings.push(...(await stepFindings(env, check, outcome)));
  }
  return findings;
}

/** The finding of a continue that left its plan unedited. */
export function planEditFindings(
  edit: PlanEdit | undefined,
  outcome: Outcome,
): string[] {
  if (!edit) return [];
  const finding = missingPlanFinding(
    edit.path,
    outcome.decision,
    edit.before,
    edit.who,
  );
  return finding ? [finding] : [];
}
