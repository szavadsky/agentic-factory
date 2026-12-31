#!/usr/bin/env bun
/**
 * Temporary replay oracle CLI for the task-leg cutover.
 * Replays recorded histories (from `factory records`, a goal, or a synthetic
 * fixture) through today's reducer and verifies restart equivalence after
 * every record.
 */

import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import yaml from "yaml";
import { queryRecords } from "../src/cli/commands/records.js";
import {
  loadConfigs,
  resolveGoalPaths,
  resolveLaunchTarget,
} from "../src/kernel/config.js";
import { DEFAULT_FLOWS } from "../src/kernel/derive-task.js";
import { createArtifactStore } from "../src/kernel/store-backend.js";
import type {
  FlowDefinition,
  StepRecord,
  TaskFile,
} from "../src/kernel/types.js";
import {
  parseRecordsOutput,
  parseReplayHistory,
  replayHistory,
  synthesizeTasksFromRecords,
} from "./replay-oracle-core.js";
import { formatReplayTrace } from "./replay-oracle-format.js";

const USAGE = `Usage:
  bun scripts/replay-oracle.ts --records <file|-> [--tasks <file>] [--flows <file>] [--slug <slug>] [--json]
  bun scripts/replay-oracle.ts --repo <path> --goal <name> [--run-config <path>] [--slug <slug>] [--json]
  bun scripts/replay-oracle.ts --fixture <file> [--slug <slug>] [--json]`;

function readJsonOrYaml(filePath: string, label: string): unknown {
  const text = fs.readFileSync(path.resolve(filePath), "utf8");
  const trimmed = text.trim();
  if (trimmed.length === 0) throw new Error(`${label} ${filePath} is empty`);
  return trimmed.startsWith("{") || trimmed.startsWith("[")
    ? JSON.parse(trimmed)
    : yaml.parse(trimmed);
}

function readRecordsSource(source: string): string {
  if (source === "-") return fs.readFileSync(0, "utf8");
  return fs.readFileSync(path.resolve(source), "utf8");
}

function loadTasksFile(filePath: string): TaskFile[] {
  const parsed = readJsonOrYaml(filePath, "tasks file");
  if (!Array.isArray(parsed)) {
    throw new Error(`tasks file ${filePath} must be an array`);
  }
  return parsed as TaskFile[];
}

function loadFlowsFile(filePath: string): Record<string, FlowDefinition> {
  const parsed = readJsonOrYaml(filePath, "flows file");
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`flows file ${filePath} must be an object`);
  }
  return parsed as Record<string, FlowDefinition>;
}

async function loadInputs(values: {
  records?: string;
  fixture?: string;
  repo?: string;
  goal?: string;
  "run-config"?: string;
  tasks?: string;
  flows?: string;
}): Promise<{
  tasks: TaskFile[];
  records: StepRecord[];
  flows: Record<string, FlowDefinition>;
}> {
  const modes = [
    values.records !== undefined,
    values.fixture !== undefined,
    values.goal !== undefined || values.repo !== undefined,
  ].filter(Boolean).length;
  if (modes === 0) {
    throw new Error("provide one of --records, --fixture, or --repo/--goal");
  }
  if (modes > 1) {
    throw new Error(
      "--records, --fixture, and --repo/--goal are mutually exclusive",
    );
  }

  if (values.fixture !== undefined) {
    const history = parseReplayHistory(
      fs.readFileSync(path.resolve(values.fixture), "utf8"),
      values.fixture,
    );
    return {
      tasks: values.tasks ? loadTasksFile(values.tasks) : history.tasks,
      records: history.records,
      flows: values.flows
        ? loadFlowsFile(values.flows)
        : (history.flows ?? DEFAULT_FLOWS),
    };
  }

  if (values.records !== undefined) {
    const records = parseRecordsOutput(readRecordsSource(values.records));
    return {
      tasks: values.tasks
        ? loadTasksFile(values.tasks)
        : synthesizeTasksFromRecords(records),
      records,
      flows: values.flows ? loadFlowsFile(values.flows) : DEFAULT_FLOWS,
    };
  }

  if (!values.repo || !values.goal) {
    throw new Error(
      "goal replay requires both --repo <path> and --goal <name>",
    );
  }
  const target = resolveLaunchTarget(values.repo);
  const configs = loadConfigs(target, { runConfigPath: values["run-config"] });
  const paths = resolveGoalPaths(configs, target, values.goal);
  const store = createArtifactStore(paths, configs.process.taskTypes);
  const [records, tasks] = await Promise.all([
    queryRecords(
      values.repo,
      values.goal,
      {},
      { runConfig: values["run-config"] },
    ),
    store.listTasks(),
  ]);
  return {
    tasks: values.tasks ? loadTasksFile(values.tasks) : tasks,
    records,
    flows: values.flows ? loadFlowsFile(values.flows) : configs.process.flows,
  };
}

export async function runReplayOracleCli(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      records: { type: "string" },
      fixture: { type: "string" },
      repo: { type: "string" },
      goal: { type: "string" },
      "run-config": { type: "string" },
      tasks: { type: "string" },
      flows: { type: "string" },
      slug: { type: "string" },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
  });

  if (values.help) {
    console.log(USAGE);
    return 0;
  }

  const { tasks, records, flows } = await loadInputs(values);
  const result = replayHistory(tasks, records, { flows });
  if (values.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(formatReplayTrace(result, { slug: values.slug }));
  }
  return result.ok ? 0 : 1;
}

if (import.meta.main) {
  runReplayOracleCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error(
        `Error: ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exit(1);
    },
  );
}
