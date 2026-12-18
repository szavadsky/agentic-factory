/**
 * The end of a dispatch wave: the drained stop, the steward, the stall PM,
 * kept-land and the plan checker. Only when every stage declines does the
 * iteration end at the boundary or as infra. The infra wait behind the stop
 * lives in `dispatch-infra-wait.ts`.
 */
import fs from "node:fs";
import { errorMessage } from "../core/text.js";
import { isOutageCause } from "../harness/fallback.js";
import { formatCause, infraCause, makeCause } from "./cause.js";
import { unresolvedConcernIds } from "./concern-unresolved.js";
import { contextPackRelPath } from "./context-pack.js";
import { openConcernIds } from "./context-pack/misc.js";
import { derive } from "./derive.js";
import { gatingCicdConcerns, hasGatingCicd } from "./dev-gating.js";
import { runEpicCheckStage } from "./dispatch-epic-check.js";
import { spawnEpicConsults } from "./dispatch-epic-consult.js";
import {
  activeHolds,
  devGateCause,
  gatingCicdDrainCause,
  heldBoundaryCause,
  stallStageNeeds,
} from "./dispatch-holds.js";
import {
  infraStopResult,
  maybeWaitForInfra,
  waveResult,
} from "./dispatch-infra-wait.js";
import { awaitPmTurn, finishPmTurn, startPmTurn } from "./dispatch-pm-turn.js";
import { pollErrorResult, reloadHolds } from "./dispatch-poll.js";
import { dispatchable, noteInfra } from "./dispatch-start.js";
import { planCheckCause, settledTurns } from "./dispatch-state.js";
import type {
  ActiveHolds,
  DispatchResult,
  DispatchState,
} from "./dispatch-types.js";
import { applyUrgentDrain, urgentSteers } from "./dispatch-urgent.js";
import { executeTaskAction } from "./flow.js";
import { runKeptLand } from "./integrate.js";
import { runBoundaryTurn } from "./integration-lock.js";
import { hasStopFile, stopFileCause } from "./launch-bounds.js";
import { scanInbox } from "./mailbox.js";
import { parallelArchitectFlows } from "./parallel-flows.js";
import { nextCheckerRound } from "./boundary-checker.js";
import {
  openWork,
  PLAN_CHECK_STEP,
  planChecksSinceConsult,
  runPlanCheckRound,
} from "./plan-check.js";
import { runStallPm } from "./pm.js";
import { runSteward } from "./steward.js";
import type { Cause, State, StepRecord } from "./types.js";
import { headSha } from "./worktree.js";

type Wave = DispatchResult | "continue";

async function freshTurns(state: DispatchState): Promise<number> {
  return settledTurns(await state.runtime.store.listRecords(), state.iteration);
}

/** The steward owns remaining merge conflicts; a leg's infra is booked per slug. */
async function runStewardStage(
  state: DispatchState,
): Promise<Wave | undefined> {
  let steward: Awaited<ReturnType<typeof runSteward>>;
  try {
    steward = await runSteward(state.runtime, state.iteration, {
      frozen: new Set(
        [...state.infra.entries()]
          .filter(([slug]) => !dispatchable(state, slug))
          .map(([slug]) => slug),
      ),
    });
  } catch (err) {
    const cause = errorMessage(err);
    return waveResult(state, "infra", await freshTurns(state), {
      cause: makeCause("error", `steward: ${cause}`),
    });
  }
  for (const dead of steward.dead)
    noteInfra(state, dead.slug, dead.cause, dead.details);
  for (const slug of steward.attempted) {
    if (!steward.dead.some((dead) => dead.slug === slug))
      state.infra.delete(slug);
  }
  // A red head or a cross-epic conflict is goal-wide: with the parallel flag
  // on, only the goal drain keeps the other epics from starting new work.
  if (parallelArchitectFlows(state.runtime) && state.drain === undefined) {
    const left = [...steward.unmerged].sort().join(", ");
    if (steward.headStillRed) {
      state.drain = makeCause(
        "gates",
        `goal head red after the steward's repair (${left})`,
      );
    } else if (steward.crossEpic) {
      state.drain = makeCause(
        "conflict",
        `cross-epic conflict left unmerged by the steward (${left})`,
      );
    }
  }
  if (steward.cancelled) {
    return waveResult(state, "cancelled", await freshTurns(state));
  }
  return steward.skipped ? undefined : "continue";
}

