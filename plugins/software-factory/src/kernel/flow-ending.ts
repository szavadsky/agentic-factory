/** Settlement of non-`integrate` task endings (`no-commit` and `do-not-integrate`). */

import { appendEndingConcern, appendFinish, appendPark } from "./record.js";
import type { TaskMeta } from "./flow-types.js";
import {
  endingCause,
  endingConcern,
  isAlreadyDoneEnding,
} from "./task-ending.js";
import type {
  KernelRuntime,
  ParkEvidence,
  StepRecord,
  TaskFile,
  TaskState,
} from "./types.js";
import { reclaimTaskTree, taskBranchNameIfKnown } from "./worktree.js";

/**
 * Ends the flow immediately for `no-commit` or `do-not-integrate`:
 * - `already-done` closes the task as finished (starts dependents, no concern).
 * - `blocked`, `moot`, and `do-not-integrate` raise a concern and park so only
 *   dependents wait until decided, keeping the branch.
 */
export async function settleStoppingEnding(
  runtime: KernelRuntime,
  task: TaskFile,
  state: TaskState,
  meta: TaskMeta,
  record: StepRecord,
  ending: Exclude<
    NonNullable<StepRecord["outcome"]>["ending"],
    { ending: "integrate" } | undefined
  >,
  parkEvidence: ParkEvidence,
): Promise<void> {
  const cause = endingCause(ending);
  const head = record.commit ?? state.commit;
  if (isAlreadyDoneEnding(ending)) {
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
  const concern = endingConcern(task.slug, ending, evidence);
  if (concern !== undefined) {
    await appendEndingConcern(runtime.store, meta, concern);
  }
  await appendPark(runtime.store, meta, cause, parkEvidence);
}
