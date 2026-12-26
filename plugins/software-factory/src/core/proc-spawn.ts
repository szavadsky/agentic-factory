/** How a run without a seam starts its process, and how a failed start reads. */

import { spawn } from "node:child_process";
import { headlessSpawnOptions } from "./os/headless-spawn.js";
import { hostOs } from "./os/index.js";
import { nodeSpawnedProcess } from "./os/spawned-process.js";
import type {
  HostPlatform,
  JobContainment,
  SpawnedProcess,
} from "./os/types.js";
import { windowsProcessCommand } from "./os/windows-command.js";
import { jobErrorText, ProcessJob } from "./proc-job.js";

/** A spawned child with the per-run job it was enrolled in, when any. */
type LaunchedProcess =
  { child: SpawnedProcess; job?: ProcessJob } | { stderr: string };

/**
 * Builds an error message for a spawn failure. Windows' Bun omits the errno
 * token POSIX includes, so the code is prefixed when the message does not
 * already carry it.
 */
export function spawnErrorMessage(err: Error): string {
  const code = (err as NodeJS.ErrnoException).code;
  if (code && !err.message.includes(code)) {
    return `${code}: ${err.message}`;
  }
  return err.message;
}

function startFailure(error: unknown): string {
  return spawnErrorMessage(
    error instanceof Error ? error : new Error(String(error)),
  );
}

/** Spawns the child in its own POSIX process group on a hidden Windows console, or reports the spawn error. */
function spawnChild(
  executable: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
  platform: HostPlatform,
): LaunchedProcess {
  const options = {
    cwd,
    env,
    ...headlessSpawnOptions(true),
    stdio: ["pipe", "pipe", "pipe"] as ["pipe", "pipe", "pipe"],
  };
  try {
    if (platform !== "windows") {
      return {
        child: nodeSpawnedProcess(spawn(executable, args, options), executable),
      };
    }
    const command = windowsProcessCommand(executable, args, env, cwd);
    const raw = spawn(command.executable, command.args, {
      ...options,
      windowsVerbatimArguments: command.windowsVerbatimArguments,
    });
    return { child: nodeSpawnedProcess(raw, executable) };
  } catch (err) {
    const message = (err as { message?: unknown } | null | undefined)?.message;
    return { stderr: typeof message === "string" ? message : String(err) };
  }
}

/**
 * Spawns a shell-string command in its own job when the host offers one, so
 * its whole tree ends with a timeout or abort. Argument arrays and POSIX
 * commands take the cheap spawn; a failed job spawn leaves no job open.
 */
export function spawnForRun(
  cmd: string | string[],
  executable: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
  platform: HostPlatform,
): LaunchedProcess {
  let job: JobContainment | undefined;
  if (typeof cmd === "string") {
    try {
      job = hostOs().createJobContainment();
    } catch (error) {
      return { stderr: startFailure(error) };
    }
  }
  if (job === undefined)
    return spawnChild(executable, args, cwd, env, platform);
  try {
    const child = hostOs().spawnProcess(
      { executable, args, cwd, env, detached: true },
      job,
    );
    return { child, job: new ProcessJob(job) };
  } catch (error) {
    try {
      job.close();
    } catch (cleanupError) {
      return {
        stderr: `${startFailure(error)}; closing its Windows job also failed: ${jobErrorText(cleanupError)}`,
      };
    }
    return { stderr: startFailure(error) };
  }
}
