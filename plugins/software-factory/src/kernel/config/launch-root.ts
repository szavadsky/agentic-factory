/** Discovery of the nearest `.factory/` or `.git` launch root. */

import fs from "node:fs";
import path from "node:path";
import { canonicalPath } from "../../core/fs.js";

/** Errno codes indicating a path cannot be canonicalized on this host. */
const UNRESOLVABLE_PATH_CODES = new Set([
  "EACCES",
  "EPERM",
  "ENOTDIR",
  "ELOOP",
  "EINVAL",
  "ENAMETOOLONG",
]);

function tryCanonicalPath(target: string): string | undefined {
  try {
    return canonicalPath(target);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== undefined && UNRESOLVABLE_PATH_CODES.has(code)) {
      return undefined;
    }
    throw err;
  }
}

/** True when `dir` holds at least one `.factory/{repo,process,run}.yaml` config layer. */
export function hasFactoryConfig(dir: string): boolean {
  return (
    fs.existsSync(path.join(dir, ".factory", "repo.yaml")) ||
    fs.existsSync(path.join(dir, ".factory", "process.yaml")) ||
    fs.existsSync(path.join(dir, ".factory", "run.yaml"))
  );
}

/**
 * Absolute entries from `GIT_CEILING_DIRECTORIES`, matching Git's own rule
 * that empty, relative, and unresolvable entries are ignored.
 */
function gitCeilingDirs(): Set<string> {
  const raw = process.env.GIT_CEILING_DIRECTORIES;
  if (!raw) return new Set();
  const ceilings = new Set<string>();
  for (const entry of raw.split(path.delimiter)) {
    if (!entry || !path.isAbsolute(entry)) continue;
    const resolved = tryCanonicalPath(entry);
    if (resolved !== undefined) ceilings.add(resolved);
  }
  return ceilings;
}

/**
 * Nearest launch root above `fromDir`: prefers the nearest `.factory/` config
 * directory (so a checked-out repo inside a workspace resolves to the workspace
 * holding `.factory/`), falling back to the nearest `.git` root. Honors
 * `GIT_CEILING_DIRECTORIES` during the `.git` walk, matching Git's own
 * discovery (a ceiling stops ascension into that directory, not checking
 * `fromDir` itself).
 */
export function findLaunchRoot(fromDir: string): string | null {
  const start = path.resolve(fromDir);
  for (let dir = start; ; ) {
    if (hasFactoryConfig(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const ceilings = gitCeilingDirs();
  for (let dir = start; ; ) {
    if (fs.existsSync(path.join(dir, ".git"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    if (ceilings.size > 0) {
      const canonicalParent = tryCanonicalPath(parent);
      if (canonicalParent !== undefined && ceilings.has(canonicalParent)) {
        return null;
      }
    }
    dir = parent;
  }
}
