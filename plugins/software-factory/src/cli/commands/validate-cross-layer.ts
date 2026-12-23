/**
 * Cross-layer consistency for a repo/process/run file, in one pass with the
 * non-model pre-flight checks: required aliases, escalating and fallback
 * chains, quota pools, task types, trivial-flow follow-ups, configured
 * executables and the repository or workspace roots.
 */

import path from "node:path";
import { OMP_ID } from "../../harness/omp/types.js";
import {
  ConfigError,
  configFilePaths,
  findLaunchRoot,
  loadConfigs,
  processFilePath,
  resolveGoalRepos,
  resolveLaunchTarget,
  resolveRoots,
} from "../../kernel/config.js";
import { modelCoverage } from "../../kernel/model-coverage.js";
import { implicitSubscriptionSemaphores } from "../../kernel/semaphores.js";
import {
  launchBinaries,
  nonModelFindings,
  promptWarning,
  splitLaunchFindings,
} from "../../kernel/preflight.js";
import type {
  ConfigBundle,
  ConfigFiles,
  GoalRoots,
  LaunchTarget,
  ProcessConfig,
} from "../../kernel/types.js";
import { resolveHarnessBinaries } from "../harnesses.js";
import type { ValidateFileOptions, ValidateKind } from "./types.js";
import { flowPromptFindings } from "./validate-prompt-findings.js";

interface CrossLayerBundle {
  configs: ConfigBundle;
  files: ConfigFiles;
  process: ProcessConfig;
  processFile: string;
  target: LaunchTarget;
  roots?: GoalRoots;
  repoRoots?: readonly GoalRoots[];
}

function crossLayerBundle(
  abs: string,
  kind: ValidateKind,
  opts: ValidateFileOptions,
): CrossLayerBundle | string[] {
  const dir = path.dirname(abs);
  const fileRepoRoot =
    findLaunchRoot(dir) ??
    (path.basename(dir) === ".factory" ? path.dirname(dir) : undefined) ??
    (opts.repo
      ? (findLaunchRoot(opts.repo) ?? path.resolve(opts.repo))
      : undefined);
  const root = fileRepoRoot ?? process.cwd();
  const target = resolveLaunchTarget(root);
  const files = configFilePaths(target);
  let bundle: ReturnType<typeof loadConfigs>;
  try {
    bundle = loadConfigs(target, {
      runConfigPath: kind === "run" ? abs : opts.runConfig,
    });
  } catch (err) {
    return [`${abs}: ${(err as Error).message}`];
  }
  const bundleFiles = bundle.files ?? files;
  const processFile = processFilePath(bundleFiles);
  let repoRoots: readonly GoalRoots[] | undefined;
  if (
    fileRepoRoot &&
    bundle.repo.gitBackEnd !== undefined &&
    bundle.repo.gitBackEnd !== "git"
  ) {
    try {
      repoRoots = resolveGoalRepos(bundle, target, "validate").repoPaths;
    } catch (err) {
      if (err instanceof ConfigError) {
        return err.findings.map(
          (finding) => `${finding.file}: ${finding.key}: ${finding.message}`,
        );
      }
      throw err;
    }
  }
  return {
    configs: bundle,
    files: bundleFiles,
    process: bundle.process,
    processFile,
    target,
    ...(fileRepoRoot ? { roots: resolveRoots(bundle, target) } : {}),
    ...(repoRoots ? { repoRoots } : {}),
  };
}

/**
 * The harness ids a launch registers from a run config: omp always, plus each
 * declared acpx adapter. A bare alias harness has no entry, so it stays a
 * launch check.
 */
function registeredHarnesses(configs: ConfigBundle): ReadonlySet<string> {
  const ids = new Set([OMP_ID]);
  for (const [id, entry] of Object.entries(configs.run.harnesses ?? {})) {
    if (entry.acpx) ids.add(id);
  }
  return ids;
}

export async function crossLayerFindings(
  abs: string,
  kind: ValidateKind,
  opts: ValidateFileOptions = {},
): Promise<{ findings: string[]; warnings: string[] }> {
  if (kind !== "repo" && kind !== "process" && kind !== "run") {
    return { findings: [], warnings: [] };
  }
  const bundleOrError = crossLayerBundle(abs, kind, opts);
  if (Array.isArray(bundleOrError)) {
    return { findings: bundleOrError, warnings: [] };
  }
  const bundle = bundleOrError;
  const registered = registeredHarnesses(bundle.configs);
  const nonModel = await nonModelFindings({
    configs: bundle.configs,
    files: bundle.files,
    target: bundle.target,
    binaries: launchBinaries(
      bundle.configs.run.aliases,
      registered,
      resolveHarnessBinaries(bundle.configs.run.harnesses),
    ),
    harnesses: registered,
    ...(bundle.roots ? { roots: bundle.roots } : {}),
    ...(bundle.repoRoots ? { repoRoots: bundle.repoRoots } : {}),
  });
  const { blocking, promptFindings } = splitLaunchFindings(nonModel.findings);
  const prompts = promptFindings.map(promptWarning);
  const findings = [
    ...blocking.map(
      (finding) => `${finding.file}: ${finding.key}: ${finding.message}`,
    ),
    ...flowPromptFindings(bundle.process, bundle.processFile, bundle.target),
  ];
  if (kind !== "run") return { findings, warnings: prompts };
  const coverage = await modelCoverage(bundle.configs.run, opts);
  const implicit = implicitSubscriptionSemaphores(bundle.configs).map(
    (declaration) =>
      `${abs}: semaphores.${declaration.name}: implicit max 1 for subscription "${declaration.name}" (no explicit declaration)`,
  );
  return {
    findings: [
      ...findings,
      ...coverage.findings.map((finding) => `${abs}: ${finding}`),
    ],
    warnings: [
      ...prompts,
      ...implicit,
      ...coverage.warnings.map((warning) => `${abs}: ${warning}`),
    ],
  };
}
