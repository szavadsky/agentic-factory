/** Landed goals drop their worktrees. */

import fs from "node:fs";
import path from "node:path";

import { canonicalPath } from "../../core/fs.js";
import { removeTreeSync } from "../../core/fs-retry.js";
import { git } from "../../core/git/exec.js";
import type { Repo } from "../../core/git/repo.js";
import type { WorktreeEntry } from "../../core/git/types.js";
import { reclaimGoalBaselines } from "../agent/launch-baseline.js";
import type { GoalPaths } from "../types.js";
import { touchedBlobsLanded } from "./landed-blobs.js";
import { pruneSweptWorktrees, removeWorktree } from "./remove.js";
import { isUnder, listWorktrees } from "./sweep.js";
import type {
  CleanupRuntime,
  KeptWorktree,
  LandedGoalCleanup,
} from "./types.js";

/**
 * Why a worktree is kept instead of removed: it has uncommitted work, or its
 * status is unreadable, which is treated the same way so a status probe never
 * turns into a deletion.
 */
async function keepReason(wt: string): Promise<string | undefined> {
  const res = await git(
    wt,
    ["status", "--porcelain", "--untracked-files=normal"],
    { allowFail: true },
  );
  if (res.code !== 0) return "status unreadable";
  return res.stdout.trim() !== "" ? "uncommitted work" : undefined;
}

export const GOAL_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const SUFFIXES = ["-tasks", "-merge", "-tester", "-baseline"] as const;

export function goalFromBasename(basename: string): string | undefined {
  for (const suffix of SUFFIXES) {
    if (basename.endsWith(suffix) && basename.length > suffix.length) {
      const goal = basename.slice(0, -suffix.length);
      return GOAL_PATTERN.test(goal) ? goal : undefined;
    }
  }
  return GOAL_PATTERN.test(basename) ? basename : undefined;
}

async function refExists(repoRoot: string, ref: string): Promise<boolean> {
  const res = await git(repoRoot, ["rev-parse", "--verify", "--quiet", ref], {
    allowFail: true,
  });
  return res.code === 0;
}

async function ancestorOf(
  repoRoot: string,
  branch: string,
  base: string,
): Promise<boolean> {
  const res = await git(
    repoRoot,
    ["merge-base", "--is-ancestor", branch, base],
    { allowFail: true },
  );
  return res.code === 0;
}

async function tipOf(
  repoRoot: string,
  ref: string,
): Promise<string | undefined> {
  const res = await git(repoRoot, ["rev-parse", ref], { allowFail: true });
  if (res.code !== 0) return undefined;
  const out = res.stdout.trim();
  return out === "" ? undefined : out;
}

/** True when every commit of `branch` has a patch-equivalent in `base`. */
async function cherryEquivalent(
  repoRoot: string,
  branch: string,
  base: string,
): Promise<boolean> {
  const res = await git(repoRoot, ["cherry", base, branch], {
    allowFail: true,
  });
  if (res.code !== 0) return false;
  return !res.stdout.split("\n").some((line) => line.startsWith("+"));
}

/**
 * True when `factory/<goal>` is landed in the base branch (local base or
 * `origin/<base>` when that remote ref exists): an ancestor merge, a
 * squash/rebase landing where every commit has a patch-equivalent upstream
 * (`git cherry` shows nothing outstanding), or a multi-commit squash whose
 * touched files all match some upstream commit.
 * A missing branch or a git failure
 * reads as not landed, so an unsure probe never deletes; the missing-branch
 * rule lives with the caller, which knows the goal's registered worktrees.
 * Equal tips read as not landed (a just-created branch equals its base).
 */
