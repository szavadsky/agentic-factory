/** Landing a merged task. */

import * as path from "node:path";
import { errorMessage } from "../../core/text.js";
import { preexistingRed, recordedBaseGates } from "../baseline.js";
import { withCutPreexisting } from "../cut-gates.js";
import { makeCause } from "../cause.js";
import { preexistingWithLedger } from "../gate-identity-ledger.js";
import { integrationExclusive } from "../integration-lock.js";
import { taskMeta } from "../flow-meta.js";
import { appendFinish, finishWithInfraError, scriptMeta } from "../record.js";
import { taskArchitect } from "../tasks.js";
import type { KernelRuntime, TaskFile, TaskState } from "../types.js";
import { reclaimTaskTree, removeMergeScratches } from "../worktree.js";
import { IntegrationMovedError, refMoveAndSync } from "./merge.js";
import {
  recoverOpenMerge,
  rollbackRefMoves,
  squashTaskBranches,
  taskBranchAhead,
} from "./landing.js";
import { mergeChecks } from "./merge-gates.js";
import { recordUpscopeRemainder } from "./upscope-concern.js";
import type { MergeChecksOutcome, MergePlan, MergeResult } from "./types.js";

/**
 * Serial squash-merge queue. The squash commit is built and gated in a scratch
 * worktree detached at the current integration head; the integration ref moves
 * only after green, and the stable goal checkout is synced afterwards.
 */
/** Moves integration refs to the gated squash commits and records the merge. */
async function landMergedTask(
  runtime: KernelRuntime,
  task: TaskFile,
  iteration: number,
  round: number,
  landing: MergePlan,
  checked: Extract<MergeChecksOutcome, { kind: "ok" }>,
): Promise<void> {
  const { checks, skipCause, testRuntimesFrom } = checked;
  const turn = await runtime.store.startRecord({
    ...scriptMeta(iteration, "merge", {
      slug: task.slug,
      round,
      architect: taskArchitect(task),
    }),
    commit: landing.commit,
    refMoves: landing.refMoves,
  });
  try {
    for (const move of landing.refMoves) {
      const squash = landing.squashes.find(
        (candidate) => candidate.paths.repoRoot === move.repoRoot,
      );
      if (!squash) {
        throw new Error(`no squash found for ref move at ${move.repoRoot}`);
      }
      await refMoveAndSync(runtime, move.to, move.from, squash.paths);
    }
  } catch (err) {
    try {
      const rollback = await rollbackRefMoves(runtime, landing.refMoves);
      await removeMergeScratches(runtime);
      const failedRepos = rollback.conflicts.map((move) =>
        path.basename(move.repoRoot),
      );
      const note = `; rolled back ${rollback.rolledBack.length} ref moves${
        failedRepos.length > 0
          ? `; could not roll back: ${failedRepos.join(", ")}`
          : ""
      }`;
      await turn.finish({
        ok: false,
        cause:
          err instanceof IntegrationMovedError
            ? makeCause("integration-moved", `${err.detail}${note}`)
            : makeCause("merge-failed", `${errorMessage(err)}${note}`),
        refMoves: [],
      });
    } catch (rollbackErr) {
      await finishWithInfraError(turn, rollbackErr);
      throw rollbackErr;
    }
    return;
  }
  await turn.finish({
    ok: true,
    commit: landing.commit,
    refMoves: landing.refMoves,
    checks,
    ...(skipCause ? { cause: skipCause } : {}),
    ...(testRuntimesFrom !== undefined ? { testRuntimesFrom } : {}),
  });
}

export async function mergeTask(
  runtime: KernelRuntime,
  task: TaskFile,
  iteration: number,
  state: TaskState,
): Promise<MergeResult> {
  return integrationExclusive(runtime, async () => {
    const round = state.round;
    const records = await runtime.store.listRecords();
    // The remainder lands on the record before any ref moves, so
    // review → merge → follow-up ordering holds on success, rollback and
    // empty-landing retries alike.
    await recordUpscopeRemainder(runtime, task, iteration, round);
    if (
      records.some(
        (r) => r.slug === task.slug && r.step === "merge" && r.ok === true,
      )
    ) {
      // Terminal fact landed (or already had): reclaim the tree mid-run; the
      // guard in reclaimTaskTree keeps parked/open-turn trees.
      await reclaimTaskTree(runtime, task.slug);
      return {};
    }
    if (await recoverOpenMerge(runtime, task, records, iteration, round)) {
      await reclaimTaskTree(runtime, task.slug);
      return {};
    }

    // A nogit development task that committed nothing ends with its report
    // and no merge; one that committed lands like any development task.
    if (task.nogit && !(await taskBranchAhead(runtime, task))) {
      await appendFinish(
        runtime.store,
        runtime.repoPaths.map((p) => p.goalCheckout),
        taskMeta(task, state, iteration),
        task,
      );
      await reclaimTaskTree(runtime, task.slug);
      return {};
    }
    const landing = await squashTaskBranches(
      runtime,
      task,
      iteration,
      round,
      records,
    );
    if (!landing) return {};
    const base = recordedBaseGates(records);
    const preexisting = await preexistingWithLedger(
      runtime.store,
      records,
      withCutPreexisting(records, task.slug, preexistingRed(base)),
      { base, task, flows: runtime.configs.process.flows },
    );
    const checked = await mergeChecks(
      runtime,
      task,
      iteration,
      round,
      landing,
      records,
      preexisting,
    );
    if (checked.kind === "failed") return {};
    if (checked.kind === "infra") {
      return checked.cancelled ? { cancelled: true } : { infra: checked.infra };
    }
    await landMergedTask(runtime, task, iteration, round, landing, checked);
    await reclaimTaskTree(runtime, task.slug);
    return {};
  });
}
