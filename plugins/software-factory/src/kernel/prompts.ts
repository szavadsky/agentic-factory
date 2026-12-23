import fs from "node:fs";
import path from "node:path";
import { cliEntryPath } from "../core/package-root.js";
import { preparedContextDefaults } from "./agent/prepared-context.js";
import { BASE_GATES_NOT_RECORDED } from "./baseline.js";
import { expandHome } from "./config/paths.js";
import { asLaunchTarget, packageRoot } from "./config.js";
import { fieldDescriptionsFromLibrary } from "./field-descriptions.js";
import { outcomeExampleVar } from "./outcome-example.js";
import { goalSchemasDir, outcomeSchemaPathForGoal } from "./outcome-schemas.js";
import {
  milestoneFieldsVar,
  taskFrontmatterVar,
  taskTypesVar,
  tierNamesVar,
} from "./prompt-schema.js";
import { multirepoNote } from "./prompt-worktrees.js";
import {
  defineLazyPromptVar,
  frozenBundledLayer,
  libraryFromLayers,
  loadPromptLibrary,
} from "./prompts-library.js";
import type { PromptLayer, PromptLibrary } from "./prompts-types.js";
import {
  type ConfigFiles,
  type LaunchTarget,
  outcomeSchema,
  type ProcessConfig,
  type RepoConfig,
  type RunConfig,
} from "./types.js";

export { firstAskFragment } from "./prompts-layers.js";
export { defineLazyPromptVar } from "./prompts-library.js";
export type { PromptLibrary, PromptVariant } from "./prompts-types.js";
export { loadPromptLibrary };

/** A configured overlay directory; `~` and relative paths follow run-config paths. */
function overlayDir(
  repoRoot: string,
  configured: string | undefined,
): string | undefined {
  return configured === undefined
    ? undefined
    : path.resolve(repoRoot, expandHome(configured));
}

let builtinLibrary: PromptLibrary | undefined;

/**
 * The package's built-in prompts without a repo or process layer; the fallback
 * for kernel text rendered outside a launch (pack instructions, check output),
 * while a runtime passes its own library to honor repo shadows.
 */
export function builtinPrompts(): PromptLibrary {
  builtinLibrary ??= loadPromptLibrary({
    builtinDir: path.join(packageRoot, "prompts"),
    snapshotBuiltin: true,
  });
  return builtinLibrary;
}

/**
 * Double-quotes a shell word only when it needs it; backslash-escapes the
 * characters a double-quoted word still interprets.
 */
export function shellQuote(word: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(word)) return word;
  return `"${word.replace(/([\\"$`!])/g, "\\$1")}"`;
}

/**
 * The `validate_cmd` prompt variable: the running runtime (pinned by
 * `process.execPath`) running the build's `bin/factory.ts` in a checkout
 * and `bin/factory.js` in a release, both absolute, so it runs from any
 * task worktree and depends on neither PATH nor the bin's exec bit.
 * Resolved from the running build (packageRoot), never
 * from PATH or cwd. The optional `binPath` and `execPath` exist for tests;
 * production always uses the running build. A `runConfigPath` appends
 * `--run-config <path>` so the validation reads the launch's own run config.
 */
export function validateCmd(
  binPath: string = cliEntryPath(),
  execPath: string = process.execPath,
  runConfigPath?: string,
): string {
  const runConfigArg =
    runConfigPath === undefined
      ? ""
      : ` --run-config ${shellQuote(runConfigPath)}`;
  return `${shellQuote(execPath)} ${shellQuote(binPath)} validate${runConfigArg}`;
}

/**
 * A render with no checks record still names the handoff: the reviewer prompt
 * always carries where the checks result, tree and log would be. Turns that do
 * have a checks record override these with the record's own values.
 */
export const CHECK_HANDOFF_DEFAULTS = {
  checks_result: "no checks run",
  checks_tree: "unknown",
  checks_log: "unknown",
} as const;

/** Default author used by prompt renders. */
const DEFAULT_PROMPT_AUTHOR = "implementer";
/**
 * A render that knows no hierarchy: depth 1 and no saga reminder. The hierarchy
 * turns and the dry-run supply their own blocks.
 */
const HIERARCHY_DEFAULTS = {
  depth: "1",
  saga_reminder: "",
} as const;
/** The `FACTORY_PROMPT_*` entries of `source`, the environment prompts render. */
function promptEnv(
  source: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (key.startsWith("FACTORY_PROMPT_") && value !== undefined) {
      env[key] = value;
    }
  }
  return env;
}

