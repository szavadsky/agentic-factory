import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Writes a stale local lock file for a dead pid, optionally carrying a launch id. */
export function writeStaleLock(lockPath: string, launchId?: string): void {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  fs.writeFileSync(
    lockPath,
    JSON.stringify({
      pid: 999_999_999,
      host: os.hostname(),
      start: new Date(0).toISOString(),
      ...(launchId === undefined ? {} : { launchId }),
    }),
    "utf8",
  );
}
