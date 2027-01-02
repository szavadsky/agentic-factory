/**
 * The turn's timeouts, tracked harnesses and post-turn settlement:
 * the resolve or pending merge, the commit, and settling a turn that ended on another branch.
 * The prompt vars live in `flow-turn-vars.ts`.
 */

import { unmergedFiles } from "../core/git/merge.js";
import type { SessionRef } from "../harness/types.js";
import { runAgentTurn } from "./agent.js";
import { makeCause } from "./cause.js";
import { CLEANLINESS_STEP, runCleanlinessCheck } from "./cleanliness.js";
import {
  captureStartHeads,
  commitStep,
  restoreTaskRepos,
} from "./flow-commit.js";
import { compactSession, followUpAllowsReuse } from "./flow-context.js";
import { dagUpstream } from "./dag.js";
import { flowRevisionOf } from "./flow-revision.js";
import { stepGitAccess } from "./flow-steps.js";
import { isStoppedTaskSettlerStep } from "./pending-signal.js";
import { scriptMeta } from "./record.js";
import { taskArchitect } from "./tasks.js";
import {
  agentSteps,
  isAcceptanceStep,
  isLastReviewCall,
  launchCounts,
} from "./review.js";
import { parkTask, taskMeta, turnParkEvidence } from "./flow-meta.js";
import {
  abortPendingMerges,
  pendingMergeLanded,
  stagePendingMerges,
} from "./flow-pending.js";
import type { StepRun, TaskActionResult } from "./flow-state.js";
import { trackHarnessTimeouts } from "./flow-timeouts.js";
import type { TierSlotUse } from "./flow-types.js";
import { turnRole } from "./flow-turn-vars.js";
import { simpleUpscopeConcernIds } from "./follow-up-review.js";
import {
  abortMerge,
  outsideConflictChanges,
  settleMergeTurn,
  unresolvedResolve,
} from "./merge-conflict.js";
import { taskLeasePriority } from "./next.js";
import { flowStepOutcomeContract } from "./outcome.js";
import { outcomeSchemaTakes, taskOutcomeSchema } from "./outcome-schemas.js";
import { outcomeDecisionLabel, taskOutputKindForStep } from "./output-kind.js";
import { materialHash } from "./task-material.js";
import type { StepRecord } from "./types.js";
import { headTreePair, settleTaskBranches } from "./worktree.js";

/** Every tier harness is wrapped in one shared orphan account for the turn. */
export function trackedTarget(run: StepRun) {
  const tracked = trackHarnessTimeouts(
    run.target!.tiers.map((tier) => tier.harness),
    run.runtime.limits.timeoutSettleGraceMs !== undefined
      ? { graceMs: run.runtime.limits.timeoutSettleGraceMs }
      : {},
  );
  run.tracked = tracked;
  return {
    ...run.target!,
    harness: tracked.harnesses[0]!,
    tiers: run.target!.tiers.map((tier, index) => ({
      ...tier,
      harness: tracked.harnesses[index]!,
    })),
  };
}

function withBranchFailure<T extends { ok?: boolean; cause?: unknown }>(
  settled: T,
  failure: string | undefined,
): T {
  return failure === undefined || settled.cause !== undefined
    ? settled
    : ({
        ...settled,
        ok: false,
        cause: makeCause("merge-failed", failure),
      } as T);
}

/** Settles every repo's branch, then re-reads the primary head/tree when the settle moved HEAD past the commit commitTurn captured. */
async function settleAndRefresh<
  T extends { commit?: string; cause?: unknown; tree?: string },
>(run: StepRun, settled: T): Promise<T> {
  const failure = await settleTaskBranches(run.ensured.repos);
  if (failure !== undefined) return withBranchFailure(settled, failure);
  if (settled.commit === undefined) return settled;
  const pair = await headTreePair(run.ensured.path);
  return pair.head === settled.commit
    ? settled
    : { ...settled, commit: pair.head, tree: pair.tree };
}

