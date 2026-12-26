import { existsSync } from "node:fs";
import path from "node:path";

import { packageRoot } from "../../core/package-root.js";
import type { AcpxCommand } from "./types.js";

/**
 * Binary resolution is config-only: a run-config override wins, then PATH, then
 * the on-demand `bunx acpx` route the probe used (acpx was never installed
 * globally).
 */
export function resolveAcpxCommand(binary?: string): AcpxCommand {
  if (binary) return { binary, prefix: [] };
  const onPath = Bun.which("acpx");
  if (onPath) return { binary: onPath, prefix: [] };
  return { binary: Bun.which("bunx") ?? "bunx", prefix: ["acpx"] };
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
 * through PATH, then the plugin's installed binaries, else stays as is.
 */
function resolveCommandHead(head: string, binDir: string | undefined): string {
  if (!head || head.includes("/")) return head;
  const onPath = Bun.which(head);
  if (onPath) return onPath;
  if (binDir !== undefined) {
    const installed = Bun.which(head, { PATH: binDir });
    if (installed) return installed;
  }
  return head;
}

/**
 * The raw agent command split into argv with its head resolved once. A
 * resolved path with spaces stays one element; never join then re-split it.
 */
export function resolveRawAgentArgv(
  agent: string,
  binDir: string | undefined = packageBinDir(),
): string[] {
  const parts = agent.split(/\s+/).filter(Boolean);
  const head = parts[0];
  if (!head) return [agent];
  return [resolveCommandHead(head, binDir), ...parts.slice(1)];
}

/**
 * The raw `--agent` command is what acpx spawns, so the adapter resolves its
 * binary itself; a pre-flight-only lookup would let the two diverge. A slash
 * stays as is (an explicit path from config); a bare name resolves via PATH,
 * then the plugin's installed binaries.
 */
export function resolveRawAgentCommand(
  agent: string,
  binDir: string | undefined = packageBinDir(),
): string {
  return resolveRawAgentArgv(agent, binDir).join(" ");
}

/** Binary pre-flight probes for a raw `--agent` command: its resolved head. */
export function resolveRawAgentBinary(
  agent: string,
  binDir: string | undefined = packageBinDir(),
): string {
  const head = agent.split(/\s+/).filter(Boolean)[0] ?? agent;
  return resolveCommandHead(head, binDir);
}

/** The argv an acpx process runs: its binary, the configured prefix, then args. */
export function acpxCommandLine(
  runtime: { command: AcpxCommand },
  args: string[],
): string[] {
  return [runtime.command.binary, ...runtime.command.prefix, ...args];
}
