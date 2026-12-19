/**
 * The Git shell's `/tmp` scratch. Windows resolves `/tmp` through per-user
 * MSYS state that no child environment moves, so its configured target can
 * point inside another checkout. The preflight refuses that target before a
 * gate runs; it never creates or writes there, because a present target can
 * belong to a concurrent task's scratch.
 */

import fs from "node:fs";
import path from "node:path";

/** Resolves links and junctions; absent or dangling paths keep their lexical form. */
function realPathOr(dir: string): string {
  try {
    return fs.realpathSync.native(dir);
  } catch {
    return dir;
  }
}

/** Walks lexical ancestors of `dir` for the checkout whose `.git` owns it. */
function ancestorCheckout(dir: string): string | undefined {
  let current = dir;
  for (;;) {
    if (fs.existsSync(path.join(current, ".git"))) return current;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/** The checkout whose `.git` owns `dir`; absent when none does. */
function checkoutOwner(dir: string): string | undefined {
  const lexical = path.resolve(dir);
  const real = realPathOr(lexical);
  const owner = ancestorCheckout(real);
  if (owner !== undefined || real === lexical) return owner;
  return ancestorCheckout(lexical);
}

/**
 * Why the shell's `/tmp` target cannot be used, or empty when it can.
 * `target` is the configured target (`cygpath -w /tmp`); `exists` and
 * `writable` are the host's read-only verdicts on it; `isDirectory` is
 * whether the present target is a directory; `userTemp` is the host
 * temp the operator restores the mount to. A target that exists inside a
 * checkout is refused even when the shell currently falls back elsewhere: a
 * later process may write there, and that write belongs to the other task.
 * A missing target is refused too: the shell's fallback is unproven scratch,
 * and the startup warning it prints there must not reach gate output. A
 * present non-directory is refused the same way: whatever replaced the
 * scratch directory there is not usable as `/tmp`.
 */
export function scratchProblems(
  target: string | undefined,
  exists: boolean,
  writable: boolean,
  userTemp: string,
  isDirectory = true,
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
  if (!isDirectory) {
    return [
      `Git shell /tmp resolves to ${target}, which is not a directory; operator: restore Git for Windows /tmp (usertemp) to ${userTemp} and re-run`,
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
