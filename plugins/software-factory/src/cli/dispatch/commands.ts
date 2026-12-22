/** The command table and the process exit codes each command returns. */

import fs from "node:fs";
import path from "node:path";
import { logger, setLogLevel } from "../../core/logger.js";
import { pluginManifestPath } from "../../core/package-root.js";
import yaml from "yaml";
import { formatCause } from "../../kernel/cause.js";
import { cleanGoal } from "../../kernel/clean.js";
import { devCicdGateCatalog } from "../../kernel/dev-cicd-gates.js";
import {
  loadConfigs,
  resolveArtifactRoot,
  resolveGoalPaths,
  resolveLaunchTarget,
  resolveRoots,
} from "../../kernel/config.js";
import type { LaunchResult } from "../../kernel/launch.js";
import { runGoal } from "../../kernel/launch.js";
import { loadPriceTable } from "../../kernel/openrouter.js";
import { aliasEffortLevels } from "../../kernel/pricing.js";
import { writeKernelSchemas } from "../../kernel/schemas.js";
import { renderSince } from "../../kernel/since-render.js";
import { collectGoalStats } from "../../kernel/stats.js";
import type { GoalStats } from "../../kernel/stats-types.js";
import { createArtifactStore } from "../../kernel/store-backend.js";
import {
  initGoal,
  queryRecords,
  readSteerSource,
  sinceGoal,
  statusGoal,
  steerGoal,
  validateFile,
} from "../commands.js";
import { canaryCommand } from "../canary.js";
import { acceptSyncDropCommand } from "../commands/accept-sync-drop.js";
import { rotateCommand } from "../commands/rotate.js";
import { unpackCommand } from "../commands/unpack.js";
import {
  createRealHarnesses,
  createRealModelCatalog,
  resolveHarnessBinaries,
} from "../harnesses.js";
import { parseCliArgs } from "./args.js";
import type { CliDeps, CommandHandler, ParsedArgs } from "./types.js";
import { ROOT_USAGE, usageFor } from "./usage.js";

function exitCode(result: LaunchResult): number {
  if (result.stop === "interrupted") {
    if (result.interruptedBy === "SIGTERM") return 143;
    if (result.interruptedBy === "SIGHUP") return 129;
    return 130;
  }
  if (result.stop === "done") return 0;
  if (result.stop === "blocked") return 2;
  if (result.stop === "infra") return 1;
  return 3;
}

/** The plugin manifest is the single version source for the CLI output and releases. */
function pluginVersion(): string {
  try {
    const manifestPath = pluginManifestPath();
    if (manifestPath === undefined) return "unknown";
    const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
      version?: unknown;
    };
    return typeof parsed.version === "string" ? parsed.version : "unknown";
  } catch {
    return "unknown";
  }
}

function printStatus(out: Awaited<ReturnType<typeof statusGoal>>): void {
  logger.info(
    `goal ${out.goal}: ${out.state.goal} (iteration ${out.state.iteration})`,
  );
  for (const slug of Object.keys(out.state.tasks).sort()) {
    const task = out.state.tasks[slug];
    if (task === undefined) continue;
    const commit = task.commit ? ` (commit ${task.commit.slice(0, 8)})` : "";
    const cause = task.cause ? ` — ${formatCause(task.cause)}` : "";
    logger.info(`  ${slug}: ${task.status}${commit}${cause}`);
  }
  for (const warning of out.preflightWarnings)
    logger.warn(`preflight warning: ${warning}`);
  for (const accepted of out.acceptedSyncDrops ?? [])
    logger.info(
      `accepted sync drop: ${accepted.slug} ${accepted.merge.slice(0, 8)} (${accepted.paths.join(", ")}) — ${accepted.reason}`,
    );
  for (const warning of out.recordWarnings)
    logger.warn(`record warning: ${warning}`);
  logger.info(`last summary: ${out.lastSummary ?? "none"}`);
}

