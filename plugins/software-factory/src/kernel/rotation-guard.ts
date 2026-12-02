/**
 * Launch guards for the rotation writers: a live run holds the goal lock and
 * a goal worktree holds its own files, so neither writer may run under
 * either. Readers (`list`, `propose`) are never guarded.
 */

import fs from "node:fs";
import path from "node:path";
import { isRunLockFree } from "../cli/lock.js";
import {
  loadConfigs,
  repositoryId,
  resolveLaunchTarget,
  resolveRoots,
} from "./config.js";
import type { RotationWriteGuard } from "./rotation-types.js";

function isInside(dir: string, target: string): boolean {
  const relative = path.relative(dir, target);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== ".." &&
      !path.isAbsolute(relative))
  );
}

/** Every goal lock under `locksDir`; a missing directory holds no lock. */
function goalLockTasks(locksDir: string): string[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(locksDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  return entries
    .filter((entry) => entry.startsWith("goal-") && entry.endsWith(".lock"))
    .map((entry) => entry.slice(0, -".lock".length))
    .sort();
}

/**
 * Refuses a rotation write while any run holds the goal lock, or when its
 * output would land inside the goal worktree root. A stale or corrupt lock
 * is no live holder and never refuses.
 */
export function assertRotationWriteAllowed(input: RotationWriteGuard): void {
  const target = resolveLaunchTarget(input.repo);
  const configs = loadConfigs(target, {
    runConfigPath: input.runConfigPath,
  });
  const roots = resolveRoots(configs, target);
  if (input.outPath !== undefined) {
    const out = path.resolve(input.outPath);
    if (isInside(roots.worktreeRoot, out)) {
      throw new Error(
        `--out ${out} is inside the goal worktree root ${roots.worktreeRoot}; create it outside every goal worktree`,
      );
    }
  }
  const runtimeDir = path.join(roots.worktreeRoot, ".factory-runtime");
  const tasks =
    input.goal !== undefined
      ? [`goal-${input.goal}`]
      : goalLockTasks(
          path.join(runtimeDir, "locks", repositoryId(target.root)),
        );
  for (const task of tasks) {
    const { free, lockInfo } = isRunLockFree(target.root, task, {
      runtimeDir,
    });
    if (free) continue;
    const holder =
      lockInfo !== undefined
        ? ` held by pid ${lockInfo.pid} on ${lockInfo.host}`
        : "";
    throw new Error(
      `a run is in progress: the run lock for "${task}" is${holder}; rotate writers refuse while a run holds the lock`,
    );
  }
}
