/** Turn, flow, task-type, architecture and hierarchy schemas. */

import { z } from "zod";
import { dagEdges } from "../dag.js";
import type {
  BoundaryStep,
  BuiltinIngestionId,
  IngestionStepConfig,
} from "../types.js";
import { BOUNDARY_STEPS, BUILTIN_INGESTION_IDS } from "../types.js";
import { architectureFlowsSchema } from "./architect-flow-schema.js";
import { followUpSchema } from "./follow-up-schema.js";
import { baseStepSchema } from "./step-schema-base.js";

const ingestionClassSchema = z.enum(["trivial", "task", "bigger"]);

/** One ingestion step: a built-in id binds to kernel code, a custom id needs a prompt. */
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

/** One flow step; `review` marks the step that consumes a review round. */
export const flowStepSchema = baseStepSchema
  .extend({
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
    /** Review, QA and checks steps: change requests honored before the last call. */
    changeRequests: z.number().int().nonnegative().optional(),
    /** Review-reject strikes before the task parks; zero is refused, since never parking on reject leaves no exit. */
    rejectStrikes: z.number().int().min(1).optional(),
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
      step.id === "checks" ||
      (step.prompt !== undefined &&
        (step.alias !== undefined || step.role !== undefined)),
    {
      message: "a step other than checks needs a prompt and an alias",
      path: ["prompt"],
    },
  )
  .refine((step) => step.id !== "checks" || step.role === undefined, {
    message:
      "a checks step cannot name a role: it runs gates, not an agent turn",
    path: ["role"],
  })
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
    (step) =>
      step.adjudicate === undefined || step.changeRequests === undefined,
    {
      message:
        "an adjudicate step takes no changeRequests: the review it follows owns the bound",
      path: ["changeRequests"],
    },
  )
  .refine(
    (step) => step.iterateAuthor === undefined || step.adjudicate !== undefined,
    {
      message:
        "iterateAuthor needs an adjudicate step: it is the validate-review reaction",
      path: ["iterateAuthor"],
    },
  );

/** Step ids the flow vocabulary reserves; never usable as `after` targets. */
const RESERVED_STEP_IDS = new Set(["checks", "decide", "resolve"]);

/** The decide turn's own budget: change requests it honors before its last call; absent defaults to two. */
const decideSchema = z
  .object({
    changeRequests: z.number().int().nonnegative(),
  })
  .strict();

/** A flow's raw shape: the step list every refinement reads. */
const flowBaseSchema = z
  .object({
    steps: z.array(flowStepSchema).min(1),
    /** Flow-level decide bound; absent leaves each step's own limit in place. */
    decide: decideSchema.optional(),
  })
  .strict();

export const flowSchema = flowBaseSchema
  .refine(
    (flow) => {
      const ids = flow.steps.map((step) => step.id);
      return new Set(ids).size === ids.length;
    },
    {
      message: "a flow's steps must not repeat a step id",
      path: ["steps"],
    },
  )
  .refine(
    (flow) => {
      const steps = flow.steps.filter(
        (step) => step.id !== "checks" && step.id !== "resolve",
      );
      return steps.every(
        (step, index) =>
          step.adjudicate === undefined || steps[index - 1]?.review === true,
      );
    },
    {
      message:
        "an adjudicate step must directly follow a review step: it adjudicates that review's findings",
      path: ["steps"],
    },
  )
  .refine(
    (flow) => {
      // The ready walk only ever visits agent steps, so a reserved id is
      // never a usable target and never carries edges of its own.
      const agentIds = new Set(
        flow.steps
          .filter((step) => !RESERVED_STEP_IDS.has(step.id))
          .map((step) => step.id),
      );
      for (const step of flow.steps) {
        if (step.after === undefined) continue;
        if (RESERVED_STEP_IDS.has(step.id)) return false;
        const missing = step.after.filter(
          (pred) => pred === step.id || !agentIds.has(pred),
        );
        if (missing.length > 0) return false;
      }
      return true;
    },
    {
      message:
        "a step's after must name agent steps in the flow and exclude the step itself",
      path: ["steps"],
    },
  )
  .refine(
    (flow) => {
      // Cycle detection reads the same edges derive's topological order walks.
      const agent = flow.steps.filter(
        (step) => !RESERVED_STEP_IDS.has(step.id),
      );
      if (!agent.some((step) => step.after !== undefined)) return true;
      const graph = dagEdges({ steps: agent });
      const ids = agent.map((step) => step.id);
      // Kahn with list order as the tiebreak, exactly topoOrder's walk.
      const index = new Map(ids.map((id, i) => [id, i]));
      const indegree = new Map(ids.map((id) => [id, 0]));
      const dependents = new Map(ids.map((id) => [id, [] as string[]]));
      for (let i = 0; i < ids.length; i += 1) {
        const pre = new Set(graph[i]!);
        indegree.set(ids[i]!, pre.size);
        for (const pred of pre) dependents.get(pred)!.push(ids[i]!);
      }
      const order: string[] = [];
      const free = ids.filter((id) => indegree.get(id) === 0);
      while (free.length > 0) {
        free.sort((a, b) => index.get(a)! - index.get(b)!);
        const id = free.shift()!;
        order.push(id);
        for (const dependent of dependents.get(id)!) {
          indegree.set(dependent, indegree.get(dependent)! - 1);
          if (indegree.get(dependent) === 0) free.push(dependent);
        }
      }
      return order.length === ids.length;
    },
    {
      message: "a flow's after edges must not cycle",
      path: ["steps"],
    },
  )
  .transform((flow) => ({
    ...flow,
    ...(flow.steps.some((step) => step.after !== undefined)
      ? { dag: true }
      : {}),
  }));

