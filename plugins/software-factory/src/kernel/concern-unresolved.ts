/** The unresolved concern view used by development-lane gating holds. */
import { deriveConcerns, type ConcernHoldRef } from "./concern-dispositions.js";
import type { FlowDefinition, StepRecord, TaskFile } from "./types.js";

/**
 * Every concern identity without a recorded resolution: an addressed or
 * dismissed disposition is resolved, while an open, owned or forwarded
 * concern still holds. Alias-closed like `openConcernIds`, so a legacy or
 * ingest hold name still names its concern.
 */
export function unresolvedConcernIds(
  records: readonly StepRecord[],
  tasks: readonly TaskFile[] = [],
  holds: readonly ConcernHoldRef[] = [],
  flows?: Readonly<Record<string, FlowDefinition>>,
): Set<string> {
  const { concerns, dispositions, aliases } = deriveConcerns(records, {
    tasks,
    holds,
    flows,
  });
  const ids = new Set<string>();
  for (const concern of concerns.values()) {
    const disposition = dispositions.get(concern.id);
    if (disposition?.kind === "addressed" || disposition?.kind === "dismissed")
      continue;
    ids.add(concern.id);
  }
  for (const [reference, targets] of aliases) {
    if (targets.some((target) => ids.has(target))) ids.add(reference);
  }
  return ids;
}
