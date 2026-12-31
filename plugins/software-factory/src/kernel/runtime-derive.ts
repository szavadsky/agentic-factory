/** Runtime wrapper over the pure `derive` entry point. */

import { derive } from "./derive.js";
import { devCicdGateCatalog } from "./dev-cicd-gates.js";
import type { KernelRuntime, State, StepRecord, TaskFile } from "./types.js";

/** Derive with the runtime's configured flows and repo gate catalog. */
export function deriveForRuntime(
  runtime: KernelRuntime,
  tasks: TaskFile[],
  records: StepRecord[],
): State {
  return derive(
    tasks,
    records,
    runtime.configs.process.flows,
    devCicdGateCatalog(runtime),
  );
}