async function runCommand(parsed: ParsedArgs, deps: CliDeps): Promise<number> {
  if (!parsed.goal) throw new Error("run requires --goal <name>");
  const injected =
    deps.harnesses !== undefined || deps.harnessFactory !== undefined;
  // The binary and model checks are harness-aware; the run config names the
  // harness ids, so it is loaded here as well as in the launch.
  const needBinaries = deps.binaries === undefined && !injected;
  const needCatalog = deps.modelCatalog === undefined && !injected;
  const target =
    needBinaries || needCatalog ? resolveLaunchTarget(parsed.repo) : undefined;
  const loadedConfigs =
    target !== undefined
      ? loadConfigs(target, {
          runConfigPath: parsed.runConfig,
        })
      : undefined;
  const runSettings = loadedConfigs?.run;
  const binaries =
    deps.binaries ??
    (needBinaries ? resolveHarnessBinaries(runSettings?.harnesses) : undefined);
  const result = await runGoal({
    repo: parsed.repo,
    goal: parsed.goal,
    iterations: parsed.iterations,
    planCheckRounds: parsed.planCheckRounds,
    wallMinutes: parsed.wallMinutes,
    usd: parsed.usd,
    subscriptionUse: parsed.subscriptionUse,
    onInfra: parsed.onInfra,
    stopFile: parsed.stopFile,
    runConfigPath: parsed.runConfig,
    pinGateOverride: parsed.pinGateOverride,
    harnesses: deps.harnesses,
    harnessFactory:
      deps.harnessFactory ?? (injected ? undefined : createRealHarnesses),
    modelCatalog:
      deps.modelCatalog ??
      (needCatalog
        ? createRealModelCatalog(
            binaries,
            runSettings?.sandbox,
            loadedConfigs && target
              ? resolveRoots(loadedConfigs, target).recordsRoot
              : undefined,
          )
        : undefined),
    binaries,
    signals: deps.signals,
    priceSource: deps.priceSource,
    sleep: deps.sleep,
    now: deps.now,
  });
  logger.info(
    [
      `goal ${result.goal}: ${result.state.goal}, ${result.iterations} iteration(s), ${result.epicConsults} epic consult(s), stop=${result.stop}`,
      result.cause ? `cause: ${result.cause}` : undefined,
      `summary: ${result.lastSummary ? `${result.lastSummary}` : "none"}`,
      result.recoveredRecords > 0
        ? `recovered: ${result.recoveredRecords} interrupted record(s)`
        : undefined,
    ]
      .filter(Boolean)
      .join("\n"),
  );
  return exitCode(result);
}

/** `init`: create the goal directory, repo config and intent file. */
async function initCommand(parsed: ParsedArgs): Promise<number> {
  if (!parsed.goal) throw new Error("init requires --goal <name>");
  const result = await initGoal({
    repo: parsed.repo,
    goal: parsed.goal,
    intent: parsed.intent,
  });
  logger.info(`goal: ${result.goalDir}`);
  logger.info(
    `repo config: ${result.repoConfig} (${result.repoConfigCreated ? "created" : "existing"})`,
  );
  logger.info(
    `intent: ${result.intentPath} (${result.intentCreated ? "created" : "existing"})`,
  );
  return 0;
}

/** `status`: print the goal's status, as JSON or YAML when asked. */
async function statusCommand(
  parsed: ParsedArgs,
  deps: CliDeps,
): Promise<number> {
  if (!parsed.goal) throw new Error("status requires --goal <name>");
  const status = await statusGoal(parsed.repo, parsed.goal, {
    json: parsed.json,
    yaml: parsed.yaml,
    priceSource: deps.priceSource,
    runConfig: parsed.runConfig,
  });
  if (status.statusJson !== undefined) logger.info(status.statusJson);
  else if (status.statusYaml !== undefined) logger.info(status.statusYaml);
  else printStatus(status);
  return 0;
}

