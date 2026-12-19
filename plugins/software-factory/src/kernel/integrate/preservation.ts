/** Whether a merge result preserves the implement branch's diff. */

import { basename } from "node:path";

import { git } from "../../core/git/exec.js";
import { makeCause } from "../cause.js";
import type { GoalPaths, KernelRuntime, TaskFile } from "../types.js";
import { failMerge } from "./merge.js";
import type { SquashOutcome, SyncGoalChange } from "./types.js";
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
 * Whether a sync resolution lost the goal change to one base path. The
 * result entry is judged at the path the merge carries it under. A result
 * equal to the goal entry keeps the change, as does a defined result equal
 * to the current head entry, and a rename-only goal change keeps any entry
 * at the carried path, dropping only a missing one while the current head
 * still carries it. A missing result entry
 * otherwise drops only when both the goal and head entries exist, so a
 * missing goal entry (the goal deletion was kept) or a missing head entry
 * keeps it. Otherwise the change is dropped only when the result entry
 * equals the task or the base entry; a third version is presumed a blend
 * of both sides.
 */
function syncBasePathDropped(
  baseEntry: string | undefined,
  goalEntry: string | undefined,
  headEntry: string | undefined,
  taskEntry: string | undefined,
  resultEntry: string | undefined,
  renameOnly: boolean,
): boolean {
  if (resultEntry === goalEntry) return false;
  if (resultEntry !== undefined && resultEntry === headEntry) return false;
  if (renameOnly) return resultEntry === undefined && headEntry !== undefined;
  if (resultEntry === undefined)
    return goalEntry !== undefined && headEntry !== undefined;
  return resultEntry === taskEntry || resultEntry === baseEntry;
}

/**
 * Whether a sync resolution lost a path the goal side added outside a
 * rename. Only a goal entry at the path keeps it — including when the task
 * side added the same entry — as does a defined result entry equal to the
 * current head entry, while a missing entry counts as dropped only when
 * the current head still carries the path, and the task entry counts as
 * dropped.
 */
function syncAddedPathDropped(
  goalEntry: string | undefined,
  headEntry: string | undefined,
  taskEntry: string | undefined,
  resultEntry: string | undefined,
): boolean {
  if (resultEntry === goalEntry) return false;
  if (resultEntry !== undefined && resultEntry === headEntry) return false;
  if (resultEntry === undefined) return headEntry !== undefined;
  return resultEntry === taskEntry;
}

/**
 * Goal-side change inventories keyed by the sync merge's parents
 * (commit hashes, hence immutable), unbounded by design because a
 * branch's working set is every lineage-bringing merge on it, so any
 * fixed cap thrashes cyclic scans of long-lived branches (every scan
 * misses every merge); entries are diff-sized and a kernel run
 * handles finite merges; only successful builds are stored, so
 * failures rethrow uncached.
 */
const syncGoalChangesCache = new Map<string, SyncGoalChange[]>();

/**
 * Goal-side changes of the sync merge of `taskParent`/`goalParent`
 * (see {@link SyncGoalChange}); empty with no merge base. Cached by
 * parents, so repeated checks reuse the inventory.
 */
export async function syncGoalChanges(
  repoRoot: string,
  taskParent: string,
  goalParent: string,
): Promise<SyncGoalChange[]> {
  const key = `${repoRoot}\0${taskParent}\0${goalParent}`;
  const hit = syncGoalChangesCache.get(key);
  if (hit !== undefined) return hit;
  const changes = await buildSyncGoalChanges(repoRoot, taskParent, goalParent);
  syncGoalChangesCache.set(key, changes);
  return changes;
}

async function buildSyncGoalChanges(
  repoRoot: string,
  taskParent: string,
  goalParent: string,
): Promise<SyncGoalChange[]> {
  const base = await commonAncestor(repoRoot, taskParent, goalParent);
  if (base === null) return [];
  const entryMaps = await Promise.all(
    [base, taskParent, goalParent].map((tree) => treeEntries(repoRoot, tree)),
  );
  const [baseEntries, taskEntries, goalEntries] = entryMaps as [
    Map<string, string>,
    Map<string, string>,
    Map<string, string>,
  ];
  const [taskRenames, goalRenames] = await Promise.all([
    renames(repoRoot, base, taskParent),
    renames(repoRoot, base, goalParent),
  ]);
  return [
    ...baseSyncGoalChanges(
      baseEntries,
      taskEntries,
      goalEntries,
      taskRenames,
      goalRenames,
    ),
    ...addedSyncGoalChanges(baseEntries, taskEntries, goalEntries, goalRenames),
  ];
}

