/** Compiles flattened JSON Schema nodes into the Zod schemas the evaluator runs. */

import { z } from "zod";
import { isJsonObject } from "./json-schema.js";

type RawNode = Record<string, unknown>;

const compiled = new WeakMap<object, z.ZodType>();
const constraintCompiled = new WeakMap<RawNode, Map<string, z.ZodType>>();

/** Keywords Zod's fromJSONSchema only compiles under an explicit `type`. */
const UNTYPED_CONSTRAINT_KEYS = [
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minLength",
  "maxLength",
  "pattern",
  "format",
  "minItems",
  "maxItems",
  "uniqueItems",
  "items",
  "prefixItems",
  "minProperties",
  "maxProperties",
  "required",
  "properties",
  "additionalProperties",
  "patternProperties",
  "propertyNames",
] as const;

function compileZod(schema: RawNode): z.ZodType {
  return z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0], {
    registry: z.registry(),
  });
}

/**
 * Keywords the evaluator's guard settles itself: Zod matches them against
 * subschemas that lost their untyped constraints, which refuses fitting
 * payloads (`oneOf`, `maxContains`).
 */
const GUARD_SETTLED_KEYS = new Set(["oneOf", "contains"]);
const strippedNodes = new WeakMap<RawNode, RawNode>();
const STRIPPED_SUBSCHEMA_KEYS = new Set([
  "allOf",
  "anyOf",
  "properties",
  "patternProperties",
  "additionalProperties",
  "items",
  "prefixItems",
  "propertyNames",
]);

function stripValue(key: string, value: unknown): unknown {
  if (!STRIPPED_SUBSCHEMA_KEYS.has(key)) return value;
  if (Array.isArray(value)) {
    let changed = false;
    const mapped = value.map((item) => {
      if (!isJsonObject(item)) return item;
      const stripped = stripGuardSettled(item as RawNode);
      if (stripped !== item) changed = true;
      return stripped;
    });
    return changed ? mapped : value;
  }
  if (key === "properties" || key === "patternProperties") {
    if (!isJsonObject(value)) return value;
    let changed = false;
    const mapped: RawNode = {};
    for (const [prop, child] of Object.entries(value)) {
      if (!isJsonObject(child)) {
        mapped[prop] = child;
        continue;
      }
      const stripped = stripGuardSettled(child as RawNode);
      if (stripped !== child) changed = true;
      mapped[prop] = stripped;
    }
    return changed ? mapped : value;
  }
  if (isJsonObject(value)) return stripGuardSettled(value as RawNode);
  return value;
}

function stripGuardSettled(schema: RawNode): RawNode {
  const cached = strippedNodes.get(schema);
  if (cached !== undefined) return cached;
  const out: RawNode = {};
  strippedNodes.set(schema, out);
  let changed = false;
  for (const [key, value] of Object.entries(schema)) {
    if (GUARD_SETTLED_KEYS.has(key)) {
      changed = true;
      continue;
    }
    const next = stripValue(key, value);
    if (next !== value) changed = true;
    out[key] = next;
  }
  const result = changed ? out : schema;
  strippedNodes.set(schema, result);
  return result;
}

/** A whole node without its guard-settled keywords. */
export function compileNode(schema: RawNode): z.ZodType {
  const cached = compiled.get(schema);
  if (cached !== undefined) return cached;
  const zodSchema = compileZod(stripGuardSettled(schema));
  compiled.set(schema, zodSchema);
  return zodSchema;
}

function payloadType(value: unknown): string | undefined {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  switch (typeof value) {
    case "string":
      return "string";
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    case "object":
      return "object";
    default:
      return undefined;
  }
}

/**
 * Zod compiles a schema node without a `type` to `any`, and one with `enum` or
 * `const` to those members alone, dropping every constraint keyword on it: an
 * `allOf` branch like `{ maximum: 3 }` would pass any payload. Compiling the
 * node's constraints under the payload's own JSON type enforces them with Zod's
 * paths and wording; keywords belonging to another type stay vacuous.
 */
export function constraintEvaluator(
  schema: RawNode,
  value: unknown,
): z.ZodType | undefined {
  const type = payloadType(value);
  if (type === undefined) return undefined;
  let byType = constraintCompiled.get(schema);
  const cached = byType?.get(type);
  if (cached !== undefined) return cached;
  const stripped = stripGuardSettled(schema);
  const node: RawNode = { type };
  for (const key of UNTYPED_CONSTRAINT_KEYS) {
    if (stripped[key] !== undefined) node[key] = stripped[key];
  }
  if (Object.keys(node).length === 1) return undefined;
  const zodSchema = compileZod(node);
  if (byType === undefined) {
    byType = new Map();
    constraintCompiled.set(schema, byType);
  }
  byType.set(type, zodSchema);
  return zodSchema;
}
