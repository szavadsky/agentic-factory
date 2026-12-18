/** Pre-flight's credential probe for one omp model. */

import os from "node:os";
import { runProcess } from "../../core/proc.js";
import { stopDetails } from "../details.js";
import type { AuthProbe, ModelRef } from "../types.js";
import type { OmpRuntime } from "./runtime.js";
import { matchesOmpModel, type OmpModelEntry } from "./types.js";

const PROBE_TIMEOUT_SEC = 30;
const AUTH_FAILURE =
  /no active credential|no api key|missing api key|invalid api key|not authenticated|credential.*(?:expired|invalid)|login required/i;
/** Only a missing credential is a config fault; every other auth failure is transient. */
const NO_ACTIVE_CREDENTIAL = /no active credentials?/i;
/**
 * `omp token <provider>` reads the credential the run would use, including an
 * OAuth refresh and an env-var key, and exits nonzero when none is active. It
 * spends no model call, so a dead catalog leg is refused without touching
 * quota.
 */
async function tokenProbe(
  runtime: OmpRuntime,
  provider: string,
): Promise<AuthProbe> {
  const result = await runProcess({
    cmd: [
      runtime.binary,
      "--config",
      await runtime.overlay(),
      "token",
      provider,
    ],
    cwd: os.tmpdir(),
    sandbox: runtime.sandboxFor(os.tmpdir()),
    timeoutSec: PROBE_TIMEOUT_SEC,
    maxOutputBytes: 64 * 1024,
  });
  if (result.cleanupUnresolved) {
    // An unverified termination is not a blessed probe: the token child
    // may still be running, so report it as transient beside the timeout.
    return { ok: false, details: result.cleanupUnresolved, fault: "transient" };
  }
  if (result.aborted || result.timedOut || result.code === 0) {
    return { ok: true };
  }
  const details = stopDetails(result.stderr);
  if (!details || !AUTH_FAILURE.test(details)) return { ok: true };
  return {
    ok: false,
    details,
    fault: NO_ACTIVE_CREDENTIAL.test(details) ? "config" : "transient",
  };
}

/**
 * Probes a catalog model's provider credential. Preflight makes no live model
 * calls: a chain alias (or anything outside the catalog) is blessed here —
 * selectability is the model probe's verdict, and credentials are proven by
 * the first real turn, whose chain falls back when they fail.
 */
export async function probeOmpAuth(
  runtime: OmpRuntime,
  model: ModelRef,
): Promise<AuthProbe> {
  const models = (await runtime.models()) as OmpModelEntry[];
  const provider = models.find((entry) =>
    matchesOmpModel(entry, model.id),
  )?.provider;
  if (provider) return await tokenProbe(runtime, provider);
  return { ok: true };
}
