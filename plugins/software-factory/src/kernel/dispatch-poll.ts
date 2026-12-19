/**
 * The inbox poll: the dispatch loop's single mailbox consumer, run between
 * dispatch decisions and never inside a turn. It claims one batch only once
 * the configured debounce has held, starts its one PM steer turn in the
 * background so admission continues, and reloads the holds that turn rewrites
 * when it settles.
 */
import { answerSettledSpikeSteers } from "./boundary-spike.js";
import { infraCause, makeCause } from "./cause.js";
import { unresolvedConcernIds } from "./concern-unresolved.js";
import { releaseResolvedConcernHolds } from "./concern-hold-release.js";
import { openConcernIds } from "./context-pack/misc.js";
import { gatingCicdConcerns } from "./dev-gating.js";
import { activeHolds } from "./dispatch-holds.js";
import {
  awaitPmTurn,
  pmTurnInFlight,
  startPmTurnWithBaseline,
} from "./dispatch-pm-turn.js";
import { drainsOf, settledTurns } from "./dispatch-state.js";
import type {
  DispatchResult,
  DispatchState,
  SleepFn,
  SteerPoll,
  SteerWatch,
  UrgentSteers,
} from "./dispatch-types.js";
import { urgentSteers } from "./dispatch-urgent.js";
import { runBoundaryTurn } from "./integration-lock.js";
import { hasStopFile } from "./launch-bounds.js";
import {
  answerFromStoredRoute,
  collectSteerRoutes,
  isBoundarySteer,
  readHolds,
  type Steer,
  scanInbox,
} from "./mailbox.js";
import { runSteerPm, steerScopeGroups } from "./pm.js";
import { syncSeparateHolds } from "./separate-hold.js";
import type {
  ArtifactStore,
  KernelRuntime,
  State,
  StepRecord,
  TaskFile,
} from "./types.js";

function urgentOf(urgent: UrgentSteers | undefined): Pick<SteerPoll, "urgent"> {
  return urgent ? { urgent } : {};
}

function claimSteers(state: DispatchState, steers: Steer[]): Steer[] {
  const claim = steers.filter((steer) => !state.seenSteers.has(steer.id));
  for (const steer of claim) {
    state.seenSteers.add(steer.id);
  }
  return claim;
}

/**
 * Re-reads the holds after a turn that may have written or amended them. They
 * validate against the task files now on disk, so a mark naming a task a turn
 * just created still decides.
 */
export async function reloadHolds(
  state: DispatchState,
  after: string,
): Promise<string | undefined> {
  try {
    const tasks = await state.runtime.store.listTasks();
    const records = await state.runtime.store.listRecords();
    await releaseResolvedConcernHolds(state.runtime, { records, tasks });
    await syncSeparateHolds(state.runtime, {
      iteration: state.iteration,
      tasks,
      records,
    });
    state.holds = (
      await readHolds(state.runtime.store, {
        knownSlugs: tasks.map((task) => task.slug),
      })
    ).holds;
    return undefined;
  } catch (err) {
    return `${after}: ${(err as Error).message}`;
  }
}

/**
 * Delivers a `task` steer's committed answer when a crash left its inbox file
 * behind after the route record landed: the record is the claim, so the poll
 * hands that steer no second PM turn. Returns the ids it answered.
 */
export async function answerStoredTaskSteers(
  store: ArtifactStore,
  records: readonly StepRecord[],
  steers: readonly Steer[],
): Promise<Set<string>> {
  const routes = collectSteerRoutes([...records]);
  const answered = new Set<string>();
  for (const steer of steers) {
    const route = routes.get(steer.id);
    if (route?.route !== "task" || !route.answer) continue;
    await answerFromStoredRoute(store, steer, route.answer);
    answered.add(steer.id);
  }
  return answered;
}

/**
 * Answers the steers whose committed route carries an answer now: a task
 * steer's stored answer and a spike steer whose linked tasks settled. Drops
 * them from the poll's batch; a hold left behind is re-read so the rest of the
 * loop does not keep a task it no longer blocks.
 */
