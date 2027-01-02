/**
 * The published status snapshot schema: `status.json` and `factory status
 * --json|--yaml` answer one document, and `factory schemas` exports this shape.
 */

import { z } from "zod";
import type { StatusDocument } from "./status-types.js";
import { causeSchema, steerRouteSchema } from "./types.js";
import { GATE_ADJUDICATION_DISPOSITIONS } from "./types/gate-adjudication.js";
import {
  cicdConcernKindSchema,
  devPipelineOutcomeSchema,
} from "./types/outcome.js";

const goalStatusSchema = z.enum(["active", "done", "blocked"]);
const taskStatusSchema = z.enum([
  "pending",
  "ready",
  "running",
  "merged",
  "finished",
  "parked",
  "cancelled",
]);
const taskKindSchema = z.enum(["development", "spike"]);
const concernKindSchema = z.enum([
  "debt",
  "risk",
  "uncertainty",
  "plan",
  "choice",
  "upscope",
  "forward",
]);
const steerStateSchema = z.enum(["waiting", "routed", "answered", "processed"]);

const taskSchema = z
  .object({
    slug: z.string(),
    title: z.string(),
    status: taskStatusSchema,
    kind: taskKindSchema,
    epic: z.string().optional(),
    round: z.number().int(),
    turns: z.number().int(),
    commit: z.string().optional(),
    cause: causeSchema.optional(),
    supersededBy: z.string().optional(),
    record: z.string().optional(),
  })
  .strict();

const openConcernSchema = z
  .object({
    id: z.string().optional(),
    kind: concernKindSchema,
    text: z.string(),
    evidence: z.string().optional(),
    source: z.string(),
    record: z.string().optional(),
  })
  .strict();

const steerSchema = z
  .object({
    id: z.string(),
    state: steerStateSchema,
    route: steerRouteSchema.optional(),
    answer: z.string().optional(),
    record: z.string().optional(),
  })
  .strict();

/** Tasks by origin; the vocabulary lives in `origin-metrics.ts`. */
const originsSchema = z
  .object({
    "architect-bullet": z.number().int(),
    "pm-follow-up": z.number().int(),
    "plan-check-new": z.number().int(),
    "plan-check-rework": z.number().int(),
    stall: z.number().int(),
    steer: z.number().int(),
    "pm-derive": z.number().int(),
  })
  .strict();

/** Architect consults by trigger; the vocabulary lives in `origin-metrics.ts`. */
const summonsSchema = z
  .object({
    initial: z.number().int(),
    concerns: z.number().int(),
    "iteration-done": z.number().int(),
    steer: z.number().int(),
    relaunch: z.number().int(),
    // Absent in a status file written before the brief consult existed.
    consult: z.number().int().default(0),
    unknown: z.number().int(),
  })
  .strict();

const duplicateSeqSchema = z
  .object({
    seq: z.number().int(),
    records: z.array(z.string()),
  })
  .strict();

const costSchema = z
  .object({
    turns: z.number().int(),
    tokens: z.number().int(),
    harnessCostUsd: z.number().nullable(),
    listCostUsd: z.number().nullable(),
    unpricedTurns: z.number().int(),
  })
  .strict();

const workSchema = z
  .object({
    turns: z.number().int(),
    edits: z.number().int(),
    addedLines: z.number().int(),
    removedLines: z.number().int(),
    testRuns: z.number().int(),
  })
  .strict();

const summarySchema = z
  .object({
    source: z.enum(["pm", "mechanical"]),
    text: z.string(),
    iteration: z.number().int(),
    record: z.string().optional(),
  })
  .strict();

const tasksSchema = z
  .object({
    open: z.array(taskSchema),
    merged: z.array(taskSchema),
    finished: z.array(taskSchema),
    parked: z.array(taskSchema),
    superseded: z.array(taskSchema),
    cancelled: z.array(taskSchema),
  })
  .strict();

const distanceSchema = z
  .object({
    pending: z.array(z.string()),
    parks: z.array(z.string()),
    openDebt: z.number().int(),
  })
  .strict();

const costTotalSchema = z
  .object({
    harnessCostUsd: z.number().nullable(),
    listCostUsd: z.number().nullable(),
    harnessCostPerMergedTask: z.number().nullable(),
    listCostPerMergedTask: z.number().nullable(),
    unpricedTurns: z.number().int(),
    byRole: z.record(z.string(), costSchema),
    byModel: z.record(z.string(), costSchema),
  })
  .strict();

const workTotalSchema = z
  .object({
    turns: z.number().int(),
    edits: z.number().int(),
    addedLines: z.number().int(),
    removedLines: z.number().int(),
    testRuns: z.number().int(),
    byRole: z.record(z.string(), workSchema),
    byModel: z.record(z.string(), workSchema),
  })
  .strict();

const stopSchema = z
  .object({
    reason: z.enum([
      "done",
      "blocked",
      "iteration-limit",
      "promote",
      "interrupted",
      "infra",
    ]),
    cause: z.string().optional(),
    interruptedBy: z.enum(["SIGINT", "SIGTERM", "SIGHUP"]).optional(),
  })
  .strict();

const deliveryRowSchema = z
  .object({
    slug: z.string(),
    line: z.number().int(),
    satisfied: z.string().optional(),
    planned: z.array(z.string()),
    tbd: z.string().optional(),
    epic: z.string().optional(),
    epicStatus: z.string().optional(),
  })
  .strict();

