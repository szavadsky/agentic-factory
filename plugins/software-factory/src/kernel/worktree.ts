/** The worktree and containment public surface; the implementation is split under `worktree/`. */

export type { EnsuredWorktree } from "./worktree/types.js";
export {
  BaseFollowConflictError,
  branchExists,
  integrationHead,
  mergeRef,
  prepareIntegrationCheckout,
  removeMergeScratch,
  removeMergeScratches,
  repoFor,
  resetMergeScratch,
  resetWorktreeToCommit,
  treeSha,
} from "./worktree/checkout.js";
export {
  mergeScratchRoot,
  repoTaskWorktreePath,
  taskBranchName,
  taskWorktreesRoot,
} from "./worktree/names.js";
export { sweepWorktrees } from "./worktree/sweep.js";
export { ensureTaskWorktree, headSha, headTreePair } from "./worktree/task.js";
export { syncTaskRepos } from "./worktree/sync.js";
export type { BranchSync, RepoBranchSync } from "./worktree/types.js";
export {
  ensuredHeadTreeTuple,
  headTreeTuple,
  mergeTreeTuple,
  taskRepoWorktrees,
  taskTreeTuple,
} from "./worktree/trees.js";
export {
  containmentSnapshot,
  containmentViolation,
} from "./worktree/containment-checks.js";
