/** The grove layout and `gw list` shapes shared by the backend's modules. */

import type { GitBackEndRepo } from "../types.js";

/** One parsed grove layout with its repo_dirs resolved against the repo root. */
export interface GroveLayout {
  /** The layout file the findings name. */
  file: string;
  /** The parsed file, so rendering keeps every grove key it declared. */
  raw: Record<string, unknown>;
  /** Absolute scan directories, in declaration order. */
  repoDirs: readonly string[];
  /** The preset's repos, primary first. */
  repos: readonly GitBackEndRepo[];
}

interface ListedWorktree {
  repoName: string;
  sourceRepo: string;
  path: string;
  branch: string;
}

/** One workspace as `gw list -o json` reports it. */
export interface ListedWorkspace {
  name: string;
  path: string;
  branch: string;
  repos: readonly ListedWorktree[];
}
