import { lostGoalChanges } from "../../src/kernel/worktree/lost-goal-changes.js";
import { syncBranch } from "../../src/kernel/worktree/sync.js";

/** The minimal runtime `syncBranch` reads: goal paths and the repo identity. */
export function syncBranchRuntime(integrationBranch: string, root: string) {
  return {
    paths: { repoRoot: root, integrationBranch },
    repo: { identityEnv: () => ({}) },
  } as unknown as Parameters<typeof syncBranch>[0];
}

/**
 * Syncs a task worktree whose branch already holds `main`'s head, then lists
 * the goal changes its tree lost: the sync itself never judges them.
 */
export async function syncAndListLost(root: string, worktree: string) {
  const sync = await syncBranch(syncBranchRuntime("main", root), worktree);
  if (sync.kind !== "current")
    throw new Error(`expected a current branch, got ${sync.kind}`);
  const lost = await lostGoalChanges(worktree, sync.head, sync.commit);
  return {
    head: sync.head,
    commit: sync.commit,
    lost: lost.map((change) => change.path),
  };
}
