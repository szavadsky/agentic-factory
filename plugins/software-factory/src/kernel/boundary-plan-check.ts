/**
 * The boundary's tech-lead pass: the goal's check plus, at hierarchy depth
 * 2, one check per active epic bottom-to-top. Before a forced consult it runs
 * once status-only and never resumes dispatch; otherwise each round either
 * resumes dispatch through its follow-up PM, closes the boundary with its
 * result, or leaves the consult to the architect's gate.
 */
import { boundaryPassPlan } from "./boundary-context.js";
import { activeEpics, pendingCall } from "./architect-call.js";
import { dagExhausted } from "./boundary-gate.js";
import { boundaryResult } from "./boundary-state.js";
import type { BoundaryResult, ConsultContext } from "./boundary-types.js";
import { infraCause } from "./cause.js";
import { runBoundaryTurn } from "./integration-lock.js";
import { hasStopFile } from "./launch-bounds.js";
import { runPlanCheckRound } from "./plan-check-round.js";
import {
  completedPlanChecksSinceConsult,
  consultGate,
  planChecksSinceConsult,
  runPlanCheck,
} from "./plan-check.js";
import {
  isCompletedPlanCheck,
  isFollowUpReviewCheck,
} from "./plan-check-outcome.js";
import { PLAN_CHECK_ROUTES_STEP, TECH_LEAD_STEP } from "./steps.js";
import type { StepRecord } from "./types.js";
import { DEFAULT_HIERARCHY_DEPTH } from "./types.js";

/** The plan-check pass's outcome: a closing result, or whether it routed to the architect. */
interface PlanCheckPass {
  result?: BoundaryResult;
  /** A plan-check round routed to the architect; the boundary gate must consult. */
  consult: boolean;
}

type GateFn = (architect?: string) => ReturnType<typeof consultGate>;

/** A forced consult — urgent steer, drained escalation, relaunch — gets status only. */
function isForcedConsult(context: ConsultContext): boolean {
  if (context.opts.relaunch) return true;
  if ((context.opts.drainedEpics?.length ?? 0) > 0) return true;
  return context.steers.some((steer) => steer.urgent);
}

/** Whether an urgent steer is waiting to be delivered. */
function isForcedSteer(context: ConsultContext): boolean {
  return context.steers.some((steer) => steer.urgent);
}

/** One status-only goal check: its report goes to the architect, no follow-up runs. */
async function runStatusOnlyGoalCheck(context: ConsultContext) {
  const { runtime } = context;
  const round = nextPlanCheckRound(context.records, undefined);
  return runBoundaryTurn(
    runtime,
    { iteration: context.iteration, step: TECH_LEAD_STEP },
    () =>
      runPlanCheck(runtime, {
        iteration: context.iteration,
        round,
        state: context.state,
        origin: "forced",
      }),
  );
}

/** The result a closed plan-check round sends the iteration, or undefined to continue. */
function checkedResult(
  context: ConsultContext,
  checked: Awaited<ReturnType<typeof runPlanCheckRound>>,
): ReturnType<typeof boundaryResult> | undefined {
  if (checked.infra) {
    return boundaryResult(context, "blocked", {
      cause: `tech lead stopped on infrastructure: ${infraCause(checked.infra)}`,
      stop: checked.infra,
    });
  }
  if (checked.status === "architect") {
    return boundaryResult(context, "continue", {
      cause: `PM ladder routed to the architect: ${checked.findings.join("; ")}`,
    });
  }
  if (checked.continued.length > 0) return boundaryResult(context, "continue");
  return undefined;
}

