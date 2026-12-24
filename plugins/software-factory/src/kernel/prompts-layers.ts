import fs from "node:fs";
import path from "node:path";
import { type FS, Liquid } from "liquidjs";
import { normalizeDefinedGuards } from "./prompt-guards.js";
import {
  dedupeLayerDirs,
  frozenAddendaOf,
  frozenTextOf,
  layerAddenda,
  layerDir,
  layerFile,
  layerHasAddendum,
  layerSupplies,
  layerText,
  normalizeIdentity,
  overrideIdentity,
} from "./prompts-layer-fs.js";
import type {
  EffectiveAddendum,
  EffectiveFragment,
  PromptLayer,
  PromptLibrary,
  PromptVariant,
} from "./prompts-types.js";

export {
  dedupeLayerDirs,
  frozenTextOf,
  layerDir,
  layerSupplies,
  normalizeIdentity,
  overrideIdentity,
};

/** Prompt templates render through LiquidJS in strict mode (unknown variable/filter is an error); templates live in the package `prompts/` dir under `top/initial/`, `top/resumed/`, `top/resumed-denovo/`, `top/messages/` and `include/`, mirrored by every layer.
 * Bare top names resolve per layer to `top/initial/<name>.md` then `top/messages/<name>.md`; `top/resumed/` and `top/resumed-denovo/` are selected per turn variant (falling back to `initial` when absent or outranked by a more specific `top/initial/<name>` or its `.addendum.md` without a matching variant base or addendum); `{% include %}` resolves relative to each layer's `include/`. `<template>.addendum.md` addenda from layers at/more specific than the base supplier stack least-specific first at `{% addendum %}` or appended. `loadPrompts` describes layer order. */

function resolveWithExt(dir: string, file: string, ext: string): string {
  return path.resolve(dir, file.endsWith(ext) ? file : file + ext);
}

/** The placement marker an addendum stack replaces (first occurrence only). */
const ADDENDUM_MARKER = /\{%-?\s*addendum\s*-?%\}/;

/** The most specific layer rank supplying `top/initial/<name>` or its addendum, or -1. */
function initialRankOf(layers: readonly PromptLayer[], name: string): number {
  const identity = `top/initial/${name}`;
  return layers.findIndex(
    (layer) =>
      layerSupplies(layer, identity) || layerHasAddendum(layer, identity),
  );
}

/**
 * The `top/<variant>/` identity a bare `name` resolves to, or undefined:
 * optional variants (`resumed`, `resumed-denovo`) win only when their most
 * specific base or addendum layer is at least as specific as the most specific
 * layer supplying `top/initial/<name>` or its addendum, and no overrides layer
 * supplies the initial. This keeps repo addenda on `top/initial/` from being
 * silently bypassed by a shipped variant template.
 */
export function variantIdentityOf(
  layers: readonly PromptLayer[],
  name: string,
  variant: Exclude<PromptVariant, "initial">,
): string | undefined {
  const initial = `top/initial/${name}`;
  if (
    layers.some(
      (layer) => layer.overrides === true && layerSupplies(layer, initial),
    )
  ) {
    return undefined;
  }
  const identity = `top/${variant}/${name}`;
  if (!layers.some((layer) => layerSupplies(layer, identity))) {
    return undefined;
  }
  const rank = layers.findIndex(
    (layer) =>
      layerSupplies(layer, identity) || layerHasAddendum(layer, identity),
  );
  const initialRank = initialRankOf(layers, name);
  return initialRank < 0 || rank <= initialRank ? identity : undefined;
}

/** The `top/resumed/` identity a bare `name` resolves to, or undefined. */
export function resumedIdentityOf(
  layers: readonly PromptLayer[],
  name: string,
): string | undefined {
  return variantIdentityOf(layers, name, "resumed");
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
    { cause: error },
  );
}

/** The fragment identity an error message names: a not-found prompt name as written, or a LiquidJS lookup failure mapped to its `include/` identity. */
export function missingFragmentIdentity(message: string): string | undefined {
  const notFound = /Prompt fragment "([^"]+)" not found/.exec(message)?.[1];
  if (notFound !== undefined) return notFound;
  const lookup = /Failed to lookup "([^"]+)"/.exec(message)?.[1];
  if (lookup === undefined) return undefined;
  const identity = normalizeIdentity(lookup);
  return identity.startsWith("include/") ? identity : `include/${identity}`;
}

