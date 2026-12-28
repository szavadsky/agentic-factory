/** Config layer parsers: strict, lenient and warning-tolerant unknown-key handling. */
import type { z } from "zod";
import { parseSchema } from "../findings.js";
import type { Finding } from "../findings.js";

export function parseLayer<T>(
  schema: z.ZodType<T>,
  data: unknown,
  fileFor: string | ((issue: z.core.$ZodIssue) => string),
  findings: Finding[],
): T | undefined {
  const result = parseSchema(schema, data, { empty: {} });
  if (result.ok) return result.data;
  pushLayerFindings(findings, fileFor, result.issues);
  return undefined;
}

/** Records every issue as a finding against the file that owns it. */
function pushLayerFindings(
  findings: Finding[],
  fileFor: string | ((issue: z.core.$ZodIssue) => string),
  issues: readonly z.core.$ZodIssue[],
): void {
  for (const issue of issues) {
    findings.push({
      file: typeof fileFor === "string" ? fileFor : fileFor(issue),
      key: issue.path.length > 0 ? issue.path.join(".") : "(root)",
      message: issue.message,
    });
  }
}

/** An unrecognized-keys issue: the schema is strict and the data names extras. */
function isUnrecognizedKeys(
  issue: z.core.$ZodIssue,
): issue is z.core.$ZodIssueUnrecognizedKeys {
  return issue.code === "unrecognized_keys";
}

/**
 * The data with every unrecognized key removed, following each issue's path
 * to the object that carries the extras. The input is not modified.
 */
function stripUnrecognizedKeys(
  data: unknown,
  issues: readonly z.core.$ZodIssue[],
): unknown {
  const clone: unknown = structuredClone(data ?? {});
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
    for (const key of issue.keys)
      delete (node as Record<PropertyKey, unknown>)[key];
  }
  return clone;
}

/** How often a lenient parse retries after stripping unknown keys. */
const LENIENT_ROUNDS = 10;

/**
 * Parses a layer while tolerating unknown keys: retired or newer keys are
 * stripped and the parse retries, so a read-only tool keeps working across
 * config generations. Genuine type errors still land in `findings`, without
 * the stripped keys beside them.
 */
export function parseLayerLenient<T>(
  schema: z.ZodType<T>,
  data: unknown,
  fileFor: string | ((issue: z.core.$ZodIssue) => string),
  findings: Finding[],
): T | undefined {
  let current: unknown = data ?? {};
  for (let round = 0; round < LENIENT_ROUNDS; round++) {
    const result = parseSchema(schema, current);
    if (result.ok) return result.data;
    const issues = result.issues;
    if (!issues.some(isUnrecognizedKeys)) {
      pushLayerFindings(findings, fileFor, issues);
      return undefined;
    }
    current = stripUnrecognizedKeys(current, issues);
  }
  return parseLayer(schema, current, fileFor, findings);
}

/** Records each stripped key as a warning finding scoped to its location. */
function pushUnknownKeyWarnings(
  warnings: Finding[],
  fileFor: string | ((issue: z.core.$ZodIssue) => string),
  issues: readonly z.core.$ZodIssue[],
): void {
  for (const issue of issues) {
    if (!isUnrecognizedKeys(issue)) continue;
    for (const key of issue.keys) {
      const scoped = [...issue.path, key].join(".");
      warnings.push({
        file: typeof fileFor === "string" ? fileFor : fileFor(issue),
        key: scoped,
        scope: "warning",
        message: `unknown key "${String(key)}" ignored (Unrecognized key)`,
      });
    }
  }
}

/**
 * Strips unrecognized keys while recording each as a scoped warning finding,
 * retrying until the layer parses; remaining genuine issues are reported
 * through `parseLayer`.
 */
export function parseLayerTolerant<T>(
  schema: z.ZodType<T>,
  data: unknown,
  fileFor: string | ((issue: z.core.$ZodIssue) => string),
  findings: Finding[],
  warnings: Finding[],
): T | undefined {
  let current: unknown = data ?? {};
  for (let round = 0; round < LENIENT_ROUNDS; round++) {
    const result = parseSchema(schema, current);
    if (result.ok) return result.data;
    const issues = result.issues;
    if (!issues.some(isUnrecognizedKeys)) break;
    pushUnknownKeyWarnings(warnings, fileFor, issues);
    current = stripUnrecognizedKeys(current, issues);
  }
  return parseLayer(schema, current, fileFor, findings);
}
