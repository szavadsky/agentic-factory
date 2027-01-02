/** Agent turns: counting, no-progress detection, and the step's rule. */
import { countOutcomeRepairs } from "../../harness/usage.js";
import { isRecoverySealedCrash, isTimeoutOrCrashStop } from "../cause.js";
import { committedNothing } from "./facts.js";
import { flowStepById, redStep, repairStart } from "../flow-steps.js";
import type { OutputKind } from "../output-kind.js";
import { recordOutputKind, recordedVerdictKind } from "./record-kind.js";
import { isSettlerRecord } from "../pending-signal.js";
import { stepFingerprint } from "../progress.js";
import type { StepRecord } from "../types.js";
import { transitionVerdictEdit, verdictEditEvidence } from "../verdict-edit.js";
import { crashed, resolved } from "./engine-gates.js";
import {
  answer,
  clearEmptyFix,
  clearRepair,
  hold,
  raise,
  raiseAt,
  halted,
  toRepairStep,
} from "./engine-moves.js";
import type { Flow, FlowState } from "./engine-types.js";
import { routeDecision, ending, propose, review } from "./engine-verdict.js";
import { settle } from "./engine-settle.js";

interface Turn {
  priorTree?: string;
  carried: boolean | null;
  answeredReview: boolean;
  cleanlinessFollowUp: boolean;
}

const answersStuck = (flow: Flow, state: FlowState, record: StepRecord) =>
  state.signal !== null && record.step === flow.stuck.id;

export function foldTurn(flow: Flow, state: FlowState, record: StepRecord) {
  restoreSkipped(flow, state, record);
  const step = flowStepById(flow.definition, record.step);
  const kind = recordOutputKind(flow, record, {
    step,
    ...(state.resolving
      ? { role: "general" as const }
      : answersStuck(flow, state, record)
        ? { role: "settler" as const }
        : {}),
  });
  const answered = state.signal?.signal.kind;
  const settledBefore = state.settledTree;
  const cleanlinessFollowUp = state.cleanlinessRevision === true;
  if (!counted(flow, state, record, kind)) {
    // A turn without a result may still have moved the tree under a verdict.
    trackVerdictTree(flow, state, record, settledBefore, answered);
    return;
  }
  if (cleanlinessFollowUp && record.step === flow.steps[0]?.id)
    state.cleanlinessRevision = false;

  const priorTree = state.countedTree;
  if (record.tree !== undefined) {
    state.countedTree = record.tree;
    state.settledTree = record.tree;
  }
  const carried = takeCreation(state, priorTree);
  const { answeredReview, repeat } = fingerprint(flow, state, record, {
    priorTree,
    carried,
    cleanlinessFollowUp,
  });
  route(flow, state, record, {
    priorTree,
    carried,
    answeredReview,
    cleanlinessFollowUp,
  });
  trackVerdictTree(flow, state, record, settledBefore, answered);
  raiseVerdictEdit(flow, state);
  if (!repeat || state.terminal || halted(state) || state.signal) return;
  const index = flow.index.get(repeat.step);
  if (index === undefined) return;
  raiseAt(
    flow,
    state,
    { kind: "no-progress", evidence: repeat.evidence },
    index,
  );
}

/**
 * A stuck-step record answering a red gate this engine already sent to repair:
 * the history was recorded under today's rules, so take today's path.
 */
function restoreSkipped(flow: Flow, state: FlowState, record: StepRecord) {
  const skipped = state.skipped;
  if (!skipped) return;
  state.skipped = undefined;
  if (state.signal || !isSettlerRecord(record)) return;
  state.signal = { signal: skipped.signal, resume: skipped.resume };
  state.gateFix = false;
  state.gateLastCall = false;
  state.repairs = 0;
  state.stepIndex = skipped.stepIndex;
  state.phase = flow.stuck.id;
}

/** Applies infra stops; true when the turn carries a result to route. */
function counted(
  flow: Flow,
  state: FlowState,
  record: StepRecord,
  kind: OutputKind,
): boolean {
  const stop = record.stop;
  const answered = kind.hasAnswer(record.outcome);
  if (stop?.kind === "infra" && !answered) {
    if (stop.cause === "overflow") turnOverflowed(flow, state, record, stop);
    else if (isTimeoutOrCrashStop(stop) && !isRecoverySealedCrash(record)) {
      crashed(flow, state, record);
      state.agentCrash = record.step;
    }
    return false;
  }
  state.crash = undefined;
  state.agentCrash = undefined;
  // Outcome repairs are harness turns on the same record.
  state.turns += 1 + countOutcomeRepairs(record.attempts);
  return !(
    stop?.kind === "truncated" ||
    (stop?.kind === "cancelled" && !answered)
  );
}

