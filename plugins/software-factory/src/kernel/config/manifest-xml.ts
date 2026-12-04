/** Manifest XML parsing on the builtin `Bun.XML`, in the shape the schemas validate. */

import { XML } from "bun";

/**
 * Rewrites one compact-`parse` value to the attribute-merged shape: `@name`
 * attributes sit on the element, `#text` trims to `_` (dropped when blank),
 * and repeated children stay a list.
 */
function toMerged(value: unknown): unknown {
  if (typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) return value.map(toMerged);
  const merged: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (key === "#text") {
      if (typeof entry === "string") {
        const text = entry.trim();
        if (text !== "") merged._ = text;
      }
      continue;
    }
    if (key.startsWith("@")) {
      merged[key.slice(1)] = entry;
      continue;
    }
    merged[key] = toMerged(entry);
  }
  return merged;
}

/**
 * Parses manifest XML into the `{ manifest: ... }` document its schemas
 * validate. Throws a `SyntaxError` on a malformed document, like the JUnit
 * report parser.
 */
export function parseManifestXml(xml: string): unknown {
  return toMerged(XML.parse(xml));
}
