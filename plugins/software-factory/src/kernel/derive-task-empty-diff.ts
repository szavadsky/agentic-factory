/**
 * The empty-diff rules of a reduction: what a zero-edit productive turn
 * means — nothing, a first zero-edit gate fix, a cleanliness fix that
 * defers to its checks, or the decider's signal — and whether the turn
 * stops or advances.
 */
import { upscopeRaised } from "./cause.js";
import { committedNothing } from "./derive-task-facts.js";
import {
  clearEmptyFixStreak,
  raisePendingSignal,
} from "./derive-task-state.js";
import type {
  DeferredFix,
  EmptyDiff,
  ReduceContext,
  ReduceState,
} from "./derive-types.js";
import { isVerdictStep } from "./review.js";
import type { FlowStep, StepRecord } from "./types.js";

/**
 * An empty commit either stops the turn (a signal, or the first zero-edit
 * gate fix that earns one more fix turn with no checks run) or, for a
 * cleanliness revision, defers to the checks that follow it. A stopped turn
 * never advances: a signal is never a productive turn's advance.
 */
export function settleEmptyDiff(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
  step: FlowStep,
  priorTree: string | undefined,
  carriedWork: boolean | null,
  replyCount: number,
): { deferred: DeferredFix | null; stopped: boolean } {
  const empty = classifyEmptyDiff(
    context,
    state,
    rec,
    step,
    priorTree,
    carriedWork,
    replyCount,
  );
  if (empty.kind === "signal") {
    clearEmptyFixStreak(state);
    state.pendingChecks = null;
    raiseSignal(context, state, rec, empty.evidence);
    return { deferred: null, stopped: true };
  }
  if (empty.kind === "reminder") {
    state.emptyFixStreak = 1;
    state.emptyFixTree = rec.tree;
    state.emptyFixGate = state.gateRed ? [...state.gateRed] : [];
    state.emptyFixFailure = state.gateFailure;
    const fixIdx = context.flowIndex.get(rec.step) ?? 0;
    state.pendingChecks = {
      nextIndex: fixIdx + 1,
      mergeAfter: state.mergeFix,
      emptyFix: { step: rec.step, round: rec.round },
    };
    state.stepIndex = 0;
    state.phase = context.firstStep;
    return { deferred: null, stopped: true };
  }
  if (empty.kind === "deferred")
    return { deferred: { step: rec.step, round: rec.round }, stopped: false };
  clearEmptyFixStreak(state);
  return { deferred: null, stopped: false };
}

/** Whether this zero-edit repeats the streak's tree and failing gate fingerprint. */
function sameEmptyFix(state: ReduceState, rec: StepRecord): boolean {
  if (state.emptyFixTree !== rec.tree) return false;
  const cur = state.gateRed ?? [];
  const prev = state.emptyFixGate ?? [];
  if (cur.length !== prev.length) return false;
  for (let i = 0; i < cur.length; i += 1) {
    if (cur[i] !== prev[i]) return false;
  }
  return (state.emptyFixFailure ?? "") === (state.gateFailure ?? "");
}

/** The deterministic-red evidence a second consecutive zero-edit carries. */
function emptyFixEvidence(state: ReduceState, rec: StepRecord): string {
  return state.gateFailure !== undefined
    ? `${rec.step} r${rec.round} committed no changes after red checks: ${state.gateFailure}`
    : `${rec.step} r${rec.round} committed no changes`;
}

/**
 * What an empty productive turn means: nothing, a first zero-edit gate fix, a cleanliness fix that defers to its checks, or the decider's signal.
 * An upscope-raised turn advances like a productive turn: what it leaves mergeable is settled at merge, never by an empty-diff signal.
 */
export function classifyEmptyDiff(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
  step: FlowStep,
  priorTree: string | undefined,
  carriedWork: boolean | null,
  replyCount: number,
): EmptyDiff {
  if (
    isVerdictStep(step) ||
    upscopeRaised(rec) ||
    !committedNothing(context.task, rec, priorTree) ||
    carriedWork === true ||
    (state.changesPending && replyCount > 0)
  )
    return { kind: "none" };
  if (carriedWork !== false && state.gateFix) {
    if (rec.tree !== undefined && rec.tree === state.lastChecksTree)
      return { kind: "none" };
    if (state.emptyFixStreak > 0 && sameEmptyFix(state, rec)) {
      return { kind: "signal", evidence: emptyFixEvidence(state, rec) };
    }
    return { kind: "reminder" };
  }
  if (carriedWork !== false && state.cleanlinessRevision)
    return { kind: "deferred" };
  return {
    kind: "signal",
    evidence:
      carriedWork === false
        ? `${rec.step} r${rec.round} kept work is already on the head`
        : `${rec.step} r${rec.round} committed no changes`,
  };
}

/** A mechanical signal replaces the kernel park: the decide turn owns the call. */
function raiseSignal(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
  evidence: string,
): void {
  raisePendingSignal(
    state,
    { kind: "empty-diff", evidence },
    {
      kind: "past-step",
      index: context.flowIndex.get(rec.step) ?? state.stepIndex,
    },
  );
}
