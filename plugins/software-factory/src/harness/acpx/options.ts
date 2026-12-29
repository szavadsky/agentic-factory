/**
 * The three harness-entry `options` keys the acpx adapter reads: `args`, `env`,
 * and `envAppend`. Malformed shapes are reported as shape problems and any
 * other key as an unknown key, rather than refusing the entry at load time.
 */

import path from "node:path";

import { hostOs } from "../../core/os/index.js";
import type { AcpxChildEnvOptions, AcpxOptionProblem } from "./types.js";

export type { AcpxOptionProblem } from "./types.js";

/** `typeof` for scalar shapes; arrays report themselves rather than "object". */
function shapeOf(value: unknown): string {
  if (value === null) return "null";
  return Array.isArray(value) ? "array" : typeof value;
}

/** The entry's `args`: a string list, or absent. A scalar would spread per character into argv. */
function argsProblem(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
    return undefined;
  }
  const got = Array.isArray(value)
    ? "array with non-string entries"
    : shapeOf(value);
  return `Invalid "args" option: expected string array, got ${got}`;
}

/** The entry's `env`: a string-to-string record, or absent; other values cannot reach the child env. */
function envProblem(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.values(value).every((item) => typeof item === "string")
  ) {
    return undefined;
  }
  const got = Array.isArray(value)
    ? "array"
    : value !== null && typeof value === "object"
      ? "object with non-string values"
      : shapeOf(value);
  return `Invalid "env" option: expected string-to-string object, got ${got}`;
}

/** The entry's `envAppend`: a string-to-string-array record appended to inherited/config values. */
function envAppendProblem(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.values(value).every(
      (item) =>
        Array.isArray(item) && item.every((entry) => typeof entry === "string"),
    )
  ) {
    return undefined;
  }
  const got = Array.isArray(value)
    ? "array"
    : value !== null && typeof value === "object"
      ? "object with non-string-array values"
      : shapeOf(value);
  return `Invalid "envAppend" option: expected string-to-string-array object, got ${got}`;
}

/** Shape problems in the options, and keys nothing would read. */
export function acpxOptionProblems(
  options: Record<string, unknown> | undefined,
): AcpxOptionProblem[] {
  const problems: AcpxOptionProblem[] = [];
  const args = argsProblem(options?.args);
  if (args) problems.push({ key: "args", kind: "shape", message: args });
  const env = envProblem(options?.env);
  if (env) problems.push({ key: "env", kind: "shape", message: env });
  const envAppend = envAppendProblem(options?.envAppend);
  if (envAppend) {
    problems.push({ key: "envAppend", kind: "shape", message: envAppend });
  }
  for (const key of Object.keys(options ?? {})) {
    if (key === "args" || key === "env" || key === "envAppend") continue;
    problems.push({
      key,
      kind: "unknown",
      message:
        "is not an acpx process option (args, env, envAppend); harness settings go in a config file under `config`",
    });
  }
  return problems;
}

/** The validated `args` list; throws when the shape is wrong. */
export function acpxArgs(value: unknown): string[] | undefined {
  const problem = argsProblem(value);
  if (problem) throw new Error(problem);
  return value as string[] | undefined;
}

/** The validated `env` map; throws when the shape is wrong. */
export function acpxEnv(value: unknown): Record<string, string> | undefined {
  const problem = envProblem(value);
  if (problem) throw new Error(problem);
  return value as Record<string, string> | undefined;
}

/** The validated `envAppend` map; throws when the shape is wrong. */
export function acpxEnvAppend(
  value: unknown,
): Record<string, string[]> | undefined {
  const problem = envAppendProblem(value);
  if (problem) throw new Error(problem);
  return value as Record<string, string[]> | undefined;
}

/** `envAppend` with `dir` appended to its `PATH` list, de-duplicated; `envAppend` itself when `dir` is absent. */
export function appendEnvPath(
  envAppend: Record<string, string[]> | undefined,
  dir: string | undefined,
): Record<string, string[]> | undefined {
  if (dir === undefined) return envAppend;
  const pathList = envAppend?.PATH ?? [];
  return {
    ...envAppend,
    PATH: pathList.includes(dir) ? [...pathList] : [...pathList, dir],
  };
}

