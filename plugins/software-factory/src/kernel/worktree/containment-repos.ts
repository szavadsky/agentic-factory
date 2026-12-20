/** Repo-set containment: per-worktree, per-root and per-checkout state and breaches. */

import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { git } from "../../core/git/exec.js";
import { type StatusEntry, porcelainStatus } from "../../core/git/status.js";
import { hasStoreCommitTrailer } from "../store-backend.js";
import type { ContainmentConfig, KernelRuntime } from "../types.js";
import {
  outsideWorktreesState,
  statusOutsideArtifacts,
  statusWithoutPaths,
  summarizePaths,
  worktreeState,
} from "./containment-state.js";
import { taskTreeSeam } from "./backend.js";
import { repoTaskWorktreePath, taskSlugForWorktree } from "./names.js";
import type { AsyncMutex } from "../../core/mutex.js";
import { repoFor } from "./checkout.js";
import type {
  ContainmentSnapshot,
  MoveExplained,
  RepoCheckoutState,
  RepoWorktreeState,
  SurfaceChanges,
  WorktreeState,
} from "./types.js";

/** One task worktree path and the repo that owns it. */
interface TaskWorktreeRepo {
  path: string;
  repoRoot: string;
}

/**
 * Every repo's kernel-layout task worktree for the passed worktree's slug, or
 * undefined for a one-repo project or a path no repo's kernel layout claims.
 * The passed repo is always named; siblings only when their worktree exists.
 */
function kernelTaskWorktreeRepos(
  runtime: KernelRuntime,
  taskWorktree: string,
): TaskWorktreeRepo[] | undefined {
  if (runtime.repoPaths.length <= 1) return undefined;
  const slug = taskSlugForWorktree(runtime, taskWorktree);
  if (!slug) return undefined;
  const wanted = path.resolve(taskWorktree);
  const repos: TaskWorktreeRepo[] = [];
  let matched = false;
  for (const paths of runtime.repoPaths) {
    const repoPath = repoTaskWorktreePath(runtime, slug, paths);
    const passed = path.resolve(repoPath) === wanted;
    if (passed) matched = true;
    if (passed || fs.existsSync(repoPath)) {
      repos.push({ path: repoPath, repoRoot: paths.repoRoot });
    }
  }
  return matched ? repos : undefined;
}

/**
 * Every repo's worktree of the task tree the passed worktree belongs to. A
 * one-repo project has one tree; a backend names the tree's repo worktrees,
 * kernel-layout trees fill repos a listing lost to a switched worktree, and a
 * path no tree claims is guarded alone under the primary repo.
 */
export async function taskWorktreeRepos(
  runtime: KernelRuntime,
  taskWorktree: string,
): Promise<TaskWorktreeRepo[]> {
  const single = [{ path: taskWorktree, repoRoot: runtime.paths.repoRoot }];
  const kernel = kernelTaskWorktreeRepos(runtime, taskWorktree);
  const seam = taskTreeSeam(runtime);
  if (seam === undefined) return kernel ?? single;
  const wanted = path.resolve(taskWorktree);
  for (const tree of await seam.backend.listTaskTrees(seam.ctx)) {
    if (tree.repos.some((repo) => path.resolve(repo.path) === wanted)) {
      const repos = tree.repos.map((repo) => ({
        path: repo.path,
        repoRoot: repo.repoRoot,
      }));
      if (kernel === undefined) return repos;
      const listed = new Set(repos.map((repo) => repo.repoRoot));
      for (const paths of seam.ctx.repoPaths) {
        if (listed.has(paths.repoRoot)) continue;
        const switched = kernel.find(
          (repo) => repo.repoRoot === paths.repoRoot,
        );
        if (switched !== undefined) repos.push(switched);
      }
      return repos;
    }
  }
  return kernel ?? single;
}

