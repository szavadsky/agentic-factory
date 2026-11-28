/** Pre-flight's credential probe for one omp model. */

import os from "node:os";
import { runProcess } from "../../core/proc.js";
import { stopDetails } from "../details.js";
import type { AuthProbe, ModelRef } from "../types.js";
import { classifyOmpLaunchFailure } from "./classify.js";
import type { OmpRuntime } from "./runtime.js";
import { isOmpAlias, matchesOmpModel, type OmpModelEntry } from "./types.js";

const PROBE_TIMEOUT_SEC = 30;
const AUTH_FAILURE =
  /no active credential|no api key|missing api key|invalid api key|not authenticated|credential.*(?:expired|invalid)|login required/i;
const AUTH_STATUS = /\b(401|403)\b/;

/** The smallest prompt that still exercises a chain alias's credentials. */
const AUTH_PROMPT = "Reply with the single word OK and do not call any tools.";

/** The failing stop's details, or a synthetic one for an unclassified 401/403. */
function failureDetails(text: string): string | undefined {
  const stop = classifyOmpLaunchFailure(text);
  if (stop.kind === "infra" && stop.cause === "auth") return stop.details;
  return AUTH_STATUS.test(text) ? stopDetails(text) : undefined;
}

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
    envAllowlist: runtime.envAllowlist,
    sandbox: runtime.sandboxFor(os.tmpdir()),
    timeoutSec: PROBE_TIMEOUT_SEC,
    maxOutputBytes: 64 * 1024,
  });
  if (result.aborted || result.timedOut || result.code === 0) {
    return { ok: true };
  }
  const details = stopDetails(result.stderr);
  if (!details || !AUTH_FAILURE.test(details)) return { ok: true };
  return { ok: false, details };
}

/**
 * A chain alias has no catalog entry to resolve a provider from, so one
 * tool-less prompt is its credential proof. Only a classified auth failure
 * refuses the leg; a timeout or another infra stop is inconclusive.
 */
async function promptProbe(
  runtime: OmpRuntime,
  model: ModelRef,
): Promise<AuthProbe> {
  const result = await runProcess({
    cmd: [
      runtime.binary,
      "--config",
      await runtime.overlay(),
      "-p",
      "--mode",
      "text",
      "--model",
      model.id,
      "--no-session",
      "--no-tools",
      "--no-lsp",
      "--no-extensions",
      "--no-skills",
      "--no-rules",
      "--no-context-files",
      AUTH_PROMPT,
    ],
    cwd: os.tmpdir(),
    envAllowlist: runtime.envAllowlist,
    sandbox: runtime.sandboxFor(os.tmpdir()),
    timeoutSec: PROBE_TIMEOUT_SEC,
    maxOutputBytes: 1024 * 1024,
  });
  if (result.aborted || result.timedOut || result.code === 0) {
    return { ok: true };
  }
  const details = failureDetails(
    [result.stdout, result.stderr].filter(Boolean).join("\n"),
  );
  return details ? { ok: false, details } : { ok: true };
}

/** Probes a catalog model's provider credential, or a chain alias's live auth. */
export async function probeOmpAuth(
  runtime: OmpRuntime,
  model: ModelRef,
): Promise<AuthProbe> {
  const models = (await runtime.models()) as OmpModelEntry[];
  const provider = models.find((entry) =>
    matchesOmpModel(entry, model.id),
  )?.provider;
  if (provider) return await tokenProbe(runtime, provider);
  if (isOmpAlias(model.id)) return await promptProbe(runtime, model);
  return { ok: true };
}