function turnOverflowed(
  flow: Flow,
  state: FlowState,
  record: StepRecord,
  stop: Extract<NonNullable<StepRecord["stop"]>, { kind: "infra" }>,
) {
  if (record.step === flow.stuck.id && state.signal) {
    hold(
      state,
      record,
      `${state.signal.signal.evidence}; the settler turn overflowed`,
    );
    return;
  }
  raise(
    flow,
    state,
    {
      kind: "overflow",
      evidence: `overflow in ${record.step}${stop.details ? `: ${stop.details}` : ""}`,
    },
    { kind: "retry-step", step: record.step },
  );
}

/** Only the first counted turn reads the creation advance. */
function takeCreation(
  state: FlowState,
  priorTree: string | undefined,
): boolean | null {
  if (state.counted) return null;
  const creation = state.creation;
  state.counted = true;
  state.creation = null;
  return creation && priorTree === creation.tree
    ? creation.tree !== creation.headTree
    : null;
}

/**
 * The repeated-tree fingerprint. Turns that repeat a tree by design (reply-only
 * fixes and their review, zero-edit repairs, restored verdict edits) skip it.
 */
function fingerprint(
  flow: Flow,
  state: FlowState,
  record: StepRecord,
  turn: Pick<Turn, "priorTree" | "carried" | "cleanlinessFollowUp">,
): {
  answeredReview: boolean;
  repeat?: { step: string; evidence: string };
} {
  if (state.resolving || answersStuck(flow, state, record))
    return { answeredReview: false };
  const step = flowStepById(flow.definition, record.step);
  const kind =
    step || record.outputKind ? recordOutputKind(flow, record) : undefined;
  const replies = kind?.replyCount(record.outcome) ?? 0;
  const empty = () => committedNothing(flow.task, record, turn.priorTree, kind);
  const answeredReview =
    state.changesPending &&
    step !== undefined &&
    !recordedVerdictKind(flow, record) &&
    replies > 0 &&
    empty();
  const restored =
    record.tree !== undefined &&
    (record.tree === state.verdictEdit?.priorTree ||
      (record.tree === state.correction?.tree &&
        state.correction.round === record.round)) &&
    step !== undefined &&
    !(kind?.review || kind?.adjudicates);
  if (
    answeredReview ||
    turn.cleanlinessFollowUp ||
    (step && emptyDiff(flow, state, record, turn).kind !== "none") ||
    (state.gateFix &&
      record.tree !== undefined &&
      record.tree === state.checkedTree &&
      empty()) ||
    restored ||
    (recordedVerdictKind(flow, record) && state.replyOnly)
  )
    return { answeredReview };
  const print = stepFingerprint(flow.task.kind, record, state.committedTree);
  if (!print) return { answeredReview };
  const prior = state.seen.get(print);
  if (!prior) {
    state.seen = new Map(state.seen).set(print, {
      step: record.step,
      round: record.round,
    });
    return { answeredReview };
  }
  return {
    answeredReview,
    repeat: {
      step: record.step,
      evidence: `${record.step} r${record.round} repeats r${prior.round} (${print.slice(0, 8)})`,
    },
  };
}

/** The handler this counted turn reached: conflict, stuck, listed or repair. */
function route(flow: Flow, state: FlowState, record: StepRecord, turn: Turn) {
  if (state.resolving) {
    resolved(flow, state, record);
    return;
  }
  if (answersStuck(flow, state, record)) {
    settle(flow, state, record);
    return;
  }
  const listed = flow.index.get(record.step);
  // A stuck-step record with no open signal spends nothing.
  if (record.step === flow.stuck.id && isSettlerRecord(record)) {
    return;
  }
  const red = redStep(flow.definition);
  const step =
    listed !== undefined
      ? flow.steps[listed]!
      : record.step === red?.id
        ? red
        : undefined;
  if (!step) return;
  const index = listed ?? 0;

  state.resolveRan = false;
  state.round = Math.max(state.round, record.round);
  state.calls = {
    ...state.calls,
    [record.step]: (state.calls[record.step] ?? 0) + 1,
  };
  state.commit = record.commit ?? state.commit;
  const kind = recordOutputKind(flow, record, { step });
  if (propose(flow, state, record, kind)) return;
  if (ending(state, record, kind)) return;
  restorePaused(flow, state, record);
  if (record.cause?.kind === "containment") {
    raiseAt(
      flow,
      state,
      { kind: "containment", evidence: record.cause.detail },
      index,
    );
    return;
  }
  if (stoppedByEmptyDiff(flow, state, record, turn)) return;
  if (listed !== undefined)
    routeDecision(flow, state, record, listed, turn.answeredReview);
  // A repair step outside the list: its gates follow, then the flow resumes.
  else if (kind.review) review(flow, state, record, 0, step, kind);
  else answer(flow, state, 0, turn.answeredReview);
}

