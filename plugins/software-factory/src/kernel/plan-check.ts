import fs from "node:fs";
import { logger } from "../core/logger.js";
import { runAgentTurn } from "./agent.js";
import { agentSession, compactForReuse } from "./agent-session.js";
import {
  formatCause,
  infraCause,
  isCountedRecord,
  makeCause,
} from "./cause.js";
import { CONCERN_HISTORY_DIR } from "./concern-history.js";
import type { PlanCheckPack } from "./context-pack.js";
import { openTask } from "./derive.js";
import { isExecutionReviewRecord } from "./execution-review-records.js";
import { boundaryTarget } from "./flow-context.js";
import { followUpReviewBrief } from "./follow-up-review.js";
import { type Hold, readHolds } from "./mailbox.js";
import {
  classifyTurn,
  outageStopOf,
  runWithOutageRetry,
} from "./outage-retry.js";
import { KERNEL_TURN_STEPS } from "./outcome.js";
import { kernelStepOutcomeSchema } from "./outcome-schemas.js";
import { ownerOnlyFault, ownerOnlyFaultStop } from "./owner-only-faults.js";
import { techLeadConcernBatch } from "./plan-check-concerns.js";
import {
  isCompletedPlanCheck,
  isFollowUpReviewCheck,
  planCheckNotRunReason,
} from "./plan-check-outcome.js";
import type {
  PlanCheckTurn,
  PlanCheckTurnOptions,
} from "./plan-check-types.js";
import { formatPlanList } from "./plan-file.js";
import { existingTasks } from "./pm/prompts.js";
import { restoreTurn, snapshotTurn } from "./pm/reconcile.js";
import { scriptMeta } from "./record.js";
import { reportView } from "./report-view.js";
import { canReuseTechLead } from "./session-policy.js";
import { TECH_LEAD_STEP } from "./steps.js";
import { recordPath } from "./store/folder-records.js";
import { withBoundaryWriter } from "./task-writer.js";
import {
  type ArtifactStore,
  type KernelRuntime,
  type PlanCheck,
  type PmItemDecision,
  type State,
  type StepRecord,
  type TaskFile,
} from "./types.js";

export type { PlanCheckTurn } from "./plan-check-types.js";

/** Agent step of a tech-lead turn; slug-less, so it stays out of the item's turn count. */
export { TECH_LEAD_STEP };

export {
  completedPlanChecksSinceConsult,
  consultGate,
  planChecksSinceConsult,
  planSlugs,
  validatePlanCheck,
} from "./plan-check-outcome.js";

export function concernHistoryPath(
  runtime: Pick<KernelRuntime, "store">,
): string {
  const path = runtime.store.pathOf({
    area: "goal",
    rel: CONCERN_HISTORY_DIR,
  });
  return fs.existsSync(path) ? path : "";
}

/** Non-terminal task slugs, sorted: the work a boundary still owes the goal. */
export function openWork(state: State): string[] {
  return Object.entries(state.tasks)
    .filter(([, task]) => openTask(task))
    .map(([slug]) => slug)
    .sort();
}

/**
 * The last closed record that ran gates, as its `end.yaml` path. A merge
 * record copies the checks it merged from, so only a real run counts. The
 * tech lead reads this instead of re-running the suite.
 */
export function lastGateRecord(
  records: StepRecord[],
  store: ArtifactStore,
): string | undefined {
  const last = records
    .filter(
      (record) =>
        record.endedAt &&
        record.step !== "merge" &&
        record.checks !== undefined,
    )
    .sort((a, b) => a.seq - b.seq)
    .at(-1);
  return last ? store.records.file(last, "end.yaml") : undefined;
}

/**
 * The tech lead's brief: every task file with status, then parked slugs with
 * the cause that parked them. The causes let the tech lead tell a mechanical
 * park from a review rejection or a deterministic red, without opening every
 * record first; each is judged, an execution fault a follow-up and a direction
 * problem the architect.
 */
export function planCheckBrief(
  state: State,
  tasks: TaskFile[],
  epic?: string,
  rejectedItems?: readonly PmItemDecision[],
): string {
  const scoped =
    epic === undefined ? tasks : tasks.filter((task) => task.epic === epic);
  const lines = [existingTasks(state, scoped)];
  const parked = reportView({
    state,
    tasks: scoped,
    slugs: scoped.map((task) => task.slug),
  }).groups.allParked.map(
    (task) =>
      `- ${task.slug}: ${task.cause ? formatCause(task.cause) : "no recorded cause"}`,
  );
  if (parked.length > 0) lines.push("", "Parked by cause:", ...parked);
  if (rejectedItems && rejectedItems.length > 0) {
    lines.push(
      "",
      "Rejected PM items awaiting decision:",
      ...rejectedItems.map((item) => {
        const answer = item.pmAnswer ? `; PM answer: ${item.pmAnswer}` : "";
        return `- ${item.slug}: ${item.findings.join("; ")}${answer}`;
      }),
    );
  }
  return lines.join("\n");
}

