/**
 * Opening a task's worktree for any script step: an ensure failure or a failed
 * setup parks with the setup cause, so every caller reads one result shape.
 */
import { makeCause } from "./cause.js";
import { ensureCutBaseline } from "./cut-gates.js";
import { parkTask, taskMeta } from "./flow-meta.js";
import type { Opened } from "./flow-types.js";
import { scriptMeta } from "./record.js";
import type { KernelRuntime, TaskFile, TaskState } from "./types.js";
import { ensureTaskWorktree } from "./worktree.js";

export async function openTaskWorktree(
  runtime: KernelRuntime,
  task: TaskFile,
  state: TaskState,
  iteration: number,
): Promise<Opened> {
  const meta = taskMeta(task, state, iteration);
  const ensured = await ensureTaskWorktree(runtime, task);
  for (const entry of ensured.repos ?? []) {
    if (!entry.created || !entry.baseFallback || entry.setup?.ok === false)
      continue;
    await runtime.store.appendRecord(
      scriptMeta(iteration, "setup", {
        slug: task.slug,
        round: state.round,
        ...(meta.architect ? { architect: meta.architect } : {}),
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
  if (ensured.setup && !ensured.setup.ok) {
    const cause = makeCause("setup", ensured.setup.error ?? "unknown");
    await runtime.store.appendRecord(
      scriptMeta(iteration, "setup", {
        slug: task.slug,
        round: state.round,
        ...(meta.architect ? { architect: meta.architect } : {}),
      }),
      { ok: false, cause },
    );
    await parkTask(runtime, meta, cause, {
      ...(state.commit ? { commit: state.commit } : {}),
    });
    return { result: {} };
  }
  // cut-time fast gates run right after the worktree cut, before any turn edits the tree.
  await ensureCutBaseline(runtime, task, ensured, {
    iteration,
    round: state.round,
  });
  return { ensured };
}
