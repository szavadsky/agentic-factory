/**
 * Reload config layers before each agentic turn. The running bundle carries
 * its layers' content hashes; a turn whose files hash differently reloads and
 * validates, while an invalid edit keeps the running config with a warning.
 */
import path from "node:path";
import { logger } from "../core/logger.js";
import { makeCause } from "./cause.js";
import { loadConfigs, repoTarget, toLimits } from "./config.js";
import { configContentHashes } from "./config/hash.js";
import { ConfigError } from "./config/load.js";
import { packageRoot } from "./config/repo-schema.js";
import { loadPrompts } from "./prompts.js";
import { scriptMeta } from "./record.js";
import type { ConfigBundle, KernelRuntime, LaunchTarget } from "./types.js";

export const CONFIG_RELOAD_STEP = "config-reload";

/**
 * The target a reload reads: the workspace launch's own target, else the
 * checkout the running bundle's repo layer came from (the launch root, or the
 * goal checkout after an infra fix switched sources).
 */
function reloadTarget(runtime: KernelRuntime): LaunchTarget {
  const files = runtime.configs.files;
  if (runtime.target?.kind === "workspace" || !files) {
    return runtime.target ?? repoTarget(runtime.paths.goalCheckout);
  }
  return repoTarget(path.dirname(path.dirname(files.repo)));
}

/** Re-reads every layer from `target`, keeping the launch's overrides. */
function reloadBundle(
  runtime: KernelRuntime,
  target: LaunchTarget,
): ConfigBundle {
  const launch = runtime.configs;
  const files = launch.files;
  const limits = runtime.limits;
  const processDefaultPath =
    files?.processDefault !== undefined &&
    files.processDefault !== path.join(packageRoot, "config", "process.yaml")
      ? files.processDefault
      : undefined;
  return loadConfigs(target, {
    ...(files?.run ? { runConfigPath: files.run } : {}),
    ...(processDefaultPath ? { processDefaultPath } : {}),
    iterations: limits.iterations,
    planCheckRounds: limits.planCheckRounds,
    onInfra: launch.run.onInfra,
    ...(limits.launchWallMs !== undefined
      ? { wallMinutes: limits.launchWallMs / 60_000 }
      : {}),
    ...(limits.usd !== undefined ? { usd: limits.usd } : {}),
    ...(limits.subscriptionUse !== undefined
      ? { subscriptionUse: limits.subscriptionUse }
      : {}),
  });
}

/**
 * Reloads when the three layers' files changed since the running bundle
 * loaded. True when the running config moved; an invalid edit keeps it and
 * records a warning, hashing the invalid content so it warns once.
 */
export async function maybeReloadConfigs(
  runtime: KernelRuntime,
  meta: { iteration: number; slug?: string; round?: number },
): Promise<boolean> {
  const bundle = runtime.configs;
  const files = bundle.files;
  if (!files) return false;
  const current = configContentHashes(files);
  const prev = bundle.hashes;
  if (!prev) {
    bundle.hashes = current;
    return false;
  }
  if (
    prev.repo === current.repo &&
    prev.process === current.process &&
    prev.run === current.run
  ) {
    return false;
  }
  try {
    const target = reloadTarget(runtime);
    const configs = reloadBundle(runtime, target);
    runtime.configs = configs;
    runtime.limits = toLimits(configs);
    runtime.prompts = loadPrompts(configs.process, target, {
      aliases: configs.run.aliases,
      run: configs.run,
      repo: configs.repo,
    });
    return true;
  } catch (err) {
    bundle.hashes = current;
    const detail =
      err instanceof ConfigError ? err.report : (err as Error).message;
    const text = `config reload skipped: ${detail}; keeping running config`;
    logger.warn(`[factory] ${text}`);
    await runtime.store.appendRecord(
      scriptMeta(meta.iteration, CONFIG_RELOAD_STEP, {
        ...(meta.slug ? { slug: meta.slug } : {}),
        ...(meta.round !== undefined ? { round: meta.round } : {}),
      }),
      { ok: false, cause: makeCause("error", text) },
    );
    return false;
  }
}
