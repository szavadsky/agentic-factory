import { makeCause } from "./cause.js";
import { scriptMeta } from "./record.js";
import type { KernelRuntime } from "./types.js";

/**
 * Records a review or status step that could not deliver as `not run`, so the
 * iteration summary names the step and its reason instead of hiding it.
 */
export async function recordReviewNotRun(
  runtime: KernelRuntime,
  iteration: number,
  step: string,
  reason: string,
  architect?: string,
): Promise<void> {
  await runtime.store.appendRecord(
    scriptMeta(iteration, step, architect ? { architect } : {}),
    { ok: false, cause: makeCause("note", `not run: ${reason}`) },
  );
}
