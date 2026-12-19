import fs from "node:fs";
import path from "node:path";
import { type FS, Liquid } from "liquidjs";
import { hostOs } from "../core/os/index.js";
import { cliEntryPath } from "../core/package-root.js";
import { BASE_GATES_NOT_RECORDED } from "./baseline.js";
import { asLaunchTarget, packageRoot } from "./config.js";
import { expandHome } from "./config/paths.js";
import { outcomeExampleVar } from "./outcome-example.js";
import { goalSchemasDir, outcomeSchemaPathForGoal } from "./outcome-schemas.js";
import {
  taskFrontmatterVar,
  taskTypesVar,
  milestoneFieldsVar,
  tierNamesVar,
} from "./prompt-schema.js";
import { multirepoNote } from "./prompt-worktrees.js";
import {
  outcomeSchema,
  type LaunchTarget,
  type ProcessConfig,
  type RepoConfig,
  type RunConfig,
} from "./types.js";
import type { ComputedPromptInclude, PromptLibrary } from "./prompts-types.js";
export type { ComputedPromptInclude, PromptLibrary } from "./prompts-types.js";

/**
 * Prompt templates render through LiquidJS in strict mode: an unknown variable
 * or filter is a render error. Templates live in the package `prompts/` dir
 * under `top/initial/`, `top/resumed/`, `top/messages/` and `include/`; every
 * layer mirrors that tree. Bare top names resolve per layer to
 * `top/initial/<name>.md` then `top/messages/<name>.md` (`top/resumed/`
 * templates are named only by their full identity, which the turn selects when
 * it resumes a session); `{% include %}` names resolve relative to each
 * layer's `include/` dir. Any template may carry `<template>.addendum.md`
 * addenda in layers at or more specific than the layer supplying the base
 * text, stacked least specific first at the base's `{% addendum %}` marker
 * or appended to its end. `loadPrompts` describes the layer order.
 */

function resolveWithExt(dir: string, file: string, ext: string): string {
  return path.resolve(dir, path.extname(file) ? file : file + ext);
}

/** One overlay rank, most specific first: a mirrored prompts dir plus config text. */
interface PromptLayer {
  dir?: string;
  /** Config text by full identity, e.g. `include/rules/calibration`. */
  texts?: Record<string, string>;
  /** In-memory addendum texts by identity, in stacking order within the layer. */
  addenda?: Record<string, readonly string[]>;
  /** True for the config-overrides layer, whose texts outrank shipped templates. */
  overrides?: boolean;
  /** True for a bundled-prompt snapshot loaded once per process. */
  frozen?: boolean;
}

/** The placement marker an addendum stack replaces (first occurrence only). */
const ADDENDUM_MARKER = /\{%-?\s*addendum\s*-?%\}/;

function normalizeIdentity(name: string): string {
  return name.endsWith(".md") ? name.slice(0, -".md".length) : name;
}

/** An overrides key: bare names name a top initial template, slashes are identities. */
function overrideIdentity(key: string): string {
  return key.includes("/")
    ? normalizeIdentity(key)
    : `top/initial/${normalizeIdentity(key)}`;
}

function layerDir(layer: PromptLayer): string | undefined {
  return layer.dir === undefined ? undefined : path.resolve(layer.dir);
}

/** A frozen layer's text lookup keeps Windows case-insensitive path behavior. */
function frozenTextOf(
  layer: PromptLayer,
  identity: string,
): string | undefined {
  const texts = layer.texts ?? {};
  const exact = texts[identity];
  if (exact !== undefined) return exact;
  if (hostOs().platform !== "windows") return undefined;
  const wanted = identity.toLowerCase();
  for (const [key, text] of Object.entries(texts)) {
    if (key.toLowerCase() === wanted) return text;
  }
  return undefined;
}

/** A frozen layer's addendum lookup keeps Windows case-insensitive path behavior. */
function frozenAddendaOf(
  layer: PromptLayer,
  identity: string,
): readonly string[] {
  const addenda = layer.addenda ?? {};
  const exact = addenda[identity];
  if (exact !== undefined && exact.length > 0) return exact;
  if (hostOs().platform !== "windows") return [];
  const wanted = identity.toLowerCase();
  for (const [key, texts] of Object.entries(addenda)) {
    if (key.toLowerCase() === wanted && texts.length > 0) return texts;
  }
  return [];
}

