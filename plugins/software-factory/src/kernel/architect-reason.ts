/**
 * Why a boundary consult ran, read from this launch's own inputs. The flow
 * selector and the architect record's trigger stamp share it: one reason per
 * consult, stamped on the record, counted by status and the summary.
 */
import { activeEpics, pendingCall } from "./architect-call.js";
import type { ConsultContext } from "./boundary-types.js";
import { deriveConcerns, isConcernDismissed } from "./concern-dispositions.js";
import type { ArchitectReason } from "./types.js";

/** Open, non-dismissed concerns the previous iteration recorded. */
function previousConcerns(context: ConsultContext): boolean {
  const dispositions = deriveConcerns(context.records, {
    tasks: context.tasks,
    flows: context.runtime.configs.process.flows,
  }).dispositions;
  return context.records.some(
    (record) =>
      record.iteration === context.iteration - 1 &&
      record.endedAt !== undefined &&
      (record.outcome?.concerns ?? []).some(
        (concern) =>
          concern.open !== false &&
          !isConcernDismissed(dispositions, record, concern),
      ),
  );
}

/** Why this consult ran, read from this launch's own inputs. */
export function architectureReason(context: ConsultContext): ArchitectReason {
  if (context.opts.launchReason) return context.opts.launchReason;
  if (context.forArchitect.length > 0) return "steer";
  const call = pendingCall(context.records, activeEpics(context.state));
  if (call?.mode === "brief") return "consult";
  if (context.opts.relaunch) return "relaunch";
  if (call?.mode === "full" || previousConcerns(context)) return "concerns";
  // Iteration 0 is the pre-flight baseline, not a previous iteration: a goal's
  // first consult is initial even though that record already exists.
  const priorIteration = context.records.some(
    (record) =>
      record.iteration > 0 &&
      record.iteration < context.iteration &&
      record.endedAt !== undefined,
  );
  return priorIteration ? "iteration-done" : "initial";
}
