/** Loading, layering and merging config files. */

import fs from "node:fs";
import path from "node:path";
import type { z } from "zod";
import { formatFindings, parseSchema, parseYaml } from "../findings.js";
import type { Finding } from "../findings.js";
import type {
  ConfigFiles,
  GitBackEndConfig,
  LaunchTarget,
  RepoConfig,
} from "../types.js";
import { parseManifestXml } from "./manifest-xml.js";
import { packageRoot } from "./repo-schema.js";
import type { LoadConfigOptions } from "./types.js";

/** True when `gitBackEnd` selects a multi-repo backend instead of single-repo `git`. */
export function isMultiRepoBackEnd(
  selection: RepoConfig["gitBackEnd"],
): selection is GitBackEndConfig {
  return selection !== undefined && selection !== "git";
}

/** True when `dir` holds at least one `.factory/{repo,process,run}.yaml` config layer. */
export function hasFactoryConfig(dir: string): boolean {
  return (
    fs.existsSync(path.join(dir, ".factory", "repo.yaml")) ||
    fs.existsSync(path.join(dir, ".factory", "process.yaml")) ||
    fs.existsSync(path.join(dir, ".factory", "run.yaml"))
  );
}

/**
 * Nearest launch root above `fromDir`: prefers the nearest `.factory/` config
 * directory (so a checked-out repo inside a workspace resolves to the workspace
 * holding `.factory/`), falling back to the nearest `.git` root.
 */
