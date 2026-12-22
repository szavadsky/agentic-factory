/** Every CLI option; parsing and help both read this one table. */

import { isLogLevel } from "../../core/logger.js";

import type {
  BooleanOptionSpec,
  OptionSpec,
  ValueOptionSpec,
} from "./types.js";

function parsePositive(
  flag: string,
  value: string,
  kind: "integer" | "number",
): number {
  const n = Number(value);
  const valid = kind === "integer" ? Number.isInteger(n) : Number.isFinite(n);
  if (!valid || n <= 0) {
    throw new Error(`${flag} requires a positive ${kind}, got "${value}"`);
  }
  return n;
}

function parseOnInfra(value: string): "stop" | "wait-and-retry" {
  if (value === "stop" || value === "wait-and-retry") return value;
  throw new Error(
    `--on-infra must be "stop" or "wait-and-retry", got "${value}"`,
  );
}

export const repo: ValueOptionSpec = {
  type: "string",
  flag: "--repo",
  value: "<path>",
  description:
    "Repository or workspace root (defaults to the current directory)",
  global: true,
  apply: (result, value) => {
    if (!value) throw new Error("--repo requires a path");
    result.repo = value;
  },
};

export const goal: ValueOptionSpec = {
  type: "string",
  flag: "--goal",
  value: "<name>",
  description: "Goal directory name under the repo's artifact root",
  global: true,
  apply: (result, value) => {
    if (!value) throw new Error("--goal requires a name");
    result.goal = value;
  },
};

export const iterations: ValueOptionSpec = {
  type: "string",
  flag: "--iterations",
  value: "N",
  description: "Iterations this run may take (overrides the run config limit)",
  apply: (result, value) => {
    result.iterations = parsePositive("--iterations", value, "integer");
  },
};

export const planCheckRounds: ValueOptionSpec = {
  type: "string",
  flag: "--plan-check-rounds",
  value: "N",
  description: "Plan-check rounds per plan (overrides the run config limit)",
  apply: (result, value) => {
    result.planCheckRounds = parsePositive(
      "--plan-check-rounds",
      value,
      "integer",
    );
  },
};

export const wallMinutes: ValueOptionSpec = {
  type: "string",
  flag: "--wall-minutes",
  value: "M",
  description: "Launch wall-clock limit in minutes (overrides the run config)",
  apply: (result, value) => {
    result.wallMinutes = parsePositive("--wall-minutes", value, "number");
  },
};

export const usd: ValueOptionSpec = {
  type: "string",
  flag: "--usd",
  value: "N",
  description: "Launch spend limit in dollars (overrides the run config)",
  apply: (result, value) => {
    result.usd = parsePositive("--usd", value, "number");
  },
};

export const subscriptionUse: ValueOptionSpec = {
  type: "string",
  flag: "--subscription-use",
  value: "N",
  description: "Launches against subscription pools (overrides the run config)",
  apply: (result, value) => {
    result.subscriptionUse = parsePositive(
      "--subscription-use",
      value,
      "integer",
    );
  },
};

export const onInfra: ValueOptionSpec = {
  type: "string",
  flag: "--on-infra",
  value: "stop|wait-and-retry",
  description: "Infrastructure stop handling (overrides the run config)",
  apply: (result, value) => {
    result.onInfra = parseOnInfra(value);
  },
};

export const stopFile: ValueOptionSpec = {
  type: "string",
  flag: "--stop-file",
  value: "<path>",
  description: "Stop file that halts new launches (default <goal>/STOP)",
  apply: (result, value) => {
    if (!value) throw new Error("--stop-file requires a path");
    result.stopFile = value;
  },
};

export const iteration: ValueOptionSpec = {
  type: "string",
  flag: "--iteration",
  value: "<n>",
  description: "Iteration to list (`records`)",
  apply: (result, value) => {
    result.iteration = parsePositive("--iteration", value, "integer");
  },
};