function layerSupplies(layer: PromptLayer, identity: string): boolean {
  if (layer.frozen) return frozenTextOf(layer, identity) !== undefined;
  if (layer.texts?.[identity] !== undefined) return true;
  const dir = layerDir(layer);
  return dir !== undefined && fs.existsSync(path.join(dir, `${identity}.md`));
}

function layerText(layer: PromptLayer, identity: string): string {
  if (layer.frozen) {
    const text = frozenTextOf(layer, identity);
    if (text !== undefined) return text;
    throw new Error(`Prompt fragment "${identity}" not found`);
  }
  const text = layer.texts?.[identity];
  if (text !== undefined) return text;
  return fs.readFileSync(path.join(layerDir(layer)!, `${identity}.md`), "utf8");
}

function layerAddenda(layer: PromptLayer, identity: string): string[] {
  if (layer.frozen) return [...frozenAddendaOf(layer, identity)];
  const texts: string[] = [];
  const dir = layerDir(layer);
  if (dir !== undefined) {
    const file = path.join(dir, `${identity}.addendum.md`);
    if (fs.existsSync(file)) texts.push(fs.readFileSync(file, "utf8"));
  }
  texts.push(...(layer.addenda?.[identity] ?? []));
  return texts;
}

function layerHasAddendum(layer: PromptLayer, identity: string): boolean {
  if (layer.frozen) return frozenAddendaOf(layer, identity).length > 0;
  if ((layer.addenda?.[identity]?.length ?? 0) > 0) return true;
  const dir = layerDir(layer);
  return (
    dir !== undefined &&
    fs.existsSync(path.join(dir, `${identity}.addendum.md`))
  );
}

/** The most specific layer rank supplying `top/initial/<name>` or its addendum, or -1. */
function initialRankOf(layers: readonly PromptLayer[], name: string): number {
  const identity = `top/initial/${name}`;
  return layers.findIndex(
    (layer) =>
      layerSupplies(layer, identity) || layerHasAddendum(layer, identity),
  );
}

/**
 * The `top/resumed/` identity a bare `name` resolves to, or undefined: resumed
 * wins only when its layer is at least as specific as the most specific layer
 * supplying `top/initial/<name>` or its addendum, and no overrides layer
 * supplies the initial.
 */
function resumedIdentityOf(
  layers: readonly PromptLayer[],
  name: string,
): string | undefined {
  const initial = `top/initial/${name}`;
  if (
    layers.some(
      (layer) => layer.overrides === true && layerSupplies(layer, initial),
    )
  ) {
    return undefined;
  }
  const resumed = `top/resumed/${name}`;
  const rank = layers.findIndex((layer) => layerSupplies(layer, resumed));
  if (rank < 0) return undefined;
  const initialRank = initialRankOf(layers, name);
  return initialRank < 0 || rank <= initialRank ? resumed : undefined;
}

/** The bare `top/resumed/` names `layer` supplies on disk, added to `into`. */
function diskResumedNames(layer: PromptLayer, into: Set<string>): void {
  if (layer.frozen) return;
  const dir = layerDir(layer);
  if (dir === undefined) return;
  const resumedDir = path.join(dir, "top", "resumed");
  if (!fs.existsSync(resumedDir)) return;
  for (const entry of fs.readdirSync(resumedDir, {
    withFileTypes: true,
  })) {
    if (
      !entry.isFile() ||
      !entry.name.endsWith(".md") ||
      entry.name.endsWith(".addendum.md")
    ) {
      continue;
    }
    into.add(normalizeIdentity(entry.name));
  }
}

/** The bare `top/resumed/` text identities in `layer`, added to `into`. */
function textResumedNames(layer: PromptLayer, into: Set<string>): void {
  const prefix = "top/resumed/";
  for (const identity of Object.keys(layer.texts ?? {})) {
    if (!identity.startsWith(prefix)) continue;
    const name = normalizeIdentity(identity.slice(prefix.length));
    if (name !== "" && !name.includes("/")) into.add(name);
  }
}

/** The bare `top/resumed/` names any layer supplies, sorted. */
function resumedNamesOf(layers: readonly PromptLayer[]): string[] {
  const names = new Set<string>();
  for (const layer of layers) {
    diskResumedNames(layer, names);
    textResumedNames(layer, names);
  }
  return [...names].sort();
}

