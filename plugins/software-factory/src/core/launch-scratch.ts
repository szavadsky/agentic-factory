/**
 * The one per-launch scratch root kernel temp files live under. A launch
 * registers its root before any gate or probe runs and removes it at launch
 * end, so no kernel temp dir outlives its launch; without a registered root
 * (unit tests, standalone probes) the OS temp dir stands in, as before.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let root: string | undefined;

/** Registers the running launch's scratch root; undefined clears it. */
export function setLaunchScratchRoot(dir: string | undefined): void {
  root = dir;
}

/** The running launch's scratch root, or the OS temp dir outside a launch. */
export function launchScratchRoot(): string {
  return root ?? os.tmpdir();
}

/** One private temp directory under the launch scratch root. */
export function makeLaunchScratchDir(prefix: string): string {
  return fs.mkdtempSync(path.join(launchScratchRoot(), prefix));
}
