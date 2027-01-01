import path from "node:path";
import type { CheckResult } from "../core/checks/types.js";
import { isAncestor } from "../core/git/commit.js";
import { logger } from "../core/logger.js";
import type { HostPlatform } from "../core/os/types.js";
import type { BaselineResult } from "./baseline-types.js";
import { fastGates } from "./slow-fast.js";

export {
  BASE_GATES_NOT_RECORDED,
  baselineVerdictNote,
  formatBaseGates,
  preexistingRed,
  recordedBaseGates,
  recordedGoalStart,
  unrunGateLines,
  withUnrunGates,
} from "./baseline-state.js";

import { runBaseGates } from "./baseline-gates.js";
import { baseCheckKey, trackedBaseCheck } from "./baseline-recheck.js";
import {
  baselineScratchPath,
  commitTree,
  judgedOnPlatform,
  recordJudgedBase,
} from "./baseline-reuse.js";
import { BASELINE_INFRA_STEP } from "./baseline-state.js";
import { devCicdGateCatalog } from "./dev-cicd-gates.js";
import { recordGoalGateRun } from "./gate-identity-ledger.js";
import {
  isAdvisoryCheck,
  isIncompleteGateEvidence,
  isInfraCheck,
  isStaleGateCheck,
} from "./gate-predicates.js";
import { judgedChecks, judgedGates, judgedReusedSource } from "./gate-tree.js";
import { resolveBaseCommit } from "./goal-base.js";
import { resolveGates } from "./infra.js";
import {
  extractTimingConcerns,
  timingConcernOutcome,
} from "./timing-concerns.js";
import type {
  ArtifactStore,
  ConfigBundle,
  GateConfig,
  RecordStart,
  StepRecord,
} from "./types.js";

export type { BaseGateState, BaselineResult } from "./baseline-types.js";

function baselineRecord(
  records: readonly StepRecord[],
  commit: string,
  repo?: string,
): StepRecord | undefined {
  return records
    .filter(
      (r) =>
        r.step === "baseline" &&
        r.actor === "script" &&
        r.base === commit &&
        r.endedAt &&
        (repo === undefined ? r.repo === undefined : r.repo === repo),
    )
    .sort((a, b) => b.seq - a.seq)[0];
}

/** The commit and branch the follow lands on, plus base when it must merge. */
interface BaseTarget {
  target: string;
  targetBranch: string;
  mergeFrom: string | undefined;
}

/** Resolves the integration head the follow produces from base and commit. */
async function baseTarget(
  repoRoot: string,
  baseBranch: string,
  commit: string,
  integrationBranch: string,
): Promise<BaseTarget> {
  const integrationCommit = await resolveBaseCommit(
    repoRoot,
    integrationBranch,
  );
  let target = commit;
  let targetBranch = baseBranch;
  // Set when the follow merges base into a divergent integration head: what
  // the follow produces depends on both refs, so gate their merge result.
  let mergeFrom: string | undefined;
  if (
    integrationCommit &&
    !(await isAncestor(repoRoot, integrationCommit, commit))
  ) {
    // The integration carries commits base lacks; the follow adds base to it,
    // by fast-forward when the integration only lags (target stays base's tip)
    // and by a merge otherwise.
    target = integrationCommit;
    targetBranch = integrationBranch;
    if (!(await isAncestor(repoRoot, commit, integrationCommit)))
      mergeFrom = commit;
  }
  return { target, targetBranch, mergeFrom };
}

