/**
 * The script-record rules of a reduction: task checks (the gate fix ceiling)
 * and crashes on non-agent steps. They mutate the reduction state and never
 * read the task file beyond its kind.
 */
import type { CheckResult } from "../core/checks/types.js";
import {
  isRecoverySealedCrash,
  isTimeoutOrCrashStop,
  makeCause,
} from "./cause.js";
import {
  failingChecksText,
  failingNames,
  parkedGateNames,
  phaseAfter,
  sameFailingSet,
} from "./derive-task-facts.js";
import {
  clearEmptyFixStreak,
  raisePendingSignal,
  raiseVerdictEditIfLanding,
  setPark,
} from "./derive-task-state.js";
import type {
  PendingChecks,
  ReduceContext,
  ReduceState,
} from "./derive-types.js";
import {
  gateAdjudicationCoverage,
  latestGateAdjudications,
  legacyGateFixFollows,
} from "./gate-adjudication.js";
import { repairStart } from "./flow-steps.js";
import { attributedFailures, isInfraCheck } from "./gate-predicates.js";
import { outcomeHasAnswer } from "./output-kind.js";
import {
  isSettlerRecord,
  SYNC_REFUSED_EVIDENCE_PREFIX,
} from "./pending-signal.js";
import { checksFixLimit, isLastChecksFixCall } from "./review.js";
import type { StepRecord } from "./types.js";

export function advancePendingChecks(
  context: ReduceContext,
  state: ReduceState,
  pending: PendingChecks,
): void {
  state.gateFix = false;
  state.gateLastCall = false;
  clearEmptyFixStreak(state);
  state.stepIndex = pending.nextIndex;
  state.phase = pending.mergeAfter
    ? phaseAfter(context.flow, context.steps.length, context.task.kind)
    : phaseAfter(context.flow, state.stepIndex, context.task.kind);
}

/** A red checks run settles the pending gate verdict: park, fix, or advance. */
export function applyChecks(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
): void {
  if (rec.ok === true && rec.tree !== undefined)
    state.lastChecksTree = rec.tree;
  // A dead or reported crash/timeout checks run is an infra crash, not a red
  // gate: count it and keep pendingChecks so a retry resumes the same gate.
  // A crash launch recovery sealed is not counted — the gate simply reruns.
  if (
    state.pendingChecks &&
    rec.ok !== true &&
    !outcomeHasAnswer(rec.outcome) &&
    isTimeoutOrCrashStop(rec.stop)
  ) {
    if (!isRecoverySealedCrash(rec))
      recordStepCrashRepeat(state, rec, rec.stop);
    return;
  }
  const pending = state.pendingChecks;
  if (!pending) return;
  // The reds this record charges the task: an inherited failure is not the
  // task's, so it never opens a revision, a fix or a park.
  const charged = attributedFailures(rec.checks);
  if (rec.ok === false && charged.length > 0 && charged.every(isInfraCheck)) {
    // Persistent infra checks are routed to the infra verdict turn, never
    // parked as "gate could not start". Keep pendingChecks so phase stays checks.
    return;
  } else if (rec.ok === false) {
    settleRedChecks(context, state, charged, pending, rec);
  } else {
    advancePendingChecks(context, state, pending);
  }
  raiseVerdictEditIfLanding(state);
  state.pendingChecks = null;
}

function raiseRedChecksSignal(
  state: ReduceState,
  red: readonly CheckResult[],
  pending: NonNullable<ReduceState["pendingChecks"]>,
  evidence: string,
): void {
  raisePendingSignal(
    state,
    { kind: "gates", evidence },
    { kind: "checks", pending },
  );
  state.gateFix = false;
  state.gateLastCall = false;
  state.gateFailure = failingChecksText(red);
  state.gateRed = failingNames(red);
  state.mergeFix = false;
  state.pendingChecks = null;
}

