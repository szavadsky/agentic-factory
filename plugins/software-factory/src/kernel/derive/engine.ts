/**
 * The one task engine: `advance` folds a task's history, record by record,
 * into what the task does next. It knows steps only by their settings.
 */
import { dagUpstream, firstReadyStep } from "../dag.js";
import { flowRevisionOf } from "../flow-revision.js";
import type { TaskReduction } from "./types.js";
import { parseGateAdjudications } from "../gate-adjudication.js";
import { launchKindOf } from "../launch-kind.js";
import {
  isSettlerRecord,
  isStoppedTaskSettlerStep,
  stoppedTaskSettlerCallLimit,
  stoppedTaskSettlerStep,
} from "../pending-signal.js";
import {
  agentSteps,
  countLaunch,
  emptyLaunches,
  isAcceptanceStep,
  isValidateReviewStep,
  reviewRoundLimit,
} from "../review.js";
import type { FlowDefinition, StepRecord, TaskFile } from "../types.js";
import { isNonAuthoringVerdictStep } from "../verdict-edit.js";
import {
  gate,
  landing,
  resolved,
  scriptFailed,
  synced,
} from "./engine-gates.js";
import { endPhase, hold, raiseAt, halted } from "./engine-moves.js";
import { foldTurn, raiseVerdictEdit } from "./engine-turn.js";
import { recordOutputKind, recordedVerdictKind } from "./record-kind.js";
import type { Flow, FlowEvent, FlowState } from "./engine-types.js";

export function compileFlow(definition: FlowDefinition, task: TaskFile): Flow {
  const steps = agentSteps(definition);
  return {
    definition,
    task,
    steps,
    index: new Map(steps.map((step, i) => [step.id, i])),
    stuck: stoppedTaskSettlerStep(definition),
    revision: flowRevisionOf(definition),
  };
}

export function initialState(
  flow: Flow,
  terminal: TaskReduction["terminal"],
): FlowState {
  return {
    terminal,
    phase: flow.steps[0]?.id ?? "done",
    stepIndex: 0,
    round: 1,
    turns: 0,
    settlerCalls: 0,
    launches: {},
    calls: {},
    grants: {},
    pending: null,
    repairs: 0,
    mergeRepair: false,
    landingReds: 0,
    gateFix: false,
    gateLastCall: false,
    signal: null,
    changesPending: false,
    replyOnly: false,
    findings: false,
    resolveRan: false,
    resolving: false,
    syncRetry: false,
    creation: null,
    counted: false,
    seen: new Map(),
    gateRecords: [],
    completed: new Map(),
    judged: new Set(),
  };
}

/** The state after one more record. `previous` is left as it was. */
export function advance(
  flow: Flow,
  previous: FlowState,
  event: FlowEvent,
): FlowState {
  const state = { ...previous };
  const record = event.record;
  // An unfinished record decides nothing; its findings still count as evidence.
  if (record.endedAt) {
    apply(flow, state, event);
    raiseSpentBudget(flow, state);
    boundSettler(flow, state, record);
  }
  recordEvidence(flow, state, record);
  state.gatesDue = gatesDueForRecord(flow, state, record);
  return state;
}

function apply(flow: Flow, state: FlowState, event: FlowEvent) {
  const record = event.record;
  // A refused sync stays settled until an authoring turn has run.
  if (
    record.actor === "agent" &&
    !isNonAuthoringVerdictStep(
      flow.steps[flow.index.get(record.step) ?? -1],
      state.signal !== null && record.step === flow.stuck.id,
    )
  )
    state.syncRetry = false;
  // Any other tree a script produced moved without an agent turn.
  if (record.actor !== "agent" && record.ok && record.tree !== undefined)
    if (event.kind !== "base-advance") state.settledTree = record.tree;
  switch (event.kind) {
    case "commit":
      state.committedTree = record.tree ?? state.committedTree;
      return;
    case "base-advance":
      return baseAdvanced(state, record);
    case "sync":
      return synced(flow, state, record);
    case "gate":
      return gate(flow, state, record);
    case "landing":
      return landing(flow, state, record);
    case "resolved":
      return resolved(flow, state, record);
    case "cleanliness":
      if (
        record.ok === false &&
        !state.cleanlinessDone &&
        !state.terminal &&
        !halted(state) &&
        !state.signal
      ) {
        state.cleanlinessDone = true;
        state.cleanlinessRevision = true;
        state.pending = null;
        state.stepIndex = 0;
        state.phase = flow.steps[0]?.id ?? "done";
      }
      return;
    case "script":
      return scriptFailed(flow, state, record);
    case "turn":
      foldTurn(flow, state, record);
      return countedLaunch(flow, state, record);
    case "free":
      return;
  }
}

