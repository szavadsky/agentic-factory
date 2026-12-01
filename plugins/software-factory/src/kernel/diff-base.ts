/**
 * The commit a task range diffs from: the merge base of the task head and the
 * integration head, so a range never charges the task for files a sync merged
 * from the goal branch. Cleanliness and the acceptance range share it.
 */

import { isAncestor } from "../core/git/commit.js";
import { git } from "../core/git/exec.js";

/** The best common ancestor of HEAD and `head`, or undefined on unrelated histories. */
async function mergeBase(
  cwd: string,
  head: string,
): Promise<string | undefined> {
  const res = await git(cwd, ["merge-base", "HEAD", head], { allowFail: true });
  return res.stdout.trim() || undefined;
}

/**
 * The commit a range from the task's recorded base diffs from: the merge base
 * of the task tree and the integration head, so a branch that absorbed the
 * head is not charged for the files other tasks landed. A branch that absorbed
 * nothing newer than its recorded base keeps that base: it is the range the
 * revision owns, and a conflicted amend that could not merge the head it
 * stamped stays charged back to that head rather than to an older merge base.
 */
export async function diffBase(
  cwd: string,
  base: string,
  head: string,
): Promise<string> {
  const common = await mergeBase(cwd, head);
  // Unrelated histories share no merge base; the recorded base is the range
  // the task owns either way.
  if (!common) return base;
  return (await isAncestor(cwd, base, common)) ? common : base;
}

/**
 * The commit a resumed acceptance's delta diffs from: the prior round's
 * commit, unless a sync merged the integration head after it. Then the merge
 * base, whose tree already holds every file that merge carried, is the only
 * start whose range leaves the siblings out.
 */
export async function deltaBase(
  cwd: string,
  delta: string,
  head: string,
): Promise<string> {
  const common = await mergeBase(cwd, head);
  if (!common) return delta;
  return (await isAncestor(cwd, common, delta)) ? delta : common;
}
