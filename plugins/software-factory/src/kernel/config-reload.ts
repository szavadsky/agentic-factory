/**
 * Reload config layers before each agentic turn. The running bundle carries
 * its layers' content hashes; a turn whose files hash differently reloads and
 * validates, while an invalid edit keeps the running config and sends one outbox message per edit episode.
 */
import path from "node:path";
import fs from "node:fs";
import { logger } from "../core/logger.js";
import { writeTextSync } from "../core/atomic-write.js";
import { makeCause } from "./cause.js";
import {
  configFilePaths,
  loadConfigs,
  processFilePath,
  repoTarget,
  toLimits,
} from "./config.js";
import { configContentHashes } from "./config/hash.js";
import { ConfigError } from "./config/load.js";
import { packageRoot } from "./config/repo-schema.js";
import { liveTaskFlowsSync } from "./live-task-flows.js";
import { effectiveFlow } from "./preflight/effective.js";
import {
  requiredAliasFindings,
  roleAliasFindings,
} from "./preflight/alias-references.js";
import { layerRequiredPromptFindings } from "./prompt-contract-required.js";
import {
  promptLayersFor,
  promptLibraryForLayers,
  type PromptLibrary,
} from "./prompts.js";
import { scriptMeta } from "./record.js";
import { semaphoreSnapshotAcrossReload } from "./semaphores.js";
import type { SemaphoreMaximaSnapshot } from "./semaphores-types.js";
import type { ConfigBundle, KernelRuntime, LaunchTarget } from "./types.js";

export const CONFIG_RELOAD_STEP = "config-reload";

/** The outbox notice an unloadable edit sends, one file per episode. */
const CONFIG_RELOAD_OUTBOX = "config-reload.md";

/** A failed reload the sync path already reported, awaiting the turn's record. */
interface PendingConfigFailure {
  /** Hash key of the unloadable content: repo/process/run joined. */
  key: string;
}

/** Failures reported sync-side, keyed by runtime; the async reload records them once. */
const pendingConfigFailures = new WeakMap<
  KernelRuntime,
  PendingConfigFailure
>();

/**
 * Successful sync reloads queue their maxima snapshot here because the sync
 * path cannot append a record; the next async `maybeReloadConfigs` drains the
 * queue under that turn's meta.
 */
const pendingConfigReloads = new WeakMap<
  KernelRuntime,
  SemaphoreMaximaSnapshot[]
>();

function hashKey(hashes: ReturnType<typeof configContentHashes>): string {
  return `${hashes.repo}\0${hashes.process}\0${hashes.run}`;
}

/** The one text every unloadable-edit report carries. */
function unloadableConfigText(err: unknown): string {
  const detail =
    err instanceof ConfigError ? err.report : (err as Error).message;
  return `config cannot be loaded: ${detail}; keeping running config`;
}

function configOutboxBody(text: string): string {
  return `# Config reload\n\n${text}\n`;
}

/**
 * The sync path's outbox write: atomic like the store's, skipping content
 * already delivered so a repeated identical edit sends nothing new.
 */
function writeConfigOutboxSync(runtime: KernelRuntime, text: string): void {
  const file = path.join(
    runtime.store.mailboxDir,
    "outbox",
    CONFIG_RELOAD_OUTBOX,
  );
  const body = configOutboxBody(text);
  if (fs.existsSync(file) && fs.readFileSync(file, "utf8") === body) return;
  writeTextSync(file, body);
}

/** Renders the semaphore maxima before/after a reload, `-` for an absent side. */
function reloadSuccessText(snapshot: SemaphoreMaximaSnapshot): string {
  const before = snapshot.before;
  const after = snapshot.after;
  const names = [
    ...new Set([...Object.keys(before), ...Object.keys(after)]),
  ].sort();
  if (names.length === 0) {
    return "config reloaded; semaphore maxima: none";
  }
  const parts = names.map((name) => {
    const oldMax = before[name];
    const newMax = after[name];
    return `${name} ${oldMax ?? "-"}->${newMax ?? "-"}`;
  });
  return `config reloaded; semaphore maxima: ${parts.join(", ")}`;
}

/** Appends the success record for a reload under the turn's meta. */
async function recordReloadSuccess(
  runtime: KernelRuntime,
  meta: { iteration: number; slug?: string; round?: number },
  snapshot: SemaphoreMaximaSnapshot,
): Promise<void> {
  await runtime.store.appendRecord(
    scriptMeta(meta.iteration, CONFIG_RELOAD_STEP, {
      ...(meta.slug ? { slug: meta.slug } : {}),
      ...(meta.round !== undefined ? { round: meta.round } : {}),
    }),
    { ok: true, cause: makeCause("note", reloadSuccessText(snapshot)) },
  );
}

/** Records every queued sync-side reload success, in order, under this turn's meta. */
async function drainPendingReloadSuccesses(
  runtime: KernelRuntime,
  meta: { iteration: number; slug?: string; round?: number },
): Promise<void> {
  const queue = pendingConfigReloads.get(runtime);
  if (!queue) return;
  pendingConfigReloads.delete(runtime);
  for (const snapshot of queue) {
    await recordReloadSuccess(runtime, meta, snapshot);
  }
}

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

/** Returns current hashes when the three layers' files changed since the bundle loaded. */
function changedLayerHashes(
  runtime: KernelRuntime,
): ReturnType<typeof configContentHashes> | undefined {
  const bundle = runtime.configs;
  const files = bundle.files;
  if (!files) return undefined;
  const current = configContentHashes(files);
  const prev = bundle.hashes;
  if (!prev) {
    bundle.hashes = current;
    return undefined;
  }
  if (
    prev.repo === current.repo &&
    prev.process === current.process &&
    prev.run === current.run
  ) {
    return undefined;
  }
  return current;
}

