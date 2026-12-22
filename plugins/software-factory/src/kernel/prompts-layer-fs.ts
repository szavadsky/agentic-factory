/** Low-level prompt layer identity, filesystem and frozen-snapshot helpers. */

import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../core/os/index.js";
import type { PromptLayer } from "./prompts-types.js";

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
export function frozenAddendaOf(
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

export function layerText(layer: PromptLayer, identity: string): string {
  if (layer.frozen) {
    const text = frozenTextOf(layer, identity);
    if (text !== undefined) return text;
    throw new Error(`Prompt fragment "${identity}" not found`);
  }
  const text = layer.texts?.[identity];
  if (text !== undefined) return text;
  return fs.readFileSync(path.join(layerDir(layer)!, `${identity}.md`), "utf8");
}

export function layerAddenda(layer: PromptLayer, identity: string): string[] {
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

export function layerHasAddendum(
  layer: PromptLayer,
  identity: string,
): boolean {
  if (layer.frozen) return frozenAddendaOf(layer, identity).length > 0;
  if ((layer.addenda?.[identity]?.length ?? 0) > 0) return true;
  const dir = layerDir(layer);
  return (
    dir !== undefined &&
    fs.existsSync(path.join(dir, `${identity}.addendum.md`))
  );
}

/** The file a layer's `identity` text (or addendum) comes from: in-memory `texts`/`addenda` from its source file when present; otherwise base from the layer dir (or source file), addendum from its layer-dir file when it exists (otherwise source file). */
export function layerFile(
  layer: PromptLayer,
  identity: string,
  addendum = false,
): string | undefined {
  if (addendum) {
    if (
      (layer.addenda?.[identity]?.length ?? 0) > 0 &&
      layer.sourceFile !== undefined
    ) {
      return layer.sourceFile;
    }
    const dir = layerDir(layer);
    if (dir !== undefined) {
      const file = path.join(dir, `${identity}.addendum.md`);
      if (fs.existsSync(file)) return file;
    }
    return layer.sourceFile;
  }
  if (layer.texts?.[identity] !== undefined && layer.sourceFile !== undefined) {
    return layer.sourceFile;
  }
  const dir = layerDir(layer);
  return dir !== undefined
    ? path.join(dir, `${identity}.md`)
    : layer.sourceFile;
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
