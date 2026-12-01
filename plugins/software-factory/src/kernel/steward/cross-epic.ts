/** Goal-wide routing of a base conflict from the goal branch's merge history. */

import { git } from "../../core/git/exec.js";
import type { derive } from "../derive.js";
import type { KernelRuntime, TaskFile } from "../types.js";
import { taskBranchName } from "../worktree.js";
import type { StewardCandidate } from "./types.js";

/**
 * Whether a base-conflict candidate's paths were changed, between its merge
 * base with the goal head and the head, by a `factory: merge <slug>` landing of
 * another epic's task or of a goal-level task. That conflict is the goal's;
 * landings of the candidate's own epic, or of unknown slugs, do not count.
 */
export async function baseConflictsOnOtherEpicWork(
  runtime: KernelRuntime,
  tasks: readonly TaskFile[],
  state: ReturnType<typeof derive>,
  candidates: readonly StewardCandidate[],
): Promise<boolean> {
  const epicOf = new Map(tasks.map((task) => [task.slug, task.epic]));
  const { repoRoot, integrationBranch } = runtime.paths;
  for (const candidate of candidates) {
    const cause = state.tasks[candidate.slug]?.cause;
    if (cause?.kind !== "base-conflict") continue;
    const paths = cause.detail.split(", ").filter((p) => p !== "");
    if (paths.length === 0) continue;
    const branch = taskBranchName(runtime, candidate.slug);
    const base = await git(
      repoRoot,
      ["merge-base", integrationBranch, branch],
      {
        allowFail: true,
      },
    );
    if (base.code !== 0) continue;
    const log = await git(repoRoot, [
      "log",
      "--format=%x01%s",
      "--name-only",
      `${base.stdout.trim()}..${integrationBranch}`,
      "--",
      ...paths.map((p) => `:(literal)${p}`),
    ]);
    // Git lists a commit only when it changed one of the pathspecs.
    for (const entry of log.stdout.split("\x01").slice(1)) {
      const landed = /^factory: merge (.+)$/.exec(
        entry.split("\n", 1)[0]!,
      )?.[1];
      if (landed === undefined || landed === candidate.slug) continue;
      if (!epicOf.has(landed)) continue;
      if (epicOf.get(landed) !== epicOf.get(candidate.slug)) return true;
    }
  }
  return false;
}
