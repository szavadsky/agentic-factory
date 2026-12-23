/**
 * One PM rung's acceptance: the ladder runs it after the turn, and
 * `factory validate` runs it on a scratch copy of the goal.
 */

import type { StepEnv } from "../acceptance/types.js";
import type { Outcome } from "../types.js";
import { deriveRungFindings } from "./derive-write.js";
import { pmHistory } from "./history.js";
import { introducedFindings } from "./reconcile.js";
import { validatePlanCheckTurn } from "./routes/plan-check-validate.js";
import { validateStallTurn } from "./routes/stall-validate.js";
import { validateSteerTurn } from "./routes/steer-validate.js";
import type {
  PmCheck,
  PmHistory,
  PmTurnVerdict,
  StallCheck,
} from "./turn-check-types.js";
import type { StallTurnValidation } from "./types.js";

async function rungFindings(
  env: StepEnv,
  check: PmCheck,
  outcome: Outcome | undefined,
  stored: PmHistory | undefined,
): Promise<Omit<PmTurnVerdict, "introduced">> {
  const history = async () =>
    stored ?? pmHistory(await env.store.listRecords(), check);
  switch (check.mode) {
    case "derive":
      return {
        findings: await deriveRungFindings(env, check, check, check.round),
      };
    case "stall": {
      const stall = await validateStallTurn(
        env,
        check,
        check.plansBefore,
        check.taskSnapshot,
        outcome,
        check.concerns,
        check.debts,
        await history(),
      );
      return { findings: stall.findings, stall };
    }
    case "plan-check":
      return {
        findings: await validatePlanCheckTurn(
          env,
          check,
          check.plansBefore,
          check.taskSnapshot,
          outcome,
          await history(),
        ),
      };
    case "steer":
      // A turn that routes nothing is rolled back, not judged.
      if (outcome?.steerRoutes === undefined) return { findings: [] };
      return {
        findings: await validateSteerTurn(
          env,
          check,
          check.plansBefore,
          check.taskSnapshot,
          outcome,
        ),
      };
  }
}

/** `history` comes from the live records unless the caller holds a copy. */
export function validatePmTurn(
  env: StepEnv,
  check: StallCheck,
  outcome: Outcome | undefined,
  history?: PmHistory,
): Promise<PmTurnVerdict & { stall: StallTurnValidation }>;
export function validatePmTurn(
  env: StepEnv,
  check: PmCheck,
  outcome: Outcome | undefined,
  history?: PmHistory,
): Promise<PmTurnVerdict>;
export async function validatePmTurn(
  env: StepEnv,
  check: PmCheck,
  outcome: Outcome | undefined,
  history?: PmHistory,
): Promise<PmTurnVerdict> {
  const verdict = await rungFindings(env, check, outcome, history);
  return {
    ...verdict,
    introduced: introducedFindings(verdict.findings, check.baselineKeys),
  };
}