/** The dir of the layer supplying `identity`'s base text; the first dir as fallback. */
function supplyingDir(
  layers: readonly PromptLayer[],
  identity: string,
): string | undefined {
  const rank = layers.findIndex((layer) => layerSupplies(layer, identity));
  const dir = rank < 0 ? undefined : layerDir(layers[rank]!);
  return (
    dir ?? layers.map(layerDir).find((candidate) => candidate !== undefined)
  );
}

/** The base file a render of `identity` comes from, plus the addendum files stacked onto it. */
function sourceOf(
  layers: readonly PromptLayer[],
  identity: string,
): { filepath: string; addenda: string[] } {
  const dir = supplyingDir(layers, identity);
  const baseRank = layers.findIndex((layer) => layerSupplies(layer, identity));
  const addenda: string[] = [];
  for (let rank = baseRank; rank >= 0; rank -= 1) {
    const layer = layers[rank]!;
    const layerDirName = layerDir(layer);
    if (layerDirName === undefined) continue;
    const file = path.join(layerDirName, `${identity}.addendum.md`);
    if (layer.frozen) {
      if (frozenAddendaOf(layer, identity).length > 0) addenda.push(file);
    } else if (fs.existsSync(file)) addenda.push(file);
  }
  return {
    filepath:
      dir === undefined ? `${identity}.md` : path.join(dir, `${identity}.md`),
    addenda,
  };
}

/** An error naming the files whose merged text it came from. */
function withSourceContext(
  layers: readonly PromptLayer[],
  identity: string,
  error: unknown,
): unknown {
  if (!(error instanceof Error)) return error;
  const { filepath, addenda } = sourceOf(layers, identity);
  if (addenda.length === 0) return error;
  return new Error(
    `${error.message} (source: ${filepath}; addenda: ${addenda.join(", ")}; line numbers count the merged base and addendum text)`,
  );
}

/**
 * The fragment identity an error message names: a not-found prompt name as
 * written, or a LiquidJS lookup failure mapped to its `include/` identity.
 */
function missingFragmentIdentity(message: string): string | undefined {
  const notFound = /Prompt fragment "([^"]+)" not found/.exec(message)?.[1];
  if (notFound !== undefined) return notFound;
  const lookup = /Failed to lookup "([^"]+)"/.exec(message)?.[1];
  if (lookup === undefined) return undefined;
  const identity = normalizeIdentity(lookup);
  return identity.startsWith("include/") ? identity : `include/${identity}`;
}

/**
 * The text a render sees for `identity`: the most specific layer's base text
 * with every addendum from that layer or a more specific one stacked least
 * specific first. With no addenda the base text is unchanged; a base holding
 * the `{% addendum %}` marker takes the joined addenda there, and any other
 * base takes them appended after a blank line (an empty base takes them alone).
 */
function effectiveText(
  layers: readonly PromptLayer[],
  identity: string,
): string | undefined {
  const baseRank = layers.findIndex((layer) => layerSupplies(layer, identity));
  if (baseRank < 0) return undefined;
  const base = layerText(layers[baseRank]!, identity);
  const addenda: string[] = [];
  for (let rank = baseRank; rank >= 0; rank -= 1) {
    addenda.push(...layerAddenda(layers[rank]!, identity));
  }
  if (addenda.length === 0) return base;
  const joined = addenda.join("\n\n");
  if (ADDENDUM_MARKER.test(base))
    return base.replace(ADDENDUM_MARKER, () => joined);
  const trimmed = base.trimEnd();
  return trimmed ? `${trimmed}\n\n${joined}` : joined;
}

/**
 * The identity `fragment` names: a slashed name is its own identity; a bare
 * name is a top prompt, resolved per layer under `top/initial/` then
 * `top/messages/`. One layer supplying both folders for a bare name is
 * ambiguous and throws.
 */
function resolveIdentity(
  layers: readonly PromptLayer[],
  fragment: string,
): string {
  const name = normalizeIdentity(fragment);
  if (name.includes("/")) {
    if (layers.some((layer) => layerSupplies(layer, name))) return name;
    throw new Error(`Prompt fragment "${fragment}" not found`);
  }
  for (const layer of layers) {
    const initial = `top/initial/${name}`;
    const messages = `top/messages/${name}`;
    const inInitial = layerSupplies(layer, initial);
    const inMessages = layerSupplies(layer, messages);
    if (inInitial && inMessages) {
      throw new Error(
        `Prompt fragment "${name}" is ambiguous: defined in both top/initial/${name} and top/messages/${name} in the same prompt layer`,
      );
    }
    if (inInitial) return initial;
    if (inMessages) return messages;
  }
  throw new Error(`Prompt fragment "${fragment}" not found`);
}

