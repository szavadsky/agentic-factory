/** Outcome, concern, steer and review schemas and their inferred types (KERNEL0 §4). */

import { z } from "zod";
import { isJsonObject } from "../../core/json.js";
import { gateAdjudicationSchema } from "./gate-adjudication.js";

/** Contract version stamped on new outcome records; unversioned records are legacy. */
export const OUTCOME_CONTRACT_VERSION = 2;

/**
 * How a task-flow step ends the task:
 * - `integrate`: ready to merge (or finish for a spike); optional `upscope` remainder.
 * - `no-commit`: no commit; `already-done` closes as done and starts dependents,
 *   while `blocked` / `moot` raise a concern and hold only dependents.
 * - `do-not-integrate`: commit kept on the branch; raises a concern and holds only dependents.
 */
export const taskEndingSchema = z.discriminatedUnion("ending", [
  z
    .object({
      ending: z.literal("integrate"),
      upscope: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      ending: z.literal("no-commit"),
      why: z.enum(["already-done", "blocked", "moot"]),
      note: z.string().min(1),
    })
    .strict(),
  z
    .object({
      ending: z.literal("do-not-integrate"),
      wrong: z.string().min(1),
      wouldHelp: z.string().min(1),
    })
    .strict(),
]);
export type Ending = z.infer<typeof taskEndingSchema>;

/** The non-last-call review ending union: `do-not-integrate` is last-call only. */
export const nonLastReviewEndingSchema = z.discriminatedUnion("ending", [
  taskEndingSchema.options[0],
  taskEndingSchema.options[1],
]);

export const concernSchema = z.object({
  kind: z.enum(["debt", "risk", "uncertainty", "plan", "choice", "upscope"]),
  text: z.string().min(1),
  evidence: z.string().optional(),
  dismiss: z.enum(["immaterial"]).optional(),
});

/** One ingested concern's kernel-assigned id: `<recordId>#<n>`, 1-based in the record's outcome. */
export type ConcernId = string;

/** A concern as the kernel read it back from a record: ingest assigns `id`, agents never write one. */
export type RecordedConcern = Concern & {
  id?: ConcernId;
  /** Kernel ingest only: false on a legacy `fyi` entry; absent means open. */
  open?: boolean;
};

/** One debt's closure: the id the kernel assigned, and what removed the debt. */
const debtClosedEntrySchema = z.object({
  id: z.string().min(1),
  reason: z.string().min(1),
});

/** One concern's dismissal: the cited concern's id, and why the concern is not valid. */
const concernDismissalSchema = z.object({
  id: z.string().min(1),
  reason: z.string().min(1),
});

/** One steer's answer: the pending steer's id, and the architect's answer. */
export const steerAnswerSchema = z.object({
  steer: z.string().min(1),
  answer: z.string().min(1),
});

/** One fix turn's answer to a prior review finding or concern, by its numbered position. */
export const replySchema = z.object({
  finding: z.number().int().positive(),
  reply: z.string().min(1),
});
/**
 * Where the PM's steer turn sends one steer: handled now, a new task, carried
 * into the goal's intent by the intent agent, an architect (the goal architect,
 * or `{architect: id}` for one scope), or drain-then-architect.
 */
export const steerRouteSchema = z.union([
  z.enum(["task", "spike", "intent", "architect", "stall"]),
  z.object({ architect: z.string().min(1) }).strict(),
]);
export type SteerRoute = z.infer<typeof steerRouteSchema>;

export const steerRouteEntrySchema = z.object({
  steer: z.string().min(1),
  route: steerRouteSchema,
  /** The PM's answer for a `task` steer; absent for every other route. */
  answer: z.string().optional(),
  epics: z.array(z.string().min(1)).min(1).optional(),
});

/**
 * Strips markdown code ticks and surrounding whitespace from a slug.
 * Empty after stripping is rejected by the schema.
 */
export function normalizeSlug(raw: string): string {
  return raw.replace(/^[\s`]+|[\s`]+$/g, "");
}

