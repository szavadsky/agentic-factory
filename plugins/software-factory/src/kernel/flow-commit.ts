/** The step's mechanical commit, pre-turn head capture, read-only restore and park cause. */
import fs from "node:fs";
import path from "node:path";
import { commitAll } from "../core/git/commit.js";
import { git } from "../core/git/exec.js";
import { errorMessage } from "../core/text.js";
import { gateScratchDirs } from "./gate-command.js";
import { makeCause, outcomeParkCause } from "./cause.js";
import { commitEdits, scriptMeta } from "./record.js";
import type { Cause, KernelRuntime, RecordEnd, StepRecord } from "./types.js";
import type { WorkEdits } from "./types/records.js";
import {
  headSha,
  headTreePair,
  repoFor,
  taskBranchNameIfKnown,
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
): Promise<{
  sha: string | null;
  edits: WorkEdits;
}> {
  const worktrees = await taskRepoWorktrees(runtime, slug, cwd);
  const ordered = [...worktrees.slice(1), worktrees[0]!];
  const exclude = gateScratchDirs(runtime.configs.repo.gates);
  const edits: WorkEdits = { files: 0, added: 0, removed: 0 };
  const misses: string[] = [];
  let primary: string | null = null;
  for (const { paths, path: worktree } of ordered) {
    try {
      const sha = await commitAll(repoFor(runtime, paths), worktree, message, {
        exclude,
      });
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
  return { sha: primary, edits };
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
): Promise<RecordEnd> {
  const turn = await runtime.store.startRecord(
    scriptMeta(meta.iteration, "commit", meta),
  );
  const started = Date.parse(turn.meta.startedAt);
  let sha!: string | null;
  let edits!: WorkEdits;
  try {
    ({ sha, edits } = await commitTaskRepos(runtime, meta.slug, cwd, message));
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
  });
  return { commit, tree, edits };
}

export function parkCause(
  status: "blocked" | "failed",
  summary: string | undefined,
): Cause {
  return outcomeParkCause(status, summary);
}

/** Captures every repo worktree's HEAD commit and tree before an agent turn runs. */
export async function captureStartHeads(
  runtime: KernelRuntime,
  slug: string,
  cwd: string,
): Promise<Pick<StepRecord, "startCommit" | "startTree" | "startCommits">> {
  const worktrees = await taskRepoWorktrees(runtime, slug, cwd);
  const startCommits: Record<string, string> = {};
  const trees: string[] = [];
  let primaryCommit: string | undefined;
  for (const { paths, path: worktree } of worktrees) {
    const pair = await headTreePair(worktree);
    startCommits[paths.repoRoot] = pair.head;
    trees.push(pair.tree);
    if (worktree === cwd) primaryCommit = pair.head;
  }
  const commit = primaryCommit ?? Object.values(startCommits)[0];
  return {
    ...(commit !== undefined ? { startCommit: commit } : {}),
    ...(trees.length > 0 ? { startTree: trees.join(":") } : {}),
    ...(worktrees.length > 1 ? { startCommits } : {}),
  };
}

/** Aborts any in-flight git rebase, merge, cherry-pick, or revert in `worktree`. */
async function abortInFlightOps(worktree: string): Promise<void> {
  const gitDirRes = await git(worktree, ["rev-parse", "--git-dir"], {
    allowFail: true,
  });
  if (gitDirRes.code !== 0) return;
  const gitDir = path.resolve(worktree, gitDirRes.stdout.trim());
  if (
    fs.existsSync(path.join(gitDir, "rebase-merge")) ||
    fs.existsSync(path.join(gitDir, "rebase-apply"))
  ) {
    await git(worktree, ["rebase", "--abort"], { allowFail: true });
  }
  for (const [marker, cmd] of [
    ["MERGE_HEAD", ["merge", "--abort"]],
    ["CHERRY_PICK_HEAD", ["cherry-pick", "--abort"]],
    ["REVERT_HEAD", ["revert", "--abort"]],
  ] as const) {
    if (fs.existsSync(path.join(gitDir, marker))) {
      await git(worktree, [...cmd], { allowFail: true });
    }
  }
}

/**
 * Restores every repo worktree of a read-only turn to the commit recorded on
 * its `started.yaml` (dropping working-tree edits, untracked files, and local
 * commits, including branch switches). Falls back to current HEAD only when a
 * legacy record carries no start commit.
 */
export async function restoreTaskRepos(
  runtime: KernelRuntime,
  slug: string,
  cwd: string,
  record: Pick<StepRecord, "startCommit" | "startCommits">,
  branches?: ReadonlyMap<string, string>,
): Promise<{ head: string; tree: string }> {
  const worktrees = await taskRepoWorktrees(runtime, slug, cwd);
  const exclude = gateScratchDirs(runtime.configs.repo.gates);
  const misses: string[] = [];
  for (const { paths, path: worktree } of worktrees) {
    try {
      const target =
        record.startCommits?.[paths.repoRoot] ??
        (worktree === cwd ? record.startCommit : undefined) ??
        (await headSha(worktree));
      const branch =
        branches?.get(paths.repoRoot) ??
        (worktree === cwd ? taskBranchNameIfKnown(runtime, slug) : undefined);
      await repoFor(runtime, paths).writeLock.runExclusive(async () => {
        await abortInFlightOps(worktree);
        if (branch !== undefined) {
          await git(worktree, ["checkout", "-f", "-B", branch, target]);
        } else {
          await git(worktree, ["reset", "--hard", target]);
        }
        const cleanArgs = ["clean", "-fd"];
        for (const dir of exclude) {
          const normalized = dir.replace(/^(?:\.\/+)+/, "").replace(/\/+$/, "");
          if (normalized !== "" && normalized !== ".") {
            cleanArgs.push("-e", normalized);
          }
        }
        await git(worktree, cleanArgs);
      });
    } catch (err) {
      misses.push(`${path.basename(paths.repoRoot)}: ${errorMessage(err)}`);
    }
  }
  if (misses.length > 0) {
    throw new Error(`read-only restore missed ${misses.join("; ")}`);
  }
  return stepHeadTree(runtime, slug, cwd, null);
}
