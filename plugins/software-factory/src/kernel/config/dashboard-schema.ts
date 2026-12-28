/** Dashboard server config schema and defaults. */

import { z } from "zod";

export const DEFAULT_DASHBOARD_HOST = "127.0.0.1";
export const DEFAULT_DASHBOARD_PORT_MIN = 4340;
export const DEFAULT_DASHBOARD_PORT_MAX = 4399;

export const dashboardConfigSchema = z
  .object({
    /** Whether `factory run` starts the dashboard server beside the launch. */
    enabled: z.boolean().default(true),
    /** Bind address; loopback by default, configure a wider address (e.g. `0.0.0.0`) explicitly. */
    host: z
      .string()
      .min(1)
      .regex(/^\S+$/, "dashboard.host must not contain whitespace")
      .default(DEFAULT_DASHBOARD_HOST),
    /** Inclusive start of the port range the server tries to bind. */
    portMin: z
      .number()
      .int()
      .min(1)
      .max(65535)
      .default(DEFAULT_DASHBOARD_PORT_MIN),
    /** Inclusive end of the port range the server tries to bind. */
    portMax: z
      .number()
      .int()
      .min(1)
      .max(65535)
      .default(DEFAULT_DASHBOARD_PORT_MAX),
  })
  .strict()
  .refine((cfg) => cfg.portMin <= cfg.portMax, {
    message: "dashboard.portMin must be <= dashboard.portMax",
    path: ["portMax"],
  });
