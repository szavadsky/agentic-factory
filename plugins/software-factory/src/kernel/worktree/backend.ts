/** The registry seam for task trees: the selected backend and what it acts on. */

import { gitBackEndFor } from "../config/git-backend.js";
import type { KernelRuntime } from "../types.js";
import type { TaskTreeSeam } from "./types.js";

/**
 * The backend that owns this project's task trees, or undefined for a plain
 * one-repo project, whose tree the kernel makes itself.
 */
export function taskTreeSeam(
  runtime: Pick<KernelRuntime, "configs" | "repoPaths" | "repos" | "target">,
): TaskTreeSeam | undefined {
  const backend = gitBackEndFor(runtime.configs.repo.gitBackEnd);
  if (backend === undefined) return undefined;
  return {
    backend,
    ctx: {
      repoPaths: runtime.repoPaths,
      repos: runtime.repos,
      config: runtime.configs.repo,
      ...(runtime.target ? { target: runtime.target } : {}),
    },
  };
}