export const runConfig: ValueOptionSpec = {
  type: "string",
  flag: "--run-config",
  value: "<path>",
  description: "Run config file (defaults to .factory/run.yaml)",
  apply: (result, value) => {
    if (!value) throw new Error("--run-config requires a path");
    result.runConfig = value;
  },
};

export const renderedRunConfig: ValueOptionSpec = {
  ...runConfig,
  description: "Rendered child run config the launch ran with (required)",
};

export const policy: ValueOptionSpec = {
  type: "string",
  flag: "--policy",
  value: "<path>",
  description: "Rotation policy file",
  apply: (result, value) => {
    if (!value) throw new Error("--policy requires a path");
    result.policy = value;
  },
};

export const journal: ValueOptionSpec = {
  type: "string",
  flag: "--journal",
  value: "<LOG.md>",
  description: "Rotation journal file (`rotate propose`, `render`, `record`)",
  apply: (result, value) => {
    if (!value) throw new Error("--journal requires a path");
    result.journal = value;
  },
};

export const probe: BooleanOptionSpec = {
  type: "boolean",
  flag: "--probe",
  description:
    "Run pre-flight leg probes on the rendered config (`rotate render`)",
  apply: (result) => {
    result.probe = true;
  },
};

export const launch: ValueOptionSpec = {
  type: "string",
  flag: "--launch",
  value: "<runId>",
  description: "Launch run id to record (`rotate record`)",
  apply: (result, value) => {
    if (!value) throw new Error("--launch requires a run id");
    result.launch = value;
  },
};

export const dir: ValueOptionSpec = {
  type: "string",
  flag: "--dir",
  value: "<path>",
  description: "Target directory (`rotate fixture`)",
  apply: (result, value) => {
    if (!value) throw new Error("--dir requires a path");
    result.dir = value;
  },
};

export const pinGateOverride: ValueOptionSpec = {
  type: "string",
  flag: "--pin-gate-override",
  value: "<reason>",
  description:
    "Launch from a missing or red pin, settle prompt-contract preflight findings, and record the reason",
  apply: (result, value) => {
    if (!value.trim()) throw new Error("--pin-gate-override requires a reason");
    result.pinGateOverride = value.trim();
  },
};

export const intent: ValueOptionSpec = {
  type: "string",
  flag: "--intent",
  value: "<file>",
  description: "Intent file copied into the goal (init)",
  apply: (result, value) => {
    if (!value) throw new Error("--intent requires a file");
    result.intent = value;
  },
};

export const step: ValueOptionSpec = {
  type: "string",
  flag: "--step",
  value: "<id>",
  description: "Flow step an outcome is given for, or a `records` filter",
  apply: (result, value) => {
    if (!value) throw new Error("--step requires a step id");
    result.step = value;
  },
};

export const role: ValueOptionSpec = {
  type: "string",
  flag: "--role",
  value: "<role>",
  description: "Current configured prompt role for the step (`records`)",
  apply: (result, value) => {
    if (!value.trim()) throw new Error("--role requires a role name");
    result.role = value;
  },
};

export const cause: ValueOptionSpec = {
  type: "string",
  flag: "--cause",
  value: "<kind>",
  description: "Typed cause kind (`records`)",
  apply: (result, value) => {
    if (!value.trim()) throw new Error("--cause requires a cause kind");
    result.cause = value;
  },
};

export const since: ValueOptionSpec = {
  type: "string",
  flag: "--since",
  value: "<seq|timestamp>",
  description:
    "Window bound for `since`: a record seq or ISO timestamp, included",
  apply: (result, value) => {
    if (!value.trim())
      throw new Error("--since requires a record seq or timestamp");
    result.since = value;
  },
};

export const out: ValueOptionSpec = {
  type: "string",
  flag: "--out",
  value: "<path>",
  description: "Output directory for `schemas` and `prompts`",
  global: true,
  apply: (result, value) => {
    if (!value) throw new Error("--out requires a path");
    result.out = value;
  },
};

