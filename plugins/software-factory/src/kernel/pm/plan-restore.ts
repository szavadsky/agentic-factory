/** Undoing plan writes a PM turn may not make. */

import type { StepEnv } from "../acceptance/types.js";
import { pmRuleFinding } from "./rules.js";
import type { PlanSnapshot } from "./types.js";

/** Restores every plan the turn edited or created and names what it restored. */
export async function planRestoreFindings(
  runtime: StepEnv,
  plansBefore: readonly PlanSnapshot[],
): Promise<string[]> {
  const findings: string[] = [];
  for (const before of plansBefore) {
    const textNow = await runtime.store.plans.read(before.plan.scope);
    if (!before.exists) {
      if (textNow !== null) {
        await runtime.store.plans.remove(before.plan.scope);
        findings.push(
          pmRuleFinding(
            "plan-read-only",
            `${before.plan.rel} was created during the PM turn; removed: only the architect edits the plan`,
          ),
        );
      }
    } else if (textNow !== before.text) {
      await runtime.store.plans.write(before.plan.scope, before.text);
      findings.push(
        pmRuleFinding(
          "plan-read-only",
          `${before.plan.rel} changed during the PM turn; restored: only the architect edits the plan`,
        ),
      );
    }
  }
  return findings;
}
