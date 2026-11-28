/** The repo-set worktree text every task prompt reads. */

import { repositoryId } from "./config/paths.js";
import type { KernelRuntime } from "./types.js";
import { repoTaskWorktreePath } from "./worktree/names.js";

/**
 * Every repo's task worktree as `<repo id>: <path>`, comma-separated. Empty on
 * a one-repo project, whose single `worktree` line already names the only tree.
 */
export function repoWorktreesText(
  runtime: KernelRuntime,
  slug: string,
): string {
  if ((runtime.repoPaths?.length ?? 0) <= 1) return "";
  return runtime.repoPaths
    .map(
      (paths) =>
        `\`${repositoryId(paths.repoRoot)}\`: \`${repoTaskWorktreePath(runtime, slug, paths)}\``,
    )
    .join(", ");
}
