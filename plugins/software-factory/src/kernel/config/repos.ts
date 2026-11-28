/** The repo set named by the repo config's manifest, resolved for one goal. */

import path from "node:path";
import type { ConfigBundle, GoalPaths, GoalRepoSet } from "../types.js";
import { resolveRepoManifest } from "./manifest.js";
import { resolveGoalPaths, resolveRoots } from "./paths.js";

/**
 * A sibling repo's goal paths. The goal's artifacts, sessions and kernel
 * records stay in the manifest repo, so only this repo's roots and checkout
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
 * The goal's paths in every repo of the project, manifest repo first. Without
 * a manifest the project is the one repo the config was loaded from, so the
 * single accessors stay the whole story.
 */
export function resolveGoalRepos(
  configs: ConfigBundle,
  repoRoot: string,
  goal: string,
): GoalRepoSet {
  const paths = resolveGoalPaths(configs, repoRoot, goal);
  const manifest = configs.repo.manifest;
  if (manifest === undefined) return { paths, repoPaths: [paths] };
  const resolved = resolveRepoManifest(
    path.resolve(paths.repoRoot, manifest),
    paths.repoRoot,
  );
  return {
    paths,
    repoPaths: [
      paths,
      ...resolved.projects
        .filter((project) => project.root !== paths.repoRoot)
        .map((project) => siblingPaths(configs, project.root, goal, paths)),
    ],
  };
}