async function answerRoutedSteers(
  state: DispatchState,
  snapshot: State,
  tasks: TaskFile[],
  records: readonly StepRecord[],
): Promise<{ steers: Steer[]; error?: string }> {
  const scanned = await scanInbox(state.runtime.store, { settleMs: 0 });
  const answered = await answerStoredTaskSteers(
    state.runtime.store,
    records,
    scanned,
  );
  const spikes = await answerSettledSpikeSteers(
    state.runtime,
    tasks,
    snapshot,
    [...records],
    scanned.filter((steer) => !answered.has(steer.id)),
  );
  for (const id of spikes) answered.add(id);
  if (answered.size === 0) return { steers: scanned };
  const error = await reloadHolds(
    state,
    `holds after answering ${[...answered].join(", ")}`,
  );
  return {
    steers: scanned.filter((steer) => !answered.has(steer.id)),
    ...(error ? { error } : {}),
  };
}

/**
 * One claim gets its one PM steer turn; the holds it wrote are re-read. An
 * injected steer joins the run's seen set the moment the live turn takes it,
 * so no later pass or watch tick claims it again. An infra stop ends the
 * iteration: the next launch continues the committed routes.
 */
async function runSteerBatch(
  state: DispatchState,
  snapshot: State,
  tasks: TaskFile[],
  claim: Steer[],
): Promise<string | undefined> {
  let infraStop: string | undefined;
  await runBoundaryTurn(
    state.runtime,
    { iteration: state.iteration, step: "pm" },
    async () => {
      for (const group of steerScopeGroups(state.runtime, claim)) {
        const run = await runSteerPm(state.runtime, {
          iteration: state.iteration,
          state: snapshot,
          tasks,
          steers: group.steers,
          scope: group.scope,
          cwd: state.runtime.paths.goalCheckout,
          liveSteers: state.liveSteers,
          onClaim: (steer) => state.seenSteers.add(steer.id),
        });
        if (run.status !== "infra") continue;
        infraStop = `steer PM stopped on infrastructure: ${infraCause(run.stop)}`;
        break;
      }
      return undefined;
    },
  );
  if (infraStop !== undefined) return infraStop;
  return reloadHolds(
    state,
    `steer holds after ${claim.map((steer) => steer.id).join(", ")}`,
  );
}

/**
 * Polls the inbox between dispatch decisions, never inside a turn. The batch
 * gets exactly one PM turn; its record lands before the caller reads records,
 * so its dollars count against the iteration brake. `watch` owns the timer
 * that interrupts a long wait: this pass consumes its wake, so one
 * announcement never makes the loop pass twice.
 */
