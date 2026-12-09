import fs from "node:fs";
import path from "node:path";
import { type FS, Liquid } from "liquidjs";
import { readText } from "../core/records/io.js";
import { BASE_GATES_NOT_RECORDED } from "./baseline.js";
import { asLaunchTarget, packageRoot } from "./config.js";
import { expandHome } from "./config/paths.js";
import { outcomeExampleVar } from "./outcome-example.js";
import {
  taskFrontmatterVar,
  taskTypesVar,
  milestoneFieldsVar,
  tierNamesVar,
} from "./prompt-schema.js";
import { multirepoNote } from "./prompt-worktrees.js";
import type {
  LaunchTarget,
  ProcessConfig,
  RepoConfig,
  RunConfig,
} from "./types.js";
import type { ComputedPromptInclude, PromptLibrary } from "./prompts-types.js";
export type { ComputedPromptInclude, PromptLibrary } from "./prompts-types.js";

/**
 * Prompt templates render through LiquidJS in strict mode: an unknown variable
 * or filter is a render error. Templates live in the package `prompts/` dir
 * and are overlaid per file from the run, repo and process layers; an active
 * preset's calibration criteria append to the resolved calibration contract.
 * `loadPrompts` describes the order.
 */

function resolveWithExt(dir: string, file: string, ext: string): string {
  return path.resolve(dir, path.extname(file) ? file : file + ext);
}

function layeredFs(roots: string[], overrides: Record<string, string>): FS {
  // In-memory partials shadow every root; one candidate path per root keeps
  // the loader from ever falling through to disk for an overridden fragment.
  const overrideFiles = new Map<string, string>();
  for (const [name, content] of Object.entries(overrides)) {
    for (const root of roots)
      overrideFiles.set(resolveWithExt(root, name, ".md"), content);
  }
  const exists = (file: string) =>
    overrideFiles.has(file) || fs.existsSync(file);
  const contains = (root: string, file: string): boolean => {
    if (overrideFiles.has(file)) return true;
    try {
      const rel = path.relative(fs.realpathSync(root), fs.realpathSync(file));
      return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
    } catch {
      return false;
    }
  };
  return {
    sep: path.sep,
    dirname: (file) => path.dirname(file),
    resolve: resolveWithExt,
    existsSync: exists,
    readFileSync: (file) =>
      overrideFiles.get(file) ?? fs.readFileSync(file, "utf8"),
    exists: async (file) => exists(file),
    readFile: async (file) => overrideFiles.get(file) ?? readText(file),
    containsSync: contains,
    contains: async (root, file) => contains(root, file),
  };
}

function createEngine(
  roots: string[],
  overrides: Record<string, string>,
): { engine: Liquid; fs: FS } {
  const layered = layeredFs(roots, overrides);
  const engine = new Liquid({
    root: roots,
    extname: ".md",
    strictVariables: true,
    strictFilters: true,
    lenientIf: true,
    fs: layered,
  });
  return { engine, fs: layered };
}

function loadFragment(
  layers: FS,
  roots: string[],
  fragment: string,
): { text: string; filepath: string } {
  for (const root of roots) {
    const filepath = resolveWithExt(root, fragment, ".md");
    if (layers.existsSync(filepath)) {
      return { text: layers.readFileSync(filepath), filepath };
    }
  }
  throw new Error(`Prompt fragment "${fragment}" not found`);
}

/** A configured overlay directory; `~` and relative paths follow run-config paths. */
function overlayDir(
  repoRoot: string,
  configured: string | undefined,
): string | undefined {
  return configured === undefined
    ? undefined
    : path.resolve(repoRoot, expandHome(configured));
}

/** One overlay rank, most specific first: a directory and its config text. */
interface PromptOverlayLayer {
  dir?: string;
  overrides: Record<string, string>;
}

/**
 * A lower layer's config text applies only when no higher layer supplies the
 * same fragment. A same-layer directory file loses to the layer's own text.
 */
function higherLayerSupplies(
  layers: readonly PromptOverlayLayer[],
  rank: number,
  name: string,
): boolean {
  return layers
    .slice(0, rank)
    .some(
      (layer) =>
        layer.overrides[name] !== undefined ||
        (layer.dir !== undefined &&
          fs.existsSync(resolveWithExt(layer.dir, name, ".md"))),
    );
}