/** Token replaced with the absolute working directory in `env`/`envAppend` values. */
export const CWD_TOKEN = "{cwd}";

/** Expand `{cwd}` tokens in `env` values to the absolute `cwd`; returns `env` itself when nothing changes. */
export function expandAcpxEnv(
  env: Record<string, string> | undefined,
  cwd: string,
  options: { probe?: boolean } = {},
): Record<string, string> | undefined {
  if (!env) return env;
  let expanded: Record<string, string> | undefined;
  const absolute = path.resolve(cwd);
  for (const [key, value] of Object.entries(env)) {
    if (!value.includes(CWD_TOKEN)) continue;
    expanded ??= { ...env };
    if (options.probe) delete expanded[key];
    else expanded[key] = value.split(CWD_TOKEN).join(absolute);
  }
  return expanded ?? env;
}

/** Expanded, validated `envAppend` additions for one key; probe mode skips `{cwd}` entries. */
function appendListEntries(
  key: string,
  entries: string[],
  absolute: string,
  probe: boolean,
): string[] {
  const additions: string[] = [];
  for (const entry of entries) {
    if (probe && entry.includes(CWD_TOKEN)) continue;
    const value = entry.split(CWD_TOKEN).join(absolute);
    if (value.includes(path.delimiter)) {
      throw new Error(
        `Invalid "envAppend" option: ${key} entry "${value}" contains the path-list delimiter "${path.delimiter}"`,
      );
    }
    if (value.length > 0) additions.push(value);
  }
  return additions;
}

/** Path-list joining `current` and `additions`, de-duplicated and without empties. */
function joinPathList(current: string, additions: string[]): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  for (const part of [...current.split(path.delimiter), ...additions]) {
    if (part === "" || seen.has(part)) continue;
    seen.add(part);
    parts.push(part);
  }
  return parts.join(path.delimiter);
}

/** One effective environment entry, keeping the key spelling the child receives. */
interface ChildEnvEntry {
  key: string;
  value: string;
}

/**
 * Exact-key child env for POSIX: expand `{cwd}` in `env`, then append each
 * `envAppend` list to the configured or inherited value for that key.
 */
function exactChildEnv(
  env: Record<string, string> | undefined,
  append: Record<string, string[]> | undefined,
  cwd: string,
  probe: boolean,
  baseEnv: Record<string, string | undefined>,
): Record<string, string | undefined> | undefined {
  const expanded = expandAcpxEnv(env, cwd, { probe });
  if (!append) return expanded;

  let result: Record<string, string> | undefined;
  const absolute = path.resolve(cwd);
  for (const [key, entries] of Object.entries(append)) {
    const additions = appendListEntries(key, entries, absolute, probe);
    if (additions.length === 0) continue;

    const current = result?.[key] ?? expanded?.[key] ?? baseEnv[key] ?? "";
    result ??= expanded ? { ...expanded } : {};
    result[key] = joinPathList(current, additions);
  }
  return result ?? expanded;
}

/** Effective explicit env entries folding names case-insensitively on Windows. */
function foldedExplicitEnv(
  env: Record<string, string> | undefined,
  absolute: string,
  probe: boolean,
): Map<string, ChildEnvEntry> {
  const entries = new Map<string, ChildEnvEntry>();
  for (const [key, raw] of Object.entries(env ?? {})) {
    const fold = key.toLowerCase();
    if (raw.includes(CWD_TOKEN)) {
      if (probe) {
        entries.delete(fold);
        continue;
      }
      entries.set(fold, {
        key,
        value: raw.split(CWD_TOKEN).join(absolute),
      });
    } else {
      entries.set(fold, { key, value: raw });
    }
  }
  return entries;
}

/** The inherited value for `name`, preferring an exact-case key then any folded match. */
function foldedBaseValue(
  baseEnv: Record<string, string | undefined>,
  name: string,
  fold: string,
): ChildEnvEntry | undefined {
  const exact = baseEnv[name];
  if (exact !== undefined) return { key: name, value: exact };
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined && key.toLowerCase() === fold) {
      return { key, value };
    }
  }
  return undefined;
}

