/**
 * The agent-turn rules of a reduction: infra repeats, turn counting, the
 * empty-diff baseline and fingerprint, and the per-step outcome branches
 * (QA, adjudicator, review, and the productive turn that answers them).
 */
import { countOutcomeRepairs } from "../harness/usage.js";
import {
  isRecoverySealedCrash,
  isTimeoutOrCrashStop,
  makeCause,
} from "./cause.js";
import { applyDecideTurn, checkTerminalStatus } from "./derive-task-decide.js";
import {
  classifyEmptyDiff,
  settleEmptyDiff,
} from "./derive-task-empty-diff.js";
import { committedNothing } from "./derive-task-facts.js";
import { recordStepCrashRepeat } from "./derive-task-gates.js";
import type { ReduceContext, ReduceState } from "./derive-types.js";
import {
  clearEmptyFixStreak,
  raiseContainmentSignal,
  raisePendingSignal,
  raiseVerdictEditIfLanding,
  routeResolve,
  setPark,
} from "./derive-task-state.js";
import {
  applyAdjudicator,
  applyAnswer,
  applyQa,
  applyReview,
} from "./derive-task-verdict.js";
import { DECIDE_STEP, isDecideStep } from "./pending-signal.js";
import { stepFingerprint } from "./progress.js";
import { isVerdictStep } from "./review.js";
import type { StepRecord } from "./types.js";
import {
  isNonAuthoringVerdictStep,
  transitionVerdictEdit,
} from "./verdict-edit.js";

interface AgentTurn {
  priorTree?: string;
  carriedWork: boolean | null;
  answeredReview: boolean;
  replyCount: number;
}

/** A productive turn that repeated a fingerprint the history already holds. */
interface StepRepeat {
  fingerprint: string;
  step: string;
  round: number;
  firstRound: number;
}

/**
 * One ended agent record: ignored infra turns first, then the counted turn,
 * fingerprint and the step's rule. A record that parks leaves `phase` parked.
 */
export function applyAgentTurn(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
): void {
  const stop = rec.stop;
  const outcome = rec.outcome;
  const status = outcome?.status;
  const hasOutcome = !!outcome && !!status;
  const isInfra = stop?.kind === "infra";
  const isTimeoutOrCrash = isTimeoutOrCrashStop(stop);
  const answeredSignalKind = state.pendingSignal?.kind;

  // Infra without a valid outcome: a timeout/crash/kill a live launch reports
  // counts as a turn, and its second stop on one step raises the repeat
  // signal; a crash launch recovery sealed counts neither (the dead launch
  // reported nothing, the step simply re-queues). Other infra stays free and
  // resumable. An overflow its de-novo retry did not cure is the overflow
  // signal, never a park.
  if (isInfra && !hasOutcome) {
    noteVerdictEdit(context, state, rec, state.verdictTree, answeredSignalKind);
    if (stop?.cause === "overflow") raiseOverflowSignal(state, rec, stop);
    else if (isTimeoutOrCrash && !isRecoverySealedCrash(rec)) {
      recordStepCrashRepeat(state, rec, stop);
      state.lastAgentCrashStep = rec.step;
    }
    return;
  }

  // A valid outcome is kept whatever the stop; reset repeat tracking.
  state.lastInfraStep = undefined;
  state.infraRepeatCount = 0;
  state.lastAgentCrashStep = undefined;

  // Outcome repairs are harness turns on the same record; each one counts like
  // the turn that needed it.
  state.turns += 1 + countOutcomeRepairs(rec.attempts);
  if (stop?.kind === "truncated") {
    noteVerdictEdit(context, state, rec, state.verdictTree, answeredSignalKind);
    return;
  }
  if (stop?.kind === "cancelled" && !hasOutcome) {
    noteVerdictEdit(context, state, rec, state.verdictTree, answeredSignalKind);
    return;
  }

  const priorTree = state.countedTree;
  const verdictPriorTree = state.verdictTree;
  if (rec.tree !== undefined) {
    state.countedTree = rec.tree;
    state.verdictTree = rec.tree;
  }
  const carriedWork = takeCreationAdvance(state, priorTree);
  const replyCount = rec.outcome?.replies?.length ?? 0;
  const { answeredReview, repeat } = trackFingerprint(
    context,
    state,
    rec,
    priorTree,
    carriedWork,
    replyCount,
  );

  routeCountedTurn(context, state, rec, {
    priorTree,
    carriedWork,
    answeredReview,
    replyCount,
  });
  noteVerdictEdit(context, state, rec, verdictPriorTree, answeredSignalKind);
  raiseVerdictEditIfLanding(state);
  raiseRepeatSignal(context, state, repeat);
}

/**
 * Note whether this record's tree change lands during a verdict step: a
 * non-authoring verdict (or the decide turn) must not change the tree, so an
 * edit landing under one is tracked for the verdict-edit signal. A crash
 * launch recovery sealed reported nothing, so it notes nothing.
 */
