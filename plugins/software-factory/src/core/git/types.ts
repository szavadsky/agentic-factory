/** Shapes the git helpers hand back to their callers. */

/** One entry of `git status --porcelain -z`. */
export interface StatusEntry {
  /** Two-letter porcelain code, e.g. " M", "??", "UU", "R ". */
  code: string;
  /** Repo-relative path (rename target for R/C entries). */
  path: string;
  /** Rename source for R/C entries. */
  from?: string;
}

/** Branch, head and entries from one `git status --porcelain=v2 --branch` read; a detached or unborn head reads as the old `rev-parse` strings (`HEAD`). */
export interface BranchStatus {
  branch: string;
  head: string;
  entries: StatusEntry[];
}

/** One block of `git worktree list --porcelain`. */
export interface WorktreeEntry {
  /** Absolute worktree path. */
  path: string;
  /** Full ref checked out there (`refs/heads/...`); absent when detached. */
  branch?: string;
  /** True for a detached worktree. */
  detached: boolean;
}

/** One completed git invocation's captured streams and exit code. */
export interface GitResult {
  stdout: string;
  stderr: string;
  code: number;
  /** Bytes the bounded capture dropped from the middle of stdout/stderr accumulation; absent when complete. Callers consuming stdout as evidence must treat a present value as incomplete output, never as the full result. */
  outputDroppedBytes?: number;
}

/** Conflict state of a worktree, split by how each conflict surfaced. */
export interface WorktreeConflicts {
  /** Repo-relative paths with unmerged status entries. */
  unmerged: string[];
  /** Repo-relative paths whose contents contain conflict markers. */
  markers: string[];
}

/** Resolved repo-local `info/exclude` target for a file under a work tree. */
export interface GitExcludeEntry {
  /** This worktree's own git directory. */
  gitDir: string;
  /** True when this checkout is a linked worktree beside the main clone. */
  linked: boolean;
  /** The clone's shared `info/exclude` file. */
  excludeFile: string;
  /** Anchored gitignore-syntax pattern hiding the target file. */
  line: string;
}
