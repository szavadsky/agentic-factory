/**
 * Opening a task's worktree for any script step: a worktree integrity refusal
 * parks with the setup cause; a failed setup command records the free setup
 * step and returns an infra fault so the fault policy retries it with growing
 * pauses instead of parking or charging a turn.
 */
import { makeCause } from "./cause.js";
import { ensureCutBaseline } from "./cut-gates.js";
import { clearFaultTarget, setupFaultTarget } from "./fault-policy.js";
import { flowOf } from "./flow-context.js";
import { parkTask, taskMeta } from "./flow-meta.js";
import type { Opened } from "./flow-types.js";
import { taskLeasePriority } from "./next.js";
import { scriptMeta } from "./record.js";
import type { KernelRuntime, TaskFile, TaskState } from "./types.js";
import { ensureTaskWorktree } from "./worktree.js";

export async function openTaskWorktree(
  runtime: KernelRuntime,
  task: TaskFile,
  state: TaskState,
  iteration: number,
): Promise<Opened> {
  const meta = taskMeta(task, state, iteration, flowOf(runtime, task));
  const ensured = await ensureTaskWorktree(runtime, task);
  for (const entry of ensured.repos ?? []) {
    if (!entry.created || !entry.baseFallback || entry.setup?.ok === false)
      continue;
    await runtime.store.appendRecord(
      scriptMeta(iteration, "setup", {
        slug: task.slug,
        round: state.round,
        ...(meta.architect ? { architect: meta.architect } : {}),
        flowRevision: meta.flowRevision,
      }),
      {
        ok: true,
        baseFallback: {
          repoRoot: entry.repoRoot,
          predecessorBranch: entry.baseFallback.predecessorBranch,
          goalBranch: entry.baseFallback.goalBranch,
        },
      },
    );
  }
  if (ensured.setup && !ensured.setup.ok) {
    const details = ensured.setup.error ?? "unknown";
    const cause = makeCause("setup", details);
    await runtime.store.appendRecord(
      scriptMeta(iteration, "setup", {
        slug: task.slug,
        round: state.round,
        ...(meta.architect ? { architect: meta.architect } : {}),
        flowRevision: meta.flowRevision,
      }),
      { ok: false, cause },
    );
    return { result: { infra: { cause: "setup", details } } };
  }
  if (ensured.error) {
    await parkTask(
      runtime,
      meta,
      makeCause(ensured.errorCauseKind ?? "setup", ensured.error),
      {
        ...(state.commit ? { commit: state.commit } : {}),
      },
    );
    return { result: {} };
  }
  clearFaultTarget(runtime, "setup", setupFaultTarget(runtime));
  // cut-time fast gates run right after the worktree cut, before any turn edits the tree.
  await ensureCutBaseline(
    runtime,
    task,
    ensured,
    {
      iteration,
      round: state.round,
    },
    taskLeasePriority(state, runtime.configs.process.flows),
  );
  return { ensured };
}
