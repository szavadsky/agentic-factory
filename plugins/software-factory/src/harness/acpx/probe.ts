import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseJsonLine } from "../../core/json.js";
import { makeLaunchScratchDir } from "../../core/launch-scratch.js";
import { runProcess } from "../../core/proc.js";
import { scrubSecrets } from "../details.js";
import type { AuthProbe, ModelProbe, ModelRef } from "../types.js";
import { acpxCommandLine } from "./command.js";
import type { AcpxRunConfig } from "./config.js";
import { classifyErrorText } from "./classify.js";
import { acpxModel } from "./model.js";
import { acpxChildEnv } from "./options.js";
import { resolveAcpxAgentRoute } from "./raw-route.js";
import { acpxTurnSandbox } from "./sandbox.js";
import { acpxGlobalArgs, type AcpxRuntime } from "./turn.js";
import { AcpxSeam } from "./turn/seam.js";
import type { AcpxAgentRoute } from "./types.js";

const PROBE_TIMEOUT_SEC = 120;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

interface ProbeProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
}

async function runProbeCommand(
  runtime: AcpxRuntime,
  config: AcpxRunConfig,
  args: string[],
  cwd: string,
  seam: AcpxSeam,
  route: AcpxAgentRoute,
  timeoutSec = PROBE_TIMEOUT_SEC,
): Promise<ProbeProcessResult> {
  const spawnedAt = Date.now();
  let pid: number | undefined;
  const result = await runProcess({
    cmd: acpxCommandLine(runtime, args),
    cwd,
    env: acpxChildEnv(config.env, config.envAppend, cwd, {
      probe: true,
      routeEnv: route.env,
    }),
    sandbox: acpxTurnSandbox(runtime, config, cwd),
    timeoutSec,
    maxOutputBytes: MAX_OUTPUT_BYTES,
    seam: seam.seamId,
    onSpawn: (spawned) => {
      pid = spawned;
      seam.spawn(spawned, spawnedAt);
    },
  }).finally(() => {
    if (pid !== undefined) seam.exit(pid, Date.now());
  });
  if (result.timedOut || result.aborted || result.signal !== undefined) {
    seam.markAbnormal();
  }
  return {
    code: result.code,
    stdout: result.stdout,
    stderr: result.stderr,
    timedOut: result.timedOut,
    aborted: result.aborted,
  };
}

/** The object records a parsed JSON value names, in order. */
function recordItems(parsed: unknown): Record<string, unknown>[] {
  if (Array.isArray(parsed)) {
    return parsed.flatMap((item) => {
      const object = asRecord(item);
      return object ? [object] : [];
    });
  }
  const object = asRecord(parsed);
  return object ? [object] : [];
}

function records(text: string): Record<string, unknown>[] {
  const found: Record<string, unknown>[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) continue;
    const parsed = parseJsonLine(trimmed);
    if (parsed === undefined) continue;
    found.push(...recordItems(parsed));
  }
  return found;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return undefined;
  return value as Record<string, unknown>;
}

function collectMessages(value: unknown, out: string[]): void {
  if (Array.isArray(value)) {
    for (const item of value) collectMessages(item, out);
    return;
  }
  const object = asRecord(value);
  if (!object) return;
  for (const key of ["message", "details"]) {
    const text = object[key];
    if (typeof text === "string" && text.trim().length > 0) out.push(text);
  }
  if ("error" in object) collectMessages(object.error, out);
  if ("data" in object) collectMessages(object.data, out);
}

function probeFailureText(result: ProbeProcessResult): string {
  const messages: string[] = [];
  collectMessages(records(result.stdout), messages);
  if (result.stderr.trim().length > 0) messages.push(result.stderr);
  return scrubSecrets(messages.join("\n")).trim().replace(/\s+/g, " ");
}

function availableModels(text: string): string[] {
  const match = /Available models:\s*(.*?)(?:\.(?:\s|$)|$)/is.exec(text);
  if (!match?.[1]) return [];
  return match[1]
    .split(",")
    .map((model) => model.trim())
    .filter((model) => model.length > 0 && !/^none advertised$/i.test(model));
}

function didNotOfferModel(text: string): boolean {
  return /did not advertise that model|cannot apply --model|unknown model|model .*not found|model .*not available/i.test(
    text,
  );
}

/** One config-option entry's values, including a nested level's. */
function choiceValues(entry: unknown): string[] {
  const choice = asRecord(entry);
  if (!choice) return [];
  const values = typeof choice.value === "string" ? [choice.value] : [];
  for (const nested of Array.isArray(choice.options) ? choice.options : []) {
    const nestedChoice = asRecord(nested);
    if (nestedChoice && typeof nestedChoice.value === "string")
      values.push(nestedChoice.value);
  }
  return values;
}

function optionValues(option: Record<string, unknown>): string[] {
  const entries = Array.isArray(option.options) ? option.options : [];
  return [...new Set(entries.flatMap(choiceValues))];
}

