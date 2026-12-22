/**
 * Launch setup before the first turn: config and goal paths, the tmp/intent
 * refusals, the goal lock, the store and sessions, the harness set, the kernel
 * runtime and crash recovery. Everything here is one-shot; the iteration
 * loop never revisits it.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { acquireRunLock, type RunLockHandle } from "../cli/lock.js";
import { Repo } from "../core/git/repo.js";
import { logger } from "../core/logger.js";
import { reapLaunchProcesses } from "../core/seam-processes.js";
import { errorMessage } from "../core/text.js";
import type { Harness } from "../harness/types.js";
import { artifactLspConfigPath } from "./artifact-lsp.js";
import { waitForInFlightBaseChecks } from "./baseline-recheck.js";
import { makeCause } from "./cause.js";
import {
  configFilePaths,
  loadConfigs,
  packageRoot,
  resolveGoalRepos,
  resolveLaunchTarget,
  resolveStopFile,
  toLimits,
} from "./config.js";
import type { Finding } from "./findings.js";
import { loadInfraHandling } from "./infra-handling.js";
import { adjudicateRecoveryFailure } from "./launch-recovery-infra.js";
import {
  createLaunchScratchRoot,
  removeLaunchScratchRoot,
} from "./launch-scratch.js";
import type { LaunchSetup, PreparedLaunch } from "./launch-setup-types.js";
import {
  LaunchError,
  type LaunchResult,
  type RunGoalOptions,
} from "./launch-types.js";
import { migratePlanBulletSessions } from "./pm/plan-sessions.js";
import {
  acpxOptionFindings,
  DEFAULT_MIN_TMP_FREE_BYTES,
  PreflightError,
  type PreflightResult,
  pinBuildOf,
  pinRefusal,
  preflight,
  sameRepoMultiRepoFindings,
  sandboxFindings,
  tmpHeadroom,
} from "./preflight.js";
import { loadPrompts } from "./prompts.js";
import { loadPoolResets } from "./quota-pools.js";
import { scriptMeta } from "./record.js";
import { recoverLaunch } from "./recovery.js";
import {
  installRunLogTee,
  openRunLog,
  startRunLogHeartbeat,
} from "./run-log.js";
import { createLaunchSessions, reapAcpxSessions } from "./sessions.js";
import { createDrainController, type DrainController } from "./signals.js";
import { recordSlowFastMode } from "./slow-fast.js";
import { createArtifactStore } from "./store-backend.js";
import type { KernelRuntime, RepoConfig, SlowFastMode } from "./types.js";

export type { PreparedLaunch } from "./launch-setup-types.js";

/** The pin gate this launch runs under: the named build, or the running package when it is a pin. */
function pinRefusalFor(opts: RunGoalOptions): string | undefined {
  const build = opts.pinBuild ?? pinBuildOf(packageRoot);
  return build === undefined ? undefined : pinRefusal(build);
}

/** Audits an override in the run's records: the refusal and the operator's reason. */
async function recordPinOverride(
  store: KernelRuntime["store"],
  refusal: string,
  reason: string,
): Promise<void> {
  logger.warn(
    `[factory] ${refusal}; launching on the recorded override: ${reason}`,
  );
  await store.appendRecord(scriptMeta(0, "pin-gate-override"), {
    ok: true,
    cause: makeCause("note", `${refusal} Override reason: ${reason}`),
  });
}

/** Step of the script record that keeps one preflight probe warning for `factory status`. */
export const PREFLIGHT_WARNING_STEP = "preflight-warning";

/** The warning text: the alias, the leg and whether it is a primary. */
function warningText(w: PreflightResult["warnings"][number]): string {
  return `alias "${w.alias}" ${w.primary ? "primary" : "fallback"} leg ${w.leg}: ${w.message}`;
}

/** Reports probe warnings to the launch log and the preflight record; the chain stays as configured. */
async function reportWarnings(
  store: KernelRuntime["store"],
  warnings: PreflightResult["warnings"],
): Promise<void> {
  for (const w of warnings) {
    const text = warningText(w);
    logger.warn(`[factory] preflight warning: ${text}`);
    await store.appendRecord(scriptMeta(0, PREFLIGHT_WARNING_STEP), {
      ok: true,
      cause: makeCause("note", text),
    });
  }
}

