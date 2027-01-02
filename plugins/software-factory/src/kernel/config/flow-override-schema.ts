/** Repo overlay schemas: partial patches for architecture, hierarchy and flows. */

import { z } from "zod";
import {
  architectureFlowSelectorFields,
  architectureFlowStepFields,
  hasDistinctStepIds,
} from "./architect-flow-schema.js";
import { followUpSchema } from "./follow-up-schema.js";
import { timeoutsSchema, turnSchema } from "./flow-schema.js";

/** An architecture prompt: the reviewers supply the aliases, the architect boundary step supplies the return's alias. */
const promptSpecSchema = turnSchema.omit({ alias: true, role: true });

/** A repo override patches one architect step by id; `enabled: false` switches it off. */
const architectureStepOverrideSchema = architectureFlowStepFields
  .partial()
  .extend({
    id: architectureFlowStepFields.shape.id,
    enabled: z.boolean().optional(),
  });

/** An overlay flow names the consults it patches and only the steps that differ. */
const architectureFlowOverrideSchema = z
  .object({
    ...architectureFlowSelectorFields,
    steps: z
      .array(architectureStepOverrideSchema)
      .min(1)
      .refine(hasDistinctStepIds, {
        message: "an architect flow's steps must not repeat a step id",
      }),
  })
  .strict();

/** A repo override may retarget one architecture key without restating the rest. */
export const architectureOverrideSchema = z
  .object({
    planReview: promptSpecSchema.optional(),
    reviewers: z.array(z.string().min(1)).min(1).optional(),
    architectReturn: z.enum(["on-technical-concerns", "never"]).optional(),
    planReturn: promptSpecSchema.optional(),
    flows: z.array(architectureFlowOverrideSchema).min(1).optional(),
  })
  .strict();

/** A repo override may set the depth without restating the prompt. */
export const hierarchyOverrideSchema = z
  .object({
    depth: z.union([z.literal(1), z.literal(2)]).optional(),
    subarchitect: promptSpecSchema.optional(),
  })
  .strict();

const stepOverrideFields = {
  id: z.string().min(1).optional(),
  extends: z.string().min(1).optional(),
  enabled: z.boolean().optional(),
  prompt: z.string().min(1).optional(),
  alias: z.string().min(1).optional(),
  role: z.string().min(1).optional(),
  git: z.enum(["read", "write"]).optional(),
  schema: z.string().min(1).optional(),
  semaphores: z.array(z.string().min(1)).optional(),
  outcomePath: z.string().min(1).optional(),
  repairPrompt: z.string().min(1).optional(),
  unfinishedPrompt: z.string().min(1).optional(),
  deliverable: z.string().min(1).optional(),
  review: z.boolean().optional(),
  qa: z.boolean().optional(),
  adjudicate: z.enum(["last", "all"]).optional(),
  iterateAuthor: z.boolean().optional(),
  changes: z
    .object({
      max: z.number().int().nonnegative().optional(),
      to: z.string().min(1).optional(),
    })
    .strict()
    .optional(),
  changeRequests: z.number().int().nonnegative().optional(),
  alternates: z.array(z.string().min(1)).optional(),
  escalation: z
    .object({
      afterLaunches: z.number().int().nonnegative(),
      alias: z.string().min(1),
    })
    .strict()
    .optional(),
  followUp: followUpSchema.optional(),
  timeouts: timeoutsSchema.optional(),
  after: z.array(z.string().min(1)).optional(),
};

/** A repo override may patch one flow step by id without restating the rest. */
export const stepOverrideSchema = z.object(stepOverrideFields).strict();

/** A repo override may retarget one trouble target without restating the rest. */
export const targetsOverrideSchema = z
  .object({
    conflict: z.union([z.string().min(1), stepOverrideSchema]).optional(),
    red: z.union([z.string().min(1), stepOverrideSchema]).optional(),
    stuck: z.union([z.string().min(1), stepOverrideSchema]).optional(),
  })
  .strict();

const legacySettlerOverrideSchema = z
  .object({
    changeRequests: z.number().int().nonnegative().optional(),
    alias: z.string().min(1).optional(),
  })
  .strict();

const flowEntryOverrideSchema = z.union([
  z.string().min(1),
  stepOverrideSchema,
]);

/** A repo override patches flow steps by id and targets without restating the flow. */
export const flowOverrideSchema = z.union([
  z
    .object({
      steps: z.array(flowEntryOverrideSchema).optional(),
      on: targetsOverrideSchema.optional(),
      "stopped-task-settler": legacySettlerOverrideSchema.optional(),
    })
    .strict(),
  z.array(flowEntryOverrideSchema),
]);
