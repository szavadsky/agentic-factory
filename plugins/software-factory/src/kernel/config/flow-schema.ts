/** Turn, flow, task-type, architecture and hierarchy schemas. */

import { z } from "zod";
import { dagEdges, topoSort } from "../dag.js";
import { stepGitAccess } from "../flow-steps.js";
import type {
  BoundaryStep,
  BuiltinIngestionId,
  FlowDefinition,
  FlowStep,
  FlowTargets,
  IngestionStepConfig,
} from "../types.js";
import { BOUNDARY_STEPS, BUILTIN_INGESTION_IDS } from "../types.js";
import { architectureFlowsSchema } from "./architect-flow-schema.js";
import { followUpSchema } from "./follow-up-schema.js";
import { baseStepSchema } from "./step-schema-base.js";

const ingestionClassSchema = z.enum(["trivial", "task", "bigger"]);

/** One ingestion step: a built-in id binds to kernel code, a custom id needs a prompt and an alias. */
export const ingestionStepSchema = baseStepSchema
  .extend({
    deliverable: z.string().min(1).optional(),
    when: z
      .union([
        ingestionClassSchema.transform((cls) => [cls]),
        z.array(ingestionClassSchema),
      ])
      .optional(),
  })
  .strict()
  .superRefine((step, ctx) => {
    if (BUILTIN_INGESTION_IDS.includes(step.id as BuiltinIngestionId)) {
      // The classifier's prompt and alias live on boundary.front; a built-in
      // step that names its own would be a second, ignored source.
      if (
        step.prompt !== undefined ||
        step.alias !== undefined ||
        step.role !== undefined ||
        step.deliverable !== undefined ||
        step.when !== undefined
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `built-in ingestion step "${step.id}" takes only its id`,
          path: ["id"],
        });
      }
      return;
    }
    if (!step.prompt) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `unknown ingestion step "${step.id}" needs a prompt`,
        path: ["prompt"],
      });
    }
    if (step.alias === undefined && step.role === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `unknown ingestion step "${step.id}" needs an alias or role`,
        path: ["alias"],
      });
    }
  });

export const DEFAULT_INGESTION_STEPS: IngestionStepConfig[] = [
  { id: "branch" },
  { id: "front" },
];

/**
 * The goal-start sequence: branch first, exactly one `front`, no repeated ids,
 * and no `when` ahead of front.
 */
export const ingestionSchema = z
  .array(ingestionStepSchema)
  .min(1)
  .refine(
    (steps) => steps[0]?.id === "branch",
    'the first ingestion step must be "branch"',
  )
  .refine(
    (steps) => steps.filter((step) => step.id === "front").length === 1,
    'the ingestion steps must declare exactly one "front" step',
  )
  .refine((steps) => {
    const front = steps.findIndex((step) => step.id === "front");
    if (front < 0) return true;
    return steps.slice(0, front).every((step) => step.when === undefined);
  }, 'a step before "front" cannot name `when`: the class is not known yet')
  .refine(
    (steps) => new Set(steps.map((step) => step.id)).size === steps.length,
    "ingestion step ids must not repeat",
  );

/** One step's prompt template and run-config alias. */
export const turnSchema = z
  .object({
    prompt: z.string().min(1),
    alias: z.string().min(1),
    role: z.string().min(1).optional(),
    /** Kernel outcome schema name this turn delivers. */
    schema: z.string().min(1).optional(),
    /** Prompt template for the missing-outcome repair ask; defaults to `delivery-repair`. */
    repairPrompt: z.string().min(1).optional(),
    /** Prompt template for the no-outcome-at-all ask; absent keeps the repair ask. */
    unfinishedPrompt: z.string().min(1).optional(),
    /** Product the turn must deliver; defaults by expectation, else `outcome`. */
    deliverable: z.string().min(1).optional(),
  })
  .strict();

/** One tier bound in milliseconds; zero is refused (an omitted tier inherits the next layer's bound, ultimately the default). */
const tierMsSchema = z.number().int().positive();