/**
 * One task type: the flow a task runs, whether it is a spike or development
 * work, the kernel output schema its turns deliver, and the one line that
 * tells a planner when the type fits. The type owns all of it so a task file
 * cannot pair a spike kind with a review-only flow, and a planner never picks a
 * type from its name alone.
 */
export const taskTypeSchema = z
  .object({
    flow: z.string().min(1),
    kind: z.enum(["spike", "development"]),
    schema: z.string().min(1),
    /**
     * The type's product may live outside git: the task may finish without a
     * commit. A spike type then never merges; a development type merges only
     * when it did commit. A normal type defaults to false.
     */
    nogit: z.boolean().default(false),
    /**
     * An operator barrier: the task runs no flow; its readiness stops the
     * launch for promotion, and the stop marks it finished for the relaunch.
     */
    promote: z.boolean().default(false),
    /**
     * Kernel-authored only: the type is a marker the kernel writes, never one a
     * planner issues, so the planner-facing type list and the front omit it.
     */
    reserved: z.boolean().optional(),
    /** The `taskTypeGroups` entry this type is rendered under; checked once the process bundle is parsed. */
    group: z.string().min(1),
    /** One line naming the work this type fits; rendered to every planner. */
    useWhen: z.string().min(1),
  })
  .strict()
  .refine((type) => !type.promote || type.kind === "spike", {
    message: "a promote task type needs kind spike: it never merges",
    path: ["promote"],
  });

/** One task type group: the line telling a planner when to issue any of its types. */
export const taskTypeGroupSchema = z
  .object({ useWhen: z.string().min(1) })
  .strict();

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
export const architectureOverrideSchema = z
  .object({
    planReview: promptSpecSchema.optional(),
    reviewers: z.array(z.string().min(1)).min(1).optional(),
    architectReturn: z.enum(["on-technical-concerns", "never"]).optional(),
    planReturn: promptSpecSchema.optional(),
    flows: architectureFlowsSchema.optional(),
  })
  .strict();

/**
 * The hierarchy knob: depth 2 is the default, 1 the single-architect opt-out,
 * the epic architect's prompt, and the opt-in per-epic drain at depth 2.
 */
export const hierarchySchema = z
  .object({
    depth: z.union([z.literal(1), z.literal(2)]),
    /**
     * An epic-scoped urgent steer or checker cause drains only that epic while
     * the goal-wide causes keep the goal gate. Meant for depth 2 only; at depth
     * 1 it is never read.
     */
    allowParallelArchitectFlows: z.boolean().default(false),
    subarchitect: promptSpecSchema,
  })
  .strict();

/** A repo override may set the depth or flag without restating the prompt. */
export const hierarchyOverrideSchema = z
  .object({
    depth: z.union([z.literal(1), z.literal(2)]).optional(),
    allowParallelArchitectFlows: z.boolean().optional(),
    subarchitect: promptSpecSchema.optional(),
  })
  .strict();