/** The kept worktree moved to the integration head without the agent. */
function baseAdvanced(state: FlowState, record: StepRecord) {
  state.countedTree = record.tree ?? state.countedTree;
  state.settledTree = record.tree ?? state.settledTree;
  // Only an advance before the first counted turn carries; the latest wins.
  if (
    !state.counted &&
    record.tree !== undefined &&
    record.headTree !== undefined
  )
    state.creation = { tree: record.tree, headTree: record.headTree };
}

/**
 * A validate review's `changes` goes to its adjudicator and a settler turn run
 * as a listed step spends the settler's calls: neither spends a change request.
 */
function countedLaunch(flow: Flow, state: FlowState, record: StepRecord) {
  const counts = { ...(state.launches[record.step] ?? emptyLaunches()) };
  state.launches = { ...state.launches, [record.step]: counts };
  if (
    (isValidateReviewStep(flow.steps, record.step) ||
      (isSettlerRecord(record) && flow.index.has(record.step))) &&
    (record.launchKind ?? launchKindOf(record)) === "change-request"
  )
    return;
  countLaunch(counts, record);
}

/** Whether a finished turn owes gates even when its next phase is not checks. */
function gatesDueForRecord(
  flow: Flow,
  state: FlowState,
  record: StepRecord,
): boolean {
  if (!record.endedAt || record.actor !== "agent") return false;
  if (isSettlerRecord(record)) return false;
  if (
    isStoppedTaskSettlerStep(record.step, flow.definition) &&
    !flow.index.has(record.step)
  )
    return false;
  const kind = recordOutputKind(flow, record);
  if (kind.review || kind.adjudicates) return false;
  const decision = kind.decide(record.outcome);
  if (decision?.kind === "end") return false;
  if (kind.qa && decision?.kind !== "pass") return false;
  if (kind.qa && record.tree !== undefined && record.tree === state.checkedTree)
    return false;
  if (flow.definition.dag === true) return true;
  const index = flow.index.get(record.step);
  if (index === undefined) {
    return (
      flow.definition.on?.red?.id === record.step ||
      flow.definition.on?.conflict?.id === record.step
    );
  }
  const next = flow.steps[index + 1];
  return !next || isAcceptanceStep(next);
}

/** Facts later records are judged against. */
function recordEvidence(flow: Flow, state: FlowState, record: StepRecord) {
  const kind = recordOutputKind(flow, record);
  const index = flow.index.get(record.step);
  if (record.actor === "agent" && record.endedAt && index !== undefined) {
    if (!kind.adjudicates)
      state.completed = new Map(state.completed).set(record.step, record.round);
    if (recordedVerdictKind(flow, record))
      state.judged = new Set(state.judged).add(record.round);
  }
  if (record.step === "checks" || record.step === "merge") {
    state.gateRecords = [...state.gateRecords, record];
    state.sinceLanding = undefined;
    if (record.step === "checks") state.sinceChecks = undefined;
    return;
  }
  if (
    !isSettlerRecord(record) &&
    !kind.review &&
    !kind.adjudicates &&
    !/review|adjudicat/.test(record.step)
  )
    return;
  const adjudications = parseGateAdjudications(record);
  if (adjudications.length === 0) return;
  state.sinceChecks = adjudications;
  state.sinceLanding = adjudications;
}

/** An acceptance step past its own call bound goes to the stuck step. */
function raiseSpentBudget(flow: Flow, state: FlowState) {
  if (state.terminal || halted(state) || state.signal) return;
  const index = flow.index.get(state.phase);
  if (index === undefined) return;
  const step = flow.steps[index]!;
  if (
    !isAcceptanceStep(step) ||
    isValidateReviewStep(flow.steps, step.id) ||
    state.verdict === "changes"
  )
    return;
  const limit = reviewRoundLimit(step) + (state.grants[step.id] ?? 0);
  if ((state.calls[step.id] ?? 0) < limit) return;
  raiseAt(
    flow,
    state,
    {
      kind: "change-requests-exhausted",
      evidence: `after verdict "${state.verdict ?? "none"}" (${limit} call${limit === 1 ? "" : "s"})`,
    },
    index,
  );
}

