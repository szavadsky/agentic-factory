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
  const merged = { ...env, ...options.set };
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
