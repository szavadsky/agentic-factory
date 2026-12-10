import path from "node:path";
import { z } from "zod";
import type { KernelTurnStep } from "./outcome-types.js";
import { qaReportSchema } from "./qa-types.js";
import { packPreparerOutcomeSchema } from "./pack-prep-outcome.js";
import {
  baseOutcomeSchema,
  type FlowStep,
  normalizeSlug,
  type Outcome,
  outcomeRoleFields,
  outcomeSchema,
  outcomeSlugSchema,
  type TaskFile,
  type TaskTypeDefinition,
} from "./types.js";

export { baseOutcomeSchema, normalizeSlug, outcomeSchema, outcomeSlugSchema };

/** Tolerant fallback for `any`-expectation kernel steps and unflagged flow steps. The architect-only `resolveCicdConcern` flag stays architect-only on every other step. */
export const generalOutcomeSchema = baseOutcomeSchema
  .extend({
    resolveCicdConcern: z.never().optional(),
  })
  .loose();

/** Strict implementer outcome: base + replies, CI/CD concern, change summary, and standalone upscope. */
export const implementOutcomeSchema = baseOutcomeSchema
  .extend({
    replies: outcomeRoleFields.replies,
    cicdConcern: outcomeRoleFields.cicdConcern,
    changeSummary: outcomeRoleFields.changeSummary,
    upscope: outcomeRoleFields.upscope,
  })
  .strict();

/** Strict reviewer outcome: base + verdict, findings, standalone upscope, and change summary. */
export const reviewOutcomeSchema = baseOutcomeSchema
  .extend({
    verdict: outcomeRoleFields.verdict,
    findings: outcomeRoleFields.findings,
    upscope: outcomeRoleFields.upscope,
    changeSummary: outcomeRoleFields.changeSummary,
  })
  .strict();

/** Strict adjudicator outcome: base + verdict, merged findings, standalone upscope, and change summary. */
export const adjudicationOutcomeSchema = baseOutcomeSchema
  .extend({
    verdict: outcomeRoleFields.verdict,
    findings: outcomeRoleFields.findings,
    upscope: outcomeRoleFields.upscope,
    changeSummary: outcomeRoleFields.changeSummary,
  })
  .strict();

/**
 * The QA step's own outcome schema: the shared base plus the nested `qa`
 * report and standalone `upscope`. The fields are optional so a
 * `blocked`/`failed` QA turn can stop before deciding; the `qa` expectation
 * requires `qa` on a completed turn.
 */
export const qaOutcomeSchema = baseOutcomeSchema
  .extend({
    qa: qaReportSchema
      .optional()
      .describe("QA step only: accept, or changes with findings"),
    upscope: outcomeRoleFields.upscope,
  })
  .strict();

/** Strict architect / subarchitect outcome: base + decision, decisions, epic consults, marks, review answers, tradeoffs, and CI/CD resolution. */
export const architectOutcomeSchema = baseOutcomeSchema
  .extend({
    decision: outcomeRoleFields.decision,
    decisions: outcomeRoleFields.decisions,
    epicConsults: outcomeRoleFields.epicConsults,
    planReviewMarks: outcomeRoleFields.planReviewMarks,
    statusReviewAnswers: outcomeRoleFields.statusReviewAnswers,
    tradeoffs: outcomeRoleFields.tradeoffs,
    resolveCicdConcern: outcomeRoleFields.resolveCicdConcern,
  })
  .strict();

/** Strict PM outcome: base + steer, stall, and plan-check routes. */
export const pmOutcomeSchema = baseOutcomeSchema
  .extend({
    steerRoutes: outcomeRoleFields.steerRoutes,
    stallRoutes: outcomeRoleFields.stallRoutes,
    planCheckRoutes: outcomeRoleFields.planCheckRoutes,
  })
  .strict();

/** Strict plan-checker outcome: base + planCheck report. */
export const planCheckerOutcomeSchema = baseOutcomeSchema
  .extend({
    planCheck: outcomeRoleFields.planCheck,
  })
  .strict();

/** Strict plan-review outcome: base + planReview findings. */
export const planReviewStepOutcomeSchema = baseOutcomeSchema
  .extend({
    planReview: outcomeRoleFields.planReview,
  })
  .strict();

/** Strict plan-return outcome: base + planReviewMarks only. Takes no decision or verdict. */
export const planReturnOutcomeSchema = baseOutcomeSchema
  .extend({
    planReviewMarks: outcomeRoleFields.planReviewMarks,
  })
  .strict();

/**
 * The kernel's fixed output schemas. A task type or flow step names one of
 * these; it never supplies its own. Adding a schema here is a kernel change,
 * and pre-flight refuses any unknown name.
 */
export const OUTCOME_SCHEMAS = {
  outcome: outcomeSchema,
  general: generalOutcomeSchema,
  implement: implementOutcomeSchema,
  review: reviewOutcomeSchema,
  adjudication: adjudicationOutcomeSchema,
  qa: qaOutcomeSchema,
  architect: architectOutcomeSchema,
  pm: pmOutcomeSchema,
  "plan-checker": planCheckerOutcomeSchema,
  "plan-review": planReviewStepOutcomeSchema,
} as const;

