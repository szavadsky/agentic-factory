/**
 * One tree capture with the start identity its snapshot observed, so a signal
 * is authorized by what the capture saw rather than a later lookup by number.
 */

import { hostOs } from "./os/index.js";
import { captureGroupProofs } from "./seam-proof.js";
import { treeGroupsFor } from "./seam-groups.js";
import type { CapturedGroup } from "./types.js";

/**
 * The groups in `pgid`'s tree with the start identity observed while the tree
 * was captured. Every group member contributes the identity its snapshot
 * proved, so a verified survivor still anchors POSIX cleanup.
 */
function captureTreeGroups(pgid: number): CapturedGroup[] {
  const processes = hostOs().processes();
  if (processes === undefined) return [];
  return captureGroupProofs(processes, treeGroupsFor(pgid, processes));
}

export function captureSeamTreeGroups(pgid: number): CapturedGroup[] {
  return captureTreeGroups(pgid);
}

/** Tree capture seam reaps carry into `endSeam`. */
export function captureSeamTree(pgid: number): CapturedGroup[] {
  return captureTreeGroups(pgid);
}