function baseSyncGoalChanges(
  baseEntries: ReadonlyMap<string, string>,
  taskEntries: ReadonlyMap<string, string>,
  goalEntries: ReadonlyMap<string, string>,
  taskRenames: ReadonlyMap<string, string>,
  goalRenames: ReadonlyMap<string, string>,
): SyncGoalChange[] {
  const changes: SyncGoalChange[] = [];
  for (const path of baseEntries.keys()) {
    const baseEntry = baseEntries.get(path);
    const goalPath = goalRenames.get(path) ?? path;
    const goalEntry = goalEntries.get(goalPath);
    if (goalEntry === baseEntry && goalPath === path) continue;
    const taskPath = taskRenames.get(path) ?? path;
    const carriedPath = taskPath !== path ? taskPath : goalPath;
    const renameOnly = goalEntry === baseEntry && goalPath !== path;
    changes.push({
      kind: "base",
      goalPath,
      carriedPath,
      baseEntry,
      goalEntry,
      taskEntry: taskEntries.get(taskPath),
      renameOnly,
    });
  }
  return changes;
}

function addedSyncGoalChanges(
  baseEntries: ReadonlyMap<string, string>,
  taskEntries: ReadonlyMap<string, string>,
  goalEntries: ReadonlyMap<string, string>,
  goalRenames: ReadonlyMap<string, string>,
): SyncGoalChange[] {
  const changes: SyncGoalChange[] = [];
  const goalRenameTargets = new Set(goalRenames.values());
  for (const path of goalEntries.keys()) {
    if (baseEntries.has(path) || goalRenameTargets.has(path)) continue;
    const goalEntry = goalEntries.get(path);
    if (goalEntry === undefined) continue;
    changes.push({
      kind: "added",
      goalPath: path,
      goalEntry,
      taskEntry: taskEntries.get(path),
    });
  }
  return changes;
}

/**
 * Paths among `changes` whose goal change `result` lost, judged
 * against `head`. A sync resolution is agent-authored, so a
 * third-version blend is kept; only a verbatim task/base/missing
 * entry proves loss, and a defined result entry equal to `head`
 * counts as kept. Pure evaluation: callers fetch the entries.
 */
export function droppedSyncGoalChanges(
  changes: readonly SyncGoalChange[],
  headEntries: ReadonlyMap<string, string>,
  resultEntries: ReadonlyMap<string, string>,
): string[] {
  const dropped: string[] = [];
  for (const change of changes) {
    const lost =
      change.kind === "base"
        ? syncBasePathDropped(
            change.baseEntry,
            change.goalEntry,
            headEntries.get(change.carriedPath),
            change.taskEntry,
            resultEntries.get(change.carriedPath),
            change.renameOnly,
          )
        : syncAddedPathDropped(
            change.goalEntry,
            headEntries.get(change.goalPath),
            change.taskEntry,
            resultEntries.get(change.goalPath),
          );
    if (lost) dropped.push(change.goalPath);
  }
  return dropped.sort();
}

/**
 * Paths the goal parent changed against the merge base of `taskParent` and
 * `goalParent` whose change `result` lost. The landing check above stays
 * strict because its result is the kernel's own clean merge, while a sync
 * resolution is agent-authored, so a third version may blend both sides and
 * only a verbatim task/base/missing entry proves the goal change never
 * landed; a defined result entry equal to the current head entry counts as
 * kept. `result` may be a later commit than the resolution merge.
 * Incomplete or broken evidence throws IncompleteGitEvidenceError instead
 * of reporting nothing, so a sync resolution is never read as current on
 * unreadable evidence.
 */
export async function droppedSyncDiff(
  repoRoot: string,
  taskParent: string,
  goalParent: string,
  head: string,
  result: string,
): Promise<string[]> {
  const changes = await syncGoalChanges(repoRoot, taskParent, goalParent);
  const [headEntries, resultEntries] = await Promise.all([
    treeEntries(repoRoot, head),
    treeEntries(repoRoot, result),
  ]);
  return droppedSyncGoalChanges(changes, headEntries, resultEntries);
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
