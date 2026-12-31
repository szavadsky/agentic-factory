/**
 * Releases PM concern holds whose concern has a recorded resolution: an
 * addressed or dismissed disposition expires only that concern's blocking
 * hold; every other hold stays in force across a resumed dispatch.
 */
import { logger } from "../core/logger.js";
import { deriveConcerns } from "./concern-dispositions.js";
import { expireHold, type Hold, readHolds } from "./mailbox.js";
import { SEPARATE_HOLD_PREFIX } from "./mailbox/steer.js";
import type { KernelRuntime, StepRecord, TaskFile } from "./types.js";

interface ConcernHoldFacts {
  records: readonly StepRecord[];
  tasks: readonly TaskFile[];
}

async function holdFacts(
  runtime: KernelRuntime,
  facts?: ConcernHoldFacts,
): Promise<ConcernHoldFacts> {
  return {
    records: facts?.records ?? (await runtime.store.listRecords()),
    tasks: facts?.tasks ?? (await runtime.store.listTasks()),
  };
}

async function expireResolvedHolds(
  runtime: KernelRuntime,
  facts: ConcernHoldFacts,
  holds: readonly Hold[],
): Promise<boolean> {
  if (holds.length === 0) return false;
  const { concerns, dispositions, aliases } = deriveConcerns(facts.records, {
    tasks: facts.tasks,
    holds,
    flows: runtime.configs.process.flows,
  });
  const resolved = new Set<string>();
  for (const [id, disposition] of dispositions) {
    if (disposition.kind === "addressed" || disposition.kind === "dismissed")
      resolved.add(id);
  }
  if (resolved.size === 0) return false;
  let changed = false;
  for (const hold of holds) {
    if (hold.closed !== undefined) continue;
    if (hold.steer.startsWith(SEPARATE_HOLD_PREFIX)) continue;
    const targets = aliases.get(hold.steer) ?? [hold.steer];
    if (!concerns.has(hold.steer) && !targets.some((id) => concerns.has(id)))
      continue;
    // A hold expires on its own concern's resolution or a legacy/ingest alias
    // resolving to it. A forward-pointer alias target (a forward-by-id line's
    // own incarnation) may be dismissed by its closed pointer hold while the
    // root concern stays open, so it never retires the root's hold.
    const ownResolved = resolved.has(hold.steer);
    const aliasResolved = targets.some(
      (id) =>
        id !== hold.steer &&
        resolved.has(id) &&
        concerns.get(id)?.kind !== "forward",
    );
    if (!ownResolved && !aliasResolved) continue;
    await expireHold(runtime.store, hold.steer);
    changed = true;
  }
  return changed;
}

/**
 * Expires the open hold of every resolved concern, naming only the records'
 * own identities and their legacy/ingest aliases. Closed holds stay as the
 * dismissal record; separate holds belong to their own sync. Returns whether
 * any hold file changed.
 */
export async function releaseResolvedConcernHolds(
  runtime: KernelRuntime,
  facts?: ConcernHoldFacts,
): Promise<boolean> {
  const resolvedFacts = await holdFacts(runtime, facts);
  const { holds } = await readHolds(runtime.store);
  return expireResolvedHolds(runtime, resolvedFacts, holds);
}

/**
 * Boundary call site: an unreadable holds directory is dispatch's infra
 * finding, not the boundary's, so log and continue instead of rejecting the
 * consult. `readInitialHolds` and `reloadHolds` stay strict for dispatch.
 */
export async function releaseResolvedConcernHoldsAtBoundary(
  runtime: KernelRuntime,
  facts?: ConcernHoldFacts,
): Promise<boolean> {
  const resolvedFacts = await holdFacts(runtime, facts);
  let holds: Hold[];
  try {
    ({ holds } = await readHolds(runtime.store));
  } catch (err) {
    logger.warn(
      `[factory] holds unreadable for concern-hold release: ${(err as Error).message}`,
    );
    return false;
  }
  return expireResolvedHolds(runtime, resolvedFacts, holds);
}
