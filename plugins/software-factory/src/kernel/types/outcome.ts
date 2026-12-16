/** Outcome, concern, steer and review schemas and their inferred types (KERNEL0 §4). */

import { z } from "zod";

export const concernSchema = z.object({
  kind: z.enum(["debt", "risk", "uncertainty", "choice", "upscope"]),
  calibration: z.enum(["fyi", "architect", "owner"]),
  text: z.string().min(1),
  evidence: z.string().optional(),
  dismiss: z
    .enum(["immaterial"])
    .optional()
    .describe(
      "review steps only: dismiss an author or QA concern as immaterial",
    ),
});

/** One ingested concern's kernel-assigned id: `<recordId>#<n>`, 1-based in the record's outcome. */
export type ConcernId = string;

/** A concern as the kernel read it back from a record: ingest assigns `id`, agents never write one. */
export type RecordedConcern = Concern & { id?: ConcernId };

/** One debt's closure: the id the kernel assigned, and what removed the debt. */
const debtClosedEntrySchema = z.object({
  id: z.string().min(1),
  reason: z.string().min(1),
});

/** One steer's answer: the pending steer's id, and the architect's answer. */
export const steerAnswerSchema = z.object({
  steer: z.string().min(1),
  answer: z.string().min(1),
});

/** One fix turn's answer to a prior review finding, by its numbered position. */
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
  z
    .object({ architect: z.string().min(1) })
    .strict()
    .describe("one architect's scope: `main` or an epic id"),
]);
export type SteerRoute = z.infer<typeof steerRouteSchema>;

