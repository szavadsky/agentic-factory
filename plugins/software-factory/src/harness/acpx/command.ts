import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { packageRoot } from "../../core/package-root.js";
import type { RawAgent } from "./config-types.js";
import type { AcpxCommand } from "./types.js";

/**
 * Binary resolution is config-only: a run-config override wins, then PATH, then
 * the plugin's own installed acpx, then the newest published one on demand.
 */
export function resolveAcpxCommand(
  binary?: string,
  binDir: string | undefined = packageBinDir(),
): AcpxCommand {
  if (binary) return { binary, prefix: [] };
  const found =
    Bun.which("acpx") ??
    (binDir === undefined ? null : Bun.which("acpx", { PATH: binDir }));
  if (found) return { binary: found, prefix: [] };
  return { binary: Bun.which("bunx") ?? "bunx", prefix: ["acpx@latest"] };
}

/**
 * The plugin's own installed binaries (optional agent adapters): raw acpx
 * agent commands resolve through PATH then this directory, and the acpx child
 * PATH also carries it.
 */
export function packageBinDir(): string | undefined {
  const binDir = path.join(packageRoot, "node_modules", ".bin");
  return existsSync(binDir) ? binDir : undefined;
}

/**
 * A raw command's head: an explicit path stays as is; a bare name resolves
 * through PATH, then the plugin's installed binaries.
 */
export function resolveCommandHead(
  head: string,
  binDir: string | undefined = packageBinDir(),
): string | undefined {
  if (path.basename(head) !== head) return head;
  return (
    Bun.which(head) ??
    (binDir === undefined ? null : Bun.which(head, { PATH: binDir })) ??
    undefined
  );
}

/** Splits an agent command on whitespace; quotes keep one argument together, and a backslash is no escape, so Windows paths survive. */
function splitAgentCommand(command: string): string[] {
  return (command.match(/(?:"[^"]*"|'[^']*'|\S)+/g) ?? []).map((part) =>
    part.replace(/"([^"]*)"|'([^']*)'/g, "$1$2"),
  );
}

/** The npm package `bun x` fetches the agent from: listed for its executable, which is not installed. */
export function onDemandPackage(
  config: RawAgent,
  binDir: string | undefined = packageBinDir(),
): string | undefined {
  const [head = ""] = splitAgentCommand(config.agent);
  const listed = config.packages?.[head];
  if (listed === undefined) return undefined;
  return resolveCommandHead(head, binDir) === undefined ? listed : undefined;
}

/**
 * The raw agent command as argv with its head resolved once, or run on demand
 * from its npm package. A resolved path with spaces stays one element; never
 * join then re-split it. acpx spawns exactly this head, so pre-flight looks up
 * the same one.
 */
export function resolveRawAgentArgv(
  config: RawAgent,
  binDir: string | undefined = packageBinDir(),
): string[] {
  const [head, ...rest] = splitAgentCommand(config.agent);
  if (head === undefined) return [config.agent];
  const args = [...rest, ...(config.agentArgs ?? [])];
  const listed = onDemandPackage(config, binDir);
  if (listed === undefined)
    return [resolveCommandHead(head, binDir) ?? head, ...args];
  // `bun` is an executable on every platform; `bunx` is a shim on Windows.
  const bun = Bun.which("bun") ?? "bun";
  return [bun, "x", "--package", `${listed}@latest`, head, ...args];
}

/** Bun's package cache, which `bun x` and `bunx` write to. */
export function bunCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.BUN_INSTALL_CACHE_DIR) return env.BUN_INSTALL_CACHE_DIR;
  const root =
    env.BUN_INSTALL ?? path.join(env.XDG_CACHE_HOME ?? os.homedir(), ".bun");
  return path.join(root, "install", "cache");
}

/** One argument as acpx splits a raw `--agent` command string back into argv. */
function quoteAgentArg(arg: string): string {
  return /^[\w@%+=:,./{}~-]+$/.test(arg)
    ? arg
    : `'${arg.replaceAll("'", "'\\''")}'`;
}

/** The raw `--agent` command string for an argv; a path with spaces stays one argument. */
export function rawAgentCommand(argv: readonly string[]): string {
  return argv.map(quoteAgentArg).join(" ");
}

/** The executable pre-flight probes for a raw agent. */
export function resolveRawAgentBinary(config: RawAgent): string {
  return resolveRawAgentArgv(config)[0] ?? config.agent;
}

/** The argv an acpx process runs: its binary, the configured prefix, then args. */
export function acpxCommandLine(
  runtime: { command: AcpxCommand },
  args: string[],
): string[] {
  return [runtime.command.binary, ...runtime.command.prefix, ...args];
}