/** The resolve turn's merge: its settle hook records the commit and its outside files. */
async function finishResolveMerge(run: StepRun) {
  const { runtime, task, state, ensured, resolve } = run;
  const settled = await settleMergeTurn(
    runtime,
    taskMeta(task, state, run.iteration, run.flow),
    ensured.path,
    `factory: ${task.slug} merge integration head`,
  );
  if (!settled.commit) return settled;
  const outside = await outsideConflictChanges(
    ensured.path,
    resolve!.snapshot,
    resolve!.conflicts,
    settled.commit,
  );
  return { ...settled, outside };
}

/** A change request replays earlier steps, or only its dependencies in a DAG. */
function mayReuse(
  run: StepRun,
  outcome: NonNullable<StepRecord["outcome"]>,
): boolean {
  const { flow, step, state } = run;
  if (
    run.lastCall ||
    (state.gateFix && state.gateLastCall) ||
    !followUpAllowsReuse(step)
  )
    return false;
  const decision = taskOutputKindForStep(step).decide(outcome);
  if (!decision || decision.kind === "end") return false;
  if (
    isStoppedTaskSettlerStep(step) ||
    decision.kind === "changes" ||
    state.gateFix
  )
    return true;
  const steps = agentSteps(flow);
  const index = steps.findIndex((candidate) => candidate.id === step.id);
  return steps.some(
    (candidate, at) =>
      isAcceptanceStep(candidate) &&
      !isLastReviewCall(
        candidate,
        launchCounts(state.launches, candidate.id).changeRequests,
      ) &&
      (flow.dag ? dagUpstream(flow, candidate.id).has(step.id) : at > index),
  );
}

/** The turn's commit, compacted where its session ends. */
async function commitTurn(
  run: StepRun,
  outcome: StepRecord["outcome"],
  live: SessionRef | undefined,
) {
  const { runtime, task, state, step, ensured } = run;
  const settled = await commitStep(
    runtime,
    taskMeta(task, state, run.iteration, run.flow),
    ensured.path,
    `factory: ${task.slug} ${step.id} r${state.round}`,
  );
  // An infra/refusal stop delivers no outcome; that session is not kept.
  if (!outcome || !live || !mayReuse(run, outcome)) return settled;
  const compacted = await compactSession(runtime, live, {
    review: step.review === true,
    round: state.round,
  });
  if (!compacted) return settled;
  return {
    ...settled,
    session: compacted.session,
    ...(compacted.usage ? { compactUsage: compacted.usage } : {}),
  };
}

/** Restores a read-only turn's worktrees to its recorded start commit; compacts if reusable. */
async function restoreReadOnlyTurn(
  run: StepRun,
  record: StepRecord,
  outcome: StepRecord["outcome"],
  live: SessionRef | undefined,
) {
  const { runtime, task, state, step, ensured } = run;
  const branches = new Map(
    ensured.repos.map((entry) => [entry.repoRoot, entry.branch]),
  );
  const { head: commit, tree } = await restoreTaskRepos(
    runtime,
    task.slug,
    ensured.path,
    record,
    branches,
  );
  const restored = { commit, tree };
  if (!outcome || !live || !mayReuse(run, outcome)) return restored;
  const compacted = await compactSession(runtime, live, {
    review: step.review === true,
    round: state.round,
  });
  if (!compacted) return restored;
  return {
    ...restored,
    session: compacted.session,
    ...(compacted.usage ? { compactUsage: compacted.usage } : {}),
  };
}

/** Runs the once-per-revision cleanliness check after a read-write turn commits. */
async function checkCleanlinessAfterCommit(
  run: StepRun,
  record: StepRecord,
  outcome: StepRecord["outcome"],
  settled: { commit?: string; tree?: string; cause?: unknown },
): Promise<void> {
  if (
    settled.cause !== undefined ||
    settled.commit === undefined ||
    settled.tree === undefined ||
    record.startTree === undefined ||
    settled.tree === record.startTree ||
    outcome === undefined ||
    run.tracked!.timedOut() ||
    run.signals?.aborted === true ||
    run.state.cleanlinessRevision === true
  )
    return;
  const decision = runOutputKind(run).decide(outcome);
  if (decision?.kind === "end") return;
  const alreadyChecked = run.records.some(
    (rec) =>
      rec.slug === run.task.slug &&
      rec.step === CLEANLINESS_STEP &&
      (rec.revision ?? 0) === run.task.revision,
  );
  if (alreadyChecked) return;
  const check = await runCleanlinessCheck(
    run.runtime,
    run.task.slug,
    run.ensured.path,
    record.startTree,
    settled.tree,
  );
  if (check.ok) return;
  await run.runtime.store.appendRecord(
    scriptMeta(run.iteration, CLEANLINESS_STEP, {
      slug: run.task.slug,
      round: run.state.round,
      revision: run.task.revision,
      architect: taskArchitect(run.task),
      flowRevision: flowRevisionOf(run.flow),
    }),
    {
      ok: false,
      commit: settled.commit,
      tree: settled.tree,
      checks: [check],
      cause: makeCause("note", check.output),
    },
  );
}

