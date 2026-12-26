/**
 * The cancel stage of a prompt run that timed out or was aborted. Windows has
 * no signal that asks acpx to cancel: a kill ends the agent mid-write and
 * leaves the queue owner's lock behind, so acpx's own `cancel` goes first.
 */

import { logger } from "../../../core/logger.js";
import { hostOs } from "../../../core/os/index.js";
import { runProcess } from "../../../core/proc.js";
import { acpxCommandLine } from "../command.js";
import { acpxChildEnv } from "../options.js";
import type { AcpxAgentRoute } from "../types.js";
import { acpxGlobalArgs } from "./setup.js";
import type { CancelRequest, CancelStage } from "./types.js";

/** The longest the whole stage may hold back the kill. */
const CANCEL_STAGE_MS = 5_000;
/** Below the stage bound, leaving room for the killed command's output grace. */
const CANCEL_COMMAND_SEC = 4.5;

type CancelTarget = CancelRequest & {
  route: AcpxAgentRoute;
  sessionName: string;
};

/** Whether acpx accepted the cancel; every failure is only logged. */
async function runCancelCommand(target: CancelTarget): Promise<boolean> {
  const { runtime, config, route, cwd, seam } = target;
  const spawnedAt = Date.now();
  let pid: number | undefined;
  try {
    const result = await runProcess({
      cmd: acpxCommandLine(runtime, [
        ...acpxGlobalArgs(config, cwd),
        ...route.selection,
        "cancel",
        "-s",
        target.sessionName,
      ]),
      cwd,
      env: acpxChildEnv(config.env, config.envAppend, cwd, {
        routeEnv: route.env,
      }),
      sandbox: target.sandbox,
      timeoutSec: CANCEL_COMMAND_SEC,
      maxOutputBytes: 64 * 1024,
      seam: seam.seamId,
      onSpawn: (spawned) => {
        pid = spawned;
        seam.spawn(spawned, spawnedAt);
      },
    });
    if (result.code === 0 && !result.timedOut) return true;
    logger.debug(
      `acpx cancel failed (exit ${result.code ?? "none"}): ${result.stderr.slice(-400)}`,
    );
  } catch (error) {
    logger.debug("acpx cancel failed:", error);
  } finally {
    if (pid !== undefined) seam.exit(pid, Date.now());
  }
  return false;
}

/** Absent when there is nothing to cancel, or the host's kill signal does it. */
export function startCancelStage(
  request: CancelRequest,
): CancelStage | undefined {
  const { route, sessionName } = request;
  if (
    hostOs().platform !== "windows" ||
    !request.delivered ||
    !route ||
    !sessionName
  )
    return undefined;
  const target: CancelTarget = { ...request, route, sessionName };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), CANCEL_STAGE_MS);
  });
  const commandEnded = runCancelCommand(target);
  const done = (async () => {
    // A refused cancel has nothing to wait for.
    if (await Promise.race([commandEnded, bound])) {
      await Promise.race([target.promptExited, bound]);
    }
    clearTimeout(timer);
  })();
  return { commandEnded, done };
}
