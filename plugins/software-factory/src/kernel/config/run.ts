/** Process and run config loading and merging. */

import fs from "node:fs";
import path from "node:path";
import type { Finding } from "../findings.js";
import type {
  ConfigBundle,
  ConfigFiles,
  LaunchTarget,
  ProcessConfig,
  RepoConfig,
  RunConfig,
} from "../types.js";
import {
  asLaunchTarget,
  ConfigError,
  configFilePaths,
  deepMerge,
  harnessProfileDirs,
  parseLayer,
  parseLayerLenient,
  parseLayerTolerant,
  readLayer,
  resolveLayoutFile,
} from "./load.js";
import { configContentHashes } from "./hash.js";
import { harnessProfileSchema } from "./harness-entry-schema.js";
import { harnessProfiles, profilePosition } from "./harness-profiles.js";
import type { LoadConfigOptions } from "./types.js";
import { processConfigSchema, runConfigSchema } from "./run-schema.js";
import { expandHome } from "./paths.js";
import { repoConfigSchema } from "./repo-schema.js";

/**
 * The file an issue came from. A path issue names its first segment; an
 * unrecognized root key (`path` empty, the key in `keys`) falls back to the
 * unknown keys, so a retired key in the repo override is blamed there rather
 * than on the package default it no longer belongs to.
 */
function processFileFor(
  data: unknown,
  issue: { path: PropertyKey[]; keys?: PropertyKey[] },
  files: ConfigFiles,
): string {
  const named = issue.path.length > 0 ? [issue.path[0]] : (issue.keys ?? []);
  if (
    data &&
    typeof data === "object" &&
    named.some((key) => typeof key === "string" && key in data)
  ) {
    return files.processOverride;
  }
  return files.processDefault;
}

/**
 * The process layer alone: package default deep-merged with the repo override.
 * Exported for callers that read process vocabulary without validating a
 * repo/run config they do not own.
 */
export function loadProcessConfig(
  targetOrRoot: LaunchTarget | string,
): ProcessConfig {
  const files = configFilePaths(targetOrRoot);
  const findings: Finding[] = [];
  const process = processLayer(files, findings, []);
  if (findings.length > 0) throw new ConfigError(findings);
  return process as ProcessConfig;
}

/**
 * Legacy process overrides copied the old stock resolve step (`prompt:
 * steward`). Normalize only that stock prompt on task steps whose id is
 * `resolve`, preserving role, alias, intentional custom prompt names and the
 * wave-end `boundary.steward` prompt.
 */
function normalizeLegacyResolvePrompts(process: ProcessConfig): ProcessConfig {
  let any = false;
  const flows: ProcessConfig["flows"] = {};
  for (const [name, flow] of Object.entries(process.flows)) {
    let changed = false;
    const steps = flow.steps.map((step) => {
      if (step.id !== "resolve" || step.prompt !== "steward") return step;
      changed = true;
      return { ...step, prompt: "resolve" };
    });
    flows[name] = changed ? { ...flow, steps } : flow;
    any ||= changed;
  }
  return any ? { ...process, flows } : process;
}

function processLayer(
  files: ConfigFiles,
  findings: Finding[],
  warnings: Finding[],
  options: { lenient?: boolean; tolerateUnknownKeys?: boolean } = {},
): ProcessConfig | undefined {
  const baseLayer = readLayer(files.processDefault);
  const overrideLayer = readLayer(files.processOverride);
  findings.push(...baseLayer.findings, ...overrideLayer.findings);
  const parse: typeof parseLayer = (schema, data, fileFor, out) => {
    if (options.lenient) return parseLayerLenient(schema, data, fileFor, out);
    if (options.tolerateUnknownKeys)
      return parseLayerTolerant(schema, data, fileFor, findings, warnings);
    return parseLayer(schema, data, fileFor, out);
  };
  const processData = parse(
    processConfigSchema,
    deepMerge(baseLayer.data ?? {}, overrideLayer.data),
    (issue) => processFileFor(overrideLayer.data, issue, files),
    findings,
  );
  if (!processData) return undefined;
  return normalizeLegacyResolvePrompts(processData as ProcessConfig);
}

/**
 * The run layer is one file or an `extends` chain: the file itself, its base,
 * the base's base. `null` in a child removes an inherited key, so a variant
 * states its differences instead of restating a whole alias, harness entry or
 * price row.
 */
interface RunSource {
  file: string;
  /** The file's own data, `extends` removed. */
  data: unknown;
}

/**
 * The run-layer files that make one config, outermost first. A missing file
 * contributes nothing (schema defaults stand in); an unreadable file, a
 * missing base or a cycle returns undefined with a finding naming the file.
 */
