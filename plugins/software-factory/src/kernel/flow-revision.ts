/** Stable content key for a task flow definition, stamped on its records. */

import { createHash } from "node:crypto";
import type { FlowDefinition } from "./types.js";

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) out[key] = stableValue(entry);
    }
    return out;
  }
  return value;
}

/** The revision identifies one flow definition: any step edit makes a new one. */
export function flowRevisionOf(flow: FlowDefinition): string {
  return createHash("sha256")
    .update(JSON.stringify(stableValue(flow)))
    .digest("hex")
    .slice(0, 16);
}
