/** Flows named by live task files (no merged, finished or cancelled terminal fact). */

import { terminalFactFromRecords } from "./derive-task-facts.js";
import type { ArtifactStore, StepRecord, TaskFile } from "./types.js";
import { TERMINAL } from "./worktree/reclaim-state.js";

function liveFlows(
  tasks: readonly TaskFile[],
  records: StepRecord[],
): Set<string> {
  const flows = new Set<string>();
  for (const task of tasks) {
    const fact = terminalFactFromRecords(records, task.slug, task.kind);
    if (fact && TERMINAL.has(fact.status)) continue;
    flows.add(task.flow);
  }
  return flows;
}

/** Flows named by live task files, reading the store asynchronously. */
export async function liveTaskFlows(
  store: ArtifactStore,
): Promise<Set<string>> {
  const tasks = await store.listTasks();
  if (tasks.length === 0) return new Set();
  return liveFlows(tasks, await store.listRecords());
}

/** Flows named by live task files, read synchronously for target-resolution reloads. */
export function liveTaskFlowsSync(store: ArtifactStore): Set<string> {
  const tasks = store.listTasksSync();
  if (tasks.length === 0) return new Set();
  return liveFlows(tasks, store.listRecordsSync());
}
