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

const compiled = new WeakMap<JsonNode, z.ZodType>();

function evaluator(schema: JsonNode): z.ZodType {
  const cached = compiled.get(schema);
  if (cached !== undefined) return cached;
  const zodSchema = z.fromJSONSchema(
    schema as Parameters<typeof z.fromJSONSchema>[0],
    { registry: z.registry() },
  );
  compiled.set(schema, zodSchema);
  return zodSchema;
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
    const result = evaluator(schema).safeParse(value);
    if (result.success) return { findings: [] };
    const findings: string[] = [];
    collectIssues(
      result.error.issues as unknown as readonly IssueLike[],
      [],
      findings,
    );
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
