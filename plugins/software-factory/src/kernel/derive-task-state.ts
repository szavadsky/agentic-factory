/**
 * The reduction's mutable state and its two shared transitions: the initial
 * state, and the resolve turn's route back into the flow. The rule handlers
 * under `derive-task-{gates,merge,turn}.ts` mutate this object.
 */

import { makeCause } from "./cause.js";
import type {
  ReduceContext,
  ReduceState,
  SignalResume,
  TerminalFact,
} from "./derive-types.js";
import { launchKindOf } from "./launch-kind.js";
import { outcomeDecisionLabel } from "./output-kind.js";
import {
  isSettlerRecord,
  stoppedTaskSettlerCallLimit,
  stoppedTaskSettlerStep,
} from "./pending-signal.js";
import {
  countLaunch,
  emptyLaunches,
  isAcceptanceStep,
  isValidateReviewStep,
} from "./review.js";
import type { Cause, PendingSignal, StepRecord } from "./types.js";
import { verdictEditEvidence } from "./verdict-edit.js";

export function createReduceState(
  context: ReduceContext,
  terminal: TerminalFact | null,
): ReduceState {
  return {
    terminal,
    phase: context.firstStep,
    round: 1,
    launches: {},
    calls: {},
    roundGrants: {},
    stepIndex: 0,
    gateFix: false,
    gateLastCall: false,
    gateFixCount: 0,
    emptyFixStreak: 0,
    mergeFix: false,
    changesPending: false,
    replyOnlyFix: false,
    gatesFailures: 0,
    pendingChecks: null,
    creationAdvance: null,
    seenCountedTurn: false,
    turns: 0,
    settlerCalls: 0,
    resolveRan: false,
    resolving: false,
    stuckStepId: stoppedTaskSettlerStep(context.flow).id,
    pendingSignal: null,
    signalResume: null,
    syncRetry: false,
    seen: new Map(),
    infraRepeatCount: 0,
    validateHasFindings: false,
  };
}

/**
 * Parks the task, recording the evidence of the turn that parked it: the
 * step and sequence it ran at, its verdict (or status/refusal) when it
 * produced one, and the commit it left behind.
 */
export function setPark(
  state: ReduceState,
  rec: StepRecord,
  cause: Cause,
): void {
  state.park = cause;
  state.phase = "parked";
  const verdict =
    outcomeDecisionLabel(rec.outcome) ??
    (rec.stop?.kind === "refusal" ? "refused" : undefined);
  const commit = rec.commit ?? state.commit;
  state.parkEvidence = {
    step: rec.step,
    seq: rec.seq,
    ...(verdict !== undefined ? { verdict } : {}),
    ...(commit !== undefined ? { commit } : {}),
  };
}

/** Clears the consecutive zero-edit gate-fix streak and its snapshots. */
export function clearEmptyFixStreak(state: ReduceState): void {
  state.emptyFixStreak = 0;
  state.emptyFixTree = undefined;
  state.emptyFixGate = undefined;
  state.emptyFixFailure = undefined;
}

/** Whether an agent record is the turn answering the pending signal. */
export function answersSignal(state: ReduceState, rec: StepRecord): boolean {
  return Boolean(state.pendingSignal) && rec.step === state.stuckStepId;
}

/** Add one ended agent turn to its step's launch counts. */
export function recordLaunch(
  state: ReduceState,
  rec: StepRecord,
  context?: ReduceContext,
): void {
  const counts = state.launches[rec.step] ?? emptyLaunches();
  state.launches[rec.step] = counts;
  // Only the author's own judgements spend its change-request budget: a
  // validate review's `changes` goes to its adjudicator, and a settler turn
  // run as a flow step spends the settler's call bound.
  if (
    context !== undefined &&
    (isValidateReviewStep(context.steps, rec.step) ||
      (isSettlerRecord(rec) && context.flowIndex.has(rec.step))) &&
    (rec.launchKind ?? launchKindOf(rec)) === "change-request"
  ) {
    return;
  }
  countLaunch(counts, rec);
}

/**
 * A settled resolve turn sends the task back to the flow: review when it
 * changed files the conflict did not cover, otherwise straight to checks and
 * the re-merge. The resolve turn is not a flow step, so it lands here rather
 * than through the agent-step sequence.
 */
export function routeResolve(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
): void {
  state.resolveRan = true;
  state.resolving = false;
  state.commit = rec.commit ?? state.commit;
  // The script resolve merge moved the tree; the next settler turn must not
  // read that merge as its own edit.
  if (rec.ok && rec.tree !== undefined) {
    state.verdictTree = rec.tree;
  }
  const outside = rec.outside ?? [];
  const acceptanceIndex = context.steps.findIndex((step) =>
    isAcceptanceStep(step),
  );
  if (outside.length > 0) {
    if (acceptanceIndex < 0) {
      // No acceptance step to judge the un-reviewed work: never land it silently.
      setPark(
        state,
        rec,
        makeCause(
          "stuck",
          `resolve changed files outside the conflict set and the flow has no acceptance step: ${outside.join(", ")}`,
        ),
      );
    } else {
      state.round = Math.max(state.round, rec.round + 1);
      state.stepIndex = acceptanceIndex;
      state.phase = context.steps[acceptanceIndex]!.id;
      state.pendingChecks = null;
    }
  } else {
    state.pendingChecks = { nextIndex: context.steps.length, mergeAfter: true };
    state.phase = "checks";
  }
  state.gateFix = false;
  state.gateLastCall = false;
  state.mergeFix = false;
  state.changesPending = false;
  clearEmptyFixStreak(state);
}

/**
 * Raises a mechanical signal instead of parking: the phase the next action
 * reads becomes the settler turn, and the resume point says what an approve
 * continues to.
 */
export function raisePendingSignal(
  state: ReduceState,
  signal: PendingSignal,
  resume: SignalResume,
): void {
  state.pendingSignal = signal;
  state.signalResume = resume;
  state.phase = state.stuckStepId;
}

/** A breached turn is the settler's to answer; evidence comes from the turn record's containment cause. */
export function raiseContainmentSignal(
  state: ReduceState,
  evidence: string,
  index: number,
): void {
  raisePendingSignal(
    state,
    { kind: "containment", evidence },
    {
      kind: "past-step",
      index,
    },
  );
}

/**
 * Raises the verdict-edit signal for a verdict edit when the task is about to
 * land: landing stays blocked on the settler turn until the edit is judged.
 */
export function raiseVerdictEditIfLanding(state: ReduceState): void {
  if (
    !state.verdictEdit ||
    state.pendingSignal ||
    state.park ||
    state.terminal
  ) {
    return;
  }
  if (state.phase !== "merge" && state.phase !== "finish") return;
  raisePendingSignal(
    state,
    {
      kind: "verdict-edit",
      evidence: verdictEditEvidence(state.verdictEdit),
    },
    { kind: state.phase === "finish" ? "finish" : "merge" },
  );
}

/**
 * Bounds the settler turn: once the settler has spent its call limit and the
 * signal is still pending, park instead of letting the turn repeat forever.
 */
export function applySettlerBound(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
): void {
  const signal = state.pendingSignal;
  if (!signal || state.park || state.terminal) return;
  const limit = stoppedTaskSettlerCallLimit(context.flow);
  if (state.settlerCalls < limit) return;
  setPark(
    state,
    rec,
    makeCause(
      signal.kind,
      `${signal.evidence}; the settler spent its ${limit} calls`,
    ),
  );
  state.pendingSignal = null;
  state.signalResume = null;
}