export const steerRouteEntrySchema = z.object({
  steer: z.string().min(1),
  route: steerRouteSchema,
  /** The PM's answer for a `task` steer; absent for every other route. */
  answer: z.string().optional(),
  epics: z
    .array(z.string().min(1))
    .min(1)
    .optional()
    .describe(
      "goal PM steer turns at hierarchy depth 2 only, the active epics that own the steer; the kernel runs each epic's PM and queues the steer for its architect",
    ),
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
 * What the decider does with one parked slug: amend keeps the slug (a new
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A recorded outcome from before the park decision vocabulary spells the
 * acted-on park `continue`. It wrote one continuation task, which the current
 * vocabulary calls a replace, so the retired spelling reads as one: recorded
 * outcomes stay valid under the current schema, and no live prompt offers it.
 */
export function migrateStallRoutes(raw: unknown): unknown {
  if (!isRecord(raw) || !Array.isArray(raw.stallRoutes)) return raw;
  return {
    ...raw,
    stallRoutes: raw.stallRoutes.map((route) =>
      isRecord(route) && route.action === "continue"
        ? { ...route, action: "replace" }
        : route,
    ),
  };
}

/** One plan item's check result: what the checker inspected and what it showed. */
export const planCheckEvidenceSchema = z.object({
  item: outcomeSlugSchema,
  status: z.enum(["done", "missing", "below-standard", "unverifiable"]),
  evidence: z.string().min(1),
});
export type PlanCheckEvidence = z.infer<typeof planCheckEvidenceSchema>;

/**
 * One follow-up the checker names without new direction. A parked slug gets
 * the decider's four decisions — amend under the same slug, cancel, replace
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
  /** A `new` follow-up's cited concern keys from the checker's brief; absent for every other kind. */
  concerns: z.array(z.string().trim().min(1)).optional(),
  reason: z.string().min(1),
});
export type PlanCheckFollowUp = z.infer<typeof planCheckFollowUpSchema>;

/**
 * What the checker decided about one brief-listed concern: it answered the
 * concern in its own check (`resolve`), a follow-up it emits does the work
 * (`task`, naming that follow-up's slug), or the PM's fold or close is wrong
 * (`reopen`). A forwarded concern the checker leaves out is unresolved and
 * reaches the architect; a PM-handled one stays handled.
 */
const planCheckConcernSchema = z.object({
  /** The concern's id from the checker's brief. */
  id: z.string().min(1),
  action: z.enum(["resolve", "task", "reopen"]),
  /** A `task` concern's follow-up slug; absent for `resolve` and `reopen`. */
  slug: optionalOutcomeSlugSchema,
  reason: z.string().min(1),
});
export type PlanCheckConcern = z.infer<typeof planCheckConcernSchema>;

/**
 * The checker's report: the kernel resumes dispatch on `progress` and
 * consults the architect on `architect`. One enum, because the kernel
 * branches on it.
 */
export const planCheckSchema = z.object({
  verdict: z.enum(["progress", "architect"]),
  evidence: z.array(planCheckEvidenceSchema).default([]),
  followUps: z.array(planCheckFollowUpSchema).default([]),
  concerns: z.array(planCheckConcernSchema).default([]),
});
export type PlanCheck = z.infer<typeof planCheckSchema>;
export type PlanCheckVerdict = PlanCheck["verdict"];

/**
 * One plan-check follow-up the PM routed: `continue` carries the checker's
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
    kind: cicdConcernKindSchema.describe("failing | too-slow | flaky"),
    summary: z
      .string()
      .min(1)
      .describe(
        "what goal-branch CI/CD failure, slowness or flake was observed",
      ),
    evidence: z
      .string()
      .min(1)
      .optional()
      .describe("gate, command or log evidence showing the goal-branch issue"),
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

/** How a reviewer, adjudicator or decider judged one red gate on the task's tree (FlakyGateFailure). */
const GATE_ADJUDICATION_DISPOSITIONS = [
  "flaky",
  "pre-existing",
  "unrelated",
  "broken-by-task",
] as const;

/** One confirmed judgement of a red gate; anything but `broken-by-task` lets the task merge past it. */
export const gateAdjudicationSchema = z
  .object({
    gate: z
      .string()
      .min(1)
      .describe("gate id as the gate result names it, e.g. tests or lint"),
    test: z
      .string()
      .min(1)
      .optional()
      .describe(
        "the failing test file or check this covers; absent covers the whole gate",
      ),
    disposition: z
      .enum(GATE_ADJUDICATION_DISPOSITIONS)
      .describe(
        "flaky (passes on retry or fails only under load) | pre-existing (same failure on the base) | unrelated (fails outside anything the diff touches) | broken-by-task",
      ),
    evidence: z
      .string()
      .min(1)
      .describe(
        "why: the base result, the passing retry, or why the diff cannot reach the failure",
      ),
  })
  .strict();
export type GateAdjudication = z.infer<typeof gateAdjudicationSchema>;

/**
 * One architect adjudication of an adversarial review finding: the review step
 * that made it, the finding's 1-based number within that review, whether it
 * stands, and the evidence that decides it.
 */
const statusReviewAnswerSchema = z.object({
  review: z
    .enum(REVIEW_STEP_IDS)
    .describe("the review step that made the finding"),
  finding: z.number().int().positive(),
  adjudication: z
    .enum(["upheld", "dismissed"])
    .describe(
      "upheld: the claim was wrong; dismissed: the evidence refutes it",
    ),
  answer: z.string().min(1),
});

/** One plan-review finding: the plan line it concerns and what would satisfy it. */
export const planReviewFindingSchema = z.object({
  planLine: z.string().min(1).describe("the plan line or bullet it concerns"),
  finding: z.string().min(1).describe("what fails and what would satisfy it"),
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
  technical: z
    .array(planReviewFindingSchema)
    .default([])
    .describe(
      "technical concerns: impractical direction, a real bug, a foundation the plan assumes and the repo lacks",
    ),
  planNotes: z
    .array(planReviewFindingSchema)
    .default([])
    .describe(
      "plan and dependency notes: an unactionable bullet, missing coverage, ordering",
    ),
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
 * Shared base outcome fields present on every step's outcome schema. Field
 * descriptions render into the outcome prompt skeleton, so they are the
 * prompt-facing wording; comments below keep kernel-only behavior.
 */
export const baseOutcomeSchema = z.object({
  status: z
    .enum(["done", "blocked", "failed", "upscope"])
    .describe("upscope on task steps only"),
  summary: z
    .string()
    .describe(
      "what is achieved: what changed or what was found, with the evidence that shows it",
    ),
  concerns: z
    .array(concernSchema)
    .default([])
    .describe(
      "what is of concern: each entry names one debt, risk, uncertainty or design choice and who must act",
    ),
  // Parse-only: old records close debts and answer steers here, and no prompt
  // asks for a line; `debtClosed` and `steerAnswers` are the protocol. Kept
  // required because every delivery defaults it empty.
  forward: z.array(z.string()).default([]),
  // Kernel-recorded debts are closed by the id the record ingest assigned, not
  // by quoting the debt text.
  debtClosed: z
    .array(debtClosedEntrySchema)
    .optional()
    .describe(
      "close one open debt by the id in the pack's debt register; reason says what removed it",
    ),
  // The architect answers every pending steer from its pack's steer list.
  steerAnswers: z
    .array(steerAnswerSchema)
    .optional()
    .describe(
      "one {steer, answer} per pending steer, steer id from the steer list",
    ),
});

/** Role-specific outcome fields, shared across `outcomeSchema` and strict per-role schemas. */
export const outcomeRoleFields = {
  // A fix turn answers its prior review with one entry per numbered finding;
  // the summary stays free text. Derive parks an empty fix with no replies.
  replies: z
    .array(replySchema)
    .optional()
    .describe(
      "fix turns only: one {finding, reply} per numbered prior finding; finding is its 1-based position",
    ),
  verdict: z
    .enum(["approve", "changes", "reject"])
    .optional()
    .describe("review steps only"),
  findings: z
    .array(z.string().trim().min(1))
    .optional()
    .describe(
      "review steps only: structured findings, one per entry, in the author's reply order",
    ),
  decision: z
    .enum(["continue", "done", "blocked"])
    .optional()
    .describe("architect step only"),
  // The top's per-iteration direction choice at hierarchy depth 2: only these
  // epics get the top-down direction pass (written or steered) after its turn;
  // absent keeps every active epic.
  epicConsults: z
    .array(z.string().min(1))
    .optional()
    .describe(
      "architect step only: the epics that get this iteration's top-down direction pass; absent consults every active epic",
    ),
  // `yes` records the remainder for a follow-up and (standalone only) rewrites
  // the front class to bigger; the delivered part still runs checks, review and
  // merge; `no` and absent keep the normal path.
  upscope: z
    .enum(["yes", "no"])
    .optional()
    .describe(
      "standalone review escalation: answer with the verdict; yes records the remainder for a follow-up and still runs checks, review and merge for the delivered part",
    ),
  // Absent on a legacy steer turn means every steer goes to the architect.
  steerRoutes: z
    .array(steerRouteEntrySchema)
    .optional()
    .describe("PM steer turns only: one route per claimed steer"),
  // The kernel resumes amend/replace/split slugs, cancels `cancel` slugs and
  // records `leave` reasons for the next boundary.
  stallRoutes: z
    .array(stallRouteEntrySchema)
    .optional()
    .describe("PM stall turns only: one entry per parked slug"),
  // The kernel branches on the verdict.
  planCheck: planCheckSchema.optional().describe("plan-checker turns only"),
  // Findings reach the architect before the PM; no verdict is taken here.
  planReview: planReviewOutcomeSchema
    .optional()
    .describe("plan-review turns only: technical findings and plan notes"),
  // The kernel resumes amended/continued follow-ups, cancels a cancel
  // follow-up and records `leave` reasons for the next boundary.
  planCheckRoutes: z
    .array(planCheckRouteEntrySchema)
    .optional()
    .describe("plan-check PM turns only: one entry per checker follow-up"),
  planReviewMarks: z
    .array(planReviewMarkSchema)
    .optional()
    .describe("architect step only: one mark per plan-review finding"),
  statusReviewAnswers: z
    .array(statusReviewAnswerSchema)
    .optional()
    .describe(
      "architect step only: one adjudication per numbered finding of each adversarial review, keyed by review step id and finding number",
    ),
  decisions: z
    .array(architectDecisionSchema)
    .optional()
    .describe(
      "architect step only: key decisions with the options weighed and rationale; the iteration summary and dashboard render them",
    ),
  tradeoffs: z
    .array(z.string().min(1))
    .optional()
    .describe(
      "architect step only: tradeoff highlights for the operator; the iteration summary and dashboard render them beside the delivery status",
    ),
  cicdConcern: cicdConcernSchema
    .optional()
    .describe(
      "dev turns only: structured goal-branch CI/CD concern (failing, too-slow or flaky)",
    ),
  gateAdjudications: z
    .array(gateAdjudicationSchema)
    .optional()
    .describe(
      "review, adjudication and decider steps only: your confirmed judgement of each red gate on this task's tree; flaky, pre-existing or unrelated lets the task merge and opens one urgent repair task",
    ),
  changeSummary: z
    .string()
    .min(1)
    .optional()
    .describe(
      "development implement and review steps only: concise summary of the changes made for the commit message",
    ),
} as const;

/**
 * Full ingested/legacy outcome union covering every role's fields. Stored
 * records and tolerant reads use this contract; live delivery validation uses
 * the step's strict role schema (or tolerant `general`) from `OUTCOME_SCHEMAS`.
 */
export const outcomeSchema = baseOutcomeSchema.extend(outcomeRoleFields);

export type Concern = z.infer<typeof concernSchema>;
export type Outcome = z.infer<typeof outcomeSchema>;
/** One record's outcome as ingested: the same shape, its concerns carrying kernel ids. */
export type RecordedOutcome = Omit<Outcome, "concerns"> & {
  concerns: RecordedConcern[];
};
export type ReviewVerdict = NonNullable<Outcome["verdict"]>;
