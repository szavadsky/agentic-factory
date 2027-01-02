import { agentSession, compactForReuse } from "./agent-session.js";
import { canReuseNextIteration } from "./session-policy.js";
import { runAgentTurn } from "./agent.js";
import { planOwnerSelector } from "./architect-session.js";
import { makeCause } from "./cause.js";
import { reloadConfigsIfChanged } from "./config-reload.js";
import { formatPlanFinding, numberedPlanFindings } from "./context-pack.js";
import { architectureTarget } from "./flow-context.js";
import { architectureTurnOutcomeSchema, KERNEL_TURN_STEPS } from "./outcome.js";
import { resolveRoleAlias } from "./role-alias.js";
import {
  outcomeSchemaPathForGoal,
  planReturnOutcomeSchema,
} from "./outcome-schemas.js";
import { outcomeExampleVar } from "./outcome-example.js";
import { ownerOnlyFault, ownerOnlyFaultStop } from "./owner-only-faults.js";
import { recordReviewNotRun } from "./review-not-run.js";
import {
  classifyTurn,
  outageStopOf,
  runWithOutageRetry,
  type OutageStop,
} from "./outage-retry.js";
import type { PlanFile } from "./plan-file.js";
import {
  type PlanReviewRound,
  validatePlanReturnDelivery,
  validatePlanReviewDelivery,
  validatePlanReviewMarks,
} from "./plan-review-interface.js";
import {
  restorePlans,
  restoreTasks,
  restoreTurn,
  snapshotTurn,
  type TurnSnapshot,
} from "./pm.js";
import { scriptMeta } from "./record.js";
import { withBoundaryWriter } from "./task-writer.js";
import { MAIN_ARCHITECT } from "./tasks.js";
import {
  ARCHITECTURE_STEPS,
  type ArchitectureFlow,
  type Cause,
  type KernelRuntime,
  type PlanReviewFinding,
  type PlanReviewOutcome,
  type ArchitectReason,
} from "./types.js";

export {
  type PlanReviewRound,
  validatePlanReturnDelivery,
  validatePlanReviewDelivery,
  validatePlanReviewMarks,
};

/** Agent step of a plan-review turn; slug-less, so it stays out of the item's turn count. */
export const PLAN_REVIEW_STEP = ARCHITECTURE_STEPS[0];

/** Agent step of the architect's one turn on the review's technical findings. */
export const PLAN_RETURN_STEP = ARCHITECTURE_STEPS[1];

/**
 * The target plan plus every plan the register names, deduplicated. A review
 * or return turn owns one plan; the rest are snapshotted so a foreign write is
 * discarded. Read-only resolution, so a plan not on disk stays a path.
 */
function planSet(runtime: KernelRuntime, target: PlanFile): PlanFile[] {
  const plans = [target];
  const seen = new Set([target.rel]);
  for (const plan of runtime.store.plans.registered()) {
    if (seen.has(plan.rel)) continue;
    seen.add(plan.rel);
    plans.push(plan);
  }
  return plans;
}

/** The inputs of one plan-review round. */
interface PlanReviewOptions {
  reason?: ArchitectReason;
  iteration: number;
  packRel: string;
  /** The plan under review: the goal's or one epic's. */
  plan: PlanFile;
  /** The architect that owns the plan; absent is the main architect. */
  architect?: string;
  /** The running architect flow, whose plan-review step declares its schema. */
  flow?: ArchitectureFlow;
}

/** One reviewer's findings, or the cause that kept it from delivering. */
interface ReviewerOutcome {
  technical: PlanReviewFinding[];
  planNotes: PlanReviewFinding[];
  delivered: boolean;
  missing: Cause | undefined;
  infra?: OutageStop;
}

/** The outcome schema a plan-review/return step declares in the running flow. */
function flowStepSchema(
  runtime: KernelRuntime,
  opts: PlanReviewOptions,
  stepId: "planreview" | "planreturn",
) {
  return architectureTurnOutcomeSchema(
    runtime.configs.process,
    stepId,
    opts.flow?.steps.find((step) => step.id === stepId),
  );
}

