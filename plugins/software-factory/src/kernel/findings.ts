import yaml from "yaml";
import type { z } from "zod";
import type {
  Finding,
  ParseRecordOptions,
  ParseSchemaOptions,
  RecordParseResult,
  SchemaParseResult,
  YamlParseResult,
} from "./findings-types.js";

export type { Finding } from "./findings-types.js";

/** One zod issue as `path: message`; `fallback` names an unrooted issue. */
function issueText(
  issue: { path: readonly PropertyKey[]; message: string },
  fallback = "(root)",
): string {
  return `${issue.path.join(".") || fallback}: ${issue.message}`;
}

/** Renders every violation as one report, so an operator repairs them in one pass. */
export function formatFindings(
  title: string,
  findings: readonly Finding[],
): string {
  const lines = [title];
  for (const finding of findings) {
    lines.push(`  ${finding.file}: ${finding.key}: ${finding.message}`);
  }
  return lines.join("\n");
}

/** Parses YAML text, returning the value or the parser's error message. */
export function parseYaml(text: string): YamlParseResult {
  try {
    return { ok: true, value: yaml.parse(text) };
  } catch (err) {
    return { ok: false, kind: "yaml", message: (err as Error).message };
  }
}

/** Validates an already-parsed value against a Zod schema with caller-chosen empty default, issue selection and formatting. */
export function parseSchema<T>(
  schema: z.ZodType<T>,
  raw: unknown,
  opts: ParseSchemaOptions = {},
): SchemaParseResult<T> {
  const input = "empty" in opts ? (raw ?? opts.empty) : raw;
  const parsed = schema.safeParse(input);
  if (parsed.success) return { ok: true, data: parsed.data };
  const allIssues = parsed.error.issues;
  const first = allIssues[0];
  const issues = opts.firstIssueOnly && first ? [first] : allIssues;
  const format =
    opts.formatIssue ??
    ((issue: z.core.$ZodIssue) => issueText(issue, opts.rootLabel));
  return {
    ok: false,
    kind: "schema",
    issues,
    findings: issues.map(format),
  };
}

/** Formats a Zod property path as a JSONPath string (`$.a[0].b`). */
export function jsonPathText(path: readonly PropertyKey[]): string {
  let text = "$";
  for (const part of path) {
    text += typeof part === "number" ? `[${part}]` : `.${String(part)}`;
  }
  return text;
}

/** An unrecognized-keys issue: the schema is strict and the data names extras. */
export function isUnrecognizedKeys(
  issue: z.core.$ZodIssue,
): issue is z.core.$ZodIssueUnrecognizedKeys {
  return issue.code === "unrecognized_keys";
}

/**
 * Clones `data` with every unrecognized key removed, following each issue's
 * path to the object that carries the extras. The input is not modified.
 */
function stripUnrecognizedKeys(
  data: unknown,
  issues: readonly z.core.$ZodIssue[],
): { value: unknown; removed: boolean } {
  const clone: unknown = structuredClone(data);
  let removed = false;
  for (const issue of issues) {
    if (!isUnrecognizedKeys(issue)) continue;
    let node: unknown = clone;
    for (const segment of issue.path) {
      if (typeof node !== "object" || node === null) {
        node = undefined;
        break;
      }
      node = (node as Record<PropertyKey, unknown>)[segment];
    }
    if (typeof node !== "object" || node === null) continue;
    for (const key of issue.keys) {
      if (!Object.hasOwn(node, key)) continue;
      delete (node as Record<PropertyKey, unknown>)[key];
      removed = true;
    }
  }
  return { value: clone, removed };
}

const UNRECOGNIZED_STRIP_ROUNDS = 10;

/**
 * Validates `raw` against `schema`, stripping unrecognized keys and retrying
 * until only non-extra errors (or success) remain. Non-object inputs skip
 * cloning and fail through `parseSchema` directly.
 */
export function parseDroppingUnrecognizedKeys<T>(
  schema: z.ZodType<T>,
  raw: unknown,
  opts: ParseSchemaOptions = {},
  onDropped?: (issue: z.core.$ZodIssueUnrecognizedKeys) => void,
): SchemaParseResult<T> {
  const { empty, ...schemaOpts } = opts;
  let current: unknown = "empty" in opts ? (raw ?? empty) : raw;
  for (let round = 0; round < UNRECOGNIZED_STRIP_ROUNDS; round++) {
    const result = parseSchema(schema, current, schemaOpts);
    if (result.ok || !result.issues.some(isUnrecognizedKeys)) return result;
    if (typeof current !== "object" || current === null) return result;
    const stripped = stripUnrecognizedKeys(current, result.issues);
    if (!stripped.removed) return result;
    if (onDropped) {
      for (const issue of result.issues) {
        if (isUnrecognizedKeys(issue)) onDropped(issue);
      }
    }
    current = stripped.value;
  }
  return parseSchema(schema, current, schemaOpts);
}

/** Parses YAML text and validates the result against a Zod schema in one pass. */
export function parseRecord<T>(
  text: string,
  schema: z.ZodType<T>,
  opts: ParseRecordOptions = {},
): RecordParseResult<T> {
  const parsed = parseYaml(text);
  if (!parsed.ok) return parsed;
  const raw = "empty" in opts ? (parsed.value ?? opts.empty) : parsed.value;
  const prepared = opts.prepare ? opts.prepare(raw) : raw;
  return parseSchema(schema, prepared, {
    ...(opts.rootLabel !== undefined ? { rootLabel: opts.rootLabel } : {}),
    ...(opts.firstIssueOnly !== undefined
      ? { firstIssueOnly: opts.firstIssueOnly }
      : {}),
    ...(opts.formatIssue !== undefined
      ? { formatIssue: opts.formatIssue }
      : {}),
  });
}