/** Schema that normalises a slug string at the schema boundary. */
export const outcomeSlugSchema = z.preprocess(
  (val) => (typeof val === "string" ? normalizeSlug(val) : val),
  z.string().min(1),
);

/** Schema that normalises an optional slug string at the schema boundary. */
const optionalOutcomeSlugSchema = z.preprocess(
  (val) => (typeof val === "string" ? normalizeSlug(val) : val),
  z.string().min(1).optional(),
);

/**
 * What the PM does with one parked slug: amend keeps the slug (a new
 * revision of its file), cancel spends it, replace and split continue the kept
 * branch under new slugs, leave defers to the architect.
 */
export const stallDecisionSchema = z.enum([
  "amend",
  "cancel",
  "replace",
  "split",
  "leave",
]);
export type StallDecision = z.infer<typeof stallDecisionSchema>;

export const stallRouteEntrySchema = z.object({
  slug: outcomeSlugSchema,
  action: stallDecisionSchema,
  reason: z.string().min(1),
});
export type StallRouteEntry = z.infer<typeof stallRouteEntrySchema>;

/**
 * A recorded outcome from before the park decision vocabulary spells the
 * acted-on park `continue`. It wrote one continuation task, which the current
 * vocabulary calls a replace, so the retired spelling reads as one: recorded
 * outcomes stay valid under the current schema, and no live prompt offers it.
 */
export function migrateStallRoutes(raw: unknown): unknown {
  if (!isJsonObject(raw) || !Array.isArray(raw.stallRoutes)) return raw;
  return {
    ...raw,
    stallRoutes: raw.stallRoutes.map((route) =>
      isJsonObject(route) && route.action === "continue"
        ? { ...route, action: "replace" }
        : route,
    ),
  };
}

/** One plan item's check result: what the tech lead inspected and what it showed. */
export const planCheckEvidenceSchema = z.object({
  item: outcomeSlugSchema,
  status: z.enum(["done", "missing", "below-standard", "unverifiable"]),
  evidence: z.string().min(1),
});
export type PlanCheckEvidence = z.infer<typeof planCheckEvidenceSchema>;

/**
 * One follow-up the tech lead names without new direction. A parked slug gets
 * the PM's four decisions — amend under the same slug, cancel, replace
 * with one new task, split into several; a dead dep or unmerged work keeps its
 * mechanical fix; `new` asks for a fresh task under an existing milestone.
 */
export const planCheckFollowUpSchema = z.object({
  kind: z.enum([
    "amend",
    "cancel",
    "replace",
    "split",
    "missing-dep",
    "unmerged",
    "new",
  ]),
  /**
   * The slug this follow-up acts on: a parked task, or the pending task a dead
   * dep blocks; a `new` follow-up's slug is the fresh task it asks for.
   */
  slug: outcomeSlugSchema,
  /** A missing-dep follow-up's dead dependency; absent for every other kind. */
  dep: optionalOutcomeSlugSchema,
  /** A `new` follow-up's plan milestone slug; absent for every other kind. */
  milestone: z.string().min(1).optional(),
  /** A `new` follow-up's cited concern keys from the tech lead's brief; absent for every other kind. */
  concerns: z.array(z.string().trim().min(1)).optional(),
  reason: z.string().min(1),
});
export type PlanCheckFollowUp = z.infer<typeof planCheckFollowUpSchema>;

/**
 * What the tech lead decided about one brief-listed concern: it answered the
 * concern in its own check (`resolve`), a follow-up it emits does the work
 * (`task`, naming that follow-up's slug), the PM's fold or close is wrong
 * (`reopen`), it closes the concern as not real / needs no work (`dismiss`),
 * or it explicitly escalates the concern to the architect (`architect`,
 * carrying its decision reason). A concern the tech lead leaves out stays open
 * for a later check or the PM; a PM-handled one stays handled.
 */
