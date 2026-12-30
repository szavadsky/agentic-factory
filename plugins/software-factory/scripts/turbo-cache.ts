/**
 * The shared test-result cache directory and its upkeep. Turbo never evicts
 * its local cache, so the wrapper purges entries older than a week, at most
 * once a day.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { removeTreeSync } from "../src/core/fs-retry.js";

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Marks the last purge by its mtime; turbo ignores it. */
const PURGE_MARKER = ".purged";

/** `TURBO_CACHE_DIR`, else `~/.cache/factory/turbo`: outside every worktree. */
export function cacheDir(): string {
  return (
    process.env.TURBO_CACHE_DIR ??
    path.join(os.homedir(), ".cache", "factory", "turbo")
  );
}

/**
 * Deletes cache entries last written more than a week before `now`, unless a
 * purge ran within the day. A concurrent run that loses an entry to the purge
 * misses and re-runs the suite.
 */
export function purgeStaleEntries(dir: string, now = Date.now()): void {
  const marker = path.join(dir, PURGE_MARKER);
  const last = fs.statSync(marker, { throwIfNoEntry: false });
  if (last !== undefined && now - last.mtimeMs < DAY_MS) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === PURGE_MARKER) continue;
    const full = path.join(dir, entry.name);
    if (now - fs.statSync(full).mtimeMs > WEEK_MS) {
      removeTreeSync(full);
    }
  }
  fs.writeFileSync(marker, "");
  fs.utimesSync(marker, now / 1000, now / 1000);
}
