/** Plan-check deliverable validation: follow-up slugs in the plans, concern ids in the brief, in the goal records layout and outside it. */

import fs from "node:fs";
import path from "node:path";
import { briefConcernIds } from "../../kernel/plan-check-concerns.js";
import { derive } from "../../kernel/derive.js";
import { checkHolds, validatePlanCheck } from "../../kernel/plan-check.js";
import { existingPlans, registeredPlans } from "../../kernel/plan-file.js";
import {
  createFolderStore,
  outcomeRecordDir,
  recordDirName,
  recordsGoalDir,
} from "../../kernel/store.js";
import type { Outcome, ProcessConfig } from "../../kernel/types.js";

/**
 * The records and goal directories an outcome in a record directory belongs to.
 * Outside a record directory (or when the records tree maps to no goal) returns
 * undefined.
 */
export async function recordLocation(
  abs: string,
): Promise<{ recordsDir: string; goalDir: string } | undefined> {
  const recordDir = outcomeRecordDir(abs);
  if (!recordDir) return undefined;
  const recordsDir = path.dirname(recordDir);
  const goalDir = await recordsGoalDir(recordsDir);
  if (!goalDir) return undefined;
  return { recordsDir, goalDir };
}

/**
 * The plans a record outcome was delivered against. Records live under
 * `<goal>/records/<record>/outcome.yaml` (older layout) or
 * `<recordsRoot>/<goal>/<record>/outcome/<step>.yaml`; the goal plan's register names
 * every active plan. A file outside a record has no plan to check against.
 */
function recordPlans(goalDir: string): string[] {
  return existingPlans(registeredPlans(goalDir)).map((plan) =>
    fs.readFileSync(plan.path, "utf8"),
  );
}

/**
 * The goal's tasks and records beside an outcome, and the outcome's own
 * record: it is the proposal, not a resolution of the concerns it names.
 */
export async function recordGoalTree(
  abs: string,
  location: { recordsDir: string; goalDir: string },
  process: ProcessConfig,
) {
  const store = createFolderStore(
    location.goalDir,
    undefined,
    process.taskTypes ?? {},
    undefined,
    location.recordsDir,
  );
  const [records, tasks] = await Promise.all([
    store.listRecords(),
    store.listTasks(),
  ]);
  const current = path.basename(outcomeRecordDir(abs) ?? path.dirname(abs));
  const own = records.find(
    (record) => recordDirName(record.seq, record) === current,
  );
  return {
    store,
    own,
    records: records.filter(
      (record) => recordDirName(record.seq, record) !== current,
    ),
    tasks,
  };
}

/** The plan-check delivery's findings; an outcome outside a goal has no plan to check. */
export async function planCheckFindings(
  abs: string,
  outcome: Outcome,
  process: ProcessConfig,
): Promise<string[]> {
  const location = await recordLocation(abs);
  if (!location) return [];
  const plans = recordPlans(location.goalDir);
  if (plans.length === 0) return [];
  const { store, own, records, tasks } = await recordGoalTree(
    abs,
    location,
    process,
  );
  const state = derive(tasks, records, process.flows);
  const epic =
    own?.architect && own.architect !== "main" ? own.architect : undefined;
  const cites = (outcome.planCheck?.followUps ?? []).some(
    (followUp) => (followUp.concerns ?? []).length > 0,
  );
  const known =
    (outcome.planCheck?.concerns?.length ?? 0) > 0 || cites
      ? briefConcernIds(records, tasks, await checkHolds(store), epic, state)
      : undefined;
  const taken = new Set(
    Object.keys(state.tasks).concat(tasks.map((task) => task.slug)),
  );
  const reviewSlugs = own?.followUpReviewSlugs?.length
    ? new Set(own.followUpReviewSlugs)
    : undefined;
  return validatePlanCheck(plans, outcome, known, taken, reviewSlugs);
}
