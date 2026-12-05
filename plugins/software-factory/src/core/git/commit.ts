import { GitError, git } from "./exec.js";
import {
  PrivateArtifactError,
  isPrivateArtifact,
} from "./private-artifacts.js";
import type { Repo } from "./repo.js";

/**
 * Reads the staged diff once, reporting whether it is non-empty and the
 * repo-relative paths this commit would carry that no commit may carry.
 * Deletions are excluded: a transcript that already reached history must stay
 * removable by a mechanical commit.
 */
async function stagedDiff(
  wt: string,
  env: Record<string, string> | undefined,
): Promise<{ dirty: boolean; privatePaths: string[] }> {
  const res = await git(wt, ["diff", "--cached", "--name-status", "-z"], {
    env,
  });
  const fields = res.stdout.split("\0");
  const privatePaths: string[] = [];
  let dirty = false;

  for (let i = 0; i + 1 < fields.length; ) {
    const status = fields[i++];
    if (status === undefined || status === "") break;

    const renameOrCopy = status.startsWith("R") || status.startsWith("C");
    const path = renameOrCopy ? fields[i + 1] : fields[i];
    if (path === undefined) break;
    i += renameOrCopy ? 2 : 1;

    dirty = true;
    // Renames and copies are judged by their new name.
    if (status[0] !== "D" && isPrivateArtifact(path)) {
      privatePaths.push(path);
    }
  }

  return { dirty, privatePaths: privatePaths.sort() };
}

/**
 * `git add` args staging the whole worktree except the given worktree-relative
 * dirs, left unstaged via `:(exclude)` pathspecs whatever `.gitignore` says.
 * Empty entries are skipped; with no dirs this is a plain `git add -A`.
 */
export function stageAllArgs(exclude?: readonly string[]): string[] {
  const dirs = (exclude ?? []).filter((d) => d !== "");
  if (dirs.length === 0) return ["add", "-A"];
  // `:(exclude)` refuses to run when a parent of an excluded dir is itself
  // ignored (git errors on the explicit `.` + exclude pathspec). So the
  // exclusion is tested first: dirs whose nearest existing ancestor-or-self
  // is git-ignored are already out of `git add -A` and need no exclude.
  // `commitAll` filters through `ignoredDirs` before calling this; direct
  // callers pass only non-ignored dirs.
  return ["add", "-A", "--", ".", ...dirs.map((d) => `:(exclude)${d}`)];
}

/**
 * The subset of `dirs` already ignored by git in `wt` (nearest existing
 * ancestor-or-self is ignored): `git add -A` skips them without an
 * explicit exclude, and an explicit `:(exclude)` on them would fail.
 */
export async function ignoredDirs(
  wt: string,
  dirs: readonly string[],
): Promise<Set<string>> {
  const ignored = new Set<string>();
  if (dirs.length === 0) return ignored;
  // check-ignore exits 1 when none of stdin matches; stdout still lists
  // exactly the ignored ones in both cases.
  const probe = await git(wt, ["check-ignore", "--stdin"], {
    allowFail: true,
    input: dirs.map((d) => `${d}/`).join("\n"),
  });
  const lines = new Set(
    probe.stdout
      .split("\n")
      .map((l) => l.trim().replace(/\/$/, ""))
      .filter((l) => l !== ""),
  );
  for (const dir of dirs) {
    const norm = dir.replace(/\/$/, "");
    if (lines.has(norm)) ignored.add(dir);
  }
  return ignored;
}

/**
 * Commits changes in the given worktree.
 * opts.exclude lists worktree-relative scratch dirs left unstaged via :(exclude) pathspecs, whatever .gitignore says.
 * All git writes are serialized through repo.writeLock (held only per commit).
 * Returns the new commit SHA, or null if there were no changes to commit
 * (unless allowEmpty is true or a merge is in progress, whose ancestry needs
 * the merge commit even when every conflict was resolved to HEAD's side).
 */
export async function commitAll(
  repo: Repo,
  wt: string,
  message: string,
  opts?: {
    allowEmpty?: boolean;
    paths?: string[];
    exclude?: readonly string[];
  },
): Promise<string | null> {
  return repo.writeLock.runExclusive(async () => {
    const env = repo.identityEnv();

    if (opts?.paths && opts.paths.length > 0) {
      await git(wt, ["add", "-A", "--", ...opts.paths], { env });
    } else {
      const exclude = opts?.exclude ?? [];
      const ignored = await ignoredDirs(wt, exclude);
      const live = exclude.filter((d) => !ignored.has(d));
      await git(wt, stageAllArgs(live), { env });
    }

    // The commit would carry every staged path, not only the ones this call
    // staged, so the refusal covers the whole index.
    const staged = await stagedDiff(wt, env);
    if (staged.privatePaths.length > 0) {
      throw new PrivateArtifactError(staged.privatePaths);
    }

    // A merge in progress needs its merge commit even when the resolved tree
    // matches HEAD (every conflict kept the branch side): the ancestry is the
    // record. Without it MERGE_HEAD would outlive the turn.
    const mergeHead = await git(
      wt,
      ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"],
      { allowFail: true, env },
    );
    const resolvingMerge = mergeHead.code === 0;

    if (!staged.dirty && !opts?.allowEmpty && !resolvingMerge) {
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
