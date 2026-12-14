/**
 * One tree capture with the start identity its snapshot observed, so a signal
 * is authorized by what the capture saw rather than a later lookup by number.
 */

import { hostOs } from "./os/index.js";
import { treeGroupsFor } from "./seam-processes.js";
import type { CapturedGroup } from "./types.js";

/**
 * The groups in `pgid`'s tree with the start identity observed while the tree
 * was captured. A start instant comes from the capture snapshot itself; a host
 * whose snapshot carries none is asked for the group leader's token then, so no
 * caller re-reads a captured group's identity by number after the capture.
 */
export function captureSeamTreeGroups(pgid: number): CapturedGroup[] {
  const processes = hostOs().processes();
  if (processes === undefined) return [];
  const starts = new Map<number, number>();
  for (const proc of processes) {
    if (proc.startedAt !== undefined) starts.set(proc.pid, proc.startedAt);
  }
  return Array.from(treeGroupsFor(pgid, processes), (group) => {
    const startedAt = starts.get(group);
    if (startedAt !== undefined) {
      return { pgid: group, identity: { startedAt } };
    }
    const token = hostOs().processStartTime(group);
    return {
      pgid: group,
      identity: token === undefined ? undefined : { token },
    };
  });
}
