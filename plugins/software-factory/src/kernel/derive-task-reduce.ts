/**
 * The reduction loop: one task's records in order, dispatched to the script
 * and agent rule modules, then the terminal fact and pending work folded into
 * the phase the caller acts on.
 */

import { settleDag } from "./derive-task-dag.js";
import { revisionStart, terminalFactFromRecords } from "./derive-task-facts.js";
import {
  applyChecks,
  applyScriptFailure,
  applySyncConflict,
} from "./derive-task-gates.js";
import { applyMerge } from "./derive-task-merge.js";
import {
  answersSignal,
  applySettlerBound,
  createReduceState,
  raiseVerdictEditIfLanding,
  recordLaunch,
  routeResolve,
} from "./derive-task-state.js";
import { applyAgentTurn } from "./derive-task-turn.js";
import { raiseBudgetSignal } from "./derive-task-verdict.js";
import type {
  ReduceContext,
  ReduceState,
  TaskReduction,
} from "./derive-types.js";
import { DEV_PIPELINE_STEP } from "./dev-cicd-types.js";
import { agentSteps } from "./review.js";
import { PLAN_CHECK_STEP } from "./steps.js";
import type {
  FlowDefinition,
  StepRecord,
  TaskFile,
  TaskPhase,
} from "./types.js";
import { isNonAuthoringVerdictStep } from "./verdict-edit.js";

/** Script records that never move the phase or count a turn. */
const FREE_STEPS = new Set([
  "merge-checks",
  "debt",
  "setup",
  "pm-validate",
  "pm-item-decision",
  DEV_PIPELINE_STEP,
]);

/** Non-agent ok records carrying a tree move the settled tree without an agent turn. */
function advanceVerdictTree(state: ReduceState, rec: StepRecord): void {
  if (rec.actor !== "agent" && rec.ok && rec.tree !== undefined) {
    state.verdictTree = rec.tree;
  }
}

/** A refused sync stays settled until an authoring turn has run to clear it. */
function clearSyncRetryOnAuthoringTurn(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
): void {
  if (rec.actor !== "agent") return;
  const index = context.flowIndex.get(rec.step);
  const step = index === undefined ? undefined : context.steps[index];
  if (!isNonAuthoringVerdictStep(step, answersSignal(state, rec)))
    state.syncRetry = false;
}

/** One record's rule: commit/base-advance facts, script phases, or an agent turn. */
function applyRecord(
  context: ReduceContext,
  state: ReduceState,
  rec: StepRecord,
): void {
  if (rec.step === PLAN_CHECK_STEP) return;
  clearSyncRetryOnAuthoringTurn(context, state, rec);
  if (rec.step === "commit") {
    state.lastTree = rec.tree ?? state.lastTree;
    // Mechanical commits (settle merges, sync commits) move the tree without
    // an agent turn, so the next turn baselines against the committed tree,
    // not the last counted turn's.
    advanceVerdictTree(state, rec);
    return;
  }
  if (rec.step === "base-advance") {
    // A kept worktree advanced to the integration head without the agent
    // (creation merge, revision first turn, or reused-worktree sync): the next
    // turn's empty-diff baseline is the post-advance tree, not the last counted
    // turn's. Free: not a turn.
    state.countedTree = rec.tree ?? state.countedTree;
    state.verdictTree = rec.tree ?? state.verdictTree;
    // Only an advance before the first counted turn carries. A repeated first
    // turn (an infra stop) records again: the latest advance wins, since the
    // head may have moved.
    if (
      !state.seenCountedTurn &&
      rec.tree !== undefined &&
      rec.headTree !== undefined
    ) {
      state.creationAdvance = { tree: rec.tree, headTree: rec.headTree };
    }
    return;
  }
  // Kernel script transitions (settle merges landing on checks records,
  // syncs, resolves) move the tree without an agent turn; the next verdict
  // turn must baseline against the last settled tree, or it inherits a false
  // delta from the kernel's own merge.
  advanceVerdictTree(state, rec);
  if (rec.step === "sync") {
    applySyncConflict(context, state, rec);
    return;
  }
  if (rec.step === "checks") {
    applyChecks(context, state, rec);
    return;
  }
  if (FREE_STEPS.has(rec.step)) return;
  if (rec.step === "merge") {
    applyMerge(context, state, rec);
    return;
  }
  if (
    rec.actor === "script" &&
    context.flow.on?.conflict !== undefined &&
    rec.step === context.flow.on.conflict.id
  ) {
    // A clean head merge needed no turn but still settles the conflict.
    routeResolve(context, state, rec);
    return;
  }
  if (rec.actor === "script") {
    applyScriptFailure(context, state, rec);
    return;
  }
  if (rec.actor === "agent") {
    applyAgentTurn(context, state, rec);
    recordLaunch(state, rec, context);
  }
}

