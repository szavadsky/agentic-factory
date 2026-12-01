/** The repo set a repo XML manifest names, resolved against the workspace. */

import type { GoalPaths } from "./config.js";

/** One `<project>` of a repo manifest, resolved to its local checkout. */
export interface ManifestProject {
  /** The manifest's project name. */
  name: string;
  /** Absolute checkout root, resolved from the workspace-relative path. */
  root: string;
  /** The branch the project starts from: its revision, else the manifest default. */
  revision?: string;
}

/** A repo manifest parsed against the manifest repo's workspace. */
export interface RepoManifest {
  /** The parent directory every project path resolves under. */
  workspaceRoot: string;
  /** The projects in manifest order. */
  projects: readonly ManifestProject[];
}

/** One repo a git backend's layout resolves to. */
export interface GitBackEndRepo {
  /** The layout's name for the repo. */
  name: string;
  /** Absolute checkout root. */
  root: string;
  /** The branch this repo starts from, when the layout names one. */
  revision?: string;
}

/**
 * A git backend: the name `gitBackEnd.name` selects, its short doc and how its
 * native layout names the project's repos.
 */
export interface GitBackEnd {
  /** The name repo config selects. */
  readonly name: string;
  /** The short doc the multi-repo prompt note links. */
  readonly docPath: string;
  /**
   * The project's repos in the backend's layout, primary first. `repoRoot` is
   * the primary checkout; `layoutPath` is repo-relative.
   */
  resolveRepos(repoRoot: string, layoutPath: string): readonly GitBackEndRepo[];
}

/**
 * The goal's paths in every repo of the project. Every entry names the same
 * goal artifacts and sessions (single-homed in the primary repo); only the
 * repo root, worktree root and goal checkout differ.
 */
export interface GoalRepoSet {
  /** The primary repo's goal paths; the one-repo alias and index 0 of `repoPaths`. */
  paths: GoalPaths;
  /** One entry per repo, the primary repo first. */
  repoPaths: readonly GoalPaths[];
}
