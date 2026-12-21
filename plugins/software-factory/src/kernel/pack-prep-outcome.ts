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
    packFullSections: z.array(packSectionSchema).optional(),
  })
  .strict();
