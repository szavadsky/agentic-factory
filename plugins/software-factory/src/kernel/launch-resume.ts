/**
 * The relaunch's resume decisions: the holds a resumed pass reads for its seen
 * set and the pending-steer checks. The resumed iteration itself is normal
 * dispatch; a pending steer waits for the next boundary instead of preempting
 * ready work, and nothing here refuses a resume or appends iteration records.
 */
import { logger } from "../core/logger.js";
import { errorMessage } from "../core/text.js";
import type { GoalRun } from "./launch-run.js";
import { type Hold, readHolds, scanInbox } from "./mailbox.js";
import type { KernelRuntime, State } from "./types.js";

/**
 * The holds a resumed pass reads only to know which pending steers a PM turn
 * already claimed (its seen set). Holds no longer decide whether the resume
 * runs: dispatch drains work behind a hold like any iteration. A read that
 * fails claims none here; dispatch's own hold read reports the unreadable
 * holds as the iteration's infra stop.
 */
export async function resumeHolds(
  runtime: KernelRuntime,
  before: State,
): Promise<Hold[]> {
  try {
    const read = await readHolds(runtime.store, {
      knownSlugs: Object.keys(before.tasks),
    });
    return read.holds;
  } catch (err) {
    logger.warn(`[factory] resume hold read failed: ${errorMessage(err)}`);
    return [];
  }
}

/**
 * Whether this launch recovered a turn the dying process left open. The
 * relaunch continues that turn in its own worktree; it runs no digest and
 * posts no digest steer to the PM, because the evidence is the turn itself.
 */
export function interruptedRelaunch(run: GoalRun): boolean {
  return run.recoveredRecords > 0;
}

export async function processedSteers(
  store: KernelRuntime["store"],
): Promise<number> {
  return (await store.mailbox.files("processed")).length;
}

/**
 * A blocked goal is not final while a steer is waiting: the architect boundary
 * is the only steer consumer, so the next launch must resume instead of
 * stopping on the goal decision that ended the previous one.
 */
export async function steersWaiting(
  store: KernelRuntime["store"],
): Promise<boolean> {
  return (await scanInbox(store)).length > 0;
}
