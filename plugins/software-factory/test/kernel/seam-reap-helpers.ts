/**
 * Shared seam-reap fixture helpers: the setsid detach prefix, shell quoting,
 * process-tree walks and the best-effort group kill used by the seam reap
 * tests in seam-reap.test.ts and seam-reap-non-trapping.test.ts.
 */
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import type { OsProcess } from "../../src/core/os/types.js";

export const DETACH = "perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV'";

export function quote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function isUnderDir(cwd: string | undefined, dir: string): boolean {
  if (cwd === undefined) return false;
  const roots = [path.resolve(dir)];
  try {
    const real = fs.realpathSync(dir);
    if (!roots.includes(real)) roots.push(real);
  } catch {
    // Directory removed.
  }
  return roots.some(
    (root) => cwd === root || cwd.startsWith(`${root}${path.sep}`),
  );
}

export function hasAncestor(
  proc: OsProcess,
  targetPid: number,
  byPid: ReadonlyMap<number, OsProcess>,
): boolean {
  let cursor: OsProcess | undefined = proc;
  const seen = new Set<number>();
  while (cursor !== undefined) {
    if (cursor.pid === targetPid) return true;
    if (seen.has(cursor.pid) || cursor.ppid <= 1) return false;
    seen.add(cursor.pid);
    cursor = byPid.get(cursor.ppid);
  }
  return false;
}

export function killGroupBestEffort(pgid: number | undefined): void {
  if (pgid !== undefined && pgid > 1) hostOs().killGroup(pgid, "SIGKILL");
}