/**
 * Every narrowed outcome schema a step can be contracted to, by contract
 * name: the named `OUTCOME_SCHEMAS` entries plus the two kernel-turn schemas
 * steps name directly. Written to disk as `outcome-<name>.schema.json`
 * beside the generic `outcome.schema.json` so a prompt can name the file
 * its step validates against.
 */
export const NARROWED_OUTCOME_SCHEMAS: Readonly<
  Record<string, z.ZodType<Outcome>>
> = {
  ...Object.fromEntries(
    Object.entries(OUTCOME_SCHEMAS).filter(([name]) => name !== "outcome"),
  ),
  packprep: packPreparerOutcomeSchema,
  planreturn: planReturnOutcomeSchema,
};

/** The directory holding a goal's schema files. */
export function goalSchemasDir(goalDir: string): string {
  return path.join(goalDir, "schemas");
}

/**
 * The schema file name for one outcome contract: the narrowed
 * `outcome-<contract>.schema.json` when `schema` is a registered narrowed
 * schema, else the generic `outcome.schema.json`.
 */
function outcomeSchemaFileName(schema: z.ZodType<Outcome>): string {
  for (const [name, narrowed] of Object.entries(NARROWED_OUTCOME_SCHEMAS)) {
    if (narrowed === schema) return `outcome-${name}.schema.json`;
  }
  return "outcome.schema.json";
}

/** The absolute path of `schema`'s file under `schemasDir`. */
export function outcomeSchemaPathFor(
  schema: z.ZodType<Outcome>,
  schemasDir: string,
): string {
  return path.join(schemasDir, outcomeSchemaFileName(schema));
}

/**
 * The path as a prompt value: absolute under the goal's `schemas` dir, empty
 * on a synthetic runtime that carries no goal directory.
 */
export function outcomeSchemaPathForGoal(
  schema: z.ZodType<Outcome>,
  goalDir: string | undefined,
): string {
  return goalDir === undefined
    ? ""
    : outcomeSchemaPathFor(schema, goalSchemasDir(goalDir));
}

export function outcomeSchemaFor(name: string): z.ZodType<Outcome> | undefined {
  if (!Object.hasOwn(OUTCOME_SCHEMAS, name)) return undefined;
  return OUTCOME_SCHEMAS[name as keyof typeof OUTCOME_SCHEMAS];
}

/** Known schema names for findings that name the accepted set. */
export function outcomeSchemaNames(): string {
  return Object.keys(OUTCOME_SCHEMAS).join(", ");
}

/**
 * The outcome schema a task-flow step enforces: an explicit `step.schema`
 * wins, else the schema implied by today's flags (`qa` -> `qa`, `adjudicate`
 * -> `adjudication`, `review` -> `review`), else a non-default task-type schema,
 * else the tolerant `general` schema.
 */
export function flowStepOutcomeSchema(
  step: FlowStep | undefined,
  fallback?: z.ZodType<Outcome>,
): z.ZodType<Outcome> {
  if (step?.schema !== undefined) {
    const explicit = outcomeSchemaFor(step.schema);
    if (!explicit) {
      throw new Error(
        `step "${step.id}" names schema "${step.schema}": not a kernel outcome schema (${outcomeSchemaNames()})`,
      );
    }
    return explicit;
  }
  if (step?.qa) return qaOutcomeSchema;
  if (step?.adjudicate !== undefined) return adjudicationOutcomeSchema;
  if (step?.review) return reviewOutcomeSchema;
  if (fallback !== undefined && fallback !== outcomeSchema) return fallback;
  return generalOutcomeSchema;
}

const KERNEL_STEP_SCHEMAS: Readonly<
  Record<KernelTurnStep, z.ZodType<Outcome>>
> = {
  architect: architectOutcomeSchema,
  subarchitect: architectOutcomeSchema,
  pm: pmOutcomeSchema,
  plancheck: planCheckerOutcomeSchema,
  planreview: planReviewStepOutcomeSchema,
  digest: generalOutcomeSchema,
  front: generalOutcomeSchema,
  intent: generalOutcomeSchema,
  packprep: packPreparerOutcomeSchema,
  planreturn: planReturnOutcomeSchema,
  steward: generalOutcomeSchema,
  subarchitecthost: generalOutcomeSchema,
  tester: generalOutcomeSchema,
};

/** The outcome schema a built-in kernel turn step enforces at delivery time. */
export function kernelStepOutcomeSchema(
  step: KernelTurnStep,
): z.ZodType<Outcome> {
  return KERNEL_STEP_SCHEMAS[step];
}

/**
 * The schema a task's turns deliver: the type's named schema, or the kernel
 * outcome schema for a legacy file that names no type.
 */
export function taskOutcomeSchema(
  task: TaskFile,
  taskTypes: Record<string, TaskTypeDefinition> = {},
): z.ZodType<Outcome> {
  if (task.type === undefined) return outcomeSchema;
  const definition = Object.hasOwn(taskTypes, task.type)
    ? taskTypes[task.type]
    : undefined;
  if (!definition) {
    throw new Error(
      `task "${task.slug}" has type "${task.type}": type "${task.type}" is not configured`,
    );
  }
  const schema = outcomeSchemaFor(definition.schema);
  if (!schema) {
    throw new Error(
      `task "${task.slug}" type "${task.type}" names schema "${definition.schema}": not a kernel outcome schema (${outcomeSchemaNames()})`,
    );
  }
  return schema;
}
