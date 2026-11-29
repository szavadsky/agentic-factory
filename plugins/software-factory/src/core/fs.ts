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
 */
export function canonicalPath(target: string): string {
  const absolute = path.resolve(target);
  try {
    return fs.realpathSync(absolute);
  } catch (err) {
    if (!isENOENT(err)) throw err;
    const parent = path.dirname(absolute);
    if (parent === absolute) return absolute;
    return path.join(canonicalPath(parent), path.basename(absolute));
  }
}
