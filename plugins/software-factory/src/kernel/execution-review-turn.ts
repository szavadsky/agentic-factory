/** One background execution-review tech-lead turn. */

import path from "node:path";
import { runAgentTurn } from "./agent.js";
import type { AgentTurnSpec } from "./agent/types.js";
import { launchIdentityFor, launchStepDir } from "./agent/launch-folder.js";
import { agentSession, compactForReuse } from "./agent-session.js";
import type { StepCheck } from "./acceptance/types.js";
import { makeCause } from "./cause.js";
import { deriveConcerns } from "./concern-dispositions.js";
import { writeConcernHistory } from "./concern-history.js";
import {
  passedConcerns,
  undecidedConcerns,
} from "./execution-review-concerns.js";
import { storeExecutionReviewFiles } from "./execution-review-apply.js";
import {
  acceptedExecutionReviewOutcome,
  resolveExecutionReview,
} from "./execution-review-validation.js";
import { executionReviewBrief } from "./execution-review-brief.js";
import { EXECUTION_REVIEW_ORIGIN } from "./execution-review-records.js";
import type {
  ExecutionReviewTurnOptions,
  ExecutionReviewTurnResult,
} from "./execution-review-types.js";
import { boundaryTarget } from "./flow-context.js";
import { waitingFollowUpSlugs } from "./follow-up-review.js";
import { runWithOutageRetry } from "./outage-retry.js";
import { KERNEL_TURN_STEPS } from "./outcome.js";
import { kernelStepOutcomeSchema } from "./outcome-schemas.js";
import { ownerOnlyFault, ownerOnlyFaultStop } from "./owner-only-faults.js";
import { checkHolds } from "./tech-lead.js";
import { formatPlanList } from "./plan-file.js";
import { restoreTurn, snapshotTurn } from "./pm/reconcile.js";
import { scriptMeta } from "./record.js";
import { deriveForRuntime } from "./runtime-derive.js";
import { canReuseTechLead } from "./session-policy.js";
import { TECH_LEAD_REVIEW_PROMPT, TECH_LEAD_STEP } from "./steps.js";
import { withBoundaryWriter } from "./task-writer.js";
import type { KernelRuntime, State } from "./types.js";

export type {
  ExecutionReviewTurnOptions,
  ExecutionReviewTurnResult,
} from "./execution-review-types.js";

