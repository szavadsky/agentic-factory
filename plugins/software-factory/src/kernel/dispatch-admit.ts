/**
 * Admission for one proposed action: the drain and hold filters, the turn and
 * semaphore limits, the target's quota pools, and the step/script/terminal
 * split. Admission never parks a task; holds only keep unstarted work out.
 */

import { errorMessage } from "../core/text.js";
import { CICD_REPAIR_TYPE } from "./cicd-repair-types.js";
import { makeCause } from "./cause.js";
import { runDevPipeline } from "./dev-cicd.js";
import { DEV_PIPELINE_RUNNING_KEY } from "./dev-cicd-types.js";
import {
  dispatchable,
  noteInfra,
  runTerminalAction,
  startAction,
} from "./dispatch-start.js";
import { iterationSpend, iterationStart } from "./dispatch-state.js";
import { aliasEffortLevels } from "./pricing.js";
import type {
  ActiveHolds,
  DispatchState,
  SteerPoll,
  TurnHold,
} from "./dispatch-types.js";
import { applyUrgentDrain } from "./dispatch-urgent.js";
import {
  findStep,
  flowOf,
  type ResolvedTier,
  stepTarget,
  type TurnTarget,
  tierIdentity,
} from "./flow-context.js";
import {
  hasStopFile,
  launchBoundCause,
  stopFileCause,
} from "./launch-bounds.js";
import { loadPriceTable } from "./openrouter.js";
import { admittedTurnSemaphoreNames, semaphoresFor } from "./semaphores.js";
import type {
  Action,
  State,
  StepRecord,
  TaskFile,
  TaskState,
} from "./types.js";

/** Sets the iteration's drain cause on the first limit, stop file, urgent steer or goal hold. */
export async function updateDrain(
  state: DispatchState,
  polled: SteerPoll,
  records: StepRecord[],
  turnsUsed: number,
): Promise<void> {
  if (state.cancelled || state.drain) return;
  if (polled.urgent !== undefined) {
    // An urgent steer ends the iteration early: started work runs to the end,
    // nothing new starts, and the next consult sees the steer. An epic's
    // steer drains that epic alone and the goal-wide checks below still apply.
    applyUrgentDrain(state, polled.urgent);
    if (state.drain !== undefined) return;
  }
  if (polled.hold.goal !== undefined) {
    // A goal hold is a drain with a name: started tasks run their flow to the
    // end, nothing new starts, and the architect sees the remainder.
    state.drain = makeCause("steer", `${polled.hold.goal} goal hold`);
    return;
  }
  if (hasStopFile(state.runtime)) {
    state.drain = stopFileCause(state.runtime);
    return;
  }
  if (
    state.runtime.limits.iterationTurns !== undefined &&
    turnsUsed >= state.runtime.limits.iterationTurns
  ) {
    state.drain = makeCause(
      "boundary",
      `iteration turn limit ${state.runtime.limits.iterationTurns} reached`,
    );
    return;
  }
  const needPrices =
    state.runtime.limits.usd !== undefined || state.usdLimit !== undefined;
  const prices = needPrices
    ? await loadPriceTable(state.runtime.priceSource)
    : undefined;
  const launchBound = await launchBoundCause({
    runtime: state.runtime,
    records,
    launchStartedAt: state.launchStartedAt,
    launchSeqAfter: state.launchSeqAfter,
    prices,
  });
  if (launchBound) {
    state.drain = launchBound;
    return;
  }
  // iterationStart falls back to Date.now() with no records yet, so reading it
  // after the outer Date.now() could yield a negative elapsed: read the start first.
  const iterationStartMs = iterationStart(records, state.iteration);
  const elapsedMs = Date.now() - iterationStartMs;
  const iterationWallMs = state.runtime.limits.iterationWallMs;
  if (iterationWallMs !== undefined && elapsedMs >= iterationWallMs) {
    state.drain = makeCause(
      "boundary",
      `iteration wall limit ${iterationWallMs}ms reached`,
    );
    return;
  }
  if (state.usdLimit !== undefined && prices !== undefined) {
    const spent = iterationSpend(
      records,
      state.iteration,
      prices,
      state.runtime.configs.run.priceIds,
      aliasEffortLevels(state.runtime.configs.run),
    );
    if (spent >= state.usdLimit) {
      state.drain = makeCause(
        "budget",
        `iteration USD limit $${state.usdLimit.toFixed(4)} reached (spent $${spent.toFixed(4)})`,
      );
    }
  }
}

