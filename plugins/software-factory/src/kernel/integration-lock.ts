import { KeyedMutex } from "../core/mutex.js";
import type { BoundaryTurnMeta } from "./boundary-types.js";
import type { KernelRuntime } from "./types.js";

/**
 * One queue per goal for the integration checkout. A merge resets and cleans
 * that checkout, so no turn that runs in it may overlap one; both sides hold
 * this same lock for their whole run.
 */
const integrationQueues = new KeyedMutex();

/** Serializes work that reads or moves the goal's integration checkout. */
export async function integrationExclusive<T>(
  runtime: KernelRuntime,
  work: () => Promise<T>,
): Promise<T> {
  return integrationQueues.runExclusive(runtime.paths.goalDir, work);
}

/**
 * Runs one boundary role's work in the integration checkout under the merge
 * lock for its whole run: a merge resets and cleans that checkout, so no turn
 * may overlap one. The goal artifacts are the boundary's deliverable (plan,
 * tasks, digest).
 */
export async function runBoundaryTurn<T>(
  runtime: KernelRuntime,
  _meta: BoundaryTurnMeta,
  turn: () => Promise<T>,
): Promise<T> {
  return integrationExclusive(runtime, turn);
}
