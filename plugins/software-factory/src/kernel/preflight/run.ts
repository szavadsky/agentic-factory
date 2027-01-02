/** The preflight entry point. */

import { logger } from "../../core/logger.js";
import { reportSlow } from "../../core/progress.js";
import { checkBase } from "../baseline.js";
import { beginPendingBaseCheck } from "../baseline-recheck.js";
import type { BaselineResult } from "../baseline-types.js";
import { repositoryId } from "../config/paths.js";
import { configFilePaths, repoTarget, resolveRoots } from "../config.js";
import type { Finding } from "../findings.js";
import { resolveBaseCommit, resolveGoalFollowTarget } from "../goal-base.js";
import { liveTaskFlows } from "../live-task-flows.js";
import type { ArtifactStore, ConfigBundle, GoalPaths } from "../types.js";
import { ensureSiblingGoalCheckouts } from "../worktree/sibling-checkout.js";
import { PreflightError } from "./checks.js";
import { baseBranchFindings, uniqueFindings } from "./config.js";
import { probeLegs } from "./legs.js";
import {
  launchBinaries,
  nonModelFindings,
  splitLaunchFindings,
} from "./non-model.js";
import type { LaunchShape, PreflightInput, PreflightResult } from "./types.js";
import { taskWorktreePreflight } from "./worktrees.js";

interface BranchCheck {
  paths: GoalPaths;
  baseCommit?: string;
}

/** Each repo's configured base branch exists; findings name the repo when scoped. */
async function repoBranchChecks(
  repoPaths: readonly GoalPaths[],
  configs: ConfigBundle,
  files: ReturnType<typeof configFilePaths>,
  findings: Finding[],
  scoped: boolean,
): Promise<BranchCheck[]> {
  const checks: BranchCheck[] = [];
  for (const repo of repoPaths) {
    const base = await baseBranchFindings(repo, configs, files, scoped);
    findings.push(...base.findings);
    checks.push({ paths: repo, baseCommit: base.baseCommit });
  }
  return checks;
}

/** One repo's base gates on the head its tasks start from; absent when it has none. */
async function checkRepoBase(
  configs: ConfigBundle,
  store: ArtifactStore,
  repo: GoalPaths,
  repoId?: string,
  signal?: AbortSignal,
): Promise<BaselineResult | undefined> {
  const target = await resolveGoalFollowTarget(
    repo.repoRoot,
    repo.goalCheckout,
    repo.integrationBranch,
    configs.repo.baseBranch,
  );
  if (target)
    return checkBase(
      configs,
      store,
      repo.repoRoot,
      target.branch,
      target.commit,
      repoId,
      repo.goalCheckout,
      undefined,
      signal,
    );
  const integrationCommit = await resolveBaseCommit(
    repo.repoRoot,
    repo.integrationBranch,
  );
  return integrationCommit
    ? checkBase(
        configs,
        store,
        repo.repoRoot,
        repo.integrationBranch,
        integrationCommit,
        repoId,
        repo.goalCheckout,
        undefined,
        signal,
      )
    : undefined;
}

/** One named preflight step, timed in the run log so a slow one names itself. */
function step<T>(name: string, run: () => Promise<T>): Promise<T> {
  return reportSlow(`[factory] preflight: ${name}`, run);
}

/**
 * Every repo's base run in the background, sequentially per repo and the
 * manifest repo's first in record order; started immediately, not awaited
 * here. Failures are logged so they are never unhandled rejections when the
 * launch never awaits the returned promises.
 */
function repoBaseResults(
  configs: ConfigBundle,
  store: ArtifactStore,
  branchChecks: readonly BranchCheck[],
  multi: boolean,
  signal: AbortSignal | undefined,
): {
  base: Promise<BaselineResult | undefined>;
  bases?: Promise<BaselineResult[]>;
} {
  const entries = branchChecks.filter((entry) => entry.baseCommit);
  const pendings = entries.map((entry) =>
    beginPendingBaseCheck(
      store.goalDir,
      multi ? repositoryId(entry.paths.repoRoot) : undefined,
      entry.paths.repoRoot,
    ),
  );
  const bases = (async (): Promise<BaselineResult[]> => {
    const results: BaselineResult[] = [];
    try {
      for (const [index, entry] of entries.entries()) {
        try {
          const checked = await checkRepoBase(
            configs,
            store,
            entry.paths,
            multi ? repositoryId(entry.paths.repoRoot) : undefined,
            signal,
          );
          if (checked) results.push(checked);
        } finally {
          pendings[index]?.();
        }
      }
    } finally {
      for (const settle of pendings) settle();
    }
    return results;
  })();
  const base = bases.then((list) => list[0]);
  const onFailure = (error: unknown): void => {
    logger.warn(
      `[factory] base check could not run: ${error instanceof Error ? error.message : String(error)}`,
    );
  };
  void bases.catch(onFailure);
  void base.catch(() => undefined);
  return { base, ...(multi ? { bases } : {}) };
}

