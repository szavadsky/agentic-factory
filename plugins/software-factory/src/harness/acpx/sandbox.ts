/** Per-turn sandbox profile for acpx dispatcher, setup, probe and prompt runs. */

import os from "node:os";
import path from "node:path";
import {
  ensureSandboxDirs,
  type SandboxCommand,
  turnSandbox,
} from "../../core/sandbox.js";
import type { AcpxConfig } from "./config.js";
import type { AcpxRuntime } from "./turn/types.js";

/**
 * Builds the turn's sandbox profile for acpx: `~/.acpx`, the state dirs the
 * harness entry configures, the kernel records root (masked unless
 * the step is granted read-only access), plus the turn's cwd, outcome dir, launch
 * session dir, TMPDIR and extra rw paths.
 */
export function acpxTurnSandbox(
  runtime: AcpxRuntime,
  config: Pick<AcpxConfig, "stateDirs">,
  cwd: string,
  outcomeDir = "",
  extraRw: readonly string[] = [],
  records?: { root: string; grant: boolean },
): SandboxCommand | undefined {
  if (!runtime.sandbox) return undefined;
  const stateDirs = ensureSandboxDirs([
    path.join(os.homedir(), ".acpx"),
    ...(config.stateDirs ?? []),
  ]);
  return turnSandbox(runtime.sandbox, {
    cwd,
    outcomeDir,
    sessionDir: runtime.sessionDir,
    extraRw: [...extraRw, ...stateDirs],
    records: records ?? { root: runtime.recordsRoot ?? "", grant: false },
  });
}
