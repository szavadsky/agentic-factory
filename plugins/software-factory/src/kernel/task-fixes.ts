import { z } from "zod";

/** The `fixes` frontmatter field: tester concern ids a task addresses. */
export const fixesSchema = z
  .array(z.string().min(1).describe("one concern id"))
  .optional()
  .describe("tester concern ids this task fixes; their hold skips it");