/** The PM's holds for the tech lead brief and offline plan-check validation, empty on read error so a corrupt hold never blocks the check. */
export async function checkHolds(
  store: ArtifactStore,
): Promise<readonly Hold[]> {
  try {
    return (await readHolds(store)).holds;
  } catch (err) {
    logger.warn(
      `[factory] holds unreadable for tech-lead brief: ${(err as Error).message}`,
    );
    return [];
  }
}

/** The template variables of one tech-lead turn. */
export function planCheckVars(
  runtime: KernelRuntime,
  opts: {
    iteration: number;
    state: State;
    epic?: string;
    packPath?: string;
    rejectedItems?: readonly PmItemDecision[];
    followUpReviewSlugs?: readonly string[];
  },
  plans: ReturnType<KernelRuntime["store"]["plans"]["existing"]>,
  tasks: Awaited<ReturnType<KernelRuntime["store"]["listTasks"]>>,
  gateRecord: string | undefined,
  records: readonly StepRecord[],
  holds: readonly Hold[],
): Record<string, string> {
  const reviewSet = new Set(opts.followUpReviewSlugs ?? []);
  const waiting =
    reviewSet.size > 0
      ? tasks
          .filter((task) => reviewSet.has(task.slug))
          .sort((a, b) => a.slug.localeCompare(b.slug))
      : [];
  return {
    tech_lead_job: "check",
    queue_dir: "",
    execution_review: "",
    concern_history_path: concernHistoryPath(runtime),
    iteration: String(opts.iteration),
    intent_path: runtime.store.pathOf({ area: "goal", rel: "intent.md" }),
    plans: formatPlanList(plans),
    checkout: runtime.paths.goalCheckout,
    tasks_dir: runtime.store.tasks.dir,
    existing_tasks: planCheckBrief(
      opts.state,
      tasks,
      opts.epic,
      opts.rejectedItems,
    ),
    open_concerns: techLeadConcernBatch(
      records,
      tasks,
      holds,
      opts.epic,
      opts.state,
    ).lines,
    follow_up_reviews: followUpReviewBrief(waiting, tasks, records, opts.state),
    gate_record_path: gateRecord ?? "none recorded",
    // The caller decides whether a pack path applies: the boundary tech lead
    // runs before writePack, while a mid-iteration check has one on disk.
    pack_path: opts.packPath ?? "",
  };
}

/** Records the tech lead's reads-only breach after restoring its writes. */
async function recordDiscardedWrites(
  runtime: KernelRuntime,
  opts: { iteration: number; round: number },
  restored: Awaited<ReturnType<typeof restoreTurn>>,
): Promise<void> {
  const touched = [...restored.plans, ...restored.tasks].sort();
  if (touched.length === 0) return;
  await runtime.store.appendRecord(
    scriptMeta(opts.iteration, "plan-check-reconcile", {
      round: opts.round,
    }),
    {
      ok: false,
      cause: makeCause(
        "invalid-outcome",
        `tech lead writes discarded: ${touched.join(", ")}; the tech lead is read-only`,
      ),
    },
  );
}

/**
 * The turn result: the tech lead's verdict, or `not run` with the reason it
 * could not deliver (outage, missing, or unreadable report). Only a recorded
 * owner-only fault still carries `infra` so the launch stops for the owner.
 */
function planCheckTurnResult(
  runtime: KernelRuntime,
  result: Awaited<ReturnType<typeof runAgentTurn>>,
): PlanCheckTurn {
  const fault = ownerOnlyFault(runtime);
  if (fault) {
    return {
      verdict: "not run",
      evidence: [],
      followUps: [],
      outcome: result.outcome,
      reason: fault.message,
      infra: ownerOnlyFaultStop(fault),
    };
  }
  const classified = classifyTurn(result);
  if (classified.kind === "outage") {
    const stop = outageStopOf(classified)!;
    return {
      verdict: "not run",
      evidence: [],
      followUps: [],
      outcome: result.outcome,
      reason: infraCause(stop),
    };
  }
  const check: PlanCheck | undefined =
    classified.kind === "ran" && result.outcome?.status === "done"
      ? result.outcome.planCheck
      : undefined;
  if (!check) {
    return {
      verdict: "not run",
      evidence: [],
      followUps: [],
      outcome: result.outcome,
      reason:
        planCheckNotRunReason(result.record) ?? "tech lead returned no report",
    };
  }
  return {
    verdict: check.verdict,
    evidence: check.evidence,
    followUps: check.followUps,
    outcome: result.outcome,
  };
}

/** One epic's plan from a plan list; the goal check reads every plan. */
function scopedPlans(
  plans: ReturnType<KernelRuntime["store"]["plans"]["existing"]>,
  epic: string | undefined,
) {
  if (epic === undefined) return plans;
  return plans.filter(
    (plan) => plan.scope.kind === "epic" && plan.scope.epic === epic,
  );
}