/**
 * Per-tier turn bounds at any layer (flow step, alias, run limits). Every
 * tier is optional; layers merge per tier over the defaults. The legacy
 * `idleMs`/`wallMs` spellings still parse as `noProgressMs`/`abortMs`.
 */
export const timeoutsSchema = z
  .object({
    responseMs: tierMsSchema.optional(),
    noProgressMs: tierMsSchema.optional(),
    abortMs: tierMsSchema.optional(),
    idleMs: tierMsSchema.optional(),
    wallMs: tierMsSchema.optional(),
  })
  .strict()
  .transform((timeouts) => ({
    ...(timeouts.responseMs !== undefined
      ? { responseMs: timeouts.responseMs }
      : {}),
    ...(timeouts.noProgressMs !== undefined || timeouts.idleMs !== undefined
      ? { noProgressMs: timeouts.noProgressMs ?? timeouts.idleMs }
      : {}),
    ...(timeouts.abortMs !== undefined || timeouts.wallMs !== undefined
      ? { abortMs: timeouts.abortMs ?? timeouts.wallMs }
      : {}),
  }));

/** A step's change-request budget and the step id that answers it. */
export const changesSchema = z
  .object({
    max: z.number().int().nonnegative(),
    to: z.string().min(1).optional(),
  })
  .strict();

export const stepGitAccessSchema = z.enum(["read", "write"]);

/** One flow step; `review` marks the step that consumes a review round. */
export const flowStepSchema = baseStepSchema
  .extend({
    /** Git access: `read` discards edits and local commits after the turn; `write` commits them. */
    git: stepGitAccessSchema.optional(),
    semaphores: z.array(z.string().min(1)).optional(), // named step limits
    /** Record-relative outcome path; absent writes outcome/<id>.yaml. */
    outcomePath: z.string().min(1).optional(),
    /** Role outcome schema name in `OUTCOME_SCHEMAS`; absent derives from step flags. */
    schema: z.string().min(1).optional(),
    /** Prompt template for the missing-outcome repair ask; defaults to `delivery-repair`. */
    repairPrompt: z.string().min(1).optional(),
    /** Prompt template for the no-outcome-at-all ask; absent keeps the repair ask. */
    unfinishedPrompt: z.string().min(1).optional(),
    /** Product the turn must deliver; defaults by expectation, else `outcome`. */
    deliverable: z.string().min(1).optional(),
    review: z.boolean().default(false),
    /** QA acceptance step: its own schema, verdict and gate handoff. */
    qa: z.boolean().default(false),
    /** Review adjudication: `all` cycles or only the last change-bearing one. */
    adjudicate: z.enum(["last", "all"]).optional(),
    /** Validate-review reaction: re-run the author after adjudication. */
    iterateAuthor: z.boolean().optional(),
    /** Change requests this step may issue and the step that answers them. */
    changes: changesSchema.optional(),
    /** Retired: read as `changes.max`; never written. */
    changeRequests: z.number().int().nonnegative().optional(),
    /** Aliases later attempts run on after failure-kind launches, in order. */
    alternates: z.array(z.string().min(1)).optional(),
    escalation: z
      .object({
        afterLaunches: z.number().int().nonnegative(),
        alias: z.string().min(1),
      })
      .strict()
      .optional(),
    /** How this step's later turn follows the one it repairs. */
    followUp: followUpSchema.optional(),
    /** Step-level tier bounds; per-alias and run-limits bounds override them per tier. */
    timeouts: timeoutsSchema.optional(),
    /**
     * Steps that complete before this one becomes ready. A flow that names no
     * `after` is a plain linear flow; every other flow must name `after` on
     * every step (see `flowSchema` below).
     */
    after: z.array(z.string().min(1)).optional(),
  })
  .strict()
  .refine(
    (step) =>
      step.prompt !== undefined &&
      (step.alias !== undefined || step.role !== undefined),
    {
      message: "a step needs a prompt and an alias",
      path: ["prompt"],
    },
  )
  .refine(
    (step) =>
      step.alternates === undefined ||
      step.alias !== undefined ||
      step.role !== undefined,
    {
      message: "alternates need a step alias to alternate with",
      path: ["alternates"],
    },
  )
  .refine(
    (step) =>
      step.escalation === undefined ||
      step.alias !== undefined ||
      step.role !== undefined,
    {
      message: "escalation needs a step alias to escalate from",
      path: ["escalation"],
    },
  )
  .refine((step) => !(step.review && step.qa), {
    message: "a step is either a review or a QA acceptance step, not both",
    path: ["qa"],
  })
  .refine((step) => !(step.adjudicate && (step.review || step.qa)), {
    message:
      "an adjudicate step is neither a review nor a QA step: it re-judges the review before it",
    path: ["adjudicate"],
  })
  .refine(
    (step) => step.changes === undefined || step.changeRequests === undefined,
    {
      message: "a step names either changes or changeRequests, not both",
      path: ["changeRequests"],
    },
  )
  .refine(
    (step) =>
      step.adjudicate === undefined ||
      (step.changes === undefined && step.changeRequests === undefined),
    {
      message:
        "an adjudicate step takes no changes: the review it follows owns the bound",
      path: ["changes"],
    },
  )
  .refine(
    (step) => step.iterateAuthor === undefined || step.adjudicate !== undefined,
    {
      message:
        "iterateAuthor needs an adjudicate step: it is the validate-review reaction",
      path: ["iterateAuthor"],
    },
  )
  .transform((step) => {
    const { changeRequests, ...rest } = step;
    if (changeRequests === undefined) return rest;
    return { ...rest, changes: { max: changeRequests } };
  });

