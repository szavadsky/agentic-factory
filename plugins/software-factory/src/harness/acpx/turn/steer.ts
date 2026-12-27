/** Adding text to a session's running turn through acpx's `steer` command. */

import { runProcess } from "../../../core/proc.js";
import { scrubSecrets } from "../../details.js";
import { acpxCommandLine } from "../command.js";
import { acpxChildEnv } from "../options.js";
import { acpxErrors } from "../transcript.js";
import type { AcpxSeam } from "./seam.js";
import { acpxGlobalArgs } from "./setup.js";
import type { PromptRunRequest, SteerTarget } from "./types.js";

/** Long enough for a loaded host to start acpx, short next to any silence tier. */
const STEER_COMMAND_SEC = 60;
const MAX_ERROR_CHARS = 300;

/**
 * Resolves once the agent accepted the text for the turn it is running.
 * Rejects when no turn runs or the agent cannot be steered; nothing was sent
 * then. The text travels on stdin, so no command line limit can refuse it.
 */
async function steerAcpxTurn(target: SteerTarget, text: string): Promise<void> {
  const { runtime, config, route, cwd, seam } = target;
  const spawnedAt = Date.now();
  let pid: number | undefined;
  const result = await runProcess({
    cmd: acpxCommandLine(runtime, [
      ...acpxGlobalArgs(config, cwd),
      ...route.selection,
      "steer",
      "-s",
      target.sessionName,
    ]),
    cwd,
    env: acpxChildEnv(config.env, config.envAppend, cwd, {
      routeEnv: route.env,
    }),
    sandbox: target.sandbox,
    signal: target.signal,
    stdin: text,
    timeoutSec: STEER_COMMAND_SEC,
    maxOutputBytes: 64 * 1024,
    seam: seam.seamId,
    onSpawn: (spawned) => {
      pid = spawned;
      seam.spawn(spawned, spawnedAt);
    },
  }).finally(() => {
    if (pid !== undefined) seam.exit(pid, Date.now());
  });
  if (result.code === 0 && !result.timedOut) return;
  const reason = result.timedOut
    ? `no answer within ${STEER_COMMAND_SEC}s`
    : (acpxErrors(result.stdout).at(-1)?.message ??
      (result.stderr.trim() || `exit ${result.code ?? "none"}`));
  throw new Error(
    `acpx steer failed: ${scrubSecrets(reason).slice(-MAX_ERROR_CHARS)}`,
  );
}

/**
 * The steers of one prompt run. Their commands join the run's seam, so the run
 * ends the ones in flight before the seam settles.
 */
export class TurnSteers {
  private readonly target: SteerTarget | undefined;
  private readonly stop = new AbortController();
  private readonly running = new Set<Promise<void>>();

  constructor(request: PromptRunRequest, seam: AcpxSeam) {
    const { runtime, config, route, cwd, sessionName, sandbox } = request;
    this.target =
      route && sessionName
        ? {
            runtime,
            config,
            route,
            cwd,
            sessionName,
            seam,
            sandbox,
            signal: this.stop.signal,
          }
        : undefined;
  }

  /** Whether the run has a session a steer can name. */
  get available(): boolean {
    return this.target !== undefined;
  }

  readonly steer = async (text: string): Promise<void> => {
    if (!this.target || this.stop.signal.aborted) {
      throw new Error("the turn is no longer running");
    }
    const command = steerAcpxTurn(this.target, text);
    this.running.add(command);
    try {
      await command;
    } finally {
      this.running.delete(command);
    }
  };

  /** Refuses further steers and ends the running ones; undefined when none runs. */
  close(): Promise<unknown> | undefined {
    this.stop.abort();
    return this.running.size > 0 ? Promise.allSettled(this.running) : undefined;
  }
}
