/** In-flight base checks and the in-run recheck of an infra baseline. */

import fs from "node:fs";
import { git } from "../core/git/exec.js";
import { logger } from "../core/logger.js";
import type { HostPlatform } from "../core/os/types.js";
import { effectivePlatform } from "./baseline-reuse.js";
import { BASELINE_INFRA_STEP, latestBaseRecord } from "./baseline-state.js";
import type {
  BaselineRecheckRequest,
  BaselineRecheckScan,
  BaselineResult,
} from "./baseline-types.js";
import { repositoryId } from "./config/paths.js";
import { resolveGoalFollowTarget } from "./goal-base.js";
import type { GoalPaths, StepRecord } from "./types.js";

export async function resolveBaseCommit(
  repoRoot: string,
  baseBranch: string,
): Promise<string | undefined> {
  if (!fs.existsSync(repoRoot)) return undefined;
  const res = await git(
    repoRoot,
    ["rev-parse", "--verify", "--quiet", `refs/heads/${baseBranch}`],
    {
      allowFail: true,
    },
  );
  return res.code === 0 ? res.stdout.trim() : undefined;
}

const inFlightBaseChecks = new Map<string, Promise<BaselineResult>>();

/**
 * Placeholder checks that only waiters scan; tracked callers never receive
 * them, so they carry no `BaselineResult`.
 */
const pendingBaseChecks = new Map<string, Promise<void>>();

/** The registry key for one base check: goal, repo, root, branch and commit. */
export function baseCheckKey(
  goalDir: string,
  repoRoot: string,
  baseBranch: string,
  commit: string,
  repo?: string,
  goalCheckout?: string,
  platform?: HostPlatform,
): string {
  return [
    goalDir,
    repo ?? "",
    repoRoot,
    baseBranch,
    commit,
    goalCheckout ?? "",
    effectivePlatform(platform),
  ].join("\0");
}

/**
 * Runs `run` unless an identical base check is already in flight, in which
 * case its promise is shared. The entry is removed when the check settles.
 */
export function trackedBaseCheck(
  key: string,
  run: () => Promise<BaselineResult>,
): Promise<BaselineResult> {
  const existing = inFlightBaseChecks.get(key);
  if (existing) return existing;
  const promise = run();
  inFlightBaseChecks.set(key, promise);
  const cleanup = (): void => {
    if (inFlightBaseChecks.get(key) === promise) inFlightBaseChecks.delete(key);
  };
  void promise.then(cleanup, cleanup);
  return promise;
}

let pendingBaseCheckSeq = 0;

/**
 * Registers a placeholder for a base check whose tracked promise registers
 * only after git resolution, so waiters never scan in the gap (e.g. between
 * repos). Returns an idempotent settle function resolving the deferred.
 */
export function beginPendingBaseCheck(
  goalDir: string,
  repo?: string,
  repoRoot?: string,
): () => void {
  const key = [
    goalDir,
    repo ?? "",
    `pending-${++pendingBaseCheckSeq}`,
    repoRoot ?? "",
  ].join("\0");
  let resolveDeferred: (() => void) | undefined;
  const promise = new Promise<void>((resolve) => {
    resolveDeferred = resolve;
  });
  pendingBaseChecks.set(key, promise);
  const cleanup = (): void => {
    if (pendingBaseChecks.get(key) === promise) pendingBaseChecks.delete(key);
  };
  void promise.then(cleanup, cleanup);
  let settled = false;
  return (): void => {
    if (settled) return;
    settled = true;
    resolveDeferred?.();
  };
}

/** Promises in `checks` whose key names this goal (and repo, when named). */
function matchingPromises<T>(
  checks: ReadonlyMap<string, Promise<T>>,
  goalDir: string,
  repo?: string,
): Promise<T>[] {
  const pending: Promise<T>[] = [];
  for (const [key, promise] of checks) {
    const [keyGoalDir, keyRepo] = key.split("\0");
    if (keyGoalDir === goalDir && (repo === undefined || keyRepo === repo)) {
      pending.push(promise);
    }
  }
  return pending;
}

