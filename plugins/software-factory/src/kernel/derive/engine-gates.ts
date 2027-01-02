/** Events the kernel produces itself: task checks, landing, branch sync, scripts. */
import {
  formatCause,
  isRecoverySealedCrash,
  isTimeoutOrCrashStop,
  makeCause,
} from "../cause.js";
import {
  failingChecksText,
  failingNames,
  mergeGateNames,
  parkedGateNames,
  redChecksText,
  sameFailingSet,
} from "./facts.js";
import { gateAdjudicationCoverage } from "../gate-adjudication.js";
import { attributedFailures, isInfraCheck } from "../gate-predicates.js";
import { outcomeHasAnswer } from "../output-kind.js";
import {
  isSettlerRecord,
  SYNC_REFUSED_EVIDENCE_PREFIX,
} from "../pending-signal.js";
import {
  checksFixLimit,
  isAcceptanceStep,
  isLastChecksFixCall,
} from "../review.js";
import type { CheckResult } from "../../core/checks/types.js";
import type { StepRecord } from "../types.js";
import {
  clearEmptyFix,
  clearRepair,
  goTo,
  hold,
  parkWith,
  passGate,
  raise,
  raiseAt,
  halted,
  toRepairStep,
} from "./engine-moves.js";
import type { Flow, FlowState, PendingGate } from "./engine-types.js";

/** A live-reported crash; the second on one step goes to the stuck step. */
export function crashed(flow: Flow, state: FlowState, record: StepRecord) {
  const { step, stop } = record;
  const count = state.crash?.step === step ? state.crash.count + 1 : 1;
  state.crash = { step, count };
  state.turns += 1;
  if (count < 2) return;
  const detail =
    stop?.kind === "infra"
      ? `${stop.cause}${stop.details ? `: ${stop.details}` : ""}`
      : "infra";
  if (step === flow.stuck.id && (state.signal || isSettlerRecord(record))) {
    hold(
      state,
      record,
      `${state.signal?.signal.evidence ?? detail}; the settler turn stopped twice`,
    );
    return;
  }
  raise(
    flow,
    state,
    { kind: "infra", evidence: `${step} reported ${detail} twice` },
    { kind: "retry-step", step },
  );
}

export function scriptFailed(flow: Flow, state: FlowState, record: StepRecord) {
  if (
    !isTimeoutOrCrashStop(record.stop) ||
    outcomeHasAnswer(record.outcome) ||
    isRecoverySealedCrash(record) ||
    !flow.index.has(record.step)
  )
    return;
  // The script's mirror of an agent crash already counted for this attempt.
  if (state.agentCrash === record.step) {
    state.agentCrash = undefined;
    return;
  }
  crashed(flow, state, record);
}

export function gate(flow: Flow, state: FlowState, record: StepRecord) {
  if (record.ok === true && record.tree !== undefined)
    state.checkedTree = record.tree;
  const pending = state.pending;
  if (!pending) return;
  // A crashed run is no verdict: the gate stays owed and reruns.
  if (
    record.ok !== true &&
    !outcomeHasAnswer(record.outcome) &&
    isTimeoutOrCrashStop(record.stop)
  ) {
    if (!isRecoverySealedCrash(record)) crashed(flow, state, record);
    return;
  }
  const red = attributedFailures(record.checks);
  if (record.ok !== false) passGate(flow, state, pending);
  else if (red.length > 0 && red.every(isInfraCheck)) return;
  else redGate(flow, state, red, pending);
  state.pending = null;
}

