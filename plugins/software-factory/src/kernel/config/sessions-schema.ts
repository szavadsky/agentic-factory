/** Run-layer session store, launch history and provider cache policy. */

import { z } from "zod";
import { DEFAULT_ACPX_SESSION_RETENTION_HOURS } from "../../harness/acpx/retention.js";
import { CACHE_TTLS } from "../../harness/types.js";

/** Sessions config block: omitted fields take defaults; an absent block keeps the short cache window. */
export const sessionsConfigSchema = z
  .object({
    /** Empty resolves to <worktreeRoot>/.sessions, outside the repo. */
    dir: z.string().default(""),
    keepRuns: z.number().int().nonnegative().default(5),
    /**
     * Provider cache TTL from omp's enum. A declared sessions block must
     * state it; an absent block keeps the factory's short window.
     */
    retention: z.enum(CACHE_TTLS),
    /**
     * Global acpx session artifacts older than this many hours are pruned at
     * launch; defaults to 48.
     */
    acpxRetentionHours: z
      .number()
      .positive()
      .default(DEFAULT_ACPX_SESSION_RETENTION_HOURS),
  })
  .strict()
  .default(() => ({
    dir: "",
    keepRuns: 5,
    retention: "short" as const,
    acpxRetentionHours: DEFAULT_ACPX_SESSION_RETENTION_HOURS,
  }));
