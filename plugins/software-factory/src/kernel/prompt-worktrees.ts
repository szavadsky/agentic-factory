/** The repo-set worktree text every task prompt reads. */

import { gitBackEndFor } from "./config/git-backend.js";
import { repositoryId } from "./config/paths.js";
import type { KernelRuntime, RepoConfig, TaskTreeRepo } from "./types.js";
import { repoTaskWorktreePath } from "./worktree/names.js";

/**
 * Every repo's task worktree as `<repo id>: <path>`, comma-separated. Empty on
 * a one-repo project, whose single `worktree` line already names the only tree.
 * `repos` is the tree a backend actually made; the kernel's path layout is the
 * fallback for callers that hold only a slug.
 */
export function repoWorktreesText(
  runtime: KernelRuntime,
  slug: string,
  repos?: readonly Pick<TaskTreeRepo, "repoRoot" | "path">[],
): string {
  if ((runtime.repoPaths?.length ?? 0) <= 1) return "";
  const entries =
    repos && repos.length > 0
      ? repos
      : runtime.repoPaths.map((paths) => ({
          repoRoot: paths.repoRoot,
          path: repoTaskWorktreePath(runtime, slug, paths),
        }));
  return entries
    .map((entry) => `\`${repositoryId(entry.repoRoot)}\`: \`${entry.path}\``)
    .join(", ");
}

/**
 * The one-line multirepo cwd note: the backend that supports the checkout and
 * its short doc. Empty on a one-repo project, whose cwd is that repo alone.
 */
export function multirepoNote(selection: RepoConfig["gitBackEnd"]): string {
  const backend = gitBackEndFor(selection);
  if (backend === undefined) return "";
  return `cwd is a multirepo checkout supported by \`${backend.name}\`; see \`${backend.docPath}\` for details`;
}
