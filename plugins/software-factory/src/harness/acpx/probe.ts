/** Pre-flight questions one throwaway, no-prompt acpx session answers. */

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { parseJsonLine } from "../../core/json.js";
import { makeLaunchScratchDir } from "../../core/launch-scratch.js";
import { scrubSecrets } from "../details.js";
import type { AuthProbe, ModelProbe, ModelRef } from "../types.js";
import { classifyErrorText } from "./classify.js";
import type { AcpxRunConfig } from "./config.js";
import { acpxModel } from "./model.js";
import {
  probeTimeout,
  runProbeCommand,
  withProbeSlot,
} from "./probe-command.js";
import { resolveAcpxAgentRoute } from "./raw-route.js";
import { preparedConfig } from "./run-config.js";
import { AcpxSeam } from "./turn/seam.js";
import { type AcpxRuntime, acpxGlobalArgs } from "./turn.js";
import type { AcpxAgentRoute, ProbeProcessResult } from "./types.js";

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

/** The probe's model selection; empty starts the agent on its own choice. */
interface ProbeSelection {
  id?: string;
  effort?: string;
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
  selection: ProbeSelection;
  globals: string[];
  agent: string[];
  route: AcpxAgentRoute;
  name: string;
  cwd: string;
  seam: AcpxSeam;
}

/** The probe's optional effort field, absent when the model names none. */
function effortField(selection: ProbeSelection): {
  modelEffort?: string;
} {
  return selection.effort === undefined
    ? {}
    : { modelEffort: selection.effort };
}

