/** Reclaim reporting state shared by the sweep, task reclaim and launch-folder reclaim. */

import { logger } from "../../core/logger.js";
import { errorMessage } from "../../core/text.js";
import type { TaskStatus } from "../types.js";
import { WorktreeRemovalLockedError } from "./remove.js";
import type { SweepRuntime } from "./types.js";

/** Statuses whose worktree no longer carries work the factory needs. */
export const TERMINAL: ReadonlySet<TaskStatus> = new Set<TaskStatus>([
  "merged",
  "finished",
  "cancelled",
]);

/**
 * Failed removals are reported once per launch and retried at the next
 * terminal fact (reclaimTaskTree) or the next launch sweep.
 */
type ReclaimState = {
  reported: Set<string>;
  failed: Set<string>;
  holders: Map<string, string>;
};

const reclaimStates = new WeakMap<object, ReclaimState>();

export function reclaimStateFor(runtime: SweepRuntime): ReclaimState {
  let state = reclaimStates.get(runtime);
  if (state === undefined) {
    state = {
      reported: new Set<string>(),
      failed: new Set<string>(),
      holders: new Map<string, string>(),
    };
    reclaimStates.set(runtime, state);
  }
  return state;
}

export function reportRemovalFailure(
  runtime: SweepRuntime,
  key: string,
  slug: string | undefined,
  err: unknown,
  kind: "worktree" | "launch folder" = "worktree",
): void {
  const state = reclaimStateFor(runtime);
  if (slug !== undefined) state.failed.add(slug);
  if (err instanceof WorktreeRemovalLockedError) {
    state.holders.set(key, err.holderText());
  }
  if (state.reported.has(key)) return;
  state.reported.add(key);
  logger.warn(
    `[factory] reclaim: could not remove ${kind} ${key}: ${errorMessage(err)}; will retry at the next terminal fact or launch`,
  );
}

export function noteRemovalSuccess(
  runtime: SweepRuntime,
  key: string,
  slug?: string,
  kind: "worktree" | "launch folder" = "worktree",
): void {
  const state = reclaimStateFor(runtime);
  state.reported.delete(key);
  state.holders.delete(key);
  if (slug !== undefined) state.failed.delete(slug);
  logger.info(`[factory] reclaim: removed ${kind} ${key}`);
}