/** One trouble target: a step id of the flow, or a target-only step definition. */
const flowTargetSchema = z.union([z.string().min(1), flowStepSchema]);

/** A flow's canonical shape: the normal step list and its trouble targets. */
const flowBaseSchema = z
  .object({
    steps: z.array(flowStepSchema).min(1),
    /** Trouble targets: the steps that answer a conflict, a red gate or a stuck flow. */
    on: z
      .object({
        conflict: flowTargetSchema.optional(),
        red: flowTargetSchema.optional(),
        stuck: flowTargetSchema.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

type FlowTargetInput = z.output<typeof flowBaseSchema>["on"];

/** Resolves target references to the flow's steps, or a target-only step. */
function resolveFlowTargets(
  steps: readonly FlowStep[],
  on: FlowTargetInput,
): FlowTargets | undefined {
  if (on === undefined) return undefined;
  const byId = new Map(steps.map((step) => [step.id, step]));
  const targets: FlowTargets = {};
  for (const key of ["conflict", "red", "stuck"] as const) {
    const target = on[key];
    if (target === undefined) continue;
    if (typeof target === "string") {
      const step = byId.get(target);
      if (step) targets[key] = step;
    } else {
      targets[key] = byId.get(target.id) ?? target;
    }
  }
  return Object.keys(targets).length > 0 ? targets : undefined;
}

export const flowSchema = flowBaseSchema
  .superRefine((flow, ctx) => {
    const ids = flow.steps.map((step) => step.id);
    if (new Set(ids).size !== ids.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "a flow's steps must not repeat a step id",
        path: ["steps"],
      });
    }
    flow.steps.forEach((step, index) => {
      if (
        step.adjudicate !== undefined &&
        flow.steps[index - 1]?.review !== true
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "an adjudicate step must directly follow a review step: it adjudicates that review's findings",
          path: ["steps"],
        });
      }
      const to = step.changes?.to;
      if (to === undefined) return;
      const target = flow.steps.findIndex((other) => other.id === to);
      if (target < 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `changes.to "${to}" names no step`,
          path: ["steps", index, "changes", "to"],
        });
      } else if (target >= index) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `changes.to "${to}" names no earlier step`,
          path: ["steps", index, "changes", "to"],
        });
      }
    });
    for (const key of ["conflict", "red", "stuck"] as const) {
      const target = flow.on?.[key];
      if (typeof target === "string" && !ids.includes(target)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `target "${target}" names no step`,
          path: ["on", key],
        });
      }
    }
    const resolvedOn = resolveFlowTargets(flow.steps, flow.on);
    for (const key of ["conflict", "red"] as const) {
      const target = resolvedOn?.[key];
      if (target !== undefined && stepGitAccess(target) === "read") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `on.${key} target "${target.id}" is read-only (git: read) and cannot repair`,
          path: ["on", key],
        });
      }
    }
    const agentIds = new Set(ids);
    for (const step of flow.steps) {
      if (step.after === undefined) continue;
      const missing = step.after.filter(
        (pred) => pred === step.id || !agentIds.has(pred),
      );
      if (missing.length > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "a step's after must name agent steps in the flow and exclude the step itself",
          path: ["steps"],
        });
        break;
      }
    }
    if (!flow.steps.some((step) => step.after !== undefined)) return;
    const graph = dagEdges({ steps: flow.steps });
    const preds = new Map(flow.steps.map((step, i) => [step.id, graph[i]!]));
    if (
      topoSort(
        flow.steps.map((s) => s.id),
        (id) => preds.get(id)!,
      ).length !== flow.steps.length
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "a flow's after edges must not cycle",
        path: ["steps"],
      });
    }
  })
  .transform((flow): FlowDefinition => {
    const on = resolveFlowTargets(flow.steps, flow.on);
    return {
      steps: flow.steps,
      ...(on !== undefined ? { on } : {}),
      ...(flow.steps.some((step) => step.after !== undefined)
        ? { dag: true }
        : {}),
    };
  });

