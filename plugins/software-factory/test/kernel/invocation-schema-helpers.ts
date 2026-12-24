/** Shared schema inspection helpers for invocation-schema tests. */

import type { InvocationSchemaEntry } from "../../src/kernel/invocation-schema-types.js";

export type SchemaObj = Record<string, unknown>;

export function entryByKind(
  entries: readonly InvocationSchemaEntry[],
  kind: string,
): InvocationSchemaEntry {
  const entry = entries.find((candidate) => candidate.kind === kind);
  if (!entry) throw new Error(`missing schema entry for kind "${kind}"`);
  return entry;
}

export function props(node: unknown): Record<string, SchemaObj> {
  if (!node || typeof node !== "object") return {};
  const p = (node as SchemaObj).properties;
  return p && typeof p === "object" ? (p as Record<string, SchemaObj>) : {};
}

export function containsRefOrDefs(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(containsRefOrDefs);
  if (!node || typeof node !== "object") return false;
  for (const [key, value] of Object.entries(node as SchemaObj)) {
    if (key === "$ref" || key === "$defs") return true;
    if (containsRefOrDefs(value)) return true;
  }
  return false;
}

/** Property paths whose schema node lacks a non-empty description. */
export function missingDescriptions(node: unknown, prefix = ""): string[] {
  const missing: string[] = [];
  for (const [name, child] of Object.entries(props(node))) {
    const childPath = prefix ? `${prefix}.${name}` : name;
    if (typeof child.description !== "string" || !child.description.trim())
      missing.push(childPath);
    missing.push(...missingDescriptions(child, childPath));
  }
  if (!node || typeof node !== "object") return missing;
  const { items, anyOf, oneOf, allOf } = node as SchemaObj;
  if (items) missing.push(...missingDescriptions(items, prefix));
  for (const branches of [anyOf, oneOf, allOf]) {
    if (!Array.isArray(branches)) continue;
    for (const branch of branches)
      missing.push(...missingDescriptions(branch, prefix));
  }
  return missing;
}