function loadByIdentity(
  layers: readonly PromptLayer[],
  identity: string,
): { text: string; filepath: string; identity: string } {
  const text = effectiveText(layers, identity);
  if (text === undefined) {
    throw new Error(`Prompt fragment "${identity}" not found`);
  }
  const { filepath } = sourceOf(layers, identity);
  return { text, filepath, identity };
}

function loadFragment(
  layers: readonly PromptLayer[],
  fragment: string,
): { text: string; filepath: string; identity: string } {
  return loadByIdentity(layers, resolveIdentity(layers, fragment));
}

/**
 * The fragment a turn names first: a resumed turn uses a bare prompt's
 * `top/resumed/` template when the library has one, and any other fragment is
 * unchanged. A resumed template applies only when its layer is at least as
 * specific as the layer supplying the initial template or its addendum, and no
 * config override targets the initial template.
 */
export function firstAskFragment(
  library: PromptLibrary,
  prompt: string,
  resumed: boolean,
): string {
  const name = normalizeIdentity(prompt);
  if (resumed && !name.includes("/")) {
    if (library.resumedIdentity !== undefined) {
      return library.resumedIdentity(name) ?? prompt;
    }
    const identity = `top/resumed/${name}`;
    if (library.has?.(identity) === true) return identity;
  }
  return prompt;
}

/** The identity a candidate template path under a layer dir names, if any. */
function identityFromPath(
  dirs: readonly string[],
  file: string,
): string | undefined {
  for (const dir of dirs) {
    const rel = path.relative(dir, file);
    if (rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return normalizeIdentity(rel.split(path.sep).join("/"));
    }
  }
  return undefined;
}

/** Registers the no-op `addendum` tag: a marker no addendum stack replaced renders nothing. */
export function registerAddendumTag(engine: Liquid): void {
  engine.registerTag("addendum", {
    parse() {},
    render() {
      return "";
    },
  });
}