/** Whether a closed plan-check round routed a decision to the architect. */
async function planCheckRoundRouted(
  context: ConsultContext,
  checked: Awaited<ReturnType<typeof runPlanCheckRound>>,
): Promise<boolean> {
  if (checked.turn.verdict === "not run") return false;
  if (checked.turn.verdict === "architect") return true;
  if (checked.status === "exhausted") return true;
  if (checked.status !== "routed" || checked.continued.length > 0) return false;
  const routes = (await context.runtime.store.listRecords()).filter(
    (record) =>
      record.iteration === context.iteration &&
      record.ok === true &&
      record.step === PLAN_CHECK_ROUTES_STEP &&
      record.outcome?.planCheckRoutes !== undefined,
  );
  if (routes.length === 0) return true;
  return routes.some((record) =>
    (record.outcome?.planCheckRoutes ?? []).some(
      (entry) => entry.action === "leave",
    ),
  );
}

/**
 * The next plan-check round number for one scope: its closed rounds since its
 * last consult, plus one (item 40). The count never resets on dispatch,
 * resume or a skipped consult; only that scope's own consult resets it.
 */
export function nextPlanCheckRound(
  records: readonly StepRecord[],
  architect?: string,
): number {
  return planChecksSinceConsult(records, architect).length + 1;
}

/**
 * Whether one closed plan-check round's report or routes sent work to the
 * architect: a non-progress verdict, uncommitted follow-ups, a leave route, or
 * a PM ladder architect exit with baseline findings. A clean progress round
 * whose follow-ups were continued or cancelled is not a routing.
 */
export function planCheckRouted(
  records: readonly StepRecord[],
  check: StepRecord,
): boolean {
  if (!isCompletedPlanCheck(check) || isFollowUpReviewCheck(check))
    return false;
  const planCheck = check.outcome!.planCheck!;
  if (planCheck.verdict !== "progress") return true;
  if (planCheck.followUps.length === 0) return false;
  const slugs = new Set(planCheck.followUps.map((followUp) => followUp.slug));
  const routeRecords = records.filter(
    (record) =>
      record.iteration === check.iteration &&
      record.seq > check.seq &&
      record.endedAt !== undefined &&
      record.step === PLAN_CHECK_ROUTES_STEP,
  );
  if (
    routeRecords.some((record) => (record.planCheckFindings?.length ?? 0) > 0)
  )
    return true;
  const routes = routeRecords.filter(
    (record) => record.outcome?.planCheckRoutes !== undefined,
  );
  if (routes.length === 0) return true;
  return routes.some((record) =>
    (record.outcome?.planCheckRoutes ?? []).some(
      (entry) => entry.action === "leave" && slugs.has(entry.slug),
    ),
  );
}

/**
 * Whether any plan-check round in one scope since the last consult routed to the
 * architect. Routing stays sticky across the window: a later clean round does
 * not discard an earlier leave, exhaustion, architect verdict, or PM ladder
 * architect exit.
 */
export function checksSinceConsultRouted(
  records: readonly StepRecord[],
  architect?: string,
): boolean {
  return completedPlanChecksSinceConsult(records, architect).some((check) =>
    planCheckRouted(records, check),
  );
}

/** One plan-check turn in the goal's or one epic's scope. */
async function runScopePlanCheckRound(
  context: ConsultContext,
  architect: string | undefined,
) {
  const { runtime } = context;
  // `planCheckRounds` bounds the rounds one scope owns since its last
  // consult, wherever they ran (dispatch, resume, boundary).
  const round = nextPlanCheckRound(context.records, architect);
  const rules = runtime.configs.process.freshSessionWhen?.[TECH_LEAD_STEP];
  const exhausted = rules?.some((rule) => rule.dagExhausted !== undefined)
    ? await dagExhausted(context)
    : undefined;
  return runBoundaryTurn(
    runtime,
    { iteration: context.iteration, step: TECH_LEAD_STEP },
    () =>
      runPlanCheckRound(runtime, {
        iteration: context.iteration,
        round,
        state: context.state,
        ...(architect ? { epic: architect } : {}),
        origin: "boundary",
        dagExhausted: exhausted,
      }),
  );
}

