/** Package config and canonical library helpers for the prompt contract. */

import fs from "node:fs";
import path from "node:path";
import { packageRoot } from "../core/package-root.js";
import {
  frozenBundledLayer,
  includeTagNames,
  libraryFromLayers,
} from "./prompts-library.js";
import type { PromptLibrary, PromptLayer } from "./prompts-types.js";

/** Sibling self-improve prompts beside this package's own. */
export function siblingPromptsDir(root: string): string {
  return path.join(path.dirname(path.resolve(root)), "self-improve", "prompts");
}

function readPromptConfigJson<T>(file: string, fallback: T): T {
  if (!fs.existsSync(file)) return fallback;
  return JSON.parse(fs.readFileSync(file, "utf8")) as T;
}

/**
 * Reads a prompt-contract config file from `root/config/<name>` when present,
 * else from the package's own config dir, else returns `fallback`.
 */
export function promptConfig<T>(root: string, name: string, fallback: T): T {
  const local = path.join(path.resolve(root), "config", name);
  if (fs.existsSync(local)) return readPromptConfigJson(local, fallback);
  return readPromptConfigJson(path.join(packageRoot, "config", name), fallback);
}

const packageBudgetsCache: { value?: Record<string, number> } = {};
const packageUnmigratedCache: { value?: Set<string> } = {};
const packageArtifactCache: { value?: Record<string, string> } = {};
const packageLiteralCache: { value?: Set<string> } = {};
const shippedBaseCache = new Map<string, string>();
let shippedBaseCacheLoaded = false;
const siblingPromptSeedCache: { value?: Set<string> } = {};

/** This package's templates without any overlay, stacked as the lint gate judges them. */
export function shippedPromptLayers(): PromptLayer[] {
  const builtin = frozenBundledLayer(path.join(packageRoot, "prompts"));
  const sibling = siblingPromptsDir(packageRoot);
  return fs.existsSync(sibling) ? [{ dir: sibling }, builtin] : [builtin];
}

/** Shipped variant budgets from config/prompt-budgets.json. */
export function packageBudgets(): Record<string, number> {
  packageBudgetsCache.value ??= readPromptConfigJson<Record<string, number>>(
    path.join(packageRoot, "config", "prompt-budgets.json"),
    {},
  );
  return packageBudgetsCache.value;
}

/** Shipped unmigrated top identities from config/prompt-unmigrated-tops.json. */
export function packageUnmigratedTops(): Set<string> {
  packageUnmigratedCache.value ??= new Set(
    readPromptConfigJson<string[]>(
      path.join(packageRoot, "config", "prompt-unmigrated-tops.json"),
      [],
    ),
  );
  return packageUnmigratedCache.value;
}

/** Shipped artifact-body variable names from config/prompt-artifact-vars.json. */
export function packageArtifactVars(): Record<string, string> {
  packageArtifactCache.value ??= readPromptConfigJson<Record<string, string>>(
    path.join(packageRoot, "config", "prompt-artifact-vars.json"),
    {},
  );
  return packageArtifactCache.value;
}

/** Shipped upper-case literals from config/prompt-literal-names.json. */
export function packageLiteralNames(): Set<string> {
  packageLiteralCache.value ??= new Set(
    readPromptConfigJson<string[]>(
      path.join(packageRoot, "config", "prompt-literal-names.json"),
      [],
    ),
  );
  return packageLiteralCache.value;
}

/**
 * Recursively reads markdown prompt files under `dir` into `into`, keyed by
 * their identity: the path relative to `root`, without the `.md` extension.
 */
function walkPromptFiles(
  dir: string,
  root: string,
  into: Map<string, string>,
): void {
  if (!fs.existsSync(dir)) return;
  const entries = fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkPromptFiles(full, root, into);
    } else if (
      entry.isFile() &&
      entry.name.endsWith(".md") &&
      entry.name !== "README.md" &&
      !entry.name.endsWith(".addendum.md")
    ) {
      const identity = path
        .relative(root, full)
        .split(path.sep)
        .join("/")
        .replace(/\.md$/, "");
      into.set(identity, fs.readFileSync(full, "utf8"));
    }
  }
}

/**
 * Shipped base prompt texts, keyed by identity, from this package's prompts
 * dir and the sibling self-improve prompts dir.
 */
export function shippedBaseTexts(): Map<string, string> {
  if (!shippedBaseCacheLoaded) {
    const packagePrompts = path.join(packageRoot, "prompts");
    walkPromptFiles(packagePrompts, packagePrompts, shippedBaseCache);
    const siblingPrompts = siblingPromptsDir(packageRoot);
    walkPromptFiles(siblingPrompts, siblingPrompts, shippedBaseCache);
    const factoryTreeRoot = process.env.FACTORY_TREE_ROOT;
    if (factoryTreeRoot) {
      const treeSiblingPrompts = path.join(
        factoryTreeRoot,
        "plugins",
        "self-improve",
        "prompts",
      );
      if (fs.existsSync(treeSiblingPrompts)) {
        walkPromptFiles(
          treeSiblingPrompts,
          treeSiblingPrompts,
          shippedBaseCache,
        );
      }
    }
    shippedBaseCacheLoaded = true;
  }
  return shippedBaseCache;
}

/** Include identities seeded by prompts in the sibling self-improve prompts dir. */
export function siblingPromptSeeds(): Set<string> {
  siblingPromptSeedCache.value ??= (() => {
    const seeds = new Set<string>();
    const siblingPrompts = siblingPromptsDir(packageRoot);
    const texts = new Map<string, string>();
    walkPromptFiles(siblingPrompts, siblingPrompts, texts);
    for (const text of texts.values()) {
      for (const name of includeTagNames(text)) {
        const normalized = name.replace(/^include\//, "").replace(/\.md$/, "");
        if (normalized) seeds.add(`include/${normalized}`);
      }
    }
    return seeds;
  })();
  return siblingPromptSeedCache.value;
}

/**
 * A canonical library over `layers`, using registry samples and a clean
 * environment, without loading a default process config, so sample renders
 * depend only on the effective templates.
 */
export function canonicalPromptLibrary(
  layers: readonly PromptLayer[],
): PromptLibrary {
  return libraryFromLayers([...layers], { env: {}, defaults: {} });
}

/** Display path for lint findings: relative to `root`, or its parent tree. */
export function displayPathFor(root: string): (file: string) => string {
  const resolvedRoot = path.resolve(root);
  const parent = path.dirname(resolvedRoot);
  return (file: string): string => {
    const resolved = path.resolve(file);
    if (
      resolved === resolvedRoot ||
      resolved.startsWith(`${resolvedRoot}${path.sep}`)
    ) {
      return path.relative(resolvedRoot, resolved).split(path.sep).join("/");
    }
    if (
      parent !== resolvedRoot &&
      resolved.startsWith(`${parent}${path.sep}`)
    ) {
      const rel = path.relative(parent, resolved).split(path.sep).join("/");
      return `${path.basename(parent)}/${rel}`;
    }
    return resolved.split(path.sep).join("/");
  };
}
