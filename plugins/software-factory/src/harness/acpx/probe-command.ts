/** One probe command, its limit, and how many probes may run at once. */

import { hostOs } from "../../core/os/index.js";
import { runProcess } from "../../core/proc.js";
import { acpxCommandLine } from "./command.js";
import type { AcpxRunConfig } from "./config.js";
import { acpxChildEnv } from "./options.js";
import { acpxTurnSandbox } from "./sandbox.js";
import type { AcpxSeam } from "./turn/seam.js";
import { setupTimeoutSec } from "./turn/setup.js";
import type { AcpxRuntime } from "./turn/types.js";
import type { AcpxAgentRoute, ProbeProcessResult } from "./types.js";

const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
/** Each probe scans the process table on connect and close; on Windows more than this piles the scans up. */
const WINDOWS_PROBE_SLOTS = 2;

let runningProbes = 0;
const waitingProbes: Array<() => void> = [];

/** Runs one whole probe in a slot; a command's limit only starts inside it. */
export async function withProbeSlot<T>(probe: () => Promise<T>): Promise<T> {
  if (hostOs().platform !== "windows") return await probe();
  if (runningProbes < WINDOWS_PROBE_SLOTS) runningProbes += 1;
  else await new Promise<void>((resolve) => waitingProbes.push(resolve));
  try {
    return await probe();
  } finally {
    // The place passes straight to the next probe, so the count stays.
    const next = waitingProbes.shift();
    if (next) next();
    else runningProbes -= 1;
  }
}

export function probeTimeout(probe: string, doing: string): Error {
  return new Error(
    `acpx ${probe} timed out ${doing} (${setupTimeoutSec() * 1000}ms)`,
  );
}

export async function runProbeCommand(
  runtime: AcpxRuntime,
  config: AcpxRunConfig,
  args: string[],
  cwd: string,
  seam: AcpxSeam,
  route: AcpxAgentRoute,
): Promise<ProbeProcessResult> {
  const spawnedAt = Date.now();
  let pid: number | undefined;
  const result = await runProcess({
    cmd: acpxCommandLine(runtime, args),
    cwd,
    env: acpxChildEnv(config.env, config.envAppend, cwd, {
      probe: true,
      routeEnv: route.env,
    }),
    sandbox: acpxTurnSandbox(runtime, config, cwd),
    timeoutSec: setupTimeoutSec(),
    maxOutputBytes: MAX_OUTPUT_BYTES,
    seam: seam.seamId,
    onSpawn: (spawned) => {
      pid = spawned;
      seam.spawn(spawned, spawnedAt);
    },
  }).finally(() => {
    if (pid !== undefined) seam.exit(pid, Date.now());
  });
  if (result.timedOut || result.aborted || result.signal !== undefined) {
    seam.markAbnormal();
  }
  return {
    code: result.code,
    stdout: result.stdout,
    stderr: result.stderr,
    timedOut: result.timedOut,
    aborted: result.aborted,
  };
}
