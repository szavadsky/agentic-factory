/** The tester's per-repo scratch tree at the integration heads. */

import { resetBaselineWorktree } from "./baseline-reuse.js";
import type { KernelRuntime } from "./types.js";
import {
  headTreeTuple,
  integrationHead,
  testerScratchPath,
} from "./worktree.js";

type TesterTreeRuntime = Pick<KernelRuntime, "paths"> &
  Partial<Pick<KernelRuntime, "repoPaths" | "target">>;

/**
 * Resets one detached scratch worktree per repo at its integration head under
 * `scratch`, mirroring the workspace layout like a task tree. The reuse key
 * is the per-repo tree tuple in manifest order, so any repo's head move
 * changes it; a one-repo project keeps its single SHA. `scratch` is the gate
 * cwd (the combined parent); `dirs` is each repo's worktree in manifest order.
 */
export async function prepareTesterTree(
  runtime: TesterTreeRuntime,
  scratch: string,
): Promise<{ head: string; tree: string; dirs: string[] }> {
  const repoPaths =
    runtime.repoPaths && runtime.repoPaths.length > 0
      ? runtime.repoPaths
      : [runtime.paths];
  const dirs = repoPaths.map((paths) =>
    testerScratchPath(runtime, paths, scratch),
  );
  const repoHeads = new Map<string, string>();
  for (const [index, paths] of repoPaths.entries()) {
    const head = await integrationHead(runtime, paths);
    repoHeads.set(paths.repoRoot, head);
    const dir = dirs[index]!;
    const ready = await resetBaselineWorktree(paths.repoRoot, dir, head);
    if (!ready.ok)
      throw new Error(`could not create tester worktree: ${ready.error}`);
  }
  const primaryHead = repoHeads.get(repoPaths[0]!.repoRoot)!;
  const tree = await headTreeTuple(runtime, primaryHead, repoHeads);
  return { head: primaryHead, tree, dirs };
}
