import { z } from "zod";
import { packSectionSchema } from "./context-pack/sections.js";
import { baseOutcomeSchema } from "./types.js";

/**
 * The pack-preparer's outcome: the shared base plus the sections carried as
 * one-line summary entries in the index. `packFullSections` is retired: old
 * records stay readable, new turns never write it.
 */
export const packPreparerOutcomeSchema = baseOutcomeSchema
  .extend({
    packSections: z.array(packSectionSchema).optional(),
    packFullSections: z.array(packSectionSchema).optional(),
  })
  .strict();