/**
 * Validates a reloaded bundle's alias references and required prompts and
 * returns its prompt library, throwing on blocking findings before any
 * runtime state is swapped: if a prompt edit is unloadable or fails required
 * prompt validation, the throw must leave the running configs/limits/
 * prompts untouched so the caller's unloadable handling keeps the old
 * config (with stale hashes), rather than stranding the runtime with
 * the new configs/limits but the old prompts.
 */
export function validatedReloadPrompts(
  runtime: KernelRuntime,
  target: LaunchTarget,
  configs: ConfigBundle,
): PromptLibrary {
  const files = configs.files ?? configFilePaths(target);
  const taskFlows = liveTaskFlowsSync(runtime.store);
  const effective = effectiveFlow(configs, runtime.slowFastMode, taskFlows);
  const aliasFindings = [
    ...requiredAliasFindings(
      configs.process,
      configs.run.aliases,
      files.run,
      effective.activeRefs,
    ),
    ...roleAliasFindings(
      configs.process,
      configs.run.aliases,
      files.run,
      effective.activeRefs,
    ),
  ].filter((finding) => finding.scope === "blocking");
  if (aliasFindings.length > 0) throw new ConfigError(aliasFindings);
  const layers = promptLayersFor(configs.process, target, {
    run: configs.run,
    repo: configs.repo,
    files,
    runConfigPath: files.run,
  });
  const prompts = promptLibraryForLayers(layers, configs.process, {
    aliases: configs.run.aliases,
    run: configs.run,
    repo: configs.repo,
    files,
    runConfigPath: files.run,
    goalDir: runtime.paths.goalDir,
  });
  const promptFindings = layerRequiredPromptFindings(
    configs,
    layers,
    prompts,
    processFilePath(files),
    effective.activeRefs,
  ).filter((finding) => finding.scope === "blocking");
  if (promptFindings.length > 0) throw new ConfigError(promptFindings);
  return prompts;
}

/**
 * Re-reads every layer via reloadTarget/reloadBundle, validates and swaps
 * runtime state, and compares the semaphore maxima before and after the
 * reload (no pool carried).
 */
function reloadNow(runtime: KernelRuntime): SemaphoreMaximaSnapshot {
  const target = reloadTarget(runtime);
  const configs = reloadBundle(runtime, target);
  const prompts = validatedReloadPrompts(runtime, target, configs);
  const snapshot = semaphoreSnapshotAcrossReload(runtime.configs, configs);
  runtime.configs = configs;
  runtime.limits = toLimits(configs);
  runtime.prompts = prompts;
  return snapshot;
}

/**
 * Reloads config layers before the turn resolves its target, so an alias edit
 * lands on the same turn it is read instead of one turn late: every non-flow
 * turn resolves its target through `resolveTurn` after its caller read the
 * prompt and alias, so the reload must run first. True when the running
 * config moved; an invalid edit keeps the running config, warns and sends the
 * episode's one outbox message here, leaving hashes stale so the turn's async
 * reload still fires to record it.
 */
export function reloadConfigsIfChanged(runtime: KernelRuntime): boolean {
  const current = changedLayerHashes(runtime);
  if (!current) return false;
  try {
    const snapshot = reloadNow(runtime);
    const queue = pendingConfigReloads.get(runtime);
    if (queue) {
      queue.push(snapshot);
    } else {
      pendingConfigReloads.set(runtime, [snapshot]);
    }
    pendingConfigFailures.delete(runtime);
    return true;
  } catch (err) {
    // Unloadable: report on this path too (warn + the episode's one outbox
    // message), once per distinct content; hashes stay stale so the turn's
    // maybeReloadConfigs re-attempts and records it under the turn's meta.
    const key = hashKey(current);
    if (pendingConfigFailures.get(runtime)?.key !== key) {
      pendingConfigFailures.set(runtime, { key });
      const text = unloadableConfigText(err);
      logger.warn(`[factory] ${text}`);
      writeConfigOutboxSync(runtime, text);
    }
    return false;
  }
}

/**
 * Reloads when the three layers' files changed since the running bundle
 * loaded. True when the running config moved; an invalid edit keeps it, sends
 * the episode's one outbox message when the sync path has not already, records
 * a warning, and hashes the invalid content so it reports once.
 */
export async function maybeReloadConfigs(
  runtime: KernelRuntime,
  meta: { iteration: number; slug?: string; round?: number },
): Promise<boolean> {
  await drainPendingReloadSuccesses(runtime, meta);
  const current = changedLayerHashes(runtime);
  if (!current) return false;
  try {
    const snapshot = reloadNow(runtime);
    pendingConfigFailures.delete(runtime);
    await recordReloadSuccess(runtime, meta, snapshot);
    return true;
  } catch (err) {
    runtime.configs.hashes = current;
    const text = unloadableConfigText(err);
    // A sync-side report for this same content already warned and sent the
    // outbox message; this path only records it, under the turn's meta.
    const reported =
      pendingConfigFailures.get(runtime)?.key === hashKey(current);
    pendingConfigFailures.delete(runtime);
    if (!reported) {
      logger.warn(`[factory] ${text}`);
      await runtime.store.mailbox.write(
        "outbox",
        CONFIG_RELOAD_OUTBOX,
        configOutboxBody(text),
      );
    }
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