/**
 * Loads and renders prompt templates through LiquidJS. Lookup order (shadowing):
 * 1. In-memory `overrides`
 * 2. `overrideDirs` in order
 * 3. `builtinDir`
 *
 * `defaults` are launch-wide variables merged under every render's own vars:
 * an explicit var wins, so callers that do not know a default still render.
 */
/** Rejects non-string override bodies before the engine sees them. */
function checkOverrides(overrides: Record<string, string>): void {
  for (const [name, content] of Object.entries(overrides)) {
    if (typeof content !== "string") {
      throw new TypeError(`prompt override "${name}" must be a string`);
    }
  }
}

/** Every quoted include tag name in `text`: literal and computed, in document order. */
const INCLUDE_TAG = /\{%-?\s*include\s+(?:"([^"]*)"|'([^']*)')[^%]*%\}/g;

export function includeTagNames(text: string): string[] {
  const names: string[] = [];
  for (const match of text.matchAll(INCLUDE_TAG)) {
    const name = match[1] ?? match[2];
    if (name !== undefined) names.push(name);
  }
  return names;
}

/**
 * Parses a computed include name: exactly one `{{ name }}` with a plain
 * identifier and literal prefix and suffix. Filters, expressions, two
 * variables or another brace pair are undefined; the prompt lint reports them.
 */
export function parseComputedInclude(
  name: string,
): ComputedPromptInclude | undefined {
  if (!name.includes("{{")) return undefined;
  const match = /^([^{}|]*)\{\{\s*([A-Za-z_]\w*)\s*\}\}([^{}|]*)$/.exec(name);
  if (match === null) return undefined;
  const [, prefix, variable, suffix] = match;
  if (prefix === undefined || variable === undefined || suffix === undefined) {
    return undefined;
  }
  return { name, prefix, variable, suffix };
}

/** The analyzer closures a prompt library renders and validates with. */
function promptAnalyzer(
  engine: ReturnType<typeof createEngine>["engine"],
  layers: ReturnType<typeof createEngine>["fs"],
  roots: string[],
): {
  requiredVariables: (
    fragment: string,
    vars: Record<string, unknown>,
  ) => string[];
  requireVars: (fragment: string, vars: Record<string, unknown>) => void;
} {
  function requiredVariables(
    fragment: string,
    vars: Record<string, unknown>,
    seen = new Set<string>(),
  ): string[] {
    if (seen.has(fragment)) return [];
    seen.add(fragment);
    const { text, filepath } = loadFragment(layers, roots, fragment);
    const analysis = engine.parseAndAnalyzeSync(text, filepath);
    const names = new Set(Object.keys(analysis.globals));
    for (const computed of computedInLiteralGraph(fragment, text)) {
      names.add(computed.variable);
      const raw = vars[computed.variable];
      // A computed include the turn guards on an empty value renders no
      // fragment; the analyzer cannot see the branch, so it skips that case.
      if (raw === undefined || raw === "") continue;
      const value = typeof raw === "string" ? raw : String(raw);
      const concrete = `${computed.prefix}${value}${computed.suffix}`;
      for (const name of requiredVariables(concrete, vars, seen)) {
        names.add(name);
      }
    }
    return [...names];
  }

  function computedInLiteralGraph(
    fragment: string,
    text: string,
  ): ComputedPromptInclude[] {
    const seen = new Set<string>([fragment]);
    const tagNames = new Set<string>();
    const computed: ComputedPromptInclude[] = [];
    function visit(current: string): void {
      for (const included of includeTagNames(current)) {
        if (tagNames.has(included)) continue;
        tagNames.add(included);
        const parsed = parseComputedInclude(included);
        if (parsed !== undefined) {
          computed.push(parsed);
          continue;
        }
        if (included.includes("{{") || seen.has(included)) continue;
        seen.add(included);
        visit(loadFragment(layers, roots, included).text);
      }
    }
    visit(text);
    return computed;
  }
  const requireVars = (fragment: string, vars: Record<string, unknown>) => {
    const missing = requiredVariables(fragment, vars).filter(
      (v) => !(v in vars),
    );
    if (missing.length > 0) {
      throw new Error(
        `Missing required prompt variables for "${fragment}": ${missing.join(
          ", ",
        )}`,
      );
    }
  };
  return { requiredVariables, requireVars };
}

