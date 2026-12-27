/** Per-turn sandbox profile for acpx dispatcher, setup, probe and prompt runs. */

import os from "node:os";
import path from "node:path";
import { hostOs, type SandboxCommand } from "../../core/os/index.js";
import { bunCacheDir, resolveRawAgentArgv } from "./command.js";
import type { AcpxConfig } from "./config.js";
import type { AcpxRuntime } from "./turn/types.js";

type SandboxedAgent = Pick<
  AcpxConfig,
  "agent" | "packages" | "raw" | "stateDirs"
>;

/** Whether Bun fetches acpx or the agent on demand, into a cache it must be able to write. */
function runsOnDemand(runtime: AcpxRuntime, config: SandboxedAgent): boolean {
  if (runtime.command.prefix.length > 0) return true;
  return config.raw === true && resolveRawAgentArgv(config)[1] === "x";
}

/**
 * Builds the turn's sandbox profile for acpx: `~/.acpx`, the state dirs the
 * harness entry configures, Bun's cache while it fetches acpx or the agent, the
 * kernel records root (masked unless the step is granted read-only access), plus
 * the turn's cwd, outcome dir, launch session dir, TMPDIR and extra rw paths.
 */
export function acpxTurnSandbox(
  runtime: AcpxRuntime,
  config: SandboxedAgent,
  cwd: string,
  outcomeDir = "",
  extraRw: readonly string[] = [],
  records?: { root: string; grant: boolean },
): SandboxCommand | undefined {
  if (!runtime.sandbox) return undefined;
  const stateDirs = hostOs().ensureSandboxDirs([
    path.join(os.homedir(), ".acpx"),
    ...(config.stateDirs ?? []),
    ...(runsOnDemand(runtime, config) ? [bunCacheDir()] : []),
  ]);
  return hostOs().turnSandbox(runtime.sandbox, {
    cwd,
    outcomeDir,
    sessionDir: runtime.sessionDir,
    extraRw: [...extraRw, ...stateDirs],
    records: records ?? { root: runtime.recordsRoot ?? "", grant: false },
  });
}
