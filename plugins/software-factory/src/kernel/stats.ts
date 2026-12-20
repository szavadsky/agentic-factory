/** Per-goal stats derived from records; the command that prints them stays in the CLI. */

import path from "node:path";
import { derive } from "./derive.js";
import { DEFAULT_ROLE_BY_STEP, goalTotals, rolesByStep } from "./metrics.js";
import { loadPriceTable } from "./openrouter.js";
import type {
  GoalStats,
  GoalStatsInput,
  GoalStatsSource,
} from "./stats-types.js";

/** One row from derived state and priced records. */
function buildGoalStats(input: GoalStatsInput): GoalStats {
  const totals = goalTotals(
    input.records,
    input.roleByStep,
    input.prices,
    input.priceIds,
    input.effortLevels,
    input.tasks,
  );
  return {
    goal: input.goal,
    status: input.state.goal,
    iteration: input.state.iteration,
    turns: totals.turns,
    tokens: totals.tokens,
    cost: {
      harnessCostUsd: totals.usage.harnessCostUsd ?? null,
      listCostUsd: totals.usage.listCostUsd ?? null,
      unpricedTurns: totals.unpricedTurns,
    },
    waste: { turns: totals.waste.turns, counts: totals.waste.counts },
  };
}

/** Derives one goal's row from its task files and records; launches nothing. */
export async function collectGoalStats(
  source: GoalStatsSource,
): Promise<GoalStats> {
  const tasks = await source.store.listTasks();
  const records = await source.store.listRecords();
  const state = derive(tasks, records, source.flows, source.gateCatalog);
  const prices = source.prices ?? (await loadPriceTable(source.priceSource));
  return buildGoalStats({
    goal: path.basename(source.store.goalDir),
    state,
    records,
    tasks,
    roleByStep: { ...DEFAULT_ROLE_BY_STEP, ...rolesByStep(source.flows) },
    prices,
    priceIds: source.priceIds,
    effortLevels: source.effortLevels,
  });
}