/** The template variables one plan reviewer reads. */
function planReviewVars(
  runtime: KernelRuntime,
  opts: PlanReviewOptions,
  plan: PlanFile,
  target: ReturnType<typeof architectureTarget>,
): Record<string, string> {
  const schema = flowStepSchema(runtime, opts, PLAN_REVIEW_STEP);
  return {
    iteration: String(opts.iteration),
    intent_path: runtime.store.pathOf({ area: "goal", rel: "intent.md" }),
    plan_path: plan.path,
    pack_path: runtime.store.pathOf({ area: "goal", rel: opts.packRel }),
    worktree: runtime.paths.goalCheckout,
    outcome_schema: outcomeExampleVar(target.prompt, "any", schema),
    outcome_schema_path: outcomeSchemaPathForGoal(
      schema,
      runtime.paths?.goalDir,
    ),
  };
}

/** Records a reviewer's writes after restoring them. */
async function recordReviewerWrites(
  runtime: KernelRuntime,
  opts: PlanReviewOptions,
  alias: string,
  restored: Awaited<ReturnType<typeof restoreTurn>>,
): Promise<void> {
  const touched = [...restored.plans, ...restored.tasks].sort();
  if (touched.length === 0) return;
  await runtime.store.appendRecord(
    scriptMeta(opts.iteration, "plan-review-reconcile", { round: 1 }),
    {
      ok: false,
      cause: makeCause(
        "invalid-outcome",
        `plan reviewer ${alias} writes discarded: ${touched.join(", ")}; the reviewer is read-only`,
      ),
    },
  );
}

/** A reviewer outcome that delivered nothing, with the recorded cause. */
function reviewerMissing(cause: Cause, infra?: OutageStop): ReviewerOutcome {
  return {
    technical: [],
    planNotes: [],
    delivered: false,
    missing: cause,
    ...(infra ? { infra } : {}),
  };
}

/** Runs one read-only reviewer over the plan and classifies its delivery. */
async function runPlanReviewer(
  runtime: KernelRuntime,
  opts: PlanReviewOptions,
  alias: string,
): Promise<ReviewerOutcome> {
  const plan = opts.plan;
  const launch = {
    step: PLAN_REVIEW_STEP,
    iteration: opts.iteration,
    epic: opts.architect,
    reason: opts.reason,
    reviewer: alias,
  };
  const session = await agentSession(
    runtime,
    launch,
    await runtime.store.listRecords(),
    (prior) => architectureTarget(runtime, "planReview", alias, prior),
  );
  const snapshot = await snapshotTurn(runtime, planSet(runtime, plan));
  const result = await runWithOutageRetry(runtime, () =>
    runAgentTurn(runtime, {
      ...session,
      settle: canReuseNextIteration(runtime.configs.process, launch)
        ? compactForReuse(runtime)
        : undefined,
      cwd: runtime.paths.goalCheckout,
      meta: {
        iteration: opts.iteration,
        step: PLAN_REVIEW_STEP,
        round: 1,
        ...(opts.architect ? { architect: opts.architect } : {}),
      },
      vars: planReviewVars(runtime, opts, plan, session.target),
      expectation: KERNEL_TURN_STEPS[PLAN_REVIEW_STEP],
      outcomeSchema: flowStepSchema(runtime, opts, PLAN_REVIEW_STEP),
      checks: [{ kind: "plan-review" }],
    }),
  );
  await recordReviewerWrites(
    runtime,
    opts,
    alias,
    await restoreTurn(runtime, snapshot),
  );
  const c = classifyTurn(result);
  const fault = ownerOnlyFault(runtime);
  if (fault) {
    return reviewerMissing(
      makeCause("infra", `plan review by ${alias} stopped: ${fault.message}`),
      ownerOnlyFaultStop(fault),
    );
  }
  const infra = outageStopOf(c);
  if (infra) {
    return reviewerMissing(
      makeCause(
        "infra",
        `plan review by ${alias} stopped on infrastructure: ${
          infra.details ? `${infra.cause}: ${infra.details}` : infra.cause
        }`,
      ),
    );
  }
  const outcome = result.outcome;
  if (outcome?.status === "done" && outcome.planReview) {
    return {
      technical: outcome.planReview.technical,
      planNotes: outcome.planReview.planNotes,
      delivered: true,
      missing: undefined,
    };
  }
  return reviewerMissing(
    makeCause(
      "invalid-outcome",
      `plan review by ${alias} produced no findings: ${
        outcome?.summary ?? "no outcome"
      }`,
    ),
  );
}