function createEngine(layers: readonly PromptLayer[]): Liquid {
  const dirs = layers.flatMap((layer) => {
    const dir = layerDir(layer);
    return dir === undefined ? [] : [dir];
  });
  const frozenDirs = layers.flatMap((layer) => {
    const dir = layer.frozen ? layerDir(layer) : undefined;
    return dir === undefined ? [] : [dir];
  });
  const underFrozen = (file: string): boolean =>
    frozenDirs.some((dir) => {
      const rel = path.relative(dir, file);
      return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
    });
  /** Whether `file` is the base file of the dir supplying its identity. */
  const suppliesAt = (file: string, identity: string): boolean => {
    const dir = supplyingDir(layers, identity);
    return (
      dir !== undefined &&
      path.resolve(file) === path.join(dir, `${identity}.md`)
    );
  };
  const effective = (file: string): string | undefined => {
    const identity = identityFromPath(dirs, file);
    if (identity === undefined) return undefined;
    return suppliesAt(file, identity)
      ? effectiveText(layers, identity)
      : undefined;
  };
  const contains = (root: string, file: string): boolean => {
    if (file === root || file.startsWith(`${root}${path.sep}`)) return true;
    try {
      const rel = path.relative(fs.realpathSync(root), fs.realpathSync(file));
      return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
    } catch {
      return false;
    }
  };
  const layered: FS = {
    sep: path.sep,
    dirname: (file) => path.dirname(file),
    resolve: resolveWithExt,
    existsSync: (file) =>
      effective(file) !== undefined ||
      (!underFrozen(file) && fs.existsSync(file)),
    readFileSync: (file) => {
      const text = effective(file);
      if (text !== undefined) return text;
      if (underFrozen(file)) {
        throw new Error(`ENOENT: no such file or directory, open '${file}'`);
      }
      return fs.readFileSync(file, "utf8");
    },
    exists: async (file) =>
      effective(file) !== undefined ||
      (!underFrozen(file) && fs.existsSync(file)),
    readFile: async (file) => {
      const text = effective(file);
      if (text !== undefined) return text;
      if (underFrozen(file)) {
        throw new Error(`ENOENT: no such file or directory, open '${file}'`);
      }
      return fs.readFileSync(file, "utf8");
    },
    containsSync: contains,
    contains: async (root, file) => contains(root, file),
  };
  const engine = new Liquid({
    root: dirs,
    partials: dirs.map((dir) => path.join(dir, "include")),
    extname: ".md",
    strictVariables: true,
    strictFilters: true,
    lenientIf: true,
    fs: layered,
  });
  registerAddendumTag(engine);
  return engine;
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
  engine: Liquid,
  layers: readonly PromptLayer[],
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
    const { text, filepath, identity } = loadFragment(layers, fragment);
    if (seen.has(identity)) return [];
    seen.add(identity);
    let analysis: ReturnType<typeof engine.parseAndAnalyzeSync>;
    try {
      analysis = engine.parseAndAnalyzeSync(text, filepath);
    } catch (error) {
      const missing = missingFragmentIdentity((error as Error).message ?? "");
      if (missing !== undefined) {
        throw new Error(`Prompt fragment "${missing}" not found`);
      }
      throw withSourceContext(layers, identity, error);
    }
    const names = new Set(Object.keys(analysis.globals));
    for (const computed of computedInLiteralGraph(identity, text)) {
      names.add(computed.variable);
      const raw = vars[computed.variable];
      // A computed include the turn guards on an empty value renders no
      // fragment; the analyzer cannot see the branch, so it skips that case.
      if (raw === undefined || raw === "") continue;
      const value = typeof raw === "string" ? raw : String(raw);
      const concrete = normalizeIdentity(
        `${computed.prefix}${value}${computed.suffix}`,
      );
      for (const name of requiredVariables(`include/${concrete}`, vars, seen)) {
        names.add(name);
      }
    }
    return [...names];
  }

  function computedInLiteralGraph(
    identity: string,
    text: string,
  ): ComputedPromptInclude[] {
    const seen = new Set<string>([identity]);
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
        if (included.includes("{{") || included.includes("/../")) continue;
        const child = `include/${normalizeIdentity(included)}`;
        if (seen.has(child)) continue;
        seen.add(child);
        visit(loadByIdentity(layers, child).text);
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

/** Drops a dir a more specific layer already carries, keeping the layer's texts and addenda. */
function dedupeLayerDirs(layers: readonly PromptLayer[]): PromptLayer[] {
  const seen = new Set<string>();
  return layers.map((layer) => {
    const dir = layerDir(layer);
    if (dir === undefined) return layer;
    if (seen.has(dir)) return { ...layer, dir: undefined };
    seen.add(dir);
    return layer;
  });
}

/** The mirrored path a flat file's basename belongs at in the shipped tree. */
function mirrorTarget(shippedDir: string, name: string): string | undefined {
  for (const top of ["top/initial", "top/resumed", "top/messages"]) {
    const candidate = `${top}/${name}.md`;
    if (fs.existsSync(path.join(shippedDir, candidate))) return candidate;
  }
  const matches: string[] = [];
  const visit = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.name === `${name}.md`) {
        matches.push(path.relative(shippedDir, full).split(path.sep).join("/"));
      }
    }
  };
  const includeDir = path.join(shippedDir, "include");
  if (fs.existsSync(includeDir)) visit(includeDir);
  return matches.sort()[0];
}

/** The identity a flat addendum file extends, or undefined for a plain template. */
function flatAddendumIdentity(name: string): string | undefined {
  return name.endsWith(".addendum.md")
    ? name.slice(0, -".addendum.md".length)
    : undefined;
}

/** Throws on a flat file under `dir`: the mirrored loader never reads it. */
function checkFlatDir(
  layers: readonly PromptLayer[],
  shippedDir: string | undefined,
  dir: string,
): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (
      !entry.isFile() ||
      !entry.name.endsWith(".md") ||
      entry.name === "README.md"
    ) {
      continue;
    }
    const file = path.join(dir, entry.name);
    const addendum = flatAddendumIdentity(entry.name);
    if (
      addendum !== undefined &&
      !layers.some((candidate) => layerSupplies(candidate, addendum))
    ) {
      throw new Error(
        `prompt layout: orphan addendum "${file}" has no base template "${addendum}" in any layer`,
      );
    }
    const identity = addendum ?? normalizeIdentity(entry.name);
    const target =
      shippedDir === undefined ? undefined : mirrorTarget(shippedDir, identity);
    const move =
      target === undefined
        ? "move it under include/ mirroring the shipped prompts/include tree"
        : `move it to ${target}`;
    throw new Error(
      `prompt layout: flat file "${file}" is never read; ${move}`,
    );
  }
}

