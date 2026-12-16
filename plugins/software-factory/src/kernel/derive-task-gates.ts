/**
 * The script-record rules of a reduction: task checks (the flake and
 * cleanliness deferrals, the gate fix ceiling), merge outcomes (gate fix, the one resolve
 * turn, terminal parks), and crashes on non-agent steps. They mutate the
 * reduction state and never read the task file beyond its kind.
 */
import type { CheckResult } from "../core/checks/types.js";
import { formatCause, isTimeoutOrCrashStop, makeCause } from "./cause.js";
import {
  cleanlinessLines,
  everyCleanlinessLineAccepted,
  failingChecksText,
  failingNames,
  mergeGateNames,
  parkedGateNames,
  phaseAfter,
  redChecksText,
  sameFailingSet,
} from "./derive-task-facts.js";
import type {
  PendingChecks,
  ReduceContext,
  ReduceState,
} from "./derive-types.js";
import {
  clearEmptyFixStreak,
  raisePendingSignal,
} from "./derive-task-state.js";
import { attributedFailures, isInfraCheck } from "./gates.js";
import {
  gateAdjudicationCoverage,
  latestGateAdjudications,
  legacyGateFixFollows,
} from "./gate-adjudication.js";
import { isDecideStep } from "./pending-signal.js";
import { checksFixLimit, isLastChecksFixCall } from "./review.js";
import type { Cause, StepRecord } from "./types.js";

export function advancePendingChecks(
  context: ReduceContext,
  state: ReduceState,
  pending: PendingChecks,
): void {
  state.cleanlinessRevision = false;
  state.gateFix = false;
  state.gateLastCall = false;
  clearEmptyFixStreak(state);
  state.stepIndex = pending.nextIndex;
  state.phase = pending.mergeAfter
    ? phaseAfter(context.flow, context.steps.length, context.task.kind)
    : phaseAfter(context.flow, state.stepIndex, context.task.kind);
}

function handleCleanlinessRevision(
  context: ReduceContext,
  state: ReduceState,
  red: readonly CheckResult[],
): void {
  state.cleanlinessRevision = true;
  state.cleanlinessRevised = true;
  state.cleanlinessRedLines = cleanlinessLines(red);
  state.gateFix = false;
  state.gateLastCall = false;
  clearEmptyFixStreak(state);
  state.gateFailure = failingChecksText(red);
  state.gateRed = failingNames(red);
  state.stepIndex = 0;
  state.phase = context.firstStep;
}

function isCleanlinessOnly(red: readonly CheckResult[]): boolean {
  return (
    red.some((check) => check.name === "cleanliness") &&
    !red.some((check) => check.name !== "cleanliness")
  );
}

function settleChecksVerdict(
  context: ReduceContext,
  state: ReduceState,
  red: readonly CheckResult[],
  pending: PendingChecks,
  rec: StepRecord,
): void {
  const cleanlinessOnly = isCleanlinessOnly(red);
  // Justification belongs to the finding: a red whose every line the author
  // already accepted is held wherever it reappears, including after QA.
  if (
    cleanlinessOnly &&
    everyCleanlinessLineAccepted(red, state.cleanlinessAccepted)
  ) {
    advancePendingChecks(context, state, pending);
    return;
  }
  if (cleanlinessOnly && !state.cleanlinessRevised) {
    handleCleanlinessRevision(context, state, red);
    return;
  }
  state.cleanlinessRevision = false;
  settleRedChecks(context, state, red, pending, rec);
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
    !rec.outcome?.status &&
    isTimeoutOrCrashStop(rec.stop)
  ) {
    if (!isRecoverySealedCrash(rec))
      recordStepCrashRepeat(state, rec.step, rec.stop);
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
    settleChecksVerdict(context, state, charged, pending, rec);
  } else {
    advancePendingChecks(context, state, pending);
  }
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
  // An accepted red was held above; a red reaching here was not accepted, so
  // an empty cleanliness fix that repeats it is a deterministic red. Gate
  // fixes debounce before checks dispatch and never ride pendingChecks.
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
  // reaches the decider.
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
  if (
    !isCleanlinessOnly(red) &&
    settleUncoveredRedChecks(context, state, red, pending, rec)
  )
    return;
  // A fully covered broken-by-task set falls through to the fix loop below.
  state.gateFixCount += 1;
  if (state.gateFixCount > checksFixLimit(context.flow)) {
    // The fix rounds are spent and the task checks are still red: the branch
    // sits on a red base. The decider accepts the red, grants one more fix or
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
  state.stepIndex = 0;
  state.phase = context.firstStep;
}

/** A merge outcome: done, a gate fix, a conflict's one resolve turn, or a park. */
export function applyMerge(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
): void {
  // A merge start sealed by crash recovery is not an outcome: the planned
  // commit is still in the record and the merge queue recovers it.
  if (rec.stop?.kind === "infra") return;
  if (rec.ok === true) {
    state.gateFix = false;
    state.gateLastCall = false;
    state.mergeFix = false;
    clearEmptyFixStreak(state);
    state.pendingChecks = null;
    state.phase = "done";
    return;
  }
  if (rec.ok !== false) return;
  const cause = rec.cause;
  if (cause?.kind === "gates") applyMergeGates(context, state, rec, cause);
  else if (cause?.kind === "conflict")
    applyMergeConflict(context, state, cause);
  else if (cause?.kind === "infra") return;
  else if (cause?.kind === "no-progress" || cause?.kind === "merge-failed") {
    state.park = cause;
    state.phase = "parked";
  } else {
    state.park = cause
      ? makeCause("merge-failed", formatCause(cause))
      : makeCause("merge-failed", "merge failed without a recorded cause");
    state.phase = "parked";
  }
}