function agentCount(state: DispatchState): number {
  return [...state.running.values()].filter((r) => r.agent).length;
}

/**
 * A drain refuses unstarted work; tasks already started finish their flow. The
 * goal drain refuses every task, an epic drain only its epic's unstarted
 * tasks, and a goal-level task answers only to the goal drain.
 */
export function drainAllows(state: DispatchState, task: TaskFile): boolean {
  if (state.started.has(task.slug)) return true;
  if (state.drain !== undefined) return false;
  return task.epic === undefined || !state.epicDrains.has(task.epic);
}

/** A hold keeps an unstarted task from starting; it never interrupts one. */
function holdAllows(
  state: DispatchState,
  slug: string,
  hold: ActiveHolds,
): boolean {
  return !hold.slugs.has(slug) || state.started.has(slug);
}

/** The turn budget counts running turns too, so admissions never overshoot. */
function turnAllows(state: DispatchState, turnsUsed: number): boolean {
  const limit = state.runtime.limits.iterationTurns;
  return (
    state.drain !== undefined ||
    limit === undefined ||
    turnsUsed + agentCount(state) < limit
  );
}

/** One tier's reservation: its identity and the held turn semaphores. */
interface ReservedTier {
  tier: ResolvedTier;
  hold: TurnHold;
}

/**
 * Takes the tier's early semaphores, then its configured overall semaphore.
 * Both sets must fit: a contended tier releases the early set and admission
 * tries the next tier instead of waiting on a fallback that could run now.
 */
function reserveTurn(
  state: DispatchState,
  stepSemaphores: readonly string[] | undefined,
  tier: ResolvedTier,
): TurnHold | undefined {
  const semaphores = semaphoresFor(state.runtime.configs);
  const overall = state.runtime.configs.run?.limits?.overallSemaphore;
  const names = admittedTurnSemaphoreNames(
    state.runtime.configs,
    stepSemaphores,
    tier,
  ).filter((name) => name !== overall);
  const early = semaphores.tryAcquire(names);
  if (early === undefined) return undefined;
  if (overall === undefined) return { early };
  const late = semaphores.tryAcquire([overall]);
  if (late === undefined) {
    early();
    return undefined;
  }
  return { early, late };
}

/**
 * The target's tiers in configured order, first one whose semaphores are all
 * free. A contended tier falls back to the next tier in the chain instead of
 * waiting; every tier blocked still waits. The chosen tier's identity and its
 * held semaphore holds ride the action so the step starts on the same leg
 * admission judged, even if the chain is re-resolved.
 */
function admitTarget(
  state: DispatchState,
  slug: string,
  target: TurnTarget,
  semaphores: readonly string[] | undefined,
): ReservedTier | undefined {
  if (target.unavailable !== undefined) {
    noteInfra(state, slug, "unavailable", target.unavailable);
    return undefined;
  }
  for (const tier of target.tiers) {
    const hold = reserveTurn(state, semaphores, tier);
    if (hold === undefined) continue;
    return { tier, hold };
  }
  return undefined;
}

/** A started task turn is admitted when its turn budget and semaphores allow. */
function admitStep(
  state: DispatchState,
  action: Action & { slug: string; kind: "step" },
  task: TaskFile,
  taskState: TaskState,
  hold: ActiveHolds,
  turnsUsed: number,
  records: StepRecord[],
): void {
  if (hasStopFile(state.runtime)) return;
  if (!drainAllows(state, task)) return;
  if (!holdAllows(state, action.slug, hold)) return;
  if (!turnAllows(state, turnsUsed)) return;
  // Admission reserves the semaphores of the first free tier and starts on it.
  const target = stepTarget(
    state.runtime,
    task,
    taskState,
    action.step,
    records,
  );
  const step = findStep(flowOf(state.runtime, task), action.step);
  const admitted = admitTarget(state, action.slug, target, step.semaphores);
  if (admitted === undefined) return;
  startAction(
    state,
    {
      ...action,
      tier: tierIdentity(admitted.tier),
      semaphoresHeld: true,
    },
    taskState,
    task,
    true,
    admitted.hold,
  );
}

