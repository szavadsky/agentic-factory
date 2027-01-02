/** Landing a merged task. */

import * as path from "node:path";
import { errorMessage } from "../../core/text.js";
import { preexistingRed, recordedBaseGates } from "../baseline.js";
import { withCutPreexisting } from "../cut-gates.js";
import { makeCause } from "../cause.js";
import { devCicdGateCatalog } from "../dev-cicd-gates.js";
import { preexistingWithLedger } from "../gate-identity-ledger.js";
import { integrationExclusive } from "../integration-lock.js";
import { flowOf } from "../flow-context.js";
import { flowRevisionOf } from "../flow-revision.js";
import { taskMeta } from "../flow-meta.js";
import { taskLeasePriority } from "../next.js";
import { appendFinish, finishWithInfraError, scriptMeta } from "../record.js";
import { settleStandaloneUpscopeEscalation } from "../standalone-escalation.js";
import { taskArchitect } from "../tasks.js";
import type {
  Cause,
  KernelRuntime,
  StepRecord,
  TaskFile,
  TaskState,
} from "../types.js";
import {
  claimMergeScratchSlot,
  reclaimTaskTree,
  releaseMergeScratchSlot,
  removeMergeScratches,
} from "../worktree.js";
import {
  IntegrationMovedError,
  refMoveAndSync,
  withMergeNotes,
} from "./merge.js";
import { mergePlanStale, rollbackRefMoves } from "./landing-journal.js";
import { squashTaskBranches, taskBranchAhead } from "./landing.js";
import { recoverOpenMerge } from "./landing-recovery.js";
import { mergeChecks } from "./merge-gates.js";
import { recordUpscopeRemainder } from "./upscope-concern.js";
import type {
  LandingOutcome,
  MergeChecksOutcome,
  MergePlan,
  MergeResult,
} from "./types.js";

