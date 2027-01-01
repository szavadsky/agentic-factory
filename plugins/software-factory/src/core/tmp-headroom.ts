/** Temp-filesystem headroom checks and the default minimum free bytes. */

import fs from "node:fs";

import type { TmpHeadroomResult } from "./tmp-headroom-types.js";

/** Free bytes the temp filesystem must hold when `limits.minTmpFreeBytes` is unset. */
export const DEFAULT_MIN_TMP_FREE_BYTES = 2 * 1024 * 1024 * 1024;

/**
 * Whether `tmpdir` has `minBytes` free. A full temp filesystem is an
 * infrastructure loss, not a task failure: the launch refuses before it writes
 * anything, so the cause names the operator action. If the free space cannot
 * be determined, the result is uncertain rather than blocked.
 */
export function tmpHeadroom(
  tmpdir: string,
  statfs: (path: string) => ReturnType<typeof fs.statfsSync>,
  minBytes: number,
): TmpHeadroomResult {
  try {
    const stats = statfs(tmpdir);
    const free = BigInt(stats.bavail) * BigInt(stats.bsize);
    if (free >= BigInt(minBytes)) return { status: "fine" };
    return {
      status: "blocked",
      cause: `temporary directory "${tmpdir}" has insufficient headroom: ${free} bytes free, need ${minBytes} bytes. operator: purge ${tmpdir} or lower limits.minTmpFreeBytes`,
    };
  } catch (e) {
    return {
      status: "uncertain",
      warning: `failed to stat "${tmpdir}": ${(e as Error).message}`,
    };
  }
}
