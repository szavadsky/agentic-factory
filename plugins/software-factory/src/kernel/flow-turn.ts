/**
 * The turn's vars, timeouts, tracked harnesses and post-turn settlement:
 * containment, the resolve or pending merge, and the commit.
 */
import path from "node:path";
import type { SessionRef } from "../harness/types.js";
import { unmergedFiles } from "../core/git/merge.js";
import { runAgentTurn } from "./agent.js";
import { makeCause } from "./cause.js";
import { commitStep } from "./flow-commit.js";
import {
  compactSession,
  firstBase,
  promptVars,
  resumeNote,
  revisionBase,
} from "./flow-context.js";
import { depFindingsText } from "./dep-findings.js";
import { parkTask, taskMeta, turnParkEvidence } from "./flow-meta.js";
import {
  abortPendingMerges,
  pendingMergeLanded,
  pendingPaths,
  resolveMergeTargets,
  stagePendingMerges,
} from "./flow-pending.js";
import { acceptanceBase } from "./flow-range.js";
import type { StepRun, TaskActionResult } from "./flow-state.js";
import { trackHarnessTimeouts } from "./flow-timeouts.js";
import {
  abortMerge,
  mergeConflictAsk,
  outsideConflictChanges,
  resolveVars,
  settleMergeTurn,
  unresolvedResolve,
} from "./merge-conflict.js";
import { flowStepOutcomeContract } from "./outcome.js";
import { taskOutcomeSchema } from "./outcome-schemas.js";
import { isDecideStep, isLastDecideCall } from "./pending-signal.js";
import {
  isAcceptanceStep,
  isLastReviewCall,
  launchCounts,
  reviewRoundLimit,
} from "./review.js";
import { materialHash } from "./task-material.js";
import { milestoneLimitsText } from "./task-milestones.js";
import type { StepRecord } from "./types.js";
import {
  containmentViolation,
  headSha,
  integrationHead,
  settleApprovedBranch,
} from "./worktree.js";

/** The prompt vars: the step's facts, the resolve ask, the range and the last-call lines. */
export async function buildVars(run: StepRun): Promise<void> {
  const { runtime, task, state, step, flow, ensured } = run;
  const vars = promptVars(
    runtime,
    task,
    ensured.path,
    run.records,
    state.round,
    flow,
    state,
    step.id,
    ensured.repos,
  );
  // A sibling-only resolve step has no primary conflict: the resolve vars
  // name the siblings' merges instead.
  const resolving =
    run.resolve ??
    (run.resolveStep && run.pendingResolve
      ? {
          head: run.pendingResolve[0]!.head,
          conflicts: pendingPaths(run, run.pendingResolve),
        }
      : undefined);
  const targets = resolving ? resolveMergeTargets(run) : undefined;
  if (resolving) {
    Object.defineProperties(
      vars,
      Object.getOwnPropertyDescriptors(
        resolveVars(
          runtime,
          ensured.path,
          ensured.branch,
          resolving.head,
          resolving.conflicts,
          run.records,
          ensured.repos,
          undefined,
          { fastGatesOnly: true, ...(targets ? { targets } : {}) },
        ),
      ),
    );
  }
  vars.dep_findings =
    task.deps.length === 0
      ? ""
      : await depFindingsText(
          runtime.store,
          runtime.paths.repoRoot,
          run.records,
          task,
          await runtime.store.listTasks(),
        );
  vars.milestone_limits = await milestoneLimitsText(runtime, task);
  await setRangeVars(run, vars);
  setLastCallVars(run, vars);
  setResumeNote(run, vars);
  setResolveAsk(run, vars);
  run.vars = vars;
}

/** The range the turn judges: the task's own delta, or the prior step's commit on a resumed acceptance. */
async function setRangeVars(run: StepRun, vars: Record<string, string>) {
  const { task, step } = run;
  run.baseHash = run.amendedFirstTurn
    ? run.startPoint
    : (revisionBase(run.records, task.slug, task.revision) ??
      firstBase(run.records, task.slug) ??
      run.startPoint);
  vars.base_hash = run.baseHash;
  vars.head_hash = await headSha(run.ensured.path);
  if (!isAcceptanceStep(step)) return;
  const goalHead = await integrationHead(run.runtime);
  // The acceptance judges the task's own delta: a sync that merged a moved
  // goal head must not put the sibling files it brought into the range.
  vars.base_hash = await acceptanceBase(run, run.baseHash, goalHead);
}

