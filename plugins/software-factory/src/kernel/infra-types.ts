/** The infra turn's report shape: the gates it discovered, their status and any incident verdict. */

import { z } from "zod";
import type { CheckResult } from "../core/checks/types.js";
import { gateTierSchema } from "./config/repo-schema.js";
import type { InfraCause } from "../harness/types.js";

export const infraGateSchema = z
  .object({
    name: z.string().min(1),
    command: z.string().min(1),
    tier: gateTierSchema,
    status: z.enum(["green", "yellow", "red"]),
    flaky: z.boolean().optional(),
    notes: z.string().min(1).optional(),
  })
  .strict();

const infraIncidentFixSchema = z
  .object({
    layer: z.enum(["repo", "factory", "run"]),
    path: z.string().min(1),
    summary: z.string().min(1),
  })
  .strict();

export const infraIncidentHandlingSchema = z.enum([
  "retry",
  "ignore",
  "fallback",
  "stop-task-types",
  "stop",
  "escalate",
]);

export type InfraHandling = z.infer<typeof infraIncidentHandlingSchema>;

export const infraIncidentSchema = z
  .object({
    verdict: z.enum(["infra", "red"]),
    fix: infraIncidentFixSchema.optional(),
    handling: infraIncidentHandlingSchema.optional(),
    taskTypes: z.array(z.string().min(1)).optional(),
  })
  .strict()
  .superRefine((incident, ctx) => {
    if (incident.verdict === "infra" && incident.handling === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'incident.handling is required when verdict is "infra"',
        path: ["handling"],
      });
    }
    if (incident.verdict === "red" && incident.handling !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'incident.handling must be absent when verdict is "red"',
        path: ["handling"],
      });
    }
  });

type InfraGate = z.infer<typeof infraGateSchema>;
export type InfraIncident = z.infer<typeof infraIncidentSchema>;
export type InfraReport = {
  gates: InfraGate[];
  incident?: InfraIncident;
};

/** A pack gate: the runnable command plus the status the infra turn observed. */
export interface PackGate {
  id: string;
  command: string;
  /** Whether the repo config declares the gate or the infra turn discovered it. */
  source: "configured" | "discovered";
  /** Active run wall in ms excluding wait. */
  wallMs?: number;
  /** Recorded queue wait in ms. */
  waitMs?: number;
  /** Measured host slowdown (>= 1) for the run, absent when not measured. */
  hostSlowdown?: number;
  /** The configured tier; absent in the config is fast. */
  tier: InfraGate["tier"];
  status?: InfraGate["status"];
  flaky?: boolean;
  notes?: string;
}

/** Result of adjudicating persistent gate timeouts or cannot-start checks. */
export interface InfraAdjudicationResult {
  checks: CheckResult[];
  incident?: InfraIncident;
  infra?: { cause: InfraCause; details?: string };
  cancelled?: boolean;
}

/** The adjudication surfaces an infra incident can come from. */
export type InfraIncidentSource = "checks" | "merge-checks" | "goal-head";

/** One infra incident whose prescribed handling the kernel already executed. */
export interface InfraIncidentApplication {
  /** Source, slug, gate names and cause: the same incident keeps this id. */
  id: string;
  handling: InfraHandling;
  source: InfraIncidentSource;
  slug?: string;
  gates: string[];
  cause: string;
  at: string;
}

/**
 * The goal's infra handling state, kept under the kernel records root: an
 * incident that already spent its handling escalates on its next occurrence,
 * `ignore` keeps its gates advisory for the rest of the goal, and
 * `stop-task-types` keeps its types out of dispatch.
 */
export interface InfraHandlingState {
  incidents: InfraIncidentApplication[];
  advisoryGates: Set<string>;
  blockedTaskTypes: Set<string>;
}

export interface KernelExceptionAdjudication {
  incident?: InfraIncident;
  infra?: { cause: InfraCause; details?: string };
  cancelled?: boolean;
}