/** The effective fragment for `identity`: most specific layer's base text/source/rank plus addenda from that or a more specific layer, least specific first; undefined if no layer supplies the base. */
export function effectiveFragment(
  layers: readonly PromptLayer[],
  identity: string,
): EffectiveFragment | undefined {
  const baseRank = layers.findIndex((layer) => layerSupplies(layer, identity));
  if (baseRank < 0) return undefined;
  const baseLayer = layers[baseRank]!;
  const addenda: EffectiveAddendum[] = [];
  for (let rank = baseRank; rank >= 0; rank -= 1) {
    const layer = layers[rank]!;
    for (const text of layerAddenda(layer, identity)) {
      const sourceFile = layerFile(layer, identity, true);
      addenda.push({
        identity,
        text,
        ...(sourceFile !== undefined ? { sourceFile } : {}),
        layerIndex: rank,
      });
    }
  }
  const sourceFile = layerFile(baseLayer, identity);
  return {
    identity,
    text: layerText(baseLayer, identity),
    ...(sourceFile !== undefined ? { sourceFile } : {}),
    layerIndex: baseRank,
    addenda,
  };
}

/** Joins `addenda` onto `base`: unchanged with no addenda, joined addenda at `{% addendum %}` if present, else appended after a blank line (alone on an empty base). Addenda may be plain texts or objects carrying a `text`. */
export function applyAddendaText(
  base: string | undefined,
  addenda: readonly (string | { readonly text: string })[],
): string {
  const text = base ?? "";
  if (addenda.length === 0) return text;
  const joined = addenda
    .map((addendum) =>
      typeof addendum === "string" ? addendum : addendum.text,
    )
    .join("\n\n");
  if (ADDENDUM_MARKER.test(text))
    return text.replace(ADDENDUM_MARKER, () => joined);
  const trimmed = text.trimEnd();
  return trimmed ? `${trimmed}\n\n${joined}` : joined;
}

/** Where each addendum's text starts in `applyAddendaText(base, addenda)`. */
export function addendumOffsets(
  base: string,
  addenda: readonly { readonly text: string }[],
): number[] {
  // The addenda joined alone, as on an empty base.
  const joined = applyAddendaText(undefined, addenda);
  let offset =
    ADDENDUM_MARKER.exec(base)?.index ??
    applyAddendaText(base, addenda).length - joined.length;
  return addenda.map(({ text }) => {
    const start = offset;
    offset += text.length + "\n\n".length;
    return start;
  });
}

/** The text a render sees for `identity`: most specific base plus addenda from that/more specific layers, least specific first—unchanged with no addenda, joined addenda at `{% addendum %}` if present, else appended after a blank line (alone on an empty base). */
export function effectiveText(
  layers: readonly PromptLayer[],
  identity: string,
): string | undefined {
  const fragment = effectiveFragment(layers, identity);
  if (fragment === undefined) return undefined;
  return applyAddendaText(fragment.text, fragment.addenda);
}

/**
 * A render context with `layers` merged in order (later wins) under `extra`:
 * data properties copy by value; getters stay lazy and memoized, and setting
 * a key replaces the getter with the given value.
 */
export function promptContext(
  layers: readonly Readonly<Record<string, unknown>>[],
  extra?: Readonly<Record<string, unknown>>,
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

/** The identity `fragment` names: slashed is its own identity; bare is a top prompt resolved per layer under `top/initial/` then `top/messages/` (both in one layer is ambiguous and throws). */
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
 * The fragment a turn names first: `resumed` selects `top/resumed/<name>` and
 * `resumed-denovo` selects `top/resumed-denovo/<name>` when available and not
 * outranked by a more specific `top/initial/<name>` or its addendum (with no
 * config override on the initial); otherwise it falls back to `prompt`.
 */
export function firstAskFragment(
  library: PromptLibrary,
  prompt: string,
  variant: boolean | PromptVariant,
): string {
  const resolved: PromptVariant =
    typeof variant === "boolean" ? (variant ? "resumed" : "initial") : variant;
  const name = normalizeIdentity(prompt);
  if (resolved !== "initial" && !name.includes("/")) {
    if (library.variantIdentity !== undefined) {
      return library.variantIdentity(name, resolved) ?? prompt;
    }
    if (resolved === "resumed" && library.resumedIdentity !== undefined) {
      return library.resumedIdentity(name) ?? prompt;
    }
    const identity = `top/${resolved}/${name}`;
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
    if (!suppliesAt(file, identity)) return undefined;
    const text = effectiveText(layers, identity);
    return text === undefined ? undefined : normalizeDefinedGuards(text);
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
