/**
 * Urgent steers as drain causes, minus the ones an epic consult left
 * unanswered. An urgent steer ends the iteration early: started work runs to
 * the end and nothing new starts. A goal-wide one drains the goal; with the
 * per-epic split on, an epic-attributed one drains only its epic, and every
 * attributed steer in a batch drains its own epic. A held steer stays in the
 * inbox for the boundary, so it never re-drains its epic in this dispatch.
 */
import { makeCause } from "./cause.js";
import { epicDrainsEnabled, setEpicDrain } from "./dispatch-state.js";
import type { DispatchState, UrgentSteers } from "./dispatch-types.js";
import type { Steer } from "./mailbox.js";
import { steerEpicOf } from "./pm.js";
import type { KernelRuntime } from "./types.js";

/**
 * A goal-wide urgent steer wins over epic-attributed ones, so it never loses
 * the goal gate to an epic steer that happens to scan first. Flag off, the
 * first urgent steer is goal-wide.
 */
export function urgentSteers(
  runtime: KernelRuntime,
  steers: readonly Steer[],
  held: ReadonlySet<string>,
): UrgentSteers | undefined {
  const urgent = steers.filter(
    (candidate) => candidate.urgent && !held.has(candidate.id),
  );
  if (urgent.length === 0) return undefined;
  if (!epicDrainsEnabled(runtime)) return { goal: urgent[0]!.id, epics: [] };
  const epicOf = steerEpicOf(runtime, urgent);
  const goalWide = urgent.find((steer) => !epicOf.has(steer.id));
  if (goalWide !== undefined) return { goal: goalWide.id, epics: [] };
  return {
    epics: urgent.map((steer) => ({
      id: steer.id,
      epic: epicOf.get(steer.id)!,
    })),
  };
}

/** Sets the goal drain or each epic's drain; the goal drain never moves once set. */
export function applyUrgentDrain(
  state: DispatchState,
  urgent: UrgentSteers,
): void {
  if (urgent.goal !== undefined) {
    state.drain ??= makeCause("steer", `${urgent.goal} marked urgent`);
    return;
  }
  for (const { id, epic } of urgent.epics) {
    setEpicDrain(state, epic, makeCause("steer", `${id} marked urgent`));
  }
}