function redGate(
  flow: Flow,
  state: FlowState,
  red: readonly CheckResult[],
  pending: PendingGate,
) {
  const deferred = pending.emptyFix;
  if (
    deferred &&
    (state.failing === undefined || sameFailingSet(red, state.failing))
  ) {
    raiseAt(
      flow,
      state,
      {
        kind: "empty-diff",
        evidence: `${deferred.step} r${deferred.round} committed no changes${
          state.failure === undefined
            ? ""
            : ` after red checks: ${state.failure}`
        }`,
      },
      flow.index.get(deferred.step) ?? 0,
    );
    clearEmptyFix(state);
    return;
  }
  clearEmptyFix(state);
  const coverage =
    state.sinceChecks && gateAdjudicationCoverage(red, state.sinceChecks);
  if (coverage?.covered && !coverage.broken) {
    passGate(flow, state, pending);
    return;
  }
  if (
    pending.mergeAfter &&
    state.resolveRan &&
    state.resolvedRecord !== undefined &&
    red.length > 0
  ) {
    parkWith(
      state,
      state.resolvedRecord,
      makeCause("gates", red.map((check) => check.name).join(", ")),
    );
    return;
  }
  const firstRed =
    !coverage?.covered &&
    state.repairs === 0 &&
    !state.gateFix &&
    !red.every(
      (check) =>
        (check.details as { verdict?: unknown } | undefined)?.verdict === "red",
    );
  const limit = checksFixLimit(flow.definition);
  const firstEvidence = `task checks red on first run: ${parkedGateNames(flow.task, red)}`;
  if (firstRed && limit < 1) {
    raiseRedChecks(flow, state, red, pending, firstEvidence);
    return;
  }
  state.repairs += 1;
  if (state.repairs > limit) {
    const spent = state.repairs - 1;
    raiseRedChecks(
      flow,
      state,
      red,
      pending,
      `task checks red after ${spent} fix turn${spent === 1 ? "" : "s"}: ${parkedGateNames(flow.task, red)}`,
    );
    return;
  }
  if (firstRed) {
    // A red gate goes at once to the repair step; the old settler signal stays
    // restorable when a legacy history carries its record.
    state.skipped = {
      signal: { kind: "gates", evidence: firstEvidence },
      resume: { kind: "checks", pending },
      stepIndex: state.stepIndex,
    };
  }
  state.gateFix = true;
  state.gateLastCall = isLastChecksFixCall(flow.definition, state.repairs);
  state.failure = failingChecksText(red);
  state.failing = failingNames(red);
  state.mergeRepair = false;
  toRepairStep(flow, state);
}

function raiseRedChecks(
  flow: Flow,
  state: FlowState,
  red: readonly CheckResult[],
  pending: PendingGate,
  evidence: string,
) {
  raise(flow, state, { kind: "gates", evidence }, { kind: "checks", pending });
  state.gateFix = false;
  state.gateLastCall = false;
  state.failure = failingChecksText(red);
  state.failing = failingNames(red);
  state.mergeRepair = false;
}

