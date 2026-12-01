/** The repo set the selected git backend's layout names, resolved for one goal. */

import path from "node:path";
import type { ConfigBundle, GoalPaths, GoalRepoSet } from "../types.js";
import { gitBackEndByName } from "./git-backend.js";
import { ConfigError, configFilePaths } from "./load.js";
import { resolveGoalPaths, resolveRoots } from "./paths.js";

/**
 * A sibling repo's goal paths. The goal's artifacts, sessions and kernel
 * records stay in the primary repo, so only this repo's roots and checkout
 * move.
 */
function siblingPaths(
  configs: ConfigBundle,
  root: string,
  goal: string,
  primary: GoalPaths,
): GoalPaths {
  const roots = resolveRoots(configs, root);
  return {
    repoRoot: roots.repoRoot,
    worktreeRoot: roots.worktreeRoot,
    sessionsDir: primary.sessionsDir,
    recordsRoot: primary.recordsRoot,
    goalDir: primary.goalDir,
    recordsDir: primary.recordsDir,
    goalCheckout: path.join(roots.worktreeRoot, goal),
    integrationBranch: primary.integrationBranch,
    artifacts: primary.artifacts,
  };
}

/**
 * The goal's paths in every repo of the project, the primary repo first.
 * Without a multirepo backend the project is the one repo the config was
 * loaded from, so the single accessors stay the whole story.
 */
export function resolveGoalRepos(
  configs: ConfigBundle,
  repoRoot: string,
  goal: string,
): GoalRepoSet {
  const paths = resolveGoalPaths(configs, repoRoot, goal);
  const selection = configs.repo.gitBackEnd;
  if (selection === undefined || selection === "git") {
    return { paths, repoPaths: [paths] };
  }
  const backend = gitBackEndByName(selection.name);
  if (backend === undefined) {
    throw new ConfigError([
      {
        file: configs.files?.repo ?? configFilePaths(paths.repoRoot).repo,
        key: "gitBackEnd",
        message: `unknown git backend "${selection.name}"`,
      },
    ]);
  }
  return {
    paths,
    repoPaths: [
      paths,
      ...backend
        .resolveRepos(paths.repoRoot, selection.layout)
        .filter((repo) => repo.root !== paths.repoRoot)
        .map((repo) => siblingPaths(configs, repo.root, goal, paths)),
    ],
  };
}
