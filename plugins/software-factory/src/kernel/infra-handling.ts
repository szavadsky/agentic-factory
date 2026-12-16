/**
 * Executes the infra verdict's prescribed handling once per incident. The
 * goal-scoped state under the kernel records root carries what a relaunch must
 * remember: an incident that already spent its handling escalates instead of
 * looping, `ignore` keeps its gates advisory for the rest of the goal, and
 * `stop-task-types` keeps its types out of dispatch. Host-fault (gate-start) incidents are slugless and their decided handling is replayed per task from the launch epoch cache (see infra-fingerprint) instead of recording or forwarding again.
 */
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { isENOENT } from "../core/fs.js";
import { KeyedMutex } from "../core/mutex.js";
import { writeYamlAtomic } from "../core/records/io.js";
import { parseRecord } from "./findings.js";
import { infraStopCause } from "./infra-gates.js";
import {
  getHostVerdict,
  hostFaultFingerprint,
  rememberHostVerdict,
} from "./infra-fingerprint.js";
import type { HostFaultVerdict } from "./infra-fingerprint-types.js";
import {
  execute,
  executeCachedHostHandling,
  fixTarget,
} from "./infra-handling-execute.js";
import type {
  ApplyOptions,
  Decision,
  HandlingResult,
} from "./infra-handling-types.js";
import { infraIncidentHandlingSchema } from "./infra-types.js";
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

/** Serializes one host fingerprint's first application across concurrent adjudications. */
const hostApplies = new KeyedMutex();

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

/** The same incident keeps this id across launches and verdicts. */
function incidentId(
  source: InfraIncidentSource,
  slug: string | undefined,
  gates: readonly string[],
  cause: string,
  fingerprint?: string,
): string {
  if (fingerprint) return `host|${fingerprint}`;
  return [
    source,
    slug ?? "-",
    [...new Set(gates)].sort().join(","),
    cause,
  ].join("|");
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

/**
 * The one point an `infra` verdict becomes kernel action. The incident is
 * recorded before its handling runs, so a crash mid-handling escalates on the
 * next adjudication instead of looping.
 */
export async function applyInfraHandling(
  opts: ApplyOptions,
): Promise<HandlingResult> {
  const fingerprint = hostFaultFingerprint(opts.red);
  if (!fingerprint) return applyInfraHandlingOnce(opts);
  const file = infraHandlingPath(opts.runtime.paths.recordsDir);
  return hostApplies.runExclusive(`${file}|${fingerprint}`, () =>
    applyInfraHandlingOnce(opts, fingerprint),
  );
}

async function applyInfraHandlingOnce(
  opts: ApplyOptions,
  fingerprint?: string,
): Promise<HandlingResult> {
  const state = stateOf(opts.runtime);
  const gates = [...new Set(opts.red.map((check) => check.name))].sort();
  const cause = infraStopCause(opts.red);
  const id = incidentId(opts.source, opts.slug, gates, cause, fingerprint);
  if (fingerprint) {
    const cached = getHostVerdict(opts.runtime, fingerprint);
    if (cached?.handling) {
      return executeCachedHostHandling(opts, cached, gates);
    }
  }
  const decision = await decide(opts, state, id);
  const taskTypes = [...new Set(opts.incident.taskTypes ?? [])];
  remember(state, {
    id,
    handling: decision.handling,
    source: opts.source,
    ...(opts.slug !== undefined && !fingerprint ? { slug: opts.slug } : {}),
    gates,
    cause,
    at: new Date().toISOString(),
  });
  if (fingerprint) {
    const existing = getHostVerdict(opts.runtime, fingerprint);
    const verdict: HostFaultVerdict = existing ?? {
      fingerprint,
      incident: opts.incident,
    };
    verdict.handling = decision.handling;
    if (decision.reason !== undefined) verdict.reason = decision.reason;
    if (decision.handling === "escalate") verdict.concernForwarded = true;
    rememberHostVerdict(opts.runtime, verdict);
  }
  if (decision.handling === "ignore") {
    for (const gate of gates) state.advisoryGates.add(gate);
  }
  if (decision.handling === "stop-task-types") {
    for (const type of taskTypes) state.blockedTaskTypes.add(type);
  }
  await saveInfraHandling(opts.runtime, state);
  return execute(opts, decision, gates, taskTypes);
}