function configOptions(
  session: Record<string, unknown>,
): Record<string, unknown>[] {
  const acpx = asRecord(session.acpx);
  if (!acpx || !Array.isArray(acpx.config_options)) {
    throw new Error("acpx session record carries no config options");
  }
  return acpx.config_options.flatMap((option) => {
    const item = asRecord(option);
    return item ? [item] : [];
  });
}

function failure(
  action: string,
  result: ProbeProcessResult,
  model?: string,
): Error {
  const details = probeFailureText(result) || `exit ${result.code ?? "none"}`;
  const target = model === undefined ? "" : ` for model "${model}"`;
  return new Error(`acpx ${action}${target} failed: ${details}`);
}
/** One probe's fixed inputs: the adapter, the model selection and its temp cwd. */
interface ProbeContext {
  runtime: AcpxRuntime;
  config: AcpxRunConfig;
  selection: { id: string; effort?: string };
  globals: string[];
  agent: string[];
  route: AcpxAgentRoute;
  name: string;
  cwd: string;
  seam: AcpxSeam;
}

/** The probe's optional effort field, absent when the model names none. */
function effortField(selection: ProbeContext["selection"]): {
  modelEffort?: string;
} {
  return selection.effort === undefined
    ? {}
    : { modelEffort: selection.effort };
}

function unlistedProbe(
  selection: ProbeContext["selection"],
  available: string[],
): ModelProbe {
  return {
    listed: false,
    available,
    effort: null,
    ...effortField(selection),
  };
}

/** `sessions new` with the model selection and a fresh session name. */
function createSessionArgs(context: ProbeContext): string[] {
  return [
    ...context.globals,
    "--model",
    context.selection.id,
    ...context.agent,
    "sessions",
    "new",
    "--name",
    context.name,
  ];
}

/** A failed `sessions new` that rejected the model, or the failure it is. */
function rejectedCreate(
  context: ProbeContext,
  result: ProbeProcessResult,
): ModelProbe {
  const text = probeFailureText(result);
  if (!didNotOfferModel(text)) {
    throw failure("sessions new", result, context.selection.id);
  }
  return unlistedProbe(context.selection, availableModels(text));
}

/** Reads the live session record into the probe outcome. */
async function readSession(context: ProbeContext): Promise<ModelProbe> {
  const show = await runProbeCommand(
    context.runtime,
    context.config,
    [...context.globals, ...context.agent, "sessions", "show", context.name],
    context.cwd,
    context.seam,
    context.route,
  );
  if (show.aborted) throw new Error("acpx session probe was aborted");
  if (show.timedOut)
    throw new Error("acpx session probe timed out reading the session");
  if (show.code !== 0)
    throw failure("sessions show", show, context.selection.id);
  const session = records(show.stdout).at(-1);
  if (!session) {
    throw new Error("acpx sessions show returned no session record");
  }
  const options = configOptions(session);
  const modelOption = options.find(
    (option) => option.category === "model" || option.id === "model",
  );
  const available = modelOption ? optionValues(modelOption) : [];
  const current = modelOption?.currentValue;
  if (
    modelOption &&
    !available.includes(context.selection.id) &&
    current !== context.selection.id
  ) {
    return unlistedProbe(context.selection, available);
  }
  const effortId = context.config.effort?.configId;
  const effortOption = effortId
    ? options.find((option) => option.id === effortId)
    : undefined;
  return {
    listed: true,
    available,
    effort: effortOption ? optionValues(effortOption) : null,
    ...effortField(context.selection),
  };
}

/** Closes the created session, collecting its failure instead of throwing. */
async function closeSession(context: ProbeContext): Promise<unknown[]> {
  try {
    const close = await runProbeCommand(
      context.runtime,
      context.config,
      [...context.globals, ...context.agent, "sessions", "close", context.name],
      context.cwd,
      context.seam,
      context.route,
    );
    if (close.aborted || close.timedOut || close.code !== 0) {
      return [failure("sessions close", close, context.selection.id)];
    }
    return [];
  } catch (err) {
    return [err];
  }
}

/** Ends the probe's seam, collecting its failure like the other cleanup steps. */
async function closeSeam(seam: AcpxSeam): Promise<unknown[]> {
  try {
    await seam.end();
    return [];
  } catch (err) {
    return [err];
  }
}

/** Removes the throwaway cwd, collecting its failure instead of throwing. */
async function removeCwd(cwd: string): Promise<unknown[]> {
  try {
    await fs.promises.rm(cwd, { recursive: true, force: true });
    return [];
  } catch (err) {
    return [err];
  }
}

/** Only a missing credential is a config fault; every other auth failure is transient. */
const MISSING_CREDENTIAL = /missing credentials?|no credentials?/i;

/** The auth refusal a probe process named, when it named one. */
function authRejected(
  result: ProbeProcessResult,
  model: string,
): AuthProbe | undefined {
  const text = probeFailureText(result);
  const stop = classifyErrorText(text);
  if (stop?.kind !== "infra" || stop.cause !== "auth") return undefined;
  return {
    ok: false,
    details: stop.details ?? `auth rejected for model "${model}"`,
    fault: MISSING_CREDENTIAL.test(text) ? "config" : "transient",
  };
}

