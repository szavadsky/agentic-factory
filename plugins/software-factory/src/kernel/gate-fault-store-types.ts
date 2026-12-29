/** Shapes and schema for the goal-scoped gate fault state (see gate-fault-store). */
import { z } from "zod";

const gateFaultStreakSchema = z
  .object({
    target: z.string().min(1),
    signature: z.string(),
    count: z.number().int().min(0),
    consulted: z.boolean(),
  })
  .strict();

const gateFaultDownSchema = z
  .object({
    target: z.string().min(1),
    signature: z.string(),
    reason: z.string(),
    at: z.number(),
  })
  .strict();

export const gateFaultStateSchema = z
  .object({
    version: z.literal(1),
    streaks: z.array(gateFaultStreakSchema).default([]),
    down: z.array(gateFaultDownSchema).default([]),
  })
  .strict();

export type PersistedGateFaultStreak = z.infer<typeof gateFaultStreakSchema>;
export type PersistedGateFaultDown = z.infer<typeof gateFaultDownSchema>;
export type PersistedGateFaultState = z.infer<typeof gateFaultStateSchema>;
