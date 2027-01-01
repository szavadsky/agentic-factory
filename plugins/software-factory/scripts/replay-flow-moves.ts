/** The few ways a task moves. Every rule is written in terms of these. */
import { makeCause } from "../src/kernel/cause.js";
import { phaseAfter } from "../src/kernel/derive-task-facts.js";
import { changeTargetStep, repairStart } from "../src/kernel/flow-steps.js";
import { outcomeDecisionLabel } from "../src/kernel/output-kind.js";
import {
  emptyLaunches,
  isAcceptanceStep,
  isLastReviewCall,
} from "../src/kernel/review.js";
import type {
  Cause,
  FlowStep,
  PendingSignal,
  StepRecord,
} from "../src/kernel/types.js";
import type {
  Departure,
  Flow,
  FlowState,
  PendingGate,
  Resume,
} from "./replay-flow-types.js";

export function depart(
  state: FlowState,
  record: StepRecord,
  intent: Departure["intent"],
) {
  state.departures = [...state.departures, { seq: record.seq, intent }];
}

export const halted = (state: FlowState) =>
  state.park !== undefined || state.hold !== undefined;

export function goTo(flow: Flow, state: FlowState, index: number) {
  state.stepIndex = index;
  state.phase = phaseAfter(flow.definition, index, flow.task.kind);
}

export function endPhase(flow: Flow) {
  return phaseAfter(flow.definition, flow.steps.length, flow.task.kind);
}

export function parkWith(state: FlowState, record: StepRecord, cause: Cause) {
  state.park = cause;
  state.phase = "parked";
  const verdict =
    outcomeDecisionLabel(record.outcome) ??
    (record.stop?.kind === "refusal" ? "refused" : undefined);
  const commit = record.commit ?? state.commit;
  state.parkEvidence = {
    step: record.step,
    seq: record.seq,
    ...(verdict !== undefined ? { verdict } : {}),
    ...(commit !== undefined ? { commit } : {}),
  };
}

/** The stuck step could not decide: hold for the operator, never park. */
export function hold(state: FlowState, record: StepRecord, message: string) {
  state.hold = message;
  state.phase = "held";
  state.signal = null;
  depart(state, record, "OneFlowEngine");
}

export function raise(
  flow: Flow,
  state: FlowState,
  signal: PendingSignal,
  resume: Resume,
) {
  state.signal = { signal, resume };
  state.phase = flow.stuck.id;
}

/** A mechanical breach the stuck step answers, resuming after `index`. */
export function raiseAt(
  flow: Flow,
  state: FlowState,
  signal: PendingSignal,
  index: number,
) {
  raise(flow, state, signal, { kind: "past-step", index });
}

export function clearEmptyFix(state: FlowState) {
  state.emptyFix = undefined;
}

export function clearRepair(state: FlowState) {
  state.gateFix = false;
  state.gateLastCall = false;
  clearEmptyFix(state);
}

/** Send the flow to its configured red-gate repair step. */
export function toRepairStep(flow: Flow, state: FlowState) {
  const start = repairStart(flow.definition);
  state.stepIndex = start.index;
  state.phase = start.phase ?? flow.steps[0]?.id ?? "done";
}

export function passGate(flow: Flow, state: FlowState, gate: PendingGate) {
  clearRepair(state);
  state.stepIndex = gate.nextIndex;
  state.phase = phaseAfter(
    flow.definition,
    gate.mergeAfter ? flow.steps.length : gate.nextIndex,
    flow.task.kind,
  );
}

/** A productive turn: gate the work before acceptance, else take the next step. */
export function answer(
  flow: Flow,
  state: FlowState,
  index: number,
  answeredReview: boolean,
) {
  state.replyOnly = answeredReview;
  state.changesPending = false;
  state.stepIndex = index + 1;
  const next = flow.steps[state.stepIndex];
  if (!next || isAcceptanceStep(next)) {
    state.pending = {
      nextIndex: state.stepIndex,
      mergeAfter: state.mergeRepair,
    };
    state.phase = "checks";
    return;
  }
  state.pending = null;
  state.phase = next.id;
}

/** Leave a judged step behind with nothing owed. */
export function advancePast(flow: Flow, state: FlowState, index: number) {
  clearRepair(state);
  state.mergeRepair = false;
  state.changesPending = false;
  state.correction = undefined;
  state.pending = null;
  goTo(flow, state, index + 1);
}

/** Start the next change round at the configured target of `judge`. */
export function startRound(
  flow: Flow,
  state: FlowState,
  record: StepRecord,
  judge?: FlowStep,
) {
  state.findings = false;
  state.round = record.round + 1;
  const target = changeTargetStep(flow.definition, judge);
  state.stepIndex = Math.max((target && flow.index.get(target.id)) ?? 0, 0);
  clearRepair(state);
  state.mergeRepair = false;
  state.correction = undefined;
  state.phase = flow.steps[state.stepIndex]?.id ?? flow.steps[0]?.id ?? "done";
  state.changesPending = true;
  state.pending = null;
  // A turn outside the step list replays the whole flow: no single fix source.
  state.fixSource = flow.index.has(record.step)
    ? { round: state.round, step: record.step }
    : undefined;
}

export function spendChange(state: FlowState, step: string) {
  const counts = state.launches[step] ?? emptyLaunches();
  state.launches = {
    ...state.launches,
    [step]: { ...counts, changeRequests: counts.changeRequests + 1 },
  };
}

/** A reject parks at the step's last call and is a change request before it. */
export function reject(
  flow: Flow,
  state: FlowState,
  record: StepRecord,
  step: FlowStep | undefined,
) {
  if (
    step === undefined ||
    isLastReviewCall(step, state.launches[step.id]?.changeRequests ?? 0)
  ) {
    parkWith(
      state,
      record,
      makeCause(
        "change-requests-exhausted",
        record.outcome?.summary ?? "no summary",
      ),
    );
    return;
  }
  state.verdict = "changes";
  startRound(flow, state, record, step);
}
