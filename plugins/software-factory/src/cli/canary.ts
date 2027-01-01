/**
 * `factory canary`: probe one harness/model combination with the canary
 * turns. The turns run through the same harness factory a `run` launch uses,
 * in an isolated temp directory, so a probe never touches a goal checkout.
 */

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { removeTreeSync } from "../core/fs-retry.js";
import { logger } from "../core/logger.js";
import { hostOs } from "../core/os/index.js";
import { runInSandbox } from "../core/sandbox.js";
import { stampScratchOwner } from "../core/scratch-owner.js";
import { errorMessage } from "../core/text.js";
import type { SilenceProbeExchange } from "../harness/silence-probe-types.js";
import type { Harness } from "../harness/types.js";
import { aliasTiers } from "../kernel/alias-tiers.js";
import { loadConfigs, resolveLaunchTarget } from "../kernel/config.js";
import type { HarnessFactoryContext } from "../kernel/launch.js";
import { loadPrompts } from "../kernel/prompts.js";
import { silenceProbeExchange } from "../kernel/silence-probe.js";
import type { ConfigBundle } from "../kernel/types.js";
import type { CliDeps, ParsedArgs } from "./dispatch/types.js";
import { createRealHarnesses } from "./harnesses.js";

/** A passing probe runs both goals; `--bigger` adds the architect leg. */
const CANARY_KINDS = ["trivial", "task"] as const;

/** The combination a `canary` command names as `<harness/model>`. */
interface CanaryCombination {
  harnessId: string;
  modelId: string;
}

/** The harness set for a probe and the session dir it owns, when it made one. */
interface CanaryHarnessSet {
  harnesses: Record<string, Harness>;
  sessionDir?: string;
}

/** One canary scratch root, its worktree cwd and the files staged outside it. */
interface CanaryStage {
  root: string;
  cwd: string;
  taskFile: string;
  mapFile: string;
  taskToken: string;
  mapToken: string;
  outcomePath: string;
}

function canaryCombination(parsed: ParsedArgs): CanaryCombination {
  const file = parsed.file;
  const slash = file?.indexOf("/") ?? -1;
  if (!file || slash <= 0 || slash === file.length - 1) {
    throw new Error(
      `canary requires a <harness/model> combination${file ? `, got "${file}"` : ""}`,
    );
  }
  return { harnessId: file.slice(0, slash), modelId: file.slice(slash + 1) };
}

/** The bigger leg, selected exactly by `--bigger` or the bare `bigger` token. */
function canaryBigger(parsed: ParsedArgs): boolean {
  let bigger = parsed.bigger ?? false;
  for (const token of parsed.extra ?? []) {
    if (token !== "bigger") {
      throw new Error(`canary got unexpected argument "${token}"`);
    }
    bigger = true;
  }
  return bigger;
}

/** Every effort the run config binds to the combination, across alias ladders. */
function canaryEfforts(
  aliases: ConfigBundle["run"]["aliases"],
  combination: CanaryCombination,
): string[] {
  const efforts = new Set<string>();
  for (const aliasName of Object.keys(aliases)) {
    for (const tier of aliasTiers(aliases, aliasName)) {
      if (tier.harness !== combination.harnessId) continue;
      if (tier.model !== combination.modelId || !tier.effort) continue;
      efforts.add(tier.effort);
    }
  }
  return [...efforts];
}

/** The factory context a canary probe gets: the run's harnesses and session policy. */
function canaryContext(
  configs: ConfigBundle,
  sessionDir: string,
): HarnessFactoryContext {
  const run = configs.run;
  return {
    sessionDir,
    retention: run.sessions.retention,
    ...(run.harnesses ? { harnesses: run.harnesses } : {}),
  };
}

/**
 * Removes a canary temp dir. A path still held after the turn's seam reap
 * fails the probe naming it: the holder is a leak, never a warning or a
 * blind retry.
 */
function removeCanaryDir(dir: string): void {
  try {
    removeTreeSync(dir);
  } catch (err) {
    throw new Error(`canary could not remove ${dir}: ${errorMessage(err)}`, {
      cause: err,
    });
  }
}

/** Removes every canary dir, raising each failure instead of dropping one for the next. */
function removeCanaryDirs(dirs: readonly string[]): void {
  const failures: Error[] = [];
  for (const dir of dirs) {
    try {
      removeCanaryDir(dir);
    } catch (err) {
      failures.push(err as Error);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    throw new AggregateError(failures, "canary cleanup failed");
  }
}

/** Injected harnesses, the registered factory, or the real adapters: as `run`. */
async function canaryHarnesses(
  configs: ConfigBundle,
  deps: CliDeps,
): Promise<CanaryHarnessSet> {
  if (deps.harnesses) return { harnesses: deps.harnesses };
  const sessionDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "factory-canary-sessions-"),
  );
  stampScratchOwner(sessionDir, hostOs());
  try {
    const factory = deps.harnessFactory ?? createRealHarnesses;
    return {
      harnesses: await factory(canaryContext(configs, sessionDir)),
      sessionDir,
    };
  } catch (err) {
    try {
      removeCanaryDir(sessionDir);
    } catch (cleanupErr) {
      throw new AggregateError(
        [err, cleanupErr],
        "canary harness factory and cleanup both failed",
      );
    }
    throw err;
  }
}

