/** Stable facts read from the retired unversioned outcome shape. */

import { isJsonObject } from "../core/json.js";

/**
 * Positions of legacy `fyi` concerns on an unversioned outcome. They were
 * never open; versioning an adopted outcome carries that fact forward.
 */
export function legacyFyiConcernIndexes(raw: unknown): ReadonlySet<number> {
  if (!isJsonObject(raw) || raw.version !== undefined) return new Set();
  const concerns = Array.isArray(raw.concerns) ? raw.concerns : [];
  const indexes = new Set<number>();
  for (const [index, concern] of concerns.entries()) {
    if (
      isJsonObject(concern) &&
      concern.calibration === "fyi" &&
      concern.kind !== "debt"
    )
      indexes.add(index);
  }
  return indexes;
}