export async function isGoalBranchLanded(
  repoRoot: string,
  integrationBranch: string,
  baseBranch: string,
): Promise<boolean> {
  if (!(await goalBranchExists(repoRoot, integrationBranch))) return false;
  const tip = await tipOf(repoRoot, integrationBranch);
  if (tip === undefined) return false;
  const bases: string[] = [];
  if (await refExists(repoRoot, `refs/remotes/origin/${baseBranch}`))
    bases.push(`origin/${baseBranch}`);
  if (
    (await refExists(repoRoot, `refs/heads/${baseBranch}`)) ||
    (await refExists(repoRoot, baseBranch))
  )
    bases.push(baseBranch);
  for (const base of bases) {
    const baseTip = await tipOf(repoRoot, base);
    if (baseTip === undefined || baseTip === tip) continue;
    if (await ancestorOf(repoRoot, integrationBranch, base)) return true;
    if (await cherryEquivalent(repoRoot, integrationBranch, base)) return true;
    if (await touchedBlobsLanded(repoRoot, integrationBranch, base))
      return true;
  }
  return false;
}

async function goalBranchExists(
  repoRoot: string,
  integrationBranch: string,
): Promise<boolean> {
  return (
    (await refExists(repoRoot, `refs/heads/${integrationBranch}`)) ||
    (await refExists(repoRoot, integrationBranch))
  );
}

interface GoalLayout {
  goal: string;
  checkouts: string[];
  tasksRoot: string;
  mergeRoot: string;
  testerRoot: string;
  baselines: string[];
  legacy: string[];
}

/** Every directory one goal owns under the current and legacy layouts. */
function goalLayout(runtime: CleanupRuntime, goal: string): GoalLayout {
  const repoPaths =
    runtime.repoPaths.length > 0 ? runtime.repoPaths : [runtime.paths];
  const primaryRoot = runtime.paths.worktreeRoot;
  const checkouts = repoPaths.map((p) => path.join(p.worktreeRoot, goal));
  const baselines = repoPaths.map((p) =>
    path.join(p.worktreeRoot, `${goal}-baseline`),
  );
  const parent = path.dirname(primaryRoot);
  const legacy = [
    path.join(parent, goal),
    path.join(parent, `${goal}-tasks`),
    path.join(parent, `${goal}-merge`),
    path.join(parent, `${goal}-tester`),
    path.join(parent, `${goal}-baseline`),
  ].filter(
    (candidate) =>
      !repoPaths.some(
        (p) => canonicalPath(candidate) === canonicalPath(p.worktreeRoot),
      ),
  );
  return {
    goal,
    checkouts,
    tasksRoot: path.join(primaryRoot, `${goal}-tasks`),
    mergeRoot: path.join(primaryRoot, `${goal}-merge`),
    testerRoot: path.join(primaryRoot, `${goal}-tester`),
    baselines,
    legacy,
  };
}

export function repoAt(
  runtime: CleanupRuntime,
  index: number,
): { repo: Repo; paths: GoalPaths } {
  const paths = runtime.repoPaths[index] ?? runtime.paths;
  return { repo: runtime.repos[index] ?? runtime.repo, paths };
}

/** Aligned per-repo entries, falling back to the single runtime.paths. */
export function repoEntries(runtime: CleanupRuntime): [number, GoalPaths][] {
  const repoPaths =
    runtime.repoPaths.length > 0 ? runtime.repoPaths : [runtime.paths];
  return repoPaths.map((p, i) => [i, p]);
}

interface TaskWorktree {
  wt: string;
  repo: Repo;
  root: string;
}

/** Paths one goal may own, so a checkout on any branch still matches. */
function knownGoalPaths(
  runtime: CleanupRuntime,
  layout: GoalLayout,
  goal: string,
): Set<string> {
  const known = new Set<string>();
  for (const dir of [
    ...layout.checkouts,
    ...layout.baselines,
    layout.mergeRoot,
    layout.testerRoot,
    ...layout.legacy,
  ])
    known.add(canonicalPath(dir));
  // The current goal's resolved checkout covers a legacy path the join misses.
  if (goal === path.basename(runtime.paths.goalDir)) {
    for (const p of runtime.repoPaths) known.add(canonicalPath(p.goalCheckout));
    known.add(canonicalPath(runtime.paths.goalCheckout));
  }
  return known;
}

/** A task slug when the entry belongs to one of this goal's tasks. */
function taskSlugFor(
  entry: WorktreeEntry,
  taskPrefix: string,
): string | undefined {
  const branch = entry.branch;
  if (branch === undefined || !branch.startsWith(taskPrefix)) return undefined;
  const slug = branch.slice(taskPrefix.length);
  return slug.length > 0 ? slug : undefined;
}

