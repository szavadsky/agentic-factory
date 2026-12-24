/** Invocation-narrowing violations: reported, never a rejection. */

import { parse } from "yaml";
import { errorMessage } from "../../core/text.js";
import { evaluateFlatSchema } from "../invocation-schema-validate.js";
import { migrateStallRoutes } from "../types/outcome.js";
import type { NarrowingSchemas } from "./types.js";

/**
 * What the narrowed schema refuses in a delivered outcome text that the
 * unnarrowed one accepts, plus any evaluator fault; never throws.
 */
export function narrowingAdvisories(
  text: string,
  schemas: NarrowingSchemas,
): string[] {
  try {
    const value = migrateStallRoutes(parse(text));
    const base = evaluateFlatSchema(value, schemas.base);
    const narrowed = evaluateFlatSchema(value, schemas.narrowed);
    const findings: string[] = [];
    if (base.fault !== undefined) findings.push(base.fault);
    if (narrowed.fault !== undefined) findings.push(narrowed.fault);
    if (base.fault === undefined && narrowed.fault === undefined) {
      const accepted = new Set(base.findings);
      for (const finding of narrowed.findings) {
        if (!accepted.has(finding)) findings.push(finding);
      }
    }
    return [...new Set(findings)].map(
      (finding) => `invocation schema: ${finding}`,
    );
  } catch (err) {
    return [`invocation schema: $: evaluator failed: ${errorMessage(err)}`];
  }
}
