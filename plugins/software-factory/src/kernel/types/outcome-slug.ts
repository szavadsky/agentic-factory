/** Slug fields of an outcome, normalised at the schema boundary. */

import { z } from "zod";

/**
 * Strips markdown code ticks and surrounding whitespace from a slug.
 * Empty after stripping is rejected by the schema.
 */
export function normalizeSlug(raw: string): string {
  return raw.replace(/^[\s`]+|[\s`]+$/g, "");
}

/** Schema that normalises a slug string at the schema boundary. */
export const outcomeSlugSchema = z.preprocess(
  (val) => (typeof val === "string" ? normalizeSlug(val) : val),
  z.string().min(1),
);

/** Schema that normalises an optional slug string at the schema boundary. */
export const optionalOutcomeSlugSchema = z.preprocess(
  (val) => (typeof val === "string" ? normalizeSlug(val) : val),
  z.string().min(1).optional(),
);
