/**
 * The environment a spawned child inherits: the factory process's full
 * environment, by operator decision. Children (gates, harness turns) inherit
 * it unchanged, so provider keys therefore reach gate and harness children;
 * there is no allowlist or scrubbing. A caller that must keep a name out of
 * one child deletes it explicitly (an `undefined` value in `runProcess`'s
 * `env`), and values handed to `set` always reach the child and win over the
 * inherited ones.
 */

import os from "node:os";
import path from "node:path";
import { currentLeaseEnv } from "./lease-context.js";
import { SEAM_ENV, seamMarker } from "./seam-marker.js";
import type { ChildEnvOptions } from "./types.js";

export type { ChildEnvOptions } from "./types.js";

/** Builds one child's environment: the full source env, then `set`, then the seam marker. */
export function childEnv(
  options: ChildEnvOptions = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(options.source ?? process.env)) {
    if (value === undefined) continue;
    env[name] = value;
  }
  for (const [name, value] of Object.entries(currentLeaseEnv()))
    env[name] = value;
  for (const [name, value] of Object.entries(options.set ?? {})) {
    if (value === undefined) {
      delete env[name];
    } else {
      env[name] = value;
    }
  }
  const merged = env;
  if (options.seam !== undefined) {
    merged[SEAM_ENV] = seamMarker(options.seam);
  }
  return merged;
}

/**
 * Reads `env[name]`, falling back when it is unset or empty, like the shell's
 * `${VAR:-default}` expansion.
 */
export function envOr(
  env: Record<string, string | undefined>,
  name: string,
  fallback: string,
): string {
  const value = env[name];
  return value === undefined || value === "" ? fallback : value;
}

/** Expands a leading `~` or `~/` to the current user's home directory. */
export function expandHome(value: string): string {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/") || value.startsWith("~\\"))
    return path.join(os.homedir(), value.slice(2));
  return value;
}

function splitPathEntries(value: string | undefined | null): string[] {
  if (!value) return [];
  return value.split(path.delimiter).filter((entry) => entry !== "");
}

function normalizePathEntry(entry: string): string {
  let normalized = entry;
  if (normalized !== "") {
    normalized = path.normalize(normalized);
  }
  if (path.delimiter === ";") {
    normalized = normalized.replace(/\//g, "\\").toLowerCase();
    while (
      normalized.length > 1 &&
      normalized.endsWith("\\") &&
      !/^[a-z]:\\$/i.test(normalized)
    ) {
      normalized = normalized.slice(0, -1);
    }
  } else {
    while (normalized.length > 1 && normalized.endsWith("/")) {
      normalized = normalized.slice(0, -1);
    }
  }
  return normalized;
}

/**
 * Composes a spawn PATH: a shell spec's PATH (additions over factory PATH)
 * composes with a caller PATH instead of replacing it, launcher order.
 * Additions — the spec entries before the factory-PATH suffix sequence, or,
 * when there is no such suffix, the spec entries absent from factory PATH —
 * come first, followed by the caller entries (none when `callerPath` is
 * undefined or empty), deduped (case-insensitive on win32) and joined on
 * `path.delimiter`.
 */
export function composeSpawnPath(
  specPath: string | undefined | null,
  callerPath: string | undefined | null,
): string {
  const specEntries = splitPathEntries(specPath);
  const factoryEntries = splitPathEntries(process.env.PATH);
  const normalizedFactory = factoryEntries.map(normalizePathEntry);
  const normalizedSpec = specEntries.map(normalizePathEntry);

  let additions: string[];
  if (factoryEntries.length === 0) {
    additions = specEntries;
  } else if (
    specEntries.length >= factoryEntries.length &&
    normalizedFactory.every(
      (entry, index) =>
        entry ===
        normalizedSpec[normalizedSpec.length - factoryEntries.length + index],
    )
  ) {
    additions = specEntries.slice(
      0,
      specEntries.length - factoryEntries.length,
    );
  } else {
    const factorySet = new Set(normalizedFactory);
    additions = specEntries.filter(
      (entry) => !factorySet.has(normalizePathEntry(entry)),
    );
  }

  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of [...additions, ...splitPathEntries(callerPath)]) {
    const key = normalizePathEntry(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(entry);
  }
  return result.join(path.delimiter);
}

/**
 * Applies a shell spec's environment over `base`, composing PATHs when both
 * the spec and the caller supplied one. A caller PATH counts as supplied
 * when its key is present, even if its value is `undefined` (a deletion).
 * Where the PATH delimiter is `;` (`path.delimiter === ";"`) env names
 * fold case, so any caller PATH casing counts (exact `PATH` preferred
 * when several casings are present) and no duplicate PATH key survives
 * beside the composed one. Otherwise the merged environment is returned
 * unchanged.
 */
export function applySpecEnv(
  base: Record<string, string>,
  specEnv: Record<string, string> | undefined,
  callerEnv: Record<string, string | undefined> | undefined,
): Record<string, string> {
  const merged = { ...base, ...specEnv };
  if (!specEnv?.PATH || !callerEnv) return merged;
  const foldsCase = path.delimiter === ";";
  let callerPath: string | undefined;
  let supplied = false;
  for (const [name, value] of Object.entries(callerEnv)) {
    if (foldsCase ? name.toLowerCase() !== "path" : name !== "PATH") continue;
    if (!supplied || name === "PATH") {
      callerPath = value;
      supplied = true;
    }
    if (name !== "PATH") delete merged[name];
  }
  if (supplied) merged.PATH = composeSpawnPath(specEnv.PATH, callerPath);
  return merged;
}