/** Reports prompt contract findings waived by a launch override, so `factory status` lists each one. */
async function reportLaunchOverrides(
  store: KernelRuntime["store"],
  findings: Finding[],
  reason: string,
): Promise<void> {
  for (const finding of findings) {
    const text = `prompt contract override: ${finding.file}: ${finding.key}: ${finding.message} — override reason: ${reason}`;
    logger.warn(`[factory] ${text}`);
    await store.appendRecord(scriptMeta(0, PREFLIGHT_WARNING_STEP), {
      ok: true,
      cause: makeCause("note", text),
    });
  }
}

/** Reports healed task worktrees to the launch log and the preflight record. */
async function reportHeals(
  store: KernelRuntime["store"],
  healed: NonNullable<PreflightResult["healed"]>,
): Promise<void> {
  for (const heal of healed) {
    const text = `preflight healed task worktree "${heal.slug}": ${heal.priorState} -> "${heal.branch}" at ${heal.commit}`;
    logger.info(`[factory] ${text}`);
    await store.appendRecord(
      scriptMeta(0, "worktree-heal", { slug: heal.slug }),
      {
        ok: true,
        cause: makeCause("note", text),
      },
    );
  }
}

/** Config, goal paths and the tmp-headroom refusal; the intent refusal is in openStore. */
function resolveLaunch(opts: RunGoalOptions): LaunchSetup {
  const target = resolveLaunchTarget(opts.repo);
  const configs = loadConfigs(target, {
    iterations: opts.iterations,
    planCheckRounds: opts.planCheckRounds,
    wallMinutes: opts.wallMinutes,
    usd: opts.usd,
    subscriptionUse: opts.subscriptionUse,
    onInfra: opts.onInfra,
    runConfigPath: opts.runConfigPath,
  });
  const { paths, repoPaths } = resolveGoalRepos(configs, target, opts.goal);
  // First: everything below writes to disk, and a full tmp filesystem must
  // read as infrastructure loss, not as a failure of the work.
  const headroom = tmpHeadroom(
    os.tmpdir(),
    fs.statfsSync,
    toLimits(configs).minTmpFreeBytes ?? DEFAULT_MIN_TMP_FREE_BYTES,
  );
  if (!headroom.ok) throw new LaunchError(headroom.cause);
  return { target, repoRoot: target.root, configs, paths, repoPaths };
}

async function openStore(
  opts: RunGoalOptions,
  setup: LaunchSetup,
): Promise<KernelRuntime["store"]> {
  const { paths, configs } = setup;
  const store = createArtifactStore(paths, configs.process.taskTypes);
  const intentPath = path.join(paths.goalDir, "intent.md");
  // A separate artifact repository may have to be cloned before its intent can
  // be read; every other backend keeps the old check-before-layout order, so a
  // mistyped goal creates nothing.
  if (paths.artifacts.backend === "git-repo") await store.ensureLayout();
  if (!fs.existsSync(intentPath)) {
    throw new LaunchError(`goal "${opts.goal}" has no intent: ${intentPath}`);
  }
  await store.ensureLayout();
  return store;
}

/** The injected harnesses, or the factory's, which owns the launch session dir. */
async function buildHarnesses(
  opts: RunGoalOptions,
  setup: LaunchSetup,
  sessionDir: string,
): Promise<Record<string, Harness>> {
  if (opts.harnesses) return opts.harnesses;
  if (!opts.harnessFactory) return {};
  const { configs } = setup;
  // The acpx adapter refuses a malformed `args`/`env` when constructed, and
  // that happens before pre-flight; report the same shape as a finding so the
  // operator sees the config key instead of a constructor stack.
  const optionFindings = acpxOptionFindings(
    configs.run.harnesses,
    (configs.files ?? configFilePaths(setup.target)).run,
  );
  if (optionFindings.length > 0) throw new PreflightError(optionFindings);
  return opts.harnessFactory({
    sessionDir,
    recordsRoot: setup.paths.recordsRoot,
    scouts: configs.run.scouts
      ? {
          id: configs.run.scouts.model,
          ...(configs.run.scouts.effort
            ? { effort: configs.run.scouts.effort }
            : {}),
        }
      : undefined,
    harnesses: configs.run.harnesses,
    retention: configs.run.sessions.retention,
    ...(configs.run.lsp
      ? { lsp: { config: artifactLspConfigPath(setup.paths.goalDir) } }
      : {}),
    ...(configs.run.sandbox ? { sandbox: configs.run.sandbox } : {}),
  });
}

