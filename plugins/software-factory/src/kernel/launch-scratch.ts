/**
 * This launch's scratch root under the worktree root's runtime area: created
 * when the goal lock is held, removed when the launch ends. Roots a killed
 * launch left under the same goal are pruned at creation, so a crash cannot
 * strand temp dirs forever; other goals' roots are theirs to remove.
 */
import fs from "node:fs";
import path from "node:path";
import {
  launchScratchRoot,
  setLaunchScratchRoot,
} from "../core/launch-scratch.js";
import { logger } from "../core/logger.js";
import { errorMessage } from "../core/text.js";

/** `<worktreeRoot>/.factory-runtime/scratch/<goal>/`, holding one root per launch. */
function scratchGoalDir(worktreeRoot: string, goal: string): string {
  return path.join(worktreeRoot, ".factory-runtime", "scratch", goal);
}

/**
 * Creates this launch's scratch root, pruning the same goal's stale roots
 * first (the goal lock makes every one of them dead), and registers it as
 * the root kernel temp dirs are made under. The caller removes it with
 * `removeLaunchScratchRoot` when the launch ends.
 */
export function createLaunchScratchRoot(
  worktreeRoot: string,
  goal: string,
  launchId: string,
): string {
  const dir = path.join(scratchGoalDir(worktreeRoot, goal), launchId);
  const parent = path.dirname(dir);
  fs.mkdirSync(parent, { recursive: true });
  for (const entry of fs.readdirSync(parent)) {
    if (entry === launchId) continue;
    const stale = path.join(parent, entry);
    try {
      fs.rmSync(stale, {
        recursive: true,
        force: true,
        maxRetries: 8,
        retryDelay: 50,
      });
    } catch (err) {
      logger.warn(
        `[factory] could not prune stale launch scratch ${stale}: ${errorMessage(err)}`,
      );
    }
  }
  fs.mkdirSync(dir, { recursive: true });
  setLaunchScratchRoot(dir);
  return dir;
}

/**
 * Removes one launch's scratch root and unregisters it when it is the
 * registered one. Never throws: a launch already ending must not fail on
 * its own cleanup; the next launch of the goal prunes what is left.
 */
export function removeLaunchScratchRoot(dir: string): void {
  try {
    fs.rmSync(dir, {
      recursive: true,
      force: true,
      maxRetries: 8,
      retryDelay: 50,
    });
  } catch (err) {
    logger.warn(
      `[factory] could not remove launch scratch ${dir}: ${errorMessage(err)}`,
    );
  }
  if (launchScratchRoot() === dir) setLaunchScratchRoot(undefined);
}