/** The turn after a branch-sync conflict brings back the paused signal. */
function restorePaused(flow: Flow, state: FlowState, record: StepRecord) {
  const paused = state.paused;
  if (
    !paused ||
    record.step !==
      (repairStart(flow.definition).phase ?? flow.steps[0]?.id ?? "done")
  )
    return;
  state.signal = paused;
  state.paused = undefined;
  clearRepair(state);
}

type EmptyDiff =
  | { kind: "none" }
  | { kind: "reminder" }
  | { kind: "signal"; evidence: string };

/** What a productive turn that committed nothing means. */
function emptyDiff(
  flow: Flow,
  state: FlowState,
  record: StepRecord,
  turn: Pick<Turn, "priorTree" | "carried" | "cleanlinessFollowUp">,
): EmptyDiff {
  const kind = recordOutputKind(flow, record);
  if (
    turn.cleanlinessFollowUp ||
    recordedVerdictKind(flow, record) ||
    record.cause?.kind === "upscope" ||
    kind.upscope(record.outcome) !== undefined ||
    !committedNothing(flow.task, record, turn.priorTree, kind) ||
    turn.carried === true ||
    (state.changesPending && kind.replyCount(record.outcome) > 0)
  )
    return { kind: "none" };
  const name = `${record.step} r${record.round}`;
  if (turn.carried === false)
    return {
      kind: "signal",
      evidence: `${name} kept work is already on the head`,
    };
  if (
    state.gateFix &&
    record.tree !== undefined &&
    record.tree === state.checkedTree
  )
    return { kind: "none" };
  const left = state.emptyFix;
  const failing = state.failing ?? [];
  if (
    left &&
    left.tree === record.tree &&
    left.failing.length === failing.length &&
    left.failing.every((name, i) => name === failing[i]) &&
    (left.failure ?? "") === (state.failure ?? "")
  )
    return {
      kind: "signal",
      evidence: `${name} committed no changes${
        state.failure === undefined ? "" : ` after red checks: ${state.failure}`
      }`,
    };
  return { kind: "reminder" };
}

/** A first zero-edit repair gets one more turn; a repeat goes to the stuck step. */
function stoppedByEmptyDiff(
  flow: Flow,
  state: FlowState,
  record: StepRecord,
  turn: Turn,
): boolean {
  const empty = emptyDiff(flow, state, record, turn);
  if (empty.kind === "none") {
    clearEmptyFix(state);
    return false;
  }
  if (empty.kind === "signal") {
    clearEmptyFix(state);
    state.pending = null;
    raiseAt(
      flow,
      state,
      { kind: "empty-diff", evidence: empty.evidence },
      flow.index.get(record.step) ?? state.stepIndex,
    );
    return true;
  }
  state.emptyFix = {
    tree: record.tree,
    failing: state.failing ?? [],
    failure: state.failure,
  };
  state.pending = {
    nextIndex: (flow.index.get(record.step) ?? 0) + 1,
    mergeAfter: state.mergeRepair,
    emptyFix: { step: record.step, round: record.round },
  };
  toRepairStep(flow, state);
  return true;
}

/** Tracks tree changes under verdict and stuck-step turns. */
function trackVerdictTree(
  flow: Flow,
  state: FlowState,
  record: StepRecord,
  priorTree: string | undefined,
  answered: string | undefined,
) {
  if (isRecoverySealedCrash(record)) return;
  const settler = answered !== undefined && record.step === flow.stuck.id;
  const kind = recordOutputKind(flow, record);
  const verdictTurn = settler || kind.review || kind.adjudicates;
  const before = state.verdictEdit;
  state.verdictEdit = transitionVerdictEdit(
    before,
    record,
    priorTree,
    verdictTurn,
    answered,
    settler,
  );
  if (!verdictTurn && before && record.tree === before.priorTree)
    state.correction = { tree: before.priorTree, round: record.round };
  else if (state.verdictEdit !== undefined && state.verdictEdit !== before)
    state.correction = undefined;
  else if (
    state.correction &&
    ((record.tree !== undefined && record.tree !== state.correction.tree) ||
      record.round !== state.correction.round)
  )
    state.correction = undefined;
}

/** An unverified verdict edit never lands. */
export function raiseVerdictEdit(flow: Flow, state: FlowState) {
  if (!state.verdictEdit || state.signal || halted(state) || state.terminal)
    return;
  if (state.phase !== "merge" && state.phase !== "finish") return;
  raise(
    flow,
    state,
    {
      kind: "verdict-edit",
      evidence: verdictEditEvidence(state.verdictEdit),
    },
    { kind: state.phase === "finish" ? "finish" : "merge" },
  );
}
