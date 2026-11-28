/** How a step's later turn follows the turn it repairs. */

import { z } from "zod";

export const followUpSchema = z
  .object({
    mode: z
      .enum(["same-session", "de-novo", "different-model"])
      .default("same-session"),
    alias: z.string().min(1).optional(),
    /** Resume the step's last session across a model switch when portable. */
    keepSession: z.boolean().optional(),
  })
  .strict()
  .refine(
    (followUp) => followUp.mode !== "different-model" || !!followUp.alias,
    {
      message: "a different-model follow-up needs an alias",
      path: ["alias"],
    },
  )
  .refine(
    (followUp) =>
      followUp.keepSession === undefined || followUp.mode === "different-model",
    {
      message: "keepSession needs a different-model follow-up",
      path: ["keepSession"],
    },
  );