// Pin the packaged prompt snapshot at module load, before launch setup awaits preflight.
frozenBundledLayer(path.join(packageRoot, "prompts"));

/**
 * The four prompt layers for a launch, most specific first: the run layer,
 * the repo layer, the process layer, then the shipped (frozen bundled)
 * templates. Each layer carries a `sourceFile` hint naming the config file
 * it came from when known: the run config path for the run layer, the repo
 * config path (or the coding-rules file, when the repo names one) for the
 * repo layer, and the process config path for the process layer.
 */
export function promptLayersFor(
  process: ProcessConfig,
  targetOrRoot: LaunchTarget | string,
  options?: {
    run?: RunConfig;
    repo?: RepoConfig;
    /** The launch's run config file; used as the run layer's source hint. */
    runConfigPath?: string;
    /** The config files the launch was read from, for layer source hints. */
    files?: ConfigFiles;
  },
): PromptLayer[] {
  const target = asLaunchTarget(targetOrRoot);
  const { run, repo, runConfigPath, files } = options ?? {};
  const builtinDir = path.join(packageRoot, "prompts");
  const builtinLayer = frozenBundledLayer(builtinDir);
  const preset = run?.preset;
  const presetCalibration = preset
    ? process.presets?.[preset]?.calibration?.trim()
    : undefined;

  // Most specific first: run, repo/workspace, process, then the shipped templates.
  const runLayer: PromptLayer = {
    dir: overlayDir(target.root, run?.promptsDir),
    ...(presetCalibration
      ? {
          addenda: {
            "include/rules/calibration": [presetCalibration],
          },
        }
      : {}),
  };
  const runSourceFile = runConfigPath ?? files?.run;
  if (runSourceFile !== undefined) {
    runLayer.sourceFile = runSourceFile;
  }
  const repoLayer: PromptLayer = {
    dir: path.join(target.configDir, "prompts"),
  };
  if (files?.repo !== undefined) {
    repoLayer.sourceFile = files.repo;
  }
  const processLayer: PromptLayer = {
    dir: overlayDir(target.root, process.promptsDir),
    ...(process.calibration === undefined
      ? {}
      : { texts: { "include/rules/calibration": process.calibration } }),
  };
  const processSourceFile = files
    ? fs.existsSync(files.processOverride)
      ? files.processOverride
      : files.processDefault
    : undefined;
  if (processSourceFile !== undefined) {
    processLayer.sourceFile = processSourceFile;
  }
  if (repo?.codingRules !== undefined) {
    const codingRulesPath = path.resolve(target.root, repo.codingRules);
    if (!fs.existsSync(codingRulesPath)) {
      throw new Error(
        `coding rules file not found: ${repo.codingRules} (resolved to ${codingRulesPath})`,
      );
    }
    repoLayer.texts = {
      "include/rules/clean-code": fs.readFileSync(codingRulesPath, "utf8"),
    };
    repoLayer.sourceFile = codingRulesPath;
  }
  return [runLayer, repoLayer, processLayer, builtinLayer];
}

/**
 * Builds a prompt library from already-constructed `layers` and the launch's
 * process config, supplying the launch-wide render defaults (schema and
 * config names, handoffs, and the lazy `task_frontmatter`) exactly as
 * {@link loadPrompts} did.
 */
