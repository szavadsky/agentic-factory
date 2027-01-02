/**
 * The `checks` action: merge the goal head into the task branch, then run the
 * task gates. A conflicting merge hands the flow one extra dev turn instead of
 * parking; a red gate on the merged tree stays the normal fix turn's job. It
 * never turns an agent.
 */

import { preexistingRed, recordedBaseGates } from "./baseline.js";
import { waitForInFlightBaseChecks } from "./baseline-recheck.js";
import { withCutPreexisting } from "./cut-gates.js";
import { runTaskGates } from "./flow-gates.js";
import { flowOf } from "./flow-context.js";
import { taskMeta } from "./flow-meta.js";
import {
  branchSyncDue,
  recordSyncConflict,
  recordSyncRefusal,
  recordSyncSetupFailure,
  syncTaskBranch,
} from "./flow-sync.js";
import type { TaskActionResult } from "./flow-state.js";
import { openTaskWorktree } from "./flow-worktree.js";
import { devCicdGateCatalog } from "./dev-cicd-gates.js";
import { preexistingWithLedger } from "./gate-identity-ledger.js";
import { taskLeasePriority } from "./next.js";
import type { KernelRuntime, TaskFile, TaskState } from "./types.js";

export async function runChecks(
  runtime: KernelRuntime,
  task: TaskFile,
  state: TaskState,
  iteration: number,
): Promise<TaskActionResult> {
  const opened = await openTaskWorktree(runtime, task, state, iteration);
  if ("result" in opened) return opened.result;
  const ensured = opened.ensured;
  const meta = taskMeta(task, state, iteration, flowOf(runtime, task));
  // A `nogit` type with no commits of its own delivers outside git: there is
  // no branch to keep current.
  // A settler-approved refused sync stays skipped until an authoring turn has run to clear it.
  if (!state.syncRetry && (await branchSyncDue(runtime, task))) {
    // A continuation's creation merge is also an advance with no turn of its
    // own, so its record is written even when the head is already contained.
    const synced = await syncTaskBranch(runtime, meta, ensured, {
      recordCurrent: task.base !== undefined && ensured.created,
    });
    if (synced.kind === "conflict") {
      await recordSyncConflict(runtime, meta, synced.paths);
      return {};
    }
    if (synced.kind === "refused") {
      await recordSyncRefusal(runtime, meta, synced.detail);
      return {};
    }
    if (synced.kind === "setup-failed") {
      return recordSyncSetupFailure(runtime, meta, synced.detail);
    }
  }
  // Gate attribution never races an in-flight base check or recheck.
  await waitForInFlightBaseChecks(runtime.store.goalDir);
  const prior = await runtime.store.listRecords();
  const base = recordedBaseGates(prior);
  const preexisting = await preexistingWithLedger(
    runtime.store,
    prior,
    withCutPreexisting(prior, task.slug, preexistingRed(base)),
    {
      base,
      task,
      flows: runtime.configs.process.flows,
      gateCatalog: devCicdGateCatalog(runtime),
    },
  );
  const gated = await runTaskGates(
    runtime,
    task,
    meta,
    ensured.path,
    preexisting,
    prior,
    taskLeasePriority(state, runtime.configs.process.flows),
  );
  if (gated.infra) return { infra: gated.infra };
  if (gated.cancelled) return { cancelled: true };
  return {};
}
