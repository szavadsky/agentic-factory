/** The repo set the selected git backend's layout names, resolved for one goal. */

import path from "node:path";
import type {
  ConfigBundle,
  GoalPaths,
  GoalRepoSet,
  LaunchTarget,
} from "../types.js";
import { gitBackEndByName } from "./git-backend.js";
import { asLaunchTarget, ConfigError, configFilePaths } from "./load.js";
import { repositoryId, resolveGoalPaths, resolveRoots } from "./paths.js";

/**
 * A sibling repo's goal paths. The goal's artifacts, sessions and kernel
 * records stay in the launch primary, so only this repo's roots and checkout
 * move.
 */
function siblingPaths(
  configs: ConfigBundle,
  root: string,
  goal: string,
  primary: GoalPaths,
  target: LaunchTarget,
): GoalPaths {
  const resolved = path.resolve(root);
  const worktreeRoot =
    target.kind === "workspace" || configs.run.worktreeRoot
      ? path.join(path.dirname(primary.worktreeRoot), repositoryId(resolved))
      : resolveRoots(configs, resolved).worktreeRoot;
  return {
    repoRoot: resolved,
    worktreeRoot,
    sessionsDir: primary.sessionsDir,
    recordsRoot: primary.recordsRoot,
    goalDir: primary.goalDir,
    recordsDir: primary.recordsDir,
    goalCheckout: path.join(worktreeRoot, goal),
    integrationBranch: primary.integrationBranch,
    artifacts: primary.artifacts,
  };
}

/**
 * The goal's paths in every repo of the project, the primary repo first.
 * Without a multirepo backend the project is the one repo the config was
 * loaded from; in `workspace` kind a multirepo backend is required and its
 * resolved primary repo supplies `paths.repoRoot` while `repositoryId` keys
 * the primary worktree root off `target.root`.
 */
export function resolveGoalRepos(
  configs: ConfigBundle,
  targetOrRoot: LaunchTarget | string,
  goal: string,
): GoalRepoSet {
  const target = asLaunchTarget(targetOrRoot);
  const basePaths = resolveGoalPaths(configs, target, goal);
  const selection = configs.repo.gitBackEnd;
  const repoConfigFile = configs.files?.repo ?? configFilePaths(target).repo;
  if (selection === undefined || selection === "git") {
    if (target.kind === "workspace") {
      throw new ConfigError([
        {
          file: repoConfigFile,
          key: "gitBackEnd",
          message: `workspace launch requires a multirepo gitBackEnd (repo-xml or grove); "${target.root}" is not a git repository`,
        },
      ]);
    }
    return { paths: basePaths, repoPaths: [basePaths] };
  }
  const backend = gitBackEndByName(selection.name);
  if (backend === undefined) {
    throw new ConfigError([
      {
        file: repoConfigFile,
        key: "gitBackEnd",
        message: `unknown git backend "${selection.name}"`,
      },
    ]);
  }
  const repos = backend.resolveRepos(target, selection.layout);
  const primaryRoot = repos[0]?.root ?? target.root;
  const paths: GoalPaths =
    target.kind === "workspace"
      ? { ...basePaths, repoRoot: path.resolve(primaryRoot) }
      : basePaths;
  return {
    paths,
    repoPaths: [
      paths,
      ...repos
        .filter((repo) => path.resolve(repo.root) !== paths.repoRoot)
        .map((repo) => siblingPaths(configs, repo.root, goal, paths, target)),
    ],
  };
}
