/** Kernel-owned goal checkouts of the sibling repos, cut and recorded together. */

import { canonicalPath } from "../../core/fs.js";
import { git } from "../../core/git/exec.js";
import { parseWorktreeList } from "../../core/git/status.js";
import {
  readGoalBaseBranch,
  recordGoalBaseBranch,
  resolveCurrentCheckout,
} from "../goal-base.js";
import type { GoalPaths } from "../types.js";
import { addWorktree } from "./add.js";

/**
 * Gives every sibling repo its kernel-owned goal checkout on `factory/<goal>`,
 * so a task tree, its base gates, a landing and the base follow all find it.
 * Cut and record happen together: a missing ref (first launch, or deleted
 * since) is cut from the repo's current checkout commit, detached or not, as
 * the primary's is, and that checkout's branch is written into its git dir at
 * once; the configured base branch serves only an unborn HEAD. An existing ref
 * is taken as is, with a missing or misplaced checkout recreated on it and the
 * recorded origin carried over.
 */
export async function ensureSiblingGoalCheckouts(
  repoPaths: readonly GoalPaths[],
  baseBranch: string,
): Promise<void> {
  for (const sibling of repoPaths.slice(1)) {
    await ensureSiblingGoalCheckout(sibling, baseBranch);
  }
}

async function ensureSiblingGoalCheckout(
  sibling: GoalPaths,
  baseBranch: string,
): Promise<void> {
  const { repoRoot, goalCheckout, integrationBranch } = sibling;
  const ref = `refs/heads/${integrationBranch}`;
  const refExists =
    (
      await git(repoRoot, ["rev-parse", "--verify", "--quiet", ref], {
        allowFail: true,
      })
    ).code === 0;
  const head = await git(goalCheckout, ["rev-parse", "--abbrev-ref", "HEAD"], {
    allowFail: true,
  });
  const onBranch = head.code === 0 && head.stdout.trim() === integrationBranch;
  const registered = (await git(repoRoot, ["worktree", "list", "--porcelain"]))
    .stdout;
  const isRegistered = parseWorktreeList(registered)
    .map(canonicalPath)
    .includes(canonicalPath(goalCheckout));

  let recorded = onBranch ? await readGoalBaseBranch(goalCheckout) : undefined;
  if (refExists && onBranch && isRegistered) {
    // An externally moved ref is taken as is; the checkout follows it.
    await git(goalCheckout, ["reset", "--hard", "HEAD"]);
    await git(goalCheckout, ["clean", "-fd"]);
    if (recorded === undefined) {
      recorded = (await resolveCurrentCheckout(repoRoot))?.branch;
      await recordGoalBaseBranch(goalCheckout, recorded);
    }
    return;
  }

  if (refExists) {
    await addWorktree(repoRoot, goalCheckout, { branch: integrationBranch });
    if (recorded === undefined) {
      recorded = (await resolveCurrentCheckout(repoRoot))?.branch;
    }
    await recordGoalBaseBranch(goalCheckout, recorded);
    return;
  }
  const checkout = await resolveCurrentCheckout(repoRoot);
  await addWorktree(repoRoot, goalCheckout, {
    branch: integrationBranch,
    startPoint: checkout?.commit ?? baseBranch,
  });
  await recordGoalBaseBranch(
    goalCheckout,
    checkout ? checkout.branch : baseBranch,
  );
}
