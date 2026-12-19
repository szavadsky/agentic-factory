/**
 * The three harness-entry `options` keys the acpx adapter reads: `args`, `env`,
 * and `envAppend`. Every other key stays opaque to the adapter and to
 * pre-flight, which checks these shapes before an adapter is constructed.
 */

import path from "node:path";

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

/** Shape problems in the keys the adapter reads; other option keys stay opaque. */
export function acpxOptionProblems(
  options: Record<string, unknown> | undefined,
): AcpxOptionProblem[] {
  const problems: AcpxOptionProblem[] = [];
  const args = argsProblem(options?.args);
  if (args) problems.push({ key: "args", message: args });
  const env = envProblem(options?.env);
  if (env) problems.push({ key: "env", message: env });
  const envAppend = envAppendProblem(options?.envAppend);
  if (envAppend) problems.push({ key: "envAppend", message: envAppend });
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

/**
 * Child env for one acpx process: expand `{cwd}` in `env`, then append each
 * `envAppend` list to the inherited or configured value for that key using the
 * platform path delimiter, de-duplicating entries. A path containing the
 * delimiter is refused because the list cannot represent it. Probe mode skips
 * `{cwd}` entries: a scratch directory is not the turn cwd.
 */
export function acpxChildEnv(
  env: Record<string, string> | undefined,
  append: Record<string, string[]> | undefined,
  cwd: string,
  options: AcpxChildEnvOptions = {},
): Record<string, string> | undefined {
  const probe = options.probe === true;
  const baseEnv = options.baseEnv ?? process.env;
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
