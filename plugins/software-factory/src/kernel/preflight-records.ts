/** Preflight warning, refusal and pass records for the launch log and `factory status`. */

import { logger } from "../core/logger.js";
import { makeCause } from "./cause.js";
import type { PreflightError } from "./preflight/checks.js";
import { scriptMeta } from "./record.js";
import type { KernelRuntime } from "./types.js";

export const PREFLIGHT_WARNING_STEP = "preflight-warning";
export const PREFLIGHT_REFUSAL_STEP = "preflight-refusal";
export const PREFLIGHT_PASS_STEP = "preflight-pass";

/** Reports preflight warnings to the launch log and the records; the launch goes on. */
export async function reportWarnings(
  store: KernelRuntime["store"],
  warnings: readonly string[],
): Promise<void> {
  for (const text of warnings) {
    logger.warn(`[factory] preflight warning: ${text}`);
    await store.appendRecord(scriptMeta(0, PREFLIGHT_WARNING_STEP), {
      ok: true,
      cause: makeCause("note", text),
    });
  }
}

/** Records a preflight refusal so a later pass can be told apart from it. */
export async function reportRefusal(
  store: KernelRuntime["store"],
  error: PreflightError,
): Promise<void> {
  await store.appendRecord(scriptMeta(0, PREFLIGHT_REFUSAL_STEP), {
    ok: false,
    cause: makeCause("note", error.report),
  });
}

/** Records a preflight pass, unless a pass at or after the latest refusal exists. */
export async function reportPreflightPass(
  store: KernelRuntime["store"],
): Promise<void> {
  const refusal = await store.records.latestForStep(PREFLIGHT_REFUSAL_STEP);
  if (!refusal) return;
  const pass = await store.records.latestForStep(PREFLIGHT_PASS_STEP);
  if (pass && pass.seq >= refusal.seq) return;
  await store.appendRecord(scriptMeta(0, PREFLIGHT_PASS_STEP), {
    ok: true,
    cause: makeCause("note", "pre-flight passed"),
  });
}
