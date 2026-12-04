import { z } from "zod";
import { packSectionSchema } from "./context-pack/sections.js";
import { baseOutcomeSchema } from "./types.js";

/**
 * The pack-preparer's outcome: the shared base plus the sections to paste in
 * full. Every other section renders as a one-line summary and a pointer; the
 * turn writes no pack.
 */
export const packPreparerOutcomeSchema = baseOutcomeSchema
  .extend({
    packFullSections: z
      .array(packSectionSchema)
      .optional()
      .describe(
        "sections to paste in full this iteration; every section you omit renders as a one-line summary plus a pointer to the data file",
      ),
  })
  .strict();
