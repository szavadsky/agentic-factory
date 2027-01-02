/**
 * Wave-end result shaping: the promote stop, the drained and held-boundary
 * results, and the refreshed boundary view those results read.
 */
import {
  activeEpics,
  pendingCall,
  pendingCallCause,
} from "./architect-call.js";
import { formatCause, makeCause } from "./cause.js";
import { unresolvedConcernIds } from "./concern-unresolved.js";
import { openConcernIds } from "./context-pack/misc.js";
import { deriveForRuntime } from "./runtime-derive.js";
import { gatingCicdConcerns } from "./dev-gating.js";
import {
  activeHolds,
  devGateCause,
  heldBoundaryCause,
} from "./dispatch-holds.js";
import { waveResult } from "./dispatch-infra-wait.js";
import { planCheckCause } from "./dispatch-state.js";
import type {
  ActiveHolds,
  DispatchResult,
  DispatchState,
} from "./dispatch-types.js";
import { executeTaskAction } from "./flow.js";
import { scanInbox } from "./mailbox.js";
import type { Cause, State, StepRecord } from "./types.js";
import { headSha } from "./worktree.js";

/** Ready promote tasks, in slug order: their readiness stops the wave for the operator. */
export function promoteTasks(snapshot: State): string[] {
  return Object.entries(snapshot.tasks)
    .filter(([, task]) => task.status === "ready" && task.promote === true)
    .map(([slug]) => slug)
    .sort();
}

/**
 * A ready promote task drains the wave: no unstarted task begins, started turns
 * finish their flow, and the wave end stops the launch for the operator.
 */
export function drainForPromote(state: DispatchState, snapshot: State): void {
  if (state.drain !== undefined || state.cancelled) return;
  const slugs = promoteTasks(snapshot);
  if (slugs.length === 0) return;
  state.drain = makeCause(
    "boundary",
    `promote task ${slugs.join(", ")} is ready: operator promotion pending`,
  );
}

/**
 * Ends the wave at the operator barrier: each promote task is recorded finished
 * — the stop is its product — and the cause names the goal build to promote.
 */
export async function promoteResult(
  state: DispatchState,
  snapshot: State,
  slugs: readonly string[],
  turns: number,
): Promise<DispatchResult> {
  const tasks = await state.runtime.store.listTasks();
  for (const slug of slugs) {
    const task = tasks.find((candidate) => candidate.slug === slug);
    if (!task) throw new Error(`promote task "${slug}" has no task file`);
    await executeTaskAction(
      state.runtime,
      task,
      { kind: "finish", slug },
      state.iteration,
      snapshot.tasks[slug]!,
    );
  }
  const rev = (await headSha(state.runtime.paths.goalCheckout)).slice(0, 12);
  return waveResult(state, "promote", turns, {
    cause: makeCause(
      "boundary",
      `promote task ${slugs.join(", ")}: goal build ${rev} awaits promotion; promote it, then relaunch`,
    ),
  });
}

/** A drained iteration ends normally; the plan-check findings travel as its cause. */
export function drainedResult(
  state: DispatchState,
  turns: number,
): DispatchResult {
  const checked = planCheckCause(state);
  const drain = state.drain ?? makeCause("boundary", "drain requested");
  const merged = checked && formatCause(checked) !== formatCause(drain);
  return waveResult(state, "drained", turns, {
    cause: merged
      ? makeCause(
          drain.kind === "budget" ? "budget" : "boundary",
          `${formatCause(drain)}; ${formatCause(checked)}`,
        )
      : drain,
  });
}

/** The boundary stop names remaining holds and plan-check findings. */
function holdBoundaryResult(
  state: DispatchState,
  hold: ActiveHolds,
  snapshot: State,
  turns: number,
  callCause?: Cause,
): DispatchResult {
  const heldCause = heldBoundaryCause(hold, snapshot);
  const gateCause = devGateCause(hold);
  const planCheckFinding = planCheckCause(state);
  const cicdFinding = snapshot.cicdConcern
    ? makeCause(
        "boundary",
        `open CI/CD concern (${snapshot.cicdConcern.kind}): ${snapshot.cicdConcern.summary}`,
      )
    : undefined;
  const causes = [
    heldCause,
    gateCause,
    planCheckFinding,
    cicdFinding,
    callCause,
  ].filter((cause): cause is Cause => cause !== undefined);
  const cause =
    causes.length === 1
      ? causes[0]
      : causes.length > 1
        ? makeCause("boundary", causes.map(formatCause).join("; "))
        : undefined;
  return waveResult(state, "boundary", turns, {
    ...(cause ? { cause } : {}),
    planCheck: state.planCheckVerdict,
    allReadyHeld: heldCause !== undefined || gateCause !== undefined,
  });
}

/** Re-derives snapshot and active holds after wave-end PM/tech lead mutations. */
export async function refreshedBoundaryView(
  state: DispatchState,
): Promise<{ hold: ActiveHolds; snapshot: State; records: StepRecord[] }> {
  const tasks = await state.runtime.store.listTasks();
  const records = await state.runtime.store.listRecords();
  const snapshot = deriveForRuntime(state.runtime, tasks, records);
  const pending = new Set(
    (await scanInbox(state.runtime.store, { settleMs: 0 })).map(
      (steer) => steer.id,
    ),
  );
  const flows = state.runtime.configs.process.flows;
  return {
    hold: activeHolds(
      state.holds,
      pending,
      openConcernIds(records, tasks, undefined, flows),
      unresolvedConcernIds(records, tasks, state.holds, flows),
      gatingCicdConcerns(records),
    ),
    snapshot,
    records,
  };
}

/** The wave's boundary end: a goal drain or the holds result. */
export function waveBoundaryResult(
  state: DispatchState,
  end: Awaited<ReturnType<typeof refreshedBoundaryView>>,
  turns: number,
): DispatchResult {
  if (state.drain !== undefined) return drainedResult(state, turns);
  const call = pendingCall(end.records, activeEpics(end.snapshot));
  return holdBoundaryResult(
    state,
    end.hold,
    end.snapshot,
    turns,
    call ? pendingCallCause(call) : undefined,
  );
}
