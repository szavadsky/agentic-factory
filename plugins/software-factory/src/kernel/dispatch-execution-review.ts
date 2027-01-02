/** Background execution-review trigger and fence beside dispatch admission. */

import { logger } from "../core/logger.js";
import { errorMessage } from "../core/text.js";
import { infraCause } from "./cause.js";
import { canFillCapacity, concernPollBlocked } from "./dispatch-concerns.js";
import type {
  ActiveHolds,
  DispatchState,
  ExecutionReviewHandle,
} from "./dispatch-types.js";
import { executionReviewDue } from "./execution-review-due.js";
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

/** Evaluates once per pass whether a review is due; admission and the poll read the answer. */
export function updateReviewDue(
  state: DispatchState,
  read: {
    snapshot: State;
    tasks: readonly TaskFile[];
    recordsBefore: readonly StepRecord[];
  },
  hold: ActiveHolds,
): void {
  const followUps = hold.followUps ?? new Set<string>();
  state.reviewDue = executionReviewDue({
    records: read.recordsBefore,
    tasks: read.tasks,
    state: read.snapshot,
    config: state.runtime.configs.process.executionReview,
    holds: state.holds,
    flows: state.runtime.configs.process.flows,
    followUps,
    idle:
      followUps.size > 0 &&
      state.running.size === 0 &&
      !canFillCapacity(
        state,
        read.snapshot,
        read.tasks,
        read.recordsBefore,
        hold,
      ),
  }).cause;
}

/**
 * Starts one background execution-review tech-lead turn when one is due,
 * neither a PM turn nor another review is running, and the launch is not
 * draining or stopping.
 */
export function pollExecutionReview(
  state: DispatchState,
  followUps: ReadonlySet<string> = new Set(),
): boolean {
  if (
    state.reviewDue === undefined ||
    state.executionReview !== undefined ||
    state.pmTurn !== undefined ||
    concernPollBlocked(state)
  )
    return false;
  logger.info(`execution review: ${state.reviewDue}`);
  const slugs = [...followUps].sort();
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
        running: new Set(state.running.keys()),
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
  return true;
}
