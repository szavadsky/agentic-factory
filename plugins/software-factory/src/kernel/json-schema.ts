import type { JsonNode } from "./json-schema-types.js";

export type { JsonNode } from "./json-schema-types.js";

export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The `properties` map of a schema node, if present. */
export function propertiesOf(
  node: unknown,
): Record<string, unknown> | undefined {
  if (!isJsonObject(node)) return undefined;
  return isJsonObject(node.properties) ? node.properties : undefined;
}

/** A local `$ref` resolved against the schema's definitions. */
export function resolveNode(
  node: JsonNode,
  defs: Record<string, JsonNode>,
): JsonNode {
  if (!node.$ref?.startsWith("#/$defs/")) return node;
  const target = defs[node.$ref.slice("#/$defs/".length)];
  if (!target) throw new Error(`unresolvable schema ref ${node.$ref}`);
  return resolveNode(target, defs);
}
