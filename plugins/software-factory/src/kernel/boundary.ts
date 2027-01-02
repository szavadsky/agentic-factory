/**
 * One architect consult: the tech lead, digest, steer partition, pack, the
 * architect turn, its ownership/steer/decision checks, the epic consults, the
 * plan review and the PM turn. The phases live in `boundary-stage.ts`,
 * `boundary-architect.ts` and `boundary-tail.ts`; this module is the ordered
 * composition and the public result/option types.
 */
export type { BoundaryOptions, BoundaryResult } from "./boundary-types.js";

import { architectureFlowFor, runArchitectureFlow } from "./architect-flow.js";
import { runBoundaryPlanCheck } from "./boundary-plan-check.js";
import { boundaryGate } from "./boundary-gate.js";
import {
  partitionSteers,
  prepareBoundary,
  refreshAfterPlanCheck,
  routeUnroutedSteers,
  writeDigest,
  writePack,
} from "./boundary-stage.js";
import { boundaryResult } from "./boundary-state.js";
import type { BoundaryOptions, BoundaryResult } from "./boundary-types.js";
import { infraCause } from "./cause.js";
import { applyPendingExecutionReview } from "./execution-review-apply.js";
import { hasStopFile } from "./launch-bounds.js";
import type { KernelRuntime } from "./types.js";

/**
 * Called at every iteration start, never mid-iteration. A boundary with open
 * work runs the tech lead first; its result or the gate below lets the
 * iteration resume dispatch without an architect consult, so a consult is not
 * unconditional.
 */
export async function runBoundary(
  runtime: KernelRuntime,
  opts: BoundaryOptions,
): Promise<BoundaryResult> {
  await applyPendingExecutionReview(runtime);
  const context = await prepareBoundary(runtime, opts);
  const stopResult = () =>
    boundaryResult(context, "continue", { stoppedByFile: true });
  const infraResult = (stop: NonNullable<typeof context.infraStop>) =>
    boundaryResult(context, "blocked", {
      cause: `orchestration step stopped on infrastructure: ${infraCause(stop)}`,
      stop,
    });
  if (hasStopFile(runtime)) return stopResult();
  const planCheck = await runBoundaryPlanCheck(context);
  if (planCheck?.result) return planCheck.result;
  if (hasStopFile(runtime)) return stopResult();
  await refreshAfterPlanCheck(context);
  await writeDigest(context);
  if (hasStopFile(runtime)) return stopResult();
  await routeUnroutedSteers(context);
  if (hasStopFile(runtime)) return stopResult();
  await partitionSteers(context);
  if (context.infraStop) return infraResult(context.infraStop);
  const gate = await boundaryGate(context, {
    techLeadRouted: planCheck?.consult ?? false,
  });
  if (!gate.consult)
    return boundaryResult(context, "continue", { cause: gate.cause });
  const flow = architectureFlowFor(context);
  // The flow's preparer step renders the pack after its turn.
  await writePack(context, {
    prepare: !flow.steps.some((step) => step.preparesPack),
  });
  if (context.infraStop) return infraResult(context.infraStop);
  if (hasStopFile(runtime)) return stopResult();
  return runArchitectureFlow(context);
}