/**
 * The settle hook: reap a timed-out orphan, restore a read-only turn or
 * commit a read-write turn, run the one-shot cleanliness check after a
 * read-write commit, compact the session, and settle a branch-switching turn.
 */
function settleTurn(run: StepRun) {
  return async (
    _record: StepRecord,
    outcome: StepRecord["outcome"],
    live: SessionRef | undefined,
  ) => {
    if (run.tracked!.timedOut()) await run.tracked!.waitSettled();
    if (stepGitAccess(run.step) === "read") {
      return restoreReadOnlyTurn(run, _record, outcome, live);
    }
    if (run.resolve) {
      if (
        run.tracked!.timedOut() &&
        (await unmergedFiles(run.ensured.path)).length > 0
      ) {
        // An unfinished resolution stays in flight for the retry turn.
        return {};
      }
      return settleAndRefresh(run, await finishResolveMerge(run));
    }
    const staged = !run.pendingResolve || (await stagePendingMerges(run));
    if (!staged) return {};
    const settled = await commitTurn(run, outcome, live);
    const refreshed = await settleAndRefresh(run, settled);
    await checkCleanlinessAfterCommit(run, _record, outcome, refreshed);
    return refreshed;
  };
}

/** The turn's output kind, by its role. */
function runOutputKind(run: StepRun) {
  const role = turnRole(run);
  return taskOutputKindForStep(
    run.step,
    undefined,
    role === undefined ? {} : { role },
  );
}

export async function runTurn(
  run: StepRun,
  target: ReturnType<typeof trackedTarget>,
  beforeSettle?: () => void | Promise<void>,
  tierSlots?: TierSlotUse,
) {
  const { runtime, task, state, step, iteration } = run;
  const simpleUpscopeIds =
    task.simpleUpscope === true && agentSteps(run.flow)[0]?.id === step.id
      ? simpleUpscopeConcernIds(
          task,
          await runtime.store.listTasks(),
          run.records,
        )
      : [];
  const schema = taskOutcomeSchema(task, runtime.configs.process.taskTypes);
  const role = turnRole(run);
  const output = taskOutputKindForStep(
    step,
    schema,
    role === undefined ? {} : { role },
  );
  const contract = flowStepOutcomeContract(step, task.kind, schema, role);
  const extraOutcomeFields = [
    ...contract.extraFields,
    ...(task.kind === "development" &&
    outcomeSchemaTakes(output.schema, "cicdConcern")
      ? ["cicdConcern"]
      : []),
    ...(simpleUpscopeIds.length > 0 ? ["concernDismissals"] : []),
  ];
  const startHeads = await captureStartHeads(
    runtime,
    task.slug,
    run.ensured.path,
  );
  return runAgentTurn(runtime, {
    target,
    cwd: run.turnCwd!,
    meta: {
      ...taskMeta(task, state, iteration, run.flow),
      outputKind: output.name,
      step: step.id,
      ...(step.prompt !== undefined ? { prompt: step.prompt } : {}),
      ...(step.outcomePath === undefined
        ? {}
        : { outcomePath: step.outcomePath }),
      base: run.baseHash,
      ...startHeads,
      taskHash: materialHash(task),
      ...(role === "settler" ? { signalKind: state.pendingSignal!.kind } : {}),
    },
    vars: run.vars!,
    semaphores: step.semaphores,
    ...(run.signals ? { waitSignal: run.signals.signal } : {}),
    ...(tierSlots !== undefined ? { tierSlots } : {}),
    output,
    taskKind: task.kind,
    leasePriority: taskLeasePriority(run.state, runtime.configs.process.flows),
    lastCall: run.lastCall,
    session: run.session,
    ...(run.sessionForeign ? { foreignSession: true } : {}),
    droppedSession: run.droppedSession,
    ...(run.priorSessionDropped ? { priorSessionDropped: true } : {}),
    timeouts: run.timeouts,
    ...(task.repairTurns !== undefined
      ? { repairTurns: task.repairTurns }
      : {}),
    ...(extraOutcomeFields.length > 0 ? { extraOutcomeFields } : {}),
    checks: [{ kind: "concern-dismissals", concernIds: simpleUpscopeIds }],
    settle: settleTurn(run),
    ...(beforeSettle ? { beforeSettle } : {}),
  });
}

