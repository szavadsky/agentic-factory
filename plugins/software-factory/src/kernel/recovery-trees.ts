/** Recovering interrupted task worktrees: restore read-only steps, commit read-write ones. */
import path from "node:path";
import {
  worktreeConflictDetail,
  worktreeConflicts,
} from "../core/git/merge.js";
import { logger } from "../core/logger.js";
import { formatCause } from "./cause.js";
import { commitStep, restoreTaskRepos } from "./flow-commit.js";
import { flowStepById, stepGitAccess } from "./flow-steps.js";
import {
  isStoppedTaskSettlerStep,
  stoppedTaskSettlerStep,
} from "./pending-signal.js";
import type { KernelRuntime, StepRecord } from "./types.js";
import type { ensureTaskWorktree } from "./worktree.js";

async function recoveredWorktreeConflict(
  ensured: Awaited<ReturnType<typeof ensureTaskWorktree>>,
): Promise<string[]> {
  const conflictDetails: string[] = [];
  for (const entry of ensured.repos) {
    const conflictDetail = worktreeConflictDetail(
      await worktreeConflicts(entry.path),
    );
    if (conflictDetail) {
      conflictDetails.push(
        ensured.repos.length > 1
          ? `${path.basename(entry.repoRoot)}: ${conflictDetail}`
          : conflictDetail,
      );
    }
  }
  return conflictDetails.sort();
}

function isReadOnlyRecoveredStep(
  runtime: KernelRuntime,
  taskFlow: string,
  stepId: string,
): boolean {
  const flow = runtime.configs.process.flows[taskFlow];
  if (!flow) return false;
  const step =
    flowStepById(flow, stepId) ??
    (isStoppedTaskSettlerStep(stepId, flow)
      ? stoppedTaskSettlerStep(flow)
      : undefined);
  return step !== undefined && stepGitAccess(step) === "read";
}

/** Restores an interrupted read-only turn to its recorded start commit, or commits a read-write one. */
export async function settleInterruptedTask(
  runtime: KernelRuntime,
  slug: string,
  record: StepRecord,
  taskFlow: string,
  ensured: Awaited<ReturnType<typeof ensureTaskWorktree>>,
): Promise<void> {
  if (isReadOnlyRecoveredStep(runtime, taskFlow, record.step)) {
    try {
      const branches = new Map(
        ensured.repos.map((entry) => [entry.repoRoot, entry.branch]),
      );
      await restoreTaskRepos(runtime, slug, ensured.path, record, branches);
    } catch (err) {
      logger.warn(
        `[factory] could not restore read-only recovered turn of ${slug}: ${String(err)}`,
      );
    }
    return;
  }
  const conflictDetails = await recoveredWorktreeConflict(ensured);
  if (conflictDetails.length > 0) {
    logger.warn(
      `[factory] could not commit recovered turn of ${slug}: refusing to commit a worktree with ${conflictDetails.join("; ")}`,
    );
    return;
  }
  const result = await commitStep(
    runtime,
    { iteration: record.iteration, slug, round: record.round },
    ensured.path,
    `factory: ${slug} commit recovered turn`,
  );
  if (result.cause !== undefined)
    logger.warn(
      `[factory] could not commit recovered turn of ${slug}: ${formatCause(result.cause)}`,
    );
}
