/** Evaluates flattened JSON Schema payloads through Zod's fromJSONSchema. */

import { errorMessage } from "../core/text.js";
import {
  compileNode,
  constraintEvaluator,
} from "./invocation-schema-compile.js";
import { collectIssues, pathText } from "./invocation-schema-findings.js";
import { isJsonObject } from "./json-schema.js";
import type { JsonNode } from "./json-schema-types.js";

type RawNode = Record<string, unknown>;

export function propertiesOf(node: RawNode): RawNode | undefined {
  return isJsonObject(node.properties) ? node.properties : undefined;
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

/** Enforces the constraint keywords Zod drops from a node: untyped, or compiled from `enum`/`const` alone. */
function checkNodeConstraints(
  schema: RawNode,
  value: unknown,
  path: readonly PropertyKey[],
  out: string[],
): void {
  checkDroppedLimits(schema, value, path, out);
  const compiledAsTyped =
    schema.type !== undefined &&
    schema.enum === undefined &&
    schema.const === undefined;
  if (compiledAsTyped || schema.$ref !== undefined) return;
  const candidate = constraintEvaluator(schema, value);
  if (candidate === undefined) return;
  const result = candidate.safeParse(value);
  if (result.success) return;
  collectIssues(result.error.issues, path, out);
}

interface SubschemaResult {
  /** Subschema passes stripped Zod evaluation and the dropped-constraint guard. */
  matches: boolean;
  /** Stripped Zod evaluation accepts the subschema. */
  accepted: boolean;
  /** Findings explaining why the subschema does not match. */
  findings: string[];
}

/** Fully evaluates one subschema: stripped Zod evaluation plus the dropped-constraint guard. */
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
    collectIssues(parsed.error.issues, path, findings);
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

/**
 * Zod's key guard drops untyped `allOf`/`anyOf` branches, so each key is also
 * evaluated in full against `propertyNames`. A key already refused keeps the
 * findings it has.
 */
function checkKeyNames(
  names: unknown,
  value: Record<string, unknown>,
  path: readonly PropertyKey[],
  out: string[],
): void {
  if (!isJsonObject(names)) return;
  for (const key of Object.keys(value)) {
    const keyPath = [...path, key];
    const { findings } = checkSubschema(names, key, keyPath);
    if (findings.length === 0) continue;
    const refused = `${pathText(keyPath)}: `;
    if (!out.some((finding) => finding.startsWith(refused))) {
      out.push(...findings);
    }
  }
}

function checkObjectChildren(
  schema: RawNode,
  value: Record<string, unknown>,
  path: readonly PropertyKey[],
  out: string[],
): void {
  checkKeyNames(schema.propertyNames, value, path, out);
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

/** Counts the elements fully satisfying `contains`, stripped from baseline schemas. */
function checkContains(
  schema: RawNode,
  value: readonly unknown[],
  path: readonly PropertyKey[],
  out: string[],
): void {
  if (schema.contains === undefined) return;
  const min = typeof schema.minContains === "number" ? schema.minContains : 1;
  const max =
    typeof schema.maxContains === "number" ? schema.maxContains : undefined;
  let matches = 0;
  for (const item of value) {
    if (max === undefined ? matches >= min : matches > max) break;
    if (checkSubschema(schema.contains, item, path).matches) matches++;
  }
  if (matches < min) {
    out.push(
      `${pathText(path)}: Array must contain at least ${min} matching ${min === 1 ? "element" : "elements"}; found ${matches}`,
    );
  }
  if (max !== undefined && matches > max) {
    out.push(
      `${pathText(path)}: Array must contain at most ${max} matching ${max === 1 ? "element" : "elements"}`,
    );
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
  if (Array.isArray(value)) {
    checkContains(schema, value, path, out);
    checkArrayChildren(schema, value, path, out);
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
    const result = compileNode(schema as RawNode).safeParse(value);
    if (!result.success) {
      collectIssues(result.error.issues, [], findings);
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
