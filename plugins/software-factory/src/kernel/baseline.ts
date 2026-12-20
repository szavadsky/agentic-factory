import path from "node:path";
import { fastGates } from "./slow-fast.js";
import { ensureWorktreeSetup } from "../core/checks/setup.js";
import type { CheckResult } from "../core/checks/types.js";
import { fingerprintText } from "../core/fingerprint.js";
import { isAncestor } from "../core/git/commit.js";
import type { HostPlatform } from "../core/os/types.js";
import { git } from "../core/git/exec.js";
import { logger } from "../core/logger.js";
import type { ProcessResult } from "../core/proc.js";
import { AcquireTimeoutError } from "../core/semaphores.js";
import { errorMessage } from "../core/text.js";
import type { BaselineResult } from "./baseline-types.js";
export {
  BASE_GATES_NOT_RECORDED,
  baselineVerdictNote,
  formatBaseGates,
  preexistingRed,
  recordedBaseGates,
  recordedGoalStart,
} from "./baseline-state.js";
import { BASELINE_INFRA_STEP } from "./baseline-state.js";
import { gateStartCause } from "./gates-normalise.js";
import {
  baseCheckKey,
  resolveBaseCommit,
  trackedBaseCheck,
} from "./baseline-recheck.js";
import {
  capGateOutput,
  type GateInfra,
  gateOsForPlatform,
  gateTimeoutSec,
  isAdvisoryCheck,
  isIncompleteGateEvidence,
  isInfraCheck,
  isStaleGateCheck,
  reapGateProcesses,
  runDeclaredGate,
} from "./gates.js";
import { gateLoadOf } from "./gate-load.js";
import { devCicdGateCatalog } from "./dev-cicd-gates.js";
import { recordGoalGateRun } from "./gate-identity-ledger.js";
import { resolveGates } from "./infra.js";
import { judgedTree } from "./gate-tree.js";
import {
  baselineScratchPath,
  commitTree,
  judgedOnPlatform,
  recordJudgedBase,
  resetBaselineWorktree,
} from "./baseline-reuse.js";
import { semaphoresFor } from "./semaphores.js";
import type {
  ArtifactStore,
  ConfigBundle,
  GateConfig,
  RecordStart,
  StepRecord,
} from "./types.js";

export type { BaseGateState, BaselineResult } from "./baseline-types.js";

/** A check that could not run; `checkBase` refuses to record it as red. */
function infra(
  name: string,
  cause: string,
  output = "",
  details?: unknown,
): CheckResult {
  const capped = capGateOutput(output);
  return {
    name,
    ok: false,
    summary: cause,
    output: capped.output,
    fingerprint: fingerprintText(`${name}:false:${cause}`, {
      lowercase: false,
    }),
    details: {
      kind: "infra",
      cause,
      ...gateLoadOf(details),
    } satisfies GateInfra,
  };
}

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

/** A gate's check; a timeout or unstartable command is infra, not a red tree. */
function gateCheck(
  gate: GateConfig,
  res: ProcessResult,
  check: CheckResult,
  platform?: HostPlatform,
): CheckResult {
  if (res.timedOut) {
    return infra(
      gate.id,
      `timed out after ${gateTimeoutSec(gate, platform)}s`,
      check.output,
      check.details,
    );
  }
  // 126/127 means the command itself could not start: an environment failure,
  // not a verdict on the tree under test.
  if (res.code === 126 || res.code === 127) {
    return infra(
      gate.id,
      `could not run: ${gateStartCause(res.stderr, res.code)}`,
      check.output,
      check.details,
    );
  }
  return check;
}

async function runBaseGates(
  configs: ConfigBundle,
  gates: readonly GateConfig[],
  repoRoot: string,
  dir: string,
  commit: string,
  mergeFrom?: string,
  platform?: HostPlatform,
): Promise<CheckResult[]> {
  if (gates.length === 0 && configs.repo.setup.length === 0) return [];
  const root = path.resolve(repoRoot);
  const semaphores = semaphoresFor(configs);
  const ready = await resetBaselineWorktree(root, dir, commit);
  if (!ready.ok) {
    return [
      infra("baseline", `could not create baseline worktree: ${ready.error}`),
    ];
  }
  try {
    if (mergeFrom) {
      // The followBase merge tasks start from, staged but never committed: the
      // gates must see the tree the integration head gets after base is merged
      // in, not the tree either side has on its own.
      const merge = await git(
        dir,
        ["merge", "--no-commit", "--no-ff", mergeFrom],
        { allowFail: true },
      );
      if (merge.code !== 0) {
        const reason = (merge.stderr || merge.stdout).trim();
        return [
          infra(
            "baseline",
            `the base follow would not merge: ${reason}`,
            reason,
          ),
        ];
      }
    }
    const setup = await ensureWorktreeSetup({
      commands: configs.repo.setup,
      cwd: dir,
    });
    if (setup && !setup.ok) {
      return [infra("setup", setup.error ?? "setup failed")];
    }
    const checks: CheckResult[] = [];
    for (const gate of gates) {
      try {
        const { res, check } = await runDeclaredGate(
          dir,
          gate,
          semaphores,
          undefined,
          undefined,
          gateOsForPlatform(platform),
        );
        checks.push(gateCheck(gate, res, check, platform));
      } catch (err) {
        if (err instanceof AcquireTimeoutError) {
          checks.push(infra(gate.id, errorMessage(err)));
          continue;
        }
        throw err;
      }
    }
    return checks;
  } finally {
    await reapGateProcesses(dir);
    // The worktree stays for the next baseline's setup reuse.
  }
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
): StepRecord | undefined {
  // A merge preview is a function of base too, so a record keyed by the
  // integration commit alone may predate the base it was gated with. A record
  // from before run roots were stored is stale, and a record whose failure
  // identity is incomplete cannot be inherited: both are re-gated instead.
  if (mergeFrom) return undefined;
  const found = baselineRecord(records, target, repo);
  return found &&
    (found.checks ?? []).some(
      (check) => isStaleGateCheck(check) || isIncompleteGateEvidence(check),
    )
    ? undefined
    : found;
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
      checks,
      wallMs: wall.wallMs,
      ...(wall.tree !== undefined ? { tree: wall.tree } : {}),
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
    checks,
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
  const ok = checks.every((c) => c.ok || isAdvisoryCheck(c));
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
    checks,
    wallMs: wall.wallMs,
    ...(wall.tree !== undefined ? { tree: wall.tree } : {}),
  });
  if (!ok) {
    const red = checks.filter((c) => !c.ok && !isAdvisoryCheck(c));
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
  const existing = reusableBaseline(scoped, target, mergeFrom, repo);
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
  const judged =
    tree === undefined ? undefined : judgedTree(scoped, tree, new Set());
  if (judged && tree !== undefined) {
    return await recordJudgedBase(
      store,
      target,
      tree,
      judged.record,
      judged.checks,
      repo,
      platform,
    );
  }

  const where = repo === undefined ? "" : ` in ${repo}`;
  const described = mergeFrom
    ? `base "${targetBranch}" at ${target.slice(0, 8)} with "${baseBranch}" merged${where}`
    : `base "${targetBranch}" at ${target.slice(0, 8)}${where}`;
  const gates = fastGates(resolveGates(store.goalDir, configs.repo.gates));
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
    mergeFrom,
    platform,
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
  });
  return {
    commit: target,
    ok,
    checks,
    fresh: true,
    ...(repo === undefined ? {} : { repo }),
  };
}