/** One Repo per goal path, same order (the manifest repo first). */
export function repoInstances(
  repoPaths: KernelRuntime["repoPaths"],
  identity: RepoConfig["identity"],
): readonly Repo[] {
  return repoPaths.map(
    (entry) =>
      new Repo({
        mainRoot: entry.repoRoot,
        worktreeRoot: entry.worktreeRoot,
        identity,
      }),
  );
}

async function buildRuntime(
  opts: RunGoalOptions,
  setup: LaunchSetup,
  store: KernelRuntime["store"],
  harnesses: Record<string, Harness>,
  checked: PreflightResult,
  slowFastMode: SlowFastMode,
  signals: DrainController,
): Promise<KernelRuntime> {
  const { target, configs, paths, repoPaths } = setup;
  const repos = repoInstances(repoPaths, configs.repo.identity);
  return {
    target,
    paths,
    configs,
    repo: repos[0]!,
    repos,
    repoPaths,
    store,
    harnesses: new Map(Object.entries(harnesses)),
    prompts: loadPrompts(configs.process, target, {
      aliases: configs.run.aliases,
      run: configs.run,
      repo: configs.repo,
      goalDir: paths.goalDir,
      runConfigPath: configs.files?.run,
    }),
    limits: toLimits(configs),
    exhaustedPools: await loadPoolResets(paths),
    failedTiers: new Map(),
    infraHandling: await loadInfraHandling(paths.recordsDir),
    priceSource: opts.priceSource,
    slowFastMode,
    now: opts.now,
    sleep: opts.sleep,
    signals,
    launchStartedAt: (opts.now ?? Date.now)(),
    stopFile: resolveStopFile(
      target.root,
      paths.goalDir,
      opts.stopFile,
      configs.run.stopFile,
    ),
  };
}

interface LaunchLock {
  signals: DrainController;
  uninstall: (() => void) | undefined;
  lock: RunLockHandle;
}

/**
 * Backstop after a stale goal-lock takeover. The takeover itself reaped the
 * prior launch's ledgered groups; this covers strays it never ledgered by the
 * dead launch's seam marker, wherever they sit. A lock from an older pin
 * recorded no launch id, so only its ledger applies.
 */
export async function reapTakeoverBackstop(
  previousLaunchId: string | undefined,
): Promise<void> {
  if (previousLaunchId !== undefined) {
    await reapLaunchProcesses(previousLaunchId);
  }
}

/** The goal lock; a concurrent launch of the same goal is refused, never shared. */
export async function acquireLaunchLock(
  opts: RunGoalOptions,
  setup: LaunchSetup,
): Promise<LaunchLock> {
  const signals = opts.signals ?? createDrainController();
  const uninstall = opts.signals ? undefined : signals.install();
  let lock: RunLockHandle | null;
  try {
    lock = acquireRunLock(setup.target.root, `goal-${opts.goal}`, {
      runtimeDir: path.join(setup.paths.worktreeRoot, ".factory-runtime"),
    });
  } catch (err) {
    // A throw before the handle exists still uninstalls the handlers
    // installed for it.
    uninstall?.();
    throw err;
  }
  if (!lock) {
    uninstall?.();
    throw new LaunchError(
      `goal "${opts.goal}" is already running in another process`,
    );
  }
  if (lock.tookOver) {
    try {
      await reapTakeoverBackstop(lock.previousLaunchId);
    } catch (err) {
      lock.releasePreservingPrior();
      uninstall?.();
      throw err;
    }
  }
  return { signals, uninstall, lock };
}

/**
 * Crash recovery; any exception is a kernel exception once the runtime exists,
 * so it reaches the infra agent instead of escaping the launch.
 */
export async function recoverOrInfra(
  runtime: KernelRuntime,
  opts: RunGoalOptions,
  interrupted: number,
): Promise<LaunchResult | undefined> {
  try {
    await recoverLaunch(runtime);
    return undefined;
  } catch (err) {
    return adjudicateRecoveryFailure(runtime, opts, interrupted, err);
  }
}

/** Everything a launch needs before its first turn, including the goal lock. */
export async function prepareLaunch(
  opts: RunGoalOptions,
): Promise<PreparedLaunch> {
  const setup = resolveLaunch(opts);
  return prepareRun(opts, setup);
}

/**
 * Writes the terminal log line, then runs the steps in reverse order. Every
 * step runs even when the line or an earlier step throws, and the first
 * failure is rethrown after the teardown completes.
 */
