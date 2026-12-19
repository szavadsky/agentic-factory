/**
 * Single-flight tracking for the dispatch loop's background boundary PM
 * turns: a concern or steer route turn runs beside admission, never two at
 * once, and settles its holds before the loop sees it done. The handle also
 * carries the task texts committed at flight start: while the turn is in
 * flight its writes are tentative, so admission dispatches only briefs that
 * still equal that baseline.
 */
import { errorMessage } from "../core/text.js";
import type {
  DispatchState,
  FlightFence,
  PmTurnHandle,
  PmTurnKind,
} from "./dispatch-types.js";
import { readHolds, type Steer } from "./mailbox.js";
import type { LiveSteerSessions } from "./sessions.js";
import type { TaskFile } from "./types.js";

/**
 * The live-steer binding for a pass: the tracked sessions, and a claim
 * callback that records each claimed steer as seen so it is not reclaimed.
 */
export function liveSteerBinding(state: DispatchState): {
  liveSteers: LiveSteerSessions;
  onClaim: (steer: Steer) => void;
} {
  return {
    liveSteers: state.liveSteers,
    onClaim: (steer) => state.seenSteers.add(steer.id),
  };
}

/** Starts the single boundary PM turn and tracks it on the dispatch state. */
export function startPmTurn(
  state: DispatchState,
  kind: PmTurnKind,
  work: () => Promise<string | undefined>,
  committedTasks?: ReadonlyMap<string, string>,
): PmTurnHandle {
  if (state.pmTurn !== undefined)
    throw new Error(
      `boundary PM ${kind} turn started while ${state.pmTurn.kind} turn is tracked`,
    );
  const handle: PmTurnHandle = {
    kind,
    done: Promise.resolve(),
    settled: false,
    ...(committedTasks !== undefined ? { committedTasks } : {}),
  };
  state.pmTurn = handle;
  handle.done = (async () => {
    let error: string | undefined;
    try {
      error = await work();
    } catch (err) {
      error = `${kind} PM turn: ${errorMessage(err)}`;
    }
    if (error !== undefined) handle.error = error;
    handle.settled = true;
    state.slotWake?.notify();
  })();
  return handle;
}

/** Awaits a turn this pass started, clears the tracker, and returns its error. */
export async function finishPmTurn(
  state: DispatchState,
  handle: PmTurnHandle,
): Promise<string | undefined> {
  await handle.done;
  if (state.pmTurn === handle) state.pmTurn = undefined;
  return handle.error;
}

/**
 * Awaits any tracked turn before the loop finishes. A turn that was tracked
 * at all asks the caller to re-read the state it changed.
 */
export async function awaitPmTurn(
  state: DispatchState,
): Promise<{ waited: boolean; error?: string }> {
  const handle = state.pmTurn;
  if (handle === undefined) return { waited: false };
  await handle.done;
  if (state.pmTurn === handle) state.pmTurn = undefined;
  return {
    waited: true,
    ...(handle.error !== undefined ? { error: handle.error } : {}),
  };
}

/** Consumes a turn already settled before this pass and returns its error. */
export function takeSettledPmTurn(
  state: DispatchState,
): { error?: string } | undefined {
  const handle = state.pmTurn;
  if (handle === undefined || !handle.settled) return undefined;
  if (state.pmTurn === handle) state.pmTurn = undefined;
  return handle.error !== undefined ? { error: handle.error } : {};
}

/** Whether a boundary PM turn is tracked and has not yet settled. */
export function pmTurnInFlight(state: DispatchState): boolean {
  return state.pmTurn !== undefined && !state.pmTurn.settled;
}

/**
 * The committed-task baselines of every live writer flight: the tracked PM
 * turn's while it is in flight (an empty baseline when none was captured,
 * which fences every brief), plus each epic consult's. A brief may dispatch
 * only while its live text equals every baseline's text for its slug.
 */
export function flightBaselines(
  state: DispatchState,
): readonly ReadonlyMap<string, string>[] {
  const baselines: ReadonlyMap<string, string>[] = [];
  if (pmTurnInFlight(state)) {
    baselines.push(state.pmTurn?.committedTasks ?? new Map());
  }
  for (const texts of state.epicFlights?.values() ?? []) baselines.push(texts);
  return baselines;
}

export async function startPmTurnWithBaseline(
  state: DispatchState,
  kind: PmTurnKind,
  work: () => Promise<string | undefined>,
): Promise<PmTurnHandle> {
  const committedTasks = await state.runtime.store.tasks.texts();
  return startPmTurn(state, kind, work, committedTasks);
}

export async function flightFence(
  state: DispatchState,
  candidateSlugs: readonly string[],
): Promise<FlightFence> {
  const baselines = flightBaselines(state);
  if (baselines.length === 0) return { baselines, tentativeGoalGate: false };
  const liveTexts = await state.runtime.store.tasks.texts();
  try {
    const { holds } = await readHolds(state.runtime.store);
    const committedIds = new Set(state.holds.map((hold) => hold.steer));
    const blocked = new Set<string>();
    let tentativeGoalGate = false;
    for (const hold of holds) {
      for (const slug of hold.slugs) blocked.add(slug);
      if (hold.goal === true && !committedIds.has(hold.steer)) {
        tentativeGoalGate = true;
      }
    }
    return {
      baselines,
      liveTexts,
      tentativeBlocked: blocked,
      tentativeGoalGate,
    };
  } catch {
    return {
      baselines,
      liveTexts,
      tentativeBlocked: new Set(candidateSlugs),
      tentativeGoalGate: false,
    };
  }
}

export function fenceBlocks(
  fence: FlightFence,
  state: DispatchState,
  slug: string,
  tasks: readonly TaskFile[],
): boolean {
  if (
    fence.liveTexts !== undefined &&
    fence.baselines.some(
      (baseline) => baseline.get(slug) !== fence.liveTexts?.get(slug),
    )
  ) {
    return true;
  }
  if (fence.tentativeBlocked?.has(slug) && !state.started.has(slug))
    return true;
  if (
    fence.tentativeGoalGate &&
    tasks.find((task) => task.slug === slug)?.kind === "development"
  ) {
    return true;
  }
  return false;
}