/** True when the entry is this goal's checkout or legacy detached scratch. */
function isGoalSweepTarget(
  entry: WorktreeEntry,
  wt: string,
  index: number,
  goalRef: string,
  scratchNames: Set<string>,
  known: Set<string>,
): boolean {
  if (entry.branch === goalRef || known.has(wt)) return true;
  return (
    index === 0 &&
    entry.detached === true &&
    scratchNames.has(path.basename(wt))
  );
}

/** Sweeps one repo's goal checkouts; task worktrees accumulate by slug. */
async function sweepRepoGoalWorktrees(
  repo: Repo,
  repoRoot: string,
  index: number,
  goalRef: string,
  taskPrefix: string,
  scratchNames: Set<string>,
  known: Set<string>,
  tasks: Map<string, TaskWorktree[]>,
): Promise<LandedGoalCleanup> {
  const removed: string[] = [];
  const kept: KeptWorktree[] = [];
  let entries: WorktreeEntry[];
  try {
    entries = await listWorktrees(repoRoot);
  } catch {
    return { removed, kept };
  }
  const root = canonicalPath(repoRoot);
  for (const entry of entries) {
    const wt = canonicalPath(entry.path);
    if (wt === root) continue;
    const slug = taskSlugFor(entry, taskPrefix);
    if (slug !== undefined) {
      const group = tasks.get(slug) ?? [];
      group.push({ wt, repo, root: repoRoot });
      tasks.set(slug, group);
      continue;
    }
    if (!isGoalSweepTarget(entry, wt, index, goalRef, scratchNames, known))
      continue;
    const reason = await keepReason(wt);
    if (reason !== undefined) {
      kept.push({ path: wt, reason });
      continue;
    }
    await removeWorktree(repo, repoRoot, wt);
    removed.push(wt);
  }
  return { removed, kept };
}

/** Removes every clean task group; a group with dirty work stays whole. */
async function removeTaskGroups(
  tasks: Map<string, TaskWorktree[]>,
  kept: KeptWorktree[],
): Promise<string[]> {
  const removed: string[] = [];
  for (const group of tasks.values()) {
    const reasons = await Promise.all(group.map(({ wt }) => keepReason(wt)));
    const cause = reasons.find((reason) => reason !== undefined);
    if (cause !== undefined) {
      const groupReason =
        cause === "status unreadable"
          ? "task group has an unreadable worktree"
          : "task group has uncommitted work";
      for (const [i, { wt }] of group.entries()) {
        kept.push({ path: wt, reason: reasons[i] ?? groupReason });
      }
      continue;
    }
    for (const { wt, repo, root } of group) {
      await removeWorktree(repo, root, wt);
      removed.push(wt);
    }
  }
  return removed;
}

/** Removes container directories git no longer registers. */
function removeGoalContainers(
  layout: GoalLayout,
  sheltered: Set<string>,
  removed: string[],
  kept: KeptWorktree[],
): void {
  const removable = new Set(
    [...layout.checkouts, ...layout.baselines, ...layout.legacy].map((dir) =>
      canonicalPath(dir),
    ),
  );
  const containers = [
    layout.tasksRoot,
    layout.mergeRoot,
    layout.testerRoot,
    ...layout.checkouts,
    ...layout.baselines,
    ...layout.legacy,
  ];
  for (const dir of containers) {
    const abs = canonicalPath(dir);
    if (!fs.existsSync(abs)) continue;
    if (removed.includes(abs)) continue;
    if (isSheltered(sheltered, abs)) continue;
    if (kept.some(({ path: wt }) => isUnder(wt, abs))) continue;
    // A checkout or baseline that git still registers stays for its own repo pass.
    removeTreeSync(abs);
    if (removable.has(abs)) removed.push(abs);
  }
}

/** Kernel roots under a worktree root that pruning must never delete. */
export function protectedRootsFor(
  runtime: CleanupRuntime,
  artifactRoot: string,
): Set<string> {
  const roots = new Set<string>([canonicalPath(artifactRoot)]);
  for (const p of [runtime.paths, ...runtime.repoPaths]) {
    roots.add(canonicalPath(p.recordsRoot));
    roots.add(canonicalPath(p.sessionsDir));
  }
  return roots;
}