/** Wave-end stall and concern judgement: undecided parks get one PM decision each, and when no park waits, unmarked open concerns or debts still get judged (the debounced trigger runs the same route mid-iteration). */
async function runStallStage(state: DispatchState): Promise<Wave | undefined> {
  if (state.opts.signals?.shouldStop()) return undefined;
  const tasks = await state.runtime.store.listTasks();
  const records = await state.runtime.store.listRecords();
  const snapshot = derive(tasks, records, state.runtime.configs.process.flows);
  const { slugs, run } = await stallStageNeeds(
    state.runtime,
    snapshot,
    records,
    tasks,
    state.iteration,
  );
  if (!run) return undefined;
  // Same single-flight tracker the debounced trigger reads: one PM concern
  // route, never two turns at once.
  let stalled: Awaited<ReturnType<typeof runStallPm>> | undefined;
  const handle = startPmTurn(state, "concern", async () => {
    stalled = await runBoundaryTurn(
      state.runtime,
      { iteration: state.iteration, step: "pm" },
      () =>
        runStallPm(state.runtime, {
          iteration: state.iteration,
          state: snapshot,
          slugs,
          cwd: state.runtime.paths.goalCheckout,
        }),
    );
    // The turn may have marked concerns even when no park continued: reload
    // so the next stages and boundary see any newly written holds.
    return reloadHolds(state, "holds after the stall turn");
  });
  const holdError = await finishPmTurn(state, handle);
  if (holdError) {
    return waveResult(state, "infra", await freshTurns(state), {
      cause: makeCause("error", holdError),
    });
  }
  return stalled !== undefined && stalled.continued.length > 0
    ? "continue"
    : undefined;
}

/**
 * Kept green branches land at wave end, not only at the boundary a restart may
 * never reach. The boundary stays the latest point. A landing or an attempt
 * changes what the next pass must read: the head has moved, or a red or
 * conflicting kept branch is now the steward's.
 */
async function runKeptLandStage(
  state: DispatchState,
): Promise<Wave | undefined> {
  const kept = await runKeptLand(state.runtime, state.iteration);
  if (kept.landed.length === 0 && kept.attempted.length === 0) return undefined;
  return "continue";
}

/** A checker that stopped on infrastructure ends the wave as an infra stop. */
async function checkerInfraWave(
  state: DispatchState,
  stop: { cause: string; details?: string },
  label: string,
): Promise<DispatchResult> {
  return waveResult(state, "infra", await freshTurns(state), {
    cause: makeCause(
      "infra",
      `${label} stopped on infrastructure: ${infraCause(stop)}`,
    ),
    infraOutage: isOutageCause(stop.cause),
  });
}

/** A task-tier checker verifies the plan; `progress` resumes dispatch in this iteration. */
async function runPlanCheckStage(
  state: DispatchState,
): Promise<Wave | undefined> {
  if (
    state.opts.signals?.shouldStop() ||
    !(await state.runtime.store.plans.exists())
  )
    return undefined;
  const tasks = await state.runtime.store.listTasks();
  const records = await state.runtime.store.listRecords();
  const snapshot = derive(tasks, records, state.runtime.configs.process.flows);
  const checked = planChecksSinceConsult(records);
  if (
    openWork(snapshot).length > 0 &&
    checked.length < state.runtime.limits.planCheckRounds
  ) {
    const round = await runBoundaryTurn(
      state.runtime,
      { iteration: state.iteration, step: PLAN_CHECK_STEP },
      () => {
        const packPath = state.runtime.store.pathOf({
          area: "goal",
          rel: contextPackRelPath(state.iteration),
        });
        return runPlanCheckRound(state.runtime, {
          iteration: state.iteration,
          round: nextCheckerRound(records),
          state: snapshot,
          // The checker reads the goal's context pack for this iteration.
          // Mid-iteration this names the latest written pack; a boundary that
          // continued dispatch before writing its pack wrote none, so name none.
          packPath: fs.existsSync(packPath) ? packPath : undefined,
        });
      },
    );
    if (round.status === "architect") {
      state.planCheckFindings.push(...round.findings);
      // The goal checker's route is the top architect's, never an epic's.
      if (parallelArchitectFlows(state.runtime))
        state.drain ??= planCheckCause(state);
    }
    state.planCheckVerdict = round.turn.verdict;
    if (round.infra)
      return checkerInfraWave(state, round.infra, "plan checker");
    if (round.continued.length > 0) return "continue";
  } else if (openWork(snapshot).length > 0) {
    state.planCheckVerdict = checked.at(-1)?.outcome?.planCheck?.verdict;
  }
  const stop = await runEpicCheckStage(state);
  if (stop) return checkerInfraWave(state, stop, "epic plan checker");
  return undefined;
}

/** Ready promote tasks, in slug order: their readiness stops the wave for the operator. */
function promoteTasks(snapshot: State): string[] {
  return Object.entries(snapshot.tasks)
    .filter(([, task]) => task.status === "ready" && task.promote === true)
    .map(([slug]) => slug)
    .sort();
}

/**
 * A ready promote task drains the wave: no unstarted task begins, started turns
 * finish their flow, and the wave end stops the launch for the operator.
 */