function selectedLaunchShape(input: PreflightInput): LaunchShape {
  const target = input.target ?? repoTarget(input.paths.repoRoot);
  const selection = input.configs.repo.gitBackEnd;
  const backend =
    selection === undefined || selection === "git" ? "git" : selection.name;
  return {
    kind: target.kind,
    backend,
    root: target.root,
    primary: input.paths.repoRoot,
  };
}

/**
 * Validates configs, aliases, models, effort levels, fallbacks, binaries, the
 * roots and the base branch — collecting every violation into one report. A red
 * base is recorded and warned once; it never aborts. Base gates run in the
 * background, recorded/logged on settle; attribution waits for the in-flight
 * check to settle before recording a base result.
 */
export async function preflight(
  input: PreflightInput,
): Promise<PreflightResult> {
  const { configs, paths, store } = input;
  const target = input.target ?? repoTarget(paths.repoRoot);
  const repoPaths = input.repoPaths ?? [paths];
  const multi = repoPaths.length > 1;
  const files = configs.files ?? configFilePaths(target);
  const launchShape = selectedLaunchShape(input);
  logger.info(
    `[factory] preflight: launch shape ${launchShape.kind} (${launchShape.backend}) at ${launchShape.root} (primary ${launchShape.primary})`,
  );

  const binaries = input.binaries;
  const registered: ReadonlySet<string> = new Set(input.harnesses.keys());
  const { nonModel, taskFlows } = await step("static checks", async () => {
    const liveFlows = await liveTaskFlows(store);
    const checked = await nonModelFindings({
      configs,
      slowFastMode: input.slowFastMode,
      files,
      target,
      // A launch builds only the harnesses it registers, so an unregistered bare
      // alias is the registration finding; it has no executable to check.
      binaries: binaries
        ? launchBinaries(configs.run.aliases, registered, binaries)
        : undefined,
      roots:
        target.kind === "workspace" ? resolveRoots(configs, target) : paths,
      repoRoots:
        target.kind === "workspace"
          ? repoPaths
          : multi
            ? repoPaths.slice(1)
            : undefined,
      store,
      harnesses: registered,
      goalDir: paths.goalDir,
      taskFlows: liveFlows,
    });
    return { nonModel: checked, taskFlows: liveFlows };
  });
  const findings = [...(configs.configWarnings ?? []), ...nonModel.findings];

  const legs = await step("model and auth probes", () =>
    probeLegs({
      configs,
      slowFastMode: input.slowFastMode,
      files,
      harnesses: input.harnesses,
      unavailable: nonModel.unavailable,
      taskFlows,
    }),
  );
  findings.push(...legs.findings);
  const warnings = legs.warnings;

  const branchChecks = await step("base branches", () =>
    repoBranchChecks(
      repoPaths,
      configs,
      files,
      findings,
      multi || target.kind === "workspace",
    ),
  );

  const { findings: worktreeFindings, healed } = await step(
    "task worktrees",
    () =>
      taskWorktreePreflight({
        paths,
        repoPaths,
        target,
        store,
        files,
      }),
  );
  findings.push(...worktreeFindings);

  const { blocking, promptFindings, findingWarnings } = splitLaunchFindings(
    uniqueFindings(findings),
  );
  if (blocking.length > 0) throw new PreflightError(blocking);

  // The sibling base gates run against each sibling's `factory/<goal>`, so the
  // refs exist before they do, on a first launch and after a deleted ref.
  await step("sibling checkouts", () =>
    ensureSiblingGoalCheckouts(repoPaths, configs.repo.baseBranch),
  );

  const result: PreflightResult = {
    warnings,
    launchShape,
    ...(promptFindings.length > 0 ? { promptFindings } : {}),
    ...(findingWarnings.length > 0 ? { findingWarnings } : {}),
    ...(healed.length > 0 ? { healed } : {}),
  };
  if (input.baseGates !== false) {
    Object.assign(
      result,
      repoBaseResults(configs, store, branchChecks, multi, input.signal),
    );
  }
  return result;
}