export function findLaunchRoot(fromDir: string): string | null {
  const start = path.resolve(fromDir);
  for (let dir = start; ; ) {
    if (hasFactoryConfig(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  for (let dir = start; ; ) {
    if (fs.existsSync(path.join(dir, ".git"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Builds a `repo`-kind launch target for a repository root. */
export function repoTarget(root: string): LaunchTarget {
  const resolved = path.resolve(root);
  return {
    kind: "repo",
    root: resolved,
    configDir: path.join(resolved, ".factory"),
  };
}

function asMapping(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

interface ConfiguredBackEnd {
  name?: string;
  layout: string;
}

function configuredBackEnd(repoFile: string): ConfiguredBackEnd | undefined {
  if (!fs.existsSync(repoFile)) return undefined;
  let text: string;
  try {
    text = fs.readFileSync(repoFile, "utf8");
  } catch {
    return undefined;
  }
  const parsed = parseYaml(text);
  if (!parsed.ok) return undefined;
  const backEnd = asMapping(asMapping(parsed.value)?.gitBackEnd);
  if (!backEnd) return undefined;
  const { name, layout } = backEnd;
  if (typeof layout !== "string" || layout.length === 0) return undefined;
  return {
    ...(typeof name === "string" && name.length > 0 ? { name } : {}),
    layout,
  };
}

function isWorkspaceLayout(
  root: string,
  configDir: string,
  layout: string,
): boolean {
  const fromRoot = path.resolve(root, layout);
  const rel = path.relative(configDir, fromRoot);
  if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
    return true;
  }
  return (
    !fs.existsSync(fromRoot) && fs.existsSync(path.resolve(configDir, layout))
  );
}

function existingLayoutFile(
  root: string,
  configDir: string,
  layout: string,
): string | undefined {
  const fromRoot = path.resolve(root, layout);
  const rel = path.relative(configDir, fromRoot);
  if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
    return fs.existsSync(fromRoot) ? fromRoot : undefined;
  }
  if (fs.existsSync(fromRoot)) return fromRoot;
  const fromConfig = path.resolve(configDir, layout);
  return fs.existsSync(fromConfig) ? fromConfig : undefined;
}

function isWorkspaceRelativePath(value: string): boolean {
  return (
    value.length > 0 &&
    !path.isAbsolute(value) &&
    !value.startsWith("~") &&
    !value.split(/[\\/]/).includes("..")
  );
}

function projectRelativePath(entry: unknown): string | undefined {
  const obj = asMapping(entry);
  if (!obj) return undefined;
  const candidate =
    typeof obj.path === "string" && obj.path.length > 0
      ? obj.path
      : typeof obj.name === "string" && obj.name.length > 0
        ? obj.name
        : undefined;
  return candidate !== undefined && isWorkspaceRelativePath(candidate)
    ? candidate
    : undefined;
}

function parseManifestProjects(manifestFile: string): unknown[] | undefined {
  let xml: string;
  try {
    xml = fs.readFileSync(manifestFile, "utf8");
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = parseManifestXml(xml);
  } catch {
    return undefined;
  }
  const rootObj = asMapping(parsed);
  if (!rootObj || !("manifest" in rootObj)) return undefined;
  const manifestNode = rootObj.manifest;
  if (manifestNode === "" || manifestNode === undefined) return [];
  const manifestObj = asMapping(manifestNode);
  if (!manifestObj) return undefined;
  const rawProjects = manifestObj.project;
  if (rawProjects === undefined) return [];
  return Array.isArray(rawProjects) ? rawProjects : [rawProjects];
}

/**
 * True when an XML manifest lists `root` under `repo`-kind resolution
 * (project paths relative to `root`'s parent), false when parsed without
 * listing `root`, and undefined when unreadable or unparseable.
 */
function manifestListsLaunchRepo(
  manifestFile: string,
  root: string,
): boolean | undefined {
  const entries = parseManifestProjects(manifestFile);
  if (entries === undefined) return undefined;
  const parentDir = path.dirname(root);
  return entries.some((entry) => {
    const rel = projectRelativePath(entry);
    return rel !== undefined && path.resolve(parentDir, rel) === root;
  });
}

function resolveGitRepoKind(
  root: string,
  configDir: string,
  backEnd: ConfiguredBackEnd | undefined,
): LaunchTarget["kind"] {
  if (backEnd?.name !== "repo-xml") return "repo";
  const manifestFile = existingLayoutFile(root, configDir, backEnd.layout);
  if (manifestFile !== undefined) {
    const listed = manifestListsLaunchRepo(manifestFile, root);
    if (listed !== undefined) return listed ? "repo" : "workspace";
  }
  return isWorkspaceLayout(root, configDir, backEnd.layout)
    ? "workspace"
    : "repo";
}

function resolveNonGitKind(
  root: string,
  configDir: string,
  layout: string | undefined,
): LaunchTarget["kind"] {
  if (layout !== undefined) {
    if (isWorkspaceLayout(root, configDir, layout)) return "workspace";
    // Preserve repo-kind resolution for non-git unit fixtures whose layout sits at repo root.
    return fs.existsSync(path.resolve(root, layout)) ? "repo" : "workspace";
  }
  return fs.existsSync(path.join(configDir, "repos.xml"))
    ? "workspace"
    : "repo";
}

/**
 * Resolves the launch target (`repo` or `workspace`) once from the launch directory.
 * A git repository stays `repo` unless it configures a `repo-xml` manifest that does
 * not list the launch directory itself (a git-initialized umbrella); non-git
 * directories holding `.factory/` config and workspace layouts resolve as `workspace`.
 */
export function resolveLaunchTarget(launchDir: string): LaunchTarget {
  const root = path.resolve(launchDir);
  const configDir = path.join(root, ".factory");
  const backEnd = configuredBackEnd(path.join(configDir, "repo.yaml"));
  const kind = fs.existsSync(path.join(root, ".git"))
    ? resolveGitRepoKind(root, configDir, backEnd)
    : resolveNonGitKind(root, configDir, backEnd?.layout);
  return { kind, root, configDir };
}

/** Normalizes a launch target or directory path into a resolved `LaunchTarget`. */
export function asLaunchTarget(
  targetOrRoot: LaunchTarget | string,
): LaunchTarget {
  return typeof targetOrRoot === "string"
    ? resolveLaunchTarget(targetOrRoot)
    : targetOrRoot;
}

/** Resolves a `gitBackEnd.layout` path against a `repo` or `workspace` launch target. */
export function resolveLayoutFile(
  target: LaunchTarget,
  layout: string,
): string {
  const fromRoot = path.resolve(target.root, layout);
  if (target.kind === "repo") return fromRoot;
  const rel = path.relative(target.configDir, fromRoot);
  if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
    return fromRoot;
  }
  const fromConfig = path.resolve(target.configDir, layout);
  if (fs.existsSync(fromConfig)) return fromConfig;
  if (fs.existsSync(fromRoot)) return fromRoot;
  return fromConfig;
}

export class ConfigError extends Error {
  readonly findings: Finding[];
  readonly report: string;

  constructor(findings: Finding[]) {
    const report = formatFindings(
      `configuration is invalid (${findings.length} violation(s)):`,
      findings,
    );
    super(report);
    this.name = "ConfigError";
    this.findings = findings;
    this.report = report;
  }
}

export function configFilePaths(
  targetOrRoot: LaunchTarget | string,
  opts: LoadConfigOptions = {},
): ConfigFiles {
  const target = asLaunchTarget(targetOrRoot);
  return {
    repo: path.join(target.configDir, "repo.yaml"),
    processDefault: opts.processDefaultPath
      ? path.resolve(opts.processDefaultPath)
      : path.join(packageRoot, "config", "process.yaml"),
    processOverride: path.join(target.configDir, "process.yaml"),
    run: path.resolve(
      opts.runConfigPath ??
        globalThis.process.env.FACTORY_RUN_CONFIG ??
        path.join(target.configDir, "run.yaml"),
    ),
  };
}

/**
 * The process layer a finding blames: the repo override when it exists, the
 * package default otherwise.
 */
export function processFilePath(files: ConfigFiles): string {
  return fs.existsSync(files.processOverride)
    ? files.processOverride
    : files.processDefault;
}

interface Layer {
  data?: unknown;
  findings: Finding[];
}

/**
 * Parsed YAML by exact text. `makeGoal` and every launch re-read the same
 * default layers, and the 15KB package `process.yaml` alone costs 40-230ms
 * to re-parse; text is the key so distinct configs never collide. The cached
 * value stays in the map: every hit returns a fresh deep clone, so a
 * `z.unknown()` leaf (e.g. harness `options`) that zod passes through by
 * reference can never be mutated into the next load. Capped so long-lived
 * CLIs cannot grow it.
 */
const parsedYamlByText = new Map<string, ReturnType<typeof parseYaml>>();
const MAX_CACHED_LAYERS = 32;

function cachedYaml(text: string): ReturnType<typeof parseYaml> {
  const hit = parsedYamlByText.get(text);
  if (hit !== undefined)
    return hit.ok ? { ok: true, value: structuredClone(hit.value) } : hit;
  const parsed = parseYaml(text);
  if (parsedYamlByText.size >= MAX_CACHED_LAYERS) {
    const oldest = parsedYamlByText.keys().next().value;
    if (oldest !== undefined) parsedYamlByText.delete(oldest);
  }
  parsedYamlByText.set(text, parsed);
  return parsed.ok
    ? { ok: true, value: structuredClone(parsed.value) }
    : parsed;
}

export function readLayer(file: string): Layer {
  if (!fs.existsSync(file)) return { findings: [] };
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    return {
      findings: [
        {
          file,
          key: "(yaml)",
          message: (err as Error).message.split("\n")[0] ?? "parse error",
        },
      ],
    };
  }
  const parsed = cachedYaml(text);
  if (!parsed.ok) {
    return {
      findings: [
        {
          file,
          key: "(yaml)",
          message: parsed.message.split("\n")[0] ?? "parse error",
        },
      ],
    };
  }
  return {
    data: parsed.value ?? undefined,
    findings: [],
  };
}

export function parseLayer<T>(
  schema: z.ZodType<T>,
  data: unknown,
  fileFor: string | ((issue: z.core.$ZodIssue) => string),
  findings: Finding[],
): T | undefined {
  const result = parseSchema(schema, data, { empty: {} });
  if (result.ok) return result.data;
  pushLayerFindings(findings, fileFor, result.issues);
  return undefined;
}

/** Records every issue as a finding against the file that owns it. */
function pushLayerFindings(
  findings: Finding[],
  fileFor: string | ((issue: z.core.$ZodIssue) => string),
  issues: readonly z.core.$ZodIssue[],
): void {
  for (const issue of issues) {
    findings.push({
      file: typeof fileFor === "string" ? fileFor : fileFor(issue),
      key: issue.path.length > 0 ? issue.path.join(".") : "(root)",
      message: issue.message,
    });
  }
}

/** An unrecognized-keys issue: the schema is strict and the data names extras. */
function isUnrecognizedKeys(
  issue: z.core.$ZodIssue,
): issue is z.core.$ZodIssueUnrecognizedKeys {
  return issue.code === "unrecognized_keys";
}

/**
 * The data with every unrecognized key removed, following each issue's path
 * to the object that carries the extras. The input is not modified.
 */
function stripUnrecognizedKeys(
  data: unknown,
  issues: readonly z.core.$ZodIssue[],
): unknown {
  const clone: unknown = structuredClone(data ?? {});
  for (const issue of issues) {
    if (!isUnrecognizedKeys(issue)) continue;
    let node: unknown = clone;
    for (const segment of issue.path) {
      if (typeof node !== "object" || node === null) {
        node = undefined;
        break;
      }
      node = (node as Record<PropertyKey, unknown>)[segment];
    }
    if (typeof node !== "object" || node === null) continue;
    for (const key of issue.keys)
      delete (node as Record<PropertyKey, unknown>)[key];
  }
  return clone;
}

/** How often a lenient parse retries after stripping unknown keys. */
const LENIENT_ROUNDS = 10;

/**
 * Parses a layer while tolerating unknown keys: retired or newer keys are
 * stripped and the parse retries, so a read-only tool keeps working across
 * config generations. Genuine type errors still land in `findings`, without the stripped keys beside them.
 */
export function parseLayerLenient<T>(
  schema: z.ZodType<T>,
  data: unknown,
  fileFor: string | ((issue: z.core.$ZodIssue) => string),
  findings: Finding[],
): T | undefined {
  let current: unknown = data ?? {};
  for (let round = 0; round < LENIENT_ROUNDS; round++) {
    const result = parseSchema(schema, current);
    if (result.ok) return result.data;
    const issues = result.issues;
    if (!issues.some(isUnrecognizedKeys)) {
      pushLayerFindings(findings, fileFor, issues);
      return undefined;
    }
    current = stripUnrecognizedKeys(current, issues);
  }
  return parseLayer(schema, current, fileFor, findings);
}

interface MergeOptions {
  /** A `null` in the overlay removes the inherited key instead of replacing it. */
  nullDeletes?: boolean;
}

/** Arrays replace; plain objects merge key by key; null deletes when asked. */
export function deepMerge(
  base: unknown,
  override: unknown,
  opts: MergeOptions = {},
): unknown {
  if (override === undefined) return base;
  if (Array.isArray(base) || Array.isArray(override)) return override;
  if (
    base &&
    override &&
    typeof base === "object" &&
    typeof override === "object"
  ) {
    const out: Record<string, unknown> = {
      ...(base as Record<string, unknown>),
    };
    for (const [key, value] of Object.entries(
      override as Record<string, unknown>,
    )) {
      if (value === null && opts.nullDeletes) {
        delete out[key];
        continue;
      }
      out[key] = deepMerge(out[key], value, opts);
    }
    return out;
  }
  return override;
}
