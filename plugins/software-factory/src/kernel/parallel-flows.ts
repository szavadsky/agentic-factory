/** The parallel architect flow's one config read: depth 2 with the flag on. */

import type { KernelRuntime } from "./types.js";

export function parallelArchitectFlows(runtime: KernelRuntime): boolean {
  const hierarchy = runtime.configs.process.hierarchy;
  return (
    hierarchy?.depth === 2 && hierarchy.allowParallelArchitectFlows === true
  );
}