const architectDecisionSchema = z
  .object({
    decision: z.string(),
    options: z.array(z.string()),
    rationale: z.string(),
  })
  .strict();

const architectSchema = z
  .object({
    summary: z.string(),
    iteration: z.number().int(),
    decision: z.enum(["continue", "done", "blocked"]).optional(),
    record: z.string().optional(),
    decisions: z.array(architectDecisionSchema),
    tradeoffs: z.array(z.string()),
  })
  .strict();

const cicdDispositionSchema = z
  .object({
    identity: z.string().min(1),
    kind: z.enum(["architect", "escalation", "task", "pipeline"]),
    seq: z.number().int().nonnegative(),
    resolvedSeq: z.number().int().nonnegative().optional(),
    slug: z.string().min(1).optional(),
    outcome: devPipelineOutcomeSchema,
    couldNotStart: z.literal(true).optional(),
    source: z.string().min(1),
    worktree: z.string().min(1),
  })
  .strict();

const coalescedCicdConcernSchema = z
  .object({
    seq: z.number().int().nonnegative(),
    concernSeq: z.number().int().nonnegative(),
    slug: z.string().min(1),
    step: z.string().min(1),
    source: z.string().min(1),
    kind: cicdConcernKindSchema,
    summary: z.string().min(1),
    evidence: z.string().min(1).optional(),
    disposition: cicdDispositionSchema,
  })
  .strict();

const leaseMinimumSchema = z
  .object({
    cores: z.number().optional(),
    memoryMb: z.number().optional(),
    cpuPercent: z.number().optional(),
  })
  .strict();

const leaseSemaphoreSchema = z
  .object({
    scope: z.string(),
    name: z.string(),
    max: z.number().int().positive(),
    tier: z.number().int().nonnegative(),
    declaredIn: z.string(),
    allSlots: z.boolean().optional(),
  })
  .strict();

const leaseWaitReasonSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("semaphore"),
      scope: z.string(),
      name: z.string(),
      held: z.number().int().nonnegative(),
      limit: z.number().int().positive(),
      reservedByStarved: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.enum(["cores", "memoryMb", "cpuPercent"]),
      required: z.number().nonnegative(),
      available: z.number().nonnegative(),
      reserved: z.number().nonnegative(),
      total: z.number().nonnegative(),
      reservedByStarved: z.boolean().optional(),
    })
    .strict(),
]);

const leaseSnapshotEntrySchema = z
  .object({
    id: z.number().int(),
    ownerPid: z.number().int().positive(),
    ownerStartTime: z.string().optional(),
    ownerBootId: z.string().optional(),
    priority: z.number(),
    enqueuedAt: z.number(),
    grantedAt: z.number().optional(),
    waitMs: z.number().nonnegative(),
    runMs: z.number().nonnegative().optional(),
    semaphores: z.array(leaseSemaphoreSchema),
    minimum: leaseMinimumSchema.optional(),
    waitingFor: z.array(leaseWaitReasonSchema).optional(),
  })
  .strict();

const leaseConflictSchema = z
  .object({
    scope: z.string(),
    name: z.string(),
    effectiveMax: z.number().int().positive(),
    declarations: z.array(
      z
        .object({
          max: z.number().int().positive(),
          declaredIn: z.string(),
        })
        .strict(),
    ),
  })
  .strict();

const leaseStoreStatusSchema = z
  .object({
    holds: z.array(leaseSnapshotEntrySchema),
    waiting: z.array(leaseSnapshotEntrySchema),
    conflicts: z.array(leaseConflictSchema),
  })
  .strict();

const statusGateAdjudicationSchema = z
  .object({
    slug: z.string().optional(),
    gate: z.string().min(1),
    test: z.string().min(1).optional(),
    repo: z.string().min(1).optional(),
    disposition: z.enum(GATE_ADJUDICATION_DISPOSITIONS),
    evidence: z.string().min(1),
    failure: z.string().min(1),
    reason: z.string().min(1),
    judge: z.string().min(1),
    seq: z.number().int().nonnegative(),
    record: z.string().min(1),
  })
  .strict();

/** The snapshot's published shape; `satisfies` keeps it aligned with the types. */
export const statusSchema = z
  .object({
    goal: z.string(),
    status: goalStatusSchema,
    iteration: z.number().int(),
    iterations: z.number().int(),
    updatedAt: z.string(),
    summary: summarySchema,
    tasks: tasksSchema,
    distance: distanceSchema,
    recordedConcerns: z.number().int(),
    packBytes: z.number().int().optional(),
    openConcerns: z.array(openConcernSchema),
    gateAdjudications: z.array(statusGateAdjudicationSchema).optional(),
    cicdCoalesced: z.array(coalescedCicdConcernSchema).optional(),
    steers: z.array(steerSchema),
    origins: originsSchema,
    summons: summonsSchema,
    duplicateSeqs: z.array(duplicateSeqSchema).optional(),
    stop: stopSchema.optional(),
    delivery: z.array(deliveryRowSchema).optional(),
    runLog: z.string().optional(),
    cost: costTotalSchema,
    work: workTotalSchema,
    epics: z.record(z.string(), z.array(z.string())).optional(),
    architect: architectSchema.optional(),
    leases: leaseStoreStatusSchema.optional(),
  })
  .strict() satisfies z.ZodType<StatusDocument>;
