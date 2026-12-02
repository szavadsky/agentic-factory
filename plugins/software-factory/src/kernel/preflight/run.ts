/** The preflight entry point. */

import { logger } from "../../core/logger.js";
import { checkBase, resolveBaseCommit } from "../baseline.js";
import type { BaselineResult } from "../baseline-types.js";
import { repositoryId } from "../config/paths.js";
import { configFilePaths, repoTarget, resolveRoots } from "../config.js";
import type { Finding } from "../findings.js";
import { resolveGoalFollowTarget } from "../goal-base.js";
import type { ArtifactStore, ConfigBundle, GoalPaths } from "../types.js";
import { ensureSiblingGoalCheckouts } from "../worktree/sibling-checkout.js";
import { PreflightError } from "./checks.js";
import { baseBranchFindings, uniqueFindings } from "./config.js";
import { probeLegs } from "./legs.js";
import { launchBinaries, nonModelFindings } from "./non-model.js";
import type { LaunchShape, PreflightInput, PreflightResult } from "./types.js";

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
      )
    : undefined;
}

/** Every repo's base run, the manifest repo's first; empty when none could run. */
async function repoBaseResults(
  configs: ConfigBundle,
  store: ArtifactStore,
  branchChecks: readonly BranchCheck[],
  multi: boolean,
): Promise<Pick<PreflightResult, "base" | "bases">> {
  const bases: NonNullable<PreflightResult["bases"]> = [];
  for (const entry of branchChecks) {
    if (!entry.baseCommit) continue;
    const checked = await checkRepoBase(
      configs,
      store,
      entry.paths,
      multi ? repositoryId(entry.paths.repoRoot) : undefined,
    );
    if (checked) bases.push(checked);
  }
  if (bases.length === 0) return {};
  return { base: bases[0], ...(multi ? { bases } : {}) };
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
 * base is recorded and warned once; it never aborts.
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
  const nonModel = await nonModelFindings({
    configs,
    files,
    // A launch builds only the harnesses it registers, so an unregistered bare
    // alias is the registration finding; it has no executable to check.
    binaries: binaries
      ? launchBinaries(configs.run.aliases, registered, binaries)
      : undefined,
    roots: target.kind === "workspace" ? resolveRoots(configs, target) : paths,
    repoRoots:
      target.kind === "workspace"
        ? repoPaths
        : multi
          ? repoPaths.slice(1)
          : undefined,
    store,
    harnesses: registered,
  });
  const findings = [...nonModel.findings];

  const legs = await probeLegs({
    configs,
    files,
    harnesses: input.harnesses,
    ...(input.catalog ? { catalog: input.catalog } : {}),
    unavailable: nonModel.unavailable,
  });
  findings.push(...legs.findings);
  const deadAuth = legs.deadAuth;

  const branchChecks = await repoBranchChecks(
    repoPaths,
    configs,
    files,
    findings,
    multi || target.kind === "workspace",
  );

  const all = uniqueFindings(findings);
  if (all.length > 0) throw new PreflightError(all);

  // The sibling base gates run against each sibling's `factory/<goal>`, so the
  // refs exist before they do, on a first launch and after a deleted ref.
  await ensureSiblingGoalCheckouts(repoPaths, configs.repo.baseBranch);

  const result: PreflightResult = { deadAuth, launchShape };
  if (input.baseGates !== false) {
    Object.assign(
      result,
      await repoBaseResults(configs, store, branchChecks, multi),
    );
  }
  return result;
}
