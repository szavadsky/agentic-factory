/**
 * A drained epic's consult at wave end, beside dispatch. It is spawned as a
 * running entry under the integration lock, so other epics' task turns keep
 * dispatching while a landing merge waits for it and its plan and task
 * snapshots never race a merge. A settled consult runs its epic's PM derive in
 * the same lock and, when both finish, answers the snapshot steers its consult
 * answered, holds the urgent ones it left unanswered for the boundary, and
 * lifts the epic's drain; a failure of either is recorded, the PM's under its
 * own step, and the epic stays drained, so the wave continues.
 */
import { errorMessage } from "../core/text.js";
import { runEpicConsult, writeEpicPack } from "./boundary-consult.js";
import { epicTurnKind, ownedPlanText, rungTrace } from "./boundary-context.js";
import { infraCause, makeCause } from "./cause.js";
import { derive } from "./derive.js";
import { liftEpicDrain } from "./dispatch-state.js";
import type { DispatchState } from "./dispatch-types.js";
import { runBoundaryTurn } from "./integration-lock.js";
import { hasStopFile } from "./launch-bounds.js";
import { answerFromStoredRoute, scanInbox, steerResponses } from "./mailbox.js";
import { goalPlan } from "./plan-file.js";
import { runScopedPmFlow, steerEpicOf } from "./pm.js";
import { scriptMeta } from "./record.js";

const EPIC_CONSULT_STEP = "subarchitect-parallel";
/** The epic's scoped PM failure record, apart from its consult's. */
const EPIC_PM_STEP = "subarchitect-parallel-pm";

/** The step a failed consult-in-lock is recorded under, beside its cause. */
type EpicFailureStep = typeof EPIC_CONSULT_STEP | typeof EPIC_PM_STEP;

/** The cause text for a throw that escaped the epic's parallel flow. */
function crashCause(epic: string, err: unknown): string {
  return `parallel flow for epic ${epic} crashed: ${errorMessage(err)}`;
}

/**
 * The epic's PM derive after its consult: the consult's outcome is the input,
 * read back through the records and the plan it wrote. The scope is the single
 * epic, so no goal PM runs and no goal task or plan is written mid-dispatch.
 */
async function deriveEpicTasks(
  state: DispatchState,
  epic: string,
): Promise<string | undefined> {
  const { runtime, iteration } = state;
  if (hasStopFile(runtime)) return undefined;
  const tasks = await runtime.store.listTasks();
  const records = await runtime.store.listRecords();
  const run = await runScopedPmFlow(
    runtime,
    {
      iteration,
      state: derive(tasks, records, runtime.configs.process.flows, runtime),
      cwd: runtime.paths.goalCheckout,
    },
    [{ kind: "epic", epic }],
  );
  return pmFailure(epic, run);
}

/** Why a scoped PM run did not finish the epic's iteration; `done` is finished. */
function pmFailure(
  epic: string,
  run: Awaited<ReturnType<typeof runScopedPmFlow>>,
): string | undefined {
  switch (run.status) {
    case "done":
      return undefined;
    case "architect":
      return `epic ${epic} PM routed findings to the architect: ${run.findings.join("; ")}`;
    case "asked":
      return `epic ${epic} PM escalated and asked: ${run.outcome.summary}`;
    case "infra":
      return `epic ${epic} PM stopped on infrastructure: ${infraCause(run.stop)}`;
    case "step-infra":
      return `epic ${epic} PM step "${run.step}" stopped on infrastructure: ${infraCause(run.stop)}`;
    case "exhausted":
      return `epic ${epic} PM ladder exhausted: ${rungTrace(run.rungs)}`;
  }
}

