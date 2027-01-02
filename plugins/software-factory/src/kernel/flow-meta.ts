/**
 * The per-turn record metadata and the two records every step phase writes:
 * a park with the task's revision, and the post-advance tree derive uses as
 * the empty-diff baseline.
 */
import { flowRevisionOf } from "./flow-revision.js";
import type { StepRun, TaskMeta } from "./flow-types.js";
import { appendPark, scriptMeta } from "./record.js";
import { taskArchitect } from "./tasks.js";
import type {
  Cause,
  FlowDefinition,
  KernelRuntime,
  ParkEvidence,
  TaskFile,
  TaskState,
} from "./types.js";
import { taskBranchNameIfKnown } from "./worktree/names.js";

export function taskMeta(
  task: TaskFile,
  state: TaskState,
  iteration: number,
  flow?: FlowDefinition,
): TaskMeta {
  return {
    iteration,
    slug: task.slug,
    round: state.round,
    revision: task.revision,
    architect: taskArchitect(task),
    ...(flow !== undefined ? { flowRevision: flowRevisionOf(flow) } : {}),
  };
}

export function parkTask(
  runtime: KernelRuntime,
  meta: TaskMeta,
  cause: Cause,
  evidence?: ParkEvidence,
): Promise<void> {
  const branch = taskBranchNameIfKnown(runtime, meta.slug);
  return appendPark(runtime.store, meta, cause, {
    ...(branch !== undefined ? { branch } : {}),
    ...evidence,
  });
}

export function turnParkEvidence(
  run: Pick<StepRun, "step" | "state">,
  verdict?: ParkEvidence["verdict"],
  commit?: ParkEvidence["commit"],
): ParkEvidence {
  const resolvedCommit = commit ?? run.state.commit;
  return {
    step: run.step.id,
    ...(verdict !== undefined ? { verdict } : {}),
    ...(resolvedCommit !== undefined ? { commit: resolvedCommit } : {}),
  };
}

/** The creation or reused-worktree advance: free, not a turn. */
export async function recordBaseAdvance(
  runtime: KernelRuntime,
  meta: TaskMeta,
  commit: string,
  tree: string,
  headTree?: string,
): Promise<void> {
  await runtime.store.appendRecord(
    scriptMeta(meta.iteration, "base-advance", {
      slug: meta.slug,
      round: meta.round,
      ...(meta.architect ? { architect: meta.architect } : {}),
      flowRevision: meta.flowRevision,
    }),
    { ok: true, commit, tree, ...(headTree !== undefined ? { headTree } : {}) },
  );
}