/**
 * The phase pending work names, the park last: a park never rides a signal.
 * A zero-edit gate fix keeps its pending checks for a stray run to settle,
 * but the phase stays on the reminder's fix turn so no second run dispatches.
 */
function settlePhase(state: ReduceState): TaskPhase {
  if (state.park) return "parked";
  if (state.pendingSignal) return state.stuckStepId;
  if (state.pendingChecks && state.emptyFixStreak === 0) return "checks";
  return state.phase;
}

/** Folds pending work and the terminal fact into the reduction's final shape. */
function finishReduction(
  state: ReduceState,
  terminal: TaskReduction["terminal"],
  started: boolean,
): TaskReduction {
  state.phase = settlePhase(state);
  if (terminal) {
    state.phase = "done";
    state.gateFix = false;
    state.gateLastCall = false;
    state.park = undefined;
    state.commit = terminal.commit ?? state.commit;
  }
  return {
    terminal,
    phase: state.phase,
    round: state.round,
    launches: state.launches,
    turns: state.turns,
    started,
    verdict: state.verdict,
    settlerCalls: state.settlerCalls,
    commit: state.commit,
    park: terminal ? undefined : state.park,
    parkEvidence: terminal ? terminal.parkEvidence : state.parkEvidence,
    emptyFixStreak: terminal ? undefined : state.emptyFixStreak || undefined,
    gateFix: terminal ? undefined : state.gateFix || undefined,
    gateLastCall: terminal
      ? undefined
      : (state.gateFix && state.gateLastCall) || undefined,
    verdictEdit: state.verdictEdit,
    resolving: terminal ? undefined : state.resolving || undefined,
    syncRetry:
      terminal || state.park ? undefined : state.syncRetry || undefined,
    pendingSignal:
      terminal || state.park ? undefined : (state.pendingSignal ?? undefined),
  };
}

/**
 * One task's phase machine. It reads records, never config side effects: the
 * configured flow supplies the step order, `checks` gates the last productive
 * step before a review, and a merged-result gate failure adds one fix turn
 * without consuming a review round.
 */
export function reduceTask(
  task: TaskFile,
  records: StepRecord[],
  flow: FlowDefinition,
): TaskReduction {
  const steps = agentSteps(flow);
  const owned = records.slice(revisionStart(task.revision, records));
  const context: ReduceContext = {
    task,
    flow,
    steps,
    flowIndex: new Map(steps.map((step, i) => [step.id, i])),
    firstStep: steps[0]?.id ?? "done",
    owned,
  };
  // A revision bump keeps the branch and its work, so started reads the slug's whole history.
  const started = records.some(
    (rec) => rec.actor === "agent" && rec.step !== PLAN_CHECK_STEP,
  );
  const terminal = terminalFactFromRecords(owned, task.slug, task.kind);
  const state = createReduceState(context, terminal);

  for (const rec of owned) {
    if (!rec.endedAt) continue;
    applyRecord(context, state, rec);
    // A record that settles the flow on an acceptance step past its own call
    // bound raises the signal before the next dispatch, never a kernel park.
    raiseBudgetSignal(context, state);
    applySettlerBound(context, state, rec);
  }
  settleDag(context, state, owned);
  raiseVerdictEditIfLanding(state);
  raiseBudgetSignal(context, state);
  const lastEnded = [...owned].reverse().find((rec) => rec.endedAt);
  if (lastEnded) applySettlerBound(context, state, lastEnded);
  return finishReduction(state, terminal, started);
}
