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