/** The reusable baseline record for this target, or undefined when stale. */
function reusableBaseline(
  records: readonly StepRecord[],
  target: string,
  mergeFrom: string | undefined,
  repo?: string,
  gates: readonly GateConfig[] = [],
): StepRecord | undefined {
  // A merge preview is a function of base too, so a record keyed by the
  // integration commit alone may predate the base it was gated with; a tree
  // whose gates are judged from other runs likewise needs a full gate match.
  // A record from before run roots were stored is stale, and a record whose
  // failure identity is incomplete cannot be inherited: all are re-gated.
  if (mergeFrom) return undefined;
  const found = baselineRecord(records, target, repo);
  if (
    !found ||
    (found.checks ?? []).some(
      (check) => isStaleGateCheck(check) || isIncompleteGateEvidence(check),
    )
  )
    return undefined;
  if (gates.length === 0) return found;
  if (found.tree === undefined) return undefined;
  return judgedGates(gates, [found], found.tree, { reuse: "any" }).length ===
    gates.length
    ? found
    : undefined;
}

/** The wall a base-gate run occupied, stamped onto its record. */
interface BaselineWall {
  startedAt: string;
  wallMs: number;
  /** The judged tree; absent for a merge preview, whose tree the scratch builds. */
  tree?: string;
}

/** Records a baseline that could not run as infra and warns, never red. */
async function recordInfraBase(
  store: ArtifactStore,
  target: string,
  described: string,
  checks: CheckResult[],
  infraChecks: CheckResult[],
  wall: BaselineWall,
  repo?: string,
  platform?: HostPlatform,
): Promise<BaselineResult> {
  const timing = extractTimingConcerns(checks);
  await store.appendRecord(
    {
      iteration: 0,
      step: BASELINE_INFRA_STEP,
      round: 1,
      actor: "script",
      base: target,
      ...(repo === undefined ? {} : { repo }),
      ...(platform === undefined ? {} : { platform }),
      startedAt: wall.startedAt,
    },
    {
      ok: false,
      checks: timing.markedChecks,
      wallMs: wall.wallMs,
      ...(wall.tree !== undefined ? { tree: wall.tree } : {}),
      ...timingConcernOutcome(timing.concerns),
    },
  );
  logger.warn(
    [
      `[factory] ${described} could not be checked; not recorded as red, re-checked in-run.`,
      ...infraChecks.map((c) => `  ${c.name}: ${c.summary}`),
    ].join("\n"),
  );
  return {
    commit: target,
    ok: false,
    checks: timing.markedChecks,
    fresh: true,
    infra: true,
    ...(repo === undefined ? {} : { repo }),
  };
}

/** Records a base-gate run and warns once when it is red. */
async function recordBaseResult(
  store: ArtifactStore,
  target: string,
  described: string,
  checks: CheckResult[],
  wall: BaselineWall,
  repo?: string,
  platform?: HostPlatform,
): Promise<boolean> {
  const timing = extractTimingConcerns(checks);
  const ok = timing.markedChecks.every((c) => c.ok || isAdvisoryCheck(c));
  const meta: RecordStart = {
    iteration: 0,
    step: "baseline",
    round: 1,
    actor: "script",
    base: target,
    ...(repo === undefined ? {} : { repo }),
    ...(platform === undefined ? {} : { platform }),
    startedAt: wall.startedAt,
  };
  await store.appendRecord(meta, {
    ok,
    checks: timing.markedChecks,
    wallMs: wall.wallMs,
    ...(wall.tree !== undefined ? { tree: wall.tree } : {}),
    ...timingConcernOutcome(timing.concerns),
  });
  if (!ok) {
    const red = timing.markedChecks.filter((c) => !c.ok && !isAdvisoryCheck(c));
    logger.warn(
      [
        `[factory] ${described} is red; recorded once, continuing.`,
        ...red.map((c) => `  ${c.name}: ${c.summary}`),
      ].join("\n"),
    );
  }
  return ok;
}

/**
 * Runs the repo's setup + gates once on the head tasks start from, in a kept
 * worktree. Tasks branch from the integration head, not from the base branch,
 * and recovery follows base into that head before dispatching: a fast-forward
 * when the integration only lags, a merge when it has diverged. The divergent
 * case is gated with that merge staged, so base's own red is not blamed on the
 * first task. A red base is recorded and warned about, never fatal; an existing
 * record for the same state means the result was already reported and reused.
 * A run that could not execute is infra, never cached as base-red.
 */
