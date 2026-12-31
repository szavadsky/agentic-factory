/** The minimal child of a base run config: what one run-config layer must say to load as the target. */

import { isJsonObject } from "../core/json.js";
import { deepEqual } from "./rotation-list.js";

type RunData = Record<string, unknown>;

/** Drops `undefined` members so a schema-parsed object compares by what a file can say. */
function plain(data: unknown): RunData {
  return JSON.parse(JSON.stringify(data)) as RunData;
}

function diffValue(base: unknown, target: unknown): unknown {
  if (deepEqual(base, target)) return undefined;
  if (!isJsonObject(base) || !isJsonObject(target)) return target;
  const out: RunData = {};
  for (const key of Object.keys(base)) {
    if (!(key in target)) out[key] = null;
  }
  for (const [key, value] of Object.entries(target)) {
    const changed = key in base ? diffValue(base[key], value) : value;
    if (changed !== undefined) out[key] = changed;
  }
  return out;
}

/** Semaphores accumulate down the `extends` chain, so a child can only append to the base's list. */
function appendedSemaphores(base: unknown, target: unknown): unknown[] {
  const inherited = Array.isArray(base) ? base : [];
  const wanted = Array.isArray(target) ? target : [];
  inherited.forEach((declaration, index) => {
    if (!deepEqual(declaration, wanted[index])) {
      const name = (declaration as { name?: unknown }).name;
      throw new Error(
        `semaphores: target drops, changes or reorders base semaphore "${String(name)}"; a child of the base can only append declarations`,
      );
    }
  });
  return wanted.slice(inherited.length);
}

/**
 * Changed keys only: `null` for a removed key, arrays whole, `semaphores` as
 * the declarations the target adds after the base's list. Refuses a target
 * that cannot be one child of the base, naming the key.
 */
export function minimalRunDiff(base: unknown, target: unknown): RunData {
  const { semaphores: baseSemaphores, ...baseRest } = plain(base);
  const { semaphores: targetSemaphores, ...targetRest } = plain(target);
  const diff = (diffValue(baseRest, targetRest) ?? {}) as RunData;
  const added = appendedSemaphores(baseSemaphores, targetSemaphores);
  if (added.length > 0) diff.semaphores = added;
  return diff;
}
