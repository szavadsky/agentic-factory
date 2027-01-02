/**
 * Raw process-layer flow normalization: step library references, `extends`,
 * retired fields and the legacy special step ids an earlier config named
 * resolve/checks/stopped-task-settler. The canonical flow schema validates the
 * result; no runtime code reads these retired shapes.
 */

import { DEFAULT_CHANGE_REQUESTS } from "../change-request-default.js";
import {
  asObject,
  entryId,
  mergePlain,
  translateRetiredStep,
} from "./flow-merge.js";
import type { Raw } from "./flow-merge-types.js";

/** The retired flow-level settler config, readable from earlier configs. */
const STOPPED_TASK_SETTLER_KEY = "stopped-task-settler";

/** One step entry from a flow list or library reference, fully resolved. */
function resolveStepEntry(
  entry: unknown,
  library: Raw,
  seen: readonly string[] = [],
): Raw | undefined {
  if (typeof entry === "string") {
    const base = asObject(library[entry]);
    if (!base) return { id: entry };
    const resolved = resolveStepEntry({ ...base, id: entry }, library, [
      ...seen,
      entry,
    ]);
    return resolved;
  }
  const own = asObject(entry);
  if (!own) return undefined;
  if (own.enabled === false) return undefined;
  const { extends: parent, enabled: _enabled, ...fields } = own;
  let base: Raw = {};
  if (typeof parent === "string") {
    if (seen.includes(parent)) return { ...fields, id: fields.id ?? parent };
    const parentDef = asObject(library[parent]);
    if (parentDef) {
      const inherited = resolveStepEntry(
        { ...parentDef, id: parent },
        library,
        [...seen, parent],
      );
      base = inherited ?? {};
    } else {
      base = { id: parent };
    }
  }
  const merged = mergePlain(base, fields) as Raw;
  const id = typeof fields.id === "string" ? fields.id : (base.id ?? parent);
  if (typeof id === "string") merged.id = id;
  return normalizeRetiredStepFields(merged);
}

function normalizeRetiredStepFields(step: Raw): Raw {
  const out: Raw = { ...step };
  // The retired `changeRequests` bound reads as `changes.max`.
  if (out.changeRequests !== undefined && out.changes === undefined) {
    out.changes = { max: out.changeRequests };
  }
  delete out.changeRequests;
  return out;
}

/** A step with the retired `changes`/`changeRequests` bound as one value. */
function changeMaxOf(step: Raw): number | undefined {
  const changes = asObject(step.changes);
  const max = changes?.max;
  if (typeof max === "number") return max;
  return typeof step.changeRequests === "number"
    ? step.changeRequests
    : undefined;
}

function withChangeMax(step: Raw, max: number): Raw {
  const changes = asObject(step.changes);
  return { ...step, changes: { ...(changes ?? {}), max } };
}

/** The step a settler without an own alias borrows: a configured review step, else the first configured step. */
function borrowedStepOf(steps: readonly Raw[]): Raw | undefined {
  const runsAgent = (step: Raw): boolean =>
    step.role !== undefined || step.alias !== undefined;
  return (
    steps.find((step) => step.review === true && runsAgent(step)) ??
    steps.find(runsAgent)
  );
}

function legacySettlerStep(
  borrowed: Raw | undefined,
  config: Raw | undefined,
): Raw {
  const alias =
    typeof config?.alias === "string"
      ? config.alias
      : typeof borrowed?.alias === "string"
        ? borrowed.alias
        : undefined;
  const role =
    config?.alias === undefined &&
    typeof borrowed?.role === "string" &&
    borrowed.role.length > 0
      ? borrowed.role
      : undefined;
  const max =
    typeof config?.changeRequests === "number"
      ? config.changeRequests
      : DEFAULT_CHANGE_REQUESTS;
  return {
    id: "stopped-task-settler",
    prompt: "stopped-task-settler",
    ...(alias !== undefined ? { alias } : {}),
    ...(role !== undefined ? { role } : {}),
    review: true,
    deliverable: "verdict",
    changes: { max },
  };
}

const TARGET_KEYS = ["conflict", "red", "stuck"] as const;

