/** The worktree public surface; the implementation is split under `worktree/`. */

export {
  BaseFollowConflictError,
  branchExists,
  integrationHead,
  prepareIntegrationCheckout,
  removeMergeScratch,
  removeMergeScratches,
  repoFor,
  resetMergeScratch,
  treeSha,
} from "./worktree/checkout.js";
export { mergeRef } from "./worktree/merge-ref.js";
export {
  claimMergeScratchSlot,
  MERGE_SCRATCH_SLOTS,
  releaseMergeScratchSlot,
} from "./worktree/merge-slots.js";
export { addWorktree } from "./worktree/add.js";
export { settleTaskBranches } from "./worktree/heal.js";
export {
  cutScratchPath,
  cutScratchRoot,
  goalHeadScratchPath,
  goalHeadScratchRoot,
  mergeScratchRoot,
  repoTaskWorktreePath,
  taskBranchName,
  taskBranchNameIfKnown,
  taskWorktreesRoot,
  testerScratchPath,
  testerScratchRoot,
} from "./worktree/names.js";
export { removeWorktree } from "./worktree/remove.js";
export { sweepWorktrees } from "./worktree/sweep.js";
export { reclaimTaskTree } from "./worktree/reclaim.js";
export {
  isGoalBranchLanded,
  removeLandedGoalWorktrees,
} from "./worktree/goal-cleanup.js";
export { pruneLandedAndLeftoverGoalWorktrees } from "./worktree/goal-leftover-prune.js";
export { syncTaskRepos } from "./worktree/sync.js";
export { ensureTaskWorktree } from "./worktree/task.js";
export {
  captureIntegrationHeads,
  ensuredHeadTreeTuple,
  headSha,
  headTreePair,
  headTreeTuple,
  mergeTreeTuple,
  taskRepoWorktrees,
  taskTreeTuple,
} from "./worktree/trees.js";
export type {
  BranchSync,
  EnsuredWorktree,
  RepoBranchSync,
} from "./worktree/types.js";
