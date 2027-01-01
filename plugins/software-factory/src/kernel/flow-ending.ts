/** Settlement of task-ending decisions: finish or park with concern and cause. */

import type { TaskMeta } from "./flow-types.js";
import {
  type Decision,
  decisionCause,
  type OutputKind,
} from "./output-kind.js";
import { appendEndingConcern, appendFinish, appendPark } from "./record.js";
import type {
  KernelRuntime,
  ParkEvidence,
  StepRecord,
  TaskFile,
  TaskState,
} from "./types.js";
import { reclaimTaskTree, taskBranchNameIfKnown } from "./worktree.js";

/**
 * Ends the flow immediately for an end decision:
 * - `already-done` closes the task as finished (starts dependents, no concern).
 * - `blocked`, `moot`, `do-not-integrate` and legacy failed statuses raise a
 *   concern when the ending carries one and park so only dependents wait.
 */
export async function settleStoppingEnding(
  runtime: KernelRuntime,
  task: TaskFile,
  state: TaskState,
  meta: TaskMeta,
  record: StepRecord,
  kind: OutputKind,
  decision: Extract<Decision, { kind: "end" }>,
  outcome: StepRecord["outcome"],
  parkEvidence: ParkEvidence,
): Promise<void> {
  const cause = decisionCause(kind, outcome, decision);
  const head = record.commit ?? state.commit;
  if (decision.why === "already-done") {
    await appendFinish(
      runtime.store,
      runtime.repoPaths.map((p) => p.goalCheckout),
      { ...meta, cause },
      task,
      head,
    );
    await reclaimTaskTree(runtime, task.slug);
    return;
  }
  const evidence = [
    `seam ${task.slug}`,
    ...(task.nogit
      ? []
      : [`branch ${taskBranchNameIfKnown(runtime, task.slug) ?? "none"}`]),
    ...(head ? [`head ${head}`] : []),
  ].join("; ");
  const concern = kind.endConcern(task.slug, outcome, evidence);
  if (concern !== undefined) {
    await appendEndingConcern(runtime.store, meta, concern);
  }
  await appendPark(runtime.store, meta, cause, parkEvidence);
}