/** Records the causes of reviewers that did not deliver, as one not-run step. */
async function recordReviewFailures(
  runtime: KernelRuntime,
  iteration: number,
  failures: readonly Cause[],
): Promise<void> {
  if (failures.length === 0) return;
  await recordReviewNotRun(
    runtime,
    iteration,
    PLAN_REVIEW_STEP,
    failures.map((cause) => cause.detail || cause.kind).join("; "),
  );
}

/**
 * One read-only review turn per configured reviewer before the PM: its own
 * session, goal checkout, writes discarded. Findings are advisory; a failed
 * reviewer is recorded as not run and the round continues with the others, so
 * one dead model cannot hide another reviewer's findings or block the
 * iteration. An outage or missing report marks that reviewer not run; only an
 * owner-only fault stops the round.
 */
export function runPlanReview(
  runtime: KernelRuntime,
  opts: PlanReviewOptions,
): Promise<PlanReviewRound> {
  return withBoundaryWriter(() => runPlanReviewRound(runtime, opts));
}

async function runPlanReviewRound(
  runtime: KernelRuntime,
  opts: PlanReviewOptions,
): Promise<PlanReviewRound> {
  const technical: PlanReviewFinding[] = [];
  const planNotes: PlanReviewFinding[] = [];
  const delivered: string[] = [];
  const failures: Cause[] = [];
  reloadConfigsIfChanged(runtime);
  const snapshot = [...runtime.configs.process.architecture.reviewers];
  for (let i = 0; i < snapshot.length; i++) {
    if (i > 0) reloadConfigsIfChanged(runtime);
    // A mid-pass shrink drops the removed reviewer instead of running a
    // turn the fresh config no longer describes; a grow waits for the next
    // pass, whose snapshot picks it up.
    const alias = runtime.configs.process.architecture.reviewers[i];
    if (alias === undefined) continue;
    const review = await runPlanReviewer(runtime, opts, alias);
    if (review.missing) failures.push(review.missing);
    if (review.infra) {
      await recordReviewFailures(runtime, opts.iteration, failures);
      return {
        findings: delivered.length > 0 ? { technical, planNotes } : undefined,
        reviewers: delivered,
        infra: review.infra,
      };
    }
    if (review.missing) continue;
    technical.push(...review.technical);
    planNotes.push(...review.planNotes);
    delivered.push(alias);
  }
  await recordReviewFailures(runtime, opts.iteration, failures);
  return {
    findings: delivered.length > 0 ? { technical, planNotes } : undefined,
    reviewers: delivered,
  };
}

/** The return owns one plan, never a task file or another scope's plan. */
async function discardForeignWrites(
  runtime: KernelRuntime,
  iteration: number,
  snapshot: TurnSnapshot,
  keepRel: string,
): Promise<void> {
  const tasks = await restoreTasks(runtime, snapshot.tasks);
  const plans = await restorePlans(
    runtime,
    snapshot.plans,
    (plan) => plan.rel === keepRel,
  );
  const touched = [...plans, ...tasks.map((slug) => `${slug}.md`)].sort();
  if (touched.length === 0) return;
  await runtime.store.appendRecord(
    scriptMeta(iteration, "plan-return-reconcile", { round: 1 }),
    {
      ok: false,
      cause: makeCause(
        "invalid-outcome",
        `architect return writes discarded: ${touched.join(", ")}; the return owns ${keepRel} only`,
      ),
    },
  );
}

/**
 * The architect's one turn on the review's technical findings, before the PM
 * derives tasks. It edits the plan and marks every finding; it takes no goal
 * decision. It continues its plan owner's compacted session, so the return
 * reads the plan it wrote instead of rebuilding that context. A missing or
 * failed return is recorded and the PM still runs: the review advises, it
 * never blocks the iteration.
 */
/** The inputs of one architect return turn. */
interface PlanReturnOptions {
  reason?: ArchitectReason;
  iteration: number;
  packRel: string;
  plan: PlanFile;
  findings: PlanReviewOutcome;
  reviewers: readonly string[];
  /** The architect that owns the plan; absent is the main architect. */
  architect?: string;
  /** The running architect flow, whose sharing steps the main owner resumes. */
  flow?: ArchitectureFlow;
}

/** Formats the numbered findings of one kind for the return prompt. */
function findingsOfKind(
  numbered: ReturnType<typeof numberedPlanFindings>,
  kind: "technical" | "planNote",
): string {
  const matching = numbered.filter((finding) => finding.kind === kind);
  return matching.length === 0
    ? "none"
    : matching.map(formatPlanFinding).join("\n");
}

