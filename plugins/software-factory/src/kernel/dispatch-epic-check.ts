/**
 * The epic scopes' status-only checker pass at wave end: one round per epic
 * with open work, or that epic's drain once a checker round since its last
 * consult routed it to the architect. A spent checker budget alone drains
 * nothing and forces no consult (item 40). It writes only `epicDrains`; the
 * goal checker, its findings and the goal drain stay the goal stage's.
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
  checksSinceConsultRouted,
  nextCheckerRound,
} from "./boundary-checker.js";
import {
  consultGate,
  openWork,
  PLAN_CHECK_STEP,
  runPlanCheck,
  type PlanCheckTurn,
} from "./plan-check.js";
import { epicPmScopes } from "./pm.js";
import type { Cause, State, StepRecord } from "./types.js";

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

/** The drain when an epic checker round since its last consult routed it to the architect. */
function epicRoutedCause(epic: string): Cause {
  return makeCause(
    "boundary",
    `epic ${epic} plan checker routed to the architect since its last consult; its consult is due`,
  );
}

/**
 * Runs the epic pass. Flag off or no plan reads nothing. An epic whose gate
 * says consult spends no turn: it drains only when a round since its last
 * consult routed it to the architect, never on a spent budget alone (item
 * 40). Otherwise it gets one status-only checker round, and an `architect`
 * verdict drains it. An exhausted checker outage returns its stop for the
 * wave to end on.
 */
export async function runEpicCheckStage(
  state: DispatchState,
): Promise<OutageStop | undefined> {
  if (!epicDrainsEnabled(state.runtime)) return;
  const runtime = state.runtime;
  if (!(await runtime.store.plans.exists())) return;
  const tasks = await runtime.store.listTasks();
  const records = await runtime.store.listRecords();
  const snapshot = derive(
    tasks,
    records,
    runtime.configs.process.flows,
    runtime,
  );
  const bound = runtime.limits.planCheckRounds;
  for (const epic of openCheckerEpics(state, snapshot)) {
    if (hasStopFile(runtime) || state.opts.signals?.shouldStop()) return;
    if (
      consultGate({ plan: true, records, bound, architect: epic }) !== "check"
    ) {
      if (checksSinceConsultRouted(records, epic))
        setEpicDrain(state, epic, epicRoutedCause(epic));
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
          round: nextCheckerRound(records, epic),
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
