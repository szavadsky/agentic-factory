/**
 * The relaunch's resume decisions: the holds a resumed pass reads for its seen
 * set and the pending-steer checks. The resumed iteration itself is normal
 * dispatch; a pending steer waits for the next boundary instead of preempting
 * ready work, and nothing here refuses a resume or appends iteration records.
 */
import { logger } from "../core/logger.js";
import { errorMessage } from "../core/text.js";
import { infraCause, makeCause } from "./cause.js";
import { carryIntentSteers } from "./intent.js";
import type { GoalRun, IterationRun } from "./launch-run.js";
import {
  collectSteerRoutes,
  type Hold,
  readHolds,
  scanInbox,
} from "./mailbox.js";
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

/**
 * A work resume dispatches at once, so a steer the PM routed to intent whose
 * carry never landed — the dying launch stopped between the route commit and
 * the intent turn — is replayed here, in the resumed iteration, before any
 * affected work reads the intent. An ordinary architect referral still waits
 * for the next boundary: no consult is forced. An outage stop ends the
 * launch as infra, exactly as the boundary's replay does.
 */
export async function carryMissingIntentSteersOnResume(
  it: IterationRun,
): Promise<void> {
  const { runtime, store } = it.run;
  const steers = await scanInbox(store);
  if (steers.length === 0) return;
  const records = await store.listRecords();
  const routes = collectSteerRoutes(records);
  if (![...routes.values()].some((route) => route.route === "intent")) return;
  const stop = await carryIntentSteers(runtime, {
    iteration: it.iteration,
    steers,
    routes,
    records,
  });
  if (!stop) return;
  it.ended = "infra";
  it.stopCause = makeCause(
    "boundary",
    `infrastructure stop during iteration ${it.iteration}: ${infraCause(stop)}; relaunch to retry`,
  );
  it.dispatchCause = it.stopCause;
}