/** Suffix match following the host filesystem's case sensitivity. */
function matchesPromptSuffix(name: string, suffix: string): boolean {
  return hostOs().platform === "windows"
    ? name.toLowerCase().endsWith(suffix)
    : name.endsWith(suffix);
}

/** Every `*.addendum.md` file under `dir`, at any depth. */
function walkAddendumFiles(dir: string): string[] {
  const found: string[] = [];
  const visit = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (
        entry.isFile() &&
        matchesPromptSuffix(entry.name, ".addendum.md")
      ) {
        found.push(full);
      }
    }
  };
  visit(dir);
  return found;
}

/** Throws when an addendum under `dir` attaches to a base no layer supplies. */
function checkOrphanAddenda(layers: readonly PromptLayer[], dir: string): void {
  for (const file of walkAddendumFiles(dir)) {
    const relative = path.relative(dir, file).split(path.sep).join("/");
    const identity = relative.slice(0, -".addendum.md".length);
    if (!layers.some((layer) => layerSupplies(layer, identity))) {
      throw new Error(
        `prompt layout: orphan addendum "${file}" has no base template "${identity}" in any layer`,
      );
    }
  }
}

/** Every `*.md` file under `dir`, at any depth. */
function walkMarkdownFiles(dir: string): string[] {
  const found: string[] = [];
  const visit = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile() && matchesPromptSuffix(entry.name, ".md")) {
        found.push(full);
      }
    }
  };
  visit(dir);
  return found;
}

/** Throws on files left under `top/agent/`: that tree is never read. */
function checkStaleAgentDir(shippedDir: string | undefined, dir: string): void {
  const agentDir = path.join(dir, "top", "agent");
  if (!fs.existsSync(agentDir)) return;
  for (const file of walkMarkdownFiles(agentDir).sort()) {
    const base = path
      .relative(agentDir, file)
      .split(path.sep)
      .join("/")
      .slice(0, -".md".length);
    const target =
      shippedDir !== undefined &&
      fs.existsSync(path.join(shippedDir, "top", "messages", `${base}.md`))
        ? `top/messages/${base}.md`
        : `top/initial/${base}.md`;
    throw new Error(
      `prompt layout: stale file "${file}" under "top/agent/" is never read; move it to ${target}`,
    );
  }
}

/** The mirrored target for a flat snapshot file, using only captured identities. */
function frozenMirrorTarget(
  layer: PromptLayer,
  name: string,
): string | undefined {
  for (const top of ["top/initial", "top/resumed", "top/messages"]) {
    if (frozenTextOf(layer, `${top}/${name}`) !== undefined) {
      return `${top}/${name}.md`;
    }
  }
  const matches = Object.keys(layer.texts ?? {})
    .filter(
      (identity) =>
        identity.startsWith("include/") && identity.split("/").at(-1) === name,
    )
    .sort();
  const match = matches[0];
  return match === undefined ? undefined : `${match}.md`;
}

function frozenFlatError(
  layer: PromptLayer,
  dir: string,
  identity: string,
  addendum: boolean,
): Error {
  const file = path.join(dir, `${identity}.${addendum ? "addendum." : ""}md`);
  const target = frozenMirrorTarget(layer, identity);
  const move =
    target === undefined
      ? "move it under include/ mirroring the shipped prompts/include tree"
      : `move it to ${target}`;
  return new Error(`prompt layout: flat file "${file}" is never read; ${move}`);
}

function frozenOrphanError(dir: string, identity: string): Error {
  const file = path.join(dir, `${identity}.addendum.md`);
  return new Error(
    `prompt layout: orphan addendum "${file}" has no base template "${identity}" in any layer`,
  );
}