/**
 * One task type: the flow a task runs, whether it is a spike or development
 * work, the kernel output schema its turns deliver, and the one line that
 * tells a planner when the type fits. The type owns all of it so a task file
 * cannot pair a spike kind with a review-only flow, and a planner never picks a
 * type from its name alone.
 */

/** One task type group: the line telling a planner when to issue any of its types. */

/** Every boundary step names its prompt and alias; unknown steps are refused. */
export const boundarySchema = z
  .object(
    Object.fromEntries(
      BOUNDARY_STEPS.map((step) => [step, turnSchema]),
    ) as Record<BoundaryStep, typeof turnSchema>,
  )
  .strict();

/** A repo override may retarget one boundary step without restating the rest. */
export const boundaryOverrideSchema = z
  .object(
    Object.fromEntries(
      BOUNDARY_STEPS.map((step) => [step, turnSchema.optional()]),
    ) as Record<BoundaryStep, z.ZodOptional<typeof turnSchema>>,
  )
  .strict();

/**
 * An architecture prompt: the reviewers supply the aliases, the architect
 * boundary step supplies the return's alias.
 */
const promptSpecSchema = turnSchema.omit({ alias: true, role: true });

/** The plan review flow: its prompt, reviewers, and the architect's return. */
export const architectureSchema = z
  .object({
    planReview: promptSpecSchema,
    reviewers: z.array(z.string().min(1)).min(1),
    architectReturn: z.enum(["on-technical-concerns", "never"]),
    planReturn: promptSpecSchema.optional(),
    flows: architectureFlowsSchema.optional(),
  })
  .strict()
  .refine(
    (architecture) =>
      architecture.architectReturn === "never" ||
      architecture.planReturn !== undefined,
    {
      message: "an architect return needs a planReturn prompt",
      path: ["planReturn"],
    },
  );

/** A repo override may retarget one architecture key without restating the rest. */

/**
 * The hierarchy knob: depth 2 is the default, 1 the single-architect opt-out,
 * and the epic architect's prompt.
 */
export const hierarchySchema = z
  .object({
    depth: z.union([z.literal(1), z.literal(2)]),
    subarchitect: promptSpecSchema,
  })
  .strict();

/** A repo override may set the depth without restating the prompt. */

/** A repo override may patch one flow step by id without restating the rest. */

/** A repo override may retarget one trouble target without restating the rest. */

/** A repo override patches flow steps by id and targets without restating the flow. */
