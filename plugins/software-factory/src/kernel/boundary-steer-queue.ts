/**
 * Queues the pending steers an architect must answer. A steer waits for every
 * epic its route names (an epic PM's scope or a top attribution); a steer no
 * route names an epic for waits for its frontmatter epic, else the goal.
 */

import type { ConsultContext } from "./boundary-types.js";
import { type Steer, steerArchitectTargets } from "./mailbox.js";
import { steerEpicOf } from "./pm.js";

export function queueArchitectSteers(
  context: ConsultContext,
  steers: readonly Steer[],
): void {
  const epicOf = steerEpicOf(context.runtime, steers);
  const targets = steerArchitectTargets(context.records);
  for (const steer of steers) {
    const epics = targets.get(steer.id) ?? fallbackEpics(epicOf, steer);
    if (epics.length === 0) {
      context.forArchitect.push(steer);
      continue;
    }
    for (const epic of epics) {
      const waiting = context.forEpicArchitect.get(epic) ?? [];
      waiting.push(steer);
      context.forEpicArchitect.set(epic, waiting);
    }
  }
}

/** The frontmatter epic a steer waits for when no route names one. */
function fallbackEpics(
  epicOf: ReadonlyMap<string, string>,
  steer: Steer,
): string[] {
  const epic = epicOf.get(steer.id);
  return epic === undefined ? [] : [epic];
}