/** A conflicted resolve turn either settles or aborts; never leave MERGE_HEAD behind. */
async function settleResolveTurn(
  run: StepRun,
  result: Awaited<ReturnType<typeof runTurn>>,
): Promise<TaskActionResult | undefined> {
  const stop = result.record.stop;
  const kind = runOutputKind(run);
  const hasOutcome = kind.hasAnswer(result.outcome);
  const decision = kind.decide(result.outcome);
  if (!hasOutcome && stop?.kind === "infra") {
    // The merge stays in flight: a retry resumes the partial resolution.
    return {
      infra: {
        cause: stop.cause,
        ...(stop.details ? { details: stop.details } : {}),
      },
    };
  }
  if (!hasOutcome && stop?.kind === "cancelled") return { cancelled: true };
  if (decision?.kind === "pass") {
    const problem = await unresolvedResolve(
      run.ensured.path,
      run.resolve!.head,
      run.resolve!.conflicts,
    );
    if (problem) {
      await abortMerge(run.ensured.path);
      await abortPendingMerges(run);
      await parkTask(
        run.runtime,
        taskMeta(run.task, run.state, run.iteration, run.flow),
        makeCause("conflict", problem),
        turnParkEvidence(run, outcomeDecisionLabel(result.outcome)),
      );
      return {};
    }
  } else if (hasOutcome || stop?.kind === "refusal") {
    // The turn reported the conflict unresolvable: never leave the merge in
    // flight for the next turn to inherit.
    await abortMerge(run.ensured.path);
  }
  return undefined;
}

/** The pending merge the turn carried: landed with the turn, or parked as a conflict. */
async function settlePendingTurn(
  run: StepRun,
  result: Awaited<ReturnType<typeof runTurn>>,
): Promise<TaskActionResult | undefined> {
  if (run.tracked!.timedOut()) return undefined;
  const stop = result.record.stop;
  const kind = runOutputKind(run);
  const resumable =
    !kind.hasAnswer(result.outcome) &&
    (stop?.kind === "infra" ||
      stop?.kind === "cancelled" ||
      stop?.kind === "truncated");
  if (resumable) return undefined;
  return (await pendingMergeLanded(run)) ? undefined : {};
}

/** Post-turn: a failed turn parks with its cause; the merge states the turn may have settled are handled by the caller. */
export async function settleAfterTurn(
  run: StepRun,
  result: Awaited<ReturnType<typeof runTurn>>,
): Promise<TaskActionResult | undefined> {
  const infra = result.record.stop?.kind === "infra";
  const failure =
    result.record.ok === false && !infra ? result.record.cause : undefined;
  if (failure) {
    if (run.pendingResolve || run.resolve) await abortMerge(run.ensured.path);
    await abortPendingMerges(run);
    await parkTask(
      run.runtime,
      taskMeta(run.task, run.state, run.iteration, run.flow),
      failure,
      {
        seq: result.record.seq,
        ...turnParkEvidence(
          run,
          outcomeDecisionLabel(result.outcome),
          result.record.commit,
        ),
      },
    );
    return {};
  }
  if (run.resolve && !run.tracked!.timedOut()) {
    const settled = await settleResolveTurn(run, result);
    if (settled) return settled;
  }
  if (run.pendingResolve) return settlePendingTurn(run, result);
  return undefined;
}