/** Checks and merges run while draining once the task itself has started. */
function admitScript(
  state: DispatchState,
  action: Action & { slug: string; kind: "checks" | "merge" },
  task: TaskFile,
  taskState: TaskState,
  hold: ActiveHolds,
): void {
  if (taskState.turns === 0 && !drainAllows(state, task)) return;
  if (
    hold.slugs.has(action.slug) &&
    !state.started.has(action.slug) &&
    taskState.turns === 0
  )
    return;
  startAction(state, action, taskState, task, false);
}

/** Dispatches the kernel's `dev-pipeline` in the raising turn's worktree. */
function admitDevPipeline(
  state: DispatchState,
  tasks: TaskFile[],
  snapshot: State,
  runningAtRead: ReadonlySet<string>,
): void {
  const concern = snapshot.cicdConcern;
  if (!concern || concern.pipelineSeq !== undefined) return;
  if (
    runningAtRead.has(DEV_PIPELINE_RUNNING_KEY) ||
    state.running.has(DEV_PIPELINE_RUNNING_KEY)
  ) {
    return;
  }
  if (
    state.cancelled ||
    hasStopFile(state.runtime) ||
    state.opts.signals?.shouldStop() ||
    state.cicdPipelineFailed !== undefined
  ) {
    return;
  }
  const promise = runDevPipeline(state.runtime, state.iteration, concern, tasks)
    .then((res) => {
      if (!res.ok) {
        state.cicdPipelineFailed = res.error ?? "dev-pipeline failed";
      }
    })
    .catch((err) => {
      const msg = errorMessage(err);
      state.cicdPipelineFailed = `dev-pipeline crashed: ${msg}`;
    })
    .finally(() => {
      state.running.delete(DEV_PIPELINE_RUNNING_KEY);
    });
  state.running.set(DEV_PIPELINE_RUNNING_KEY, { promise, agent: false });
}

/**
 * Admits one candidate. A slug already running (now or at the read snapshot) is
 * skipped; a cancelled dispatch or a frozen fault admits nothing new. A park
 * or finish is a terminal script step and runs even while draining; it settles
 * inline, so the result says whether one ran and the caller's read is stale.
 */
export async function admitAction(
  state: DispatchState,
  action: Action & { slug: string },
  tasks: TaskFile[],
  snapshot: State,
  hold: ActiveHolds,
  turnsUsed: number,
  records: StepRecord[],
  runningAtRead: ReadonlySet<string>,
): Promise<boolean> {
  if (action.kind === "dev-pipeline") {
    admitDevPipeline(state, tasks, snapshot, runningAtRead);
    return false;
  }
  if (runningAtRead.has(action.slug) || state.running.has(action.slug))
    return false;
  if (state.cancelled || !dispatchable(state, action.slug)) return false;
  // A signal or stop file raised while a turn was awaited must refuse the next start.
  if (state.drain === undefined && state.opts.signals?.shouldStop()) {
    state.drain = makeCause("boundary", "signal: drain requested");
  } else if (state.drain === undefined && hasStopFile(state.runtime)) {
    state.drain = stopFileCause(state.runtime);
  }
  const task = tasks.find((candidate) => candidate.slug === action.slug);
  if (!task) throw new Error(`action names unknown task "${action.slug}"`);
  if (
    snapshot.cicdConcern &&
    (snapshot.cicdConcern.blocking !== false ||
      snapshot.cicdConcern.pipelineSeq === undefined) &&
    task.type !== CICD_REPAIR_TYPE &&
    task.kind !== "spike"
  )
    return false;
  const taskState = snapshot.tasks[action.slug]!;
  if (action.kind === "step") {
    admitStep(state, action, task, taskState, hold, turnsUsed, records);
    return false;
  }
  if (action.kind === "checks" || action.kind === "merge") {
    admitScript(state, action, task, taskState, hold);
    return false;
  }
  await runTerminalAction(state, action, taskState, task);
  return true;
}
