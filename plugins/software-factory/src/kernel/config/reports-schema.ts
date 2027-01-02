/** Periodic report config schema and defaults. */

import { z } from "zod";

/** One report series' delivery target: a command, a URL, or both. */
const reportPushTargetSchema = z
  .object({
    /** Shell command run with the rendered template on stdin. */
    command: z.string().min(1).optional(),
    /** URL receiving a POST with the rendered template as its body. */
    url: z.string().min(1).optional(),
    /** Request headers for the URL; values may reference environment variables as `${NAME}`. */
    headers: z.record(z.string(), z.string()).optional(),
    /** Liquid template rendered per report; defaults to the report's Markdown. */
    template: z.string().optional(),
  })
  .strict()
  .refine(
    (target) => target.command !== undefined || target.url !== undefined,
    { message: "report push target needs a command or a url" },
  );

/** Separate delivery targets for the mechanical and agent report series. */
const reportPushSchema = z
  .object({
    mechanical: reportPushTargetSchema.optional(),
    agent: reportPushTargetSchema.optional(),
  })
  .strict();

export const reportsConfigSchema = z
  .object({
    /** Minutes between the mechanical reports. */
    everyMinutes: z.number().positive().default(30),
    /** Minutes that must pass after a report before trouble brings the next one sooner. */
    troubleMinutes: z.number().positive().default(5),
    /** Minutes between the report agent's turns; absent keeps the report agent off. */
    agentEveryMinutes: z.number().positive().optional(),
    /** Delivery of each report series; absent pushes nothing. */
    push: reportPushSchema.optional(),
  })
  .strict();