function settleDeferredEmptyFix(
  context: ReduceContext,
  state: ReduceState,
  red: readonly CheckResult[],
  pending: NonNullable<ReduceState["pendingChecks"]>,
): boolean {
  const deferred = pending.emptyFix;
  if (!deferred) return false;
  // Gate fixes debounce before checks dispatch and normally never ride
  // pendingChecks; a stray run that lands against one compares its red set.
  if (state.gateRed !== undefined && !sameFailingSet(red, state.gateRed))
    return false;
  // The fix changed nothing and the same checks still fail: a deterministic
  // red the fix did not address. A red without a comparable baseline (merge
  // gates with no recorded checks) raises the same signal; green and changed
  // reds move on below.
  raisePendingSignal(
    state,
    {
      kind: "empty-diff",
      evidence:
        state.gateFailure !== undefined
          ? `${deferred.step} r${deferred.round} committed no changes after red checks: ${state.gateFailure}`
          : `${deferred.step} r${deferred.round} committed no changes`,
    },
    { kind: "past-step", index: context.flowIndex.get(deferred.step) ?? 0 },
  );
  clearEmptyFixStreak(state);
  return true;
}

function settleUncoveredRedChecks(
  context: ReduceContext,
  state: ReduceState,
  red: readonly CheckResult[],
  pending: NonNullable<ReduceState["pendingChecks"]>,
  rec: StepRecord,
): boolean {
  const adjudications = latestGateAdjudications(context, rec, ["checks"]);
  const coverage = adjudications
    ? gateAdjudicationCoverage(red, adjudications)
    : undefined;
  if (coverage?.covered && !coverage.broken) {
    advancePendingChecks(context, state, pending);
    return true;
  }
  if (coverage?.covered) return false;
  // An infra-adjudicated red (its cleared stamp survives on the checks
  // record) already has its handling — the fallback fix turn — and never
  // reaches the settler.
  const infraAdjudicated = red.every((check) => {
    const details = check.details;
    return (
      typeof details === "object" &&
      details !== null &&
      (details as { verdict?: unknown }).verdict === "red"
    );
  });
  const firstChargedRed =
    state.gateFixCount === 0 &&
    !state.gateFix &&
    !legacyGateFixFollows(context, rec) &&
    !infraAdjudicated;
  if (!firstChargedRed) return false;
  raiseRedChecksSignal(
    state,
    red,
    pending,
    `task checks red on first run: ${parkedGateNames(context.task, red)}`,
  );
  return true;
}

/** The deferred empty-fix comparison, the gate fix ceiling, or a new fix round. */
function settleRedChecks(
  context: ReduceContext,
  state: ReduceState,
  red: readonly CheckResult[],
  pending: NonNullable<ReduceState["pendingChecks"]>,
  rec: StepRecord,
): void {
  if (settleDeferredEmptyFix(context, state, red, pending)) return;
  clearEmptyFixStreak(state);
  if (settleUncoveredRedChecks(context, state, red, pending, rec)) return;
  // A fully covered broken-by-task set falls through to the fix loop below.
  state.gateFixCount += 1;
  if (state.gateFixCount > checksFixLimit(context.flow)) {
    // The fix rounds are spent and the task checks are still red: the branch
    // sits on a red base. The settler accepts the red, grants one more fix or
    // parks; the kernel no longer parks on its own count.
    const spent = state.gateFixCount - 1;
    raiseRedChecksSignal(
      state,
      red,
      pending,
      `task checks red after ${spent} fix turn${spent === 1 ? "" : "s"}: ${parkedGateNames(context.task, red)}`,
    );
    return;
  }
  state.gateFix = true;
  state.gateLastCall = isLastChecksFixCall(context.flow, state.gateFixCount);
  state.gateFailure = failingChecksText(red);
  state.gateRed = failingNames(red);
  // A task-checks reroute ends the merge-fix: this fix goes back to review.
  state.mergeFix = false;
  const start = repairStart(context.flow);
  state.stepIndex = start.index;
  state.phase = start.phase ?? context.firstStep;
}

/**
 * A crash the script reports counts like a harness crash on the same step: a
 * throwing pre-harness step raises the `infra` signal after two repeats instead
 * of redispatching forever. A script record that mirrors the agent crash
 * already counted for this attempt is skipped. Only crash-class script
 * failures on flow steps count; non-flow steps and
 * quota/rate/network/auth/overflow/glitch/drain stay free. A crash launch
 * recovery sealed is not a reported script failure and never counts.
 */