/** The integration ref of one repo, empty when the branch does not exist yet. */
async function repoIntegrationHead(
  runtime: KernelRuntime,
  paths: KernelRuntime["paths"],
): Promise<string> {
  const res = await git(
    paths.repoRoot,
    ["rev-parse", "--verify", "--quiet", paths.integrationBranch],
    { allowFail: true },
  );
  return res.code === 0 ? res.stdout.trim() : "";
}

/** Every repo's main checkout; the manifest repo first. */
export async function repoRootStates(
  runtime: KernelRuntime,
  stateOf: (dir: string) => Promise<WorktreeState> = worktreeState,
): Promise<RepoWorktreeState[]> {
  return Promise.all(
    runtime.repoPaths.map(async (paths) => ({
      repoRoot: paths.repoRoot,
      path: paths.repoRoot,
      ...(await stateOf(paths.repoRoot)),
    })),
  );
}

/** Every existing repo integration checkout and its ref; the manifest repo first. */
export async function repoCheckoutStates(
  runtime: KernelRuntime,
  stateOf: (dir: string) => Promise<WorktreeState> = worktreeState,
): Promise<RepoCheckoutState[]> {
  const present = runtime.repoPaths.filter((paths) =>
    fs.existsSync(paths.goalCheckout),
  );
  return Promise.all(
    present.map((paths) =>
      // One section, so a landing's ref move and checkout reset never tear the pair.
      // State first: when the checkout is on the integration branch, its head is the integration ref.
      repoFor(runtime, paths).writeLock.runExclusive(async () => {
        const state = await stateOf(paths.goalCheckout);
        const integration =
          state.branch === paths.integrationBranch
            ? state.head
            : await repoIntegrationHead(runtime, paths);
        return {
          repoRoot: paths.repoRoot,
          path: paths.goalCheckout,
          state,
          integration,
        };
      }),
    ),
  );
}

/** The branch-identity breaches, one per repo worktree that left its branch. */
export async function taskBranchBreaches(
  taskWorktree: string,
  expectedBranch: string | ((start: RepoWorktreeState) => string),
  snapshot: ContainmentSnapshot,
  checkouts?: readonly RepoCheckoutState[],
): Promise<string[]> {
  const starts: RepoWorktreeState[] = snapshot.worktrees?.length
    ? [...snapshot.worktrees]
    : [
        {
          repoRoot: "",
          path: taskWorktree,
          branch: snapshot.branch,
          head: "",
          entries: [],
        },
      ];
  const multiple = starts.length > 1;
  const breaches: string[] = [];
  for (const start of starts) {
    // A fresh checkout state already carries the status branch (detached
    // reads "HEAD", as rev-parse reports); only an unborn or unread checkout
    // (head "HEAD" or "") needs its own probe.
    const checkout = checkouts?.find(
      (entry) => path.resolve(entry.path) === path.resolve(start.path),
    );
    const now =
      checkout !== undefined &&
      checkout.state.head !== "" &&
      checkout.state.head !== "HEAD" &&
      checkout.state.branch !== ""
        ? checkout.state.branch
        : (
            await git(start.path, ["rev-parse", "--abbrev-ref", "HEAD"], {
              allowFail: true,
            })
          ).stdout.trim();
    const expected =
      typeof expectedBranch === "function"
        ? expectedBranch(start)
        : expectedBranch;
    if (now === expected) continue;
    breaches.push(
      `HEAD is on "${now || "detached"}", not the task branch "${expected}"${multiple ? ` in ${start.path}` : ""}`,
    );
  }
  return breaches;
}

/** True when every commit from the snapshot head to now is the store's own write. */
async function storeCommitsOnly(
  repoRoot: string,
  from: string,
  to: string,
): Promise<boolean> {
  // A rewrite that leaves the snapshot head unreachable is never the store's.
  const reachable = await git(
    repoRoot,
    ["merge-base", "--is-ancestor", from, to],
    { allowFail: true },
  );
  if (reachable.code !== 0) return false;
  const log = await git(
    repoRoot,
    ["log", "--format=%B%x00", `${from}..${to}`],
    {
      allowFail: true,
    },
  );
  if (log.code !== 0) return false;
  const commits = log.stdout.split("\0").filter((body) => body.trim() !== "");
  return commits.length > 0 && commits.every(hasStoreCommitTrailer);
}