function finishLaunch(steps: Array<() => void>): void {
  let firstError: unknown;
  try {
    logger.info("[factory] launch ended");
  } catch (err) {
    firstError = err;
  }
  while (steps.length > 0) {
    const step = steps.pop()!;
    try {
      step();
    } catch (err) {
      if (firstError === undefined) firstError = err;
    }
  }
  if (firstError !== undefined) throw firstError;
}

/** Pre-flight and launch setup; harness probes run through the configured sandbox. */
async function prepareRun(
  opts: RunGoalOptions,
  setup: LaunchSetup,
): Promise<PreparedLaunch> {
  const refusal = pinRefusalFor(opts);
  const override = opts.pinGateOverride?.trim();
  if (refusal !== undefined && override === undefined)
    throw new LaunchError(refusal);
  // The lock and its signal handlers come first: a concurrent launch of the
  // same goal fails here, before any store, session or run-log write, and a
  // signal during pre-flight drains through the normal cleanup path.
  const { signals, uninstall, lock } = await acquireLaunchLock(opts, setup);
  const teardown: Array<() => void> = [];
  const basePromises: Array<Promise<unknown>> = [];
  let finishPromise: Promise<void> | undefined;
  const finish = (): Promise<void> => {
    finishPromise ??= (async (): Promise<void> => {
      try {
        await Promise.allSettled([
          ...basePromises,
          waitForInFlightBaseChecks(setup.paths.goalDir),
        ]);
      } finally {
        finishLaunch(teardown);
      }
    })();
    return finishPromise;
  };
  teardown.push(() => uninstall?.());
  teardown.push(() => lock.release());
  try {
    const files = setup.configs.files ?? configFilePaths(setup.target);
    const earlyFindings = [
      ...sandboxFindings(setup.configs, files.run),
      ...sameRepoMultiRepoFindings(setup.configs, files.repo),
    ];
    if (earlyFindings.length > 0) throw new PreflightError(earlyFindings);
    const store = await openStore(opts, setup);
    // Session handles move out of a pre-split goal.
    await migratePlanBulletSessions(store);
    const sessions = await createLaunchSessions(
      setup.paths.sessionsDir,
      opts.goal,
      setup.configs.run.sessions.keepRuns,
      { repo: setup.target.root },
    );
    const scratch = createLaunchScratchRoot(
      setup.paths.worktreeRoot,
      opts.goal,
      sessions.launchId,
    );
    teardown.push(() => removeLaunchScratchRoot(scratch));
    // The goal exists, so the launch's own file may: one log per launch, opened
    // before any line can print. A mistyped goal never reaches this file.
    const runLog = openRunLog(setup.paths.recordsDir, sessions.launchId);
    teardown.push(installRunLogTee(runLog));
    teardown.push(startRunLogHeartbeat(runLog, opts.runLogHeartbeatMs));
    logger.info(`[factory] run log: ${runLog.path}`);
    await reapAcpxSessions(setup.configs.run.sessions, opts);
    if (refusal !== undefined && override !== undefined)
      await recordPinOverride(store, refusal, override);
    const slowFastMode = await recordSlowFastMode(store, setup.configs.run);
    const harnesses = await buildHarnesses(opts, setup, sessions.dir);
    const checked = await preflight({
      configs: setup.configs,
      target: setup.target,
      paths: setup.paths,
      repoPaths: setup.repoPaths,
      store,
      harnesses: new Map(Object.entries(harnesses)),
      binaries: opts.binaries,
      catalog: opts.modelCatalog,
      baseGates: opts.baseGates,
      ...(override !== undefined ? { launchOverride: override } : {}),
    });
    if (checked.base) basePromises.push(checked.base);
    if (checked.bases) basePromises.push(checked.bases);
    await reportWarnings(store, checked.warnings);
    await reportHeals(store, checked.healed ?? []);
    if (checked.overridden?.length)
      await reportLaunchOverrides(store, checked.overridden, override ?? "");
    const runtime = await buildRuntime(
      opts,
      setup,
      store,
      harnesses,
      checked,
      slowFastMode,
      signals,
    );
    return {
      setup,
      store,
      runtime,
      signals,
      slowFastMode,
      finish,
    };
  } catch (err) {
    try {
      await finish();
    } catch (teardownError) {
      logger.warn(`[factory] teardown failed: ${errorMessage(teardownError)}`);
    }
    throw err;
  }
}
