/** Whether a merge result preserves the implement branch's diff. */

import { basename } from "node:path";

import { git } from "../../core/git/exec.js";
import { makeCause } from "../cause.js";
import type { GoalPaths, KernelRuntime, TaskFile } from "../types.js";
import { failMerge } from "./merge.js";
import type { SquashOutcome } from "./types.js";

/** Path to mode and blob OID for every entry of one tree (`git ls-tree -r -z`). */
async function treeBlobs(
  repoRoot: string,
  tree: string,
): Promise<Map<string, string>> {
  const res = await git(repoRoot, ["ls-tree", "-r", "-z", tree]);
  const blobs = new Map<string, string>();
  for (const entry of res.stdout.split("\0")) {
    if (!entry) continue;
    const tab = entry.indexOf("\t");
    const meta = entry.slice(0, tab).split(" ");
    blobs.set(entry.slice(tab + 1), `${meta[0]} ${meta.at(-1)!}`);
  }
  return blobs;
}

/** Rename map old to new for a tree diff (`git diff --name-status -M -z`). */
async function renames(
  repoRoot: string,
  from: string,
  to: string,
): Promise<Map<string, string>> {
  const res = await git(
    repoRoot,
    ["diff", "--name-status", "-M", "-z", from, to],
    { allowFail: true },
  );
  const tokens = res.stdout.split("\0");
  const map = new Map<string, string>();
  for (let i = 0; i < tokens.length; i += 1) {
    const status = tokens[i]!;
    if (!status) continue;
    if (status.startsWith("R")) {
      map.set(tokens[i + 1]!, tokens[i + 2]!);
      i += 2;
    } else {
      i += 1;
    }
  }
  return map;
}

interface TreeSet {
  base: Map<string, string>;
  head: Map<string, string>;
  branch: Map<string, string>;
  result: Map<string, string>;
  headRenames: Map<string, string>;
  branchRenames: Map<string, string>;
}

/**
 * Whether the merge kept the implement branch's change to one base path,
 * judged at the path the merge carries the file under: either side's
 * rename moves it, a rename-only branch change keeps whatever blob the
 * merge carries at the new path, and a blend differing from the head and
 * base versions alike keeps both sides' changes.
 */
function basePathDropped(trees: TreeSet, path: string): boolean {
  const baseOid = trees.base.get(path);
  const branchPath = trees.branchRenames.get(path) ?? path;
  const branchOid = trees.branch.get(branchPath);
  if (branchOid === baseOid && branchPath === path) return false;
  const headPath = trees.headRenames.get(path) ?? path;
  const resultPath = headPath !== path ? headPath : branchPath;
  const resultOid = trees.result.get(resultPath);
  if (resultOid === branchOid) return false;
  if (branchOid === baseOid && branchPath !== path)
    return resultOid === undefined;
  const headOid = trees.head.get(headPath);
  const bothTouched = headOid !== baseOid || headPath !== path;
  return !(
    resultOid !== undefined &&
    bothTouched &&
    resultOid !== headOid &&
    resultOid !== baseOid
  );
}

/** Whether the merge kept a path the implement branch added outside a rename. */
function addedPathDropped(trees: TreeSet, path: string): boolean {
  const resultOid = trees.result.get(path);
  if (resultOid === trees.branch.get(path)) return false;
  const headOid = trees.head.get(path);
  return !(
    resultOid !== undefined &&
    headOid !== undefined &&
    resultOid !== headOid
  );
}

/**
 * The tree git's own three-way merge of `head` and `branch` against
 * `base` produces, or null when git cannot merge them cleanly
 * (`git merge-tree --write-tree -z` names the tree before the first NUL).
 */
async function mergedTree(
  repoRoot: string,
  base: string,
  head: string,
  branch: string,
): Promise<string | null> {
  const res = await git(
    repoRoot,
    ["merge-tree", "--write-tree", "-z", `--merge-base=${base}`, head, branch],
    { allowFail: true },
  );
  if (res.code !== 0) return null;
  const oid = res.stdout.split("\0")[0]?.trim() ?? "";
  return /^[0-9a-f]{40,64}$/.test(oid) ? oid : null;
}

/**
 * Paths where the result's entry differs from the tree git itself merges
 * `head` and `branch` into, over the paths the branch changed against
 * `base`, each judged at the path the merge carries it under and reported
 * at the branch's path. Null when git cannot merge the two sides cleanly;
 * the squash refuses those merges itself, so callers fall back to judging
 * blob versions directly.
 */
