import fs from "node:fs";
import path from "node:path";
import { GitError, git } from "./exec.js";
import {
  conflictMarkerFiles,
  unmergedFiles,
  WorktreeConflictError,
} from "./merge.js";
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
): Promise<{
  dirty: boolean;
  privatePaths: string[];
  changedPaths: string[];
}> {
  const res = await git(wt, ["diff", "--cached", "--name-status", "-z"], {
    env,
  });
  const fields = res.stdout.split("\0");
  const privatePaths: string[] = [];
  const changedPaths: string[] = [];
  let dirty = false;

  for (let i = 0; i + 1 < fields.length; ) {
    const status = fields[i++];
    if (status === undefined || status === "") break;

    const renameOrCopy = status.startsWith("R") || status.startsWith("C");
    const path = renameOrCopy ? fields[i + 1] : fields[i];
    if (path === undefined) break;
    i += renameOrCopy ? 2 : 1;

    dirty = true;
    if (status[0] !== "D") changedPaths.push(path);
    // Renames and copies are judged by their new name.
    if (status[0] !== "D" && isPrivateArtifact(path)) {
      privatePaths.push(path);
    }
  }

  return {
    dirty,
    privatePaths: privatePaths.sort(),
    changedPaths: changedPaths.sort(),
  };
}

function normalizeDir(dir: string): string {
  return dir.replace(/^(?:\.\/+)+/, "").replace(/\/+$/, "");
}

/**
 * `git add` args staging the whole worktree except the given worktree-relative
 * dirs, left unstaged via `:(exclude)` pathspecs. Empty entries are skipped;
 * with no dirs this is a plain `git add -A`.
 */
function stageAllArgs(exclude?: readonly string[]): string[] {
  const dirs = (exclude ?? []).filter((d) => d !== "");
  if (dirs.length === 0) return ["add", "-A"];
  // `:(exclude)` refuses to run when a parent of an excluded dir is itself
  // ignored (git errors on the explicit `.` + exclude pathspec). So the
  // exclusion is tested first via `unignoredExcludeDirs` (`--no-index`):
  // ignored dirs are already out of `git add -A` and need no exclude.
  return ["add", "-A", "--", ".", ...dirs.map((d) => `:(exclude)${d}`)];
}

/**
 * Returns the subset of normalized `dirs` not ignored in `wt` according to
 * gitignore rules (`--no-index`). Git rejects `:(exclude)<dir>` when `<dir>`
 * is already ignored, while index-aware `check-ignore` misses ignored dirs
 * that happen to hold a tracked file.
 */
async function unignoredExcludeDirs(
  wt: string,
  dirs: readonly string[],
  env?: Record<string, string>,
): Promise<string[]> {
  if (dirs.length === 0) return [];
  const res = await git(wt, ["check-ignore", "--no-index", "--stdin", "-z"], {
    allowFail: true,
    env,
    input: `${dirs.map((d) => `${d}/`).join("\0")}\0`,
  });
  if (res.code !== 0) return [...dirs];
  const ignored = new Set(
    res.stdout
      .split("\0")
      .map((d) => d.replace(/\/+$/, ""))
      .filter(Boolean),
  );
  return dirs.filter((d) => !ignored.has(d));
}

/**
 * The subset of explicit `paths` `git add` accepts: git errors on a pathspec
 * naming an ignored path or one that matches nothing, so those are dropped
 * (an ignored path is never staged; an absent path has nothing to stage).
 * A tracked file stays even when ignored, so a deletion still stages.
 */
async function stageablePaths(
  wt: string,
  paths: readonly string[],
  env?: Record<string, string>,
): Promise<{ add: string[]; updateTracked: string[] }> {
  // `--no-index`: index-aware check-ignore misses an ignored directory that
  // holds a tracked file, which `git add` still rejects.
  const ignoredRes = await git(
    wt,
    ["check-ignore", "--no-index", "--stdin", "-z"],
    { allowFail: true, env, input: `${paths.join("\0")}\0` },
  );
  const ignored = new Set(ignoredRes.stdout.split("\0").filter(Boolean));
  const tracked = new Set(
    (await git(wt, ["ls-files", "-z", "--", ...paths], { env })).stdout
      .split("\0")
      .filter(Boolean),
  );
  const present = (p: string) =>
    fs.existsSync(path.join(wt, p)) ||
    [...tracked].some((t) => t === p || t.startsWith(`${p}/`));
  return {
    add: paths.filter((p) => !ignored.has(p) && present(p)),
    // `git add -A` refuses these (e.g. under an ignored directory); `-u`
    // stages their edits and deletions without pulling in ignored files.
    updateTracked: paths.filter((p) => ignored.has(p) && tracked.has(p)),
  };
}

/**
 * Stages the worktree except the given worktree-relative scratch dirs.
 * Only unignored scratch dirs get `:(exclude)` pathspecs (git exits 1 on
 * `:(exclude)` under an ignored parent), and every scratch dir is unstaged
 * afterwards so tracked files inside ignored scratch dirs never enter a commit.
 */
export async function stageAll(
  wt: string,
  exclude?: readonly string[],
  opts?: { env?: Record<string, string>; allowFail?: boolean },
): Promise<void> {
  const dirs = [
    ...new Set(
      (exclude ?? []).map(normalizeDir).filter((d) => d !== "" && d !== "."),
    ),
  ];
  if (dirs.length === 0) {
    await git(wt, ["add", "-A"], opts);
    return;
  }
  const toExclude = await unignoredExcludeDirs(wt, dirs, opts?.env);
  const args = stageAllArgs(toExclude);
  const res = await git(wt, args, { ...opts, allowFail: true });
  if (res.code !== 0) {
    if (!opts?.allowFail) {
      throw new GitError(args.join(" "), res.code, res.stderr, res.stdout);
    }
    return;
  }
  await git(wt, ["reset", "-q", "--", ...dirs], opts);
}

/**
 * Commits changes in the given worktree.
 * Refuses when there are unmerged entries, or when staged changes carry
 * conflict markers.
 * opts.exclude lists worktree-relative scratch dirs left unstaged (via :(exclude) when unignored, or gitignore skip + reset when ignored).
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
    const unmerged = await unmergedFiles(wt);
    if (unmerged.length > 0) {
      throw new WorktreeConflictError("commit", { unmerged, markers: [] });
    }

    if (opts?.paths && opts.paths.length > 0) {
      const { add, updateTracked } = await stageablePaths(wt, opts.paths, env);
      if (add.length > 0) await git(wt, ["add", "-A", "--", ...add], { env });
      if (updateTracked.length > 0)
        await git(wt, ["add", "-u", "--", ...updateTracked], { env });
    } else {
      await stageAll(wt, opts?.exclude, { env });
    }
    const staged = await stagedDiff(wt, env);
    if (staged.privatePaths.length > 0) {
      throw new PrivateArtifactError(staged.privatePaths);
    }
    const markers = await conflictMarkerFiles(wt, staged.changedPaths);
    if (markers.length > 0) {
      throw new WorktreeConflictError("commit", { unmerged: [], markers });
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

    // The message rides stdin so an unbounded changeSummary cannot exceed the
    // Windows argv cap (no `-m` text on the command line).
    const commitArgs = ["commit", "-F", "-"];
    if (opts?.allowEmpty || resolvingMerge) {
      commitArgs.push("--allow-empty");
    }

    await git(wt, commitArgs, { env, input: message });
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
