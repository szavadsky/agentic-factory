import fs from "node:fs";
import path from "node:path";
import type { Liquid } from "liquidjs";
import {
  createEngine,
  dedupeLayerDirs,
  layerDir,
  layerSupplies,
  loadByIdentity,
  loadFragment,
  missingFragmentIdentity,
  normalizeIdentity,
  overrideIdentity,
  resumedIdentityOf,
  resumedNamesOf,
  withSourceContext,
} from "./prompts-layers.js";
import {
  checkFlatLayerDirs,
  matchesPromptSuffix,
  walkMarkdownFiles,
} from "./prompts-layout.js";
import type {
  ComputedPromptInclude,
  PromptLibrary,
  PromptLayer,
} from "./prompts-types.js";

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

function isPromptTextIdentity(identity: string): boolean {
  return (
    !identity.endsWith(".addendum") &&
    path.posix.basename(identity) !== "README"
  );
}

function isPromptFileName(rel: string): boolean {
  return (
    !matchesPromptSuffix(rel, ".addendum.md") &&
    path.posix.basename(rel) !== "README.md"
  );
}

function layerIdentities(layers: readonly PromptLayer[]): string[] {
  const found = new Set<string>();
  for (const layer of layers) {
    for (const identity of Object.keys(layer.texts ?? {})) {
      if (isPromptTextIdentity(identity)) {
        found.add(identity);
      }
    }
    const dir = layerDir(layer);
    if (dir === undefined || !fs.existsSync(dir)) continue;
    for (const file of walkMarkdownFiles(dir)) {
      const rel = path.relative(dir, file).split(path.sep).join("/");
      if (isPromptFileName(rel)) {
        found.add(rel.slice(0, -3));
      }
    }
  }
  return [...found].sort();
}

/**
 * Loads and renders prompt templates through LiquidJS over `layers`, most
 * specific first. `defaults` are launch-wide variables merged under every
 * render's own vars: an explicit var wins, so callers that do not know a
 * default still render.
 */
export function libraryFromLayers(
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
    identities(): string[] {
      return layerIdentities(layers);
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
      const { identity, text } = loadFragment(layers, fragment);
      if (!text.includes("{{") && !text.includes("{%")) return text;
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

const frozenBundledLayers = new Map<string, PromptLayer>();

/** Snapshot the packaged prompt tree once per path so landed prompt edits wait for a restart. */
export function frozenBundledLayer(dir: string): PromptLayer {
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
