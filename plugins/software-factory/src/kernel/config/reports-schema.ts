/** Periodic report config schema and defaults. */

import { z } from "zod";

export const reportsConfigSchema = z
  .object({
    /** Minutes between the mechanical reports. */
    everyMinutes: z.number().positive().default(30),
    /** Minutes that must pass after a report before trouble brings the next one sooner. */
    troubleMinutes: z.number().positive().default(5),
    /** Minutes between the report agent's turns; absent keeps the report agent off. */
    agentEveryMinutes: z.number().positive().optional(),
  })
  .strict();