/** True when `abs` is a kernel root or contains one. */
export function isSheltered(sheltered: Set<string>, abs: string): boolean {
  if (sheltered.has(abs)) return true;
  for (const root of sheltered) {
    if (isUnder(root, abs)) return true;
  }
  return false;
}
/** True when git registers any worktree this goal owns. */
async function hasRegisteredEntries(
  runtime: CleanupRuntime,
  goalRef: string,
  taskPrefix: string,
  scratchNames: Set<string>,
  known: Set<string>,
): Promise<boolean> {
  for (const [index] of repoEntries(runtime)) {
    const { paths } = repoAt(runtime, index);
    let entries: WorktreeEntry[];
    try {
      entries = await listWorktrees(paths.repoRoot);
    } catch {
      continue;
    }
    const root = canonicalPath(paths.repoRoot);
    for (const entry of entries) {
      const wt = canonicalPath(entry.path);
      if (wt === root) continue;
      if (
        taskSlugFor(entry, taskPrefix) !== undefined ||
        isGoalSweepTarget(entry, wt, index, goalRef, scratchNames, known)
      )
        return true;
    }
  }
  return false;
}

/**
 * Landed by branch state, or a deleted branch whose worktrees are still
 * registered (used then removed). A queued goal with no entries is not landed.
 */
async function goalLanded(
  runtime: CleanupRuntime,
  goal: string,
  goalRef: string,
  taskPrefix: string,
  scratchNames: Set<string>,
  known: Set<string>,
): Promise<boolean> {
  const repoRoot = runtime.paths.repoRoot;
  const branch = `factory/${goal}`;
  if (await goalBranchExists(repoRoot, branch))
    return isGoalBranchLanded(
      repoRoot,
      branch,
      runtime.configs.repo.baseBranch,
    );
  return hasRegisteredEntries(
    runtime,
    goalRef,
    taskPrefix,
    scratchNames,
    known,
  );
}

/**
 * Removes one landed goal's worktrees: its checkouts, task worktrees and
 * scratch. Branches stay; a worktree with uncommitted work stays. Returns the
 * canonical paths removed and the kept trees with their reasons. Unlanded
 * goals return empty lists.
 */
export async function removeLandedGoalWorktrees(
  runtime: CleanupRuntime,
  goal: string,
): Promise<LandedGoalCleanup> {
  const layout = goalLayout(runtime, goal);
  const known = knownGoalPaths(runtime, layout, goal);
  const goalRef = `refs/heads/factory/${goal}`;
  const taskPrefix = `refs/heads/factory-task/${goal}/`;
  const scratchNames = new Set([
    `${goal}-merge`,
    `${goal}-baseline`,
    `${goal}-tester`,
  ]);
  if (
    !(await goalLanded(runtime, goal, goalRef, taskPrefix, scratchNames, known))
  )
    return { removed: [], kept: [] };
  // A landed goal retires its goal-level owners.
  reclaimGoalBaselines(path.join(runtime.paths.recordsRoot, goal));
  const removed: string[] = [];
  const kept: KeptWorktree[] = [];
  const tasks = new Map<string, TaskWorktree[]>();
  for (const [index] of repoEntries(runtime)) {
    const { repo, paths } = repoAt(runtime, index);
    const swept = await sweepRepoGoalWorktrees(
      repo,
      paths.repoRoot,
      index,
      goalRef,
      taskPrefix,
      scratchNames,
      known,
      tasks,
    );
    removed.push(...swept.removed);
    kept.push(...swept.kept);
  }
  removed.push(...(await removeTaskGroups(tasks, kept)));
  removeGoalContainers(
    layout,
    protectedRootsFor(runtime, path.dirname(runtime.paths.goalDir)),
    removed,
    kept,
  );
  // Container dirs go by fs.rm, which can orphan a registration only prune
  // clears.
  for (const [index] of repoEntries(runtime)) {
    const { paths } = repoAt(runtime, index);
    await pruneSweptWorktrees(paths.repoRoot);
  }
  return { removed: removed.sort(), kept };
}
