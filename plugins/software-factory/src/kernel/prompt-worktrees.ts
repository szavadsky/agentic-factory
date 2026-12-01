/** The repo-set worktree text every task prompt reads. */

import { gitBackEndByName } from "./config/git-backend.js";
import { repositoryId } from "./config/paths.js";
import type { KernelRuntime, RepoConfig } from "./types.js";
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

/**
 * The one-line multirepo cwd note: the backend that supports the checkout and
 * its short doc. Empty on a one-repo project, whose cwd is that repo alone.
 */
export function multirepoNote(selection: RepoConfig["gitBackEnd"]): string {
  if (selection === undefined || selection === "git") return "";
  const backend = gitBackEndByName(selection.name);
  if (backend === undefined)
    throw new Error(`unknown git backend "${selection.name}"`);
  return `cwd is a multirepo checkout supported by \`${backend.name}\`; see \`${backend.docPath}\` for details`;
}