function mergedContext(
  layers: readonly Record<string, unknown>[],
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  const ctx: Record<string, unknown> = {};
  const all = extra === undefined ? layers : [...layers, extra];
  for (const layer of all) {
    const descs = Object.getOwnPropertyDescriptors(layer);
    for (const key of Object.keys(descs)) {
      const desc = descs[key]!;
      if ("value" in desc) {
        Object.defineProperty(ctx, key, {
          enumerable: true,
          configurable: true,
          writable: true,
          value: desc.value,
        });
        continue;
      }
      const get = desc.get;
      let done = false;
      let memo: unknown;
      Object.defineProperty(ctx, key, {
        enumerable: true,
        configurable: true,
        get(): unknown {
          if (get !== undefined && !done) {
            memo = get.call(layer);
            done = true;
          }
          return memo;
        },
        set(next: unknown): void {
          Object.defineProperty(ctx, key, {
            enumerable: true,
            configurable: true,
            writable: true,
            value: next,
          });
        },
      });
    }
  }
  return ctx;
}

/**
 * Defines a memoized lazy prompt variable: the first read computes the value,
 * and a later assignment stores an override instead of recomputing it.
 */
export function defineLazyPromptVar(
  vars: Record<string, unknown>,
  key: string,
  compute: () => unknown,
): void {
  let value: unknown;
  let initialized = false;
  Object.defineProperty(vars, key, {
    configurable: true,
    enumerable: true,
    get(): unknown {
      if (!initialized) {
        value = compute();
        initialized = true;
      }
      return value;
    },
    set(next: unknown): void {
      value = next;
      initialized = true;
    },
  });
}

export function loadPromptLibrary(opts: {
  builtinDir: string;
  overrideDirs?: string[];
  overrides?: Record<string, string>;
  defaults?: Record<string, unknown>;
  env?: Record<string, string>;
}): PromptLibrary {
  const overrideDirs = opts.overrideDirs ?? [];
  const roots = [...overrideDirs, opts.builtinDir];
  const overrides = opts.overrides ?? {};
  const rootLayer: Record<string, unknown> = {};
  Object.defineProperties(
    rootLayer,
    Object.getOwnPropertyDescriptors(opts.defaults ?? {}),
  );
  Object.defineProperty(rootLayer, "env", {
    enumerable: true,
    configurable: true,
    writable: true,
    value: opts.env ?? rootLayer.env ?? {},
  });
  checkOverrides(overrides);
  const { engine, fs: layers } = createEngine(roots, overrides);
  const { requiredVariables, requireVars } = promptAnalyzer(
    engine,
    layers,
    roots,
  );

  const makeScope = (
    scopeLayers: readonly Record<string, unknown>[],
  ): PromptLibrary => ({
    defaults: rootLayer,
    child(values: Record<string, unknown>): PromptLibrary {
      return makeScope([...scopeLayers, values]);
    },
    placeholders(
      fragment: string,
      vars: Record<string, unknown> = {},
    ): string[] {
      return requiredVariables(fragment, mergedContext(scopeLayers, vars));
    },
    render(fragment: string, vars?: Record<string, unknown>): string {
      loadFragment(layers, roots, fragment);
      const merged = mergedContext(scopeLayers, vars);
      requireVars(fragment, merged);
      try {
        return engine.renderFileSync(fragment, merged);
      } catch (error) {
        const message = (error as Error).message ?? "";
        if (message.includes("ENOENT")) {
          const missing =
            /Failed to lookup "([^"]+)"/.exec(message)?.[1] ?? fragment;
          throw new Error(`Prompt fragment "${missing}" not found`);
        }
        throw error;
      }
    },
  });
  return makeScope([rootLayer]);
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
 * `process.execPath`) running the build's `bin/factory.ts validate`, both
 * absolute, so it runs from any task worktree and depends on neither PATH nor
 * the bin's exec bit. Resolved from the running build (packageRoot), never
 * from PATH or cwd. The optional path exists for tests; production always uses
 * the running build.
 */