async function recordDiscardedReviewWrites(
  runtime: KernelRuntime,
  iteration: number,
  restored: Awaited<ReturnType<typeof restoreTurn>>,
): Promise<void> {
  const touched = [...restored.plans, ...restored.tasks].sort();
  if (touched.length === 0) return;
  await runtime.store.appendRecord(
    scriptMeta(iteration, "execution-review-reconcile", { round: 1 }),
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
 * One review turn: read-only on live files, with delivered task files in the
 * launch folder's `tasks/` queue. Writes outside the queue are restored; an
 * accepted delivery is validated, sealed with the record and later applied.
 */
export function runExecutionReview(
  runtime: KernelRuntime,
  opts: ExecutionReviewTurnOptions,
): Promise<ExecutionReviewTurnResult> {
  return withBoundaryWriter(() => runExecutionReviewTurn(runtime, opts));
}

/** Tasks dispatch has admitted count as started before their first record exists. */
function withStarted(state: State, running: ReadonlySet<string>): State {
  const tasks = { ...state.tasks };
  for (const slug of running) {
    const task = tasks[slug];
    if (task !== undefined) tasks[slug] = { ...task, started: true };
  }
  return { ...state, tasks };
}

async function runExecutionReviewTurn(
  runtime: KernelRuntime,
  opts: ExecutionReviewTurnOptions,
): Promise<ExecutionReviewTurnResult> {
  const allPlans = runtime.store.plans.registered();
  const plans = runtime.store.plans.existing();
  const snapshot = await snapshotTurn(runtime, allPlans);
  const tasks = await runtime.store.listTasks();
  const records = await runtime.store.listRecords();
  const state = withStarted(
    deriveForRuntime(runtime, tasks, records),
    opts.running,
  );
  const holds = await checkHolds(runtime.store);
  const followUpSlugs = [...waitingFollowUpSlugs(tasks, records, state)].sort();
  const derived = deriveConcerns(records, {
    tasks,
    holds,
    flows: runtime.configs.process.flows,
  });
  const concernIds = new Set(undecidedConcerns(derived).map(({ id }) => id));
  const queueDir = path.join(
    launchStepDir(
      opts.cwd,
      launchIdentityFor(runtime, { step: TECH_LEAD_STEP }),
      TECH_LEAD_STEP,
    ),
    "tasks",
  );
  const brief = executionReviewBrief({
    records,
    tasks,
    state,
    holds,
    derived,
  });
  const vars: Record<string, string> = {
    intent_path: runtime.store.pathOf({ area: "goal", rel: "intent.md" }),
    plans: formatPlanList(plans),
    checkout: runtime.paths.goalCheckout,
    tasks_dir: runtime.store.tasks.dir,
    concern_history_path: await writeConcernHistory(runtime.store, {
      records,
      tasks,
      holds,
      flows: runtime.configs.process.flows,
    }),
    iteration: String(opts.iteration),
    queue_dir: queueDir,
    execution_review: brief,
  };
  const check: StepCheck = {
    kind: "execution-review",
    iteration: opts.iteration,
    queueDir,
    taskTexts: new Map(snapshot.tasks),
    state,
    concernIds,
  };
  const launch = {
    step: TECH_LEAD_STEP,
    iteration: opts.iteration,
    origin: EXECUTION_REVIEW_ORIGIN,
  };
  const session = await agentSession(runtime, launch, records, (prior) => ({
    ...boundaryTarget(runtime, TECH_LEAD_STEP, undefined, prior),
    prompt: TECH_LEAD_REVIEW_PROMPT,
  }));
  const reuse = canReuseTechLead(runtime.configs.process, launch);
  const settle: NonNullable<AgentTurnSpec["settle"]> = async (
    record,
    outcome,
    liveSession,
  ) => {
    const base = reuse
      ? await compactForReuse(runtime)(record, outcome, liveSession)
      : {};
    if (!outcome || outcome.status !== "done" || !outcome.executionReview)
      return base;
    const resolution = await resolveExecutionReview(
      runtime,
      check,
      outcome.executionReview,
    );
    await storeExecutionReviewFiles(runtime, record, resolution.files);
    const filtered = acceptedExecutionReviewOutcome(outcome, resolution);
    const advisories = [
      ...(base.advisories ?? []),
      ...resolution.findings.map((item) => `dropped: ${item}`),
    ];
    return {
      ...base,
      outcome: filtered,
      ...(advisories.length > 0 ? { advisories } : {}),
    };
  };
  const result = await runWithOutageRetry(runtime, () =>
    runAgentTurn(runtime, {
      ...session,
      settle,
      cwd: opts.cwd,
      meta: {
        iteration: opts.iteration,
        step: TECH_LEAD_STEP,
        round: 1,
        planCheckOrigin: EXECUTION_REVIEW_ORIGIN,
        shownConcerns: passedConcerns(derived).map(({ id }) => id),
        ...(followUpSlugs.length > 0
          ? { followUpReviewSlugs: followUpSlugs }
          : {}),
      },
      vars,
      expectation: KERNEL_TURN_STEPS[TECH_LEAD_STEP],
      outcomeSchema: kernelStepOutcomeSchema(TECH_LEAD_STEP),
      checks: [check],
    }),
  );
  await recordDiscardedReviewWrites(
    runtime,
    opts.iteration,
    await restoreTurn(runtime, snapshot),
  );
  const fault = ownerOnlyFault(runtime);
  return {
    record: result.record,
    outcome: result.outcome,
    ...(fault ? { infra: ownerOnlyFaultStop(fault) } : {}),
  };
}
