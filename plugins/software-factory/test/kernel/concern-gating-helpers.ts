import path from "node:path";
import { recordedConcernId } from "../../src/core/concerns.js";
import { holdsDir } from "../../src/kernel/mailbox.js";
import { PLAN_CHECK_STEP } from "../../src/kernel/plan-check.js";
import { scriptMeta } from "../../src/kernel/record.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { outcome } from "./test-env.js";

export const RISK_TEXT =
  "the whole build cannot run until the loader stub is fixed";
export const OTHER_TEXT = "the retry helper has a local rough edge";
export const RISK_ID = recordedConcernId({ kind: "risk", text: RISK_TEXT });
export const OTHER_ID = recordedConcernId({ kind: "risk", text: OTHER_TEXT });

export function holdPath(runtime: KernelRuntime, id: string): string {
  return path.join(holdsDir(runtime.store), `${id}.yaml`);
}

export async function resolveConcern(
  runtime: KernelRuntime,
  iteration: number,
  id: string,
): Promise<void> {
  await runtime.store.appendRecord(scriptMeta(iteration, PLAN_CHECK_STEP), {
    ok: true,
    outcome: outcome({
      summary: "resolved concern",
      planCheck: {
        verdict: "progress",
        evidence: [],
        followUps: [],
        concerns: [{ id, action: "resolve", reason: "fixed in the tree" }],
      },
    }),
  });
}