export function drainForPromote(state: DispatchState, snapshot: State): void {
  if (state.drain !== undefined || state.cancelled) return;
  const slugs = promoteTasks(snapshot);
  if (slugs.length === 0) return;
  state.drain = makeCause(
    "boundary",
    `promote task ${slugs.join(", ")} is ready: operator promotion pending`,
  );
}

/**
 * Ends the wave at the operator barrier: each promote task is recorded finished
 * — the stop is its product — and the cause names the goal build to promote.
 */
async function promoteResult(
  state: DispatchState,
  snapshot: State,
  slugs: readonly string[],
  turns: number,
): Promise<DispatchResult> {
  const tasks = await state.runtime.store.listTasks();
  for (const slug of slugs) {
    const task = tasks.find((candidate) => candidate.slug === slug);
    if (!task) throw new Error(`promote task "${slug}" has no task file`);
    await executeTaskAction(
      state.runtime,
      task,
      { kind: "finish", slug },
      state.iteration,
      snapshot.tasks[slug]!,
    );
  }
  const rev = (await headSha(state.runtime.paths.goalCheckout)).slice(0, 12);
  return waveResult(state, "promote", turns, {
    cause: makeCause(
      "boundary",
      `promote task ${slugs.join(", ")}: goal build ${rev} awaits promotion; promote it, then relaunch`,
    ),
  });
}

/** A drained iteration ends normally; the plan-check findings travel as its cause. */
function drainedResult(state: DispatchState, turns: number): DispatchResult {
  const checked = planCheckCause(state);
  const drain = state.drain ?? makeCause("boundary", "drain requested");
  const merged = checked && formatCause(checked) !== formatCause(drain);
  return waveResult(state, "drained", turns, {
    cause: merged
      ? makeCause(
          drain.kind === "budget" ? "budget" : "boundary",
          `${formatCause(drain)}; ${formatCause(checked)}`,
        )
      : drain,
  });
}

/** The boundary stop names remaining holds and plan-check findings. */
function holdBoundaryResult(
  state: DispatchState,
  hold: ActiveHolds,
  snapshot: State,
  turns: number,
): DispatchResult {
  const heldCause = heldBoundaryCause(hold, snapshot);
  const gateCause = devGateCause(hold);
  const planCheckFinding = planCheckCause(state);
  const cicdFinding = snapshot.cicdConcern
    ? makeCause(
        "boundary",
        `open CI/CD concern (${snapshot.cicdConcern.kind}): ${snapshot.cicdConcern.summary}`,
      )
    : undefined;
  const causes = [heldCause, gateCause, planCheckFinding, cicdFinding].filter(
    (cause): cause is Cause => cause !== undefined,
  );
  const cause =
    causes.length === 1
      ? causes[0]
      : causes.length > 1
        ? makeCause("boundary", causes.map(formatCause).join("; "))
        : undefined;
  return waveResult(state, "boundary", turns, {
    ...(cause ? { cause } : {}),
    planCheck: state.planCheckVerdict,
    allReadyHeld: heldCause !== undefined || gateCause !== undefined,
  });
}

/** Re-derives snapshot and active holds after wave-end PM/checker mutations. */
async function refreshedBoundaryView(
  state: DispatchState,
): Promise<{ hold: ActiveHolds; snapshot: State; records: StepRecord[] }> {
  const tasks = await state.runtime.store.listTasks();
  const records = await state.runtime.store.listRecords();
  const snapshot = derive(tasks, records, state.runtime.configs.process.flows);
  const pending = new Set(
    (await scanInbox(state.runtime.store, { settleMs: 0 })).map(
      (steer) => steer.id,
    ),
  );
  return {
    hold: activeHolds(
      state.holds,
      pending,
      openConcernIds(records, tasks),
      unresolvedConcernIds(records, tasks, state.holds),
      gatingCicdConcerns(records),
    ),
    snapshot,
    records,
  };
}

/** Starts a drain and ends the wave if an urgent steer arrived during wave-end turns. */
async function drainOnUrgent(
  state: DispatchState,
  turns: number,
): Promise<DispatchResult | undefined> {
  if (state.cancelled || state.infra.size > 0) return undefined;
  const urgent = urgentSteers(
    state.runtime,
    await scanInbox(state.runtime.store, { settleMs: 0 }),
    state.boundarySteers,
  );
  if (!urgent) return undefined;
  applyUrgentDrain(state, urgent);
  return state.drain === undefined ? undefined : drainedResult(state, turns);
}