const STARTUP_FAILURE =
  /ENOENT|command not found|not found on PATH|not recognized as an internal or external command|failed to (?:launch|spawn|start)|cannot (?:launch|spawn|start)|exited before initialize|before initialize completed|startup (?:failed|timed out)|timed out before (?:initialize|session\/new) completed/i;

/** A downstream launcher/adapter that never started is a missing prerequisite, not transient auth. */
function prerequisiteRejected(
  result: ProbeProcessResult,
): AuthProbe | undefined {
  const text = probeFailureText(result);
  if (!STARTUP_FAILURE.test(text)) return undefined;
  return {
    ok: false,
    details: text,
    fault: "config",
  };
}

/**
 * One throwaway session for an acpx model, proving it is selectable. Preflight
 * makes no live model calls: `sessions new` carries `--model`, so an agent
 * that cannot serve the model refuses here. A timeout or a non-auth failure
 * leaves the leg unproven rather than refusing one the probe could not judge;
 * only a classified auth error refuses it. Credentials are proven by the
 * first real turn, whose chain falls back when they fail.
 */
export async function probeAcpxAuth(
  runtime: AcpxRuntime,
  config: AcpxRunConfig,
  model: ModelRef,
): Promise<AuthProbe> {
  const selection = acpxModel(config, model);
  const route = await resolveAcpxAgentRoute(config);
  const cwd = makeLaunchScratchDir("preflight-acpx-auth-");
  const seam = new AcpxSeam(cwd);
  const context: ProbeContext = {
    runtime,
    config,
    selection,
    globals: acpxGlobalArgs(config, cwd),
    agent: route.selection,
    route,
    name: `${runtime.id}-preflight-auth-${randomUUID()}`,
    cwd,
    seam,
  };
  let created = false;
  let outcome: AuthProbe | undefined;
  let probeFailure: unknown;
  try {
    const create = await runProbeCommand(
      runtime,
      config,
      createSessionArgs(context),
      cwd,
      seam,
      route,
    );
    if (create.aborted) throw new Error("acpx auth probe was aborted");
    if (create.timedOut)
      throw new Error("acpx auth probe timed out creating a session");
    if (create.code !== 0) {
      outcome =
        authRejected(create, selection.id) ?? prerequisiteRejected(create);
      if (!outcome) throw failure("sessions new", create, selection.id);
    } else {
      created = true;
      outcome = { ok: true };
    }
  } catch (err) {
    probeFailure = err;
  }

  const cleanupFailures = created ? await closeSession(context) : [];
  cleanupFailures.push(...(await closeSeam(seam)));
  cleanupFailures.push(...(await removeCwd(cwd)));

  const failures = [
    ...(probeFailure === undefined ? [] : [probeFailure]),
    ...cleanupFailures,
  ];
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    throw new AggregateError(
      failures,
      "acpx auth probe and cleanup both failed",
    );
  }
  if (!outcome) throw new Error("acpx auth probe returned no result");
  return outcome;
}

/**
 * One no-prompt ACP session for an acpx model. Session creation applies
 * `--model`; the local session record then exposes the live model list and the
 * config option values for that model. The session is closed in the same call,
 * and the throwaway cwd is removed either way.
 */
export async function probeAcpxModel(
  runtime: AcpxRuntime,
  config: AcpxRunConfig,
  model: ModelRef,
): Promise<ModelProbe> {
  const selection = acpxModel(config, model);
  const route = await resolveAcpxAgentRoute(config);
  const cwd = makeLaunchScratchDir("preflight-acpx-");
  const seam = new AcpxSeam(cwd);
  const context: ProbeContext = {
    runtime,
    config,
    selection,
    globals: acpxGlobalArgs(config, cwd),
    agent: route.selection,
    route,
    name: `${runtime.id}-preflight-${randomUUID()}`,
    cwd,
    seam,
  };
  let created = false;
  let outcome: ModelProbe | undefined;
  let probeFailure: unknown;
  try {
    const create = await runProbeCommand(
      runtime,
      config,
      createSessionArgs(context),
      cwd,
      seam,
      route,
    );
    if (create.aborted) throw new Error("acpx session probe was aborted");
    if (create.timedOut)
      throw new Error("acpx session probe timed out creating a session");
    if (create.code !== 0) {
      outcome = rejectedCreate(context, create);
    } else {
      created = true;
      outcome = await readSession(context);
    }
  } catch (err) {
    probeFailure = err;
  }

  const cleanupFailures = created ? await closeSession(context) : [];
  cleanupFailures.push(...(await closeSeam(seam)));
  cleanupFailures.push(...(await removeCwd(cwd)));

  const failures = [
    ...(probeFailure === undefined ? [] : [probeFailure]),
    ...cleanupFailures,
  ];
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    throw new AggregateError(
      failures,
      "acpx session probe and cleanup both failed",
    );
  }
  if (!outcome) throw new Error("acpx session probe returned no result");
  return outcome;
}