/** Settles when no base check for this goal (and repo, when named) is in flight. */
export async function waitForInFlightBaseChecks(
  goalDir: string,
  repo?: string,
): Promise<void> {
  for (;;) {
    const pending = [
      ...matchingPromises(inFlightBaseChecks, goalDir, repo),
      ...matchingPromises(pendingBaseChecks, goalDir, repo),
    ];
    if (pending.length === 0) return;
    await Promise.allSettled(pending);
  }
}

/** Whether any repo's latest base record is an infra (could-not-run) baseline. */
export function hasInfraBaseline(
  records: readonly StepRecord[],
  repoPaths: readonly GoalPaths[],
): boolean {
  const multi = repoPaths.length > 1;
  return repoPaths.some((repoPath) => {
    const repo = multi ? repositoryId(repoPath.repoRoot) : undefined;
    return latestBaseRecord(records, repo)?.step === BASELINE_INFRA_STEP;
  });
}

const BASE_RECHECK_BASE_DELAY_MS = 5 * 60_000;
const BASE_RECHECK_MAX_DELAY_MS = 30 * 60_000;

function baseRecheckDelayMs(failures: number): number {
  return Math.min(
    BASE_RECHECK_MAX_DELAY_MS,
    BASE_RECHECK_BASE_DELAY_MS * 2 ** failures,
  );
}

interface BaselineRecheckState {
  pin?: string;
  failures: number;
  nextAttemptAt: number;
  starting?: boolean;
  inFlight?: Promise<BaselineResult>;
}

const baselineRecheckStates = new Map<string, BaselineRecheckState>();

/**
 * Claims the recheck state for a key synchronously: skipped when an attempt
 * is starting/in flight or the pinned commit is not yet due. A claimed state
 * has `starting` set before any await.
 */
function claimRecheckState(
  key: string,
  now: () => number,
): BaselineRecheckState | undefined {
  let state = baselineRecheckStates.get(key);
  if (state?.starting || state?.inFlight) return undefined;
  if (state?.pin !== undefined && now() < state.nextAttemptAt) return undefined;
  if (!state) {
    state = { failures: 0, nextAttemptAt: 0 };
    baselineRecheckStates.set(key, state);
  }
  state.starting = true;
  return state;
}

/**
 * One recheck attempt against the claimed state: re-gates only while the
 * latest base record is still infra, logs the outcome, and backs off or
 * clears the state on still-infra/trusted respectively.
 */
async function runDueRecheck(
  request: BaselineRecheckRequest,
  claimed: BaselineRecheckState,
  key: string,
): Promise<BaselineResult | undefined> {
  const { configs, store, repoRoot, baseBranch, commit, repo, goalCheckout } =
    request;
  const now = request.now ?? Date.now;
  try {
    const records = request.records ?? (await store.listRecords());
    const latest = latestBaseRecord(records, repo);
    if (!latest || latest.step !== BASELINE_INFRA_STEP || !latest.base) {
      baselineRecheckStates.delete(key);
      return undefined;
    }
    if (claimed.pin !== latest.base) {
      claimed.failures = 0;
      claimed.nextAttemptAt = 0;
      claimed.pin = latest.base;
    }
    if (now() < claimed.nextAttemptAt) return undefined;
    const runPromise = request.runCheck(
      configs,
      store,
      repoRoot,
      baseBranch,
      commit,
      repo,
      goalCheckout,
    );
    claimed.inFlight = runPromise;
    const result = await runPromise;
    logger.info(
      `[factory] base "${baseBranch}" at ${result.commit} re-checked: ${result.infra ? "still could not run" : result.ok ? "green" : "red"}`,
    );
    if (result.infra) {
      claimed.pin = result.commit;
      claimed.nextAttemptAt = now() + baseRecheckDelayMs(claimed.failures);
      claimed.failures += 1;
    } else {
      baselineRecheckStates.delete(key);
    }
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    claimed.pin = claimed.pin ?? commit;
    claimed.nextAttemptAt = now() + baseRecheckDelayMs(claimed.failures);
    claimed.failures += 1;
    logger.info(
      `[factory] base "${baseBranch}" at ${claimed.pin} re-checked: still could not run (${message})`,
    );
    return undefined;
  }
}