/**
 * One tech-lead turn: a task-tier, read-only check of the plan against
 * the repo at a boundary or dispatch exhaustion. An epic check reads only that
 * epic's plan and tasks and records the epic as its architect; the goal check
 * keeps every plan. Writes outside the outcome are discarded and recorded; a
 * missing or unreadable report, a refusal, or an outage reports `not run`, so
 * the tech lead spends no round, causes no consult, and stops nothing. Only an
 * owner-only fault returns `infra` for the caller to stop on.
 */
export function runPlanCheck(
  runtime: KernelRuntime,
  opts: PlanCheckTurnOptions,
): Promise<PlanCheckTurn> {
  return withBoundaryWriter(() => runPlanCheckTurn(runtime, opts));
}

async function runPlanCheckTurn(
  runtime: KernelRuntime,
  opts: PlanCheckTurnOptions,
): Promise<PlanCheckTurn> {
  const allPlans = runtime.store.plans.registered();
  const plans = scopedPlans(runtime.store.plans.existing(), opts.epic);
  const texts = (
    await Promise.all(plans.map((plan) => runtime.store.plans.read(plan.scope)))
  ).filter((text): text is string => text !== null);
  const snapshot = await snapshotTurn(runtime, allPlans);
  const tasks = await runtime.store.listTasks();
  const records = await runtime.store.listRecords();
  const holds = await checkHolds(runtime.store);
  const gateRecord = lastGateRecord(records, runtime.store);
  const followUpReviewSlugs =
    opts.followUpReviewSlugs && opts.followUpReviewSlugs.length > 0
      ? [...opts.followUpReviewSlugs].sort()
      : undefined;
  const launch = {
    step: TECH_LEAD_STEP,
    iteration: opts.iteration,
    epic: opts.epic,
    origin: opts.origin,
    dagExhausted: opts.dagExhausted,
  };
  const session = await agentSession(runtime, launch, records, (prior) =>
    boundaryTarget(runtime, TECH_LEAD_STEP, undefined, prior),
  );
  const result = await runWithOutageRetry(runtime, () =>
    runAgentTurn(runtime, {
      ...session,
      settle: canReuseTechLead(runtime.configs.process, launch)
        ? compactForReuse(runtime)
        : undefined,
      cwd: runtime.paths.goalCheckout,
      meta: {
        iteration: opts.iteration,
        step: TECH_LEAD_STEP,
        round: opts.round,
        ...(opts.epic ? { architect: opts.epic } : {}),
        ...(opts.origin ? { planCheckOrigin: opts.origin } : {}),
        ...(followUpReviewSlugs ? { followUpReviewSlugs } : {}),
      },
      vars: planCheckVars(
        runtime,
        { ...opts, followUpReviewSlugs },
        plans,
        tasks,
        gateRecord,
        records,
        holds,
      ),
      expectation: KERNEL_TURN_STEPS[TECH_LEAD_STEP],
      outcomeSchema: kernelStepOutcomeSchema(TECH_LEAD_STEP),
      extraOutcomeFields: ["planCheck"],
      checks: [
        {
          kind: "plan-check",
          plans: texts,
          concernIds: techLeadConcernBatch(
            records,
            tasks,
            holds,
            opts.epic,
            opts.state,
          ).ids,
          takenSlugs: new Set(
            Object.keys(opts.state.tasks).concat(tasks.map((t) => t.slug)),
          ),
          ...(followUpReviewSlugs
            ? { followUpReviewSlugs: new Set(followUpReviewSlugs) }
            : {}),
        },
      ],
    }),
  );
  await recordDiscardedWrites(
    runtime,
    opts,
    await restoreTurn(runtime, snapshot),
  );
  return planCheckTurnResult(runtime, result);
}

/**
 * The latest plan-check turn carrying a report or `not run` result for one
 * architect scope: the goal's own check when `epic` is absent, else that
 * epic's. Newest record wins within the scope. Background `follow-up-review`
 * turns are excluded so they cannot displace boundary/wave-end evidence. A
 * check that could not deliver carries `not run` and its reason, so the
 * architect reads why it did not run.
 */
export function latestPlanCheck(
  records: StepRecord[],
  epic?: string,
): PlanCheckPack | undefined {
  const last = records
    .filter(
      (record) =>
        record.step === TECH_LEAD_STEP &&
        record.actor === "agent" &&
        record.architect === epic &&
        !isFollowUpReviewCheck(record) &&
        !isExecutionReviewRecord(record) &&
        isCountedRecord(record) &&
        (isCompletedPlanCheck(record) ||
          planCheckNotRunReason(record) !== undefined),
    )
    .sort((a, b) => a.seq - b.seq)
    .at(-1);
  if (!last) return undefined;
  if (isCompletedPlanCheck(last)) {
    const check = last.outcome!.planCheck!;
    return {
      iteration: last.iteration,
      verdict: check.verdict,
      evidence: check.evidence,
      record: recordPath(last),
    };
  }
  const reason = planCheckNotRunReason(last);
  if (reason !== undefined) {
    return {
      iteration: last.iteration,
      verdict: "not run",
      evidence: [],
      record: recordPath(last),
      reason,
    };
  }
  return undefined;
}
