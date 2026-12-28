/**
 * The one line a task's next author and reviewer get per goal change its
 * tree no longer carries. A clean merge is not second-guessed: the line
 * informs and never blocks, and a turn that carried it and kept or restored
 * the change settles it. Lost changes are compared once at the merge that
 * produced them and recorded there, not walked from history.
 */

import path from "node:path";
import type { GoalChangeNote } from "./flow-types.js";
import {
  commonAncestor,
  IncompleteGitEvidenceError,
  inventoryGit,
  renames,
  treeEntries,
} from "./integrate/preservation-evidence.js";
import { qaReportOf } from "./qa.js";
import { isIntegrateOutcome } from "./task-ending.js";
import type {
  GoalChangeEvidenceFailure,
  GoalChangeLoss,
  GoalPaths,
  KernelRuntime,
  StepRecord,
} from "./types.js";
import { headSha, integrationHead, taskRepoWorktrees } from "./worktree.js";

/** Changes one turn carries; the rest follow once these are settled. */
const MAX_CHANGES = 20;

/**
 * Whether a turn that carried a change settled it: an author delivered its
 * work with the tree as it chose, or a reviewer approved it. A reviewer that
 * sends the work back has not kept it, so the next author still gets the line.
 */
function settles(record: StepRecord): boolean {
  if (record.ok === false) return false;
  const verdict =
    qaReportOf(record.outcome)?.verdict ?? record.outcome?.verdict;
  if (verdict !== undefined)
    return verdict === "approve" || verdict === "accept";
  return isIntegrateOutcome(record.outcome);
}

/** Tree entries and rename maps for one merge. */
interface MergeTrees {
  base: ReadonlyMap<string, string>;
  task: ReadonlyMap<string, string>;
  goal: ReadonlyMap<string, string>;
  result: ReadonlyMap<string, string>;
  taskRenames: ReadonlyMap<string, string>;
  goalRenames: ReadonlyMap<string, string>;
}

type GoalChangeShape = Omit<GoalChangeLoss, "commit" | "prefix">;

interface CapturedGoalLosses {
  changes: GoalChangeLoss[];
  error?: GoalChangeEvidenceFailure;
}

/**
 * Goal-side change descriptors for one merge's base paths. A defined result
 * equal to the goal or head entry keeps the change; a rename-only goal
 * change drops only a missing entry while the head still carries it; a
 * missing entry otherwise drops only when goal and head both exist; any other
 * result drops when it is the task or base entry, while a third version is
 * presumed a blend.
 */
function droppedBaseGoalChange(
  trees: MergeTrees,
  path: string,
): GoalChangeShape | undefined {
  const baseEntry = trees.base.get(path);
  const goalPath = trees.goalRenames.get(path) ?? path;
  const goalEntry = trees.goal.get(goalPath);
  if (goalPath === path && goalEntry === baseEntry) return undefined;
  const taskPath = trees.taskRenames.get(path) ?? path;
  const carriedPath = taskPath !== path ? taskPath : goalPath;
  const taskEntry = trees.task.get(taskPath);
  const change: GoalChangeShape = {
    kind: "base",
    goalPath,
    carriedPath,
    ...(baseEntry !== undefined ? { baseEntry } : {}),
    ...(goalEntry !== undefined ? { goalEntry } : {}),
    ...(taskEntry !== undefined ? { taskEntry } : {}),
    ...(goalEntry === baseEntry && goalPath !== path
      ? { renameOnly: true }
      : {}),
  };
  return droppedByTree(change, trees.goal, trees.result) ? change : undefined;
}

/** Goal-side change descriptor for one goal-added path. */
function droppedAddedGoalChange(
  trees: MergeTrees,
  path: string,
  goalEntry: string,
): GoalChangeShape | undefined {
  const taskEntry = trees.task.get(path);
  const change: GoalChangeShape = {
    kind: "added",
    goalPath: path,
    goalEntry,
    ...(taskEntry !== undefined ? { taskEntry } : {}),
  };
  return droppedByTree(change, trees.goal, trees.result) ? change : undefined;
}

