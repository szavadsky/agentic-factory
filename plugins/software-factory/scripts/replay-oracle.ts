#!/usr/bin/env bun

/**
 * Temporary replay oracle CLI for the task-leg cutover.
 * Replays recorded histories (from `factory records`, a goal, or a synthetic
 * fixture) through both reducers and verifies restart equivalence after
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
import { devCicdGateCatalog } from "../src/kernel/dev-cicd-gates.js";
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
  shippedReplayFlows,
  synthesizeTasksFromRecords,
} from "./replay-oracle-core.js";
import { formatReplayTrace } from "./replay-oracle-format.js";

const USAGE = `Usage:
  bun scripts/replay-oracle.ts --records <file|-> [--tasks <file>] [--flows <file>] [--slug <slug>] [--json]
  bun scripts/replay-oracle.ts --repo <path> --goal <name> [--run-config <path>] [--slug <slug>] [--json]
  bun scripts/replay-oracle.ts --fixture <file> [--slug <slug>] [--json]

Add --repo <path> --goal <name> to file or stdin replay to resolve the repository gate catalog and default flows.`;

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

function goalSource(repo?: string, goal?: string, runConfigPath?: string) {
  if (repo === undefined && goal === undefined) return;
  if (!repo || !goal)
    throw new Error(
      "goal replay requires both --repo <path> and --goal <name>",
    );
  const target = resolveLaunchTarget(repo);
  const configs = loadConfigs(target, { runConfigPath });
  const paths = resolveGoalPaths(configs, target, goal);
  return {
    configs,
    store: createArtifactStore(paths, configs.process.taskTypes),
  };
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
  gateCatalog?: ReturnType<typeof devCicdGateCatalog>;
  tasks: TaskFile[];
  records: StepRecord[];
  flows: Record<string, FlowDefinition>;
}> {
  if (values.records !== undefined && values.fixture !== undefined)
    throw new Error("--records and --fixture are mutually exclusive");
  const source = goalSource(values.repo, values.goal, values["run-config"]);
  const gateCatalog = source ? devCicdGateCatalog(source) : undefined;
  const flows = values.flows ? loadFlowsFile(values.flows) : undefined;
  const defaults = source?.configs.process.flows ?? shippedReplayFlows();
  if (values.fixture !== undefined) {
    const history = parseReplayHistory(
      fs.readFileSync(path.resolve(values.fixture), "utf8"),
      values.fixture,
    );
    return {
      tasks: values.tasks ? loadTasksFile(values.tasks) : history.tasks,
      records: history.records,
      flows: flows ?? history.flows ?? defaults,
      gateCatalog,
    };
  }

  if (values.records !== undefined) {
    const records = parseRecordsOutput(readRecordsSource(values.records));
    return {
      tasks: values.tasks
        ? loadTasksFile(values.tasks)
        : synthesizeTasksFromRecords(records),
      records,
      flows: flows ?? defaults,
      gateCatalog,
    };
  }

  if (!source || !values.repo || !values.goal)
    throw new Error("provide one of --records, --fixture, or --repo/--goal");
  const [records, tasks] = await Promise.all([
    queryRecords(
      values.repo,
      values.goal,
      {},
      { runConfig: values["run-config"] },
    ),
    source.store.listTasks(),
  ]);
  return {
    tasks: values.tasks ? loadTasksFile(values.tasks) : tasks,
    records,
    gateCatalog,
    flows: flows ?? defaults,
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

  const { tasks, records, flows, gateCatalog } = await loadInputs(values);
  const result = replayHistory(tasks, records, { flows, gateCatalog });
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