function normalizeConflictStep(step: Raw): Raw {
  // Earlier configs named the conflict turn by this step id. The retired
  // stock prompt was `steward`; the turn's prompt is `resolve`.
  return step.prompt === "steward" ? { ...step, prompt: "resolve" } : step;
}

function isLegacyChecksStep(step: Raw, legacy: boolean): boolean {
  return (
    legacy &&
    step.id === "checks" &&
    step.prompt === undefined &&
    step.alias === undefined &&
    step.role === undefined
  );
}

/** Splits retired special steps out of the flow's normal step order. */
function splitFlowSteps(
  rawSteps: readonly unknown[],
  library: Raw,
  legacy: boolean,
): { normal: Raw[]; conflictStep?: Raw; checksMax?: number } {
  const normal: Raw[] = [];
  let conflictStep: Raw | undefined;
  let checksMax: number | undefined;
  for (const entry of rawSteps) {
    const step = resolveStepEntry(entry, library);
    if (!step) continue;
    if (legacy && step.id === "resolve") {
      conflictStep = normalizeConflictStep(step);
      continue;
    }
    if (isLegacyChecksStep(step, legacy)) {
      checksMax = changeMaxOf(step);
      continue;
    }
    normal.push(step);
  }
  return { normal, conflictStep, checksMax };
}

function dropScopedDefaults(
  combinedOn: Raw,
  flowOn: Raw,
  normalIds: ReadonlySet<string>,
  library: Raw,
  knownIds: ReadonlySet<string>,
): void {
  for (const key of TARGET_KEYS) {
    if (flowOn[key] !== undefined) continue;
    const inherited = combinedOn[key];
    if (typeof inherited !== "string") continue;
    if (normalIds.has(inherited) || Object.hasOwn(library, inherited)) continue;
    if (knownIds.has(inherited)) delete combinedOn[key];
  }
}

function applyStuckTarget(
  combinedOn: Raw,
  flow: Raw,
  flowOn: Raw,
  legacy: boolean,
  normal: readonly Raw[],
): void {
  const retiredSettler = asObject(flow[STOPPED_TASK_SETTLER_KEY]);
  if (retiredSettler !== undefined && flowOn.stuck === undefined) {
    combinedOn.stuck = legacySettlerStep(
      borrowedStepOf(normal),
      retiredSettler,
    );
  } else if (combinedOn.stuck === undefined && legacy) {
    combinedOn.stuck = legacySettlerStep(borrowedStepOf(normal), undefined);
  }
}

function buildCombinedOn(
  flow: Raw,
  flowOn: Raw,
  topOn: Raw,
  library: Raw,
  normalIds: ReadonlySet<string>,
  knownIds: ReadonlySet<string>,
  legacy: boolean,
  conflictStep: Raw | undefined,
  normal: readonly Raw[],
): Raw {
  const combinedOn: Raw = { ...topOn, ...flowOn };
  dropScopedDefaults(combinedOn, flowOn, normalIds, library, knownIds);
  if (legacy && conflictStep !== undefined && flowOn.conflict === undefined) {
    combinedOn.conflict = conflictStep;
  }
  applyStuckTarget(combinedOn, flow, flowOn, legacy, normal);
  return combinedOn;
}

function resolveTarget(
  target: unknown,
  library: Raw,
  normalIds: ReadonlySet<string>,
): unknown {
  if (typeof target === "string") {
    if (normalIds.has(target)) return target;
    if (!Object.hasOwn(library, target)) return target;
    return resolveStepEntry(target, library) ?? target;
  }
  const own = asObject(target);
  if (!own) return target;
  // An object without a prompt patches the library step it names, as a `steps`
  // override does.
  const patches =
    own.extends === undefined &&
    own.prompt === undefined &&
    typeof own.id === "string" &&
    Object.hasOwn(library, own.id);
  const entry = patches ? { ...own, extends: own.id } : own;
  return resolveStepEntry(entry, library) ?? target;
}

function resolveTargets(
  combinedOn: Raw,
  library: Raw,
  normalIds: ReadonlySet<string>,
): Raw {
  const targets: Raw = {};
  for (const [key, value] of Object.entries(combinedOn)) {
    if (value !== undefined)
      targets[key] = resolveTarget(value, library, normalIds);
  }
  return targets;
}

