/** Which epics a goal PM's attributing architect routes hand a steer to. */

import type { Steer } from "../../mailbox.js";
import type { Outcome } from "../../types.js";

/** The claimed steers each attributing architect route hands to an epic. */
export function attributedSteersByEpic(
  claim: ReadonlyMap<string, Steer>,
  accepted: NonNullable<Outcome["steerRoutes"]>,
): Map<string, Steer[]> {
  const steersByEpic = new Map<string, Steer[]>();
  for (const entry of accepted) {
    if (entry.route !== "architect" || !entry.epics?.length) continue;
    const steer = claim.get(entry.steer);
    if (!steer) continue;
    const epics = [...new Set(entry.epics)].sort();
    for (const epic of epics) {
      const steers = steersByEpic.get(epic) ?? [];
      steers.push({ ...steer, epic, epics });
      steersByEpic.set(epic, steers);
    }
  }
  return steersByEpic;
}

/** Steer ids handed to more than one epic. */
export function steersInSeveralEpics(
  steersByEpic: ReadonlyMap<string, readonly Steer[]>,
): Set<string> {
  const epicCount = new Map<string, number>();
  for (const steers of steersByEpic.values()) {
    for (const steer of steers) {
      epicCount.set(steer.id, (epicCount.get(steer.id) ?? 0) + 1);
    }
  }
  return new Set(
    [...epicCount].filter(([, count]) => count > 1).map(([id]) => id),
  );
}