/** The snapshot's main-checkout state for one repo. */
function rootStart(
  snapshot: ContainmentSnapshot,
  runtime: KernelRuntime,
  repoRoot: string,
): RepoWorktreeState | undefined {
  const found = snapshot.roots?.find(
    (entry) => path.resolve(entry.repoRoot) === path.resolve(repoRoot),
  );
  if (found) return found;
  return path.resolve(repoRoot) === path.resolve(runtime.paths.repoRoot)
    ? { repoRoot, path: repoRoot, ...snapshot.root }
    : undefined;
}

/** Operator changes in any repo root that a turn cannot have made: head moves are moves, file writes are signals. */
export async function outsideSurfaceChanges(
  roots: readonly RepoWorktreeState[],
  snapshot: ContainmentSnapshot,
  runtime: KernelRuntime,
): Promise<SurfaceChanges> {
  const changes: SurfaceChanges = { signals: [], moves: [] };
  for (const root of roots) {
    const start = rootStart(snapshot, runtime, root.repoRoot);
    if (!start) continue;
    const outsideEntries = (state: WorktreeState) =>
      statusOutsideArtifacts(
        state.entries,
        root.repoRoot,
        runtime.paths.artifacts.root,
      );
    // A same-repo artifact commit is the store's own write, not the operator's.
    const storeCommit =
      root.head !== start.head &&
      sameStatus(outsideEntries(root), outsideEntries(start)) &&
      (await storeCommitsOnly(root.repoRoot, start.head, root.head));
    if (storeCommit) continue;
    if (root.head !== start.head) {
      changes.moves.push(
        `HEAD moved in ${root.repoRoot} to ${root.head.slice(0, 10)}`,
      );
    } else if (!sameStatus(root.entries, start.entries)) {
      changes.signals.push(
        `files changed in ${root.repoRoot}: ${statusDiff(start.entries, root.entries)}`,
      );
    }
  }
  return changes;
}

/** Content changes under the combined parent outside every repo worktree. */
export function combinedOutsideBreaches(
  snapshot: ContainmentSnapshot,
  containment?: ContainmentConfig,
): string[] {
  if (!snapshot.combined) return [];
  const now = outsideWorktreesState(
    snapshot.combined.path,
    snapshot.worktrees?.map((worktree) => worktree.path) ?? [],
    containment,
  );
  const changed: string[] = [];
  for (const [rel, hash] of now) {
    const previous = snapshot.combined.outside.get(rel);
    if (previous === undefined) changed.push(`created ${rel}`);
    else if (previous !== hash) changed.push(`changed ${rel}`);
  }
  for (const rel of snapshot.combined.outside.keys()) {
    if (!now.has(rel)) changed.push(`removed ${rel}`);
  }
  return changed.length === 0
    ? []
    : [
        `files changed outside the repo worktrees in ${snapshot.combined.path}: ${summarizePaths(changed)}`,
      ];
}