export function landing(flow: Flow, state: FlowState, record: StepRecord) {
  // A sealed start is no outcome: the merge queue recovers the planned commit.
  if (record.stop?.kind === "infra") return;
  if (record.ok === true) {
    clearRepair(state);
    state.mergeRepair = false;
    state.pending = null;
    state.phase = "done";
    return;
  }
  if (record.ok !== false) return;
  const cause = record.cause;
  switch (cause?.kind) {
    case "gates":
      redLanding(flow, state, record, cause.detail);
      return;
    case "conflict":
      conflictedLanding(flow, state, cause.detail);
      return;
    case "infra":
      return;
    case "no-progress":
      raise(
        flow,
        state,
        {
          kind: "no-progress",
          evidence: `merge landed nothing: ${cause.detail}`,
        },
        { kind: "finish" },
      );
      return;
    default:
      raise(
        flow,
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

/** Red merged result: one repair turn, then the stuck step. */
function redLanding(
  flow: Flow,
  state: FlowState,
  record: StepRecord,
  detail: string,
) {
  const first = state.landingReds === 0;
  state.landingReds += 1;
  if (first && state.sinceLanding) {
    const coverage = gateAdjudicationCoverage(
      attributedFailures(record.checks),
      state.sinceLanding,
    );
    if (coverage.covered && !coverage.broken) {
      clearRepair(state);
      state.mergeRepair = false;
      state.changesPending = false;
      state.pending = null;
      state.phase = "merge";
      return;
    }
  }
  state.repairs += 1;
  clearEmptyFix(state);
  const names = [...mergeGateNames(record)].sort();
  state.failing = names.length > 0 ? names : undefined;
  state.changesPending = false;
  state.pending = null;
  if (first && state.repairs <= checksFixLimit(flow.definition)) {
    state.gateFix = true;
    state.gateLastCall = isLastChecksFixCall(flow.definition, state.repairs);
    state.mergeRepair = true;
    state.failure = redChecksText(record);
    toRepairStep(flow, state);
    return;
  }
  state.failure = redChecksText(record) ?? detail;
  raise(
    flow,
    state,
    {
      kind: "gates",
      evidence: `merge gates red after the gate fix: ${state.failure}`,
    },
    { kind: "merge" },
  );
  state.gateFix = false;
  state.gateLastCall = false;
  state.mergeRepair = false;
}

/** One conflict turn per merge attempt, then the stuck step. */
function conflictedLanding(flow: Flow, state: FlowState, detail: string) {
  const conflict = flow.definition.on?.conflict;
  if (state.resolveRan || !conflict) {
    const why = state.resolveRan
      ? "the merge conflicted again after its resolve turn"
      : "the merge conflicted and the flow has no resolve step";
    raise(
      flow,
      state,
      { kind: "conflict", evidence: `${why}: ${detail}` },
      { kind: "merge" },
    );
    return;
  }
  state.gateFix = false;
  state.gateLastCall = false;
  state.mergeRepair = false;
  state.changesPending = false;
  state.pending = null;
  state.resolving = true;
  state.phase = conflict.id;
}

/** The conflict handler finished: re-gate, or have outside edits reviewed. */
export function resolved(flow: Flow, state: FlowState, record: StepRecord) {
  state.resolveRan = true;
  state.resolvedRecord = record;
  state.resolving = false;
  state.commit = record.commit ?? state.commit;
  if (record.ok && record.tree !== undefined) state.settledTree = record.tree;
  const outside = record.outside ?? [];
  const judge = flow.steps.findIndex(isAcceptanceStep);
  if (outside.length === 0) {
    state.pending = { nextIndex: flow.steps.length, mergeAfter: true };
    state.phase = "checks";
  } else if (judge < 0) {
    parkWith(
      state,
      record,
      makeCause(
        "stuck",
        `resolve changed files outside the conflict set and the flow has no acceptance step: ${outside.join(", ")}`,
      ),
    );
  } else {
    state.round = Math.max(state.round, record.round + 1);
    goTo(flow, state, judge);
    state.pending = null;
  }
  clearRepair(state);
  state.mergeRepair = false;
  state.changesPending = false;
}

/** A conflict from the pre-turn sync gets one extra turn before anything else. */
export function synced(flow: Flow, state: FlowState, record: StepRecord) {
  const cause = record.cause;
  if (record.ok !== false || state.terminal || halted(state)) return;
  if (cause?.kind === "conflict") {
    const evidence = `${SYNC_REFUSED_EVIDENCE_PREFIX}${cause.detail}`;
    if (state.signal) {
      const { signal, resume } = state.signal;
      state.signal = {
        signal: { ...signal, evidence: `${signal.evidence}; ${evidence}` },
        resume,
      };
      return;
    }
    raise(
      flow,
      state,
      { kind: "conflict", evidence },
      state.phase === flow.stuck.id && !flow.index.has(state.phase)
        ? { kind: "past-step", index: state.stepIndex }
        : { kind: "retry-step", step: state.phase },
    );
    return;
  }
  if (cause?.kind !== "base-conflict") return;
  if (state.signal?.signal.kind === "conflict") state.signal = null;
  else if (state.signal && !state.paused) {
    state.paused = state.signal;
    state.signal = null;
  }
  state.gateFix = true;
  state.gateLastCall = false;
  clearEmptyFix(state);
  state.failure = cause.detail;
  state.failing = undefined;
  state.mergeRepair = false;
  state.changesPending = false;
  state.pending = null;
  toRepairStep(flow, state);
}
