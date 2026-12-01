/**
 * The range base an acceptance turn judges: its own delta, moved to the merge
 * base of the task head and the goal head so a sync that merged a moved goal
 * head keeps that merge's sibling files out.
 */

import { deltaBase, diffBase } from "./diff-base.js";
import { priorStepCommit } from "./flow-context.js";
import type { StepRun } from "./flow-state.js";

/** A resumed acceptance judges the delta since its own last turn; a first one judges the task's own range. */
export async function acceptanceBase(
  run: StepRun,
  base: string,
  head: string,
): Promise<string> {
  const delta = run.session
    ? priorStepCommit(
        run.records,
        run.task.slug,
        run.step.id,
        run.task.revision,
      )
    : undefined;
  return delta
    ? deltaBase(run.ensured.path, delta, head)
    : diffBase(run.ensured.path, base, head);
}