function noteVerdictEdit(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
  priorTree: string | undefined,
  answeredSignalKind:
    | NonNullable<ReduceState["pendingSignal"]>["kind"]
    | undefined,
): void {
  if (isRecoverySealedCrash(rec)) return;
  const idx = context.flowIndex.get(rec.step);
  const step = idx === undefined ? undefined : context.steps[idx];
  const verdict = isNonAuthoringVerdictStep(step, rec.step);
  const before = state.verdictEdit;
  state.verdictEdit = transitionVerdictEdit(
    state.verdictEdit,
    rec,
    priorTree,
    verdict,
    answeredSignalKind,
  );
  if (
    !verdict &&
    before !== undefined &&
    rec.tree !== undefined &&
    rec.tree === before.priorTree
  ) {
    state.verdictCorrection = { tree: before.priorTree, round: rec.round };
  } else if (state.verdictEdit !== undefined && state.verdictEdit !== before) {
    state.verdictCorrection = undefined;
  } else if (
    state.verdictCorrection !== undefined &&
    ((rec.tree !== undefined && rec.tree !== state.verdictCorrection.tree) ||
      rec.round !== state.verdictCorrection.round)
  ) {
    state.verdictCorrection = undefined;
  }
}

/** A step's turn overflowed without an outcome: the decider owns the next move. */
function raiseOverflowSignal(
  state: ReduceState,
  rec: StepRecord,
  stop: NonNullable<StepRecord["stop"]>,
): void {
  const details = stop.kind === "infra" ? stop.details : undefined;
  if (isDecideStep(rec.step)) {
    // The deciding agent itself could not run: keep the signal it owed and let
    // the PM settle it instead of redispatching the same turn forever.
    setPark(
      state,
      rec,
      makeCause(
        state.pendingSignal?.kind ?? "overflow",
        `${state.pendingSignal?.evidence ?? "no signal"}; the decide turn overflowed`,
      ),
    );
    return;
  }
  raisePendingSignal(
    state,
    {
      kind: "overflow",
      evidence: `overflow in ${rec.step}${details ? `: ${details}` : ""}`,
    },
    { kind: "retry-step", step: rec.step },
  );
}

/**
 * A repeated tree is a mechanical signal, not a kernel park: the decider
 * judges whether the branch already holds the work or needs another turn.
 */
function raiseRepeatSignal(
  context: ReduceContext,
  state: ReduceState,
  repeat: StepRepeat | undefined,
): void {
  if (
    repeat === undefined ||
    state.terminal ||
    state.park ||
    state.pendingSignal
  )
    return;
  const index = context.flowIndex.get(repeat.step);
  if (index === undefined) return;
  raisePendingSignal(
    state,
    {
      kind: "no-progress",
      evidence: `${repeat.step} r${repeat.round} repeats r${repeat.firstRound} (${repeat.fingerprint.slice(0, 8)})`,
    },
    { kind: "past-step", index },
  );
}

/** A counted turn's target: a kernel turn, a flow step, or a record to ignore here. */
function routeCountedTurn(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
  turn: AgentTurn,
): void {
  if (rec.step === "resolve") {
    // The in-flow resolve turn is a real task turn, not a flow step.
    routeResolve(context, state, rec);
    return;
  }
  if (rec.step === DECIDE_STEP) {
    applyDecideTurn(context, state, rec);
    return;
  }
  if (context.flowIndex.has(rec.step))
    applyFlowStepTurn(context, state, rec, turn);
}

/**
 * A base continuation whose kept branch already meets its done-when commits
 * nothing on its first turn: when the advance carried work beyond the head,
 * that no-change turn is progress. Consumed by the first counted turn.
 */
function takeCreationAdvance(
  state: ReduceState,
  priorTree: string | undefined,
): boolean | null {
  if (state.seenCountedTurn) return null;
  let carriedWork: boolean | null = null;
  if (
    state.creationAdvance !== null &&
    priorTree === state.creationAdvance.tree
  ) {
    carriedWork = state.creationAdvance.tree !== state.creationAdvance.headTree;
  }
  state.seenCountedTurn = true;
  state.creationAdvance = null;
  return carriedWork;
}

/**
 * The repeated-tree fingerprint. A reply-only fix, the review judging it, a
 * zero-edit gate fix awaiting its reminder outcome, and a zero-edit on an
 * already-green tree all repeat a tree by design, so they skip it and the
 * round budget bounds the loop instead. A correction restoring the judged
 * tree in the round recorded on the correction repeats the author's
 * fingerprint by design; a later round landing on that tree does not.
 */
