/**
 * `factory canary`: probe one harness/model combination with the canary
 * turns. The turns run through the same harness factory a `run` launch uses,
 * in an isolated temp directory, so a probe never touches a goal checkout.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { logger } from "../core/logger.js";
import type { Harness } from "../harness/types.js";
import { aliasTiers } from "../kernel/alias-tiers.js";
import {
  loadConfigs,
  resolveLaunchTarget,
  resolveRoots,
} from "../kernel/config.js";
import type { HarnessFactoryContext } from "../kernel/launch.js";
import type { ConfigBundle, LaunchTarget } from "../kernel/types.js";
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
  target: LaunchTarget,
): HarnessFactoryContext {
  const run = configs.run;
  const recordsRoot = resolveRoots(configs, target).recordsRoot;
  return {
    sessionDir,
    recordsRoot,
    retention: run.sessions.retention,
    ...(run.harnesses ? { harnesses: run.harnesses } : {}),
    ...(run.envAllowlist ? { envAllowlist: run.envAllowlist } : {}),
    ...(run.sandbox ? { sandbox: run.sandbox } : {}),
    ...(run.scouts
      ? {
          scouts: {
            id: run.scouts.model,
            ...(run.scouts.effort ? { effort: run.scouts.effort } : {}),
          },
        }
      : {}),
  };
}

/**
 * Removes a canary temp dir. A real acpx turn's queue owner may still hold the
 * cwd for its TTL after the probe settles, so a locked dir is left and named
 * instead of failing a probe that already passed.
 */
function removeCanaryDir(dir: string): void {
  try {
    fs.rmSync(dir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EBUSY" && code !== "EPERM") throw err;
    logger.warn(`canary left ${dir} (${code}): a queue owner still holds it`);
  }
}

/** Injected harnesses, the registered factory, or the real adapters: as `run`. */
async function canaryHarnesses(
  configs: ConfigBundle,
  deps: CliDeps,
  target: LaunchTarget,
): Promise<CanaryHarnessSet> {
  if (deps.harnesses) return { harnesses: deps.harnesses };
  const sessionDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "factory-canary-sessions-"),
  );
  try {
    const factory = deps.harnessFactory ?? createRealHarnesses;
    return {
      harnesses: await factory(canaryContext(configs, sessionDir, target)),
      sessionDir,
    };
  } catch (err) {
    removeCanaryDir(sessionDir);
    throw err;
  }
}

/** One canary goal: the turn's stop reason when it did not complete. */
async function canaryTurn(
  harness: Harness,
  combination: CanaryCombination,
  kind: string,
  cwd: string,
  effort: string | undefined,
): Promise<string | undefined> {
  const result = await harness.turn({
    model: { id: combination.modelId },
    ...(effort ? { effort } : {}),
    cwd,
    prompt: `canary ${kind}`,
    timeouts: { responseMs: 0, noProgressMs: 60_000, abortMs: 300_000 },
  });
  if (result.stop.kind === "done") return undefined;
  const details = "details" in result.stop ? result.stop.details : undefined;
  return `canary ${kind} stopped with ${result.stop.kind}${details ? `: ${details}` : ""}`;
}

/** Runs every canary goal in order; the first failure's reason ends the probe. */
async function canaryTurns(
  harness: Harness,
  combination: CanaryCombination,
  bigger: boolean,
  cwd: string,
  effort: string | undefined,
): Promise<string | undefined> {
  const kinds = bigger ? [...CANARY_KINDS, "bigger"] : [...CANARY_KINDS];
  for (const kind of kinds) {
    const reason = await canaryTurn(harness, combination, kind, cwd, effort);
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
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "factory-canary-"));
  let sessionDir: string | undefined;
  try {
    const built = await canaryHarnesses(configs, deps, target);
    sessionDir = built.sessionDir;
    const harness = built.harnesses[combination.harnessId];
    if (!harness) {
      throw new Error(`harness "${combination.harnessId}" is not registered`);
    }
    const label = `${combination.harnessId}/${combination.modelId}`;
    const efforts = canaryEfforts(configs.run.aliases, combination);
    for (const effort of efforts.length > 0 ? efforts : [undefined]) {
      const probe = effort ? `${label} effort ${effort}` : label;
      const reason = await canaryTurns(
        harness,
        combination,
        bigger,
        cwd,
        effort,
      );
      if (reason) {
        logger.error(`canary ${probe}: fail — ${reason}`);
        return 1;
      }
      logger.info(`canary ${probe}: pass`);
    }
    return 0;
  } finally {
    removeCanaryDir(cwd);
    if (sessionDir) removeCanaryDir(sessionDir);
  }
}
