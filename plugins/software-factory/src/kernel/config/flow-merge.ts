/**
 * Layer merging of the raw process data: objects merge key by key, and a repo override's task and architect steps patch the package ones by step id.
 */

import { z } from "zod";
import { isJsonObject } from "../../core/json.js";
import type {
  ArchitectReason,
  ArchitectureFlow,
  FlowParity,
} from "../types.js";
import {
  ARCHITECT_REASONS,
  DEFAULT_ARCHITECTURE_FLOWS,
  FLOW_PARITIES,
} from "../types.js";
import {
  architectureFlowSchema,
  architectureFlowSelectorFields,
  hasDistinctStepIds,
} from "./architect-flow-schema.js";
import type { Raw } from "./flow-merge-types.js";

export function asObject(value: unknown): Raw | undefined {
  return isJsonObject(value) ? (value as Raw) : undefined;
}

export function mergePlain(base: unknown, override: unknown): unknown {
  if (override === undefined) return base;
  if (Array.isArray(base) || Array.isArray(override)) return override;
  if (isJsonObject(base) && isJsonObject(override)) {
    const out: Raw = { ...(base as Raw) };
    for (const [key, value] of Object.entries(override as Raw)) {
      out[key] = mergePlain(out[key], value);
    }
    return out;
  }
  return override;
}

export function entryId(entry: unknown): string | undefined {
  if (typeof entry === "string") return entry;
  const record = asObject(entry);
  if (!record) return undefined;
  if (typeof record.id === "string") return record.id;
  if (typeof record.extends === "string") return record.extends;
  return undefined;
}

/** An older override's `changeRequests` patches `changes.max` before layers merge. */
export function translateRetiredStep(entry: unknown): unknown {
  const rec = asObject(entry);
  if (
    rec === undefined ||
    rec.changeRequests === undefined ||
    rec.changes !== undefined
  )
    return entry;
  const { changeRequests, ...rest } = rec;
  return { ...rest, changes: { max: changeRequests } };
}

function mergeStepEntry(base: unknown, override: unknown): unknown {
  if (typeof override === "string") return override;
  const ov = asObject(translateRetiredStep(override));
  if (!ov) return override;
  if (typeof base === "string") {
    return { extends: base, ...ov };
  }
  const baseRecord = asObject(base);
  if (!baseRecord) return override;
  return mergePlain(baseRecord, ov);
}

/**
 * Merges an overlay's flow step list into the base by step id: a matching id
 * changes that step in place, a new id inserts before the next matched step
 * (else appends), and `enabled: false` switches a step off.
 */
function mergeStepLists(base: unknown[], override: unknown[]): unknown[] {
  const result = base.map((entry) => structuredClone(entry));
  const indexById = new Map<string, number>();
  result.forEach((entry, index) => {
    const id = entryId(entry);
    if (id !== undefined) indexById.set(id, index);
  });
  const newBefore = new Map<string, unknown[]>();
  const appended: unknown[] = [];
  let pending: unknown[] = [];
  for (const entry of override) {
    const id = entryId(entry);
    const index = id === undefined ? undefined : indexById.get(id);
    if (index !== undefined) {
      if (pending.length > 0) {
        const at = newBefore.get(id!) ?? [];
        at.push(...pending);
        newBefore.set(id!, at);
        pending = [];
      }
      result[index] = mergeStepEntry(result[index], entry);
    } else {
      pending.push(structuredClone(entry));
    }
  }
  appended.push(...pending);
  const out: unknown[] = [];
  result.forEach((entry) => {
    const id = entryId(entry);
    const before = id === undefined ? undefined : newBefore.get(id);
    if (before) out.push(...before);
    out.push(entry);
  });
  out.push(...appended);
  return out;
}

function mergeFlow(base: unknown, override: unknown): unknown {
  if (override === undefined) return base;
  if (base === undefined) return structuredClone(override);
  const ov = Array.isArray(override) ? { steps: override } : asObject(override);
  const baseFlow = Array.isArray(base) ? { steps: base } : asObject(base);
  if (!ov || !baseFlow) return structuredClone(override);
  const out: Raw = mergePlain(baseFlow, { ...ov, steps: undefined }) as Raw;
  if (ov.steps === undefined) {
    if (baseFlow.steps !== undefined)
      out.steps = structuredClone(baseFlow.steps);
    else delete out.steps;
    return out;
  }
  if (Array.isArray(ov.steps) && Array.isArray(baseFlow.steps)) {
    out.steps = mergeStepLists(baseFlow.steps, ov.steps);
  } else {
    out.steps = structuredClone(ov.steps);
  }
  return out;
}

/**
 * The flow a reason and parity select. Among the flows naming the reason, a
 * parity-matching flow wins over one without a parity; a reason no flow names
 * runs the `initial` flow; a config with no flow naming initial runs the
 * shipped default consult.
 */
export function selectArchitectureFlow(
  flows: readonly ArchitectureFlow[],
  reason: ArchitectReason,
  parity: FlowParity,
): ArchitectureFlow {
  const matching = flows.filter((flow) => flow.when.includes(reason));
  return (
    matching.find((flow) => flow.parity === parity) ??
    matching.find((flow) => flow.parity === undefined) ??
    matching[0] ??
    flows.find((flow) => flow.when.includes("initial")) ??
    DEFAULT_ARCHITECTURE_FLOWS[0]!
  );
}

/** What the merge needs to key an architect flow list; the layer schemas check the rest. */
const keyedFlowsSchema = z
  .array(
    z.object({
      ...architectureFlowSelectorFields,
      steps: z
        .array(z.looseObject({ id: z.string() }))
        .min(1)
        .refine(hasDistinctStepIds),
    }),
  )
  .min(1);