/** The template variables one architect return turn reads. */
function planReturnVars(
  runtime: KernelRuntime,
  opts: PlanReturnOptions,
  plan: PlanFile,
  target: ReturnType<typeof architectureTarget>,
  numbered: ReturnType<typeof numberedPlanFindings>,
): Record<string, string> {
  const returnSchema = flowStepSchema(runtime, opts, PLAN_RETURN_STEP);
  return {
    iteration: String(opts.iteration),
    intent_path: runtime.store.pathOf({ area: "goal", rel: "intent.md" }),
    plan_path: plan.path,
    pack_path: runtime.store.pathOf({ area: "goal", rel: opts.packRel }),
    reviewers: opts.reviewers.join(", "),
    technical_findings: findingsOfKind(numbered, "technical"),
    plan_notes: findingsOfKind(numbered, "planNote"),
    finding_count: String(numbered.length),
    outcome_schema: outcomeExampleVar(target.prompt, "any", returnSchema),
    outcome_schema_path: outcomeSchemaPathForGoal(
      returnSchema,
      runtime.paths?.goalDir,
    ),
  };
}

export function runArchitectReturn(
  runtime: KernelRuntime,
  opts: PlanReturnOptions,
): Promise<OutageStop | undefined> {
  return withBoundaryWriter(() => runArchitectReturnTurn(runtime, opts));
}

async function runArchitectReturnTurn(
  runtime: KernelRuntime,
  opts: PlanReturnOptions,
): Promise<OutageStop | undefined> {
  const plan = opts.plan;
  const architect = opts.architect ?? MAIN_ARCHITECT;
  const records = await runtime.store.listRecords();
  const architectStep = runtime.configs.process.boundary.architect;
  const alias =
    resolveRoleAlias(architectStep, runtime.configs.run.aliases) ??
    architectStep.alias;
  const launch = {
    step: PLAN_RETURN_STEP,
    iteration: opts.iteration,
    epic: opts.architect,
    reason: opts.reason,
  };
  const session = await agentSession(
    runtime,
    launch,
    records,
    (prior) => architectureTarget(runtime, "planReturn", alias, prior),
    planOwnerSelector(opts.flow, architect),
    `the plan return for "${plan.rel}"`,
  );
  const numbered = numberedPlanFindings(opts.findings);
  const snapshot = await snapshotTurn(runtime, planSet(runtime, plan));
  const result = await runWithOutageRetry(runtime, () =>
    runAgentTurn(runtime, {
      ...session,
      cwd: runtime.paths.goalCheckout,
      meta: {
        iteration: opts.iteration,
        step: PLAN_RETURN_STEP,
        round: 1,
        architect,
      },
      vars: planReturnVars(runtime, opts, plan, session.target, numbered),
      expectation: KERNEL_TURN_STEPS[PLAN_RETURN_STEP],
      outcomeSchema: planReturnOutcomeSchema,
      settle: canReuseNextIteration(runtime.configs.process, {
        ...launch,
        step: opts.architect ? "subarchitect" : "architect",
      })
        ? compactForReuse(runtime)
        : undefined,
      checks: [{ kind: "plan-return", findings: opts.findings }],
    }),
  );
  await discardForeignWrites(runtime, opts.iteration, snapshot, plan.rel);
  const c = classifyTurn(result);
  const fault = ownerOnlyFault(runtime);
  if (fault) {
    await recordReviewNotRun(
      runtime,
      opts.iteration,
      PLAN_RETURN_STEP,
      fault.message,
    );
    return ownerOnlyFaultStop(fault);
  }
  const stop = outageStopOf(c);
  if (stop) {
    await recordReviewNotRun(
      runtime,
      opts.iteration,
      PLAN_RETURN_STEP,
      `architect return stopped on infrastructure: ${
        stop.details ? `${stop.cause}: ${stop.details}` : stop.cause
      }`,
    );
    return undefined;
  }
  const outcome = result.outcome;
  if (outcome?.status === "done" && (outcome.planReviewMarks?.length ?? 0) > 0)
    return undefined;
  await recordReviewNotRun(
    runtime,
    opts.iteration,
    PLAN_RETURN_STEP,
    `architect return produced no marks: ${outcome?.summary ?? "no outcome"}`,
  );
  return undefined;
}