async function consultInLock(
  state: DispatchState,
  epic: string,
): Promise<{ failure?: { cause: string }; step: EpicFailureStep }> {
  if (state.epicFlights === undefined) state.epicFlights = new Map();
  state.epicFlights.set(epic, await state.runtime.store.tasks.texts());
  const { runtime, iteration } = state;
  const tasks = await runtime.store.listTasks();
  const records = await runtime.store.listRecords();
  const snapshot = derive(
    tasks,
    records,
    runtime.configs.process.flows,
    runtime,
  );
  // The pack gets this consult's steer snapshot: only steers the inbox holds
  // at pack time and `steerEpicOf` attributes to this epic, as the direction
  // pass scopes its epic's.
  const inbox = await scanInbox(runtime.store);
  const epicOf = steerEpicOf(runtime, inbox);
  const steers = inbox.filter((steer) => epicOf.get(steer.id) === epic);
  const goalPlanFile = goalPlan(runtime.store.goalDir);
  const turn = epicTurnKind(records, epic, undefined);
  const pack = await writeEpicPack(runtime, {
    iteration,
    epic,
    goalPlanFile,
    records,
    turn,
    pass: "parallel",
    tasks,
    state: snapshot,
    planText: await ownedPlanText(runtime),
    steers,
  });
  const result = await runEpicConsult(runtime, {
    iteration,
    epic,
    packRel: pack.rel,
    shownConcerns: pack.shownConcerns,
    goalPlanFile,
    records,
    turn,
    pass: "parallel",
  });
  if (!result.consult) {
    return {
      ...(result.failure ? { failure: { cause: result.failure.cause } } : {}),
      step: EPIC_CONSULT_STEP,
    };
  }
  let failure: string | undefined;
  try {
    failure = await deriveEpicTasks(state, epic);
  } catch (err) {
    return { failure: { cause: crashCause(epic, err) }, step: EPIC_PM_STEP };
  }
  if (failure !== undefined) {
    return { failure: { cause: failure }, step: EPIC_PM_STEP };
  }
  // Answer the snapshot's steers the consult answered and hold the urgent
  // ones it left before the drain leaves: the answered steer exits the inbox,
  // and a held one stays for the boundary but no longer re-drains the epic or
  // takes a PM steer turn. A non-urgent miss is no drain cause and waits too.
  const responses = result.consult.outcome
    ? steerResponses(
        result.consult.outcome,
        steers.map((steer) => steer.id),
      )
    : new Map<string, string>();
  for (const steer of steers) {
    const answer = responses.get(steer.id);
    if (answer !== undefined) {
      await answerFromStoredRoute(runtime.store, steer, answer);
      state.boundarySteers.delete(steer.id);
      continue;
    }
    if (steer.urgent) state.boundarySteers.add(steer.id);
  }
  liftEpicDrain(state, epic);
  return { step: EPIC_CONSULT_STEP };
}

async function recordFailure(
  state: DispatchState,
  epic: string,
  step: EpicFailureStep,
  detail: string,
): Promise<void> {
  await state.runtime.store.appendRecord(
    scriptMeta(state.iteration, step, { architect: epic }),
    { ok: false, cause: makeCause("error", detail) },
  );
}

/**
 * Spawns a consult for every drained epic that has none this iteration, in
 * name order; a second trigger for the same epic is dropped, a failed one
 * included, so the drained epic is not retried until the goal boundary. A
 * consult and PM that both finish answer the snapshot's answered steers, hold
 * the urgent ones the consult left, and lift the drain in the same lock, so the
 * epic's new tasks dispatch in this wave, a held steer neither re-drains nor
 * takes a PM turn, and a later drain consults again. Each start spends one unit
 * of that epic's per-iteration bound (`limits.epicConsults`), the top-iteration
 * bound untouched; an epic at its bound is skipped and later epics still spawn.
 * Returns whether any consult started.
 */
export function spawnEpicConsults(state: DispatchState): boolean {
  let spawned = false;
  for (const epic of [...state.epicDrains.keys()].sort()) {
    if (state.epicConsultsInFlight.has(epic)) continue;
    if (!state.opts.consultBound.hasUnit(epic)) continue;
    state.epicConsultsInFlight.add(epic);
    state.opts.consultBound.spend(epic);
    const key = `epic-consult:${epic}`;
    const promise = runBoundaryTurn(
      state.runtime,
      { iteration: state.iteration, step: "subarchitect" },
      () => consultInLock(state, epic),
    )
      .then(async (res) => {
        if (res.failure) {
          await recordFailure(state, epic, res.step, res.failure.cause);
        }
      })
      .catch((err) =>
        recordFailure(state, epic, EPIC_CONSULT_STEP, crashCause(epic, err)),
      )
      .finally(() => {
        state.epicFlights?.delete(epic);
        state.running.delete(key);
      });
    state.running.set(key, { promise, agent: false });
    spawned = true;
  }
  return spawned;
}