const planCheckConcernSchema = z.object({
  /** The concern's id from the tech lead's brief. */
  id: z.string().min(1),
  action: z.enum(["resolve", "task", "reopen", "dismiss", "architect"]),
  /** A `task` concern's follow-up slug; absent for `resolve`, `reopen`, `dismiss` and `architect`. */
  slug: optionalOutcomeSlugSchema,
  reason: z.string().min(1),
});
export type PlanCheckConcern = z.infer<typeof planCheckConcernSchema>;

/**
 * What the tech lead decided about one waiting PM follow-up task: `keep` lets it
 * start as written, `shrink` lets it start narrowed (with `reason` stating the
 * narrower scope), and `drop` closes it with its concern and frees dependents.
 */
const planCheckFollowUpReviewSchema = z.object({
  slug: outcomeSlugSchema,
  action: z.enum(["keep", "shrink", "drop"]),
  reason: z.string().min(1),
});

/**
 * The tech lead's report: the kernel resumes dispatch on `progress` and
 * consults the architect on `architect`. One enum, because the kernel
 * branches on it.
 */
export const planCheckSchema = z.object({
  verdict: z.enum(["progress", "architect"]),
  evidence: z.array(planCheckEvidenceSchema).default([]),
  followUps: z.array(planCheckFollowUpSchema).default([]),
  concerns: z.array(planCheckConcernSchema).default([]),
  followUpReviews: z.array(planCheckFollowUpReviewSchema).optional(),
});
export type PlanCheck = z.infer<typeof planCheckSchema>;
export type PlanCheckVerdict = PlanCheck["verdict"];

/**
 * The tech lead's execution review: the reasons for the task files he
 * delivered, his decisions on concerns, and how much of the architect he needs
 * once nothing else can start.
 */
export const executionReviewSchema = z
  .object({
    decisions: z
      .array(
        z.object({
          slug: outcomeSlugSchema,
          decision: z.enum([
            "first",
            "change",
            "hold",
            "release",
            "add",
            "cancel",
          ]),
          reason: z.string().trim().min(1),
        }),
      )
      .default([]),
    concerns: z
      .array(
        z.object({
          id: z.string().trim().min(1),
          action: z.enum(["task", "resolve", "dismiss", "architect"]),
          slug: outcomeSlugSchema.optional(),
          reason: z.string().trim().min(1),
        }),
      )
      .default([]),
    consult: z.enum(["none", "brief", "full"]),
    ask: z.string().trim().min(1).optional(),
  })
  .superRefine((review, ctx) => {
    if (review.consult !== "none" && review.ask === undefined) {
      ctx.addIssue({
        code: "custom",
        message: `consult "${review.consult}" needs \`ask\`: the decisions the architect has to take`,
        path: ["ask"],
      });
    }
    review.concerns.forEach((concern, index) => {
      if (concern.action === "task" && concern.slug === undefined) {
        ctx.addIssue({
          code: "custom",
          message: `concern "${concern.id}" goes into a task but names no \`slug\``,
          path: ["concerns", index, "slug"],
        });
      }
    });
  });
export type ExecutionReview = z.infer<typeof executionReviewSchema>;

/**
 * One plan-check follow-up the PM routed: `continue` carries the tech lead's
 * kind out now (amend, cancel, replace, split, a dead-dep drop), `leave` keeps
 * it for the architect.
 */
export const planCheckRouteEntrySchema = z.object({
  slug: outcomeSlugSchema,
  action: z.enum(["continue", "leave"]),
  reason: z.string().min(1),
});
export type PlanCheckRouteEntry = z.infer<typeof planCheckRouteEntrySchema>;

/** One architect mark on a plan-review finding: whether the advisory review helped. */
export const planReviewMarkSchema = z.object({
  finding: z.number().int().positive(),
  mark: z.enum(["helpful", "unhelpful"]),
});
export type PlanReviewMark = z.infer<typeof planReviewMarkSchema>;

/**
 * The adversarial review steps a flow may run before the architect. An
 * answer names its review's step id, so two reviews can both number their
 * findings from 1.
 */
export const REVIEW_STEP_IDS = ["statusreview", "codebasereview"] as const;
export type ReviewStepId = (typeof REVIEW_STEP_IDS)[number];