function checkFrozenStaleAgent(
  layer: PromptLayer,
  dir: string,
  texts: Record<string, string>,
  addenda: Record<string, readonly string[]>,
): void {
  const stale = [...Object.keys(texts), ...Object.keys(addenda)]
    .filter((identity) => identity.startsWith("top/agent/"))
    .sort()[0];
  if (stale === undefined) return;
  const base = stale.slice("top/agent/".length);
  const target =
    frozenTextOf(layer, `top/messages/${base}`) !== undefined
      ? `top/messages/${base}.md`
      : `top/initial/${base}.md`;
  const file = path.join(
    dir,
    `${stale}.${stale in texts ? "" : "addendum."}md`,
  );
  throw new Error(
    `prompt layout: stale file "${file}" under "top/agent/" is never read; move it to ${target}`,
  );
}

function checkFrozenAddenda(
  layers: readonly PromptLayer[],
  layer: PromptLayer,
  dir: string,
  addenda: Record<string, readonly string[]>,
): void {
  for (const identity of Object.keys(addenda).sort()) {
    if (!layers.some((candidate) => layerSupplies(candidate, identity))) {
      throw frozenOrphanError(dir, identity);
    }
    if (!identity.includes("/") && identity !== "README") {
      throw frozenFlatError(layer, dir, identity, true);
    }
  }
}

/** Rejects captured snapshot files the live loader would reject, without disk reads. */
function checkFrozenLayerDir(
  layers: readonly PromptLayer[],
  layer: PromptLayer,
): void {
  const dir = layerDir(layer);
  if (dir === undefined) return;
  const texts = layer.texts ?? {};
  const addenda = layer.addenda ?? {};
  checkFrozenStaleAgent(layer, dir, texts, addenda);
  const flatText = Object.keys(texts)
    .sort()
    .find((identity) => !identity.includes("/") && identity !== "README");
  if (flatText !== undefined) {
    throw frozenFlatError(layer, dir, flatText, false);
  }
  checkFrozenAddenda(layers, layer, dir, addenda);
}

/**
 * Rejects files left in the pre-mirror layout: a `*.md` directly in a layer
 * dir is never read, so a shadow would silently stop applying.
 */
function checkFlatLayerDirs(
  layers: readonly PromptLayer[],
  shippedDir: string | undefined,
): void {
  for (const layer of layers) {
    const dir = layerDir(layer);
    if (layer.frozen) {
      if (dir !== undefined) checkFrozenLayerDir(layers, layer);
      continue;
    }
    if (dir !== undefined && fs.existsSync(dir)) {
      checkStaleAgentDir(shippedDir, dir);
      checkFlatDir(layers, shippedDir, dir);
      checkOrphanAddenda(layers, dir);
    }
  }
}

/**
 * Loads and renders prompt templates through LiquidJS over `layers`, most
 * specific first. `defaults` are launch-wide variables merged under every
 * render's own vars: an explicit var wins, so callers that do not know a
 * default still render.
 */
function libraryFromLayers(
  rawLayers: readonly PromptLayer[],
  opts: {
    defaults?: Record<string, unknown>;
    env?: Record<string, string>;
  },
): PromptLibrary {
  const shippedDir =
    rawLayers.at(-1) === undefined ? undefined : layerDir(rawLayers.at(-1)!);
  const layers = dedupeLayerDirs(rawLayers);
  checkFlatLayerDirs(layers, shippedDir);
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
  const engine = createEngine(layers);
  const { requiredVariables, requireVars } = promptAnalyzer(engine, layers);

  const makeScope = (
    scopeLayers: readonly Record<string, unknown>[],
  ): PromptLibrary => ({
    defaults: rootLayer,
    child(values: Record<string, unknown>): PromptLibrary {
      return makeScope([...scopeLayers, values]);
    },
    has(fragment: string): boolean {
      const name = normalizeIdentity(fragment);
      if (name.includes("/")) {
        return layers.some((layer) => layerSupplies(layer, name));
      }
      return layers.some(
        (layer) =>
          layerSupplies(layer, `top/initial/${name}`) ||
          layerSupplies(layer, `top/messages/${name}`),
      );
    },
    resumedIdentity(fragment: string): string | undefined {
      const name = normalizeIdentity(fragment);
      return name.includes("/") ? undefined : resumedIdentityOf(layers, name);
    },
    resumedNames(): string[] {
      return resumedNamesOf(layers);
    },
    placeholders(
      fragment: string,
      vars: Record<string, unknown> = {},
    ): string[] {
      return requiredVariables(fragment, mergedContext(scopeLayers, vars));
    },
    render(fragment: string, vars?: Record<string, unknown>): string {
      const { identity } = loadFragment(layers, fragment);
      const merged = mergedContext(scopeLayers, vars);
      requireVars(identity, merged);
      try {
        return engine.renderFileSync(identity, merged);
      } catch (error) {
        const message = (error as Error).message ?? "";
        if (
          message.includes("ENOENT") ||
          message.includes("Failed to lookup")
        ) {
          const missing = missingFragmentIdentity(message) ?? fragment;
          throw new Error(`Prompt fragment "${missing}" not found`);
        }
        throw withSourceContext(layers, identity, error);
      }
    },
  });
  return makeScope([rootLayer]);
}