/** A red merge's gate fix: one fix turn, then the signal the decider answers. */
function applyMergeGates(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
  cause: Cause,
): void {
  if (state.gatesFailures === 0) {
    const adjudications = latestGateAdjudications(context, rec, [
      "checks",
      "merge",
    ]);
    const coverage = adjudications
      ? gateAdjudicationCoverage(attributedFailures(rec.checks), adjudications)
      : undefined;
    if (coverage?.covered && !coverage.broken) {
      state.gatesFailures += 1;
      state.gateFix = false;
      state.gateLastCall = false;
      state.mergeFix = false;
      state.changesPending = false;
      state.pendingChecks = null;
      state.phase = "merge";
      return;
    }
  }
  state.gateFixCount += 1;
  state.gatesFailures += 1;
  clearEmptyFixStreak(state);
  if (
    state.gatesFailures === 1 &&
    state.gateFixCount <= checksFixLimit(context.flow)
  ) {
    state.gateFix = true;
    state.gateLastCall = isLastChecksFixCall(context.flow, state.gateFixCount);
    state.mergeFix = true;
    state.gateFailure = redChecksText(rec);
    // No matched names (old records without checks) leaves no baseline: the
    // second consecutive zero-edit then signals on any red.
    const names = [...mergeGateNames(rec)].sort();
    state.gateRed = names.length > 0 ? names : undefined;
    // The fix answers the red gates, not the last review: no verdict awaits it.
    state.changesPending = false;
    state.stepIndex = 0;
    state.phase = context.firstStep;
    state.pendingChecks = null;
    return;
  }
  // The merged result is still red after its gate fix: the goal branch the task
  // would land on is red. The decider retries the landing, grants a fix or parks.
  state.gateFailure = redChecksText(rec) ?? cause.detail;
  const names = [...mergeGateNames(rec)].sort();
  state.gateRed = names.length > 0 ? names : undefined;
  raisePendingSignal(
    state,
    {
      kind: "gates",
      evidence: `merge gates red after the gate fix: ${state.gateFailure}`,
    },
    { kind: "merge" },
  );
  state.gateFix = false;
  state.gateLastCall = false;
  state.mergeFix = false;
  state.pendingChecks = null;
}

/** A conflict either gets the flow's single resolve turn or the decider's call. */
function applyMergeConflict(
  context: ReduceContext,
  state: ReduceState,
  cause: Cause,
): void {
  const resolveStep = context.flow.steps.some((step) => step.id === "resolve");
  if (state.resolveRan || !resolveStep) {
    // The one resolve turn already ran for this merge attempt, or the flow
    // config has no resolve step: a retry cannot settle it mechanically, so the
    // decider judges whether the branch still ships, needs a fix, or parks.
    raisePendingSignal(
      state,
      {
        kind: "conflict",
        evidence: `${
          state.resolveRan
            ? "the merge conflicted again after its resolve turn"
            : "the merge conflicted and the flow has no resolve step"
        }: ${cause.detail}`,
      },
      { kind: "merge" },
    );
    return;
  }
  state.gateFix = false;
  state.gateLastCall = false;
  state.mergeFix = false;
  state.changesPending = false;
  state.pendingChecks = null;
  state.phase = "resolve";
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
    rec.outcome?.status ||
    isRecoverySealedCrash(rec) ||
    !context.flowIndex.has(rec.step)
  )
    return;
  if (state.lastAgentCrashStep === rec.step) {
    state.lastAgentCrashStep = undefined;
    return;
  }
  recordStepCrashRepeat(state, rec.step, stop);
}

/**
 * Whether this record's crash was sealed by launch recovery: an `infra` stop
 * with cause `crash` and `rec.orphan?.closedBy === "recovery"`.
 */
export function isRecoverySealedCrash(rec: StepRecord): boolean {
  const stop = rec.stop;
  return (
    stop !== undefined &&
    stop.kind === "infra" &&
    stop.cause === "crash" &&
    rec.orphan?.closedBy === "recovery"
  );
}

/**
 * Counts a repeated live-reported infra crash on one step; the second raises
 * the `infra` signal. Callers skip recovery-sealed crashes via
 * `isRecoverySealedCrash`.
 */
export function recordStepCrashRepeat(
  state: ReduceState,
  step: string,
  stop: StepRecord["stop"],
): void {
  if (state.lastInfraStep === step) state.infraRepeatCount += 1;
  else {
    state.lastInfraStep = step;
    state.infraRepeatCount = 1;
  }
  state.turns += 1;
  if (state.infraRepeatCount < 2) return;
  if (isDecideStep(step)) {
    // The deciding agent itself stopped twice: keep the signal it owed for the
    // PM instead of redispatching the same turn forever.
    state.park = makeCause(
      state.pendingSignal?.kind ?? "infra",
      `${state.pendingSignal?.evidence ?? infraDetail(stop)}; the decide turn stopped twice`,
    );
    state.phase = "parked";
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
 * re-reviews the merged tree after that turn. A decide signal is paused so
 * the extra turn runs first; its turn's end restores the signal.
 */
export function applySyncConflict(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
): void {
  const cause = rec.cause;
  if (rec.ok !== false || cause?.kind !== "base-conflict") return;
  if (state.terminal || state.park) return;
  if (state.pendingSignal?.kind === "conflict") {
    // The extra turn resolves the very merge this signal raised; its normal
    // continuation is the signal's own resume, not another decide call.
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
  state.stepIndex = 0;
  state.phase = context.firstStep;
}
