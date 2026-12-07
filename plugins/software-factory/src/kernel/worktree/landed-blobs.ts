/** Multi-commit squash landing detection by touched-file blob comparison. */

import { git } from "../../core/git/exec.js";

/** Paths the branch changed since its merge-base with `base`; renames count both sides. */
async function branchTouchedPaths(
  repoRoot: string,
  branch: string,
  base: string,
): Promise<{ mergeBase: string; paths: string[] } | undefined> {
  const mb = await git(repoRoot, ["merge-base", branch, base], {
    allowFail: true,
  });
  const mergeBase = mb.stdout.trim();
  if (mb.code !== 0 || mergeBase === "") return undefined;
  const diff = await git(
    repoRoot,
    ["diff", "--name-only", "-z", "--no-renames", mergeBase, branch],
    { allowFail: true, stripNewline: false },
  );
  if (diff.code !== 0) return undefined;
  const paths = diff.stdout.split("\0").filter((p) => p !== "");
  return paths.length === 0 ? undefined : { mergeBase, paths };
}

/** Mode and blob per path at `rev`; an absent path has no entry. */
async function blobsAt(
  repoRoot: string,
  rev: string,
  paths: string[],
): Promise<string | undefined> {
  const res = await git(
    repoRoot,
    ["--literal-pathspecs", "ls-tree", "-r", "-z", rev, "--", ...paths],
    { allowFail: true, stripNewline: false },
  );
  if (res.code !== 0) return undefined;
  return res.stdout
    .split("\0")
    .filter((entry) => entry !== "")
    .sort()
    .join("\0");
}

/**
 * True when some commit in merge-base..base carries the branch tip's blobs over
 * every path the branch touched (absent == absent): a multi-commit squash that
 * per-commit cherry cannot see. The path set is the branch side only; main's
 * own changes would pollute a symmetric union. Base tip is the fast path, then
 * the commits touching those paths.
 */
export async function touchedBlobsLanded(
  repoRoot: string,
  branch: string,
  base: string,
): Promise<boolean> {
  const touched = await branchTouchedPaths(repoRoot, branch, base);
  if (touched === undefined) return false;
  const want = await blobsAt(repoRoot, branch, touched.paths);
  if (want === undefined) return false;
  if ((await blobsAt(repoRoot, base, touched.paths)) === want) return true;
  const log = await git(
    repoRoot,
    [
      "--literal-pathspecs",
      "rev-list",
      `${touched.mergeBase}..${base}`,
      "--",
      ...touched.paths,
    ],
    { allowFail: true },
  );
  if (log.code !== 0) return false;
  for (const commit of log.stdout.split("\n").filter((c) => c !== "")) {
    if ((await blobsAt(repoRoot, commit, touched.paths)) === want) return true;
  }
  return false;
}