async function runRecoveryStages(
  state: DispatchState,
  snapshot: State,
): Promise<Wave | undefined> {
  // Only a confirmed blocking concern (gating: `blocking` absent) skips the
  // recovery stages and drains to the boundary. An advisory concern
  // (`blocking: false`: flaky, too-slow, or a pipeline that could not run)
  // leaves viable work running; it stays visible in the pack and status
  // until the next otherwise-required consult.
  const gating =
    snapshot.cicdConcern !== undefined &&
    snapshot.cicdConcern.blocking !== false;
  if (!gating) {
    const steward = await runStewardStage(state);
    if (steward !== undefined) return steward;
    // A goal-wide cause the steward left behind ends recovery: its own turn
    // already ran, and no later stage may start work behind the goal drain.
    if (state.drain !== undefined) return undefined;
  }
  const stall = await runStallStage(state);
  if (stall !== undefined) return stall;
  const urgentAfterStall = await drainOnUrgent(state, await freshTurns(state));
  if (urgentAfterStall !== undefined) return urgentAfterStall;
  if (!gating) {
    const kept = await runKeptLandStage(state);
    if (kept !== undefined) return kept;
    const planCheck = await runPlanCheckStage(state);
    if (planCheck !== undefined) return planCheck;
  }
  const urgentAfterWave = await drainOnUrgent(state, await freshTurns(state));
  if (urgentAfterWave !== undefined) return urgentAfterWave;
  return undefined;
}

/** The wave's boundary end: a goal drain, a gating-CICD drain, or the holds result. */
function waveBoundaryResult(
  state: DispatchState,
  end: Awaited<ReturnType<typeof refreshedBoundaryView>>,
  gatingCicd: boolean,
  turns: number,
): DispatchResult {
  if (state.drain !== undefined) return drainedResult(state, turns);
  if (gatingCicd && parallelArchitectFlows(state.runtime)) {
    state.drain = gatingCicdDrainCause(end.hold);
    return drainedResult(state, turns);
  }
  return holdBoundaryResult(state, end.hold, end.snapshot, turns);
}

/**
 * Nothing is running and no candidate started. A task seen at the read
 * snapshot may have settled meanwhile, so that re-derives first. A transient
 * fault's backoff runs here; a drain ends without recovering stages; when not
 * draining, the recovering stages (steward, stall PM, plan checker) get their
 * turns.
 */
export async function waveEnd(
  state: DispatchState,
  snapshot: State,
  turnsUsed: number,
  runningAtRead: ReadonlySet<string>,
): Promise<Wave> {
  if (runningAtRead.size > 0) return "continue";
  // A background PM turn owns the boundary: wait for it, then re-read the
  // state it changed rather than deciding the wave end on a stale snapshot.
  const pm = await awaitPmTurn(state);
  if (pm.error !== undefined) return pollErrorResult(state, pm.error);
  if (pm.waited) return "continue";
  if (state.cancelled) return waveResult(state, "cancelled", turnsUsed);
  if (hasStopFile(state.runtime)) {
    return waveResult(state, "stop-file", turnsUsed, {
      cause: stopFileCause(state.runtime),
    });
  }
  const draining =
    state.drain !== undefined || Boolean(state.opts.signals?.shouldStop());
  const waited = await maybeWaitForInfra(state, turnsUsed, draining);
  if (waited !== undefined) return waited;
  if (state.cicdPipelineFailed !== undefined) {
    return waveResult(state, "infra", await freshTurns(state), {
      cause: makeCause("error", state.cicdPipelineFailed),
    });
  }
  // The promote stop waits for the same quiet wave a drain does: its stop is
  // the operator's hand-back, not a reason to abandon an infra retry.
  const promote = promoteTasks(snapshot);
  if (promote.length > 0 && state.infra.size === 0)
    return await promoteResult(state, snapshot, promote, turnsUsed);
  if (draining || state.drain !== undefined) {
    if (state.infra.size > 0) return infraStopResult(state, turnsUsed);
    return drainedResult(state, turnsUsed);
  }
  // An open CI/CD concern is the goal's: record the goal drain before the
  // recovery stages run, so no stage or epic consult starts work behind it.
  const concern = snapshot.cicdConcern;
  if (
    concern !== undefined &&
    concern.blocking !== false &&
    parallelArchitectFlows(state.runtime)
  ) {
    state.drain ??= makeCause(
      "boundary",
      `open CI/CD concern (${concern.kind}): ${concern.summary}`,
    );
  }
  const recovered = await runRecoveryStages(state, snapshot);
  if (recovered !== undefined) return recovered;
  const end = await refreshedBoundaryView(state);
  const gatingCicd = hasGatingCicd(
    snapshot.cicdConcern,
    end.hold.gates,
    end.records,
  );
  if (!gatingCicd && state.drain === undefined && spawnEpicConsults(state))
    return "continue";
  const turns = await freshTurns(state);
  // The wave is over and its recovery ran: a remaining fault names the stop.
  if (state.infra.size > 0) return infraStopResult(state, turns);
  return waveBoundaryResult(state, end, gatingCicd, turns);
}
