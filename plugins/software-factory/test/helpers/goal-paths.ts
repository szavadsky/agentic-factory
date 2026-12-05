import path from "node:path";
import type { GoalPaths } from "../../src/kernel/types.js";

/** A goal's paths under a test's tmp dir, the one-repo shape by default. */
export function goalPaths(repoRoot: string, tmp: string): GoalPaths {
  return {
    repoRoot,
    worktreeRoot: path.join(tmp, "worktrees"),
    sessionsDir: path.join(tmp, "sessions"),
    recordsRoot: path.join(tmp, "records"),
    goalDir: path.join(tmp, "goal"),
    recordsDir: path.join(tmp, "records", "goal"),
    goalCheckout: path.join(tmp, "goal-checkout"),
    integrationBranch: "main",
    artifacts: { backend: "folder", root: path.join(tmp, "goal") },
  };
}
