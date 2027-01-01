/**
 * Pre-dispatch task-worktree state: a worktree a crashed run left detached
 * at its task branch tip is healed onto the branch here, before dispatch.
 * A detached state that cannot be proven to belong to the task branch is
 * unhealable: it warns in the launch log (naming the slug, the state and
 * the mismatch) rather than becoming a preflight finding, and the task
 * parks on dispatch. A worktree attached to a branch — its task branch or
 * a foreign one — is left untouched for the settler turn.
 * The goal branch is re-read live: a stale setup cause citing it missing
 * does not persist while it exists, and a genuinely absent one is a finding
 * when the goal was already launched (its checkout or a task worktree is
 * present). On a first launch neither exists yet and recovery creates the
 * branch.
 */

import fs from "node:fs";
import { logger } from "../../core/logger.js";
import { terminalFactFromRecords } from "../derive-task-facts.js";
import type { Finding } from "../findings.js";
import type {
  ArtifactStore,
  ConfigFiles,
  GoalPaths,
  KernelRuntime,
  LaunchTarget,
  TaskFile,
} from "../types.js";
import { probeBaseBranch } from "../goal-base.js";
import {
  healDetachedTaskWorktree,
  unhealableMessage,
} from "../worktree/heal.js";
import { repoTaskWorktreePath, taskBranchName } from "../worktree/names.js";
import { TERMINAL } from "../worktree/reclaim-state.js";
import type { TaskWorktreeHeal } from "../worktree/types.js";
import type { TaskWorktreePreflight } from "./types.js";

/** One pseudo-runtime view the worktree name helpers read. */
function nameRuntime(
  paths: GoalPaths,
  repoPaths: readonly GoalPaths[],
  target?: LaunchTarget,
): Pick<KernelRuntime, "paths" | "repoPaths" | "target"> {
  return { paths, repoPaths, ...(target ? { target } : {}) };
}

async function goalBranchFindings(
  repoPaths: readonly GoalPaths[],
  seenRepos: ReadonlySet<string>,
  file: ConfigFiles["repo"],
): Promise<Finding[]> {
  const findings: Finding[] = [];
  for (const repo of repoPaths) {
    if (!fs.existsSync(repo.goalCheckout) && !seenRepos.has(repo.repoRoot))
      continue;
    const probe = await probeBaseBranch(repo.repoRoot, repo.integrationBranch);
    if (probe.kind === "found") continue;
    if (probe.kind === "unknown") {
      findings.push({
        file,
        key: "baseBranch",
        message: `could not check branch "${repo.integrationBranch}" in ${repo.repoRoot}: ${probe.reason}`,
        scope: "warning",
      });
      continue;
    }
    findings.push({
      file,
      key: "baseBranch",
      message: `branch "${repo.integrationBranch}" does not exist in ${repo.repoRoot}`,
      scope: "blocking",
    });
  }
  return findings;
}

/**
 * The launch sweep removes settled (merged/finished/cancelled) task trees
 * after preflight, so their HEAD state must not block or be healed here.
 */
async function settledSlugs(
  store: ArtifactStore,
  tasks: readonly TaskFile[],
): Promise<Set<string>> {
  const records =
    typeof store.listRecords === "function" ? await store.listRecords() : [];
  const settled = new Set<string>();
  for (const task of tasks) {
    const fact = terminalFactFromRecords(records, task.slug, task.kind);
    if (fact && TERMINAL.has(fact.status)) settled.add(task.slug);
  }
  return settled;
}

/**
 * Heals every healable detached task worktree, per repo, before dispatch:
 * detached-at-tip trees heal onto the branch, while unhealable detached
 * states warn in the launch log and park the task on dispatch rather than
 * becoming preflight findings. Worktrees attached to a branch — their task
 * branch or a foreign one — are left untouched for the settler turn, and
 * trees a launch has not created yet are untouched.
 */
export async function taskWorktreePreflight(args: {
  paths: GoalPaths;
  repoPaths: readonly GoalPaths[];
  target?: LaunchTarget;
  store: ArtifactStore;
  files: ConfigFiles;
}): Promise<TaskWorktreePreflight> {
  const findings: Finding[] = [];
  const healed: TaskWorktreeHeal[] = [];
  const { files, paths, repoPaths, store, target } = args;
  if (typeof store.listTasks !== "function") return { findings, healed };
  const tasks = await store.listTasks();
  const settled = await settledSlugs(store, tasks);
  const runtime = nameRuntime(paths, repoPaths, target);
  const seenRepo = new Set<string>();
  for (const task of tasks) {
    if (task.nogit === true) continue;
    const branch = taskBranchName(runtime, task.slug);
    for (const repoPathsOfTask of repoPaths) {
      const wtPath = repoTaskWorktreePath(runtime, task.slug, repoPathsOfTask);
      if (!fs.existsSync(wtPath)) continue;
      seenRepo.add(repoPathsOfTask.repoRoot);
      if (settled.has(task.slug)) continue;
      const outcome = await healDetachedTaskWorktree({
        repoRoot: repoPathsOfTask.repoRoot,
        wtPath,
        branch,
        slug: task.slug,
      });
      if (outcome.kind === "healed") healed.push(outcome.heal);
      // An unhealable task worktree must not block every relaunch of the goal:
      // preflight warns in the launch log rather than refusing the launch, and
      // the ensure path parks that one task as a setup failure when it is
      // dispatched (a parked task is not terminal, so settledSlugs cannot
      // exempt it).
      else if (outcome.kind === "unhealable")
        logger.warn(
          `${unhealableMessage(outcome)} in repo ${repoPathsOfTask.repoRoot}; the task parks on dispatch`,
        );
    }
  }
  findings.push(...(await goalBranchFindings(repoPaths, seenRepo, files.repo)));
  return { findings, healed };
}
