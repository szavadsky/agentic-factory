import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../core/os/index.js";
import {
  frozenTextOf,
  layerDir,
  layerSupplies,
  normalizeIdentity,
} from "./prompts-layers.js";
import type { PromptLayer } from "./prompts-types.js";

/** The mirrored path a flat file's basename belongs at in the shipped tree. */
function mirrorTarget(shippedDir: string, name: string): string | undefined {
  for (const top of [
    "top/initial",
    "top/resumed",
    "top/resumed-denovo",
    "top/messages",
  ]) {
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

/** Whether `name` ends with `suffix`, case-insensitively only on Windows. */
export function matchesPromptSuffix(name: string, suffix: string): boolean {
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
export function walkMarkdownFiles(dir: string): string[] {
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
  for (const top of [
    "top/initial",
    "top/resumed",
    "top/resumed-denovo",
    "top/messages",
  ]) {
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
export function checkFlatLayerDirs(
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
