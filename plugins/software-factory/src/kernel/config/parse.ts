/** Config layer parsers: strict, lenient and warning-tolerant unknown-key handling. */
import type { z } from "zod";
import { parseDroppingUnrecognizedKeys, parseSchema } from "../findings.js";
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
  const result = parseDroppingUnrecognizedKeys(schema, data, { empty: {} });
  if (result.ok) return result.data;
  pushLayerFindings(findings, fileFor, result.issues);
  return undefined;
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
  const result = parseDroppingUnrecognizedKeys(
    schema,
    data,
    { empty: {} },
    (issue) => {
      for (const key of issue.keys) {
        const scoped = [...issue.path, key].join(".");
        warnings.push({
          file: typeof fileFor === "string" ? fileFor : fileFor(issue),
          key: scoped,
          scope: "warning",
          message: `unknown key "${String(key)}" ignored (Unrecognized key)`,
        });
      }
    },
  );
  if (result.ok) return result.data;
  pushLayerFindings(findings, fileFor, result.issues);
  return undefined;
}
