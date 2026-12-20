/** Filesystem helpers shared by the store, run log, records and git code. */

import fs from "node:fs";
import path from "node:path";

/** Whether a thrown error is a path that does not exist. */
export function isENOENT(err: unknown): boolean {
  return (err as NodeJS.ErrnoException).code === "ENOENT";
}

/**
 * The absolute path with symlinks resolved. A path that does not exist yet
 * resolves through its deepest existing ancestor, so it still compares equal to
 * what git prints for it: git registers worktrees by real path (macOS tmp is
 * /var -> /private/var), whether or not the directory is still there.
 *
 * Uses the native resolver: the JS implementation preserves the caller's 8.3
 * short segments on Windows, so a short-form tmp path (RUNNER~1) never equals
 * git's long-form registered worktree path (runneradmin) and every existing
 * worktree looks unregistered. The native resolver returns the OS long form
 * for both spellings.
 */
export function canonicalPath(target: string): string {
  const absolute = path.resolve(target);
  try {
    return fs.realpathSync.native(absolute);
  } catch (err) {
    if (!isENOENT(err)) throw err;
    const parent = path.dirname(absolute);
    if (parent === absolute) return absolute;
    return path.join(canonicalPath(parent), path.basename(absolute));
  }
}
