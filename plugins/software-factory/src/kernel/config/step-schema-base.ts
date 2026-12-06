/** Shared step-id preamble for the flow step schemas. */

import { z } from "zod";

export const stepIdSchema = z
  .string()
  .min(1)
  .regex(
    /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/,
    "step id must be a simple name (no path separators)",
  );
export const baseStepSchema = z
  .object({
    id: stepIdSchema,
    prompt: z.string().min(1).optional(),
    alias: z.string().min(1).optional(),
    role: z.string().min(1).optional(),
  })
  .strict();