export function promptLibraryForLayers(
  layers: PromptLayer[],
  process: ProcessConfig,
  options?: {
    aliases?: Record<string, unknown>;
    run?: RunConfig;
    repo?: RepoConfig;
    env?: Record<string, string>;
    goalDir?: string;
    /** The launch's run config file, read by `factory validate`. */
    runConfigPath?: string;
    /** The config files the launch was read from. */
    files?: ConfigFiles;
  },
): PromptLibrary {
  const { aliases, repo, env, goalDir, runConfigPath, files } = options ?? {};
  const schemasDir =
    goalDir === undefined ? undefined : goalSchemasDir(goalDir);
  const resolvedRunConfigPath = runConfigPath ?? files?.run;
  const runConfigFile =
    resolvedRunConfigPath !== undefined && fs.existsSync(resolvedRunConfigPath)
      ? resolvedRunConfigPath
      : undefined;
  // Round 1 has no fix to judge; promptVars overrides this with the current
  // fix round's dispositions wherever they exist.
  // A reviewer includes its author's body partial; the diff
  // reviewer's author is the implementer unless the turn names another.
  const defaults: Record<string, string> = {
    ...preparedContextDefaults(),
    validate_cmd: validateCmd(undefined, undefined, runConfigFile),
    schemas_dir: schemasDir ?? "",
    outcome_schema_path: outcomeSchemaPathForGoal(outcomeSchema, goalDir),
    author: DEFAULT_PROMPT_AUTHOR,
    cleanliness_revision: "false",
    // A one-repo project has no second worktree line; promptVars supplies the set.
    worktrees: "",
    // The multirepo cwd note; empty on a one-repo project.
    multirepo_note: multirepoNote(repo?.gitBackEnd),
    // A task with no environment notes renders none; promptVars supplies them per task.
    env_notes: "",
    prior_concerns: "",
    // A task with no open earlier raise renders no carry; promptVars supplies one per fix round.
    upscope_raise: "",
    // A task with no finished knowledge deps renders no findings; promptVars supplies them.
    dep_findings: "",
    // A task without a milestone or with a limit-free milestone renders no limits;
    // buildVars supplies the milestone's limits line per task.
    milestone_limits: "",
    // A render that knows no task asks no shape; promptVars supplies it per task.
    delivery_shape: "",
    // No launch mode or no slow gate renders no QA slow-suite overlay.
    slow_gates: "",
    fix_dispositions: "",
    // A render that knows no flow step asks no standalone escalation.
    upscope_ask: "",
    outcome_schema: outcomeExampleVar(DEFAULT_PROMPT_AUTHOR, "any"),
    task_types: taskTypesVar(process.taskTypes, process.taskTypeGroups),
    tiers: tierNamesVar(aliases),
    milestone_fields: milestoneFieldsVar(),
    ...CHECK_HANDOFF_DEFAULTS,
    // A render with no base record must never read as a clean base: the
    // reviewer treats a "pre-existing" claim without a record as a finding.
    base_gates: BASE_GATES_NOT_RECORDED,
    ...HIERARCHY_DEFAULTS,
    // Renderer default for the project type; empty when the process config
    // does not declare one.
    project_type: process.projectType ?? "",
    // A render that knows no harness gets the generic launch text; the
    // steered hierarchy supplies `steer` for its own block and definition.
    subagents: "none",
  };
  let library: PromptLibrary | undefined;
  defineLazyPromptVar(defaults, "task_frontmatter", () => {
    if (library === undefined)
      throw new Error("prompt defaults read before the library was built");
    return taskFrontmatterVar(fieldDescriptionsFromLibrary(library));
  });
  library = libraryFromLayers(layers, {
    // An explicit env wins, including an empty object.
    env: env ?? promptEnv(),
    defaults,
  });
  return library;
}

/**
 * Templates live in the package `prompts/` dir in a mirrored tree: top
 * prompts under `top/initial/`, `top/resumed/`, `top/resumed-denovo/` and
 * `top/messages/` (named
 * everywhere in code and config by their bare name), partials under
 * `include/`. Every template
 * can be overlaid per file; the most specific layer wins: the run config's
 * `promptsDir`, the repo's `.factory/prompts/`, the process config's
 * `promptsDir`, then the shipped templates. Process calibration and the
 * repo's `codingRules` are config text for their fragment within their own
 * layer (`include/rules/calibration`, `include/rules/clean-code`), so a
 * higher layer's file beats them; an active preset's calibration criteria
 * are an in-memory addendum of the calibration partial at the run layer.
 * `<template>.addendum.md` files in any layer stack onto the resolved base
 * as described at the top of this module. Schema and config names render as
 * launch-wide defaults so turn code never passes them: the outcome and
 * task-frontmatter skeletons from the kernel schemas, the goal schema
 * directory and default outcome schema path when a goal dir is given, task
 * type names from the process config, tier names from the run-config aliases,
 * and the checks and base-gate handoffs for renders whose turn carries no
 * record. The validate command names the launch's run config file when it
 * exists, so a PM outcome is checked against the launch's own limits.
 */
export function loadPrompts(
  process: ProcessConfig,
  targetOrRoot: LaunchTarget | string,
  options?: {
    aliases?: Record<string, unknown>;
    run?: RunConfig;
    repo?: RepoConfig;
    env?: Record<string, string>;
    goalDir?: string;
    /** The launch's run config file, read by `factory validate`. */
    runConfigPath?: string;
    /** The config files the launch was read from, for layer source hints. */
    files?: ConfigFiles;
  },
): PromptLibrary {
  const { aliases, run, repo, env, goalDir, runConfigPath, files } =
    options ?? {};
  const layers = promptLayersFor(process, targetOrRoot, {
    run,
    repo,
    runConfigPath,
    files,
  });
  return promptLibraryForLayers(layers, process, {
    aliases,
    run,
    repo,
    env,
    goalDir,
    runConfigPath,
    files,
  });
}