function resolveRunSources(
  file: string,
  findings: Finding[],
  chain: string[] = [],
): RunSource[] | undefined {
  const visited = [...chain, file];
  const layer = readLayer(file);
  findings.push(...layer.findings);
  if (layer.data === undefined) return [];
  if (
    layer.data === null ||
    typeof layer.data !== "object" ||
    Array.isArray(layer.data)
  ) {
    findings.push({
      file,
      key: "(root)",
      message: "expected a run config mapping",
    });
    return undefined;
  }
  const { extends: parent, ...own } = layer.data as Record<string, unknown>;
  const sources: RunSource[] = [{ file, data: own }];
  if (parent === undefined) return sources;
  if (typeof parent !== "string" || parent.trim() === "") {
    findings.push({
      file,
      key: "extends",
      message: "expected a non-empty run-config path",
    });
    return undefined;
  }
  const parentFile = path.resolve(path.dirname(file), expandHome(parent));
  if (visited.includes(parentFile)) {
    findings.push({
      file,
      key: "extends",
      message: `extends cycle: ${[...visited, parentFile].join(" -> ")}`,
    });
    return undefined;
  }
  if (!fs.existsSync(parentFile)) {
    findings.push({
      file,
      key: "extends",
      message: `base run config not found: ${parentFile}`,
    });
    return undefined;
  }
  const base = resolveRunSources(parentFile, findings, visited);
  if (!base) return undefined;
  return [...sources, ...base];
}

/**
 * Root base first, overlay last: `semaphores` accumulate down the chain while
 * later files win on other keys (`null` removes a key).
 */
function mergeRunSources(sources: RunSource[]): Record<string, unknown> {
  let merged: Record<string, unknown> = {};
  let semaphores: unknown[] = [];
  let sawSemaphores = false;
  let invalidSemaphores: unknown;

  for (const source of [...sources].reverse()) {
    const { semaphores: declarations, ...data } = source.data as Record<
      string,
      unknown
    >;
    merged = deepMerge(merged, data, {
      nullDeletes: true,
    }) as Record<string, unknown>;
    if (declarations === undefined) continue;

    sawSemaphores = true;
    if (declarations === null) {
      semaphores = [];
      invalidSemaphores = undefined;
      continue;
    }
    if (Array.isArray(declarations)) {
      semaphores.push(...declarations);
      continue;
    }
    invalidSemaphores = declarations;
  }

  if (invalidSemaphores !== undefined) {
    merged.semaphores = invalidSemaphores;
  } else if (sawSemaphores) {
    merged.semaphores = semaphores;
  }
  return merged;
}

/**
 * The file an issue belongs to: the outermost file that declares the issue's
 * first path segment, else the root base. A typo in an overlay is blamed on
 * the overlay, not on the base it did not touch.
 */
function runFileFor(
  sources: RunSource[],
  issue: { path: PropertyKey[]; keys?: PropertyKey[] },
  fallback: string,
): string {
  const named = issue.path.length > 0 ? [issue.path[0]] : (issue.keys ?? []);
  for (const source of sources) {
    // Every source passed resolveRunSources' mapping check.
    const data = source.data as Record<string, unknown>;
    if (named.some((key) => typeof key === "string" && key in data)) {
      return source.file;
    }
  }
  return sources[sources.length - 1]?.file ?? fallback;
}

/**
 * One run layer: its `extends` chain resolved over the harness profiles it
 * uses, then validated as a whole. A profile lies below the files that use it,
 * so a run config overrides or, with `null`, removes any of its keys.
 */
function runLayer(
  file: string,
  profileDirs: readonly string[],
  findings: Finding[],
  warnings: Finding[],
  options: { lenient?: boolean; tolerateUnknownKeys?: boolean } = {},
): RunConfig | undefined {
  const sources = resolveRunSources(file, findings);
  if (!sources) return undefined;
  const parse: typeof parseLayer = (schema, data, fileFor, out) => {
    if (options.lenient) return parseLayerLenient(schema, data, fileFor, out);
    if (options.tolerateUnknownKeys)
      return parseLayerTolerant(schema, data, fileFor, findings, warnings);
    return parseLayer(schema, data, fileFor, out);
  };
  const profiles = harnessProfiles(
    mergeRunSources(sources),
    sources,
    profileDirs,
    findings,
  );
  const chain = sources.map(({ data }) => data as Record<string, unknown>);
  const joined: RunSource[][] = Array.from(
    { length: sources.length + 1 },
    () => [],
  );
  for (const { harness, file: profileFile, data } of profiles) {
    const position = profilePosition(chain, harness);
    if (position === undefined) continue;
    const parsed = parse(harnessProfileSchema, data, profileFile, findings);
    if (!parsed) continue;
    joined[position]?.push({
      file: profileFile,
      data: { harnesses: { [harness]: parsed } },
    });
  }
  const layered = joined.flatMap((group, index) => [
    ...group,
    ...sources.slice(index, index + 1),
  ]);
  return parse(
    runConfigSchema,
    mergeRunSources(layered),
    // A profile was validated on its own, so a run file is blamed first.
    (issue) => runFileFor([...sources, ...joined.flat()], issue, file),
    findings,
  );
}