export function applyScriptFailure(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
): void {
  const stop = rec.stop;
  const timeoutOrCrash = isTimeoutOrCrashStop(stop);
  if (
    !timeoutOrCrash ||
    outcomeHasAnswer(rec.outcome) ||
    isRecoverySealedCrash(rec) ||
    !context.flowIndex.has(rec.step)
  )
    return;
  if (state.lastAgentCrashStep === rec.step) {
    state.lastAgentCrashStep = undefined;
    return;
  }
  recordStepCrashRepeat(state, rec, stop);
}

/**
 * Counts a repeated live-reported infra crash on one step; the second raises
 * the `infra` signal. Callers skip recovery-sealed crashes via
 * `isRecoverySealedCrash`.
 */
export function recordStepCrashRepeat(
  state: ReduceState,
  rec: StepRecord,
  stop: StepRecord["stop"],
): void {
  const step = rec.step;
  if (state.lastInfraStep === step) state.infraRepeatCount += 1;
  else {
    state.lastInfraStep = step;
    state.infraRepeatCount = 1;
  }
  state.turns += 1;
  if (state.infraRepeatCount < 2) return;
  if (
    step === state.stuckStepId &&
    (state.pendingSignal || isSettlerRecord(rec))
  ) {
    // The deciding agent itself stopped twice: keep the signal it owed for the
    // PM instead of redispatching the same turn forever.
    setPark(
      state,
      rec,
      makeCause(
        state.pendingSignal?.kind ?? "infra",
        `${state.pendingSignal?.evidence ?? infraDetail(stop)}; the settler turn stopped twice`,
      ),
    );
    return;
  }
  raisePendingSignal(
    state,
    {
      kind: "infra",
      evidence: `${step} reported ${infraDetail(stop)} twice`,
    },
    { kind: "retry-step", step },
  );
}

/** `cause: details`, with the infra-only fields read off the narrowed union. */
function infraDetail(stop: StepRecord["stop"]): string {
  if (!stop || stop.kind !== "infra") return "infra";
  return `${stop.cause}${stop.details ? `: ${stop.details}` : ""}`;
}

/**
 * A pre-check or pre-turn sync conflict hands the flow one extra dev turn
 * instead of parking: the merge stays in flight in the same worktree, the
 * phase restarts at the first productive step, and the flow re-gates and
 * re-reviews the merged tree after that turn. A settler signal is paused so
 * the extra turn runs first; its turn's end restores the signal.
 */
export function applySyncConflict(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
): void {
  const cause = rec.cause;
  if (rec.ok !== false) return;
  if (cause?.kind === "conflict") {
    if (state.terminal || state.park) return;
    const evidence = `${SYNC_REFUSED_EVIDENCE_PREFIX}${cause.detail}`;
    if (state.pendingSignal) {
      state.pendingSignal = {
        ...state.pendingSignal,
        evidence: `${state.pendingSignal.evidence}; ${evidence}`,
      };
    } else {
      raisePendingSignal(
        state,
        { kind: "conflict", evidence },
        state.phase === state.stuckStepId && !context.flowIndex.has(state.phase)
          ? { kind: "past-step", index: state.stepIndex }
          : { kind: "retry-step", step: state.phase },
      );
    }
    return;
  }
  if (cause?.kind !== "base-conflict") return;
  if (state.terminal || state.park) return;
  if (state.pendingSignal?.kind === "conflict") {
    // The extra turn resolves the very merge this signal raised; its normal
    // continuation is the signal's own resume, not another settler call.
    state.pendingSignal = null;
    state.signalResume = null;
  } else if (state.pendingSignal && state.syncSignal === undefined) {
    state.syncSignal = {
      signal: state.pendingSignal,
      resume: state.signalResume,
    };
    state.pendingSignal = null;
    state.signalResume = null;
  }
  state.gateFix = true;
  state.gateLastCall = false;
  clearEmptyFixStreak(state);
  state.gateFailure = cause.detail;
  state.gateRed = undefined;
  state.mergeFix = false;
  state.changesPending = false;
  state.pendingChecks = null;
  const start = repairStart(context.flow);
  state.stepIndex = start.index;
  state.phase = start.phase ?? context.firstStep;
}
