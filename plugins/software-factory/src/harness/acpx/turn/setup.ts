/** Command lines, timeouts and the one-off setup process. */

import path from "node:path";
import { hostOs, type SandboxCommand } from "../../../core/os/index.js";
import { runProcess } from "../../../core/proc.js";
import { exitWithDetails, lastNonBannerLine } from "../../details.js";
import type { Stop, TurnRequest } from "../../types.js";
import { classifyAcpxError, isNoSessionError } from "../classify.js";
import { acpxCommandLine } from "../command.js";
import type { AcpxRunConfig, AcpxTurnOpaque } from "../config.js";
import { acpxChildEnv } from "../options.js";
import { acpxErrors } from "../transcript.js";
import type { AcpxAgentRoute } from "../types.js";
import type { AcpxSeam } from "./seam.js";
import type { AcpxRuntime, SetupFailure } from "./types.js";

export const MAX_STDERR_BYTES = 64 * 1024;
/** A slash command reuses the session; no model turn runs, so the bound is setup-sized. */
export const COMMAND_TIMEOUTS: TurnRequest["timeouts"] = {
  responseMs: 0,
  noProgressMs: 120_000,
  abortMs: 180_000,
};

/**
 * The limit of one setup or probe command. acpx scans the whole process table
 * through PowerShell on each connect and close, so a loaded Windows host needs
 * more than the usual room.
 */
export function setupTimeoutSec(): number {
  return hostOs().platform === "windows" ? 300 : 120;
}

export function turnConfig(
  runtime: AcpxRuntime,
  req: TurnRequest,
): AcpxRunConfig {
  const opaque = req.opaque as AcpxTurnOpaque | undefined;
  // The per-turn block overrides the binding but never drops the harness
  // entry's opaque process options.
  const config = { ...runtime.acpx, ...opaque };
  if (typeof config.agent !== "string" || !config.agent) {
    throw new Error(`acpx harness "${runtime.id}" has no agent configured`);
  }
  return config;
}

export function acpxGlobalArgs(config: AcpxRunConfig, cwd: string): string[] {
  // acpx requires global flags before the agent subcommand (probe §0).
  return [
    "--format",
    "json",
    "--cwd",
    path.resolve(cwd),
    ...(config.args ?? []),
  ];
}

export async function runSetup(
  runtime: AcpxRuntime,
  config: AcpxRunConfig,
  args: string[],
  cwd: string,
  seam: AcpxSeam,
  signal?: AbortSignal,
  sandbox?: SandboxCommand,
  route?: AcpxAgentRoute,
): Promise<SetupFailure | undefined> {
  const timeoutSec = setupTimeoutSec();
  const spawnedAt = Date.now();
  let pid: number | undefined;
  const result = await runProcess({
    cmd: acpxCommandLine(runtime, args),
    cwd,
    env: acpxChildEnv(config.env, config.envAppend, cwd, {
      routeEnv: route?.env,
    }),
    sandbox,
    timeoutSec,
    maxOutputBytes: 4 * 1024 * 1024,
    signal,
    seam: seam.seamId,
    onSpawn: (spawned) => {
      pid = spawned;
      seam.spawn(spawned, spawnedAt);
    },
  }).finally(() => {
    if (pid !== undefined) seam.exit(pid, Date.now());
  });
  if (result.timedOut || result.aborted || result.signal !== undefined)
    seam.markAbnormal();
  if (result.aborted) return { stop: { kind: "cancelled" }, noSession: false };
  const errors = acpxErrors(result.stdout);
  const error = errors.at(-1);
  if (error)
    return {
      stop: classifyAcpxError(error, {
        code: result.code,
        signal: result.signal ?? null,
      }),
      noSession: isNoSessionError(error),
    };
  if (result.timedOut)
    return {
      stop: {
        kind: "infra",
        cause: "timeout",
        details: `acpx setup timeout waiting for ready (${timeoutSec * 1000}ms)`,
      },
      noSession: false,
    };
  if (result.code !== 0) {
    const details = exitWithDetails(
      result.code,
      result.signal ?? null,
      lastNonBannerLine(result.stderr),
    );
    const stop: Stop = details
      ? { kind: "infra", cause: "crash", details }
      : { kind: "infra", cause: "crash" };
    return { stop, noSession: false };
  }
  return undefined;
}