/** A stuck step out of calls cannot decide. */
function boundSettler(flow: Flow, state: FlowState, record: StepRecord) {
  if (!state.signal || state.terminal || halted(state)) return;
  const limit = stoppedTaskSettlerCallLimit(flow.definition);
  if (state.settlerCalls < limit) return;
  hold(
    state,
    record,
    `${state.signal.signal.evidence}; the settler spent its ${limit} calls`,
  );
}

/**
 * A DAG flow takes the next ready step wherever the linear rules would name a
 * step or its tail. A change round replays only the requester's upstream.
 */
function walkDag(flow: Flow, state: FlowState) {
  if (!flow.definition.dag) return;
  if (halted(state) || state.signal || state.ended) return;
  if (state.gateFix || state.cleanlinessRevision) return;
  const step = nextReadyStep(flow, state);
  const atEnd = state.phase === "merge" || state.phase === "finish";
  const walking =
    !state.changesPending &&
    !atEnd &&
    (state.phase === "checks" || flow.index.has(state.phase));
  if (step) {
    if ((state.changesPending || atEnd || walking) && state.phase !== step.id) {
      state.phase = step.id;
      state.stepIndex = flow.index.get(step.id)!;
    }
    return;
  }
  // The tail completed: keep an owed gate, or land what a verdict judged.
  if (!walking || state.pending) return;
  state.stepIndex = flow.steps.length;
  if (state.judged.has(state.round)) {
    state.phase = endPhase(flow);
    return;
  }
  state.pending = { nextIndex: flow.steps.length, mergeAfter: false };
  state.phase = "checks";
}

function nextReadyStep(flow: Flow, state: FlowState) {
  const completed = new Map(state.completed);
  const source = state.fixSource;
  if (source && source.round === state.round && flow.index.has(source.step)) {
    const upstream = dagUpstream(flow.definition, source.step);
    for (const [step, round] of completed)
      if (round < state.round && !upstream.has(step))
        completed.set(step, state.round);
  }
  return firstReadyStep(flow.definition, completed, state.round);
}

/** What the task does next: pending work first, the terminal fact over all. */
export function project(
  flow: Flow,
  advanced: FlowState,
  last: StepRecord | undefined,
): FlowState {
  const state = { ...advanced };
  walkDag(flow, state);
  raiseVerdictEdit(flow, state);
  raiseSpentBudget(flow, state);
  if (last) boundSettler(flow, state, last);
  if (state.hold !== undefined) state.phase = "held";
  else if (state.park) state.phase = "parked";
  else if (state.signal) state.phase = flow.stuck.id;
  else if (state.pending && !state.emptyFix) state.phase = "checks";
  const terminal = state.terminal;
  if (terminal) {
    state.phase = "done";
    state.gateFix = false;
    state.gateLastCall = false;
    state.gatesDue = false;
    state.cleanlinessRevision = false;
    state.park = undefined;
    state.hold = undefined;
    state.commit = terminal.commit ?? state.commit;
  }
  return state;
}

function activeReductionFlags(
  state: FlowState,
  terminal: FlowState["terminal"],
): Partial<TaskReduction> {
  if (terminal) return {};
  return {
    ...(state.emptyFix ? { emptyFixStreak: 1 } : {}),
    ...(state.gateFix ? { gateFix: true } : {}),
    ...(state.gateFix && state.gateLastCall ? { gateLastCall: true } : {}),
    ...(state.resolving ? { resolving: true } : {}),
    ...(state.syncRetry && !state.park ? { syncRetry: true } : {}),
    ...(state.mergeRepair ? { mergeRepair: true } : {}),
    ...(!state.park && state.signal
      ? { pendingSignal: state.signal.signal }
      : {}),
    ...(state.hold !== undefined ? { hold: state.hold } : {}),
    ...(state.finishCause !== undefined
      ? { finishCause: state.finishCause }
      : {}),
    ...(state.cleanlinessRevision ? { cleanlinessRevision: true } : {}),
  };
}

/** The kernel-facing shape of a projected state. */
export function reduction(state: FlowState, started: boolean): TaskReduction {
  const terminal = state.terminal;
  return {
    terminal,
    phase: state.phase,
    round: state.round,
    launches: { ...state.launches },
    turns: state.turns,
    started,
    verdict: state.verdict,
    settlerCalls: state.settlerCalls,
    commit: state.commit,
    park: state.park,
    parkEvidence: terminal ? terminal.parkEvidence : state.parkEvidence,
    verdictEdit: state.verdictEdit,
    ...(state.gatesDue === true ? { gatesDue: true } : {}),
    ...activeReductionFlags(state, terminal),
  };
}
