/**
 * Executes the infra verdict's prescribed handling once per incident. The
 * goal-scoped state under the kernel records root carries what a relaunch must
 * remember: an incident that already spent its handling escalates instead of
 * looping, `ignore` keeps its gates advisory for the rest of the goal, and
 * `stop-task-types` keeps its types out of dispatch.
 */
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { CheckResult } from "../core/checks/types.js";
import { recordedConcernId } from "../core/concerns.js";
import { isENOENT } from "../core/fs.js";
import { KeyedMutex } from "../core/mutex.js";
import { writeYamlAtomic } from "../core/records/io.js";
import { makeCause } from "./cause.js";
import { loadConfigs, repoTarget, toLimits } from "./config.js";
import { reloadConfigsIfChanged } from "./config-reload.js";
import { parseRecord } from "./findings.js";
import { latchFailedTier, resolveTurn } from "./flow-context.js";
import { resolveRoleAlias } from "./role-alias.js";
import type { TurnTarget } from "./flow-types.js";
import { isInfraCheck, newGateFailures, runGates } from "./gates.js";
import {
  clearInfraStamps,
  infraStopCause,
  infraStopDetails,
  markInfraGates,
} from "./infra-gates.js";
import {
  infraIncidentHandlingSchema,
  type InfraAdjudicationResult,
  type InfraHandling,
  type InfraIncident,
} from "./infra-types.js";
import { loadPrompts } from "./prompts.js";
import { scriptMeta } from "./record.js";
import type {
  InfraHandlingState,
  InfraIncidentApplication,
  InfraIncidentSource,
  KernelRuntime,
  TaskFile,
} from "./types.js";

const STATE_FILE = "infra-handling.yaml";

/** A state file that does not parse: the path names it. */
export class InfraHandlingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InfraHandlingError";
  }
}

const incidentSchema = z
  .object({
    id: z.string().min(1),
    handling: infraIncidentHandlingSchema,
    source: z.enum(["checks", "merge-checks", "goal-head"]),
    slug: z.string().min(1).optional(),
    gates: z.array(z.string().min(1)),
    cause: z.string().min(1),
    at: z.string().min(1),
  })
  .strict();

const stateSchema = z
  .object({
    incidents: z.array(incidentSchema).default([]),
    advisoryGates: z.array(z.string().min(1)).default([]),
    blockedTaskTypes: z.array(z.string().min(1)).default([]),
  })
  .strict();

/** Writers per file: two adjudications never overwrite each other's incidents. */
const writes = new KeyedMutex();

export function infraHandlingPath(recordsDir: string): string {
  return path.join(recordsDir, STATE_FILE);
}

function emptyState(): InfraHandlingState {
  return {
    incidents: [],
    advisoryGates: new Set(),
    blockedTaskTypes: new Set(),
  };
}

/**
 * The goal's handling state. A missing file is an empty state; an unreadable
 * or malformed one names the file rather than silently dropping decisions.
 */
export async function loadInfraHandling(
  recordsDir: string,
): Promise<InfraHandlingState> {
  const file = infraHandlingPath(recordsDir);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (isENOENT(err)) return emptyState();
    throw new InfraHandlingError(`${file}: ${(err as Error).message}`);
  }
  const parsed = parseRecord(text, stateSchema, { empty: {} });
  if (!parsed.ok) {
    const detail =
      parsed.kind === "yaml" ? parsed.message : parsed.findings.join("; ");
    throw new InfraHandlingError(`${file}: ${detail}`);
  }
  return {
    incidents: parsed.data.incidents,
    advisoryGates: new Set(parsed.data.advisoryGates),
    blockedTaskTypes: new Set(parsed.data.blockedTaskTypes),
  };
}

async function saveInfraHandling(
  runtime: KernelRuntime,
  state: InfraHandlingState,
): Promise<void> {
  const file = infraHandlingPath(runtime.paths.recordsDir);
  const data = {
    incidents: [...state.incidents].sort((a, b) => a.id.localeCompare(b.id)),
    advisoryGates: [...state.advisoryGates].sort(),
    blockedTaskTypes: [...state.blockedTaskTypes].sort(),
  };
  await writes.runExclusive(file, () => writeYamlAtomic(file, data));
}

function stateOf(runtime: KernelRuntime): InfraHandlingState {
  runtime.infraHandling ??= emptyState();
  return runtime.infraHandling;
}

/**
 * Whether `stop-task-types` names the task's configured type, or its kind on
 * a legacy file that declares none.
 */
export function taskTypeBlocked(
  runtime: KernelRuntime,
  task: TaskFile,
): boolean {
  const blocked = runtime.infraHandling?.blockedTaskTypes;
  if (!blocked || blocked.size === 0) return false;
  return task.type !== undefined
    ? blocked.has(task.type)
    : blocked.has(task.kind);
}

interface ApplyOptions {
  runtime: KernelRuntime;
  iteration: number;
  source: InfraIncidentSource;
  slug?: string;
  worktree: string;
  checks: CheckResult[];
  red: readonly CheckResult[];
  incident: InfraIncident;
  preexisting: ReadonlySet<string>;
}

