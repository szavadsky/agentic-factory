/**
 * Admission for one proposed action: the drain and hold filters, the turn
 * budget and script slot, and the step/script/terminal split. Agent
 * semaphores are taken at the call, not at admission. Admission never parks
 * a task; holds only keep unstarted work out.
 */

import { errorMessage } from "../core/text.js";
import { makeCause } from "./cause.js";
import { CICD_REPAIR_TYPE } from "./cicd-repair-types.js";
import { runDevPipeline } from "./dev-cicd.js";
import { DEV_PIPELINE_RUNNING_KEY } from "./dev-cicd-types.js";
import { devLaneAllows } from "./dev-gating.js";
import {
  dispatchable,
  noteInfra,
  runTerminalAction,
  startAction,
} from "./dispatch-start.js";
import { iterationSpend, iterationStart } from "./dispatch-state.js";
import type {
  ActiveHolds,
  DispatchState,
  SteerPoll,
} from "./dispatch-types.js";
import { applyUrgentDrain } from "./dispatch-urgent.js";
import { withScriptSlot } from "./flow.js";
import { findStep, flowOf, stepTarget } from "./flow-context.js";
import {
  hasStopFile,
  iterationSubscriptionUse,
  launchBoundCause,
  stopFileCause,
} from "./launch-bounds.js";
import { hasOwnerOnlyFault } from "./owner-only-faults.js";
import { loadPriceTable } from "./openrouter.js";
import { aliasEffortLevels } from "./pricing.js";
import { REPAIR_LEASE_PRIORITY, taskLeasePriority } from "./next.js";
import { scriptAdmissionFailure } from "./turn-leases.js";
import {
  availableAgentTier,
  scriptLeaseNeeded,
  tryAcquireScriptSlot,
} from "./turn-slots.js";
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
    // nothing new starts, and the next consult sees the steer.
    applyUrgentDrain(state, polled.urgent);
    return;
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
  const subscriptionLimit = state.runtime.limits.iterationSubscriptionUse;
  if (subscriptionLimit !== undefined) {
    const subscriptionUse = iterationSubscriptionUse(
      records,
      state.iteration,
      state.runtime.configs.run.aliases,
    );
    if (subscriptionUse >= subscriptionLimit) {
      state.drain = makeCause(
        "budget",
        `iteration subscription-use limit ${subscriptionLimit} reached (used ${subscriptionUse})`,
      );
      return;
    }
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

/** A drain refuses unstarted work; tasks already started finish their flow. */
export function drainAllows(state: DispatchState, task: TaskFile): boolean {
  if (state.started.has(task.slug)) return true;
  return state.drain === undefined;
}

/** A hold or pending follow-up review keeps an unstarted task from starting; it never interrupts one. */
export function holdAllows(
  state: DispatchState,
  slug: string,
  hold: ActiveHolds,
): boolean {
  if (state.started.has(slug)) return true;
  return !hold.slugs.has(slug) && !hold.followUps?.has(slug);
}

/** From the moment a review is due until its files are applied, only CI/CD repairs and started tasks go on. */
export function reviewFenceAllows(
  state: Pick<DispatchState, "reviewDue" | "executionReview" | "started">,
  task: Pick<TaskFile, "slug" | "type">,
  taskState: Pick<TaskState, "started">,
): boolean {
  return (
    (state.reviewDue === undefined && state.executionReview === undefined) ||
    task.type === CICD_REPAIR_TYPE ||
    taskState.started === true ||
    state.started.has(task.slug)
  );
}

/** The turn budget counts running turns too, so admissions never overshoot. */
export function turnAllows(state: DispatchState, turnsUsed: number): boolean {
  const limit = state.runtime.limits.iterationTurns;
  return (
    state.drain !== undefined ||
    limit === undefined ||
    turnsUsed + agentCount(state) < limit
  );
}

export const LEASE_POLL_MS = 100;

export function leaseRefused(state: DispatchState): boolean {
  return state.leaseBlocked === true;
}

export function clearLeaseRefused(state: DispatchState): void {
  state.leaseBlocked = false;
}

export async function waitForLeaseCapacity(
  state: DispatchState,
): Promise<"continue" | undefined> {
  if (!leaseRefused(state) || state.cancelled || state.drain !== undefined) {
    return undefined;
  }
  await state.sleep(LEASE_POLL_MS);
  return "continue";
}

/** A started task turn is admitted when its turn budget and semaphores allow. */
async function admitStep(
  state: DispatchState,
  action: Action & { slug: string; kind: "step" },
  task: TaskFile,
  taskState: TaskState,
  hold: ActiveHolds,
  turnsUsed: number,
  records: StepRecord[],
): Promise<void> {
  if (hasStopFile(state.runtime)) return;
  if (!drainAllows(state, task)) return;
  if (!holdAllows(state, action.slug, hold)) return;
  if (!reviewFenceAllows(state, task, taskState)) return;
  if (!turnAllows(state, turnsUsed)) return;
  if (
    state.agentGate !== undefined &&
    (!state.agentGate.open || state.agentGate.pending !== undefined)
  )
    return;
  const target = stepTarget(
    state.runtime,
    task,
    taskState,
    action.step,
    records,
  );
  if (target.unavailable !== undefined) {
    noteInfra(state, action.slug, "unavailable", target.unavailable);
    return;
  }
  const step = findStep(flowOf(state.runtime, task), action.step);
  const priority = taskLeasePriority(
    taskState,
    state.runtime.configs.process.flows,
  );
  if (
    (await availableAgentTier(state.runtime, target, step.semaphores, {
      priority,
    })) === undefined
  ) {
    if (target.tiers.length > 0) state.leaseBlocked = true;
    return;
  }
  const scriptNeeded = scriptLeaseNeeded(state.runtime);
  const script = scriptNeeded
    ? await tryAcquireScriptSlot(state.runtime, { priority })
    : undefined;
  if (scriptNeeded && script === undefined) {
    state.leaseBlocked = true;
    return;
  }
  startAction(state, action, taskState, task, true, script);
}

/** Checks and merges run while draining once the task itself has started. */
async function admitScript(
  state: DispatchState,
  action: Action & { slug: string; kind: "checks" | "merge" },
  task: TaskFile,
  taskState: TaskState,
  hold: ActiveHolds,
): Promise<void> {
  if (taskState.turns === 0 && !drainAllows(state, task)) return;
  if (
    (hold.slugs.has(action.slug) || hold.followUps?.has(action.slug)) &&
    !state.started.has(action.slug) &&
    taskState.turns === 0
  )
    return;
  if (!reviewFenceAllows(state, task, taskState)) return;
  const priority = taskLeasePriority(
    taskState,
    state.runtime.configs.process.flows,
  );
  const scriptNeeded = scriptLeaseNeeded(state.runtime);
  const script = scriptNeeded
    ? await tryAcquireScriptSlot(state.runtime, {
        priority,
        reserveForProgress: action.kind === "checks",
      })
    : undefined;
  if (scriptNeeded && script === undefined) {
    state.leaseBlocked = true;
    return;
  }
  startAction(state, action, taskState, task, false, script);
}

/** Dispatches the kernel's `dev-pipeline` in the raising turn's worktree. */
async function admitDevPipeline(
  state: DispatchState,
  tasks: TaskFile[],
  snapshot: State,
  runningAtRead: ReadonlySet<string>,
): Promise<void> {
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
    !dispatchable(state, DEV_PIPELINE_RUNNING_KEY) ||
    state.cicdPipelineFailed !== undefined
  ) {
    return;
  }
  const scriptNeeded = scriptLeaseNeeded(state.runtime);
  const script = scriptNeeded
    ? await tryAcquireScriptSlot(state.runtime, {
        priority: REPAIR_LEASE_PRIORITY,
        signal: (state.opts.signals ?? state.runtime.signals)?.signal,
      })
    : undefined;
  if (scriptNeeded && script === undefined) {
    state.leaseBlocked = true;
    return;
  }
  const promise = withScriptSlot(
    state.runtime,
    { script, notify: () => state.slotWake?.notify() },
    () => runDevPipeline(state.runtime, state.iteration, concern, tasks),
    {
      priority: REPAIR_LEASE_PRIORITY,
      signal: (state.opts.signals ?? state.runtime.signals)?.signal,
    },
  )
    .then((res) => {
      state.infra.delete(DEV_PIPELINE_RUNNING_KEY);
      if (!res.ok) {
        state.cicdPipelineFailed = res.error ?? "dev-pipeline failed";
      }
    })
    .catch((err) => {
      const admission = scriptAdmissionFailure(err);
      if (admission?.cancelled) {
        state.cancelled = true;
        return;
      }
      if (admission?.infra) {
        noteInfra(
          state,
          DEV_PIPELINE_RUNNING_KEY,
          admission.infra.cause,
          admission.infra.details,
        );
        return;
      }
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
    await admitDevPipeline(state, tasks, snapshot, runningAtRead);
    return false;
  }
  if (runningAtRead.has(action.slug) || state.running.has(action.slug))
    return false;
  if (
    state.cancelled ||
    hasOwnerOnlyFault(state.runtime) ||
    !dispatchable(state, action.slug)
  )
    return false;
  // A signal or stop file raised while a turn was awaited must refuse the next start.
  if (state.drain === undefined && state.opts.signals?.shouldStop()) {
    state.drain = makeCause("boundary", "signal: drain requested");
  } else if (state.drain === undefined && hasStopFile(state.runtime)) {
    state.drain = stopFileCause(state.runtime);
  }
  const task = tasks.find((candidate) => candidate.slug === action.slug);
  if (!task) throw new Error(`action names unknown task "${action.slug}"`);
  // A gating CI/CD concern or a gating concern hold holds new author turns only.
  if (
    !devLaneAllows(
      task,
      action,
      snapshot,
      state.runtime.configs.process.flows,
      hold.gates,
    )
  )
    return false;
  const taskState = snapshot.tasks[action.slug]!;
  if (action.kind === "step") {
    await admitStep(state, action, task, taskState, hold, turnsUsed, records);
    return false;
  }
  if (action.kind === "checks" || action.kind === "merge") {
    await admitScript(state, action, task, taskState, hold);
    return false;
  }
  await runTerminalAction(state, action, taskState, task);
  return true;
}