function unlistedProbe(
  selection: ProbeSelection,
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
  const { id } = context.selection;
  return [
    ...context.globals,
    ...(id === undefined ? [] : ["--model", id]),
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

/** The live session record's config options: its models and its effort levels. */
async function readOptions(context: ProbeContext): Promise<{
  model?: Record<string, unknown>;
  effort?: Record<string, unknown>;
}> {
  const show = await runProbeCommand(
    context.runtime,
    context.config,
    [...context.globals, ...context.agent, "sessions", "show", context.name],
    context.cwd,
    context.seam,
    context.route,
  );
  if (show.aborted) throw new Error("acpx session probe was aborted");
  if (show.timedOut) throw probeTimeout("session probe", "reading the session");
  if (show.code !== 0)
    throw failure("sessions show", show, context.selection.id);
  const session = records(show.stdout).at(-1);
  if (!session) {
    throw new Error("acpx sessions show returned no session record");
  }
  const options = configOptions(session);
  const effortId = context.config.effort?.configId;
  return {
    model: options.find(
      (option) => option.category === "model" || option.id === "model",
    ),
    effort: effortId
      ? options.find((option) => option.id === effortId)
      : undefined,
  };
}

/** Reads the live session record into the probe outcome. */
async function readSession(context: ProbeContext): Promise<ModelProbe> {
  const { id } = context.selection;
  const options = await readOptions(context);
  const available = options.model ? optionValues(options.model) : [];
  if (
    options.model &&
    id !== undefined &&
    !available.includes(id) &&
    options.model.currentValue !== id
  ) {
    return unlistedProbe(context.selection, available);
  }
  return {
    listed: true,
    available,
    effort: options.effort ? optionValues(options.effort) : null,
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

/** Runs one cleanup step, collecting its failure instead of throwing. */
async function cleanup(step: () => Promise<unknown>): Promise<unknown[]> {
  try {
    await step();
    return [];
  } catch (err) {
    return [err];
  }
}

function removeCwd(cwd: string): Promise<unknown[]> {
  return cleanup(() => fs.promises.rm(cwd, { recursive: true, force: true }));
}

/** The probe's binding and route in `cwd`, removing the scratch dir when either fails. */
async function prepareProbe(
  runtime: AcpxRuntime,
  config: AcpxRunConfig,
  cwd: string,
): Promise<{ config: AcpxRunConfig; route: AcpxAgentRoute }> {
  try {
    const prepared = await preparedConfig(runtime, config, cwd, {
      probe: true,
    });
    return {
      config: prepared,
      route: await resolveAcpxAgentRoute(prepared, { cwd, probe: true }),
    };
  } catch (error) {
    const failures = await removeCwd(cwd);
    if (failures.length > 0) {
      throw new AggregateError(
        [error, ...failures],
        "acpx probe route resolution and cwd cleanup both failed",
      );
    }
    throw error;
  }
}

/**
 * Creates one throwaway session, reads the answer from it, and closes the
 * session, the seam and the scratch cwd either way. `answer` gets the creation
 * result: a refused creation is an answer too.
 */
async function askSession<T>(
  runtime: AcpxRuntime,
  config: AcpxRunConfig,
  selection: ProbeSelection,
  question: "session" | "auth" | "alias",
  answer: (context: ProbeContext, create: ProbeProcessResult) => Promise<T>,
): Promise<T> {
  const cwd = makeLaunchScratchDir(`preflight-acpx-${question}-`);
  const prepared = await prepareProbe(runtime, config, cwd);
  const context: ProbeContext = {
    runtime,
    config: prepared.config,
    selection,
    globals: acpxGlobalArgs(prepared.config, cwd),
    agent: prepared.route.selection,
    route: prepared.route,
    name: `${runtime.id}-preflight-${question}-${randomUUID()}`,
    cwd,
    seam: new AcpxSeam(cwd),
  };
  let created = false;
  let outcome: { value: T } | undefined;
  const failures: unknown[] = [];
  try {
    const create = await runProbeCommand(
      runtime,
      context.config,
      createSessionArgs(context),
      cwd,
      context.seam,
      context.route,
    );
    if (create.aborted) throw new Error(`acpx ${question} probe was aborted`);
    if (create.timedOut)
      throw probeTimeout(`${question} probe`, "creating a session");
    created = create.code === 0;
    outcome = { value: await answer(context, create) };
  } catch (err) {
    failures.push(err);
  }
  if (created) failures.push(...(await closeSession(context)));
  failures.push(...(await cleanup(() => context.seam.end())));
  failures.push(...(await removeCwd(cwd)));
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    throw new AggregateError(
      failures,
      `acpx ${question} probe and cleanup both failed`,
    );
  }
  if (!outcome) throw new Error(`acpx ${question} probe returned no result`);
  return outcome.value;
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
export function probeAcpxAuth(
  runtime: AcpxRuntime,
  config: AcpxRunConfig,
  model: ModelRef,
): Promise<AuthProbe> {
  const selection = acpxModel(config, model);
  return withProbeSlot(() =>
    askSession(runtime, config, selection, "auth", async (_, create) => {
      if (create.code === 0) return { ok: true };
      const refused =
        authRejected(create, selection.id) ?? prerequisiteRejected(create);
      if (!refused) throw failure("sessions new", create, selection.id);
      return refused;
    }),
  );
}

/**
 * One no-prompt ACP session for an acpx model. Session creation applies
 * `--model`; the local session record then exposes the live model list and the
 * config option values for that model.
 */
export function probeAcpxModel(
  runtime: AcpxRuntime,
  config: AcpxRunConfig,
  model: ModelRef,
): Promise<ModelProbe> {
  return withProbeSlot(() =>
    askSession(
      runtime,
      config,
      acpxModel(config, model),
      "session",
      async (context, create) =>
        create.code === 0
          ? await readSession(context)
          : rejectedCreate(context, create),
    ),
  );
}

/** The model and effort a session starts on when nothing selects one. */
export function probeAcpxDefault(
  runtime: AcpxRuntime,
  config: AcpxRunConfig,
): Promise<ModelRef> {
  return withProbeSlot(() =>
    askSession(runtime, config, {}, "alias", async (context, create) => {
      if (create.code !== 0) throw failure("sessions new", create);
      const { model, effort } = await readOptions(context);
      if (typeof model?.currentValue !== "string") {
        throw new Error("acpx session record names no current model");
      }
      return {
        id: model.currentValue,
        ...(typeof effort?.currentValue === "string"
          ? { effort: effort.currentValue }
          : {}),
      };
    }),
  );
}