/** One overlay flow applied to one base flow; switched-off steps are dropped. */
function patchArchitectureFlow(
  base: ArchitectureFlow,
  patch: ArchitectureFlow,
): ArchitectureFlow {
  // `pm` ends every flow, so a new step nothing else anchors lands before it.
  const steps = patch.steps.some((step) => step.id === "pm")
    ? patch.steps
    : [...patch.steps, { id: "pm" }];
  const merged = mergeFlow(base, { ...patch, steps }) as Raw;
  return {
    ...merged,
    steps: (merged.steps as Raw[])
      .filter((step) => step.enabled !== false)
      .map(({ enabled: _enabled, ...step }) => step),
  } as unknown as ArchitectureFlow;
}

/** The flow each launch reason runs on each parity. */
type ReasonRuns = {
  reason: ArchitectReason;
  byParity: { parity: FlowParity; flow: ArchitectureFlow }[];
};

function reasonRuns(flows: readonly ArchitectureFlow[]): ReasonRuns[] {
  return ARCHITECT_REASONS.map((reason) => ({
    reason,
    byParity: FLOW_PARITIES.map((parity) => ({
      parity,
      flow: selectArchitectureFlow(flows, reason, parity),
    })),
  }));
}

/** Applies one overlay flow to every reason and parity it names. */
function applyOverlayFlow(
  runs: ReasonRuns[],
  overlay: ArchitectureFlow,
  whole: boolean,
): void {
  // Reasons that shared a base flow keep sharing its patched copy.
  const patched = new Map<ArchitectureFlow, ArchitectureFlow>();
  const targets = runs
    .filter(({ reason }) => overlay.when.includes(reason))
    .flatMap(({ byParity }) => byParity)
    .filter(
      ({ parity }) => overlay.parity === undefined || overlay.parity === parity,
    );
  for (const run of targets) {
    const next = whole
      ? overlay
      : (patched.get(run.flow) ?? patchArchitectureFlow(run.flow, overlay));
    patched.set(run.flow, next);
    run.flow = next;
  }
}

/** Folds per-reason runs back into the flow list shape. */
function flowsOf(runs: ReasonRuns[]): Raw[] {
  const grouped: {
    flow: ArchitectureFlow;
    parity: FlowParity | undefined;
    when: ArchitectReason[];
  }[] = [];
  for (const { reason, byParity } of runs) {
    const shared = byParity.every((run) => run.flow === byParity[0]!.flow);
    for (const run of shared ? byParity.slice(0, 1) : byParity) {
      const parity = shared ? undefined : run.parity;
      const group = grouped.find(
        (entry) => entry.flow === run.flow && entry.parity === parity,
      );
      if (group) group.when.push(reason);
      else grouped.push({ flow: run.flow, parity, when: [reason] });
    }
  }
  return grouped.map(({ flow, parity, when }) => {
    const { parity: _parity, ...body } = flow;
    return { ...body, when, ...(parity ? { parity } : {}) };
  });
}

/**
 * Merges an overlay's architect flows into the base. A flow that is whole on
 * its own is taken as written, as older configs state them: their step order
 * and omissions would not survive a merge by id. Any other flow patches, by
 * step id, the list each reason and parity it names would run. An overlay of
 * whole flows only, or one that cannot be keyed, replaces the base list, so the
 * merged layer's schema reports what is wrong with it.
 */
function mergeArchitectureFlows(base: unknown, override: unknown): unknown {
  if (
    !keyedFlowsSchema.safeParse(base).success ||
    !keyedFlowsSchema.safeParse(override).success
  )
    return override;
  const overlays = override as ArchitectureFlow[];
  const whole = new Set(
    overlays.filter((flow) => architectureFlowSchema.safeParse(flow).success),
  );
  if (whole.size === overlays.length) return override;
  const runs = reasonRuns(base as ArchitectureFlow[]);
  for (const overlay of overlays) {
    applyOverlayFlow(runs, overlay, whole.has(overlay));
  }
  return flowsOf(runs);
}

function mergeProcessRecord(base: unknown, override: unknown): unknown {
  if (override === undefined) return base;
  if (!isJsonObject(base) || !isJsonObject(override)) return override;
  const out: Raw = { ...(base as Raw) };
  for (const [key, value] of Object.entries(override as Raw)) {
    if (
      key === "architecture" &&
      isJsonObject(value) &&
      isJsonObject(out.architecture) &&
      (value as Raw).flows !== undefined
    ) {
      const merged = mergePlain(out.architecture, value) as Raw;
      merged.flows = mergeArchitectureFlows(
        (out.architecture as Raw).flows,
        (value as Raw).flows,
      );
      out.architecture = merged;
      continue;
    }
    if (key === "flows" && isJsonObject(value) && isJsonObject(out.flows)) {
      const flows: Raw = { ...(out.flows as Raw) };
      for (const [name, flow] of Object.entries(value as Raw)) {
        flows[name] = mergeFlow(flows[name], flow);
      }
      out.flows = flows;
      continue;
    }
    if (key === "steps" && isJsonObject(value) && isJsonObject(out.steps)) {
      const steps: Raw = { ...(out.steps as Raw) };
      for (const [name, step] of Object.entries(value as Raw)) {
        steps[name] = mergeStepEntry(steps[name], step);
      }
      out.steps = steps;
      continue;
    }
    out[key] = mergePlain(out[key], value);
  }
  return out;
}

/** Merges the package default and repo override; task and architect steps patch by step id. */
export function mergeProcessData(base: unknown, override: unknown): unknown {
  return mergeProcessRecord(base, override);
}