export const values: ValueOptionSpec = {
  type: "string",
  flag: "--values",
  value: "<file>",
  description: "YAML/JSON map of prompt variable values (for `prompts`)",
  apply: (result, value) => {
    if (!value) throw new Error("--values requires a file");
    result.values = value;
  },
};

export const yaml: BooleanOptionSpec = {
  type: "boolean",
  flag: "--yaml",
  description: "Print the status snapshot as YAML (for `status`)",
  global: true,
  apply: (result) => {
    result.yaml = true;
  },
};

export const logLevel: ValueOptionSpec = {
  type: "string",
  flag: "--log-level",
  value: "<level>",
  description:
    "Lowest printed level: debug, info (default), warn, error, silent",
  global: true,
  apply: (result, value) => {
    if (!isLogLevel(value)) {
      throw new Error(
        `--log-level requires one of: debug, info, warn, error, silent (got "${value}")`,
      );
    }
    result.logLevel = value;
  },
};

export const json: BooleanOptionSpec = {
  type: "boolean",
  flag: "--json",
  description: "Print the machine-readable form where a command has one",
  global: true,
  apply: (result) => {
    result.json = true;
  },
};

export const dryRun: BooleanOptionSpec = {
  type: "boolean",
  flag: "--dry-run",
  description: "Render without launching a turn (for `prompts`)",
  global: true,
  apply: (result) => {
    result.dryRun = true;
  },
};

export const offline: BooleanOptionSpec = {
  type: "boolean",
  flag: "--offline",
  description:
    "Never fetch prices; skip the model price check on a cold cache (for `validate`)",
  apply: (result) => {
    result.offline = true;
  },
};

export const bigger: BooleanOptionSpec = {
  type: "boolean",
  flag: "--bigger",
  description: "Add the bigger architect leg (for `canary`)",
  apply: (result) => {
    result.bigger = true;
  },
};

export const force: BooleanOptionSpec = {
  type: "boolean",
  flag: "--force",
  description: "Overwrite existing destination files (for `unpack`)",
  apply: (result) => {
    result.force = true;
  },
};

export const promptsOnly: BooleanOptionSpec = {
  type: "boolean",
  flag: "--prompts-only",
  description: "Copy only the shipped prompts tree (for `unpack`)",
  apply: (result) => {
    result.promptsOnly = true;
  },
};

export const configOnly: BooleanOptionSpec = {
  type: "boolean",
  flag: "--config-only",
  description: "Copy only the shipped process config (for `unpack`)",
  apply: (result) => {
    result.configOnly = true;
  },
};

export { merge, reason, repoName, task } from "./sync-drop-options.js";
import { merge, reason, repoName, task } from "./sync-drop-options.js";

export const help: BooleanOptionSpec = {
  type: "boolean",
  flag: "--help",
  short: "h",
  description: "Show this help message",
  global: true,
  apply: (result) => {
    result.help = true;
  },
};

export const version: BooleanOptionSpec = {
  type: "boolean",
  flag: "--version",
  short: "v",
  description: "Show version",
  global: true,
  apply: (result) => {
    result.version = true;
  },
};

/** Every CLI option; parsing and help both read this one table. */
export const OPTIONS: readonly OptionSpec[] = [
  repo,
  goal,
  iterations,
  planCheckRounds,
  wallMinutes,
  usd,
  subscriptionUse,
  onInfra,
  stopFile,
  iteration,
  runConfig,
  policy,
  journal,
  probe,
  launch,
  dir,
  pinGateOverride,
  task,
  merge,
  reason,
  repoName,
  intent,
  step,
  role,
  cause,
  since,
  out,
  values,
  yaml,
  logLevel,
  json,
  dryRun,
  offline,
  bigger,
  force,
  promptsOnly,
  configOnly,
  help,
  version,
];
