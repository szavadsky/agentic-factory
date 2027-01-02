/** `factory since`: what happened in a goal after a record or an instant. */

import fs from "node:fs";
import {
  loadConfigs,
  resolveGoalPaths,
  resolveLaunchTarget,
} from "../../kernel/config.js";
import { derive } from "../../kernel/derive.js";
import { devCicdGateCatalog } from "../../kernel/dev-cicd-gates.js";
import { rolesByStep } from "../../kernel/metrics.js";
import { parseSinceBound } from "../../kernel/record-window.js";
import { collectSince } from "../../kernel/since.js";
import { createArtifactStore } from "../../kernel/store-backend.js";
import type { SinceOptions, SinceResult } from "./types.js";

/** Derives the since report from task files and records; never launches anything. The load is lenient: operator configs may carry retired keys the current schema no longer knows. */
export async function sinceGoal(
  repo: string,
  goal: string,
  opts: SinceOptions = {},
): Promise<SinceResult> {
  if (!opts.since) throw new Error("since requires --since <seq|timestamp>");
  const bound = parseSinceBound(opts.since);
  const target = resolveLaunchTarget(repo);
  const configs = loadConfigs(target, {
    runConfigPath: opts.runConfig,
    lenient: true,
  });
  const paths = resolveGoalPaths(configs, target, goal);
  if (!fs.existsSync(paths.goalDir))
    throw new Error(`goal "${goal}" has no directory at ${paths.goalDir}`);
  const store = createArtifactStore(paths, configs.process.taskTypes);
  const tasks = await store.listTasks();
  const records = await store.listRecords();
  const report = collectSince({
    goal,
    since: opts.since,
    bound,
    tasks,
    records,
    roleByStep: rolesByStep(configs.process.flows),
    state: derive(
      tasks,
      records,
      configs.process.flows,
      devCicdGateCatalog({ store, configs }),
    ),
  });
  return { goal, report };
}
