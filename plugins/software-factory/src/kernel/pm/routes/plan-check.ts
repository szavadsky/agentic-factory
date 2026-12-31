import { presentedText } from "../../agent/launch-folder-records.js";
import type { AgentTurnResult } from "../../agent.js";
import { makeCause } from "../../cause.js";
import { boundaryTarget } from "../../flow-context.js";
import { classifyTurn, outageStopOf } from "../../outage-retry.js";
import { ownerOnlyFault, ownerOnlyFaultStop } from "../../owner-only-faults.js";
import { scriptMeta } from "../../record.js";
import { PLAN_CHECK_ROUTES_STEP } from "../../steps.js";
import { absorbOtherWrites, withPmWriter } from "../../task-writer.js";
import type {
  KernelRuntime,
  PlanCheckFollowUp,
  PlanCheckRouteEntry,
  State,
} from "../../types.js";
import { concernTexts } from "../concern-fold.js";
import { failureReasons, rungSteps, setupPmTurn } from "../ladder.js";
import { openTaskTexts, refreshBulletRevisions } from "../plan-bullets.js";
import { NO_TURN_INPUTS, runPmTurn } from "../pm-turn.js";
import { planCheckLadderNote } from "../prompts.js";
import { planCheckPmBrief } from "../prompts-briefs.js";
import { readTasks, unfixedBaseline } from "../reconcile.js";
import { recordPmRejection } from "../reject.js";
import { scopeEpic } from "../scope.js";
import { validatePmTurn } from "../turn-check.js";
import type { PmCheck } from "../turn-check-types.js";
import { storeTurnSnapshot } from "../turn-snapshot.js";
import type { PlanCheckPmResult, PmScope, PmTurnSetup } from "../types.js";
import { cancelRoutes } from "../validation.js";

/**
 * PM ladder for a plan-checker's follow-ups at dispatch exhaustion. Each
 * follow-up slug gets one route; `continue` carries out the checker's kind:
 * an `amend` rewrites the parked file and bumps its revision, so dispatch
 * resumes the slug on its kept branch; a `cancel` becomes a kernel cancel
 * record; a `replace` writes one task under a new slug with `base:` naming the
 * parked one (a fresh task when the kept branch conflicts with the head); a
 * `split` writes one per separable outcome, each with `base:` and its own
 * done-when; `missing-dep` drops the dead dep or rewrites it as a task; an
 * `unmerged` park continues as a task. `leave` keeps the slug for the
 * architect with a reason. The record uses the PM step, so it stays out of the
 * item's turn count and prices into the iteration's spend like every other PM
 * turn. The round's caller decides the pack: none at a boundary, the written
 * pack mid-iteration.
 *
 * Accepted routes commit to a `plan-check-routes` script record after their
 * cancels; a failed rung's routes die with its rollback. A turn that exhausts
 * the ladder or stops on infra propagates the outage; dispatch resumes.
 *
 * The untouched graph is validated once before rung 1: a rung fails only on
 * findings its turn introduced, because a pre-existing finding is not the PM's
 * to derive away. A turn that introduces none while the baseline still stands
 * is kept — its valid routes and cancels apply — and the ladder ends
 * `architect` with the baseline findings for the next consult.
 */
export function runPlanCheckPm(
  runtime: KernelRuntime,
  opts: Parameters<typeof runPlanCheckLadder>[1],
): Promise<PlanCheckPmResult> {
  return withPmWriter(() => runPlanCheckLadder(runtime, opts));
}

async function runPlanCheckLadder(
  runtime: KernelRuntime,
  opts: {
    iteration: number;
    state: State;
    followUps: PlanCheckFollowUp[];
    cwd: string;
    packPath?: string;
    scope?: PmScope;
  },
): Promise<PlanCheckPmResult> {
  const slugs = [...new Set(opts.followUps.map((item) => item.slug))].sort();
  const left = [...slugs];
  const setup = await setupPmTurn(runtime, opts);
  const texts = concernTexts(
    await runtime.store.listRecords(),
    new Set(opts.followUps.flatMap((followUp) => followUp.concerns ?? [])),
    presentedText(runtime, "pm"),
  );
  const brief = await planCheckPmBrief(runtime, {
    ...opts,
    concernTexts: texts,
  });
  const turnOpts = { ...opts, packPath: opts.packPath ?? "" };
  let failure: string[] = [];

  for (const [index, rung] of rungSteps(runtime).entries()) {
    const round = index + 1;
    const target = boundaryTarget(runtime, "pm", rung.alias);
    const { tasks } = await readTasks(runtime);
    const check: PmCheck = {
      mode: "plan-check",
      iteration: opts.iteration,
      round,
      state: opts.state,
      plansBefore: setup.plansBefore,
      taskSnapshot: setup.taskSnapshot,
      baselineKeys: setup.baselineKeys,
      followUps: opts.followUps,
      concernTexts: texts,
      scope: opts.scope,
    };
    const result = await runPmTurn(runtime, turnOpts, target, {
      round,
      mode: "plan-check",
      planList: setup.planList,
      tasks,
      snapshot: setup.snapshot,
      repair:
        round === 1
          ? ""
          : planCheckLadderNote(runtime.prompts, rung, target, failure),
      ...NO_TURN_INPUTS,
      planChecks: brief,
      check,
    });
    await storeTurnSnapshot(runtime, result.record.seq, setup.taskSnapshot);
    absorbOtherWrites(setup.taskSnapshot);
    const outcome = result.outcome;
    const { findings, introduced } = await validatePmTurn(
      runtime,
      check,
      outcome,
    );
    if (outcome?.status === "done" && introduced.length === 0) {
      return acceptPlanCheckRoutes(
        runtime,
        opts,
        outcome.planCheckRoutes ?? [],
        setup.baseline,
        findings,
        round,
      );
    }
    const reasons = failureReasons(outcome, introduced, result.record);
    const settled = await rejectPlanCheckRung(
      runtime,
      opts,
      round,
      reasons,
      setup,
      result,
    );
    if (settled.exit) return settled.exit;
    failure = settled.failure;
  }
  await recordPlanCheckFailure(runtime, opts.iteration, failure.join("; "));
  return { status: "exhausted", continued: [], left };
}

