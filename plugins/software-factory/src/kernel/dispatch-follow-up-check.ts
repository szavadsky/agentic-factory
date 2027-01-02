/**
 * Background tech-lead trigger for waiting PM follow-up tasks. Runs at most
 * one tech lead turn at a time beside dispatch admission (other work continues),
 * never overlapping a boundary PM turn so the tech lead's read-only restore never
 * fights a PM write. Every waiting slug is stamped into `followUpReviewSlugs`
 * on `started.yaml` so any ending (answer, omission after reminder, or
 * `not run`) releases exactly those tasks and survives restarts.
 */

import { errorMessage } from "../core/text.js";
import { nextPlanCheckRound } from "./boundary-plan-check.js";
import { infraCause } from "./cause.js";
import { concernPollBlocked } from "./dispatch-concerns.js";
import type {
  ActiveHolds,
  DispatchState,
  FollowUpCheckHandle,
} from "./dispatch-types.js";
import { waitingFollowUpSlugs } from "./follow-up-review.js";
import { runBoundaryTurn } from "./integration-lock.js";
import { runPlanCheck } from "./plan-check.js";
import { TECH_LEAD_STEP } from "./steps.js";
import type { State, StepRecord, TaskFile } from "./types.js";

/**
 * Attaches the current waiting follow-up slugs onto the pass's hold set, plus
 * any slugs owned by an in-flight follow-up check so an outage leg cannot
 * release them before the retry leg settles.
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

/** Clears and returns a settled background follow-up check, if one finished. */
export function takeSettledFollowUpCheck(
  state: DispatchState,
): FollowUpCheckHandle | undefined {
  const handle = state.followUpCheck;
  if (!handle?.settled) return undefined;
  state.followUpCheck = undefined;
  return handle;
}

/** Waits for an in-flight follow-up check at wave end so released or dropped work re-derives. */
export async function awaitFollowUpCheck(
  state: DispatchState,
): Promise<{ waited: boolean; error?: string }> {
  const handle = state.followUpCheck;
  if (handle === undefined) return { waited: false };
  await handle.done;
  state.followUpCheck = undefined;
  return { waited: true, ...(handle.error ? { error: handle.error } : {}) };
}

/**
 * Starts one background `follow-up-review` tech lead turn as soon as at least
 * one PM follow-up waits and neither a PM turn nor another follow-up check is
 * running.
 */
export function pollFollowUpCheck(
  state: DispatchState,
  snapshot: State,
  records: readonly StepRecord[],
  waiting: ReadonlySet<string>,
): void {
  if (waiting.size === 0) return;
  if (state.followUpCheck !== undefined || state.pmTurn !== undefined) return;
  if (concernPollBlocked(state)) return;
  const slugs = [...waiting].sort();
  const handle: FollowUpCheckHandle = {
    slugs,
    done: Promise.resolve(),
    settled: false,
  };
  handle.done = runBoundaryTurn(
    state.runtime,
    { iteration: state.iteration, step: TECH_LEAD_STEP },
    () =>
      runPlanCheck(state.runtime, {
        iteration: state.iteration,
        round: nextPlanCheckRound(records),
        state: snapshot,
        origin: "follow-up-review",
        followUpReviewSlugs: slugs,
      }),
  )
    .then((turn) => {
      if (turn.infra) {
        handle.error = `tech lead stopped on infrastructure: ${infraCause(turn.infra)}`;
      }
    })
    .catch((err) => {
      handle.error = `follow-up review failed: ${errorMessage(err)}`;
    })
    .finally(() => {
      handle.settled = true;
      state.slotWake?.notify();
    });
  state.followUpCheck = handle;
}
