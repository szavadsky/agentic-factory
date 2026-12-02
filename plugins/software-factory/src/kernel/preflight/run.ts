/** The preflight entry point. */

import { checkBase, resolveBaseCommit } from "../baseline.js";
import type { BaselineResult } from "../baseline-types.js";
import { repositoryId } from "../config/paths.js";
import { configFilePaths } from "../config.js";
import { resolveGoalFollowTarget } from "../goal-base.js";
import { checkScouts, resolveAliases } from "../preflight-aliases.js";
import { ensureSiblingGoalCheckouts } from "../worktree/sibling-checkout.js";
import { PreflightError } from "./checks.js";
import { aliasContext, baseBranchFindings, uniqueFindings } from "./config.js";
import type { Finding } from "../findings.js";
import { launchBinaries, nonModelFindings } from "./non-model.js";
import type { ArtifactStore, ConfigBundle, GoalPaths } from "../types.js";
import type { PreflightInput, PreflightResult } from "./types.js";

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

/**
 * Validates configs, aliases, models, effort levels, fallbacks, binaries, the
 * roots and the base branch — collecting every violation into one report. A red
 * base is recorded and warned once; it never aborts.
 */
export async function preflight(
  input: PreflightInput,
): Promise<PreflightResult> {
  const { configs, paths, store } = input;
  const repoPaths = input.repoPaths ?? [paths];
  const multi = repoPaths.length > 1;
  const files = configs.files ?? configFilePaths(paths.repoRoot);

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
    roots: paths,
    repoRoots: multi ? repoPaths.slice(1) : undefined,
    store,
    harnesses: registered,
  });
  const findings = [...nonModel.findings];

  const ctx = aliasContext(input, files, findings, nonModel.unavailable);
  const deadAuth = await resolveAliases(ctx, configs.run.aliases);
  await checkScouts(ctx, configs);

  const branchChecks = await repoBranchChecks(
    repoPaths,
    configs,
    files,
    findings,
    multi,
  );

  const all = uniqueFindings(findings);
  if (all.length > 0) throw new PreflightError(all);

  // The sibling base gates run against each sibling's `factory/<goal>`, so the
  // refs exist before they do, on a first launch and after a deleted ref.
  await ensureSiblingGoalCheckouts(repoPaths, configs.repo.baseBranch);

  const result: PreflightResult = { deadAuth };
  if (input.baseGates !== false) {
    Object.assign(
      result,
      await repoBaseResults(configs, store, branchChecks, multi),
    );
  }
  return result;
}