function trackFingerprint(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
  priorTree: string | undefined,
  carriedWork: boolean | null,
  replyCount: number,
): { answeredReview: boolean; repeat?: StepRepeat } {
  if (isDecideStep(rec.step)) return { answeredReview: false };
  const answeredIndex = context.flowIndex.get(rec.step);
  const answeredStep =
    answeredIndex === undefined ? undefined : context.steps[answeredIndex];
  const answeredReview =
    state.changesPending &&
    answeredStep !== undefined &&
    !isVerdictStep(answeredStep) &&
    replyCount > 0 &&
    committedNothing(context.task, rec, priorTree);
  // A turn that raises the empty-diff signal, earns the empty-fix reminder,
  // or defers to its following checks is not a no-progress repeat: the
  // decider, the next fix turn or those checks own its outcome. A zero-edit
  // on an already-green tree is not a no-progress round either.
  const empty =
    answeredStep === undefined
      ? { kind: "none" as const }
      : classifyEmptyDiff(
          context,
          state,
          rec,
          answeredStep,
          priorTree,
          carriedWork,
          replyCount,
        );
  const greenExempt =
    state.gateFix &&
    rec.tree !== undefined &&
    rec.tree === state.lastChecksTree &&
    committedNothing(context.task, rec, priorTree);
  const verdictCorrection =
    (state.verdictEdit !== undefined ||
      state.verdictCorrection !== undefined) &&
    rec.tree !== undefined &&
    (rec.tree === state.verdictEdit?.priorTree ||
      (rec.tree === state.verdictCorrection?.tree &&
        state.verdictCorrection?.round === rec.round)) &&
    answeredStep !== undefined &&
    !isNonAuthoringVerdictStep(answeredStep, rec.step);
  const fp =
    answeredReview ||
    empty.kind !== "none" ||
    greenExempt ||
    verdictCorrection ||
    (isVerdictStep(answeredStep) && state.replyOnlyFix)
      ? null
      : stepFingerprint(context.task.kind, rec, state.lastTree);
  if (!fp) return { answeredReview };
  const prior = state.seen.get(fp);
  if (!prior) {
    state.seen.set(fp, { step: rec.step, round: rec.round });
    return { answeredReview };
  }
  return {
    answeredReview,
    repeat: {
      fingerprint: fp,
      step: rec.step,
      round: rec.round,
      firstRound: prior.round,
    },
  };
}

function checkCleanlinessJustification(
  state: ReduceState,
  rec: StepRecord,
): void {
  if (!state.cleanlinessRevision) return;
  const hasReplies = Boolean(
    rec.outcome?.replies && rec.outcome.replies.length > 0,
  );
  const hasSummary = Boolean(
    rec.outcome?.summary && rec.outcome.summary.trim().length > 0,
  );
  if (hasReplies || hasSummary) {
    state.cleanlinessJustified = true;
    // The reply accepts the lines of the red it answered: a later red naming
    // only those lines is the same finding and holds.
    state.cleanlinessAccepted = state.cleanlinessRedLines;
  }
}

/**
 * A pre-turn sync conflict pauses a decide signal so its one extra dev turn
 * runs first. That turn's end restores the signal and its resume point; the
 * gate-fix bookkeeping the conflict added goes away with it.
 */
function restoreSyncSignal(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
): void {
  if (state.syncSignal === undefined || rec.step !== context.firstStep) return;
  state.pendingSignal = state.syncSignal.signal;
  state.signalResume = state.syncSignal.resume;
  state.syncSignal = undefined;
  state.gateFix = false;
  state.gateLastCall = false;
  clearEmptyFixStreak(state);
}

/** A counted turn's step rules: stop statuses, empty diff, then its step kind. */
function applyFlowStepTurn(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
  turn: AgentTurn,
): void {
  // A productive turn starts a new merge attempt: a later conflict gets its
  // own single resolve.
  state.resolveRan = false;

  state.round = Math.max(state.round, rec.round);
  // One counted turn is one call of this step's own budget: the acceptance
  // bound counts its calls, never the task-wide round.
  state.calls[rec.step] = (state.calls[rec.step] ?? 0) + 1;
  state.commit = rec.commit ?? state.commit;
  if (checkTerminalStatus(state, rec)) return;

  restoreSyncSignal(context, state, rec);

  const idx = context.flowIndex.get(rec.step)!;
  // A containment turn is the decider's to answer, not the kernel's to park:
  // raise the signal at the breached step and stop before the step branches.
  if (rec.cause?.kind === "containment") {
    raiseContainmentSignal(state, rec.cause.detail, idx);
    return;
  }
  const step = context.steps[idx]!;
  const empty = settleEmptyDiff(
    context,
    state,
    rec,
    step,
    turn.priorTree,
    turn.carriedWork,
    turn.replyCount,
  );
  if (empty.stopped) return;
  if (step.qa) {
    applyQa(context, state, rec, rec.outcome, idx);
    return;
  }
  if (step.adjudicate !== undefined) {
    applyAdjudicator(context, state, rec, rec.outcome, idx);
    return;
  }
  if (step.review) {
    applyReview(context, state, rec, rec.outcome, idx, step);
    return;
  }
  checkCleanlinessJustification(state, rec);
  applyAnswer(context, state, idx, turn.answeredReview, empty.deferred);
}
