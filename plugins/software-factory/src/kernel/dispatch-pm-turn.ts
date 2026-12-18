/**
 * Single-flight tracking for the dispatch loop's background boundary PM
 * turns: a concern or steer route turn runs beside admission, never two at
 * once, and settles its holds before the loop sees it done.
 */
import { errorMessage } from "../core/text.js";
import type { DispatchState, PmTurnHandle } from "./dispatch-types.js";

export type PmTurnKind = PmTurnHandle["kind"];

/** Starts the single boundary PM turn and tracks it on the dispatch state. */
export function startPmTurn(
  state: DispatchState,
  kind: PmTurnKind,
  work: () => Promise<string | undefined>,
): PmTurnHandle {
  if (state.pmTurn !== undefined)
    throw new Error(
      `boundary PM ${kind} turn started while ${state.pmTurn.kind} turn is tracked`,
    );
  const handle: PmTurnHandle = {
    kind,
    done: Promise.resolve(),
    settled: false,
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