/** Categories of goal-branch CI/CD problems a dev turn can raise. */
export const cicdConcernKindSchema = z.preprocess(
  (val) => (val === "too slow" || val === "slow" ? "too-slow" : val),
  z.enum(["failing", "too-slow", "flaky"]),
);
export type CicdConcernKind = z.infer<typeof cicdConcernKindSchema>;

/** Structured goal-branch CI/CD concern raised by a development turn. */
const cicdConcernSchema = z
  .object({
    kind: cicdConcernKindSchema,
    summary: z.string().min(1),
    evidence: z.string().min(1).optional(),
  })
  .strict();

/**
 * Closed outcome values reported by the kernel-dispatched dev pipeline.
 * `cannot close` never invokes the architect: the kernel opens an emergency
 * repair task, and what that task cannot fix goes up the concerns funnel.
 */
export const DEV_PIPELINE_OUTCOMES = [
  "ok",
  "fixed",
  "temporary workaround",
  "cannot close",
] as const;
/** The pre-funnel spelling of `cannot close`, still present in records written before the cutover. */
const LEGACY_CANNOT_CLOSE = "architect design needed";
export const devPipelineOutcomeSchema = z.preprocess(
  (val) => (val === LEGACY_CANNOT_CLOSE ? "cannot close" : val),
  z.enum(DEV_PIPELINE_OUTCOMES),
);
export type DevPipelineOutcome = (typeof DEV_PIPELINE_OUTCOMES)[number];

/**
 * One architect adjudication of an adversarial review finding: the review step
 * that made it, the finding's 1-based number within that review, whether it
 * stands, and the evidence that decides it.
 */
const statusReviewAnswerSchema = z.object({
  review: z.enum(REVIEW_STEP_IDS),
  finding: z.number().int().positive(),
  adjudication: z.enum(["upheld", "dismissed"]),
  answer: z.string().min(1),
});

/** One plan-review finding: the plan line it concerns and what would satisfy it. */
export const planReviewFindingSchema = z.object({
  planLine: z.string().min(1),
  finding: z.string().min(1),
});
export type PlanReviewFinding = z.infer<typeof planReviewFindingSchema> & {
  /** The architect-flow step that raised it; set by the kernel, never by the agent. */
  source?: string;
};

/**
 * A plan review's findings: technical concerns first, then plan-and-dependency
 * notes. No verdict, no last call — the review advises, the architect decides.
 * The kernel numbers them in this order for the architect's marks.
 */
export const planReviewOutcomeSchema = z.object({
  technical: z.array(planReviewFindingSchema).default([]),
  planNotes: z.array(planReviewFindingSchema).default([]),
});
export type PlanReviewOutcome = z.infer<typeof planReviewOutcomeSchema>;

/** One architect key decision: the choice, the options weighed and why it won. */
export const architectDecisionSchema = z
  .object({
    decision: z.string().min(1),
    options: z.array(z.string().min(1)).min(1),
    rationale: z.string().min(1),
  })
  .strict();
export type ArchitectDecision = z.infer<typeof architectDecisionSchema>;

/**
 * Outcome fields shared across both non-task (`status`) and task (`ending`)
 * outcome schemas. Field descriptions live in prompt include field files;
 * comments below keep kernel-only behavior.
 */
const sharedOutcomeFields = {
  version: z.literal(OUTCOME_CONTRACT_VERSION).optional(),
  summary: z.string(),
  remarkables: z.array(z.string().min(1)).optional(),
  concerns: z.array(concernSchema).default([]),
  // Parse-only: old records close debts and answer steers here, and no prompt
  // asks for a line; `debtClosed` and `steerAnswers` are the protocol. Kept
  // required because every delivery defaults it empty.
  forward: z.array(z.string()).default([]),
  // Kernel-recorded debts are closed by the id the record ingest assigned, not
  // by quoting the debt text.
  debtClosed: z.array(debtClosedEntrySchema).optional(),
  // The architect answers every pending steer from its pack's steer list.
  steerAnswers: z.array(steerAnswerSchema).optional(),
} as const;