/**
 * Starts an in-run recheck of an infra baseline when one is due. The claim
 * is synchronous via `starting`: a concurrent caller is skipped, as is a
 * caller whose pinned commit is not yet due for its backoff. The async body
 * re-reads the records and only re-gates while the latest base record is
 * still `baseline-infra` for the pinned commit.
 */
export function maybeStartBaselineRecheck(
  request: BaselineRecheckRequest,
): Promise<BaselineResult | undefined> | undefined {
  const key = [request.store.goalDir, request.repo ?? ""].join("\0");
  const claimed = claimRecheckState(key, request.now ?? Date.now);
  if (!claimed) return undefined;
  const settlePending = beginPendingBaseCheck(
    request.store.goalDir,
    request.repo,
    request.repoRoot,
  );
  return (async (): Promise<BaselineResult | undefined> => {
    try {
      return await runDueRecheck(request, claimed, key);
    } finally {
      settlePending();
      claimed.starting = undefined;
      claimed.inFlight = undefined;
    }
  })();
}

const baselineRecheckScans = new Set<string>();

/** The branch and commit a repo's recheck gates: its follow target, else its integration head. */
async function resolveRecheckTarget(
  scan: BaselineRecheckScan,
  repoPath: GoalPaths,
): Promise<{ branch: string; commit: string } | undefined> {
  const { repoRoot, goalCheckout, integrationBranch } = repoPath;
  const follow = await resolveGoalFollowTarget(
    repoRoot,
    goalCheckout,
    integrationBranch,
    scan.configs.repo.baseBranch,
  );
  if (follow) return follow;
  const commit = await resolveBaseCommit(repoRoot, integrationBranch);
  return commit ? { branch: integrationBranch, commit } : undefined;
}

/** Starts this repo's recheck when one is due and waits for that attempt to settle. */
async function recheckRepo(
  scan: BaselineRecheckScan,
  repoPath: GoalPaths,
  multi: boolean,
): Promise<void> {
  const repo = multi ? repositoryId(repoPath.repoRoot) : undefined;
  const settlePending = beginPendingBaseCheck(
    scan.store.goalDir,
    repo,
    repoPath.repoRoot,
  );
  try {
    const target = await resolveRecheckTarget(scan, repoPath);
    if (!target) return;
    const started = maybeStartBaselineRecheck({
      configs: scan.configs,
      store: scan.store,
      repoRoot: repoPath.repoRoot,
      baseBranch: target.branch,
      commit: target.commit,
      ...(repo === undefined ? {} : { repo }),
      goalCheckout: repoPath.goalCheckout,
      ...(scan.records === undefined ? {} : { records: scan.records }),
      ...(scan.now === undefined ? {} : { now: scan.now }),
      runCheck: scan.runCheck,
    });
    if (started) await started;
  } finally {
    settlePending();
  }
}

/**
 * Scans every repo for an infra baseline and starts any due recheck. At most
 * one scan runs per goal; a scan whose recheck is still in flight settles
 * only with that attempt.
 */
export async function maybeStartBaselineRechecks(
  scan: BaselineRecheckScan,
): Promise<void> {
  if (baselineRecheckScans.has(scan.store.goalDir)) return;
  baselineRecheckScans.add(scan.store.goalDir);
  try {
    const multi = scan.repoPaths.length > 1;
    for (const repoPath of scan.repoPaths) {
      await recheckRepo(scan, repoPath, multi);
    }
  } finally {
    baselineRecheckScans.delete(scan.store.goalDir);
  }
}
