/**
 * A drained epic's consult at wave end, beside dispatch. It is spawned as a
 * running entry under the integration lock, so other epics' task turns keep
 * dispatching while a landing merge waits for it and its plan and task
 * snapshots never race a merge. A failure is recorded and the epic stays
 * drained; the wave continues.
 */
import { epicTurnKind, ownedPlanText } from "./boundary-context.js";
import { runEpicConsult, writeEpicPack } from "./boundary-consult.js";
import { makeCause } from "./cause.js";
import { derive } from "./derive.js";
import type { DispatchState } from "./dispatch-types.js";
import { runBoundaryTurn } from "./integration-lock.js";
import { goalPlan } from "./plan-file.js";
import { scriptMeta } from "./record.js";

const EPIC_CONSULT_STEP = "subarchitect-parallel";

async function consultInLock(state: DispatchState, epic: string) {
  const { runtime, iteration } = state;
  const tasks = await runtime.store.listTasks();
  const records = await runtime.store.listRecords();
  const snapshot = derive(tasks, records, runtime.configs.process.flows);
  const goalPlanFile = goalPlan(runtime.store.goalDir);
  const turn = epicTurnKind(records, epic, undefined);
  const packRel = await writeEpicPack(runtime, {
    iteration,
    epic,
    goalPlanFile,
    records,
    turn,
    pass: "parallel",
    tasks,
    state: snapshot,
    planText: await ownedPlanText(runtime),
  });
  return runEpicConsult(runtime, {
    iteration,
    epic,
    packRel,
    goalPlanFile,
    records,
    turn,
    pass: "parallel",
  });
}

async function recordFailure(
  state: DispatchState,
  epic: string,
  detail: string,
): Promise<void> {
  await state.runtime.store.appendRecord(
    scriptMeta(state.iteration, EPIC_CONSULT_STEP, { architect: epic }),
    { ok: false, cause: makeCause("error", detail) },
  );
}

/**
 * Spawns a consult for every drained epic that has none this iteration; a
 * second trigger for the same epic is dropped, a failed one included, so the
 * drained epic is not retried until the goal boundary. Each start spends one
 * unit of the launch's iteration bound; once it is spent no consult starts and
 * the epics stay drained. Returns whether any
 * consult started.
 */
export function spawnEpicConsults(state: DispatchState): boolean {
  let spawned = false;
  for (const epic of state.epicDrains.keys()) {
    if (state.epicConsultsInFlight.has(epic)) continue;
    if (state.opts.consultBound && !state.opts.consultBound.hasUnit()) break;
    state.epicConsultsInFlight.add(epic);
    state.opts.consultBound?.spend();
    const key = `epic-consult:${epic}`;
    const promise = runBoundaryTurn(
      state.runtime,
      { iteration: state.iteration, step: "subarchitect" },
      () => consultInLock(state, epic),
    )
      .then(async (res) => {
        if (res.failure) await recordFailure(state, epic, res.failure.cause);
      })
      .catch((err) =>
        recordFailure(
          state,
          epic,
          `subarchitect ${epic} consult crashed: ${err instanceof Error ? err.message : String(err)}`,
        ),
      )
      .finally(() => {
        state.running.delete(key);
      });
    state.running.set(key, { promise, agent: false });
    spawned = true;
  }
  return spawned;
}
