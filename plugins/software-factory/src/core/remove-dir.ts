/** Retrying directory removal matching worktree removal's reap-and-retry path. */

import fs from "node:fs";
import { removeTree } from "./fs-retry.js";
import { reapGateProcesses } from "./seam-processes.js";

/**
 * Removes a directory tree: one try, then reaping lingering processes with a
 * forced scan and the shared removal retry (mirroring worktree removal).
 * Throws the removal failure only if the directory still exists.
 */
export async function removeDirWithRetry(dir: string): Promise<void> {
  let failure: unknown;
  try {
    await removeTree(dir, 1);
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
    await removeTree(dir);
  } catch (err) {
    failure = err;
  }
  if (fs.existsSync(dir)) {
    throw failure ?? new Error(`directory still exists at ${dir}`);
  }
}