export function validateCmd(
  binPath: string = path.join(packageRoot, "bin", "factory.ts"),
  execPath: string = process.execPath,
): string {
  return `${shellQuote(execPath)} ${shellQuote(binPath)} validate`;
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
export const DEFAULT_PROMPT_AUTHOR = "implementer";
/**
 * A render that knows no hierarchy: depth 1 and no saga reminder. The hierarchy
 * turns and the dry-run supply their own blocks.
 */
const HIERARCHY_DEFAULTS = {
  depth: "1",
  saga_reminder: "",
} as const;
/** The `FACTORY_PROMPT_*` entries of `source`, the environment prompts render. */
export function promptEnv(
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

/**
 * Templates live in the package `prompts/` dir. Every template can be overlaid
 * per file; the most specific layer wins: the run config's `promptsDir`, the
 * repo's `.factory/prompts/`, the process config's `promptsDir`, then the
 * shipped templates. Process calibration and the repo's `codingRules` replace
 * their fragment within their own layer, so a higher layer's file beats them;
 * an active preset's calibration criteria append to the resolved calibration.
 * Schema and config names render as
 * launch-wide defaults so turn code never passes them: the outcome and
 * task-frontmatter skeletons from the kernel schemas, task type names from the
 * process config, tier names from the run-config aliases, and the checks and
 * base-gate handoffs for renders whose turn carries no record.
 */
export function loadPrompts(
  process: ProcessConfig,
  targetOrRoot: LaunchTarget | string,
  options?: {
    aliases?: Record<string, unknown>;
    run?: RunConfig;
    repo?: RepoConfig;
    env?: Record<string, string>;
  },
): PromptLibrary {
  const target = asLaunchTarget(targetOrRoot);
  const { aliases, run, repo, env } = options ?? {};
  const builtinDir = path.join(packageRoot, "prompts");
  const preset = run?.preset;
  const presetCalibration = preset
    ? process.presets?.[preset]?.calibration?.trim()
    : undefined;

  // Most specific first: run, repo/workspace, process, then the shipped templates.
  const runLayer: PromptOverlayLayer = {
    dir: overlayDir(target.root, run?.promptsDir),
    overrides: {},
  };
  const repoLayer: PromptOverlayLayer = {
    dir: path.join(target.configDir, "prompts"),
    overrides: {},
  };
  const processLayer: PromptOverlayLayer = {
    dir: overlayDir(target.root, process.promptsDir),
    overrides:
      process.calibration === undefined
        ? {}
        : { calibration: process.calibration },
  };
  const layers = [runLayer, repoLayer, processLayer];
  if (repo?.codingRules !== undefined) {
    const codingRulesPath = path.resolve(target.root, repo.codingRules);
    if (!fs.existsSync(codingRulesPath)) {
      throw new Error(
        `coding rules file not found: ${repo.codingRules} (resolved to ${codingRulesPath})`,
      );
    }
    repoLayer.overrides["clean-code"] = fs.readFileSync(
      codingRulesPath,
      "utf8",
    );
  }
  const overrideDirs = layers.flatMap((layer) =>
    layer.dir === undefined ? [] : [layer.dir],
  );
  const overrides: Record<string, string> = {};
  for (const [rank, layer] of layers.entries()) {
    for (const [name, text] of Object.entries(layer.overrides)) {
      if (!higherLayerSupplies(layers, rank, name)) overrides[name] = text;
    }
  }
  if (presetCalibration) {
    const roots = [...overrideDirs, builtinDir];
    const base = (
      overrides.calibration ??
      loadFragment(layeredFs(roots, overrides), roots, "calibration").text
    ).trimEnd();
    overrides.calibration = base
      ? `${base}\n\n${presetCalibration}`
      : presetCalibration;
  }
  return loadPromptLibrary({
    builtinDir,
    overrideDirs,
    overrides,
    // An explicit env wins, including an empty object.
    env: env ?? promptEnv(),
    // Round 1 has no fix to judge; promptVars overrides this with the current
    // fix round's dispositions wherever they exist.
    // A reviewer includes its author's `<role>-body` fragment; the diff
    // reviewer's author is the implementer unless the turn names another.
    defaults: {
      validate_cmd: validateCmd(),
      author: DEFAULT_PROMPT_AUTHOR,
      cleanliness_revision: "false",
      // A one-repo project has no second worktree line; promptVars supplies the set.
      worktrees: "",
      // The multirepo cwd note; empty on a one-repo project.
      multirepo_note: multirepoNote(repo?.gitBackEnd),
      // A task with no environment notes renders none; promptVars supplies them per task.
      env_notes: "",
      prior_concerns: "",
      // A task with no finished knowledge deps renders no findings; promptVars supplies them.
      dep_findings: "",
      // A task without a milestone or with a limit-free milestone renders no limits;
      // buildVars supplies the milestone's limits line per task.
      milestone_limits: "",
      // No launch mode or no slow gate renders no QA slow-suite overlay.
      slow_gates: "",
      fix_dispositions: "",
      // A render that knows no flow step asks no standalone escalation.
      upscope_ask: "",
      outcome_schema: outcomeExampleVar(DEFAULT_PROMPT_AUTHOR, "any"),
      task_frontmatter: taskFrontmatterVar(),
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
    },
  });
}