async function droppedAgainstExpected(
  repoRoot: string,
  base: string,
  head: string,
  branch: string,
  trees: TreeSet,
): Promise<string[] | null> {
  const expectedTree = await mergedTree(repoRoot, base, head, branch);
  if (expectedTree === null) return null;
  const expected = await treeBlobs(repoRoot, expectedTree);
  const dropped: string[] = [];
  for (const path of trees.base.keys()) {
    const branchPath = trees.branchRenames.get(path) ?? path;
    if (
      trees.branch.get(branchPath) === trees.base.get(path) &&
      branchPath === path
    )
      continue;
    const headPath = trees.headRenames.get(path) ?? path;
    const resultPath = headPath !== path ? headPath : branchPath;
    if (trees.result.get(resultPath) !== expected.get(resultPath))
      dropped.push(branchPath);
  }
  const branchRenameTargets = new Set(trees.branchRenames.values());
  for (const path of trees.branch.keys()) {
    if (trees.base.has(path) || branchRenameTargets.has(path)) continue;
    if (trees.result.get(path) !== expected.get(path)) dropped.push(path);
  }
  return dropped.sort();
}

/**
 * Paths the implement branch changed against the merge base of `head` and
 * `branch` whose change the merge `result` lost. When git merges the two
 * sides cleanly the result is judged against git's own merge tree path by
 * path — a rename-only branch change, an edit the head version already
 * carries, and a clean blend all match it, while a wholesale head or base
 * tree does not. Otherwise base paths judge by blob version (a head or
 * base version taken wholesale, or a missing path, loses; a blend keeps
 * both sides) and branch-added paths by their branch version. Unrelated
 * histories share no base and report nothing; the squash itself refuses
 * them.
 */
export async function droppedImplementDiff(
  repoRoot: string,
  head: string,
  branch: string,
  result: string,
): Promise<string[]> {
  const baseRes = await git(repoRoot, ["merge-base", head, branch], {
    allowFail: true,
  });
  const base = baseRes.stdout.trim();
  if (!base) return [];
  const blobMaps = await Promise.all(
    [base, head, branch, result].map((tree) => treeBlobs(repoRoot, tree)),
  );
  const [baseBlobs, headBlobs, branchBlobs, resultBlobs] = blobMaps as [
    Map<string, string>,
    Map<string, string>,
    Map<string, string>,
    Map<string, string>,
  ];
  const [headRenames, branchRenames] = await Promise.all([
    renames(repoRoot, base, head),
    renames(repoRoot, base, branch),
  ]);
  const trees: TreeSet = {
    base: baseBlobs,
    head: headBlobs,
    branch: branchBlobs,
    result: resultBlobs,
    headRenames,
    branchRenames,
  };
  const expected = await droppedAgainstExpected(
    repoRoot,
    base,
    head,
    branch,
    trees,
  );
  if (expected !== null) return expected;
  const branchRenameTargets = new Set(branchRenames.values());
  const dropped: string[] = [];
  for (const path of trees.base.keys()) {
    if (basePathDropped(trees, path))
      dropped.push(trees.branchRenames.get(path) ?? path);
  }
  for (const path of trees.branch.keys()) {
    if (trees.base.has(path) || branchRenameTargets.has(path)) continue;
    if (addedPathDropped(trees, path)) dropped.push(path);
  }
  return dropped.sort();
}

/**
 * Fail the merge when the squash outcome dropped changes from the implement `branch`.
 * Returns whether the merge was failed.
 */
export async function failOnDroppedDiff(
  runtime: KernelRuntime,
  task: TaskFile,
  iteration: number,
  round: number,
  paths: GoalPaths,
  head: string,
  branch: string,
  squashed: SquashOutcome,
): Promise<boolean> {
  const result =
    squashed === null
      ? head
      : "cause" in squashed
        ? undefined
        : squashed.commit;
  // The squash's own conflict failure already recorded the merge.
  if (result === undefined) return false;
  const dropped = await droppedImplementDiff(
    paths.repoRoot,
    head,
    branch,
    result,
  );
  if (dropped.length === 0) return false;
  const repoBase =
    (runtime.repoPaths?.length ?? 0) > 1 ? basename(paths.repoRoot) : "";
  const detail = `${repoBase ? `${repoBase}: ` : ""}squash merge dropped implement changes: ${dropped.join(", ")}`;
  const droppedDiff = repoBase
    ? dropped.map((path) => `${repoBase}/${path}`)
    : dropped;
  await failMerge(
    runtime,
    task,
    iteration,
    round,
    makeCause("merge-failed", detail),
    undefined,
    undefined,
    droppedDiff,
  );
  return true;
}
