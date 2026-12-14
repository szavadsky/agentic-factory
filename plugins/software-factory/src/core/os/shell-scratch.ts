/**
 * The Git shell's `/tmp` scratch. Windows resolves `/tmp` through per-user
 * MSYS state that no child environment moves, so its configured target can
 * point inside another checkout. The preflight refuses that target before a
 * gate runs; it never creates or writes there, because a present target can
 * belong to a concurrent task's scratch.
 */

import fs from "node:fs";
import path from "node:path";

/** The checkout whose `.git` owns `dir`; absent when none does. */
function checkoutOwner(dir: string): string | undefined {
  let current = path.resolve(dir);
  for (;;) {
    if (fs.existsSync(path.join(current, ".git"))) return current;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/**
 * Why the shell's `/tmp` target cannot be used, or empty when it can.
 * `target` is the configured target (`cygpath -w /tmp`); `exists` and
 * `writable` are the host's read-only verdicts on it; `userTemp` is the host
 * temp the operator restores the mount to. A target that exists inside a
 * checkout is refused even when the shell currently falls back elsewhere: a
 * later process may write there, and that write belongs to the other task.
 * A missing target is refused too: the shell's fallback is unproven scratch,
 * and the startup warning it prints there must not reach gate output.
 */
export function scratchProblems(
  target: string | undefined,
  exists: boolean,
  writable: boolean,
  userTemp: string,
): string[] {
  if (target === undefined) {
    return [
      "Git shell /tmp did not resolve to a Windows path; operator: use Git for Windows sh, whose cygpath resolves /tmp, and re-run",
    ];
  }
  if (!exists) {
    return [
      `Git shell /tmp resolves to ${target}, which is missing; operator: restore Git for Windows /tmp (usertemp) to ${userTemp} and re-run`,
    ];
  }
  const checkout = checkoutOwner(target);
  if (checkout !== undefined) {
    return [
      `Git shell /tmp resolves to ${target}, inside the checkout ${checkout}; operator: restore Git for Windows /tmp (usertemp) to ${userTemp} and re-run`,
    ];
  }
  if (!writable) {
    return [
      `Git shell /tmp resolves to ${target}, which is not writable; operator: restore Git for Windows /tmp (usertemp) to ${userTemp} and re-run`,
    ];
  }
  return [];
}
