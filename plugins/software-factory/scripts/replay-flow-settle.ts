/** The stuck step's answer to an open signal. */
import { makeCause } from "../src/kernel/cause.js";
import { gateAdjudicationDecision } from "../src/kernel/gate-adjudication.js";
import { taskOutputKindForStep } from "../src/kernel/output-kind.js";
import {
  isLastStoppedTaskSettlerCall,
  isSyncRefusedEvidence,
} from "../src/kernel/pending-signal.js";
import type { StepRecord } from "../src/kernel/types.js";
import {
  answer,
  clearEmptyFix,
  depart,
  hold,
  parkWith,
  passGate,
  startRound,
  toRepairStep,
} from "./replay-flow-moves.js";
import type { Flow, FlowState, Resume } from "./replay-flow-types.js";
import { ending } from "./replay-flow-verdict.js";

/** A fresh repair budget for the named red. */
function grantRepair(flow: Flow, state: FlowState, resume: Resume) {
  state.repairs = 1;
  clearEmptyFix(state);
  state.gateFix = true;
  state.gateLastCall = false;
  state.mergeRepair = resume.kind === "merge";
  state.changesPending = false;
  state.pending = null;
  toRepairStep(flow, state);
}

/** The stuck step passed the work: resume where the signal stopped it. */
function resumeFrom(flow: Flow, state: FlowState, resume: Resume) {
  switch (resume.kind) {
    case "checks":
      passGate(flow, state, resume.pending);
      return;
    case "retry-step":
      state.stepIndex = flow.index.get(resume.step) ?? state.stepIndex;
      state.phase = resume.step;
      // A retried checks crash keeps its gate owed; any other step drops it.
      if (resume.step !== "checks") state.pending = null;
      return;
    case "merge":
    case "finish":
      state.gateFix = false;
      state.gateLastCall = false;
      state.mergeRepair = false;
      state.changesPending = false;
      state.correction = undefined;
      state.pending = null;
      state.phase = resume.kind;
      return;
    case "past-step":
      state.correction = undefined;
      answer(flow, state, resume.index, true);
  }
}

/**
 * The stuck step answers the open signal. A decision it cannot make holds the
 * task for the operator.
 */
export function settle(flow: Flow, state: FlowState, record: StepRecord) {
  const raised = state.signal;
  const lastCall = isLastStoppedTaskSettlerCall(
    flow.definition,
    state.settlerCalls,
  );
  state.settlerCalls += 1;
  state.signal = null;
  if (!raised) return;
  const { signal, resume } = raised;
  state.round = Math.max(state.round, record.round);
  state.commit = record.commit ?? state.commit;
  const kind = taskOutputKindForStep(flow.stuck, undefined, {
    role: "settler",
  });
  if (ending(state, record, kind)) return;
  const decision = kind.decide(record.outcome);
  const breach = kind.hasAnswer(record.outcome)
    ? kind.signalEvidence(record.outcome, { lastCall })
    : "the settler settled no outcome";
  if (breach !== undefined || decision === undefined) {
    hold(
      state,
      record,
      `${signal.evidence}; ${breach ?? "the settler delivered no review verdict"}`,
    );
    return;
  }
  if (decision.kind === "changes" && decision.reject === true) {
    parkWith(
      state,
      record,
      makeCause(
        signal.kind,
        `${signal.evidence}; the settler rejected: ${record.outcome?.summary ?? "no summary"}`,
      ),
    );
    return;
  }
  if (isSyncRefusedEvidence(signal.evidence)) state.syncRetry = true;
  if (decision.kind === "pass") {
    approve(flow, state, record, signal.kind, resume);
  } else if (signal.kind === "gates") grantRepair(flow, state, resume);
  else grantRound(flow, state, record, resume);
}

/** An approval never clears a red gate its adjudications do not cover. */
function approve(
  flow: Flow,
  state: FlowState,
  record: StepRecord,
  signal: string,
  resume: Resume,
) {
  if (signal === "gates") {
    const judged = gateAdjudicationDecision(state.gateRecords, record);
    const covered = judged.coverage.covered && !judged.coverage.broken;
    if (judged.hasRed && !covered) {
      const answered = judged.adjudications.length > 0;
      // Today also lands a red approved with no adjudication at all.
      if (answered) return grantRepair(flow, state, resume);
      if (resume.kind === "checks") {
        depart(state, record, "CiCdFailureAdjudication");
        return grantRepair(flow, state, resume);
      }
    }
  }
  resumeFrom(flow, state, resume);
}

/** `changes` on a stuck step buys the stopped step one more call. */
function grantRound(
  flow: Flow,
  state: FlowState,
  record: StepRecord,
  resume: Resume,
) {
  const judge =
    resume.kind === "past-step" ? flow.steps[resume.index] : undefined;
  if (judge)
    state.grants = {
      ...state.grants,
      [judge.id]: (state.grants[judge.id] ?? 0) + 1,
    };
  state.verdict = "changes";
  startRound(flow, state, record, judge);
}
