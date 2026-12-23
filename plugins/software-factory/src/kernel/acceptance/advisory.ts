/** Invocation-narrowing violations: reported, never a rejection. */

import { parse } from "yaml";
import { validateAgainstFlatSchema } from "../invocation-schema-validate.js";
import { migrateStallRoutes } from "../types/outcome.js";
import type { NarrowingSchemas } from "./types.js";

/**
 * What the narrowed schema refuses in a delivered outcome text that the
 * unnarrowed one accepts.
 */
export function narrowingAdvisories(
  text: string,
  schemas: NarrowingSchemas,
): string[] {
  const value = migrateStallRoutes(parse(text));
  const base = new Set(validateAgainstFlatSchema(value, schemas.base));
  return validateAgainstFlatSchema(value, schemas.narrowed)
    .filter((finding) => !base.has(finding))
    .map((finding) => `invocation schema: ${finding}`);
}
