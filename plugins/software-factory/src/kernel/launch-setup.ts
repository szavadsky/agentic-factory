/**
 * Launch setup before the first turn: config and goal paths, the tmp/intent
 * refusals, the goal lock, the store and sessions, the harness set, the kernel
 * runtime and crash recovery. Everything here is one-shot; the iteration
 * loop never revisits it.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { acquireRunLock, type RunLockHandle } from "./lock.js";
import { Repo } from "../core/git/repo.js";
import { logger } from "../core/logger.js";
import { runInSandbox } from "../core/sandbox.js";
import { reapLaunchProcesses } from "../core/seam-processes.js";
import { errorMessage } from "../core/text.js";
import { acpxOptionProblems } from "../harness/acpx/options.js";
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
import { reclaimScratchForLaunchHeadroom } from "./owner-only-faults.js";
import { migratePlanBulletSessions } from "./pm/plan-sessions.js";
import { effectiveFlow } from "./preflight/effective.js";
import {
  acpxOptionFindings,
  DEFAULT_MIN_TMP_FREE_BYTES,
  findingWarning,
  PreflightError,
  type PreflightResult,
  pinBuildOf,
  pinFinding,
  preflight,
  promptWarning,
  sandboxFindings,
} from "./preflight.js";
import { retryPreflightAuthProbes } from "./preflight-fault-retry.js";
import {
  reportPreflightPass,
  reportRefusal,
  reportWarnings,
} from "./preflight-records.js";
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
function pinFindingFor(opts: RunGoalOptions): ReturnType<typeof pinFinding> {
  const build = opts.pinBuild ?? pinBuildOf(packageRoot);
  return build === undefined ? undefined : pinFinding(build);
}

/** The warning text: the alias, the leg and whether it is a primary. */
function warningText(w: PreflightResult["warnings"][number]): string {
  return `alias "${w.alias}" ${w.primary ? "primary" : "fallback"} leg ${w.leg}: ${w.message}`;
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
  // read as infrastructure loss, not as a failure of the work. Reclaim any
  // abandoned temp dirs and stale launch scratch roots before refusing.
  const minFreeBytes =
    toLimits(configs).minTmpFreeBytes ?? DEFAULT_MIN_TMP_FREE_BYTES;
  const headroom = reclaimScratchForLaunchHeadroom({
    tmpdir: os.tmpdir(),
    minFreeBytes,
    repoRoot: target.root,
    worktreeRoot: paths.worktreeRoot,
    goal: opts.goal,
  });
  if (headroom.status === "blocked") throw new LaunchError(headroom.cause);
  const warnings = headroom.status === "uncertain" ? [headroom.warning] : [];
  return {
    target,
    repoRoot: target.root,
    configs,
    paths,
    repoPaths,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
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
  slowFastMode: SlowFastMode,
): Promise<Record<string, Harness>> {
  if (opts.harnesses) return opts.harnesses;
  if (!opts.harnessFactory) return {};
  const { configs } = setup;
  const files = configs.files ?? configFilePaths(setup.target);
  const needed = new Set(effectiveFlow(configs, slowFastMode).needed.keys());
  // The acpx adapter refuses a malformed `args`/`env`/`envAppend` when
  // constructed, before pre-flight: malformed options that stop a needed role
  // refuse, so the operator sees the config key instead of a constructor
  // stack, while unneeded malformed entries are left unregistered.
  const optionFindings = acpxOptionFindings(
    configs.run.harnesses,
    configs.run.aliases,
    needed,
    files.run,
  );
  const blockingFindings = optionFindings.filter(
    (finding) => finding.scope === "blocking",
  );
  if (blockingFindings.length > 0) throw new PreflightError(blockingFindings);
  const harnesses = Object.fromEntries(
    Object.entries(configs.run.harnesses ?? {}).filter(
      ([, entry]) =>
        !entry.acpx ||
        acpxOptionProblems(entry.options).every(
          (problem) => problem.kind !== "shape",
        ),
    ),
  );
  return opts.harnessFactory({
    sessionDir,
    harnesses,
    retention: configs.run.sessions.retention,
    ...(configs.run.lsp
      ? { lsp: { config: artifactLspConfigPath(setup.paths.goalDir) } }
      : {}),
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
  return runInSandbox(setup.configs.run.sandbox, () => prepareRun(opts, setup));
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

/** Pre-flight and launch setup; harness probes run through the configured wrapper. */
async function prepareRun(
  opts: RunGoalOptions,
  setup: LaunchSetup,
): Promise<PreparedLaunch> {
  const pin = pinFindingFor(opts);
  if (pin?.refuses) throw new LaunchError(pin.message);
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
  let store: KernelRuntime["store"] | undefined;
  try {
    const files = setup.configs.files ?? configFilePaths(setup.target);
    const opened = await openStore(opts, setup);
    store = opened;
    const earlyFindings = sandboxFindings(setup.configs, files.run).filter(
      (finding) => finding.scope === "blocking",
    );
    if (earlyFindings.length > 0) throw new PreflightError(earlyFindings);
    // Session handles move out of a pre-split goal.
    await migratePlanBulletSessions(opened);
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
    if (pin) await reportWarnings(opened, [pin.message]);
    if (setup.warnings) await reportWarnings(opened, setup.warnings);
    await reapAcpxSessions(setup.configs.run.sessions, opts);
    const slowFastMode = await recordSlowFastMode(opened, setup.configs.run);
    const harnesses = await buildHarnesses(
      opts,
      setup,
      sessions.dir,
      slowFastMode,
    );
    const checked = await preflight({
      configs: setup.configs,
      target: setup.target,
      paths: setup.paths,
      repoPaths: setup.repoPaths,
      store: opened,
      harnesses: new Map(Object.entries(harnesses)),
      binaries: opts.binaries,
      baseGates: opts.baseGates,
      slowFastMode,
      signal: signals.signal,
    });
    if (checked.base) basePromises.push(checked.base);
    if (checked.bases) basePromises.push(checked.bases);
    await reportPreflightPass(opened);
    await reportWarnings(opened, [
      ...(checked.findingWarnings ?? []).map(findingWarning),
      ...checked.warnings.map(warningText),
      ...(checked.promptFindings ?? []).map(promptWarning),
    ]);
    await reportHeals(opened, checked.healed ?? []);
    const runtime = await buildRuntime(
      opts,
      setup,
      opened,
      harnesses,
      slowFastMode,
      signals,
    );
    await retryPreflightAuthProbes(runtime, checked.warnings);
    return {
      setup,
      store: opened,
      runtime,
      signals,
      slowFastMode,
      finish,
    };
  } catch (err) {
    if (store !== undefined && err instanceof PreflightError) {
      try {
        await reportRefusal(store, err);
      } catch (refusalError) {
        logger.warn(
          `[factory] preflight refusal record failed: ${errorMessage(refusalError)}`,
        );
      }
    }
    try {
      await finish();
    } catch (teardownError) {
      logger.warn(`[factory] teardown failed: ${errorMessage(teardownError)}`);
    }
    throw err;
  }
}
