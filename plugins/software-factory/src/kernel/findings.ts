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
export function issueText(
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
