/**
 * The saga passes around the top architect's turn: the bottom-up report pass
 * before it, the top-down direction pass after it for the subset the top chose,
 * and each epic's pack and consult. The first iteration is top-down only; the
 * goal's last iteration reports upward and takes no direction.
 */
import fs from "node:fs";
import { logger } from "../core/logger.js";
import { runSteeredHost } from "./boundary-architect.js";
import { runEpicConsult, writeEpicPack } from "./boundary-consult.js";
import type { ConsultFailure, EpicConsult } from "./boundary-types.js";
import {
  boundaryPassPlan,
  epicJobDone,
  epicPlan,
  epicTurnKind,
  ownedPlanText,
  parseRegister,
} from "./boundary-context.js";
import { writePack } from "./boundary-stage.js";
import { boundaryResult } from "./boundary-state.js";
import type { BoundaryResult, ConsultContext } from "./boundary-types.js";
import { answerEpicSteers } from "./boundary-tail.js";
import { derive } from "./derive.js";
import { hasStopFile } from "./launch-bounds.js";
import { type EpicRow, subarchitectRows } from "./register.js";
import { DEFAULT_HIERARCHY_DEPTH, type StepRecord } from "./types.js";

type ConsultStep = { result: BoundaryResult } | { consult: EpicConsult };

/** One epic's pack and consult; its failure belongs to the whole iteration. */
async function consultEpic(
  context: ConsultContext,
  epic: string,
  records: readonly StepRecord[],
  planText: string,
  pass: "report" | "direction",
): Promise<ConsultStep> {
  const { runtime } = context;
  const epicTurn = epicTurnKind(records, epic, context.opts.relaunch);
  const pack = await writeEpicPack(runtime, {
    iteration: context.iteration,
    epic,
    goalPlanFile: context.plan,
    records,
    turn: epicTurn,
    pass,
    tasks: context.tasks,
    state: context.state,
    planText,
    steers: context.forEpicArchitect.get(epic) ?? [],
    ...(context.opts.runConfigPath
      ? { runConfigPath: context.opts.runConfigPath }
      : {}),
  });
  const consult = await runEpicConsult(runtime, {
    iteration: context.iteration,
    epic,
    packRel: pack.rel,
    shownConcerns: pack.shownConcerns,
    goalPlanFile: context.plan,
    ...(context.digestPath ? { digestPath: context.digestPath } : {}),
    records,
    turn: epicTurn,
    pass,
  });
  if (consult.cancelled && hasStopFile(runtime))
    return {
      result: boundaryResult(context, "continue", { stoppedByFile: true }),
    };
  if (consult.failure)
    return { result: consultFailureResult(context, consult.failure) };
  await answerEpicSteers(context, epic, consult.consult?.outcome);
  return { consult: consult.consult! };
}

function consultFailureResult(
  context: ConsultContext,
  failure: ConsultFailure,
): BoundaryResult {
  return boundaryResult(context, "blocked", {
    cause: failure.cause,
    ...(failure.stop ? { stop: failure.stop } : {}),
    outcome: context.architect?.outcome,
  });
}

/** Reloads the facts a pass changed: its records, tasks and derived state. */
async function reloadConsultFacts(context: ConsultContext): Promise<void> {
  const { runtime } = context;
  context.records = await runtime.store.listRecords();
  context.tasks = await runtime.store.listTasks();
  context.state = derive(
    context.tasks,
    context.records,
    runtime.configs.process.flows,
    runtime,
  );
}

/**
 * The bottom-up report pass, before the top turn: every active epic that still
 * owes work reports upward, and the top pack is re-rendered so those briefs and
 * concerns reach the top architect. The first iteration has nothing to report,
 * so it runs the top-down direction pass only.
 */
export async function runReportPass(
  context: ConsultContext,
): Promise<BoundaryResult | undefined> {
  const { runtime } = context;
  const passPlan = boundaryPassPlan({
    plan: context.plan,
    depth: runtime.configs.process.hierarchy?.depth ?? DEFAULT_HIERARCHY_DEPTH,
    tasks: context.tasks,
    state: context.state,
    records: context.records,
  });
  // A steer names its epic's architect even when the epic's job is done: its
  // report is that architect's one chance to answer before the hold expires.
  const pending = new Set(context.forEpicArchitect.keys());
  const reportEpics = passPlan.checkerEpics.filter(
    (row) =>
      passPlan.reportEpics.some((chosen) => chosen.epic === row.epic) ||
      pending.has(row.epic),
  );
  if (reportEpics.length === 0) return undefined;
  const records = await runtime.store.listRecords();
  const planText = await ownedPlanText(runtime);
  const consults: EpicConsult[] = [];
  for (const row of reportEpics) {
    if (hasStopFile(runtime)) return undefined;
    const step = await consultEpic(
      context,
      row.epic,
      records,
      planText,
      "report",
    );
    if ("result" in step) return step.result;
    consults.push(step.consult);
  }
  context.consults = [...(context.consults ?? []), ...consults];
  await reloadConsultFacts(context);
  await writePack(context, { prepare: false });
  return undefined;
}

