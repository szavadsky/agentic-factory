/** Whether a merge result preserves the implement branch's diff. */

import { basename } from "node:path";

import { git } from "../../core/git/exec.js";
import { makeCause } from "../cause.js";
import type { GoalPaths, KernelRuntime, TaskFile } from "../types.js";
import { failMerge } from "./merge.js";
import type { SquashOutcome } from "./types.js";
import {
  COMPLETE_GIT_OUTPUT_BYTES,
  IncompleteGitEvidenceError,
  commonAncestor,
  renames,
  treeEntries,
} from "./preservation-evidence.js";

interface TreeSet {
  base: Map<string, string>;
  branch: Map<string, string>;
  result: Map<string, string>;
  headRenames: Map<string, string>;
  branchRenames: Map<string, string>;
}

/**
 * Whether the merge kept the implement branch's change to one base path,
 * judged at the path the merge carries the file under: either side's
 * rename moves it, and a rename-only branch change keeps whatever entry
 * the merge carries at the new path. Entries carry mode and blob OID, so
 * a mode-only branch change compares unequal to the base entry. Any other
 * result entry — the head or base version, a missing path, or a third
 * version differing from the branch entry — counts as dropped: blob
 * versions cannot show a third version kept the branch's changes, so
 * presuming it a blend would lose them silently.
 */
function basePathDropped(trees: TreeSet, path: string): boolean {
  const baseEntry = trees.base.get(path);
  const branchPath = trees.branchRenames.get(path) ?? path;
  const branchEntry = trees.branch.get(branchPath);
  if (branchEntry === baseEntry && branchPath === path) return false;
  const headPath = trees.headRenames.get(path) ?? path;
  const resultPath = headPath !== path ? headPath : branchPath;
  const resultEntry = trees.result.get(resultPath);
  if (resultEntry === branchEntry) return false;
  if (branchEntry === baseEntry && branchPath !== path)
    return resultEntry === undefined;
  return true;
}

/**
 * Whether the merge kept a path the implement branch added outside a
 * rename: only the branch entry (mode included) keeps it, so a head
 * version or a third version at the path counts as dropped.
 */
function addedPathDropped(trees: TreeSet, path: string): boolean {
  return trees.result.get(path) !== trees.branch.get(path);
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
  const label = `git merge-tree --write-tree -z ${head} ${branch}`;
  const res = await git(
    repoRoot,
    ["merge-tree", "--write-tree", "-z", `--merge-base=${base}`, head, branch],
    { allowFail: true, maxOutputBytes: COMPLETE_GIT_OUTPUT_BYTES },
  );
  if (res.code !== 0) return null;
  const dropped = res.outputDroppedBytes ?? 0;
  if (dropped > 0) {
    throw new IncompleteGitEvidenceError(
      `${label} output dropped ${dropped} bytes; inventory incomplete`,
    );
  }
  const oid = res.stdout.split("\0")[0]?.trim() ?? "";
  if (!/^[0-9a-f]{40,64}$/.test(oid)) {
    throw new IncompleteGitEvidenceError(
      `${label} broken record: ${oid.slice(0, 120)}`,
    );
  }
  return oid;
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
  const expected = await treeEntries(repoRoot, expectedTree);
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
 * tree does not. Otherwise entries judge by mode and blob OID: any result
 * entry differing from the branch entry loses, including a third version,
 * and branch-added paths lose the same way. Unrelated
 * histories share no base and report nothing; the squash itself refuses
 * them. Incomplete or broken evidence (dropped capture bytes, a broken
 * record, or a git failure other than sharing no ancestor) throws
 * IncompleteGitEvidenceError instead of reporting nothing.
 */
export async function droppedImplementDiff(
  repoRoot: string,
  head: string,
  branch: string,
  result: string,
): Promise<string[]> {
  const base = await commonAncestor(repoRoot, head, branch);
  if (base === null) return [];
  const entryMaps = await Promise.all(
    [base, branch, result].map((tree) => treeEntries(repoRoot, tree)),
  );
  const [baseEntries, branchEntries, resultEntries] = entryMaps as [
    Map<string, string>,
    Map<string, string>,
    Map<string, string>,
  ];
  const [headRenames, branchRenames] = await Promise.all([
    renames(repoRoot, base, head),
    renames(repoRoot, base, branch),
  ]);
  const trees: TreeSet = {
    base: baseEntries,
    branch: branchEntries,
    result: resultEntries,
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
 * Incomplete preservation evidence also fails the merge rather than treating
 * the diff as preserved. The displayed path list is bounded, while the
 * record keeps every path.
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
  scratchSlot?: number,
): Promise<boolean> {
  const result =
    squashed === null
      ? head
      : "cause" in squashed
        ? undefined
        : squashed.commit;
  // The squash's own conflict failure already recorded the merge.
  if (result === undefined) return false;
  const repoBase =
    (runtime.repoPaths?.length ?? 0) > 1 ? basename(paths.repoRoot) : "";
  let dropped: string[];
  try {
    dropped = await droppedImplementDiff(paths.repoRoot, head, branch, result);
  } catch (err) {
    if (!(err instanceof IncompleteGitEvidenceError)) throw err;
    const detail = `${repoBase ? repoBase + ": " : ""}squash merge preservation evidence incomplete: ${err.message}`;
    await failMerge(
      runtime,
      task,
      iteration,
      round,
      makeCause("merge-failed", detail),
      undefined,
      undefined,
      undefined,
      scratchSlot,
    );
    return true;
  }
  if (dropped.length === 0) return false;
  const shown = dropped.slice(0, 20).join(", ");
  const suffix = dropped.length > 20 ? `, +${dropped.length - 20} more` : "";
  const detail = `${repoBase ? `${repoBase}: ` : ""}squash merge dropped implement changes: ${shown + suffix}`;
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
    scratchSlot,
  );
  return true;
}