/** Combines a skip cause and merge notes into a single note cause, if any. */
function mergeNoteCause(
  skipCause: Cause | undefined,
  notes: readonly string[] | undefined,
): Cause | undefined {
  if (!notes?.length) return skipCause;
  const details = [skipCause?.detail, ...notes].filter(Boolean).join("; ");
  return makeCause("note", details);
}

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
  const mergeNotes = landing.mergeNotes;
  const turn = await runtime.store.startRecord({
    ...scriptMeta(iteration, "merge", {
      slug: task.slug,
      round,
      architect: taskArchitect(task),
      flowRevision: flowRevisionOf(flowOf(runtime, task)),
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
      await removeMergeScratches(runtime, landing.scratchSlot);
      const failedRepos = rollback.conflicts.map((move) =>
        path.basename(move.repoRoot),
      );
      const note = `; rolled back ${rollback.rolledBack.length} ref moves${
        failedRepos.length > 0
          ? `; could not roll back: ${failedRepos.join(", ")}`
          : ""
      }`;
      const failure =
        err instanceof IntegrationMovedError
          ? makeCause("integration-moved", `${err.detail}${note}`)
          : makeCause("merge-failed", `${errorMessage(err)}${note}`);
      await turn.finish({
        ok: false,
        cause: withMergeNotes(failure, mergeNotes),
        refMoves: [],
      });
    } catch (rollbackErr) {
      await finishWithInfraError(turn, rollbackErr);
      throw rollbackErr;
    }
    return;
  }
  const cause = mergeNoteCause(skipCause, mergeNotes);
  await turn.finish({
    ok: true,
    commit: landing.commit,
    refMoves: landing.refMoves,
    checks,
    ...(cause ? { cause } : {}),
    ...(testRuntimesFrom !== undefined ? { testRuntimesFrom } : {}),
  });
}

/** Preparations lost to a moved integration head retry this many times before surfacing infra. */
const MERGE_PREP_ATTEMPTS = 3;

export async function mergeTask(
  runtime: KernelRuntime,
  task: TaskFile,
  iteration: number,
  state: TaskState,
): Promise<MergeResult> {
  const lease = await claimMergeScratchSlot(runtime);
  try {
    return await mergeTaskAttempts(runtime, task, iteration, state, lease.slot);
  } finally {
    releaseMergeScratchSlot(runtime, lease);
  }
}

/**
 * A crashed landing's journal/planned commit must be recovered under the
 * publication lock before preparation builds on the head it leaves; with
 * no recoverable start there is nothing to recover and prep proceeds
 * lock-free.
 */
async function recoverBeforePreparation(
  runtime: KernelRuntime,
  task: TaskFile,
  iteration: number,
  round: number,
  records: readonly StepRecord[],
  scratchSlot: number,
): Promise<boolean> {
  const needsRecovery = records.some(
    (r) =>
      r.slug === task.slug &&
      r.step === "merge" &&
      !!r.commit &&
      r.ok !== true &&
      (!r.endedAt || r.stop?.kind === "infra"),
  );
  if (!needsRecovery) return false;
  return integrationExclusive(runtime, async () => {
    const fresh = await runtime.store.listRecords();
    if (
      fresh.some(
        (r) => r.slug === task.slug && r.step === "merge" && r.ok === true,
      )
    ) {
      await reclaimTaskTree(runtime, task.slug);
      return true;
    }
    if (
      await recoverOpenMerge(
        runtime,
        task,
        fresh,
        iteration,
        round,
        scratchSlot,
      )
    ) {
      await reclaimTaskTree(runtime, task.slug);
      return true;
    }
    return false;
  });
}

/**
 * The only lock-held phase of a prepared merge: terminal recheck, journal
 * recovery recheck, stale check against the integration head, then ref
 * publication.
 */
async function publishPreparedMerge(
  runtime: KernelRuntime,
  task: TaskFile,
  iteration: number,
  round: number,
  landing: MergePlan,
  checked: Extract<MergeChecksOutcome, { kind: "ok" }>,
  scratchSlot: number,
): Promise<"landed" | "stale"> {
  return integrationExclusive(runtime, async () => {
    const fresh = await runtime.store.listRecords();
    if (
      fresh.some(
        (r) => r.slug === task.slug && r.step === "merge" && r.ok === true,
      )
    ) {
      await reclaimTaskTree(runtime, task.slug);
      return "landed";
    }
    if (
      await recoverOpenMerge(
        runtime,
        task,
        fresh,
        iteration,
        round,
        scratchSlot,
      )
    ) {
      await reclaimTaskTree(runtime, task.slug);
      return "landed";
    }
    if (await mergePlanStale(runtime, landing)) return "stale";
    await landMergedTask(runtime, task, iteration, round, landing, checked);
    await reclaimTaskTree(runtime, task.slug);
    return "landed";
  });
}

/**
 * Settles a squash outcome that needs no publication and returns its plan
 * otherwise: returns undefined for kind "failed" (the failure record is
 * already written) and for kind "finish" after `appendFinish` and
 * `reclaimTaskTree` (undefined = settled); returns `planned.plan` for
 * kind "plan", whose landing still needs gating and publication (plan =
 * proceed to gating).
 */
async function landingPlanOrSettled(
  runtime: KernelRuntime,
  task: TaskFile,
  state: TaskState,
  iteration: number,
  planned: LandingOutcome,
): Promise<MergePlan | undefined> {
  if (planned.kind === "failed") return undefined;
  if (planned.kind === "finish") {
    await appendFinish(
      runtime.store,
      runtime.repoPaths.map((p) => p.goalCheckout),
      taskMeta(task, state, iteration, flowOf(runtime, task)),
      task,
      undefined,
      planned.mergeNotes?.length
        ? makeCause("note", planned.mergeNotes.join("; "))
        : undefined,
    );
    settleStandaloneUpscopeEscalation(
      runtime,
      task,
      await runtime.store.listRecords(),
    );
    await reclaimTaskTree(runtime, task.slug);
    return undefined;
  }
  return planned.plan;
}

/**
 * Preparation — squash building and merge gates — runs outside
 * `integrationExclusive` in the claimed scratch slot; only journal recovery,
 * the stale check and `landMergedTask`'s ref publication run inside the lock;
 * a preparation whose head moved retries on the new head.
 */
async function mergeTaskAttempts(
  runtime: KernelRuntime,
  task: TaskFile,
  iteration: number,
  state: TaskState,
  scratchSlot: number,
): Promise<MergeResult> {
  for (let attempt = 0; attempt < MERGE_PREP_ATTEMPTS; attempt++) {
    const round = state.round;
    const records = await runtime.store.listRecords();
    // The remainder lands on the record before any ref moves, so
    // review → merge → follow-up ordering holds on success, rollback and
    // empty-landing retries alike.
    await recordUpscopeRemainder(runtime, task, iteration, round);
    if (
      records.some(
        (r) =>
          r.slug === task.slug &&
          (r.step === "merge" || r.step === "finish") &&
          r.ok === true,
      )
    ) {
      // Terminal fact landed (or already had): reclaim the tree mid-run; the
      // guard in reclaimTaskTree keeps parked/open-turn trees.
      settleStandaloneUpscopeEscalation(runtime, task, records);
      await reclaimTaskTree(runtime, task.slug);
      return {};
    }

    if (
      await recoverBeforePreparation(
        runtime,
        task,
        iteration,
        round,
        records,
        scratchSlot,
      )
    ) {
      settleStandaloneUpscopeEscalation(
        runtime,
        task,
        await runtime.store.listRecords(),
      );
      return {};
    }

    // A nogit development task that committed nothing ends with its report
    // and no merge; one that committed lands like any development task.
    if (task.nogit && !(await taskBranchAhead(runtime, task))) {
      await appendFinish(
        runtime.store,
        runtime.repoPaths.map((p) => p.goalCheckout),
        taskMeta(task, state, iteration, flowOf(runtime, task)),
        task,
      );
      settleStandaloneUpscopeEscalation(runtime, task, records);
      await reclaimTaskTree(runtime, task.slug);
      return {};
    }
    const planned = await squashTaskBranches(
      runtime,
      task,
      iteration,
      round,
      records,
      scratchSlot,
    );
    const landing = await landingPlanOrSettled(
      runtime,
      task,
      state,
      iteration,
      planned,
    );
    if (landing === undefined) return {};
    const base = recordedBaseGates(records);
    const preexisting = await preexistingWithLedger(
      runtime.store,
      records,
      withCutPreexisting(records, task.slug, preexistingRed(base)),
      {
        base,
        task,
        flows: runtime.configs.process.flows,
        gateCatalog: devCicdGateCatalog(runtime),
      },
    );
    const checked = await mergeChecks(
      runtime,
      task,
      iteration,
      round,
      landing,
      records,
      preexisting,
      taskLeasePriority(
        { ...state, started: true, phase: "merge" },
        runtime.configs.process.flows,
      ),
    );
    if (checked.kind === "failed") return {};
    if (checked.kind === "infra") {
      return checked.cancelled ? { cancelled: true } : { infra: checked.infra };
    }
    const outcome = await publishPreparedMerge(
      runtime,
      task,
      iteration,
      round,
      landing,
      checked,
      scratchSlot,
    );
    if (outcome === "stale") continue;
    settleStandaloneUpscopeEscalation(runtime, task, records);
    return {};
  }
  return {
    infra: {
      kind: "infra",
      cause: "integration-moved",
      details: `landing preparation for ${task.slug} lost the integration head ${MERGE_PREP_ATTEMPTS} times; retry the merge`,
    },
  };
}