/**
 * Whether `change` is still lacking from `resultEntries` against
 * `headEntries`. A sync resolution is agent-authored, so a third-version
 * blend is kept; only a verbatim task/base/missing entry proves loss, and a
 * defined result entry equal to the head counts as kept.
 */
function droppedByTree(
  change: GoalChangeShape,
  headEntries: ReadonlyMap<string, string>,
  resultEntries: ReadonlyMap<string, string>,
): boolean {
  if (change.kind === "base") {
    const path = change.carriedPath ?? change.goalPath;
    const resultEntry = resultEntries.get(path);
    const headEntry = headEntries.get(path);
    if (resultEntry === change.goalEntry) return false;
    if (resultEntry !== undefined && resultEntry === headEntry) return false;
    if (change.renameOnly)
      return resultEntry === undefined && headEntry !== undefined;
    if (resultEntry === undefined)
      return change.goalEntry !== undefined && headEntry !== undefined;
    return resultEntry === change.taskEntry || resultEntry === change.baseEntry;
  }
  const resultEntry = resultEntries.get(change.goalPath);
  const headEntry = headEntries.get(change.goalPath);
  if (resultEntry === change.goalEntry) return false;
  if (resultEntry !== undefined && resultEntry === headEntry) return false;
  if (resultEntry === undefined) return headEntry !== undefined;
  return resultEntry === change.taskEntry;
}

/**
 * Goal changes against the task/goal merge base that the merge result lost,
 * judged once on the merge's own parents and result. Incomplete or broken
 * evidence throws IncompleteGitEvidenceError.
 */
async function droppedGoalChanges(
  worktree: string,
  taskParent: string,
  goalParent: string,
  resultCommit: string,
): Promise<GoalChangeShape[]> {
  const base = await commonAncestor(worktree, taskParent, goalParent);
  if (base === null) return [];
  const [
    baseEntries,
    taskEntries,
    goalEntries,
    resultEntries,
    taskRenames,
    goalRenames,
  ] = await Promise.all([
    treeEntries(worktree, base),
    treeEntries(worktree, taskParent),
    treeEntries(worktree, goalParent),
    treeEntries(worktree, resultCommit),
    renames(worktree, base, taskParent),
    renames(worktree, base, goalParent),
  ]);
  const trees: MergeTrees = {
    base: baseEntries,
    task: taskEntries,
    goal: goalEntries,
    result: resultEntries,
    taskRenames,
    goalRenames,
  };
  const lost: GoalChangeShape[] = [];
  for (const path of baseEntries.keys()) {
    const change = droppedBaseGoalChange(trees, path);
    if (change !== undefined) lost.push(change);
  }
  const goalRenameTargets = new Set(goalRenames.values());
  for (const [path, goalEntry] of goalEntries) {
    if (baseEntries.has(path) || goalRenameTargets.has(path)) continue;
    const change = droppedAddedGoalChange(trees, path, goalEntry);
    if (change !== undefined) lost.push(change);
  }
  return lost.sort((a, b) => a.goalPath.localeCompare(b.goalPath));
}

/**
 * Goal losses at `ref` judged on that merge's own parents and result.
 * Unreadable git evidence returns the failure tied to the merge commit so the
 * note can retry it on a later turn. `knownCommit` supplies that commit when
 * HEAD itself cannot be read.
 */
async function captureGoalLosses(
  worktree: string,
  ref: string,
  prefix: string,
  knownCommit?: string,
): Promise<CapturedGoalLosses> {
  let commit = knownCommit;
  try {
    const line = (
      await inventoryGit(
        worktree,
        ["rev-list", "--parents", "-n", "1", ref],
        `git rev-list --parents -n 1 ${ref}`,
      )
    ).trim();
    const [id, taskParent, goalParent] = line.split(/\s+/);
    if (id) commit = id;
    if (!id || !taskParent || !goalParent) return { changes: [] };
    const lost = await droppedGoalChanges(worktree, taskParent, goalParent, id);
    const changes: GoalChangeLoss[] = [];
    for (const change of lost) {
      const goalCommit = (
        await inventoryGit(
          worktree,
          [
            "--literal-pathspecs",
            "log",
            "-1",
            "--format=%H",
            goalParent,
            "--",
            change.goalPath,
          ],
          `git log -1 ${goalParent} -- ${change.goalPath}`,
        )
      ).trim();
      changes.push({ commit: goalCommit, prefix, ...change });
    }
    return { changes };
  } catch (error) {
    if (!(error instanceof IncompleteGitEvidenceError)) throw error;
    return {
      changes: [],
      error: {
        prefix,
        ...(commit !== undefined ? { mergeCommit: commit } : {}),
        message: error.message.replace(/\s+/g, " "),
      },
    };
  }
}