export async function pollSteers(
  state: DispatchState,
  snapshot: State,
  tasks: TaskFile[],
  records: readonly StepRecord[],
  watch: SteerWatch,
): Promise<SteerPoll> {
  const watchError = watch.take();
  // Without an inbox read the batch is unknown, and the loop must not go on
  // as if the mailbox were empty: the watch failure ends the iteration.
  if (watchError) {
    return {
      hold: activeHolds(state.holds, new Set(), new Set()),
      error: watchError,
    };
  }
  // A tester concern, a task added mid-hold or a resolution changes which
  // tasks the separate holds cover; the pass reads them before it admits work.
  // Mid-flight, though, a turn's tentative dispositions must not expire the
  // committed holds it has not settled yet, so the pass leaves them alone.
  if (!pmTurnInFlight(state)) {
    const released = await releaseResolvedConcernHolds(state.runtime, {
      tasks,
      records: [...records],
    });
    if (
      (await syncSeparateHolds(state.runtime, {
        iteration: state.iteration,
        tasks,
        records: [...records],
      })) ||
      released
    ) {
      const holdError = await reloadHolds(state, "separate holds");
      if (holdError) {
        return {
          hold: activeHolds(state.holds, new Set(), new Set()),
          error: holdError,
        };
      }
    }
  }
  // A steer whose route is committed stays in the inbox until its consumer
  // answers it; this poll answers the ones whose answer exists now instead of
  // claiming them again.
  const { steers, error: answerError } = await answerRoutedSteers(
    state,
    snapshot,
    tasks,
    records,
  );
  if (answerError) {
    return {
      hold: activeHolds(state.holds, new Set(), new Set()),
      error: answerError,
    };
  }
  const pending = new Set(steers.map((steer) => steer.id));
  const openConcerns = openConcernIds(records, tasks);
  const gateConcerns = unresolvedConcernIds(records, tasks, state.holds);
  const cicdGates = gatingCicdConcerns(records);
  const hold = activeHolds(
    state.holds,
    pending,
    openConcerns,
    gateConcerns,
    cicdGates,
  );
  const urgent = urgentSteers(state.runtime, steers, state.boundarySteers);
  if (state.cancelled || hasStopFile(state.runtime)) {
    return { hold, ...urgentOf(urgent) };
  }
  // Urgency is the owner exception: no PM turn, no claim. The steer stays
  // pending for the consult the next iteration opens, and the caller drains.
  if (urgent !== undefined) {
    return { hold, ...urgentOf(urgent) };
  }
  // The PM routes nothing before a plan exists, so a steer dropped that early
  // waits for the plan instead of being claimed into an architect hand-off.
  if (!(await state.runtime.store.plans.exists())) {
    return { hold };
  }
  // A steer with a committed route was claimed already: the record is its
  // claim token, so a later pass never runs a second PM turn for it. Boundary
  // steers stay unprocessed in the inbox until the next consult, and a steer
  // a consult held stays for that consult boundary too.
  const routed = collectSteerRoutes([...records]);
  const candidates = steers.filter(
    (steer) =>
      !routed.has(steer.id) &&
      !isBoundarySteer(steer) &&
      !state.boundarySteers.has(steer.id),
  );
  // The batch claims only once its debounce has held; the watch clocks
  // decide, and a routed or boundary steer never holds it open.
  const batch = watch.batch(candidates);
  if (batch.pending === 0) return { hold };
  if (batch.waitMs > 0) return { hold, heldMs: batch.waitMs };
  // One boundary PM turn at a time: a tracked concern or steer turn keeps
  // the route slot until it settles and reloads holds.
  if (state.pmTurn !== undefined) return { hold };
  const claim = claimSteers(state, candidates);
  if (claim.length === 0) return { hold };
  await startPmTurnWithBaseline(state, "steer", () =>
    runSteerBatch(state, snapshot, tasks, claim),
  );
  // An urgent steer that arrived as the turn started must drain before the
  // wave admits new work.
  const after = await scanInbox(state.runtime.store, { settleMs: 0 });
  const afterPending = new Set(after.map((steer) => steer.id));
  return {
    hold: activeHolds(
      state.holds,
      afterPending,
      openConcerns,
      gateConcerns,
      cicdGates,
    ),
    ...urgentOf(urgentSteers(state.runtime, after, state.boundarySteers)),
  };
}

/** A failed poll ends the iteration: settle running turns, then report infra. */
export async function pollErrorResult(
  state: DispatchState,
  error: string,
): Promise<DispatchResult> {
  await awaitPmTurn(state);
  await Promise.allSettled([...state.running.values()].map((r) => r.promise));
  const drained = drainsOf(state);
  return {
    reason: "infra",
    cause: makeCause("error", error),
    turns: settledTurns(
      await state.runtime.store.listRecords(),
      state.iteration,
    ),
    taskTurnsStarted: state.taskTurnsStarted,
    allReadyHeld: false,
    ...(drained.length > 0 ? { drainedEpics: drained } : {}),
  };
}

/** Waits out a debounced batch; the watch's own wake ends it early. Aborts the sleep on either outcome so a woken wait leaves no timer armed. */
export async function waitForBatch(
  ms: number,
  watch: SteerWatch,
  sleep: SleepFn,
): Promise<void> {
  const loser = new AbortController();
  try {
    await Promise.race([sleep(ms, { signal: loser.signal }), watch.wake()]);
  } finally {
    loser.abort();
  }
}

/** Waits out a held debounce window (steer or concern), capped at two windows from when the wait began. */
export async function awaitHeldWindow(
  state: DispatchState,
  heldMs: number | undefined,
  heldSince: { value: number | undefined },
  debounceMs: number,
  watch: SteerWatch,
): Promise<boolean> {
  if (heldMs === undefined) {
    heldSince.value = undefined;
    return false;
  }
  heldSince.value ??= state.now();
  const left = 2 * debounceMs - (state.now() - heldSince.value);
  if (left > 0 && !state.cancelled && !state.opts.signals?.shouldStop()) {
    await waitForBatch(Math.min(heldMs, left), watch, state.sleep);
    return true;
  }
  return false;
}
