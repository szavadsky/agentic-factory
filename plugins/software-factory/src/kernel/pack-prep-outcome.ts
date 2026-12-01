import { z } from "zod";
import { packSectionSchema } from "./context-pack/sections.js";
import { outcomeSchema } from "./types.js";

/**
 * The pack-preparer's outcome: the kernel shape plus the sections to paste in
 * full. Every other section renders as a one-line summary and a pointer; the
 * turn writes no pack.
 */
export const packPreparerOutcomeSchema = outcomeSchema.extend({
  packFullSections: z
    .array(packSectionSchema)
    .optional()
    .describe(
      "sections to paste in full this iteration; every section you omit renders as a one-line summary plus a pointer to the data file",
    ),
});
