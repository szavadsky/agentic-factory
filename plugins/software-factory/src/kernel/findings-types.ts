import type { z } from "zod";

/** One configuration/pre-flight violation, attributed to a file and key. */

export interface Finding {
  file: string;
  /** Dotted config path; `(root)`, `(file)` and `(yaml)` for non-key failures. */
  key: string;
  message: string;
  /**
   * `blocking` findings refuse launch; `prompt-contract` findings and other
   * tolerated findings warn at launch instead. Defaults to `"warning"` when omitted.
   */
  scope?: "blocking" | "prompt-contract" | "warning";
}

export interface ParseSchemaOptions {
  /** Fallback used when `raw` is `null` or `undefined` (for example `{}`). */
  empty?: unknown;
  /** Label passed to `issueText` for unrooted issues; defaults to `"(root)"`. */
  rootLabel?: string;
  /** Keep only the first validation issue instead of all issues. */
  firstIssueOnly?: boolean;
  /** Custom formatter for each Zod issue; defaults to `issueText(issue, rootLabel)`. */
  formatIssue?: (issue: z.core.$ZodIssue) => string;
}

export interface ParseRecordOptions extends ParseSchemaOptions {
  /** Transforms the parsed YAML value (after `empty` fallback) before schema validation. */
  prepare?: (raw: unknown) => unknown;
}

export type YamlParseResult =
  { ok: true; value: unknown } | { ok: false; kind: "yaml"; message: string };

export type SchemaParseResult<T> =
  | { ok: true; data: T }
  | {
      ok: false;
      kind: "schema";
      issues: z.core.$ZodIssue[];
      findings: string[];
    };

export type RecordParseResult<T> =
  SchemaParseResult<T> | { ok: false; kind: "yaml"; message: string };
