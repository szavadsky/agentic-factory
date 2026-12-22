/** Shared schema inspection helpers for invocation-schema tests. */

export type SchemaObj = Record<string, unknown>;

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
