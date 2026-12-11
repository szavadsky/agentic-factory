import { makeCause } from "../cause.js";
import { scriptMeta } from "../record.js";
import type { KernelRuntime } from "../types.js";
import { restoreTurn } from "./reconcile.js";
import type { TurnSnapshot } from "./types.js";

/**
 * The failed-turn record every PM route writes after its rollback: the
 * record names the rule findings and the files the rollback restored, so
 * the next rung corrects the edit instead of repeating it.
 */
export async function recordPmRejection(
  runtime: KernelRuntime,
  iteration: number,
  round: number,
  reasons: string[],
  snapshot: TurnSnapshot,
  architect?: string,
): Promise<string[]> {
  const restored = await restoreTurn(runtime, snapshot);
  const files = [
    ...restored.plans,
    ...restored.tasks.map((slug) => `tasks/${slug}.md`),
  ].sort();
  const detail = [
    ...reasons,
    ...(files.length > 0 ? [`restored: ${files.join(", ")}`] : []),
  ];
  await runtime.store.appendRecord(
    scriptMeta(iteration, "pm-validate", {
      round,
      ...(architect ? { architect } : {}),
    }),
    { ok: false, cause: makeCause("invalid-outcome", detail.join("; ")) },
  );
  return detail;
}