/** The config directory of the repository a run config lies in, when it lies in one. */
function repoConfigDirOf(file: string): string | undefined {
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    const configDir = path.join(dir, ".factory");
    if (fs.existsSync(configDir)) return configDir;
    if (fs.existsSync(path.join(dir, ".git")) || path.dirname(dir) === dir)
      return undefined;
  }
}

/**
 * Resolves and validates one run config, base chain included. The operator
 * entry point: `--validate` and the schema gate read a file the same way the
 * launch does. Harness profiles come from `configDir`, the launched repository's, else from the repository the file lies in.
 */
export function loadRunConfig(file: string, configDir?: string): RunConfig {
  const resolved = path.resolve(file);
  const findings: Finding[] = [];
  const warnings: Finding[] = [];
  if (!fs.existsSync(resolved)) {
    findings.push({ file: resolved, key: "(file)", message: "no such file" });
    throw new ConfigError(findings);
  }
  const run = runLayer(
    resolved,
    harnessProfileDirs(configDir ?? repoConfigDirOf(resolved)),
    findings,
    warnings,
  );
  if (!run || findings.length > 0) throw new ConfigError(findings);
  return run;
}

function applyConfigOverrides(run: RunConfig, opts: LoadConfigOptions): void {
  if (opts.iterations !== undefined) run.limits.iterations = opts.iterations;
  if (opts.planCheckRounds !== undefined)
    run.limits.planCheckRounds = opts.planCheckRounds;
  if (opts.wallMinutes !== undefined) run.limits.wallMinutes = opts.wallMinutes;
  if (opts.usd !== undefined) run.limits.usd = opts.usd;
  if (opts.subscriptionUse !== undefined)
    run.limits.subscriptionUse = opts.subscriptionUse;
  if (opts.onInfra !== undefined) run.onInfra = opts.onInfra;
}

/**
 * Loads the three layers into one report. Missing files take schema defaults;
 * a missing run config leaves aliases empty so pre-flight names the aliases
 * the process config requires instead of inventing a harness.
 */
export function loadConfigs(
  targetOrRoot: LaunchTarget | string,
  opts: LoadConfigOptions = {},
): ConfigBundle {
  const target = asLaunchTarget(targetOrRoot);
  const files = configFilePaths(target, opts);
  const findings: Finding[] = [];
  const warnings: Finding[] = [];
  const repoLayer = readLayer(files.repo);
  findings.push(...repoLayer.findings);

  const parse: typeof parseLayer = (schema, data, fileFor, out) => {
    if (opts.lenient === true)
      return parseLayerLenient(schema, data, fileFor, out);
    return parseLayerTolerant(schema, data, fileFor, findings, warnings);
  };
  const repo = parse(repoConfigSchema, repoLayer.data, files.repo, findings);
  if (
    repo?.codingRules !== undefined &&
    !fs.existsSync(path.join(target.root, repo.codingRules))
  ) {
    findings.push({
      file: files.repo,
      key: "codingRules",
      message: `coding rules file not found: ${repo.codingRules}`,
    });
  }
  if (repo?.gitBackEnd !== undefined && repo.gitBackEnd !== "git") {
    const layout = resolveLayoutFile(target, repo.gitBackEnd.layout);
    if (!fs.existsSync(layout)) {
      findings.push({
        file: files.repo,
        key: "gitBackEnd",
        message: `git backend layout not found: ${repo.gitBackEnd.layout}`,
      });
    }
  }
  const processData = processLayer(files, findings, warnings, {
    lenient: opts.lenient === true,
    tolerateUnknownKeys: opts.lenient !== true,
  });
  const run = runLayer(files.run, files.harnessProfiles, findings, warnings, {
    lenient: opts.lenient === true,
    tolerateUnknownKeys: opts.lenient !== true,
  });
  if (processData && run?.preset && processData.presets) {
    if (
      Object.keys(processData.presets).length > 0 &&
      !(run.preset in processData.presets)
    ) {
      findings.push({
        file: files.run,
        key: "preset",
        message: `preset "${run.preset}" is not defined in process config`,
      });
    }
  }
  if (findings.length > 0) throw new ConfigError(findings);

  applyConfigOverrides(run as RunConfig, opts);
  return {
    repo: repo as RepoConfig,
    process: processData as ProcessConfig,
    run: run as RunConfig,
    files,
    hashes: configContentHashes(files),
    ...(warnings.length > 0 ? { configWarnings: warnings } : {}),
  };
}
