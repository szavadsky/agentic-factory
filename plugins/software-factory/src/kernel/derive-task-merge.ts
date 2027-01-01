/**
 * The merge-record rules of a reduction: merge outcomes (gate fix, the one
 * resolve turn, terminal parks). They mutate the reduction state.
 */
import { formatCause } from "./cause.js";
import { mergeGateNames, redChecksText } from "./derive-task-facts.js";
import {
  clearEmptyFixStreak,
  raisePendingSignal,
} from "./derive-task-state.js";
import type { ReduceContext, ReduceState } from "./derive-types.js";
import {
  gateAdjudicationCoverage,
  latestGateAdjudications,
} from "./gate-adjudication.js";
import { repairStart } from "./flow-steps.js";
import { attributedFailures } from "./gate-predicates.js";
import { checksFixLimit, isLastChecksFixCall } from "./review.js";
import type { Cause, StepRecord } from "./types.js";

/**
 * A merge outcome: done, a gate fix, a conflict's resolve turn, or the
 * settler's signal — a landing failure never parks mechanically.
 */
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
  else if (cause?.kind === "no-progress") {
    raisePendingSignal(
      state,
      {
        kind: "no-progress",
        evidence: `merge landed nothing: ${cause.detail}`,
      },
      { kind: "finish" },
    );
  } else {
    raisePendingSignal(
      state,
      {
        kind: "merge-failed",
        evidence: cause
          ? formatCause(cause)
          : "merge failed without a recorded cause",
      },
      { kind: "merge" },
    );
  }
}

/** A red merge's gate fix: one fix turn, then the signal the settler answers. */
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
    const start = repairStart(context.flow);
    state.stepIndex = start.index;
    state.phase = start.phase ?? context.firstStep;
    state.pendingChecks = null;
    return;
  }
  // The merged result is still red after its gate fix: the goal branch the task
  // would land on is red. The settler retries the landing, grants a fix or parks.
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

/** A conflict either gets the flow's single resolve turn or the settler's call. */
function applyMergeConflict(
  context: ReduceContext,
  state: ReduceState,
  cause: Cause,
): void {
  const conflict = context.flow.on?.conflict;
  if (state.resolveRan || !conflict) {
    // The one resolve turn already ran for this merge attempt, or the flow
    // config has no resolve step: a retry cannot settle it mechanically, so the
    // settler judges whether the branch still ships, needs a fix, or parks.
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
  state.resolving = true;
  state.phase = conflict.id;
}
