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

/**
 * The goal's paths in every repo of the project. Every entry names the same
 * goal artifacts and sessions (single-homed in the manifest repo); only the
 * repo root, worktree root and goal checkout differ.
 */
export interface GoalRepoSet {
  /** The manifest repo's goal paths; the one-repo alias and index 0 of `repoPaths`. */
  paths: GoalPaths;
  /** One entry per repo, the manifest repo first. */
  repoPaths: readonly GoalPaths[];
}