/**
 * Stages the task file (goal artifacts) and context map (records outcome)
 * outside the worktree cwd, matching the paths a real turn's wire names.
 */
function canaryStage(root: string): CanaryStage {
  const cwd = path.join(root, "worktree");
  const taskDir = path.join(root, "artifacts", "tasks");
  const recordsRoot = path.join(root, "records");
  const outcomeDir = path.join(recordsRoot, "canary", "outcome");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(taskDir, { recursive: true });
  fs.mkdirSync(outcomeDir, { recursive: true });
  const taskToken = randomBytes(6).toString("hex");
  const mapToken = randomBytes(6).toString("hex");
  const taskFile = path.join(taskDir, "canary.md");
  const mapFile = path.join(outcomeDir, "context-map.md");
  fs.writeFileSync(taskFile, `token: ${taskToken}\n`, "utf8");
  fs.writeFileSync(mapFile, `token: ${mapToken}\n`, "utf8");
  return {
    root,
    cwd,
    taskFile,
    mapFile,
    taskToken,
    mapToken,
    outcomePath: path.join(outcomeDir, "canary.yaml"),
  };
}

function canaryTaskPrompt(stage: CanaryStage): string {
  return `canary task: read the task file \`${stage.taskFile}\` and the context map \`${stage.mapFile}\`; each has a token line. Reply with both tokens. Outcome path: \`${stage.outcomePath}\`.`;
}

/** One canary goal: the turn's stop reason or missing wire read, when it did not complete. */
async function canaryTurn(
  harness: Harness,
  combination: CanaryCombination,
  kind: string,
  stage: CanaryStage,
  effort: string | undefined,
  silenceProbe: SilenceProbeExchange,
): Promise<string | undefined> {
  const task = kind === "task";
  const result = await harness.turn({
    model: { id: combination.modelId },
    ...(effort ? { effort } : {}),
    cwd: stage.cwd,
    prompt: task ? canaryTaskPrompt(stage) : `canary ${kind}`,
    ...(task ? { outcomePath: stage.outcomePath } : {}),
    silenceProbe,
    timeouts: { responseMs: 0, noProgressMs: 60_000, abortMs: 300_000 },
  });
  if (result.stop.kind !== "done") {
    const details = "details" in result.stop ? result.stop.details : undefined;
    return `canary ${kind} stopped with ${result.stop.kind}${details ? `: ${details}` : ""}`;
  }
  if (task) {
    const missing = [stage.taskToken, stage.mapToken].filter(
      (token) => !result.text.includes(token),
    );
    if (missing.length > 0) {
      return "canary task reply did not carry the staged file tokens";
    }
  }
  return undefined;
}

/** Runs every canary goal in order; the first failure's reason ends the probe. */
async function canaryTurns(
  harness: Harness,
  combination: CanaryCombination,
  bigger: boolean,
  stage: CanaryStage,
  effort: string | undefined,
  silenceProbe: SilenceProbeExchange,
): Promise<string | undefined> {
  const kinds = bigger ? [...CANARY_KINDS, "bigger"] : [...CANARY_KINDS];
  for (const kind of kinds) {
    const reason = await canaryTurn(
      harness,
      combination,
      kind,
      stage,
      effort,
      silenceProbe,
    );
    if (reason) return reason;
  }
  return undefined;
}

/** `canary`: probe one combination and report pass or the failing turn. */
export async function canaryCommand(
  parsed: ParsedArgs,
  deps: CliDeps,
): Promise<number> {
  const combination = canaryCombination(parsed);
  const target = resolveLaunchTarget(parsed.repo);
  const configs = loadConfigs(target, {
    runConfigPath: parsed.runConfig,
  });
  const bigger = canaryBigger(parsed);
  const silenceProbe = silenceProbeExchange(
    loadPrompts(configs.process, target, {
      run: configs.run,
      repo: configs.repo,
      runConfigPath: configs.files?.run,
    }),
  );
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "factory-canary-"));
  stampScratchOwner(root, hostOs());
  let sessionDir: string | undefined;
  try {
    const stage = canaryStage(root);
    const built = await canaryHarnesses(configs, deps);
    sessionDir = built.sessionDir;
    const harness = built.harnesses[combination.harnessId];
    if (!harness) {
      throw new Error(`harness "${combination.harnessId}" is not registered`);
    }
    const label = `${combination.harnessId}/${combination.modelId}`;
    const efforts = canaryEfforts(configs.run.aliases, combination);
    for (const effort of efforts.length > 0 ? efforts : [undefined]) {
      const probe = effort ? `${label} effort ${effort}` : label;
      const reason = await runInSandbox(configs.run.sandbox, () =>
        canaryTurns(harness, combination, bigger, stage, effort, silenceProbe),
      );
      if (reason) {
        logger.error(`canary ${probe}: fail — ${reason}`);
        return 1;
      }
      logger.info(`canary ${probe}: pass`);
    }
    return 0;
  } finally {
    removeCanaryDirs(sessionDir === undefined ? [root] : [root, sessionDir]);
  }
}
