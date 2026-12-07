/** Landed goals drop their worktrees. */

import fs from "node:fs";
import path from "node:path";

import { canonicalPath } from "../../core/fs.js";
import { git } from "../../core/git/exec.js";
import type { WorktreeEntry } from "../../core/git/types.js";
import type { Repo } from "../../core/git/repo.js";
import type { CleanupRuntime } from "./types.js";

import type { GoalPaths } from "../types.js";
import {
  hasUncommittedWork,
  isUnder,
  listWorktrees,
  pruneSweptWorktrees,
  removeWorktree,
} from "./sweep.js";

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

/**
 * True when `factory/<goal>` is merged into the base branch: either the local
 * base or `origin/<base>` when that remote ref exists. A missing branch or a
 * git failure reads as not landed, so an unsure probe never deletes. Equal
 * tips read as not landed (a just-created branch equals its base).
 */
export async function isGoalBranchLanded(
  repoRoot: string,
  integrationBranch: string,
  baseBranch: string,
): Promise<boolean> {
  if (
    !(await refExists(repoRoot, `refs/heads/${integrationBranch}`)) &&
    !(await refExists(repoRoot, integrationBranch))
  ) {
    return false;
  }
  const tip = await tipOf(repoRoot, integrationBranch);
  if (tip === undefined) return false;
  if (await refExists(repoRoot, `refs/remotes/origin/${baseBranch}`)) {
    const baseTip = await tipOf(repoRoot, `origin/${baseBranch}`);
    if (baseTip !== undefined && baseTip !== tip) {
      if (await ancestorOf(repoRoot, integrationBranch, `origin/${baseBranch}`))
        return true;
    }
  }
  if (
    (await refExists(repoRoot, `refs/heads/${baseBranch}`)) ||
    (await refExists(repoRoot, baseBranch))
  ) {
    const baseTip = await tipOf(repoRoot, baseBranch);
    if (baseTip !== undefined && baseTip !== tip) {
      if (await ancestorOf(repoRoot, integrationBranch, baseBranch))
        return true;
    }
  }
  return false;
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
): Promise<{ removed: string[]; kept: string[]; pruned: boolean }> {
  const removed: string[] = [];
  const kept: string[] = [];
  let entries: WorktreeEntry[];
  try {
    entries = await listWorktrees(repoRoot);
  } catch {
    return { removed, kept, pruned: false };
  }
  const root = canonicalPath(repoRoot);
  let pruned = false;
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
    if (await hasUncommittedWork(wt)) {
      kept.push(wt);
      continue;
    }
    await removeWorktree(repo, repoRoot, wt);
    removed.push(wt);
    pruned = true;
  }
  return { removed, kept, pruned };
}

/** True when any worktree in a task group holds uncommitted work. */
async function groupHasUncommittedWork(
  group: TaskWorktree[],
): Promise<boolean> {
  for (const { wt } of group) {
    if (await hasUncommittedWork(wt)) return true;
  }
  return false;
}

/** Removes every clean task group; a group with dirty work stays whole. */
async function removeTaskGroups(
  tasks: Map<string, TaskWorktree[]>,
  kept: string[],
): Promise<string[]> {
  const removed: string[] = [];
  for (const group of tasks.values()) {
    if (await groupHasUncommittedWork(group)) {
      for (const { wt } of group) kept.push(wt);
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
  kept: string[],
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
    if (kept.some((wt) => isUnder(wt, abs))) continue;
    // A checkout or baseline that git still registers stays for its own repo pass.
    fs.rmSync(abs, { recursive: true, force: true });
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
/**
 * Removes one landed goal's worktrees: its checkouts, task worktrees and
 * scratch. Branches stay; a worktree with uncommitted work stays. Returns the
 * canonical paths removed. Unlanded goals return [].
 */
export async function removeLandedGoalWorktrees(
  runtime: CleanupRuntime,
  goal: string,
): Promise<string[]> {
  const landed = await isGoalBranchLanded(
    runtime.paths.repoRoot,
    `factory/${goal}`,
    runtime.configs.repo.baseBranch,
  );
  if (!landed) return [];
  const layout = goalLayout(runtime, goal);
  const known = knownGoalPaths(runtime, layout, goal);
  const goalRef = `refs/heads/factory/${goal}`;
  const taskPrefix = `refs/heads/factory-task/${goal}/`;
  const scratchNames = new Set([
    `${goal}-merge`,
    `${goal}-baseline`,
    `${goal}-tester`,
  ]);
  const removed: string[] = [];
  const kept: string[] = [];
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
    if (swept.pruned) await pruneSweptWorktrees(paths.repoRoot);
  }
  removed.push(...(await removeTaskGroups(tasks, kept)));
  if (tasks.size > 0) {
    for (const [index] of repoEntries(runtime)) {
      const { paths } = repoAt(runtime, index);
      await pruneSweptWorktrees(paths.repoRoot);
    }
  }
  removeGoalContainers(
    layout,
    protectedRootsFor(runtime, path.dirname(runtime.paths.goalDir)),
    removed,
    kept,
  );
  return removed.sort();
}