/** Marks every inherited spelling other than `keep` for deletion so the child gets one entry. */
function markFoldedDeletions(
  baseEnv: Record<string, string | undefined>,
  fold: string,
  keep: string,
  result: Record<string, string | undefined> | undefined,
): Record<string, string | undefined> | undefined {
  let out = result;
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined || key === keep || key.toLowerCase() !== fold) {
      continue;
    }
    out ??= {};
    out[key] = undefined;
  }
  return out;
}

/** Overrides folded names with the route's additions, removing other spellings. */
function applyFoldedRouteEnv(
  baseEnv: Record<string, string | undefined>,
  result: Record<string, string | undefined> | undefined,
  routeEnv: Record<string, string> | undefined,
): Record<string, string | undefined> | undefined {
  let out = result;
  for (const [key, value] of Object.entries(routeEnv ?? {})) {
    const fold = key.toLowerCase();
    if (out) {
      for (const existing of Object.keys(out)) {
        if (existing !== key && existing.toLowerCase() === fold) {
          out[existing] = undefined;
        }
      }
    }
    out = markFoldedDeletions(baseEnv, fold, key, out);
    out ??= {};
    out[key] = value;
  }
  return out;
}

/** Windows child env: fold names case-insensitively and emit one effective entry per name. */
function foldedChildEnv(
  env: Record<string, string> | undefined,
  append: Record<string, string[]> | undefined,
  cwd: string,
  probe: boolean,
  baseEnv: Record<string, string | undefined>,
  routeEnv: Record<string, string> | undefined,
): Record<string, string | undefined> | undefined {
  const absolute = path.resolve(cwd);
  const effective = foldedExplicitEnv(env, absolute, probe);
  let result: Record<string, string | undefined> | undefined;
  for (const entry of effective.values()) {
    const fold = entry.key.toLowerCase();
    result = markFoldedDeletions(baseEnv, fold, entry.key, result);
    result ??= {};
    result[entry.key] = entry.value;
  }
  if (append) {
    for (const [appendKey, entries] of Object.entries(append)) {
      const additions = appendListEntries(appendKey, entries, absolute, probe);
      if (additions.length === 0) continue;
      const fold = appendKey.toLowerCase();
      const explicit = effective.get(fold);
      const displayKey = explicit?.key ?? appendKey;
      const current =
        explicit?.value ??
        foldedBaseValue(baseEnv, appendKey, fold)?.value ??
        "";
      const merged = joinPathList(current, additions);
      effective.set(fold, { key: displayKey, value: merged });
      result = markFoldedDeletions(baseEnv, fold, displayKey, result);
      result ??= {};
      result[displayKey] = merged;
    }
  }
  return applyFoldedRouteEnv(baseEnv, result, routeEnv);
}

/**
 * Child env for one acpx process: expand `{cwd}` in `env`, then append each
 * `envAppend` list to the inherited or configured value for that key using the
 * platform path delimiter, de-duplicating entries. A path containing the
 * delimiter is refused because the list cannot represent it. Probe mode skips
 * `{cwd}` entries: a scratch directory is not the turn cwd. On Windows env
 * names fold case-insensitively: one effective entry is emitted per name, with
 * explicit values over inherited ones and `envAppend` applied to that value.
 */
export function acpxChildEnv(
  env: Record<string, string> | undefined,
  append: Record<string, string[]> | undefined,
  cwd: string,
  options: AcpxChildEnvOptions = {},
): Record<string, string | undefined> | undefined {
  const probe = options.probe === true;
  const baseEnv = options.baseEnv ?? process.env;
  const caseInsensitive =
    options.caseInsensitive ?? hostOs().platform === "windows";
  if (caseInsensitive) {
    return foldedChildEnv(env, append, cwd, probe, baseEnv, options.routeEnv);
  }
  const explicit = exactChildEnv(env, append, cwd, probe, baseEnv);
  if (!options.routeEnv || Object.keys(options.routeEnv).length === 0) {
    return explicit;
  }
  return { ...(explicit ?? {}), ...options.routeEnv };
}
