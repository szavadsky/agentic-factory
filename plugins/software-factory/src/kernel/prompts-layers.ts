import fs from "node:fs";
import path from "node:path";
import { type FS, Liquid } from "liquidjs";
import { hostOs } from "../core/os/index.js";
import type { PromptLibrary, PromptLayer } from "./prompts-types.js";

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
  return path.resolve(dir, file.endsWith(ext) ? file : file + ext);
}

/** The placement marker an addendum stack replaces (first occurrence only). */
const ADDENDUM_MARKER = /\{%-?\s*addendum\s*-?%\}/;

export function normalizeIdentity(name: string): string {
  return name.endsWith(".md") ? name.slice(0, -".md".length) : name;
}

/** An overrides key: bare names name a top initial template, slashes are identities. */
export function overrideIdentity(key: string): string {
  return key.includes("/")
    ? normalizeIdentity(key)
    : `top/initial/${normalizeIdentity(key)}`;
}

export function layerDir(layer: PromptLayer): string | undefined {
  return layer.dir === undefined ? undefined : path.resolve(layer.dir);
}

/** A frozen layer's text lookup keeps Windows case-insensitive path behavior. */
export function frozenTextOf(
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

export function layerSupplies(layer: PromptLayer, identity: string): boolean {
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
export function resumedIdentityOf(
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
export function resumedNamesOf(layers: readonly PromptLayer[]): string[] {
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
export function withSourceContext(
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
export function missingFragmentIdentity(message: string): string | undefined {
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

export function loadByIdentity(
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

export function loadFragment(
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

export function createEngine(layers: readonly PromptLayer[]): Liquid {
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

/** Drops a dir a more specific layer already carries, keeping the layer's texts and addenda. */
export function dedupeLayerDirs(layers: readonly PromptLayer[]): PromptLayer[] {
  const seen = new Set<string>();
  return layers.map((layer) => {
    const dir = layerDir(layer);
    if (dir === undefined) return layer;
    if (seen.has(dir)) return { ...layer, dir: undefined };
    seen.add(dir);
    return layer;
  });
}
