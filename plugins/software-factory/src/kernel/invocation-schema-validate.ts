/** Minimal JSON Schema validator for flattened Zod v4 output in launch folders. */

import { isJsonObject } from "./json-schema.js";
import type { JsonNode } from "./json-schema-types.js";

type RawNode = Record<string, unknown>;

export function propertiesOf(node: RawNode): RawNode | undefined {
  return isJsonObject(node.properties) ? node.properties : undefined;
}

function validateNumber(
  value: unknown,
  node: RawNode,
  type: "integer" | "number",
  at: string,
): string[] {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return [`${at}: expected ${type}`];
  }
  if (type === "integer" && !Number.isInteger(value)) {
    return [`${at}: expected integer`];
  }
  if (typeof node.minimum === "number" && value < node.minimum) {
    return [`${at}: must be >= ${node.minimum}`];
  }
  if (
    typeof node.exclusiveMinimum === "number" &&
    value <= node.exclusiveMinimum
  ) {
    return [`${at}: must be > ${node.exclusiveMinimum}`];
  }
  if (typeof node.maximum === "number" && value > node.maximum) {
    return [`${at}: must be <= ${node.maximum}`];
  }
  return [];
}

function validateString(value: unknown, node: RawNode, at: string): string[] {
  if (typeof value !== "string") return [`${at}: expected string`];
  if (typeof node.minLength === "number" && value.length < node.minLength) {
    return [`${at}: length must be >= ${node.minLength}`];
  }
  if (
    typeof node.pattern === "string" &&
    !new RegExp(node.pattern).test(value)
  ) {
    return [`${at}: does not match ${node.pattern}`];
  }
  return [];
}

function validateArray(value: unknown, node: RawNode, at: string): string[] {
  if (!Array.isArray(value)) return [`${at}: expected array`];
  const errors: string[] = [];
  if (typeof node.minItems === "number" && value.length < node.minItems) {
    errors.push(`${at}: must have at least ${node.minItems} item(s)`);
  }
  if (isJsonObject(node.items)) {
    for (const [index, item] of value.entries()) {
      errors.push(...validateNode(item, node.items, `${at}[${index}]`));
    }
  }
  return errors;
}

function validateObject(value: unknown, node: RawNode, at: string): string[] {
  if (!isJsonObject(value)) return [`${at}: expected object`];
  const errors: string[] = [];
  const props = propertiesOf(node) ?? {};
  const required = Array.isArray(node.required) ? node.required : [];
  for (const key of required) {
    if (typeof key === "string" && !(key in value)) {
      errors.push(`${at}.${key}: missing required field`);
    }
  }
  for (const [key, child] of Object.entries(value)) {
    const schema = props[key];
    if (schema !== undefined) {
      if (isJsonObject(schema)) {
        errors.push(...validateNode(child, schema, `${at}.${key}`));
      }
    } else if (node.additionalProperties === false) {
      errors.push(`${at}.${key}: unexpected field`);
    }
  }
  return errors;
}

function validateUnion(
  value: unknown,
  node: RawNode,
  at: string,
): string[] | undefined {
  for (const key of ["anyOf", "oneOf"] as const) {
    const branches = node[key];
    if (!Array.isArray(branches)) continue;
    const matched = branches.some(
      (branch) =>
        isJsonObject(branch) && validateNode(value, branch, at).length === 0,
    );
    return matched ? [] : [`${at}: matched no ${key} branch`];
  }
  return undefined;
}

function validateNode(value: unknown, node: RawNode, at: string): string[] {
  if (Array.isArray(node.enum)) {
    return node.enum.includes(value)
      ? []
      : [`${at}: expected one of ${node.enum.map(String).join(" | ")}`];
  }
  if ("const" in node) {
    return value === node.const
      ? []
      : [`${at}: expected ${String(node.const)}`];
  }
  const unionErrors = validateUnion(value, node, at);
  if (unionErrors !== undefined) return unionErrors;
  const type = node.type;
  if (type === "null") return value === null ? [] : [`${at}: expected null`];
  if (type === "boolean") {
    return typeof value === "boolean" ? [] : [`${at}: expected boolean`];
  }
  if (type === "integer" || type === "number") {
    return validateNumber(value, node, type, at);
  }
  if (type === "string") return validateString(value, node, at);
  if (type === "array") return validateArray(value, node, at);
  if (type === "object" || propertiesOf(node) !== undefined) {
    return validateObject(value, node, at);
  }
  return [];
}

/** Validates a value against a flattened JSON Schema emitted by Zod v4. */
export function validateAgainstFlatSchema(
  value: unknown,
  schema: JsonNode,
): string[] {
  return validateNode(value, schema as RawNode, "$");
}