export async function checkBase(
  configs: ConfigBundle,
  store: ArtifactStore,
  repoRoot: string,
  baseBranch: string,
  commit: string,
  repo?: string,
  goalCheckout?: string,
  platform?: HostPlatform,
  signal?: AbortSignal,
): Promise<BaselineResult> {
  return trackedBaseCheck(
    baseCheckKey(
      store.goalDir,
      repoRoot,
      baseBranch,
      commit,
      repo,
      goalCheckout,
      platform,
    ),
    () =>
      runCheckBase(
        configs,
        store,
        repoRoot,
        baseBranch,
        commit,
        repo,
        goalCheckout,
        platform,
        signal,
      ),
  );
}

async function runCheckBase(
  configs: ConfigBundle,
  store: ArtifactStore,
  repoRoot: string,
  baseBranch: string,
  commit: string,
  repo?: string,
  goalCheckout?: string,
  platform?: HostPlatform,
  signal?: AbortSignal,
): Promise<BaselineResult> {
  // Same naming as resolveGoalPaths: the goal's stable integration branch.
  const integrationBranch = `factory/${path.basename(store.goalDir)}`;
  const { target, targetBranch, mergeFrom } = await baseTarget(
    repoRoot,
    baseBranch,
    commit,
    integrationBranch,
  );
  const records = await store.listRecords();
  const scoped = (
    repo === undefined
      ? records
      : records.filter((r) => r.repo === undefined || r.repo === repo)
  ).filter((r) => judgedOnPlatform(r, platform));
  const gates = fastGates(resolveGates(store.goalDir, configs.repo.gates));
  const existing = reusableBaseline(scoped, target, mergeFrom, repo, gates);
  if (existing)
    return {
      commit: target,
      ok: existing.ok !== false,
      checks: existing.checks ?? [],
      fresh: false,
      ...(repo === undefined ? {} : { repo }),
    };

  // A merge preview's tree is built in the scratch; only a committed target
  // names a tree another run can have judged.
  const tree = mergeFrom ? undefined : await commitTree(repoRoot, target);
  if (tree !== undefined && gates.length > 0) {
    const judged = judgedGates(gates, scoped, tree, { reuse: "any" });
    if (judged.length === gates.length) {
      const source = judgedReusedSource(judged)!;
      return await recordJudgedBase(
        store,
        target,
        tree,
        source,
        judgedChecks(judged),
        repo,
        platform,
      );
    }
  }

  const where = repo === undefined ? "" : ` in ${repo}`;
  const described = mergeFrom
    ? `base "${targetBranch}" at ${target.slice(0, 8)} with "${baseBranch}" merged${where}`
    : `base "${targetBranch}" at ${target.slice(0, 8)}${where}`;
  const dir = baselineScratchPath(
    configs,
    repoRoot,
    store.goalDir,
    goalCheckout,
  );
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const checks = await runBaseGates(
    configs,
    gates,
    repoRoot,
    dir,
    target,
    store,
    mergeFrom,
    platform,
    signal,
    tree,
    scoped,
  );
  const wall: BaselineWall = {
    startedAt,
    wallMs: Math.max(0, Date.now() - startedMs),
    ...(tree !== undefined ? { tree } : {}),
  };
  const infraChecks = checks.filter(isInfraCheck);
  if (infraChecks.length > 0)
    return await recordInfraBase(
      store,
      target,
      described,
      checks,
      infraChecks,
      wall,
      repo,
      platform,
    );
  const ok = await recordBaseResult(
    store,
    target,
    described,
    checks,
    wall,
    repo,
    platform,
  );
  await recordGoalGateRun(store, checks, {
    source: "baseline",
    ownerId: target,
    gateCatalog: devCicdGateCatalog({ store, configs }),
    ...(repo === undefined ? {} : { repo }),
  });
  return {
    commit: target,
    ok,
    checks,
    fresh: true,
    ...(repo === undefined ? {} : { repo }),
  };
}
