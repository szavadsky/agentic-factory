/**
 * The environment a spawned child inherits: a fixed base set plus the names the
 * run config allows. The factory's whole environment never passes through, so
 * provider keys, tokens and unrelated operator state stay out of gates and
 * harness turns.
 *
 * Values handed to `set` always reach the child, letting a caller supply a
 * needed value (git hardening, an acpx harness entry's `env`) without widening
 * what the child inherits.
 */

import os from "node:os";
import path from "node:path";
import { SEAM_ENV, seamMarker } from "./seam-marker.js";
import type { ChildEnvOptions } from "./types.js";

export type { ChildEnvOptions } from "./types.js";

/** Exact names every child keeps: executable and toolchain resolution. */
const BASE_ENV_NAMES: readonly string[] = [
  // Executable resolution and the per-user config/cache roots harnesses read.
  "PATH",
  "PATHEXT",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  // Facts tools use to format and parse their output.
  "LANG",
  "TZ",
  "TERM",
  // Temp root; runProcess derives TMP/TEMP from the effective TMPDIR
  // (caller-supplied or the factory's).
  "TMPDIR",
  "TMP",
  "TEMP",
  // Git's read probes must not take index.lock; git children set this as well.
  "GIT_OPTIONAL_LOCKS",
  // bun/node caches a gate's install and a harness's runtime read.
  "BUN_INSTALL",
  "BUN_INSTALL_CACHE_DIR",
  "BUN_RUNTIME_TRANSPILER_CACHE_PATH",
  "NPM_CONFIG_CACHE",
  "npm_config_cache",
  // User config/data roots, set when they do not default under HOME.
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  // Set only inside a test run holding a host test slot; children spawned via
  // runProcess/runGates inside tests keep it so nested runners skip admission
  // instead of queueing behind their parent. Unset outside tests.
  "FACTORY_TEST_SLOT_HELD",
  // Network proxy and TLS trust roots, so spawned turns reach the network behind an enterprise proxy.
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
];

/** Localized message settings (LC_ALL, LC_CTYPE, ...) carry no secret. */
const BASE_ENV_PREFIXES: readonly string[] = ["LC_"];

/** Builds one child's environment: base names, then `allow`, then `set`. */
export function childEnv(
  options: ChildEnvOptions = {},
): Record<string, string> {
  const allowed = new Set([...BASE_ENV_NAMES, ...(options.allow ?? [])]);
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(options.source ?? process.env)) {
    if (value === undefined) continue;
    if (
      allowed.has(name) ||
      BASE_ENV_PREFIXES.some((prefix) => name.startsWith(prefix))
    ) {
      env[name] = value;
    }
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
