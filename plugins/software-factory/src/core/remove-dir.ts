/** Retrying directory removal matching worktree removal's reap-and-retry path. */

import fs from "node:fs";
import { reapGateProcesses } from "./seam-processes.js";

/**
 * Removes a directory tree, reaping lingering processes with a forced scan and
 * retrying when the first attempt leaves it standing (mirroring worktree
 * removal). Throws the removal failure only if the directory still exists
 * after the retry.
 */
export async function removeDirWithRetry(
  dir: string,
  options: {
    /** Retries passed to `fs.promises.rm` on the second attempt after reaping. */
    maxRetries?: number;
    /** Delay in ms between `fs.promises.rm` retries on the second attempt. */
    retryDelay?: number;
  } = {},
): Promise<void> {
  let failure: unknown;
  try {
    await fs.promises.rm(dir, { recursive: true, force: true });
  } catch (err) {
    failure = err;
  }
  if (!fs.existsSync(dir)) return;
  try {
    await reapGateProcesses(dir, { forceScan: true });
  } catch (err) {
    failure ??= err;
  }
  try {
    await fs.promises.rm(dir, {
      recursive: true,
      force: true,
      maxRetries: options.maxRetries ?? 8,
      retryDelay: options.retryDelay ?? 50,
    });
  } catch (err) {
    failure = err;
  }
  if (fs.existsSync(dir)) {
    throw failure ?? new Error(`directory still exists at ${dir}`);
  }
}
