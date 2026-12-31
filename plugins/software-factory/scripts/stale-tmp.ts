import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../src/core/fs-retry.js";
import { hostOs } from "../src/core/os/index.js";
import {
  type ScratchLiveness,
  scratchVerdict,
} from "../src/core/scratch-owner.js";

/**
 * Temp dirs of this factory older than
 * this many minutes are eviction candidates; age alone proves nothing,
 * reclaim also requires a scratch ownership stamp whose owner is proven gone
 * (src/core/scratch-owner.ts); far above the longest gate wall, so a young dir
 * is never a candidate.
 */
export const STALE_TMP_MINUTES = 360;

function warnStaleTmp(dir: string): void {
  console.error(`gates: could not evict every stale temp dir under ${dir}`);
}

/**
 * Removes directories directly under `dir` whose mtime is more than
 * `minutes` old, except `keep`. Any basename may carry a stamp; age and
 * basename alone prove nothing — reclaim requires stamp-proven abandonment
 * (a scratch ownership stamp whose owner is proven gone). Active or foreign
 * dirs are spared silently and uncertain ones warn and are spared. A failed
 * removal warns and does not fail the gate.
 */
export function evictStaleTmp(
  dir: string,
  minutes: number,
  keep = "",
  liveness?: ScratchLiveness,
): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    // An unwritable or vanished scratch root is a warning, never a gate verdict.
    warnStaleTmp(dir);
    return;
  }
  const now = Date.now();
  let failed = false;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name === keep) continue;
    const full = path.join(dir, entry.name);
    // `find -ignore_readdir_race`: an entry a concurrent run removed is not work.
    const stats = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!stats) continue;
    if (now - stats.mtimeMs <= minutes * 60_000) continue;
    const verdict = scratchVerdict(full, liveness ?? hostOs());
    if (verdict.verdict === "uncertain") {
      console.error(
        `gates: sparing stale temp dir ${full}: scratch ownership uncertain (${verdict.reason})`,
      );
      continue;
    }
    if (verdict.verdict !== "abandoned") continue;
    try {
      removeTreeSync(full);
    } catch {
      failed = true;
    }
  }
  if (failed) warnStaleTmp(dir);
}

/**
 * Sweeps `primary` (keeping `keep` if given) and any existing distinct
 * `extras` directories. Paths are deduplicated by `path.resolve`, so a shared
 * root is swept once.
 */
export function sweepStaleTmpRoots(
  primary: string,
  extras: readonly (string | undefined)[],
  minutes = STALE_TMP_MINUTES,
  keep = "",
): void {
  const primaryResolved = path.resolve(primary);
  const seen = new Set<string>([primaryResolved]);
  evictStaleTmp(primary, minutes, keep);
  for (const extra of extras) {
    if (!extra) continue;
    const resolved = path.resolve(extra);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    if (!fs.existsSync(resolved)) continue;
    evictStaleTmp(resolved, minutes);
  }
}
