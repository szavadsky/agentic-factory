import type { syncBranch } from "../../src/kernel/worktree/sync.js";

/** The minimal runtime `syncBranch` reads: goal paths and the repo identity. */
export function syncBranchRuntime(integrationBranch: string, root: string) {
  return {
    paths: { repoRoot: root, integrationBranch },
    repo: { identityEnv: () => ({}) },
  } as unknown as Parameters<typeof syncBranch>[0];
}
