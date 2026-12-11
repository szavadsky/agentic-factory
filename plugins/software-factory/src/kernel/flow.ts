/**
 * The flow facade: the dispatch action entry point and what dispatch may read
 * from a step's result. The step's phases live in `flow-step.ts` and
 * `flow-turn.ts`; gates, checks, timeouts and result contracts each have their
 * own `flow-*.ts` module.
 */

import fs from "node:fs";
import { git } from "../core/git/exec.js";
import type { Release } from "../core/semaphores-types.js";
import { runChecks } from "./flow-checks.js";
import { findStep, flowOf } from "./flow-context.js";
import { taskMeta } from "./flow-meta.js";
import type { TaskActionResult } from "./flow-state.js";
import { runStep } from "./flow-step.js";
import { type MergeResult, mergeTask } from "./integrate.js";
import { recordUpscopeRemainder } from "./integrate/upscope-concern.js";
import type { DrainController } from "./signals.js";
import { appendFinish, appendPark, type SpikeFinishTarget } from "./record.js";
import type { Action, KernelRuntime, TaskFile, TaskState } from "./types.js";
import {
  branchExists,
  headSha,
  reclaimTaskTree,
  taskBranchName,
  taskRepoWorktrees,
} from "./worktree.js";

/**
 * Each repo's checkout to probe at spike finish, pairing the permanent
 * `goalCheckout` owner with that repo's own task commit.
 */
async function spikeFinishTargets(
  runtime: KernelRuntime,
  task: TaskFile,
  commit?: string,
): Promise<(string | SpikeFinishTarget)[]> {
  if (task.kind !== "spike" || task.nogit || task.promote) {
    return runtime.repoPaths.map((p) => p.goalCheckout);
  }
  const worktrees = await taskRepoWorktrees(runtime, task.slug);
  return Promise.all(
    worktrees.map(async ({ paths, path: worktree }, index) => {
      if (fs.existsSync(worktree)) {
        return {
          reportRepo: paths.goalCheckout,
          probeDir: worktree,
          commit: await headSha(worktree),
        };
      }
      const branch = taskBranchName(runtime, task.slug);
      if (await branchExists(runtime, branch, paths)) {
        const res = await git(paths.repoRoot, [
          "rev-parse",
          `refs/heads/${branch}`,
        ]);
        return {
          reportRepo: paths.goalCheckout,
          probeDir: paths.repoRoot,
          commit: res.stdout.trim(),
        };
      }
      return {
        reportRepo: paths.goalCheckout,
        commit:
          index === 0 && commit !== undefined
            ? commit
            : fs.existsSync(paths.goalCheckout)
              ? await headSha(paths.goalCheckout)
              : undefined,
      };
    }),
  );
}

export type { TaskActionResult } from "./flow-state.js";
export { TIMEOUT_SETTLE_GRACE_MS } from "./flow-timeouts.js";

/** Executes one dispatch action; every script step writes its own record. */
export async function executeTaskAction(
  runtime: KernelRuntime,
  task: TaskFile,
  action: Action,
  iteration: number,
  state: TaskState,
  signals?: DrainController,
  release?: Release,
): Promise<TaskActionResult | MergeResult> {
  if (action.kind === "step") {
    const flow = flowOf(runtime, task);
    const step = findStep(flow, action.step);
    return runStep({
      runtime,
      task,
      state,
      iteration,
      step,
      flow,
      tier: action.tier,
      signals,
      semaphoresHeld: action.semaphoresHeld,
      release,
    });
  }
  if (action.kind === "checks") {
    return runChecks(runtime, task, state, iteration);
  }
  if (action.kind === "merge") {
    return mergeTask(runtime, task, iteration, state);
  }
  if (action.kind === "finish") {
    await recordUpscopeRemainder(runtime, task, iteration, state.round);
    await appendFinish(
      runtime.store,
      await spikeFinishTargets(runtime, task, state.commit),
      taskMeta(task, state, iteration),
      task,
      state.commit,
    );
    await reclaimTaskTree(runtime, task.slug);
    return {};
  }
  if (action.kind === "park") {
    await appendPark(
      runtime.store,
      taskMeta(task, state, iteration),
      action.cause,
    );
    return {};
  }
  return {};
}
