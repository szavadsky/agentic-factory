/**
 * One merge for both directions. The goal head is merged into the task branch;
 * the goal branch only ever advances to a commit of the tree that was judged.
 */
import { git } from "../../../../plugins/software-factory/src/core/git/exec.js";
import { mergeRef } from "../../../../plugins/software-factory/src/kernel/worktree/merge-ref.js";

/** One repo of a task: its worktree on the task branch, and the goal branch. */
export interface TaskRepo {
  root: string;
  worktree: string;
  goal: string;
}

export interface Conflict {
  repo: TaskRepo;
  paths: string[];
}

export type Landing =
  | { kind: "landed"; commits: string[] }
  | { kind: "conflict"; conflicts: Conflict[] }
  | { kind: "red" };

const read = async (cwd: string, ...args: string[]): Promise<string> =>
  (await git(cwd, args)).stdout.trim();

/**
 * Merges each repo's goal head into its task branch. A conflict stays in the
 * worktree for the step that resolves it; the other repos are still merged.
 * The same call serves every turn, every check, the steward and the landing.
 */
export async function bringUpToDate(
  repos: readonly TaskRepo[],
): Promise<Conflict[]> {
  const conflicts: Conflict[] = [];
  for (const repo of repos) {
    const merge = await mergeRef(repo.worktree, repo.goal, undefined, {
      leaveConflict: true,
    });
    if (!merge.ok) conflicts.push({ repo, paths: merge.paths });
  }
  return conflicts;
}

interface Move {
  repo: TaskRepo;
  from: string;
  to: string;
}

const moveRef = async (move: Move, to: string, from: string) =>
  (
    await git(
      move.repo.root,
      ["update-ref", `refs/heads/${move.repo.goal}`, to, from],
      { allowFail: true },
    )
  ).code === 0;

/** Advances every goal branch, or none: a branch that moved meanwhile undoes the rest. */
async function advance(moves: readonly Move[]): Promise<boolean> {
  const done: Move[] = [];
  for (const move of moves) {
    if (await moveRef(move, move.to, move.from)) {
      done.push(move);
      continue;
    }
    for (const undo of done.reverse()) await moveRef(undo, undo.from, undo.to);
    return false;
  }
  return true;
}

/** Lands a task as one commit per changed repo, on the tree `judge` saw. */
export async function land(
  repos: readonly TaskRepo[],
  message: string,
  judge: () => Promise<boolean>,
): Promise<Landing> {
  for (;;) {
    const conflicts = await bringUpToDate(repos);
    if (conflicts.length > 0) return { kind: "conflict", conflicts };
    if (!(await judge())) return { kind: "red" };
    const moves: Move[] = [];
    for (const repo of repos) {
      // The head this branch contains, not the one the goal branch has by now.
      const from = await read(repo.worktree, "merge-base", "HEAD", repo.goal);
      const tree = await read(repo.worktree, "rev-parse", "HEAD^{tree}");
      if (tree === (await read(repo.root, "rev-parse", `${from}^{tree}`)))
        continue;
      const commit = ["commit-tree", tree, "-p", from, "-m", message];
      moves.push({ repo, from, to: await read(repo.root, ...commit) });
    }
    if (await advance(moves))
      return { kind: "landed", commits: moves.map((move) => move.to) };
  }
}