/**
 * An object target naming a flow step patches that step by id, as a `steps`
 * entry would; its fields are never dropped in favor of the step it names.
 */
function patchTargetSteps(combinedOn: Raw, normal: Raw[], library: Raw): void {
  for (const key of TARGET_KEYS) {
    const target = asObject(combinedOn[key]);
    if (!target) continue;
    const id = entryId(target);
    const index = normal.findIndex((step) => step.id === id);
    if (index < 0) continue;
    const { extends: parent, ...own } = target;
    const patch =
      parent === undefined || parent === id
        ? translateRetiredStep(own)
        : resolveStepEntry(target, library);
    if (patch !== undefined)
      normal[index] = mergePlain(normal[index], patch) as Raw;
    combinedOn[key] = id;
  }
}

/** Resolves one flow's step entries and targets into the canonical shape. */
function normalizeFlow(
  rawFlow: unknown,
  library: Raw,
  topOn: Raw,
  knownIds: ReadonlySet<string>,
): unknown {
  const source = Array.isArray(rawFlow)
    ? { steps: rawFlow }
    : asObject(rawFlow);
  if (!source) return rawFlow;
  const flow: Raw = { ...source };
  const rawSteps = Array.isArray(flow.steps) ? flow.steps : [];
  const flowOn = asObject(flow.on) ?? {};
  // Legacy special step ids belong to a flow that names no targets of its own;
  // top-level defaults do not make an earlier flow config canonical.
  const legacy = flow.on === undefined;
  const { normal, conflictStep, checksMax } = splitFlowSteps(
    rawSteps,
    library,
    legacy,
  );
  if (legacy && checksMax !== undefined && normal[0] !== undefined) {
    normal[0] = withChangeMax(normal[0], checksMax);
  }
  const normalIds = new Set(
    normal
      .map((step) => step.id)
      .filter((id): id is string => typeof id === "string"),
  );
  const combinedOn = buildCombinedOn(
    flow,
    flowOn,
    topOn,
    library,
    normalIds,
    knownIds,
    legacy,
    conflictStep,
    normal,
  );
  patchTargetSteps(combinedOn, normal, library);
  const targets = resolveTargets(combinedOn, library, normalIds);
  flow.steps = normal;
  if (Object.keys(targets).length > 0) flow.on = targets;
  else delete flow.on;
  delete flow[STOPPED_TASK_SETTLER_KEY];
  return flow;
}

/** Every step id the layer names, used to scope top-level target defaults. */
function collectKnownStepIds(rawFlows: Raw, library: Raw): Set<string> {
  const known = new Set(Object.keys(library));
  for (const flow of Object.values(rawFlows)) {
    const source = Array.isArray(flow) ? { steps: flow } : asObject(flow);
    const rawSteps = Array.isArray(source?.steps) ? source.steps : [];
    for (const entry of rawSteps) {
      const id = entryId(entry);
      if (id !== undefined) known.add(id);
    }
  }
  return known;
}

function normalizeFlows(rawFlows: Raw, library: Raw, topOn: Raw): Raw {
  const knownIds = collectKnownStepIds(rawFlows, library);
  const flows: Raw = {};
  for (const [name, flow] of Object.entries(rawFlows)) {
    flows[name] = normalizeFlow(flow, library, topOn, knownIds);
  }
  return flows;
}

/**
 * Resolves the raw process layer into the canonical flow shape: top-level
 * `steps` is a step library by id, `extends` inherits a parent step, flow
 * step lists may name ids or inline steps, and `on` names the trouble target
 * steps. The library and the top-level defaults are consumed here.
 */
export function normalizeProcessData(data: unknown): unknown {
  const root = asObject(data);
  if (!root) return data;
  const rawLibrary = root.steps;
  const rawTopOn = root.on;
  const library = asObject(rawLibrary) ?? {};
  const topOn = asObject(rawTopOn) ?? {};
  const rawFlows = asObject(root.flows);
  const out: Raw = { ...root };
  if (rawFlows) out.flows = normalizeFlows(rawFlows, library, topOn);
  // Valid library and default on blocks are consumed; malformed ones stay so
  // the strict process schema reports them.
  if (asObject(rawLibrary)) delete out.steps;
  if (rawTopOn === undefined || asObject(rawTopOn)) delete out.on;
  return out;
}