interface HandlingResult {
  checks: CheckResult[];
  infra?: InfraAdjudicationResult["infra"];
}

interface Decision {
  handling: InfraHandling;
  reason?: string;
  /** The fix step's target when `fallback` can move it. */
  target?: TurnTarget;
}

/** The same incident keeps this id across launches and verdicts. */
function incidentId(
  source: InfraIncidentSource,
  slug: string | undefined,
  gates: readonly string[],
  cause: string,
): string {
  return [
    source,
    slug ?? "-",
    [...new Set(gates)].sort().join(","),
    cause,
  ].join("|");
}

/** `fallback` moves the task's fix step; its first configured agent step owns it. */
async function fixTarget(
  runtime: KernelRuntime,
  slug: string,
): Promise<TurnTarget | undefined> {
  const task = await runtime.store.readTask(slug);
  if (!task) return undefined;
  reloadConfigsIfChanged(runtime);
  const step = runtime.configs.process.flows[task.flow]?.steps.find(
    (candidate) =>
      candidate.prompt !== undefined &&
      resolveRoleAlias(candidate, runtime.configs.run.aliases) !== undefined,
  );
  const alias = step
    ? resolveRoleAlias(step, runtime.configs.run.aliases)
    : undefined;
  if (!step?.prompt || !alias) return undefined;
  return resolveTurn(runtime, step.prompt, alias, task.tier);
}

/**
 * The handling this incident gets. A repeated incident escalates instead of
 * spending its prescribed handling again; a prescription the config cannot
 * execute (no fallback, no task types) also escalates.
 */
async function decide(
  opts: ApplyOptions,
  state: InfraHandlingState,
  id: string,
): Promise<Decision> {
  if (state.incidents.some((incident) => incident.id === id)) {
    return {
      handling: "escalate",
      reason: "this incident already spent its handling; infra never loops",
    };
  }
  const prescribed = opts.incident.handling ?? "escalate";
  if (
    prescribed === "stop-task-types" &&
    (opts.incident.taskTypes ?? []).length === 0
  ) {
    return {
      handling: "escalate",
      reason: "stop-task-types named no task types",
    };
  }
  if (prescribed !== "fallback") return { handling: prescribed };
  const target = opts.slug
    ? await fixTarget(opts.runtime, opts.slug)
    : undefined;
  if (!target || target.tiers.length < 2) {
    return {
      handling: "escalate",
      reason: `fallback was prescribed but ${opts.slug ? `task "${opts.slug}"'s fix step` : "the goal head"} has no configured fallback`,
    };
  }
  return { handling: prescribed, target };
}

function remember(
  state: InfraHandlingState,
  entry: InfraIncidentApplication,
): void {
  const existing = state.incidents.find((incident) => incident.id === entry.id);
  if (existing) {
    existing.handling = entry.handling;
    existing.at = entry.at;
    return;
  }
  state.incidents.push(entry);
}

function stopResult(
  red: readonly CheckResult[],
  handling: string,
  extra?: string,
  reason?: string,
): NonNullable<HandlingResult["infra"]> {
  const details = [infraStopDetails(red, handling), extra, reason]
    .filter((part): part is string => part !== undefined && part.length > 0)
    .join("; ");
  return { cause: infraStopCause(red), details };
}

/** Marks only the named red gates advisory; the rest of the run is unchanged. */
function advisoryFor(
  checks: readonly CheckResult[],
  gates: ReadonlySet<string>,
): CheckResult[] {
  return checks.map((check) =>
    !check.ok && gates.has(check.name) && check.advisory !== true
      ? { ...check, advisory: true }
      : check,
  );
}

/**
 * Re-reads every config layer from the goal checkout, where the infra turn
 * wrote its fix, while the launch's paths, store, limits and run-file choice
 * stay fixed; a limit fix takes effect on the next launch.
 */
function reloadConfigs(runtime: KernelRuntime): void {
  const target =
    runtime.target?.kind === "workspace"
      ? runtime.target
      : repoTarget(runtime.paths.goalCheckout);
  const launch = runtime.configs;
  const limits = runtime.limits;
  const configs = loadConfigs(target, {
    ...(launch.files?.run ? { runConfigPath: launch.files.run } : {}),
    iterations: limits.iterations,
    planCheckRounds: limits.planCheckRounds,
    onInfra: launch.run.onInfra,
    ...(limits.launchWallMs !== undefined
      ? { wallMinutes: limits.launchWallMs / 60_000 }
      : {}),
    ...(limits.usd !== undefined ? { usd: limits.usd } : {}),
    ...(limits.subscriptionUse !== undefined
      ? { subscriptionUse: limits.subscriptionUse }
      : {}),
  });
  runtime.configs = configs;
  runtime.limits = toLimits(configs);
  runtime.prompts = loadPrompts(configs.process, target, {
    goalDir: runtime.paths.goalDir,
    aliases: configs.run.aliases,
    run: configs.run,
    runConfigPath: configs.files?.run,
    repo: configs.repo,
  });
}