/**
 * Goal changes the merge at HEAD lost, judged once against its own parents:
 * the first parent is the task side the merge started from and the second the
 * goal side it merged. Empty for a non-merge HEAD. Unreadable git evidence
 * returns its failure instead of throwing so the caller can record it.
 */
export async function lostGoalChangesAtHead(
  worktree: string,
  prefix: string,
  knownCommit?: string,
): Promise<{
  changes: GoalChangeLoss[];
  error?: GoalChangeEvidenceFailure;
}> {
  return captureGoalLosses(worktree, "HEAD", prefix, knownCommit);
}

/** `goalChanges` carried by the slug's settled turns, which no longer repeat. */
function settledChanges(records: readonly StepRecord[], slug: string) {
  return new Set(
    records.flatMap((record) =>
      record.slug === slug && settles(record) ? (record.goalChanges ?? []) : [],
    ),
  );
}

interface PendingLoss {
  seq: number;
  loss: GoalChangeLoss;
}

interface PendingFailure {
  seq: number;
  failure: GoalChangeEvidenceFailure;
}

/** Recorded merge losses and evidence failures in record order. */
function recordedLoss(
  records: readonly StepRecord[],
  slug: string,
): {
  losses: PendingLoss[];
  failures: PendingFailure[];
} {
  const losses: PendingLoss[] = [];
  const failures: PendingFailure[] = [];
  for (const record of [...records].sort((a, b) => a.seq - b.seq)) {
    if (record.slug !== slug) continue;
    for (const loss of record.lostGoalChanges ?? [])
      losses.push({ seq: record.seq, loss });
    for (const failure of record.goalChangeEvidenceErrors ?? [])
      failures.push({ seq: record.seq, failure });
  }
  return { losses, failures };
}

type NoteRender = (vars: Record<string, string>) => string;

interface RepoNoteArgs {
  runtime: KernelRuntime;
  paths: GoalPaths;
  worktree: string;
  prefix: string;
  losses: readonly PendingLoss[];
  failures: readonly PendingFailure[];
  settled: ReadonlySet<string>;
  note: GoalChangeNote;
  render: NoteRender;
}

/** Retry recorded evidence failures on their merge commits, collecting losses. */
async function retryFailures(
  worktree: string,
  prefix: string,
  failures: readonly PendingFailure[],
): Promise<{ candidates: PendingLoss[]; error?: string }> {
  const candidates: PendingLoss[] = [];
  for (const { seq, failure } of failures) {
    const captured = await captureGoalLosses(
      worktree,
      failure.mergeCommit ?? "HEAD",
      prefix,
      failure.mergeCommit,
    );
    if (captured.error !== undefined)
      return {
        candidates,
        error: `${prefix}${captured.error.message}`.replace(/\s+/g, " "),
      };
    for (const loss of captured.changes) candidates.push({ seq, loss });
  }
  return { candidates };
}

type CurrentEntries =
  | { taskEntries: Map<string, string>; goalEntries: Map<string, string> }
  | { error: string };

async function currentTreeEntries(
  runtime: KernelRuntime,
  paths: GoalPaths,
  worktree: string,
): Promise<CurrentEntries> {
  try {
    const [taskHead, goalHead] = await Promise.all([
      headSha(worktree),
      integrationHead(runtime, paths),
    ]);
    const [taskEntries, goalEntries] = await Promise.all([
      treeEntries(worktree, taskHead),
      treeEntries(paths.repoRoot, goalHead),
    ]);
    return { taskEntries, goalEntries };
  } catch (error) {
    if (!(error instanceof IncompleteGitEvidenceError)) throw error;
    return { error: error.message.replace(/\s+/g, " ") };
  }
}