/** The acceptance's round budget and last-call flag, or the gate fix's last call. */
function setLastCallVars(run: StepRun, vars: Record<string, string>): void {
  const { step, state } = run;
  // The decide turn's last call closes the verdicts; a review turn's counts
  // its change requests.
  const acceptance = isAcceptanceStep(step);
  run.lastCall =
    acceptance &&
    (isDecideStep(step)
      ? isLastDecideCall(run.flow, state.decideCalls ?? 0)
      : isLastReviewCall(
          step,
          launchCounts(state.launches, step.id).changeRequests,
        ));
  if (acceptance) {
    vars.max_rounds = String(reviewRoundLimit(step));
    vars.last_call = String(run.lastCall);
  } else if (state.gateFix && state.gateLastCall) {
    vars.last_call = "true";
  }
}

/**
 * A trivial turn still works in the front's session cwd, so its note names the
 * absolute worktree; a relaunched turn continues its own worktree and only
 * needs the branch and the assess-first ask.
 */
function setResumeNote(run: StepRun, vars: Record<string, string>): void {
  if (run.trivial && run.session) {
    vars.resume_note = resumeNote(run.runtime.prompts, "trivial", {
      branch: run.ensured.branch,
      worktree: run.ensured.path,
      worktrees: vars.worktrees,
      sessionCwd: run.session.cwd,
      remedy: run.relaunchRemedy,
    });
  } else if (run.relaunch) {
    vars.resume_note = resumeNote(run.runtime.prompts, "relaunch", {
      branch: run.ensured.branch,
      remedy: run.relaunchRemedy,
    });
  }
}

function setResolveAsk(run: StepRun, vars: Record<string, string>): void {
  if (!run.pendingResolve) return;
  const ask = run.pendingResolve
    .map((pending) =>
      mergeConflictAsk(
        run.runtime.prompts,
        pending.head,
        pendingPaths(run, [pending]),
      ),
    )
    .join("\n\n");
  vars.findings = vars.findings ? `${ask}\n\n${vars.findings}` : ask;
}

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

/** Containment: a turn may change its own worktree, never a shared checkout. */
async function containmentBreach(run: StepRun): Promise<string | undefined> {
  const { runtime, ensured } = run;
  const branches = new Map(
    ensured.repos.map((repo) => [path.resolve(repo.path), repo.branch]),
  );
  run.breach = await containmentViolation(
    runtime,
    ensured.path,
    isDecideStep(run.step)
      ? (start) => start.branch
      : (start) => branches.get(path.resolve(start.path)) ?? ensured.branch,
    run.contained!,
  );
  return run.breach;
}