/** Runs one scope's round and classifies its result or architect routing. */
async function checkScope(
  context: ConsultContext,
  architect: string | undefined,
): Promise<PlanCheckPass> {
  const checked = await runScopePlanCheckRound(context, architect);
  const result = checkedResult(context, checked);
  if (result) return { result, consult: false };
  return { consult: await planCheckRoundRouted(context, checked) };
}

/**
 * The forced-consult branch: status-only goal check, then the consult. A
 * forced consult gives status only, never another follow-up round (item 40),
 * so the status check runs whenever a plan exists to inspect, even when the
 * follow-up budget is spent; the consult itself is the forced reason's.
 */
async function forcedCheck(
  context: ConsultContext,
  plan: boolean,
): Promise<PlanCheckPass> {
  const { runtime } = context;
  if (hasStopFile(runtime) || !plan) return { consult: false };
  const turn = await runStatusOnlyGoalCheck(context);
  if (turn.infra) {
    return {
      result: boundaryResult(context, "blocked", {
        cause: `tech lead stopped on infrastructure: ${infraCause(turn.infra)}`,
        stop: turn.infra,
      }),
      consult: false,
    };
  }
  return { consult: false };
}

/** Runs the goal's own check after the epic scopes, or keeps their routing. */
async function goalCheck(
  context: ConsultContext,
  gate: GateFn,
  routed: boolean,
): Promise<PlanCheckPass> {
  if (hasStopFile(context.runtime)) return { consult: routed };
  if (gate() !== "check") {
    return {
      consult: routed || checksSinceConsultRouted(context.records, undefined),
    };
  }
  const checked = await checkScope(context, undefined);
  if (checked.result) return checked;
  return {
    consult:
      routed ||
      checked.consult ||
      checksSinceConsultRouted(context.records, undefined),
  };
}

/**
 * The tech lead runs before the architect; a follow-up or plan-check result
 * resumes dispatch, a plan-check routing to the architect feeds the gate, and a
 * clean round leaves the gate to decide. Before a forced consult it runs once
 * status-only at goal scope and the consult always proceeds. Depth 2 checks
 * bottom-to-top: every active epic's plan and tasks, then the goal over every
 * plan. Each epic check records that epic as its architect, so a later consult
 * still recognizes the goal's own check.
 */
export async function runBoundaryPlanCheck(
  context: ConsultContext,
): Promise<PlanCheckPass> {
  const { runtime } = context;
  const plan = await runtime.store.plans.exists();
  const call = pendingCall(context.records, activeEpics(context.state));
  if (call) {
    if (
      call.mode === "brief" &&
      context.forArchitect.length === 0 &&
      !isForcedSteer(context)
    )
      return { consult: false };
    return forcedCheck(context, plan);
  }
  // Each scope owns its `planCheckRounds` budget: an epic that spent its
  // rounds is skipped here instead of starving the top turn, and the goal
  // check still runs on its own budget.
  const gate: GateFn = (architect) =>
    consultGate({
      plan,
      records: context.records,
      bound: runtime.limits.planCheckRounds,
      ...(architect ? { architect } : {}),
    });
  if (isForcedConsult(context)) return forcedCheck(context, plan);
  let routed = false;
  const passPlan = boundaryPassPlan({
    plan: context.plan,
    depth: runtime.configs.process.hierarchy?.depth ?? DEFAULT_HIERARCHY_DEPTH,
    tasks: context.tasks,
    state: context.state,
    records: context.records,
  });
  for (const row of passPlan.planCheckEpics) {
    if (hasStopFile(runtime)) return { consult: routed };
    if (gate(row.epic) !== "check") {
      routed = routed || checksSinceConsultRouted(context.records, row.epic);
      continue;
    }
    const checked = await checkScope(context, row.epic);
    if (checked.result) return checked;
    routed =
      routed ||
      checked.consult ||
      checksSinceConsultRouted(context.records, row.epic);
  }
  return goalCheck(context, gate, routed);
}
