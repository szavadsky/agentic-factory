/** Background execution-review trigger and fence beside dispatch admission. */

import { errorMessage } from "../core/text.js";
import { infraCause } from "./cause.js";
import { concernPollBlocked } from "./dispatch-concerns.js";
import type {
  ActiveHolds,
  DispatchState,
  ExecutionReviewHandle,
} from "./dispatch-types.js";
import {
  executionReviewDue,
  executionReviewFence,
  type ExecutionReviewDueInput,
} from "./execution-review-due.js";
import { runExecutionReview } from "./execution-review-turn.js";
import { waitingFollowUpSlugs } from "./follow-up-review.js";
import { runBoundaryTurn } from "./integration-lock.js";
import { TECH_LEAD_STEP } from "./steps.js";
import type { State, StepRecord, TaskFile } from "./types.js";

/**
 * Attaches the current waiting follow-up slugs onto the pass's hold set, plus
 * any slugs owned by an in-flight review so an outage leg cannot release them
 * before the retry leg settles.
 */
export function attachFollowUpHolds(
  hold: ActiveHolds,
  tasks: readonly TaskFile[],
  records: readonly StepRecord[],
  snapshot: Pick<State, "tasks">,
  inFlightSlugs: readonly string[] = [],
): ReadonlySet<string> {
  const followUps = waitingFollowUpSlugs(tasks, records, snapshot);
  for (const slug of inFlightSlugs) followUps.add(slug);
  hold.followUps = followUps;
  return followUps;
}

/** Clears and returns a settled background execution review, if one finished. */
export function takeSettledExecutionReview(
  state: DispatchState,
): ExecutionReviewHandle | undefined {
  const handle = state.executionReview;
  if (!handle?.settled) return undefined;
  state.executionReview = undefined;
  return handle;
}

/** Waits for an in-flight execution review at wave end so its result re-derives. */
export async function awaitExecutionReview(
  state: DispatchState,
): Promise<{ waited: boolean; error?: string }> {
  const handle = state.executionReview;
  if (handle === undefined) return { waited: false };
  await handle.done;
  state.executionReview = undefined;
  return { waited: true, ...(handle.error ? { error: handle.error } : {}) };
}

/** The pure due/fence input for this pass's read. */
export function executionReviewInput(
  state: DispatchState,
  snapshot: State,
  tasks: readonly TaskFile[],
  records: readonly StepRecord[],
  hold?: ActiveHolds,
): ExecutionReviewDueInput {
  const held = new Set<string>();
  for (const slug of hold?.slugs.keys() ?? []) held.add(slug);
  return {
    records,
    tasks,
    state: snapshot,
    config: state.runtime.configs.process.executionReview,
    holds: state.holds,
    flows: state.runtime.configs.process.flows,
    held,
  };
}

/** Recomputes and stores the fence admission reads for this pass. */
export function updateReviewFence(
  state: DispatchState,
  snapshot: State,
  tasks: readonly TaskFile[],
  records: readonly StepRecord[],
  hold?: ActiveHolds,
): boolean {
  const fence = executionReviewFence(
    executionReviewInput(state, snapshot, tasks, records, hold),
  );
  state.reviewFence = fence;
  return fence;
}

/**
 * Starts one background execution-review tech-lead turn when the review is
 * due, neither a PM turn nor another review is running, and the launch is not
 * draining or stopping.
 */
export function pollExecutionReview(
  state: DispatchState,
  snapshot: State,
  tasks: readonly TaskFile[],
  records: readonly StepRecord[],
  hold?: ActiveHolds,
): boolean {
  if (state.executionReview !== undefined || state.pmTurn !== undefined)
    return false;
  if (concernPollBlocked(state)) return false;
  if (!updateReviewFence(state, snapshot, tasks, records, hold)) return false;
  const due = executionReviewDue(
    executionReviewInput(state, snapshot, tasks, records, hold),
  );
  if (!due.due) return false;
  const slugs = [...waitingFollowUpSlugs(tasks, records, snapshot)].sort();
  const handle: ExecutionReviewHandle = {
    slugs,
    done: Promise.resolve(),
    settled: false,
  };
  handle.done = runBoundaryTurn(
    state.runtime,
    { iteration: state.iteration, step: TECH_LEAD_STEP },
    () =>
      runExecutionReview(state.runtime, {
        iteration: state.iteration,
        cwd: state.runtime.paths.goalCheckout,
        followUpReviewSlugs: slugs,
      }),
  )
    .then((turn) => {
      if (turn.infra) {
        handle.error = `tech lead review stopped on infrastructure: ${infraCause(turn.infra)}`;
      }
    })
    .catch((err) => {
      handle.error = `execution review failed: ${errorMessage(err)}`;
    })
    .finally(() => {
      handle.settled = true;
      state.slotWake?.notify();
    });
  state.executionReview = handle;
  state.reviewFence = true;
  return true;
}