/** Shared base outcome schema for non-task steps (requires `status`). */
export const baseOutcomeSchema = z.object({
  ...sharedOutcomeFields,
  status: z.enum(["done", "blocked", "failed"]),
});

/** Shared base outcome schema for task-flow steps (requires `ending`). */
export const taskOutcomeBaseSchema = z.object({
  ...sharedOutcomeFields,
  ending: taskEndingSchema,
  concernDismissals: z.array(concernDismissalSchema).optional(),
});

/** Role-specific outcome fields, shared across `outcomeSchema` and strict per-role schemas. */
export const outcomeRoleFields = {
  // A fix turn answers its prior review with one entry per numbered finding or concern; the summary stays free text. Derive parks an empty fix with no replies.
  replies: z.array(replySchema).optional(),
  verdict: z.enum(["approve", "changes", "reject"]).optional(),
  findings: z.array(z.string().trim().min(1)).optional(),
  decision: z.enum(["continue", "done", "blocked"]).optional(),
  // The top's per-iteration direction choice at hierarchy depth 2: only these
  // epics get the top-down direction pass after its turn;
  // absent keeps every active epic.
  epicConsults: z.array(z.string().min(1)).optional(),
  // Absent on a legacy steer turn means every steer goes to the architect.
  steerRoutes: z.array(steerRouteEntrySchema).optional(),
  // The kernel resumes amend/replace/split slugs, cancels `cancel` slugs and
  // records `leave` reasons for the next boundary.
  stallRoutes: z.array(stallRouteEntrySchema).optional(),
  // The kernel branches on the verdict.
  planCheck: planCheckSchema.optional(),
  // The kernel applies the delivered task files and keeps the call for the architect.
  executionReview: executionReviewSchema.optional(),
  // Findings reach the architect before the PM; no verdict is taken here.
  planReview: planReviewOutcomeSchema.optional(),
  // The kernel resumes amended/continued follow-ups, cancels a cancel
  // follow-up and records `leave` reasons for the next boundary.
  planCheckRoutes: z.array(planCheckRouteEntrySchema).optional(),
  planReviewMarks: z.array(planReviewMarkSchema).optional(),
  statusReviewAnswers: z.array(statusReviewAnswerSchema).optional(),
  decisions: z.array(architectDecisionSchema).optional(),
  tradeoffs: z.array(z.string().min(1)).optional(),
  cicdConcern: cicdConcernSchema.optional(),
  gateAdjudications: z.array(gateAdjudicationSchema).optional(),
  changeSummary: z.string().min(1).optional(),
} as const;

/**
 * Full ingested/stored outcome union covering both non-task (`status`) and
 * task (`ending`) outcomes and every role's fields. Stored records and
 * tolerant reads use this contract; live delivery validation uses the step's
 * strict schema from `OUTCOME_SCHEMAS`.
 */
export const outcomeSchema = z
  .object({
    ...sharedOutcomeFields,
    status: z.enum(["done", "blocked", "failed"]).optional(),
    ending: taskEndingSchema.optional(),
    concernDismissals: z.array(concernDismissalSchema).optional(),
    ...outcomeRoleFields,
  })
  .superRefine((value, ctx) => {
    const hasStatus = value.status !== undefined;
    const hasEnding = value.ending !== undefined;
    if (hasStatus === hasEnding) {
      ctx.addIssue({
        code: "custom",
        message: hasStatus
          ? "outcome must set only one of status or ending, not both"
          : "outcome must set either status or ending",
      });
    }
  });

export type Concern = z.infer<typeof concernSchema>;
export type StepOutcome = z.infer<typeof baseOutcomeSchema>;
export type Outcome = z.infer<typeof outcomeSchema>;
/** One record's outcome as ingested: the same shape, its concerns carrying kernel ids. */
export type RecordedOutcome = Omit<Outcome, "concerns"> & {
  concerns: RecordedConcern[];
};
export type ReviewVerdict = NonNullable<Outcome["verdict"]>;