/** The resolve turn's merge: its settle hook records the commit and its outside files. */
async function finishResolveMerge(run: StepRun) {
  const { runtime, task, state, ensured, resolve } = run;
  const settled = await settleMergeTurn(
    runtime,
    taskMeta(task, state, run.iteration),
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

/** The turn's commit, compacted where its session ends. */
async function commitTurn(
  run: StepRun,
  outcome: StepRecord["outcome"],
  live: SessionRef | undefined,
) {
  const { runtime, task, state, step, ensured } = run;
  const settled = await commitStep(
    runtime,
    taskMeta(task, state, run.iteration),
    ensured.path,
    `factory: ${task.slug} ${step.id} r${state.round}`,
  );
  // An infra/refusal stop delivers no outcome; that session is not kept.
  if (!outcome || !live) return settled;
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

/**
 * The settle hook: reap a timed-out orphan, containment, the merge or commit,
 * and session compaction. Every outcome commits its worktree files — success,
 * failure, abort, breach, timeout — so the next turn starts from the committed
 * tree.
 */
function settleTurn(run: StepRun) {
  return async (
    _record: StepRecord,
    outcome: StepRecord["outcome"],
    live: SessionRef | undefined,
  ) => {
    if (run.tracked!.timedOut()) await run.tracked!.waitSettled();
    const breach = await containmentBreach(run);
    const cause = breach ? makeCause("containment", breach) : undefined;
    if (run.resolve) {
      if (cause) return { ok: false, cause };
      if (
        run.tracked!.timedOut() &&
        (await unmergedFiles(run.ensured.path)).length > 0
      ) {
        // An unfinished resolution stays in flight for the retry turn.
        return {};
      }
      return finishResolveMerge(run);
    }
    const staged = !run.pendingResolve || (await stagePendingMerges(run));
    if (!staged) return {};
    const settled = await commitTurn(run, outcome, live);
    return cause
      ? { ...settled, ok: false, cause: settled.cause ?? cause }
      : settled;
  };
}

export async function runTurn(
  run: StepRun,
  target: ReturnType<typeof trackedTarget>,
  beforeSettle?: () => void | Promise<void>,
) {
  const { runtime, task, state, step, iteration } = run;
  const contract = flowStepOutcomeContract(
    step,
    task.kind,
    taskOutcomeSchema(task, runtime.configs.process.taskTypes),
  );
  const extraOutcomeFields = [
    ...contract.extraFields,
    ...(task.kind === "development" && step.prompt === "implementer"
      ? ["cicdConcern"]
      : []),
  ];
  return runAgentTurn(runtime, {
    target,
    cwd: run.turnCwd!,
    meta: {
      ...taskMeta(task, state, iteration),
      step: step.id,
      ...(step.outcomePath === undefined
        ? {}
        : { outcomePath: step.outcomePath }),
      base: run.baseHash,
      taskHash: materialHash(task),
    },
    vars: run.vars!,
    semaphores: step.semaphores,
    semaphoresHeld: true,
    expectation: contract.expectation,
    outcomeSchema: contract.schema,
    ...(contract.requireChangeSummary ? { requireChangeSummary: true } : {}),
    ...(contract.requireFindingsForChanges
      ? { requireFindingsForChanges: true }
      : {}),
    lastCall: run.lastCall,
    session: run.session,
    ...(run.sessionForeign ? { foreignSession: true } : {}),
    droppedSession: run.droppedSession,
    timeouts: run.timeouts,
    ...(task.repairTurns !== undefined
      ? { repairTurns: task.repairTurns }
      : {}),
    ...(extraOutcomeFields.length > 0 ? { extraOutcomeFields } : {}),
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
  const status = result.outcome?.status;
  if (!status && stop?.kind === "infra") {
    // The merge stays in flight: a retry resumes the partial resolution.
    return {
      infra: {
        cause: stop.cause,
        ...(stop.details ? { details: stop.details } : {}),
      },
    };
  }
  if (!status && stop?.kind === "cancelled") return { cancelled: true };
  if (status === "done") {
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
        taskMeta(run.task, run.state, run.iteration),
        makeCause("conflict", problem),
        turnParkEvidence(run, status),
      );
      return {};
    }
  } else if (status || stop?.kind === "refusal") {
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
  const resumable =
    !result.outcome?.status &&
    (stop?.kind === "infra" ||
      stop?.kind === "cancelled" ||
      stop?.kind === "truncated");
  if (resumable) return undefined;
  return (await pendingMergeLanded(run)) ? undefined : {};
}

/**
 * Settles a decider-approved branch onto the task branch. Returns false when
 * the guard does not apply or the branch settles; returns true after parking
 * the task when the branch cannot settle.
 */
async function parkUnsettledApprove(
  run: StepRun,
  result: Awaited<ReturnType<typeof runTurn>>,
): Promise<boolean> {
  if (
    run.breach ||
    !isDecideStep(run.step) ||
    run.state.pendingSignal?.kind !== "containment" ||
    result.record.outcome?.status === undefined ||
    result.record.outcome.verdict !== "approve"
  )
    return false;
  for (const repo of run.ensured.repos) {
    const failure = await settleApprovedBranch(repo.path, repo.branch);
    if (failure === undefined) continue;
    await parkTask(
      run.runtime,
      taskMeta(run.task, run.state, run.iteration),
      makeCause(
        "containment",
        `decider-approved branch does not settle onto the task branch in ${repo.path}: ${failure}`,
      ),
      turnParkEvidence(run, "approve"),
    );
    return true;
  }
  return false;
}

/** The outcome's verdict when it carries one, otherwise its status. */
function outcomeVerdict(outcome: StepRecord["outcome"]): string | undefined {
  return outcome?.verdict ?? outcome?.status;
}

/** Post-turn: containment breach, then the merge states the turn may have settled. */
export async function settleAfterTurn(
  run: StepRun,
  result: Awaited<ReturnType<typeof runTurn>>,
): Promise<TaskActionResult | undefined> {
  if (await parkUnsettledApprove(run, result)) return {};
  if (run.breach) {
    // A plain flow step's breach is recorded on the turn: the decider owns the
    // approve/changes/reject call. A resolve or pending-resolve turn parks now.
    if (
      run.flow.steps.some((step) => step.id === run.step.id) &&
      !run.resolve &&
      !run.resolveStep &&
      !run.pendingResolve
    )
      return {};
    if (run.pendingResolve || run.resolve) await abortMerge(run.ensured.path);
    await abortPendingMerges(run);
    await parkTask(
      run.runtime,
      taskMeta(run.task, run.state, run.iteration),
      makeCause("containment", run.breach),
      turnParkEvidence(run, outcomeVerdict(result.outcome)),
    );
    return {};
  }
  const infra = result.record.stop?.kind === "infra";
  const failure =
    result.record.ok === false && !infra ? result.record.cause : undefined;
  if (failure) {
    if (run.pendingResolve || run.resolve) await abortMerge(run.ensured.path);
    await abortPendingMerges(run);
    await parkTask(
      run.runtime,
      taskMeta(run.task, run.state, run.iteration),
      failure,
      {
        seq: result.record.seq,
        ...turnParkEvidence(
          run,
          outcomeVerdict(result.outcome),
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
