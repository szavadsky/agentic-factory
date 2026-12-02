/** The repo set a repo XML manifest names, resolved against the workspace. */

import type { Repo } from "../../core/git/repo.js";
import type { GoalPaths, LaunchTarget, RepoConfig } from "./config.js";
import type { TaskFile } from "./tasks.js";

/** One `<project>` of a repo manifest, resolved to its local checkout. */
export interface ManifestProject {
  /** The manifest's project name. */
  name: string;
  /** Absolute checkout root, resolved from the workspace-relative path. */
  root: string;
  /** The branch the project starts from: its revision, else the manifest default. */
  revision?: string;
  /** Explicit primary-repo marker on a workspace manifest project. */
  primary?: boolean;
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

/** One repo's worktree inside a task's tree. */
export interface TaskTreeRepo {
  /** The backend layout's name for the repo. */
  name: string;
  /** The repo's main checkout. */
  repoRoot: string;
  /** The task worktree path. */
  path: string;
  /** The task branch checked out there. */
  branch: string;
  /** True when the call that returned this entry created the worktree. */
  created?: boolean;
}

/** One task's worktrees across the project's repos. */
export interface TaskTree {
  /** The task slug the tree belongs to. */
  slug: string;
  /** The combined parent holding this task's repo worktrees. */
  root: string;
  /** One entry per repo that has the task's worktree, primary first. */
  repos: readonly TaskTreeRepo[];
}

/**
 * What a backend's task-tree operations act on for one goal. The kernel keeps
 * branch names and start points; a backend only attaches and removes trees.
 */
export interface TaskTreeContext {
  /** Each repo's goal paths, primary first. */
  repoPaths: readonly GoalPaths[];
  /** Per-repo git handles, aligned with `repoPaths`. */
  repos: readonly Repo[];
  /** The repo config the backend's layout is read from. */
  config: RepoConfig;
  /** Launch target (`repo` or `workspace`) the backend's layout resolves against. */
  target?: LaunchTarget;
}

/**
 * A git backend: the name `gitBackEnd.name` selects, its short doc, how its
 * native layout names the project's repos, and the task trees it owns.
 */
export interface GitBackEnd {
  /** The name repo config selects. */
  readonly name: string;
  /** The short doc the multi-repo prompt note links. */
  readonly docPath: string;
  /**
   * The project's repos in the backend's layout, primary first. `target` is
   * the launch target (`repo` or `workspace`); `layoutPath` is relative to it.
   */
  resolveRepos(
    target: LaunchTarget | string,
    layoutPath: string,
  ): readonly GitBackEndRepo[];
  /**
   * Attaches one worktree per repo to the task's already-created branches,
   * removing a stale directory at a tree path. Never picks a start point: a
   * repo whose task branch the kernel did not create is left without a tree.
   */
  createTaskTree(ctx: TaskTreeContext, task: TaskFile): Promise<TaskTree>;
  /** Every task tree of this goal's tasks, primary first inside each tree. */
  listTaskTrees(ctx: TaskTreeContext): Promise<readonly TaskTree[]>;
  /** Removes a task's tree in every repo, keeping its branches; idempotent. */
  removeTaskTree(
    ctx: TaskTreeContext,
    task: Pick<TaskFile, "slug">,
  ): Promise<void>;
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
