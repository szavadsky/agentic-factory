/** Evaluates flattened JSON Schema payloads through Zod's fromJSONSchema. */

import { z } from "zod";
import { errorMessage } from "../core/text.js";
import { isJsonObject } from "./json-schema.js";
import type { JsonNode } from "./json-schema-types.js";

type RawNode = Record<string, unknown>;

export function propertiesOf(node: RawNode): RawNode | undefined {
  return isJsonObject(node.properties) ? node.properties : undefined;
}

interface IssueLike {
  code?: string;
  path?: readonly PropertyKey[];
  message?: string;
  keys?: readonly string[];
  errors?: readonly (readonly IssueLike[])[];
}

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
  "contains",
  "minContains",
  "maxContains",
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

const oneOfStripped = new WeakMap<RawNode, RawNode>();
const STRIPPED_SUBSCHEMA_KEYS = new Set([
  "allOf",
  "anyOf",
  "properties",
  "patternProperties",
  "additionalProperties",
  "items",
  "prefixItems",
]);

function stripOneOfValue(key: string, value: unknown): unknown {
  if (!STRIPPED_SUBSCHEMA_KEYS.has(key)) return value;
  if (Array.isArray(value)) {
    let changed = false;
    const mapped = value.map((item) => {
      if (!isJsonObject(item)) return item;
      const stripped = stripOneOf(item as RawNode);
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
      const stripped = stripOneOf(child as RawNode);
      if (stripped !== child) changed = true;
      mapped[prop] = stripped;
    }
    return changed ? mapped : value;
  }
  if (isJsonObject(value)) return stripOneOf(value as RawNode);
  return value;
}

function stripOneOf(schema: RawNode): RawNode {
  const cached = oneOfStripped.get(schema);
  if (cached !== undefined) return cached;
  const out: RawNode = {};
  oneOfStripped.set(schema, out);
  let changed = schema.oneOf !== undefined;
  for (const [key, value] of Object.entries(schema)) {
    if (key === "oneOf") continue;
    const next = stripOneOfValue(key, value);
    if (next !== value) changed = true;
    out[key] = next;
  }
  const result = changed ? out : schema;
  oneOfStripped.set(schema, result);
  return result;
}

function compileNode(schema: RawNode): z.ZodType {
  const cached = compiled.get(schema);
  if (cached !== undefined) return cached;
  const zodSchema = compileZod(stripOneOf(schema));
  compiled.set(schema, zodSchema);
  return zodSchema;
}

function evaluator(schema: JsonNode): z.ZodType {
  return compileNode(schema as RawNode);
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
 * Zod compiles a schema node without a `type` to `any` and drops every
 * constraint keyword on it, so an `allOf` branch like `{ maximum: 3 }` would
 * pass any payload. Compiling the node's constraints under the payload's own
 * JSON type enforces them with Zod's paths and wording; keywords belonging to
 * another type stay vacuous.
 */
function constraintEvaluator(
  schema: RawNode,
  value: unknown,
): z.ZodType | undefined {
  const type = payloadType(value);
  if (type === undefined) return undefined;
  let byType = constraintCompiled.get(schema);
  const cached = byType?.get(type);
  if (cached !== undefined) return cached;
  const stripped = stripOneOf(schema);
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

/** Limits Zod drops unless the node also carries `items` or `properties`. */
function checkDroppedLimits(
  schema: RawNode,
  value: unknown,
  path: readonly PropertyKey[],
  out: string[],
): void {
  if (
    Array.isArray(value) &&
    schema.items === undefined &&
    schema.prefixItems === undefined
  ) {
    const min = schema.minItems;
    if (typeof min === "number" && value.length < min) {
      out.push(
        `${pathText(path)}: Too small: expected array to have >=${min} items`,
      );
    }
    const max = schema.maxItems;
    if (typeof max === "number" && value.length > max) {
      out.push(
        `${pathText(path)}: Too big: expected array to have <=${max} items`,
      );
    }
  }
  if (!isJsonObject(value) || !Array.isArray(schema.required)) return;
  const properties = propertiesOf(schema);
  for (const key of schema.required) {
    if (typeof key !== "string" || Object.hasOwn(value, key)) continue;
    if (properties !== undefined && Object.hasOwn(properties, key)) continue;
    out.push(`${pathText([...path, key])}: missing required field`);
  }
}

/** Enforces an untyped node's own constraint keywords against the payload. */
function checkNodeConstraints(
  schema: RawNode,
  value: unknown,
  path: readonly PropertyKey[],
  out: string[],
): void {
  checkDroppedLimits(schema, value, path, out);
  if (schema.type !== undefined || schema.$ref !== undefined) return;
  const candidate = constraintEvaluator(schema, value);
  if (candidate === undefined) return;
  const result = candidate.safeParse(value);
  if (result.success) return;
  collectIssues(
    result.error.issues as unknown as readonly IssueLike[],
    path,
    out,
  );
}

interface SubschemaResult {
  /** Subschema passes stripped Zod evaluation and the untyped guard. */
  matches: boolean;
  /** Stripped Zod evaluation accepts the subschema. */
  accepted: boolean;
  /** Findings explaining why the subschema does not match. */
  findings: string[];
}

/** Fully evaluates one subschema: stripped Zod evaluation plus the untyped-constraint guard. */
function checkSubschema(
  schema: unknown,
  value: unknown,
  path: readonly PropertyKey[],
): SubschemaResult {
  if (typeof schema === "boolean") {
    return { matches: schema, accepted: schema, findings: [] };
  }
  if (!isJsonObject(schema)) {
    return { matches: false, accepted: false, findings: [] };
  }
  const parsed = compileNode(schema).safeParse(value);
  if (!parsed.success) {
    const findings: string[] = [];
    collectIssues(
      parsed.error.issues as unknown as readonly IssueLike[],
      path,
      findings,
    );
    return { matches: false, accepted: false, findings };
  }
  const findings: string[] = [];
  checkConstraints(schema, value, path, findings);
  return { matches: findings.length === 0, accepted: true, findings };
}

function checkAnyOfBranches(
  schema: RawNode,
  branches: readonly unknown[],
  value: unknown,
  path: readonly PropertyKey[],
  out: string[],
): void {
  if (!compileNode(schema).safeParse(value).success) return;
  const results = branches.map((branch) => checkSubschema(branch, value, path));
  if (results.some((result) => result.matches)) return;
  const before = out.length;
  for (const result of results) {
    if (result.accepted && result.findings.length > 0) {
      out.push(...result.findings);
    }
  }
  if (out.length === before) {
    out.push(`${pathText(path)}: Invalid input: no anyOf option matched`);
  }
}

function checkOneOfBranches(
  branches: readonly unknown[],
  value: unknown,
  path: readonly PropertyKey[],
  out: string[],
): void {
  const results = branches.map((branch) => checkSubschema(branch, value, path));
  const satisfied = results.filter((result) => result.matches).length;
  if (satisfied > 1) {
    out.push(`${pathText(path)}: Invalid input: more than one option matched`);
    return;
  }
  if (satisfied === 1) return;
  const before = out.length;
  for (const result of results) out.push(...result.findings);
  if (out.length === before) {
    out.push(`${pathText(path)}: Invalid input: no oneOf option matched`);
  }
}

/**
 * Baseline Zod drops untyped union branch constraints, and a `oneOf` over
 * over-permissive untyped branches refuses fitting payloads, so unions are
 * settled here. `oneOf` is stripped from baseline schemas; `anyOf` only needs
 * extra findings when baseline accepted a payload no guarded branch fits.
 */
function checkUnionConstraints(
  schema: RawNode,
  value: unknown,
  path: readonly PropertyKey[],
  out: string[],
): void {
  if (Array.isArray(schema.anyOf)) {
    checkAnyOfBranches(schema, schema.anyOf, value, path, out);
  }
  if (Array.isArray(schema.oneOf)) {
    checkOneOfBranches(schema.oneOf, value, path, out);
  }
}

/** Whether one key matches a patternProperties branch, checking that branch. */
function checkPatternedKey(
  patterns: RawNode,
  key: string,
  value: unknown,
  path: readonly PropertyKey[],
  out: string[],
): boolean {
  let matched = false;
  for (const [pattern, child] of Object.entries(patterns)) {
    if (!isJsonObject(child) || !new RegExp(pattern).test(key)) continue;
    matched = true;
    checkConstraints(child as RawNode, value, [...path, key], out);
  }
  return matched;
}

function checkObjectChildren(
  schema: RawNode,
  value: Record<string, unknown>,
  path: readonly PropertyKey[],
  out: string[],
): void {
  const properties = propertiesOf(schema);
  if (properties !== undefined) {
    for (const [key, child] of Object.entries(properties)) {
      if (isJsonObject(child) && Object.hasOwn(value, key)) {
        checkConstraints(child as RawNode, value[key], [...path, key], out);
      }
    }
  }
  const patterns = isJsonObject(schema.patternProperties)
    ? schema.patternProperties
    : undefined;
  const additional = isJsonObject(schema.additionalProperties)
    ? schema.additionalProperties
    : undefined;
  for (const [key, child] of Object.entries(value)) {
    const named = properties !== undefined && Object.hasOwn(properties, key);
    const patterned =
      patterns !== undefined &&
      checkPatternedKey(patterns, key, child, path, out);
    if (!named && !patterned && additional !== undefined) {
      // Zod ignores an additionalProperties schema beside patternProperties, so only a full evaluation enforces it.
      if (patterns === undefined) {
        checkConstraints(additional as RawNode, child, [...path, key], out);
      } else {
        out.push(...checkSubschema(additional, child, [...path, key]).findings);
      }
    }
  }
}

function checkArrayChildren(
  schema: RawNode,
  value: readonly unknown[],
  path: readonly PropertyKey[],
  out: string[],
): void {
  const prefix = Array.isArray(schema.prefixItems) ? schema.prefixItems : [];
  prefix.forEach((child, index) => {
    if (isJsonObject(child) && index < value.length) {
      checkConstraints(child as RawNode, value[index], [...path, index], out);
    }
  });
  if (!isJsonObject(schema.items)) return;
  for (let index = prefix.length; index < value.length; index++) {
    checkConstraints(schema.items, value[index], [...path, index], out);
  }
}

function checkConstraints(
  schema: RawNode,
  value: unknown,
  path: readonly PropertyKey[],
  out: string[],
): void {
  checkNodeConstraints(schema, value, path, out);
  checkUnionConstraints(schema, value, path, out);
  if (Array.isArray(schema.allOf)) {
    for (const branch of schema.allOf) {
      if (isJsonObject(branch)) {
        checkConstraints(branch as RawNode, value, path, out);
      }
    }
  }
  if (isJsonObject(value)) checkObjectChildren(schema, value, path, out);
  if (Array.isArray(value)) checkArrayChildren(schema, value, path, out);
}

function pathText(path: readonly PropertyKey[]): string {
  let text = "$";
  for (const part of path) {
    text += typeof part === "number" ? `[${part}]` : `.${String(part)}`;
  }
  return text;
}

function issueMessage(issue: IssueLike): string {
  const message = issue.message ?? issue.code ?? "invalid";
  return issue.code === "invalid_type" && message.includes("received undefined")
    ? "missing required field"
    : message;
}

function collectIssues(
  issues: readonly IssueLike[],
  base: readonly PropertyKey[],
  out: string[],
): void {
  for (const issue of issues) {
    const path = [...base, ...(issue.path ?? [])];
    if (issue.code === "unrecognized_keys") {
      for (const key of issue.keys ?? []) {
        out.push(`${pathText([...path, key])}: unexpected field`);
      }
      continue;
    }
    if (issue.code === "invalid_union" && Array.isArray(issue.errors)) {
      const before = out.length;
      for (const branch of issue.errors) collectIssues(branch, path, out);
      if (out.length === before) {
        out.push(`${pathText(path)}: ${issueMessage(issue)}`);
      }
      continue;
    }
    out.push(`${pathText(path)}: ${issueMessage(issue)}`);
  }
}

/**
 * Evaluates one payload against a flattened JSON Schema. A library fault is
 * returned in `fault`, never thrown, so callers can record it as a note.
 */
export function evaluateFlatSchema(
  value: unknown,
  schema: JsonNode,
): { findings: string[]; fault?: string } {
  try {
    const findings: string[] = [];
    const result = evaluator(schema).safeParse(value);
    if (!result.success) {
      collectIssues(
        result.error.issues as unknown as readonly IssueLike[],
        [],
        findings,
      );
    }
    checkConstraints(schema as RawNode, value, [], findings);
    return { findings: [...new Set(findings)] };
  } catch (err) {
    return {
      findings: [],
      fault: `$: evaluator failed: ${errorMessage(err)}`,
    };
  }
}

/** Validates a value against a flattened JSON Schema emitted by Zod v4. */
export function validateAgainstFlatSchema(
  value: unknown,
  schema: JsonNode,
): string[] {
  const evaluation = evaluateFlatSchema(value, schema);
  return evaluation.fault !== undefined
    ? [evaluation.fault]
    : evaluation.findings;
}