/** Latest merge descriptor per path whose change is still lacking. */
function selectLacking(
  candidates: readonly PendingLoss[],
  goalEntries: ReadonlyMap<string, string>,
  taskEntries: ReadonlyMap<string, string>,
): Map<string, GoalChangeLoss> {
  const byPath = new Map<string, PendingLoss[]>();
  for (const candidate of [...candidates].sort((a, b) => b.seq - a.seq)) {
    const prefixed = `${candidate.loss.prefix}${candidate.loss.goalPath}`;
    const list = byPath.get(prefixed);
    if (list) list.push(candidate);
    else byPath.set(prefixed, [candidate]);
  }
  const selected = new Map<string, GoalChangeLoss>();
  for (const [prefixed, list] of byPath) {
    for (const { loss } of list) {
      if (!droppedByTree(loss, goalEntries, taskEntries)) continue;
      selected.set(prefixed, loss);
      break;
    }
  }
  return selected;
}

async function appendRepoNote(args: RepoNoteArgs): Promise<void> {
  const {
    runtime,
    paths,
    worktree,
    prefix,
    losses,
    failures,
    settled,
    note,
    render,
  } = args;
  const repoLosses = losses.filter(({ loss }) => loss.prefix === prefix);
  const repoFailures = failures.filter(
    ({ failure }) => failure.prefix === prefix,
  );
  if (repoLosses.length === 0 && repoFailures.length === 0) return;
  const retried = await retryFailures(worktree, prefix, repoFailures);
  if (retried.error !== undefined) {
    note.lines.push(render({ evidence_error: retried.error }));
    return;
  }
  const candidates = [...repoLosses, ...retried.candidates];
  if (candidates.length === 0) return;
  const entries = await currentTreeEntries(runtime, paths, worktree);
  if ("error" in entries) {
    note.lines.push(
      render({
        evidence_error: `${prefix}${entries.error}`.replace(/\s+/g, " "),
      }),
    );
    return;
  }
  const selected = selectLacking(
    candidates,
    entries.goalEntries,
    entries.taskEntries,
  );
  for (const [prefixed, loss] of [...selected].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (note.changes.length === MAX_CHANGES) break;
    const change = `${loss.commit} ${prefixed}`;
    if (settled.has(change)) continue;
    note.changes.push(change);
    note.lines.push(
      render({
        goal_path: prefixed,
        goal_commit: loss.commit.slice(0, 10),
      }),
    );
  }
}

/**
 * The unsettled goal changes recorded for one task's merges, each still
 * lacking from its tree against that repo's current goal head. A recorded
 * unreadable-evidence failure is retried on its merge commit; while evidence
 * is still unreadable it yields an unchecked line, and once readable it
 * yields the actual loss or clears.
 */
export async function goalChangeNote(
  runtime: KernelRuntime,
  records: readonly StepRecord[],
  slug: string,
  primaryWorktree: string,
): Promise<GoalChangeNote> {
  const settled = settledChanges(records, slug);
  const { losses, failures } = recordedLoss(records, slug);
  const render: NoteRender = (vars) =>
    runtime.prompts
      .child({
        goal_path: "",
        goal_commit: "",
        evidence_error: "",
        ...vars,
      })
      .render("goal-change-note")
      .trim();
  const note: GoalChangeNote = { changes: [], lines: [] };
  if (losses.length === 0 && failures.length === 0) return note;
  const trees = await taskRepoWorktrees(runtime, slug, primaryWorktree);
  const multi = trees.length > 1;
  for (const { paths, path: worktree } of trees) {
    const prefix = multi ? `${path.basename(paths.repoRoot)}/` : "";
    await appendRepoNote({
      runtime,
      paths,
      worktree,
      prefix,
      losses,
      failures,
      settled,
      note,
      render,
    });
  }
  return note;
}
