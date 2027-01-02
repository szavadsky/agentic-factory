/**
 * Layer merging of the raw process data: objects merge key by key, and a
 * repo override's flow step lists merge into the package ones by step id.
 */

import { isJsonObject } from "../../core/json.js";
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

function mergeProcessRecord(base: unknown, override: unknown): unknown {
  if (override === undefined) return base;
  if (!isJsonObject(base) || !isJsonObject(override)) return override;
  const out: Raw = { ...(base as Raw) };
  for (const [key, value] of Object.entries(override as Raw)) {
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

/** Merges the package default and repo override; flow step lists merge by step id. */
export function mergeProcessData(base: unknown, override: unknown): unknown {
  return mergeProcessRecord(base, override);
}