export function loadPromptLibrary(opts: {
  builtinDir: string;
  overrideDirs?: string[];
  overrides?: Record<string, string>;
  defaults?: Record<string, unknown>;
  env?: Record<string, string>;
  /** Snapshot the bundled directory once per process instead of reading it per render. */
  snapshotBuiltin?: boolean;
}): PromptLibrary {
  const overrides = opts.overrides ?? {};
  checkOverrides(overrides);
  const texts: Record<string, string> = {};
  for (const [key, text] of Object.entries(overrides)) {
    texts[overrideIdentity(key)] = text;
  }
  const layers: PromptLayer[] = [
    ...(Object.keys(texts).length > 0 ? [{ texts, overrides: true }] : []),
    ...(opts.overrideDirs ?? []).map((dir) => ({ dir })),
    opts.snapshotBuiltin === true
      ? frozenBundledLayer(opts.builtinDir)
      : { dir: opts.builtinDir },
  ];
  return libraryFromLayers(layers, {
    defaults: opts.defaults,
    env: opts.env,
  });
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

/**
 * Templates live in the package `prompts/` dir in a mirrored tree: top
 * prompts under `top/initial/`, `top/resumed/` and `top/messages/` (named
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
const frozenBundledLayers = new Map<string, PromptLayer>();

/** Snapshot the packaged prompt tree once per path so landed prompt edits wait for a restart. */
function frozenBundledLayer(dir: string): PromptLayer {
  const resolved = path.resolve(dir);
  const cached = frozenBundledLayers.get(resolved);
  if (cached !== undefined) return cached;
  const texts: Record<string, string> = {};
  const addenda: Record<string, string[]> = {};
  for (const file of walkMarkdownFiles(resolved)) {
    const rel = path.relative(resolved, file).split(path.sep).join("/");
    if (matchesPromptSuffix(rel, ".addendum.md")) {
      const identity = rel.slice(0, -".addendum.md".length);
      let list = addenda[identity];
      if (list === undefined) {
        list = [];
        addenda[identity] = list;
      }
      list.push(fs.readFileSync(file, "utf8"));
    } else {
      texts[rel.slice(0, -3)] = fs.readFileSync(file, "utf8");
    }
  }
  const layer: PromptLayer = { dir: resolved, texts, addenda, frozen: true };
  frozenBundledLayers.set(resolved, layer);
  return layer;
}

// Pin the packaged prompt snapshot at module load, before launch setup awaits preflight.
frozenBundledLayer(path.join(packageRoot, "prompts"));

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
  },
): PromptLibrary {
  const target = asLaunchTarget(targetOrRoot);
  const { aliases, run, repo, env, goalDir, runConfigPath } = options ?? {};
  const schemasDir =
    goalDir === undefined ? undefined : goalSchemasDir(goalDir);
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
  const repoLayer: PromptLayer = {
    dir: path.join(target.configDir, "prompts"),
  };
  const processLayer: PromptLayer = {
    dir: overlayDir(target.root, process.promptsDir),
    ...(process.calibration === undefined
      ? {}
      : { texts: { "include/rules/calibration": process.calibration } }),
  };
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
  }
  const runConfigFile =
    runConfigPath !== undefined && fs.existsSync(runConfigPath)
      ? runConfigPath
      : undefined;
  return libraryFromLayers([runLayer, repoLayer, processLayer, builtinLayer], {
    // An explicit env wins, including an empty object.
    env: env ?? promptEnv(),
    // Round 1 has no fix to judge; promptVars overrides this with the current
    // fix round's dispositions wherever they exist.
    // A reviewer includes its author's body partial; the diff
    // reviewer's author is the implementer unless the turn names another.
    defaults: {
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
