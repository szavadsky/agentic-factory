/**
 * Settling CI/CD skips and retiring merged repairs: a merged repair clears its
 * ordinary skips at once and, once its fix is in every live task tree, clears
 * requested-after-merge skips and leaves the failure index so a genuine
 * recurrence opens a fresh repair.
 */
import type { derive } from "./derive.js";
import { mergedRepairInAllTrees } from "./cicd-repair-landed.js";
import {
  readRepairIndex,
  withRepairIndexLock,
  writeRepairIndex,
} from "./cicd-repair-index.js";
import {
  CICD_ARCHITECT_OWNER,
  type CicdRepairIndex,
  type CicdSkipEntry,
} from "./cicd-repair-types.js";
import {
  clearAllSkipsOf,
  clearSkipsOf,
  readSkips,
  transferSkipsOwner,
} from "./cicd-skip.js";
import type {
  ArtifactStore,
  KernelRuntime,
  State,
  TaskStatus,
} from "./types.js";

/** Closed without merging: the repair failed and its skips are orphaned. */
const FAILED: ReadonlySet<TaskStatus | undefined> = new Set<TaskStatus>([
  "finished",
  "parked",
  "cancelled",
]);

/** Repair slugs (from the index or the skips) whose task status is "merged". */
function mergedRepairSlugs(
  index: CicdRepairIndex,
  skips: readonly CicdSkipEntry[],
  state: Pick<State, "tasks">,
): Set<string> {
  const merged = new Set<string>();
  for (const entry of index.repairs) {
    if (state.tasks[entry.repairSlug]?.status === "merged") {
      merged.add(entry.repairSlug);
    }
  }
  for (const entry of skips) {
    if (state.tasks[entry.repairSlug]?.status === "merged") {
      merged.add(entry.repairSlug);
    }
  }
  return merged;
}

/** Merged slugs whose fix is in every live task tree. */
async function retiredRepairSlugs(
  runtime: KernelRuntime,
  state: ReturnType<typeof derive>,
  records: Awaited<ReturnType<KernelRuntime["store"]["listRecords"]>>,
  merged: ReadonlySet<string>,
): Promise<Set<string>> {
  const retired = new Set<string>();
  for (const slug of merged) {
    if (await mergedRepairInAllTrees(runtime, state, records, slug)) {
      retired.add(slug);
    }
  }
  return retired;
}

/** Removes retired repairs from the index, writing it only when changed. */
async function dropRetiredIndexEntries(
  runtime: KernelRuntime,
  index: CicdRepairIndex,
  retired: ReadonlySet<string>,
): Promise<void> {
  if (retired.size === 0) return;
  const repairs = index.repairs.filter(
    (entry) => !retired.has(entry.repairSlug),
  );
  if (repairs.length !== index.repairs.length) {
    await writeRepairIndex(runtime.store, { ...index, repairs });
  }
}

/**
 * Clears merged repairs' skips and retires each merged repair whose fix is in
 * every live task tree: its failure keys leave the index and its
 * requested-after-merge entries clear, so a genuine recurrence is gated and
 * gets a fresh repair.
 */
export async function settleCicdSkips(
  runtime: KernelRuntime,
  state: ReturnType<typeof derive>,
): Promise<void> {
  await withRepairIndexLock(runtime.store.goalDir, async () => {
    const skips = readSkips(runtime.store.goalDir);
    const index = await readRepairIndex(runtime.store);
    const records = await runtime.store.listRecords();
    const merged = mergedRepairSlugs(index, skips, state);
    if (merged.size === 0) return;
    const retired = await retiredRepairSlugs(runtime, state, records, merged);
    await dropRetiredIndexEntries(runtime, index, retired);
    for (const slug of merged) {
      if (retired.has(slug)) await clearAllSkipsOf(runtime.store, slug);
      else await clearSkipsOf(runtime.store, slug);
    }
  });
}

/**
 * Skip entries whose owning repair closed without merging. They stay in force;
 * the cicd-escalation writer hands them to CICD_ARCHITECT_OWNER.
 */
export function orphanedCicdSkips(
  goalDir: string,
  state: Pick<State, "tasks">,
): CicdSkipEntry[] {
  return readSkips(goalDir).filter((entry) =>
    FAILED.has(state.tasks[entry.repairSlug]?.status),
  );
}

/**
 * Skip entries the cicd-escalation writer lists for CICD_ARCHITECT_OWNER:
 * orphaned repairs plus the plan-owned entries it handed over.
 */
export function cicdSkipsForArchitect(
  goalDir: string,
  state: Pick<State, "tasks">,
): CicdSkipEntry[] {
  return readSkips(goalDir).filter(
    (entry) =>
      entry.repairSlug === CICD_ARCHITECT_OWNER ||
      FAILED.has(state.tasks[entry.repairSlug]?.status),
  );
}

/**
 * Hands orphaned entries to the architect plan work, keeping tests and cause.
 * Returns the handed entries; empty when nothing was orphaned.
 */
export async function handOrphanedSkipsToArchitect(
  store: ArtifactStore,
  state: Pick<State, "tasks">,
): Promise<CicdSkipEntry[]> {
  return transferSkipsOwner(
    store,
    (entry) => FAILED.has(state.tasks[entry.repairSlug]?.status),
    CICD_ARCHITECT_OWNER,
  );
}
