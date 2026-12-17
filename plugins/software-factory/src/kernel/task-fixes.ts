import { z } from "zod";

/** The `fixes` frontmatter field: concern ids a task addresses or resolves. */
export const fixesSchema = z
  .array(z.string().min(1).describe("one concern id"))
  .optional()
  .describe("concern ids this task fixes; a gating or tester hold skips it");
