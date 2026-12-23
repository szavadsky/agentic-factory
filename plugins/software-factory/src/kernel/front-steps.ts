import type { FrontResult } from "./front-types.js";
import { attachInfraToPack } from "./infra.js";
import { type IngestionResult, runIngestionSteps } from "./ingestion.js";
import { hasStopFile } from "./launch-bounds.js";
import type { KernelRuntime } from "./types.js";

/** The local path the front writes its context pack to for an iteration. */
export async function frontPackPath(
  runtime: KernelRuntime,
  iteration: number,
): Promise<string> {
  return await runtime.store.localPath({
    area: "iterations",
    rel: `${iteration}/context-pack.md`,
  });
}

/** A step's stop: a blocked step needs the user; anything else is infra. */
export function ingestionStop(failed: IngestionResult): FrontResult {
  return {
    action: failed.blocked ? "blocked" : "infra",
    cause: failed.cause,
    step: failed.step,
    ...(failed.stopCause !== undefined ? { stopCause: failed.stopCause } : {}),
    ...(failed.stopDetails !== undefined
      ? { stopDetails: failed.stopDetails }
      : {}),
  };
}

/**
 * The ingestion steps after the front, then the infra report into the pack the
 * architect reads next (the infra step runs after the front in the shipped
 * sequence). The fresh classify, the stranded type recovery and the steps-only
 * resume all end here, so the attach is one point. A stop result when the
 * steps did not finish.
 */
export async function runStepsAfterFront(
  runtime: KernelRuntime,
  iteration: number,
): Promise<FrontResult | undefined> {
  const after = await runIngestionSteps(runtime, iteration, true);
  if (hasStopFile(runtime)) return { action: "stop-file" };
  if (after.cause) return ingestionStop(after);
  await attachInfraToPack(runtime, await frontPackPath(runtime, iteration));
  return undefined;
}