/** Records a failed rung; an infra stop still ends the ladder. */
async function rejectPlanCheckRung(
  runtime: KernelRuntime,
  opts: {
    iteration: number;
    followUps: PlanCheckFollowUp[];
    scope?: PmScope;
  },
  round: number,
  reasons: string[],
  setup: PmTurnSetup,
  result: AgentTurnResult,
): Promise<{ exit: PlanCheckPmResult | undefined; failure: string[] }> {
  const detail = await recordPmRejection(
    runtime,
    opts.iteration,
    round,
    reasons,
    setup.snapshot,
    scopeEpic(opts.scope ?? { kind: "goal" }),
  );
  const failure = detail;
  const fault = ownerOnlyFault(runtime);
  const stop = fault
    ? ownerOnlyFaultStop(fault)
    : outageStopOf(classifyTurn(result));
  if (!stop) return { exit: undefined, failure };
  await recordPlanCheckFailure(
    runtime,
    opts.iteration,
    failure.join("; "),
    round,
  );
  const left = [...new Set(opts.followUps.map((item) => item.slug))].sort();
  return { exit: { status: "infra", stop, continued: [], left }, failure };
}

/** Commits the accepted routes and returns what dispatch resumes or leaves. */
async function acceptPlanCheckRoutes(
  runtime: KernelRuntime,
  opts: { iteration: number; state: State; followUps: PlanCheckFollowUp[] },
  routes: readonly PlanCheckRouteEntry[],
  baseline: string[],
  findings: string[],
  round: number,
): Promise<PlanCheckPmResult> {
  const accepted = [...routes].sort((a, b) => a.slug.localeCompare(b.slug));
  const kindOf = new Map(opts.followUps.map((item) => [item.slug, item.kind]));
  await cancelRoutes(
    runtime,
    opts.iteration,
    opts.state,
    accepted
      .filter(
        (entry) =>
          entry.action === "continue" && kindOf.get(entry.slug) === "cancel",
      )
      .map((entry) => ({ slug: entry.slug, cause: entry.reason })),
  );
  const continued = accepted
    .filter(
      (entry) =>
        entry.action === "continue" && kindOf.get(entry.slug) !== "cancel",
    )
    .map((entry) => entry.slug);
  // An amend bumped its file's revision; the bullet baseline follows it, so a
  // later bullet edit still reads as stale rather than as this amend.
  await refreshBulletRevisions(
    runtime,
    opts.iteration,
    openTaskTexts(
      await runtime.store.tasks.texts(),
      opts.state,
      runtime.configs.process.taskTypes,
    ),
    continued.filter((slug) => kindOf.get(slug) === "amend"),
  );
  const remaining = unfixedBaseline(baseline, findings);
  // The boundary reads routes from this record only, never from the agent
  // rung outcomes: a failed rung's routes die with its rollback. When the
  // ladder exits architect, the record also carries the ladder's unfixed
  // baseline findings.
  await runtime.store.appendRecord(
    scriptMeta(opts.iteration, PLAN_CHECK_ROUTES_STEP, { round }),
    {
      ok: true,
      ...(remaining.length > 0 ? { planCheckFindings: remaining } : {}),
      outcome: {
        status: "done",
        summary: `plan-check routes: ${accepted.map((entry) => `${entry.slug}=${entry.action}`).join(", ")}`,
        concerns: [],
        forward: [],
        planCheckRoutes: accepted,
      },
    },
  );
  const left = accepted
    .filter((entry) => entry.action === "leave")
    .map((entry) => entry.slug);
  return remaining.length > 0
    ? {
        status: "architect",
        continued,
        left,
        findings: remaining,
      }
    : { status: "routed", continued, left };
}

/** Records a rung or ladder failure under the plan-check-routes step. */
async function recordPlanCheckFailure(
  runtime: KernelRuntime,
  iteration: number,
  failure: string,
  round?: number,
): Promise<void> {
  await runtime.store.appendRecord(
    scriptMeta(
      iteration,
      PLAN_CHECK_ROUTES_STEP,
      round === undefined ? {} : { round },
    ),
    {
      ok: false,
      cause: makeCause(
        "invalid-outcome",
        failure || "plan-check PM ladder exhausted",
      ),
    },
  );
}
