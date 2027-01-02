/** The concerns the tech lead has to decide in an execution review, and what each holds up. */

import type {
  ConcernDerivation,
  DerivedConcern,
} from "./concern-disposition-types.js";
import { resolveConcernRef } from "./concern-identities.js";
import { separateHoldConcern } from "./mailbox/steer.js";
import type { Hold } from "./mailbox/types.js";

/**
 * Every open concern nobody has decided: not sorted by the PM yet, or passed to
 * him by a step or by the PM, whose forward and block holds read `architect`
 * without a reason. Never capped: a concern left off his list would call him
 * again and again.
 */
export function undecidedConcerns({
  concerns,
  dispositions,
}: ConcernDerivation): DerivedConcern[] {
  return [...concerns.values()].filter((concern) => {
    const disposition = dispositions.get(concern.id);
    const undecided =
      disposition === undefined ||
      disposition.kind === "tech-lead" ||
      (disposition.kind === "architect" && disposition.reason === undefined);
    return undecided && concern.open !== false && concern.kind !== "debt";
  });
}

/** Those of them that were passed to him. */
export function passedConcerns(derived: ConcernDerivation): DerivedConcern[] {
  return undecidedConcerns(derived).filter(({ id }) =>
    derived.dispositions.has(id),
  );
}

/** What each concern holds up by the PM's mark: task slugs, or `development` for the whole goal. */
export function heldWork(
  { aliases }: ConcernDerivation,
  holds: readonly Hold[] = [],
): Map<string, string[]> {
  const held = new Map<string, string[]>();
  for (const hold of holds) {
    const work = hold.goal ? ["development"] : hold.slugs;
    if (hold.closed || work.length === 0) continue;
    const ref = separateHoldConcern(hold.steer) ?? hold.steer;
    for (const id of resolveConcernRef(aliases, ref))
      held.set(id, [...(held.get(id) ?? []), ...work]);
  }
  return held;
}
