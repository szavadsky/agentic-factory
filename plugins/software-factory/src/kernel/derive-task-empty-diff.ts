/**
 * The empty-diff rules of a reduction: what a zero-edit productive turn
 * means — nothing, a first zero-edit gate fix, or the settler's signal — and
 * whether the turn stops or advances.
 */
import { committedNothing } from "./derive-task-facts.js";
import { repairStart } from "./flow-steps.js";
import {
  clearEmptyFixStreak,
  raisePendingSignal,
} from "./derive-task-state.js";
import type { EmptyDiff, ReduceContext, ReduceState } from "./derive-types.js";
import { taskOutputKindForStep } from "./output-kind.js";
import { isVerdictStep } from "./review.js";
import type { FlowStep, StepRecord } from "./types.js";

/**
 * An empty commit stops the turn with a signal, or for a first zero-edit gate
 * fix earns one more fix turn with no checks run. A stopped turn never
 * advances: a signal is never a productive turn's advance.
 */
export function settleEmptyDiff(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
  step: FlowStep,
  priorTree: string | undefined,
  carriedWork: boolean | null,
  replyCount: number,
): { stopped: boolean } {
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
    return { stopped: true };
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
    const start = repairStart(context.flow);
    state.stepIndex = start.index;
    state.phase = start.phase ?? context.firstStep;
    return { stopped: true };
  }
  clearEmptyFixStreak(state);
  return { stopped: false };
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
 * What an empty productive turn means: nothing, a first zero-edit reminder
 * (asking the implementer again), or the settler's signal on repeat.
 * An upscope-raised turn advances like a productive turn: what it leaves
 * mergeable is settled at merge, never by an empty-diff signal.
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
  const kind = taskOutputKindForStep(step);
  if (
    isVerdictStep(step) ||
    rec.cause?.kind === "upscope" ||
    kind.upscope(rec.outcome) !== undefined ||
    !committedNothing(context.task, rec, priorTree, kind) ||
    carriedWork === true ||
    (state.changesPending && replyCount > 0)
  )
    return { kind: "none" };
  if (carriedWork === false) {
    return {
      kind: "signal",
      evidence: `${rec.step} r${rec.round} kept work is already on the head`,
    };
  }
  if (
    state.gateFix &&
    rec.tree !== undefined &&
    rec.tree === state.lastChecksTree
  ) {
    return { kind: "none" };
  }
  if (state.emptyFixStreak > 0 && sameEmptyFix(state, rec)) {
    return { kind: "signal", evidence: emptyFixEvidence(state, rec) };
  }
  return { kind: "reminder" };
}

/** A mechanical signal replaces the kernel park: the settler turn owns the call. */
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
