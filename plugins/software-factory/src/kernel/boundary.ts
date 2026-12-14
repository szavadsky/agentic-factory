/**
 * One architect consult: the plan checker, digest, steer partition, pack, the
 * architect turn, its ownership/steer/decision checks, the epic consults, the
 * plan review and the PM turn. The phases live in `boundary-stage.ts`,
 * `boundary-architect.ts` and `boundary-tail.ts`; this module is the ordered
 * composition and the public result/option types.
 */
export type { BoundaryOptions, BoundaryResult } from "./boundary-types.js";

import { architectureFlowFor, runArchitectureFlow } from "./architect-flow.js";
import { runChecker } from "./boundary-checker.js";
import {
  partitionSteers,
  prepareBoundary,
  refreshAfterChecker,
  routeUnroutedSteers,
  writeDigest,
  writePack,
} from "./boundary-stage.js";
import { boundaryResult } from "./boundary-state.js";
import type { BoundaryOptions, BoundaryResult } from "./boundary-types.js";
import { infraCause } from "./cause.js";
import { hasStopFile } from "./launch-bounds.js";
import type { KernelRuntime } from "./types.js";

/**
 * Called at every iteration start, never mid-iteration. A boundary with open
 * work runs the plan checker first and returns `continue` when its follow-ups
 * resume dispatch, so a consult is not unconditional.
 */
export async function runBoundary(
  runtime: KernelRuntime,
  opts: BoundaryOptions,
): Promise<BoundaryResult> {
  const context = await prepareBoundary(runtime, opts);
  const stopResult = () =>
    boundaryResult(context, "continue", { stoppedByFile: true });
  const infraResult = () =>
    boundaryResult(context, "blocked", {
      cause: `orchestration step stopped on infrastructure: ${infraCause(context.infraStop!)}`,
      stop: context.infraStop,
    });
  if (hasStopFile(runtime)) return stopResult();
  const checked = opts.cicdArchitect ? undefined : await runChecker(context);
  if (checked) return checked;
  if (hasStopFile(runtime)) return stopResult();
  await refreshAfterChecker(context);
  await writeDigest(context);
  if (hasStopFile(runtime)) return stopResult();
  await routeUnroutedSteers(context);
  if (hasStopFile(runtime)) return stopResult();
  await partitionSteers(context);
  if (context.infraStop) return infraResult();
  // Emergency gate (operator directive, 2026-12-13): skip the expensive
  // consult while ready work exists with more pending behind it (plan not
  // exhausted); consult runs when the plan wave drains to ready-only or
  // nothing dispatchable. Explicit CI/CD architect launches, drained
  // (architect-blocked) epics, architect-bound steers and an open CI/CD
  // concern still consult.
  const readyAndPending =
    Object.values(context.state.tasks).some((t) => t.status === "ready") &&
    Object.values(context.state.tasks).some((t) => t.status === "pending");
  if (
    !opts.cicdArchitect &&
    !(opts.drainedEpics?.length ?? 0) &&
    context.forArchitect.length === 0 &&
    context.forEpicArchitect.size === 0 &&
    context.state.cicdConcern === undefined &&
    readyAndPending
  )
    return boundaryResult(context, "continue", {
      cause:
        "ready work exists and no steer awaits the architect; consult skipped, dispatch resumes",
    });
  const flow = architectureFlowFor(context);
  // The flow's preparer step renders the pack after its turn.
  await writePack(context, {
    prepare: !flow.steps.some((step) => step.preparesPack),
  });
  if (context.infraStop) return infraResult();
  if (hasStopFile(runtime)) return stopResult();
  return runArchitectureFlow(context);
}
