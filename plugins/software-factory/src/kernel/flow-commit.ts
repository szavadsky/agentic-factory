/** The step's mechanical commit and its park cause. */
import path from "node:path";
import { commitAll } from "../core/git/commit.js";
import { errorMessage } from "../core/text.js";
import { gateScratchDirs } from "./gate-command.js";
import { lostGoalChangesAtHead } from "./goal-change-note.js";
import { makeCause, outcomeParkCause } from "./cause.js";
import { commitEdits, scriptMeta } from "./record.js";
import type {
  Cause,
  GoalChangeEvidenceFailure,
  GoalChangeLoss,
  KernelRuntime,
  RecordEnd,
} from "./types.js";
import type { WorkEdits } from "./types/records.js";
import {
  headSha,
  headTreePair,
  repoFor,
  taskRepoWorktrees,
  taskTreeTuple,
} from "./worktree.js";

/**
 * Commits every repo worktree of the task, siblings first and the primary last
 * so its tree tuple covers them. Each repo commits under its own identity; a
 * staged pending merge lands under the same message. Every repo is attempted
 * even after a failure: a failure names each missed repo in the thrown error
 * instead of stopping at the first. Returns the primary's commit and the edits
 * summed over every repo.
 */
export async function commitTaskRepos(
  runtime: KernelRuntime,
  slug: string,
  cwd: string,
  message: string,
  opts: { captureMergeLoss?: boolean } = {},
): Promise<{
  sha: string | null;
  edits: WorkEdits;
  lostGoalChanges: GoalChangeLoss[];
  goalChangeEvidenceErrors: GoalChangeEvidenceFailure[];
}> {
  const worktrees = await taskRepoWorktrees(runtime, slug, cwd);
  const ordered = [...worktrees.slice(1), worktrees[0]!];
  const exclude = gateScratchDirs(runtime.configs.repo.gates);
  const edits: WorkEdits = { files: 0, added: 0, removed: 0 };
  const misses: string[] = [];
  const heads = new Map<string, string | null>();
  let primary: string | null = null;
  for (const { paths, path: worktree } of ordered) {
    try {
      const sha = await commitAll(repoFor(runtime, paths), worktree, message, {
        exclude,
      });
      heads.set(worktree, sha);
      const repoEdits = await commitEdits(worktree, sha);
      edits.files += repoEdits.files;
      edits.added += repoEdits.added;
      edits.removed += repoEdits.removed;
      if (worktree === cwd) primary = sha;
    } catch (err) {
      misses.push(`${path.basename(paths.repoRoot)}: ${errorMessage(err)}`);
    }
  }
  if (misses.length > 0) {
    throw new Error(`multi-repo commit missed ${misses.join("; ")}`);
  }
  const lostGoalChanges: GoalChangeLoss[] = [];
  const goalChangeEvidenceErrors: GoalChangeEvidenceFailure[] = [];
  if (opts.captureMergeLoss) {
    const multi = worktrees.length > 1;
    for (const { paths, path: worktree } of worktrees) {
      const prefix = multi ? `${path.basename(paths.repoRoot)}/` : "";
      const captured = await lostGoalChangesAtHead(
        worktree,
        prefix,
        heads.get(worktree) ?? undefined,
      );
      lostGoalChanges.push(...captured.changes);
      if (captured.error !== undefined)
        goalChangeEvidenceErrors.push(captured.error);
    }
  }
  return { sha: primary, edits, lostGoalChanges, goalChangeEvidenceErrors };
}

/**
 * The recorded head and tree. A one-repo project reads the tree with the SHA
 * the commit already returned; a multi-repo project keeps the per-repo tuple.
 */
async function stepHeadTree(
  runtime: KernelRuntime,
  slug: string,
  cwd: string,
  knownHead: string | null,
): Promise<{ head: string; tree: string }> {
  if ((runtime.repoPaths?.length ?? 0) > 1) {
    return {
      head: await headSha(cwd),
      tree: await taskTreeTuple(runtime, slug, cwd),
    };
  }
  return headTreePair(cwd, knownHead ?? undefined);
}

/**
 * Mechanical commit, recorded with its tree for no-progress history. The
 * record opens before the commit so its timestamps stamp the run itself, and
 * carries the diff stats as the turn's work. Gate scratch left by a checks
 * run is out of the commit by construction: absent when .gitignore covers
 * it, excluded from the pathspec when the repo ignores nothing above it.
 */
export async function commitStep(
  runtime: KernelRuntime,
  meta: { iteration: number; slug: string; round: number },
  cwd: string,
  message: string,
  opts: { captureMergeLoss?: boolean } = {},
): Promise<RecordEnd> {
  const turn = await runtime.store.startRecord(
    scriptMeta(meta.iteration, "commit", meta),
  );
  const started = Date.parse(turn.meta.startedAt);
  let sha!: string | null;
  let edits!: WorkEdits;
  let lostGoalChanges!: GoalChangeLoss[];
  let goalChangeEvidenceErrors!: GoalChangeEvidenceFailure[];
  try {
    ({ sha, edits, lostGoalChanges, goalChangeEvidenceErrors } =
      await commitTaskRepos(runtime, meta.slug, cwd, message, opts));
  } catch (err) {
    // Finish the commit record, but return a bare end: the finished
    // StepRecord's header (seq/step/actor) must never leak into the
    // settling turn's own end file through the settle spread.
    const cause = makeCause("failed", errorMessage(err));
    await turn.finish({ ok: false, cause });
    return { ok: false, cause };
  }
  const { head: commit, tree } = await stepHeadTree(
    runtime,
    meta.slug,
    cwd,
    sha,
  );
  const wallMs = Number.isFinite(started)
    ? Math.max(0, Date.now() - started)
    : 0;
  await turn.finish({
    ok: true,
    commit,
    tree,
    edits,
    wallMs,
    ...(lostGoalChanges.length > 0 ? { lostGoalChanges } : {}),
    ...(goalChangeEvidenceErrors.length > 0
      ? { goalChangeEvidenceErrors }
      : {}),
  });
  return { commit, tree, edits };
}

export function parkCause(
  status: "blocked" | "failed",
  summary: string | undefined,
): Cause {
  return outcomeParkCause(status, summary);
}
