/**
 * The scratch root for a tests gate run's temp dir, mirroring `tmpBase` in
 * test/helpers/tmp.ts: the OS tmpdir when it exists, is not under a
 * `.factory` path and is not inside a git checkout; otherwise the host's
 * native temp root, created recursively.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hostOs } from "../src/core/os/index.js";
import { STALE_TMP_MINUTES, sweepStaleTmpRoots } from "./stale-tmp.js";

/** Whether `dir` is inside a git checkout (a `.git` entry at or above it). */
function insideGitRepo(dir: string): boolean {
  let current = fs.realpathSync(dir);
  while (true) {
    if (fs.existsSync(path.join(current, ".git"))) return true;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/** The root under which this run creates its `factory-tests-*` scratch dir. */
export function scratchRoot(): string {
  const raw = os.tmpdir() ?? "";
  if (
    raw !== "" &&
    fs.existsSync(raw) &&
    !raw.includes(".factory") &&
    !insideGitRepo(raw)
  ) {
    return raw;
  }
  const root = hostOs().nativeTempRoot();
  fs.mkdirSync(root, { recursive: true });
  return root;
}

/** Evict stale stamped scratch dirs left under the real scratch and temp roots. */
export function sweepStaleScratch(): void {
  sweepStaleTmpRoots(
    scratchRoot(),
    [os.tmpdir(), process.env.TMPDIR],
    STALE_TMP_MINUTES,
  );
}

/** Remove a tests-gate scratch dir, retrying transient locks. */
export function removeScratchDir(dir: string): void {
  try {
    fs.rmSync(dir, {
      recursive: true,
      force: true,
      maxRetries: 8,
      retryDelay: 50,
    });
  } catch (error) {
    console.error(`tests gate: could not remove ${dir}: ${String(error)}`);
  }
}