/** Directories under the artifact root that carry a goal intent. */
function goalNames(artifactRoot: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(artifactRoot, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  return entries
    .filter(
      (entry) =>
        entry.isDirectory() &&
        /^[a-z0-9][a-z0-9-]*$/.test(entry.name) &&
        fs.existsSync(path.join(artifactRoot, entry.name, "intent.md")),
    )
    .map((entry) => entry.name)
    .sort();
}

/** One human stats row; the JSON form carries the same fields. */
function statsLine(stats: GoalStats): string {
  const money = (value: number | null): string =>
    value === null ? "unknown" : `$${value.toFixed(4)}`;
  const wasteReasons = Object.entries(stats.waste.counts)
    .filter(([, count]) => count > 0)
    .map(([reason, count]) => `${reason} ${count}`)
    .join(", ");
  const waste =
    wasteReasons === ""
      ? `waste ${stats.waste.turns} turn(s)`
      : `waste ${stats.waste.turns} turn(s) (${wasteReasons})`;
  return [
    `${stats.goal}: ${stats.status}, iteration ${stats.iteration}`,
    `${stats.turns} turn(s)`,
    `${stats.tokens} token(s)`,
    `harness ${money(stats.cost.harnessCostUsd)}`,
    `list ${money(stats.cost.listCostUsd)}`,
    `${stats.cost.unpricedTurns} unpriced turn(s)`,
    waste,
  ].join(", ");
}

/** `stats`: one spend/waste row per goal, or the rows as JSON. */
async function statsCommand(
  parsed: ParsedArgs,
  deps: CliDeps,
): Promise<number> {
  const target = resolveLaunchTarget(parsed.repo);
  const configs = loadConfigs(target, { runConfigPath: parsed.runConfig });
  const artifactRoot = resolveArtifactRoot(configs, target);
  const names = parsed.goal ? [parsed.goal] : goalNames(artifactRoot);
  // Resolve every directory before the price load: a typo fails without I/O.
  const targets = names.map((goal) => {
    const paths = resolveGoalPaths(configs, target, goal);
    if (!fs.existsSync(paths.goalDir)) {
      throw new Error(`goal "${goal}" has no directory at ${paths.goalDir}`);
    }
    return paths;
  });
  if (targets.length === 0) {
    if (parsed.json) logger.info("[]");
    else logger.info(`stats: no goals under ${artifactRoot}`);
    return 0;
  }
  const prices = await loadPriceTable(deps.priceSource);
  const rows: GoalStats[] = [];
  for (const paths of targets) {
    const store = createArtifactStore(paths, configs.process.taskTypes);
    rows.push(
      await collectGoalStats({
        store,
        flows: configs.process.flows,
        gateCatalog: devCicdGateCatalog({ store, configs }),
        priceIds: configs.run.priceIds,
        effortLevels: aliasEffortLevels(configs.run),
        prices,
      }),
    );
  }
  if (parsed.json) {
    logger.info(JSON.stringify(rows, null, 2));
    return 0;
  }
  for (const row of rows) logger.info(statsLine(row));
  return 0;
}

/** `clean`: remove this goal's disposable worktrees, temp files and old sessions. */
async function cleanCommand(parsed: ParsedArgs): Promise<number> {
  if (!parsed.goal) throw new Error("clean requires --goal <name>");
  const result = await cleanGoal(parsed.repo, parsed.goal, parsed.runConfig);
  for (const worktree of result.worktrees)
    logger.info(`removed worktree: ${worktree}`);
  for (const kept of result.keptWorktrees)
    logger.info(`kept worktree: ${kept.path} (${kept.reason})`);
  for (const temp of result.tempFiles) logger.info(`removed temp: ${temp}`);
  for (const run of result.sessionRuns)
    logger.info(`removed session run: ${run}`);
  logger.info(
    `clean: ${result.worktrees.length} worktree(s), ${result.tempFiles.length} temp file(s), ${result.sessionRuns.length} session run(s) removed under ${result.goalDir}`,
  );
  return 0;
}

/** `records`: print the goal's append-only records, filtered, as YAML or JSON. */
async function recordsCommand(parsed: ParsedArgs): Promise<number> {
  if (!parsed.goal) throw new Error("records requires --goal <name>");
  const records = await queryRecords(
    parsed.repo,
    parsed.goal,
    {
      step: parsed.step,
      role: parsed.role,
      cause: parsed.cause,
      iteration: parsed.iteration,
    },
    { runConfig: parsed.runConfig },
  );
  const text = parsed.json
    ? JSON.stringify(records, null, 2)
    : yaml.stringify(records);
  logger.info(text.trimEnd());
  return 0;
}

/** `since`: print what happened in the goal after a record or instant. */
async function sinceCommand(parsed: ParsedArgs): Promise<number> {
  if (!parsed.goal) throw new Error("since requires --goal <name>");
  const { report } = await sinceGoal(parsed.repo, parsed.goal, {
    since: parsed.since,
    runConfig: parsed.runConfig,
  });
  logger.info(
    parsed.json
      ? JSON.stringify(report, null, 2)
      : renderSince(report).trimEnd(),
  );
  return 0;
}

async function steerCommand(parsed: ParsedArgs): Promise<number> {
  if (!parsed.goal) throw new Error("steer requires --goal <name>");
  if (!parsed.file)
    throw new Error("steer requires a file path or - for stdin");
  const path = await steerGoal(
    parsed.repo,
    parsed.goal,
    await readSteerSource(parsed.file),
  );
  logger.info(`steer: ${path}`);
  return 0;
}

async function validateCommand(
  parsed: ParsedArgs,
  deps: CliDeps,
): Promise<number> {
  const file = parsed.file ?? parsed.runConfig ?? parsed.policy;
  if (!file)
    throw new Error("validate requires a file path, --run-config or --policy");
  const result = await validateFile(file, {
    step: parsed.step,
    repo: parsed.repo,
    runConfig: parsed.runConfig,
    policy: parsed.policy,
    priceSource: deps.priceSource,
    offline: parsed.offline,
  });
  for (const warning of result.warnings ?? []) logger.warn(warning);
  for (const finding of result.findings) logger.error(finding);
  if (result.findings.length > 0) return 1;
  if (result.stepIndependent)
    logger.info(
      `${file}: no --step and no started.yaml: step-independent checks only`,
    );
  logger.info(`${file}: valid`);
  return 0;
}

function schemasCommand(parsed: ParsedArgs): number {
  if (!parsed.out) throw new Error("schemas requires --out <dir>");
  const written = writeKernelSchemas(parsed.out);
  for (const file of written) logger.info(file);
  logger.info(
    `schemas: ${written.length} kernel schema(s) written to ${path.resolve(parsed.out)}`,
  );
  return 0;
}

/** `prompts`: render every prompt for the loaded config, printing or writing them to a dir. */
async function promptsCommand(parsed: ParsedArgs): Promise<number> {
  if (!parsed.dryRun) throw new Error("prompts requires --dry-run");
  const target = resolveLaunchTarget(parsed.repo);
  const config = loadConfigs(target, {
    runConfigPath: parsed.runConfig,
  });
  let values: Record<string, unknown> = {};
  if (parsed.values) {
    const valuesPath = path.resolve(parsed.values);
    let loaded: unknown;
    try {
      loaded = yaml.parse(fs.readFileSync(valuesPath, "utf8"));
    } catch (err) {
      throw new Error(
        `prompts --values requires a mapping: cannot read or parse ${valuesPath}: ${(err as Error).message}`,
      );
    }
    if (
      loaded === null ||
      typeof loaded !== "object" ||
      Array.isArray(loaded)
    ) {
      throw new Error("prompts --values requires a mapping");
    }
    values = loaded as Record<string, unknown>;
  }
  const { dryRunPromptsReport, writePromptRenders } = await import(
    "../../kernel/prompt-dry-run.js"
  );
  const report = dryRunPromptsReport(config, target, values);
  if (parsed.out) {
    const written = writePromptRenders(report.renders, parsed.out);
    for (const file of written) logger.info(file);
    logger.info(
      `prompts: ${written.length} render(s) written to ${path.resolve(parsed.out)}`,
    );
  } else {
    for (const render of report.renders) {
      logger.info(`===== ${render.name} =====`);
      logger.info(render.text);
    }
  }
  for (const line of report.inventory) logger.info(line);
  return 0;
}

const COMMANDS: Record<string, CommandHandler> = {
  run: runCommand,
  canary: canaryCommand,
  init: initCommand,
  status: statusCommand,
  stats: statsCommand,
  clean: cleanCommand,
  records: recordsCommand,
  since: sinceCommand,
  "accept-sync-drop": acceptSyncDropCommand,
  steer: steerCommand,
  validate: validateCommand,
  schemas: schemasCommand,
  prompts: promptsCommand,
  unpack: unpackCommand,
  rotate: rotateCommand,
};

/** Every command the dispatcher accepts; the usage test holds the text to it. */
export const COMMAND_NAMES: readonly string[] = Object.keys(COMMANDS);

/** Main dispatch entrypoint; each command maps to one kernel or mailbox call. */
export async function dispatch(
  args: string[],
  deps: CliDeps = {},
): Promise<number> {
  let parsed: ParsedArgs;
  try {
    parsed = parseCliArgs(args);
  } catch (err) {
    // A malformed invocation cannot name a level yet; report it at the default.
    setLogLevel("info");
    logger.error(`Error: ${(err as Error).message}`);
    return 1;
  }
  setLogLevel(parsed.logLevel ?? "info");

  if (parsed.help) {
    const usage = usageFor(parsed.command, parsed.file);
    if (usage !== undefined) {
      logger.info(usage);
      return 0;
    }
  }
  if (parsed.version) {
    logger.info(`software-factory ${pluginVersion()}`);
    return 0;
  }
  if (!parsed.command) {
    logger.info(ROOT_USAGE);
    return 0;
  }

  try {
    const handler = COMMANDS[parsed.command];
    if (handler) return await handler(parsed, deps);
    logger.error(`Error: unknown command "${parsed.command}"`);
    logger.info(ROOT_USAGE);
    return 1;
  } catch (err) {
    logger.error(`Error: ${(err as Error).message}`);
    return 1;
  }
}
