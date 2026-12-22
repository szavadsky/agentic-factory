/** Reference seeds: template names named by config, source or tests. */

import fs from "node:fs";
import path from "node:path";

const quotedCache = new Map<string, ReadonlySet<string>>();

function collectSeedFiles(
  dir: string,
  accept: (file: string) => boolean,
): string[] {
  if (!fs.existsSync(dir)) return [];
  const found: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...collectSeedFiles(full, accept));
    } else if (entry.isFile() && accept(full)) {
      found.push(full);
    }
  }
  return found;
}

const QUOTED = /["'`]([^"'`\n]{1,200})["'`]/g;
const PROMPT_KEY =
  /["']?(?:prompt|unfinishedPrompt|repairPrompt)["']?\s*:\s*["']?([A-Za-z0-9_./-]+)/g;

function addQuotedNames(text: string, into: Set<string>): void {
  for (const match of text.matchAll(QUOTED)) {
    if (match[1] !== undefined) into.add(match[1]);
  }
}

function scanConfigReferences(root: string, names: Set<string>): void {
  const configFiles = collectSeedFiles(path.join(root, "config"), (file) =>
    /\.(?:ya?ml|json)$/i.test(file),
  );
  for (const file of configFiles) {
    const text = fs.readFileSync(file, "utf8");
    for (const match of text.matchAll(PROMPT_KEY)) {
      if (match[1] !== undefined) names.add(match[1]);
    }
    addQuotedNames(text, names);
  }
}

function scanTsReferences(dir: string, names: Set<string>): void {
  for (const file of collectSeedFiles(dir, (entry) => entry.endsWith(".ts"))) {
    addQuotedNames(fs.readFileSync(file, "utf8"), names);
  }
}

function scanPromptReferences(dir: string, names: Set<string>): void {
  for (const file of collectSeedFiles(dir, (entry) => entry.endsWith(".md"))) {
    addQuotedNames(fs.readFileSync(file, "utf8"), names);
  }
}

/** Every quoted name and prompt key in config, src and test under `root`. */
function scanReferences(root: string): Set<string> {
  const names = new Set<string>();
  scanConfigReferences(root, names);
  for (const dir of ["src", "test"]) {
    scanTsReferences(path.join(root, dir), names);
  }
  const siblingPrompts = path.join(
    path.dirname(root),
    "self-improve",
    "prompts",
  );
  scanPromptReferences(siblingPrompts, names);
  return names;
}

/** Cached quoted-reference scan for `referenceRoot`. */
function quotedReferenceNames(root: string): ReadonlySet<string> {
  const resolved = path.resolve(root);
  let cached = quotedCache.get(resolved);
  if (cached === undefined) {
    cached = scanReferences(resolved);
    quotedCache.set(resolved, cached);
  }
  return cached;
}

/**
 * Fragment identities referenced by config/src/test or named as extra roots:
 * a full identity, a bare top name, or the bare include name the reference
 * quotes.
 */
export function referenceSeeds(
  referenceRoot: string | undefined,
  knownNames: readonly string[],
  extraRoots: readonly string[] = [],
): Set<string> {
  const seeds = new Set<string>(extraRoots);
  if (referenceRoot === undefined) return seeds;
  const referenced = quotedReferenceNames(referenceRoot);
  const known = new Set(knownNames);
  for (const name of knownNames) {
    const bare = name.startsWith("top/")
      ? name.slice(name.lastIndexOf("/") + 1)
      : name.startsWith("include/")
        ? name.slice("include/".length)
        : name;
    if (referenced.has(name) || referenced.has(bare)) seeds.add(name);
    if (name.startsWith("top/")) {
      for (const candidate of [`top/initial/${bare}`, `top/messages/${bare}`]) {
        if (known.has(candidate) && referenced.has(bare)) seeds.add(candidate);
      }
    }
  }
  return seeds;
}
