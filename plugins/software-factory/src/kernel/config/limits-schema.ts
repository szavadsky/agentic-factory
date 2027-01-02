/** The run config's `limits` block: bounds of one launch and its turns. */

import { z } from "zod";
import { timeoutsSchema } from "./flow-schema.js";

/** Amends one parked slug may receive per iteration when the run config says nothing. */
export const DEFAULT_PARK_AMENDS = 1;
export const DEFAULT_RESUME_REPAIR_TURNS = 2;

export const limitsSchema = z
  .object({
    /**
     * Semaphore every dispatch-admitted agent turn holds; script-only turns
     * hold the script semaphore instead and never the agentic counts.
     */
    overallSemaphore: z.string().min(1).optional(),
    /**
     * Semaphore every script-only turn holds; absent uses the implicit
     * `script` semaphore (max DEFAULT_SCRIPT_SEMAPHORE_MAX) unless a layer
     * declares that name.
     */
    scriptSemaphore: z.string().min(1).optional(),
    iterations: z.number().int().positive().default(1),
    /** Plan-checker rounds one consult owns; exhausted rounds consult the architect. */
    planCheckRounds: z.number().int().positive().default(2),
    /** PM repair turns a problematic resume may spend before a still-broken artifact stops the launch; absent uses DEFAULT_RESUME_REPAIR_TURNS. */
    resumeRepairTurns: z.number().int().positive().optional(),
    /** Amends one parked slug may receive per iteration; a further amend is refused. */
    parkAmends: z.number().int().nonnegative().optional(),
    /** Optional drain limits for one iteration. */
    turns: z.number().int().positive().optional(),
    /** Optional launch wall bound in minutes. */
    wallMinutes: z.number().positive().optional(),
    /** Optional launch USD bound across iterations. */
    usd: z.number().positive().optional(),
    /** Optional USD brake: crossing it drains the iteration. */
    iterationUsd: z.number().positive().optional(),
    /** Optional launch and per-iteration bounds on subscription-backed agent calls. */
    subscriptionUse: z.number().int().positive().optional(),
    iterationSubscriptionUse: z.number().int().positive().optional(),
    turnMinutes: z.number().positive().optional(),
    /** Run-wide tier bounds; override step and alias bounds per tier. */
    timeouts: timeoutsSchema.optional(),
    /** Optional per-iteration wall bound in minutes. */
    iterationMinutes: z.number().positive().optional(),
    /**
     * Seconds between retries in wait-and-retry infra mode, and the non-quota
     * tier recovery cooldown; bounded to stay positive and finite in ms.
     */
    infraRetrySeconds: z
      .number()
      .min(0.001)
      .max(Number.MAX_SAFE_INTEGER / 1000)
      .optional(),
    /**
     * Total seconds one launch may spend waiting out infrastructure outages
     * across all wait-and-retry pauses; past it the launch ends resumable.
     */
    infraWaitSeconds: z
      .number()
      .min(0.001)
      .max(Number.MAX_SAFE_INTEGER / 1000)
      .optional(),
    /**
     * How long a stable inbox steer waits before it interrupts a running turn,
     * in seconds; defaults to 60. The inbox is watched every few seconds, so a
     * steer dropped during a long turn is answered well inside that turn.
     */
    steerDebounceSeconds: z.number().positive().optional(),
    minTmpFreeBytes: z.number().int().nonnegative().optional(),
  })
  .strict()
  .default(() => ({
    iterations: 1,
    planCheckRounds: 2,
  }));
