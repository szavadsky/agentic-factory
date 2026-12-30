/** Writable-root probing for preflight checks without leaving created directories. */

import fs from "node:fs";
import path from "node:path";
import { removeTree } from "../../core/fs-retry.js";
import { logger } from "../../core/logger.js";
import { errorMessage } from "../../core/text.js";

/** Path components of `dir` that do not exist yet, deepest first. */
function missingPathComponents(dir: string): string[] {
  const missing: string[] = [];
  let current = path.resolve(dir);
  while (true) {
    try {
      fs.lstatSync(current);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") break;
    }
    missing.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return missing;
}

/** Remove directories a writability check created, deepest first. */
async function removeCreatedDirs(dirs: readonly string[]): Promise<void> {
  for (const dir of dirs) {
    try {
      await fs.promises.rmdir(dir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTEMPTY") continue;
      logger.warn(
        `failed to remove directory "${dir}" created by preflight writability check: ${errorMessage(err)}`,
      );
    }
  }
}

/** Whether a root can be created and written; returns the failure message, if any. */
export async function writableRoot(dir: string): Promise<string | undefined> {
  const created: string[] = [];
  try {
    const missing = missingPathComponents(dir);
    for (const component of [...missing].reverse()) {
      try {
        await fs.promises.mkdir(component);
        created.push(component);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw err;
      }
    }
    await fs.promises.mkdir(dir, { recursive: true });
    const probe = await fs.promises.mkdtemp(path.join(dir, ".preflight-"));
    await removeTree(probe);
    return undefined;
  } catch (err) {
    return errorMessage(err);
  } finally {
    await removeCreatedDirs([...created].reverse());
  }
}