/** Changes for one repo's integration checkout no record explains: file writes and branch switches are signals; unexplained head/ref moves are moves. */
export async function integrationSurfaceChanges(
  start: RepoCheckoutState,
  now: RepoCheckoutState,
  mergeExplains: (commit: string) => boolean,
  explained: MoveExplained,
  writes: { before: ReadonlySet<string>; now: ReadonlySet<string> },
  writeLock: AsyncMutex,
  label = "",
): Promise<SurfaceChanges> {
  const changes: SurfaceChanges = { signals: [], moves: [] };
  if (now.state.branch !== start.state.branch) {
    changes.signals.push(
      `${label}HEAD is on "${now.state.branch || "detached"}" in the integration checkout ${now.path}`,
    );
    return changes;
  }
  // An intent turn's declared source is not the task's write, so both the
  // before and after status drop that exact entry before they are compared.
  const status = statusWithoutPaths(now.state.entries, writes.now);
  const beforeStatus = statusWithoutPaths(start.state.entries, writes.before);
  const moved = (commit: string) => mergeExplains(commit) || explained(commit);
  if (now.state.head !== start.state.head) {
    const head = now.state.head.slice(0, 10);
    if (!(await moved(now.state.head))) {
      if (!sameStatus(status, beforeStatus)) {
        changes.moves.push(
          `${label}integration branch moved outside the merge queue in ${now.path}: HEAD is ${head}`,
        );
      } else {
        changes.moves.push(
          `${label}commit on the integration checkout ${now.path}: HEAD moved to ${head}`,
        );
      }
    } else if (
      now.integration !== now.state.head &&
      !(await moved(now.integration))
    ) {
      changes.moves.push(
        `${label}integration branch moved outside the merge queue in ${now.path}: HEAD is ${now.integration.slice(0, 10)}`,
      );
    }
    return changes;
  }
  if (now.integration !== start.integration) {
    if (!(await moved(now.integration))) {
      changes.moves.push(
        `${label}integration branch moved outside the merge queue in ${now.path}: HEAD is ${now.integration.slice(0, 10)}`,
      );
    }
    return changes;
  }
  if (
    !sameStatus(status, beforeStatus) &&
    !(await settlesToStart(now.path, beforeStatus, writes.now, writeLock))
  ) {
    changes.signals.push(
      `${label}files changed outside the worktree in ${now.path}: ${statusDiff(beforeStatus, status)}`,
    );
  }
  return changes;
}

const SETTLE_READS = 5;
const SETTLE_INTERVAL_MS = 200;

/**
 * The mutator behind a settle-time drift is not established (a concurrent checkout sync is
 * only a hypothesis); a drift that is gone at a re-read is not a breach, while a real write
 * outside the worktree persists. True when a re-read matches the turn-start status.
 */
async function settlesToStart(
  dir: string,
  beforeStatus: readonly StatusEntry[],
  exempt: ReadonlySet<string>,
  writeLock: AsyncMutex,
): Promise<boolean> {
  for (let i = 0; i < SETTLE_READS; i++) {
    await sleep(SETTLE_INTERVAL_MS);
    // The lock covers each read only, never the sleep: a landing is not held for the window.
    const entries = await writeLock.runExclusive(() =>
      porcelainStatus(dir, { untracked: "normal" }),
    );
    if (sameStatus(statusWithoutPaths(entries, exempt), beforeStatus)) {
      return true;
    }
  }
  return false;
}

/** Two porcelain readings, compared entry for entry. */
function sameStatus(
  a: readonly StatusEntry[],
  b: readonly StatusEntry[],
): boolean {
  return (
    a.length === b.length &&
    a.every((entry, i) => {
      const other = b[i];
      return (
        other !== undefined &&
        entry.code === other.code &&
        entry.path === other.path &&
        entry.from === other.from
      );
    })
  );
}

/** Entries removed (`-`) and added (`+`) between two porcelain readings. */
function statusDiff(
  before: readonly StatusEntry[],
  now: readonly StatusEntry[],
): string {
  const key = (entry: StatusEntry) =>
    `${entry.code}\0${entry.path}\0${entry.from ?? ""}`;
  const beforeKeys = new Set(before.map(key));
  const nowKeys = new Set(now.map(key));
  return [
    ...before
      .filter((entry) => !nowKeys.has(key(entry)))
      .map((entry) => `-${entry.code} ${entry.path}`),
    ...now
      .filter((entry) => !beforeKeys.has(key(entry)))
      .map((entry) => `+${entry.code} ${entry.path}`),
  ].join(", ");
}
