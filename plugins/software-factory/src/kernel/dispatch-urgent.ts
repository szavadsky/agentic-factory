/**
 * Urgent steers as whole-goal drain causes. An urgent steer ends the
 * iteration early: started work runs to the end and nothing new starts.
 */
import { makeCause } from "./cause.js";
import type { DispatchState } from "./dispatch-types.js";
import type { Steer } from "./mailbox.js";

/** Returns the first urgent steer id in the scan, if any. */
export function urgentSteers(steers: readonly Steer[]): string | undefined {
  return steers.find((candidate) => candidate.urgent)?.id;
}

/** Sets the goal drain; once set it never moves. */
export function applyUrgentDrain(state: DispatchState, steerId: string): void {
  state.drain ??= makeCause("steer", `${steerId} marked urgent`);
}
