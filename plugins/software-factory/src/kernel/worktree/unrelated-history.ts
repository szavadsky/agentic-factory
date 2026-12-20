/** A merge refusal caused by two histories that share no ancestor. */

import { GitError } from "../../core/git/exec.js";

/** First unrelated-histories error in the cause chain, if any. */
export function unrelatedHistoryOf(
  err: unknown,
): UnrelatedHistoriesError | undefined {
  let current: unknown = err;
  for (let depth = 0; depth < 10 && current instanceof Error; depth++) {
    if (current instanceof UnrelatedHistoriesError) return current;
    current = current.cause;
  }
  return undefined;
}

export class UnrelatedHistoriesError extends GitError {
  constructor(
    command: string,
    code: number,
    stderr: string,
    stdout: string,
    readonly worktree: string,
    readonly ref: string,
  ) {
    super(command, code, stderr, stdout);
    this.name = "UnrelatedHistoriesError";
  }
}
