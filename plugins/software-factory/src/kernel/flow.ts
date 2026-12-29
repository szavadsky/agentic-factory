/**
 * The flow facade: the dispatch action entry point and what dispatch may read
 * from a step's result. The step's phases live in `flow-step.ts` and
 * `flow-turn.ts`; gates, checks, timeouts and result contracts each have their
 * own `flow-*.ts` module.
 */

import fs from "node:fs";
import { git } from "../core/git/exec.js";
import { runChecks } from "./flow-checks.js";
import { findStep, flowOf } from "./flow-context.js";
import { taskMeta } from "./flow-meta.js";
import type { TaskActionResult } from "./flow-state.js";
import { runStep } from "./flow-step.js";
import type { ActionSlotHolds } from "./flow-types.js";
import { type MergeResult, mergeTask } from "./integrate.js";
import { recordUpscopeRemainder } from "./integrate/upscope-concern.js";
import { runWithLeaseContext } from "../core/lease-context.js";
import { acquireScriptLease, scriptAdmissionFailure } from "./turn-leases.js";
import { acquireScriptSlot, releaseSlot } from "./turn-slots.js";
import type { TurnLeaseOptions } from "./turn-leases-types.js";
import { taskLeasePriority } from "./next.js";
import type { DrainController } from "./signals.js";
import { appendFinish, appendPark, type SpikeFinishTarget } from "./record.js";
import type {
  Action,
  KernelRuntime,
  ParkEvidence,
  TaskFile,
  TaskState,
} from "./types.js";
import {
  branchExists,
  headSha,
  reclaimTaskTree,
  taskBranchName,
  taskBranchNameIfKnown,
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

export async function withScriptSlot<T>(
  runtime: KernelRuntime,
  holds: ActionSlotHolds | undefined,
  run: () => Promise<T>,
  options: TurnLeaseOptions = {},
): Promise<T> {
  const hold = await acquireScriptLease(
    runtime,
    options,
    holds?.script,
    holds?.notify,
  );
  try {
    return await runWithLeaseContext(hold.lease, run);
  } finally {
    hold.release();
  }
}

async function endTask(
  runtime: KernelRuntime,
  task: TaskFile,
  action: Extract<Action, { kind: "finish" | "park" }>,
  iteration: number,
  state: TaskState,
): Promise<TaskActionResult> {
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
  const commit = state.parkEvidence?.commit ?? state.commit;
  const branch = task.nogit
    ? undefined
    : taskBranchNameIfKnown(runtime, task.slug);
  const evidence: ParkEvidence = {
    ...state.parkEvidence,
    ...(branch !== undefined ? { branch } : {}),
    ...(commit !== undefined ? { commit } : {}),
  };
  await appendPark(
    runtime.store,
    taskMeta(task, state, iteration),
    action.cause,
    evidence,
  );
  return {};
}

/** Executes one dispatch action; every script step writes its own record. */
export async function executeTaskAction(
  runtime: KernelRuntime,
  task: TaskFile,
  action: Action,
  iteration: number,
  state: TaskState,
  signals?: DrainController,
  holds?: ActionSlotHolds,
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
      ...(holds?.script !== undefined ? { scriptRelease: holds.script } : {}),
      ...(holds?.notify !== undefined ? { notifySlot: holds.notify } : {}),
      ...(holds?.agentGate !== undefined ? { agentGate: holds.agentGate } : {}),
      ...(holds?.agentTicket !== undefined
        ? { agentTicket: holds.agentTicket }
        : {}),
      ...(holds?.agentLease !== undefined
        ? { agentLease: holds.agentLease }
        : {}),
    });
  }
  if (action.kind === "finish" || action.kind === "park") {
    // Dispatch runs these inline and they only write records and reclaim a
    // worktree: the local slot alone, so no other launch's lease stalls it.
    const script = holds?.script ?? (await acquireScriptSlot(runtime));
    try {
      return await endTask(runtime, task, action, iteration, state);
    } finally {
      releaseSlot(script, holds?.notify);
    }
  }
  return withScriptSlot(
    runtime,
    holds,
    async () => {
      if (action.kind === "checks") {
        return runChecks(runtime, task, state, iteration);
      }
      if (action.kind === "merge") {
        return mergeTask(runtime, task, iteration, state);
      }
      return {};
    },
    {
      priority: taskLeasePriority(state, runtime.configs.process.flows),
      signal: (signals ?? runtime.signals)?.signal,
    },
  ).catch((error) => {
    const result = scriptAdmissionFailure(error);
    if (result === undefined) throw error;
    return result;
  });
}
