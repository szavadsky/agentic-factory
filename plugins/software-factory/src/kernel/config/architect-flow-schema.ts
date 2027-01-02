/** Architect-flow step and flow schemas: built-in and custom steps, launch reasons, parity. */

import { z } from "zod";
import type { ArchitectureFlow } from "../types.js";
import {
  ARCHITECT_REASONS,
  BUILTIN_ARCHITECTURE_FLOW_STEPS,
  FLOW_PARITIES,
} from "../types.js";
import { baseStepSchema } from "./step-schema-base.js";

/** The fields of one architect-flow step, which an overlay may patch one by one. */
export const architectureFlowStepFields = baseStepSchema
  .extend({
    repairPrompt: z.string().min(1).optional(),
    unfinishedPrompt: z.string().min(1).optional(),
    deliverable: z.string().min(1).optional(),
    schema: z.string().min(1).optional(),
    preparesPack: z.boolean().optional(),
    session: z.literal("architect").optional(),
  })
  .strict();

/** A built-in architect-flow step binds its stage; a custom one names prompt and alias. */
export const architectureFlowStepSchema = architectureFlowStepFields
  .refine(
    (step) =>
      BUILTIN_ARCHITECTURE_FLOW_STEPS.includes(
        step.id as (typeof BUILTIN_ARCHITECTURE_FLOW_STEPS)[number],
      ) ||
      (step.prompt !== undefined &&
        (step.alias !== undefined || step.role !== undefined)),
    {
      message: "a non-built-in architect flow step needs a prompt and an alias",
      path: ["prompt"],
    },
  )
  .refine(
    (step) =>
      !BUILTIN_ARCHITECTURE_FLOW_STEPS.includes(
        step.id as (typeof BUILTIN_ARCHITECTURE_FLOW_STEPS)[number],
      ) ||
      (step.prompt === undefined &&
        step.alias === undefined &&
        step.role === undefined &&
        step.repairPrompt === undefined &&
        step.unfinishedPrompt === undefined &&
        step.deliverable === undefined &&
        step.preparesPack === undefined &&
        step.session === undefined),
    {
      message:
        "a built-in architect flow step cannot name a prompt, alias, role, repair prompt, unfinished prompt, deliverable, pack preparation or session",
      path: ["id"],
    },
  );

/** The keys that select the consults a flow runs on, in full and overlay flows alike. */
export const architectureFlowSelectorFields = {
  when: z.array(z.enum(ARCHITECT_REASONS)).min(1),
  parity: z.enum(FLOW_PARITIES).optional(),
};

export function hasDistinctStepIds(steps: readonly { id: string }[]): boolean {
  return new Set(steps.map((step) => step.id)).size === steps.length;
}

/** One launch-reason flow: reasons, optional parity and steps ending in `pm`. */
export const architectureFlowSchema = z
  .object({
    ...architectureFlowSelectorFields,
    steps: z.array(architectureFlowStepSchema).min(1),
  })
  .strict()
  .refine((flow) => hasDistinctStepIds(flow.steps), {
    message: "an architect flow's steps must not repeat a step id",
    path: ["steps"],
  })
  .refine(
    (flow) => flow.steps.filter((step) => step.id === "architect").length === 1,
    {
      message: "an architect flow must name exactly one architect step",
      path: ["steps"],
    },
  )
  .refine((flow) => flow.steps.at(-1)?.id === "pm", {
    message: "an architect flow must end at the pm step",
    path: ["steps"],
  })
  .refine(
    (flow) =>
      flow.steps.filter((step) => step.preparesPack).length <= 1 &&
      flow.steps.every(
        (step, index) =>
          !step.preparesPack ||
          flow.steps.slice(index + 1).some((next) => next.id === "architect"),
      ),
    {
      message:
        "a flow names at most one pack-preparing step, before the architect",
      path: ["steps"],
    },
  )
  .refine(
    (flow) =>
      flow.steps.every(
        (step, index) =>
          !step.session ||
          flow.steps.findIndex((other) => other.id === "architect") < index,
      ),
    {
      message: "a step with session: architect must follow the architect step",
      path: ["steps"],
    },
  );

/** A step list per launch reason; a reason no list names runs the initial flow. */
export const architectureFlowsSchema = z
  .array(architectureFlowSchema)
  .min(1)
  .transform((flows) => flows as ArchitectureFlow[]);