/** `retry`: reload the fixed config, then run the failing gates once more. */
async function retryAfterFix(opts: ApplyOptions): Promise<HandlingResult> {
  const names = new Set(opts.red.map((check) => check.name));
  try {
    reloadConfigs(opts.runtime);
  } catch (err) {
    return {
      checks: opts.checks,
      infra: {
        cause: infraStopCause(opts.red),
        details: `infra verdict (retry): config still invalid: ${(err as Error).message}`,
      },
    };
  }
  const fresh = await runGates(opts.runtime, opts.worktree, { only: names });
  markInfraGates(fresh);
  const byName = new Map(fresh.map((check) => [check.name, check]));
  const checks = opts.checks.flatMap((check) => {
    if (!names.has(check.name)) return [check];
    const next = byName.get(check.name);
    return next ? [next] : [];
  });
  const red = newGateFailures(checks, opts.preexisting);
  if (red.length === 0 || !red.every(isInfraCheck)) return { checks };
  return {
    checks,
    infra: {
      cause: infraStopCause(red),
      details: infraStopDetails(red, "retry"),
    },
  };
}

/** `fallback`: latch the fix step's primary leg and let normal adjudication run on its next. */
function moveToFallback(
  opts: ApplyOptions,
  target: TurnTarget | undefined,
): HandlingResult {
  const primary = target?.tiers[0];
  if (!primary) return { checks: opts.checks };
  latchFailedTier(opts.runtime, primary);
  return {
    checks: clearInfraStamps(
      opts.checks,
      new Set(opts.red.map((check) => check.name)),
    ),
  };
}

/** `escalate`: one architect-calibrated concern the pack forwards. */
async function forwardConcern(
  opts: ApplyOptions,
  decision: Decision,
): Promise<void> {
  const gates = [...new Set(opts.red.map((check) => check.name))]
    .sort()
    .join(", ");
  const where = opts.slug ? `task "${opts.slug}"` : "the goal head";
  const why = decision.reason ? `; ${decision.reason}` : "";
  const text = `infra incident on ${where} (${opts.source}): gate ${gates} reported ${infraStopCause(opts.red)}${why}; the architect owns the next move`;
  const concern = {
    kind: "risk" as const,
    calibration: "architect" as const,
    text,
    evidence: opts.worktree,
  };
  await opts.runtime.store.appendRecord(scriptMeta(opts.iteration, "infra"), {
    ok: false,
    cause: makeCause("infra", `escalated to the architect: ${text}`),
    outcome: {
      status: "done",
      summary: `infra incident escalated: ${text}`,
      concerns: [concern],
      forward: [],
    },
  });
  // The architect owns this one: an empty hold says it blocks no task, so the
  // wave-end PM never spends a turn judging an infra escalation.
  await opts.runtime.store.mailbox.write(
    "holds",
    `${recordedConcernId(concern)}.yaml`,
    "slugs: []\ngoal: false\n",
  );
}

async function execute(
  opts: ApplyOptions,
  decision: Decision,
  gates: readonly string[],
  taskTypes: readonly string[],
): Promise<HandlingResult> {
  switch (decision.handling) {
    case "retry":
      return retryAfterFix(opts);
    case "ignore":
      return { checks: advisoryFor(opts.checks, new Set(gates)) };
    case "fallback":
      return moveToFallback(opts, decision.target);
    case "stop-task-types":
      return {
        checks: opts.checks,
        infra: stopResult(
          opts.red,
          "stop-task-types",
          `blocked task types: ${taskTypes.join(", ")}`,
          decision.reason,
        ),
      };
    case "escalate":
      await forwardConcern(opts, decision);
      return {
        checks: opts.checks,
        infra: stopResult(opts.red, "escalate", undefined, decision.reason),
      };
    case "stop":
      return {
        checks: opts.checks,
        infra: stopResult(opts.red, "stop"),
      };
  }
}

/**
 * The one point an `infra` verdict becomes kernel action. The incident is
 * recorded before its handling runs, so a crash mid-handling escalates on the
 * next adjudication instead of looping.
 */
export async function applyInfraHandling(
  opts: ApplyOptions,
): Promise<HandlingResult> {
  const state = stateOf(opts.runtime);
  const gates = [...new Set(opts.red.map((check) => check.name))].sort();
  const cause = infraStopCause(opts.red);
  const id = incidentId(opts.source, opts.slug, gates, cause);
  const decision = await decide(opts, state, id);
  const taskTypes = [...new Set(opts.incident.taskTypes ?? [])];
  remember(state, {
    id,
    handling: decision.handling,
    source: opts.source,
    ...(opts.slug !== undefined ? { slug: opts.slug } : {}),
    gates,
    cause,
    at: new Date().toISOString(),
  });
  if (decision.handling === "ignore") {
    for (const gate of gates) state.advisoryGates.add(gate);
  }
  if (decision.handling === "stop-task-types") {
    for (const type of taskTypes) state.blockedTaskTypes.add(type);
  }
  await saveInfraHandling(opts.runtime, state);
  return execute(opts, decision, gates, taskTypes);
}
