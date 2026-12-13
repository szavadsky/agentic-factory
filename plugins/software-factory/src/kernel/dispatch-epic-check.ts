/**
 * The epic scopes' status-only checker pass at wave end: one round per epic
 * with open work, or that epic's drain once its own checker budget is spent.
 * It writes only `epicDrains`; the goal checker, its findings and the goal
 * drain stay the goal stage's.
 */

import fs from "node:fs";

import { makeCause } from "./cause.js";
import { epicContextPackRelPath } from "./context-pack.js";
import { derive } from "./derive.js";
import { epicDrainsEnabled, setEpicDrain } from "./dispatch-state.js";
import type { DispatchState } from "./dispatch-types.js";
import { runBoundaryTurn } from "./integration-lock.js";
import { hasStopFile } from "./launch-bounds.js";
import type { OutageStop } from "./outage-retry.js";
import {
  consultGate,
  openWork,
  PLAN_CHECK_STEP,
  runPlanCheck,
  type PlanCheckTurn,
} from "./plan-check.js";
import { epicPmScopes } from "./pm.js";
import type { Cause, State, StepRecord } from "./types.js";

/** The next checker round number for one epic in this iteration. */
function epicRound(
  records: readonly StepRecord[],
  iteration: number,
  epic: string,
): number {
  return (
    records.filter(
      (record) =>
        record.iteration === iteration &&
        record.actor === "agent" &&
        record.step === PLAN_CHECK_STEP &&
        record.architect === epic &&
        record.endedAt,
    ).length + 1
  );
}

/** The epics a PM owns and whose tasks still have open work, in register order. */
function openCheckerEpics(state: DispatchState, snapshot: State): string[] {
  const open = new Set(
    openWork(snapshot).flatMap((slug) => {
      const epic = snapshot.tasks[slug]?.epic;
      return epic === undefined ? [] : [epic];
    }),
  );
  return epicPmScopes(state.runtime).flatMap((scope) =>
    scope.kind === "epic" && open.has(scope.epic) ? [scope.epic] : [],
  );
}

/** The drain one epic checker round leaves: the verdict and the findings behind it. */
function epicCheckCause(epic: string, turn: PlanCheckTurn): Cause {
  const findings = turn.evidence.map(
    (entry) => `${entry.item} (${entry.status}): ${entry.evidence}`,
  );
  const verdict = `epic ${epic} plan checker: ${turn.verdict}`;
  return makeCause(
    "boundary",
    findings.length > 0 ? `${verdict}; ${findings.join("; ")}` : verdict,
  );
}

/** The drain when an epic's checker budget is spent before its consult. */
function epicConsultDueCause(epic: string, bound: number): Cause {
  return makeCause(
    "boundary",
    `epic ${epic} plan checker: ${bound} planCheckRounds spent; its consult is due`,
  );
}

/**
 * Runs the epic pass. Flag off or no plan reads nothing. An epic whose gate
 * says consult drains without spending a turn; otherwise it gets one
 * status-only checker round, and an `architect` verdict drains it. An
 * exhausted checker outage returns its stop for the wave to end on.
 */
export async function runEpicCheckStage(
  state: DispatchState,
): Promise<OutageStop | undefined> {
  if (!epicDrainsEnabled(state.runtime)) return;
  const runtime = state.runtime;
  if (!(await runtime.store.plans.exists())) return;
  const tasks = await runtime.store.listTasks();
  const records = await runtime.store.listRecords();
  const snapshot = derive(tasks, records, runtime.configs.process.flows);
  const bound = runtime.limits.planCheckRounds;
  for (const epic of openCheckerEpics(state, snapshot)) {
    if (hasStopFile(runtime) || state.opts.signals?.shouldStop()) return;
    if (
      consultGate({ plan: true, records, bound, architect: epic }) !== "check"
    ) {
      setEpicDrain(state, epic, epicConsultDueCause(epic, bound));
      continue;
    }
    const turn = await runBoundaryTurn(
      runtime,
      { iteration: state.iteration, step: PLAN_CHECK_STEP },
      () => {
        const epicPack = runtime.store.pathOf({
          area: "goal",
          rel: epicContextPackRelPath(state.iteration, epic),
        });
        return runPlanCheck(runtime, {
          iteration: state.iteration,
          round: epicRound(records, state.iteration, epic),
          state: snapshot,
          epic,
          // Mid-iteration names the latest written epic pack; an epic no
          // consult wrote a pack for gets none.
          packPath: fs.existsSync(epicPack) ? epicPack : undefined,
        });
      },
    );
    if (turn.infra) return turn.infra;
    // A crashed checker only adds progress; it never drains the epic itself.
    if (turn.verdict === "architect" && turn.infra === undefined)
      setEpicDrain(state, epic, epicCheckCause(epic, turn));
  }
  return undefined;
}
