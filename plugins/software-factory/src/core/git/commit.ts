import { GitError, git } from "./exec.js";
import {
  PrivateArtifactError,
  isPrivateArtifact,
} from "./private-artifacts.js";
import type { Repo } from "./repo.js";

/**
 * Repo-relative paths this commit would carry that no commit may carry.
 * Deletions are excluded: a transcript that already reached history must stay
 * removable by a mechanical commit.
 */
async function stagedPrivatePaths(
  wt: string,
  env: Record<string, string> | undefined,
): Promise<string[]> {
  const res = await git(
    wt,
    ["diff", "--cached", "--name-only", "-z", "--diff-filter=d"],
    { env },
  );
  return res.stdout
    .split("\0")
    .filter((rel) => rel !== "" && isPrivateArtifact(rel))
    .sort();
}

/**
 * Commits changes in the given worktree.
 * All git writes are serialized through repo.writeLock (held only per commit).
 * Returns the new commit SHA, or null if there were no changes to commit
 * (unless allowEmpty is true or a merge is in progress, whose ancestry needs
 * the merge commit even when every conflict was resolved to HEAD's side).
 */
export async function commitAll(
  repo: Repo,
  wt: string,
  message: string,
  opts?: { allowEmpty?: boolean; paths?: string[] },
): Promise<string | null> {
  return repo.writeLock.runExclusive(async () => {
    const env = repo.identityEnv();

    if (opts?.paths && opts.paths.length > 0) {
      await git(wt, ["add", "-A", "--", ...opts.paths], { env });
    } else {
      await git(wt, ["add", "-A"], { env });
    }

    // The commit would carry every staged path, not only the ones this call
    // staged, so the refusal covers the whole index.
    const refused = await stagedPrivatePaths(wt, env);
    if (refused.length > 0) throw new PrivateArtifactError(refused);

    const diffCheck = await git(wt, ["diff", "--cached", "--quiet"], {
      allowFail: true,
      env,
    });
    // A merge in progress needs its merge commit even when the resolved tree
    // matches HEAD (every conflict kept the branch side): the ancestry is the
    // record. Without it MERGE_HEAD would outlive the turn.
    const mergeHead = await git(
      wt,
      ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"],
      { allowFail: true, env },
    );
    const resolvingMerge = mergeHead.code === 0;

    if (diffCheck.code === 0 && !opts?.allowEmpty && !resolvingMerge) {
      return null;
    }

    const commitArgs = ["commit", "-m", message];
    if (opts?.allowEmpty || resolvingMerge) {
      commitArgs.push("--allow-empty");
    }

    await git(wt, commitArgs, { env });
    const headRes = await git(wt, ["rev-parse", "HEAD"], { env });
    return headRes.stdout.trim();
  });
}

/**
 * Checks whether commit `a` is an ancestor of commit `b`.
 */
export async function isAncestor(
  wt: string,
  a: string,
  b: string,
): Promise<boolean> {
  const res = await git(wt, ["merge-base", "--is-ancestor", a, b], {
    allowFail: true,
  });
  if (res.code === 0) return true;
  if (res.code === 1) return false;
  throw new GitError(
    `merge-base --is-ancestor ${a} ${b}`,
    res.code,
    res.stderr,
    res.stdout,
  );
}
