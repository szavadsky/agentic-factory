/** `factory records`: read-only queries over a goal's append-only step records. */

import fs from "node:fs";
import {
  loadConfigs,
  resolveGoalPaths,
  resolveLaunchTarget,
} from "../../kernel/config.js";
import {
  DEFAULT_ROLE_BY_STEP,
  roleOf,
  rolesByStep,
} from "../../kernel/metrics.js";
import { createArtifactStore } from "../../kernel/store-backend.js";
import type { StepRecord } from "../../kernel/types.js";
import { storedCauseKindSchema } from "../../kernel/types/state.js";
import type { RecordQuery } from "./types.js";

function causeFilter(value: string): string {
  const parsed = storedCauseKindSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new Error(
    `--cause "${value}" is not a cause kind; expected one of: ${storedCauseKindSchema.options.join(", ")}`,
  );
}

/** Reads the goal's records and keeps those every given filter matches. */
export async function queryRecords(
  repo: string,
  goal: string,
  query: RecordQuery = {},
  opts: { runConfig?: string } = {},
): Promise<StepRecord[]> {
  const cause =
    query.cause === undefined ? undefined : causeFilter(query.cause);
  const target = resolveLaunchTarget(repo);
  const configs = loadConfigs(target, { runConfigPath: opts.runConfig });
  const paths = resolveGoalPaths(configs, target, goal);
  if (!fs.existsSync(paths.goalDir))
    throw new Error(`goal "${goal}" has no directory at ${paths.goalDir}`);
  const store = createArtifactStore(paths, configs.process.taskTypes);
  const roleByStep = {
    ...DEFAULT_ROLE_BY_STEP,
    ...rolesByStep(configs.process.flows),
  };
  // listRecords keeps append order, including a record whose turn is unfinished.
  return (await store.listRecords()).filter(
    (record) =>
      (query.step === undefined || record.step === query.step) &&
      (query.role === undefined || roleOf(record, roleByStep) === query.role) &&
      (cause === undefined || record.cause?.kind === cause) &&
      (query.iteration === undefined || record.iteration === query.iteration),
  );
}