/** The direction subset the top named, or the finding for an inactive epic. */
function directionSubset(
  context: ConsultContext,
  active: EpicRow[],
): { epics: EpicRow[] } | { result: BoundaryResult } {
  const chosen = context.architect?.outcome?.epicConsults;
  const unknown =
    chosen?.filter((epic) => !active.some((row) => row.epic === epic)) ?? [];
  if (unknown.length > 0) {
    return {
      result: boundaryResult(context, "blocked", {
        cause: `architect named epic(s) outside the active register: ${unknown.join(", ")}`,
        outcome: context.architect?.outcome,
      }),
    };
  }
  return {
    epics:
      chosen === undefined
        ? active
        : active.filter((row) => chosen.includes(row.epic)),
  };
}

/** The blocked result when a chosen epic's plan never appeared. */
function missingEpicPlanResult(
  context: ConsultContext,
  selected: readonly EpicRow[],
): BoundaryResult | undefined {
  const missing = selected.find(
    (row) =>
      !fs.existsSync(epicPlan(context.runtime.store.goalDir, row.epic).path),
  );
  if (!missing) return undefined;
  const epic = epicPlan(context.runtime.store.goalDir, missing.epic);
  return boundaryResult(context, "blocked", {
    cause: `epic "${missing.epic}" plan "${epic.rel}" does not exist after its consult; the subarchitect creates it`,
    outcome: context.architect?.outcome,
  });
}

/**
 * Every live child delivered a consult, so each plan it changed is reviewed
 * even when the top did not name it; the chosen subset only adds a written
 * turn for an epic whose child did not deliver.
 */
async function consultDirectionRows(
  context: ConsultContext,
  selected: readonly EpicRow[],
  records: readonly StepRecord[],
  planText: string,
): Promise<{ consults: EpicConsult[] } | { result: BoundaryResult }> {
  const consults: EpicConsult[] = [...(context.consults ?? [])];
  const deliveredEpics = new Set<string>();
  for (const delivered of context.steeredDone?.values() ?? []) {
    if (deliveredEpics.has(delivered.epic)) continue;
    await answerEpicSteers(context, delivered.epic, delivered.outcome);
    consults.push(delivered);
    deliveredEpics.add(delivered.epic);
  }
  for (const row of selected) {
    if (hasStopFile(context.runtime)) break;
    // A steered child already ran this epic's consult in the host turn;
    // its record is on disk and its plan edit is the consult's.
    if (context.steeredDone?.has(row.epic)) continue;
    if (
      epicJobDone(context.state, row.epic) &&
      (context.forEpicArchitect.get(row.epic)?.length ?? 0) === 0
    )
      continue;
    const step = await consultEpic(
      context,
      row.epic,
      records,
      planText,
      "direction",
    );
    if ("result" in step) return { result: step.result };
    consults.push(step.consult);
  }
  return { consults };
}

/**
 * Depth 2: the top-down direction pass after the top turn. The top architect
 * names the epics it wants consulted (`epicConsults`); absent keeps every
 * active epic. A live child's delivery is a consult whether or not it was
 * named; a named epic whose child did not deliver gets a written turn. A named
 * epic outside the active register is a finding, never a silent skip.
 */
export async function runConsults(
  context: ConsultContext,
): Promise<BoundaryResult | undefined> {
  const { runtime } = context;
  const depth =
    runtime.configs.process.hierarchy?.depth ?? DEFAULT_HIERARCHY_DEPTH;
  const register = parseRegister(
    context.plan,
    depth,
    context.tasks,
    context.state,
  );
  if (register.findings.length > 0) {
    return boundaryResult(context, "blocked", {
      cause: `architect register: ${register.findings.join("; ")}`,
      outcome: context.architect?.outcome,
    });
  }
  for (const warning of register.warnings) {
    logger.warn(`[factory] architect register: ${warning}`);
  }
  const rows = subarchitectRows(register.epics);
  const subset = directionSubset(context, rows);
  if ("result" in subset) return subset.result;
  // An epic with a pending steer is consulted even when the top left it out:
  // the steer's owner answers it, not the top architect.
  const pending = rows.filter(
    (row) => (context.forEpicArchitect.get(row.epic)?.length ?? 0) > 0,
  );
  const chosen = new Set([...subset.epics, ...pending].map((r) => r.epic));
  const selected = rows.filter((row) => chosen.has(row.epic));
  const activeSelected = selected.filter(
    (row) =>
      !epicJobDone(context.state, row.epic) ||
      (context.forEpicArchitect.get(row.epic)?.length ?? 0) > 0,
  );
  if (activeSelected.length > 0) {
    const hosted = await runSteeredHost(
      context,
      activeSelected.map((row) => row.epic),
    );
    if (hosted) return hosted;
  }
  const records = await runtime.store.listRecords();
  const planText = await ownedPlanText(runtime);
  const consulted = await consultDirectionRows(
    context,
    selected,
    records,
    planText,
  );
  if ("result" in consulted) return consulted.result;
  const missing = missingEpicPlanResult(context, selected);
  if (missing) return missing;
  context.consults = consulted.consults;
  return undefined;
}
