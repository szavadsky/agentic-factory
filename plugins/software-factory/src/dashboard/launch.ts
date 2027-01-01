/**
 * Spawns the dashboard server as an isolated child process beside a launch.
 * Any spawn failure, port exhaustion, timeout or mid-launch crash is logged as
 * a warning and never throws or interrupts the kernel launch.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { logger } from "../core/logger.js";
import { hostOs } from "../core/os/index.js";
import { scriptPath } from "../core/package-root.js";
import { currentSandbox } from "../core/sandbox.js";
import { errorMessage } from "../core/text.js";
import { generateDashboardToken } from "./access.js";
import type {
  DashboardLaunchHandle,
  DashboardLaunchOptions,
  DashboardReadyMessage,
} from "./types.js";

const DEFAULT_READY_TIMEOUT_MS = 5_000;
const STOP_GRACE_MS = 2_000;

function serverArgs(opts: DashboardLaunchOptions): string[] {
  const args = [
    "--goal",
    opts.goal,
    "--goal-dir",
    opts.goalDir,
    "--records-dir",
    opts.recordsDir,
  ];
  if (opts.sessionsDir !== undefined)
    args.push("--sessions-dir", opts.sessionsDir);
  if (opts.taskTypes !== undefined)
    args.push("--task-types", JSON.stringify(opts.taskTypes));
  if (opts.config?.host !== undefined) args.push("--host", opts.config.host);
  if (opts.config?.portMin !== undefined)
    args.push("--port-min", String(opts.config.portMin));
  if (opts.config?.portMax !== undefined)
    args.push("--port-max", String(opts.config.portMax));
  return args;
}

function parseReadyLine(line: string): DashboardReadyMessage | undefined {
  try {
    const parsed: unknown = JSON.parse(line);
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      (parsed as { type?: unknown }).type === "ready" &&
      typeof (parsed as { port?: unknown }).port === "number" &&
      typeof (parsed as { host?: unknown }).host === "string" &&
      typeof (parsed as { url?: unknown }).url === "string" &&
      typeof (parsed as { redirectPath?: unknown }).redirectPath === "string"
    ) {
      return parsed as DashboardReadyMessage;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function stopChildProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Process already exited between check and kill.
      }
      finish();
    }, STOP_GRACE_MS);
    timer.unref?.();
    child.once("exit", finish);
    child.once("error", finish);
    try {
      child.kill("SIGTERM");
    } catch {
      finish();
    }
  });
}

function waitForReady(
  child: ChildProcess,
  timeoutMs: number,
  stderrChunks: string[],
): Promise<DashboardReadyMessage | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    let stdoutBuf = "";
    const finish = (ready?: DashboardReadyMessage): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.removeListener("data", onData);
      child.removeListener("exit", onExit);
      child.removeListener("error", onError);
      resolve(ready);
    };
    const onData = (chunk: Buffer | string): void => {
      stdoutBuf += chunk.toString();
      const newline = stdoutBuf.indexOf("\n");
      if (newline === -1) return;
      const line = stdoutBuf.slice(0, newline).trim();
      const ready = parseReadyLine(line);
      if (ready) finish(ready);
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      const detail = stderrChunks.join("").trim();
      logger.warn(
        `[factory] dashboard server exited before ready (${signal ?? `code ${code}`})${detail ? `: ${detail}` : ""}`,
      );
      finish(undefined);
    };
    const onError = (err: Error) => {
      logger.warn(
        `[factory] dashboard server failed to start: ${errorMessage(err)}`,
      );
      finish(undefined);
    };
    const timer = setTimeout(() => {
      logger.warn(
        `[factory] dashboard server did not report ready within ${timeoutMs}ms`,
      );
      finish(undefined);
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", onData);
    child.once("exit", onExit);
    child.once("error", onError);
  });
}

/**
 * Starts the dashboard server process beside a launch when enabled.
 * Always resolves safely: a dashboard failure never fails or interrupts a launch.
 */
export async function startLaunchDashboard(
  opts: DashboardLaunchOptions,
): Promise<DashboardLaunchHandle | undefined> {
  if (opts.config?.enabled === false) return undefined;
  const script =
    opts.serverScript ??
    scriptPath("src/dashboard/server-entry.ts", "bin/dashboard-server.js");
  let child: ChildProcess;
  try {
    const command = hostOs().sandboxedSpec(
      process.execPath,
      [script, ...serverArgs(opts)],
      currentSandbox(),
    );
    child = spawn(command.executable, command.args, {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (err) {
    logger.warn(
      `[factory] dashboard server could not spawn: ${errorMessage(err)}`,
    );
    return undefined;
  }
  const stderrChunks: string[] = [];
  child.stderr?.on("data", (chunk: Buffer | string) => {
    if (stderrChunks.length < 16) stderrChunks.push(chunk.toString());
  });
  let stopping = false;
  child.on("error", (err) => {
    if (!stopping) {
      logger.warn(`[factory] dashboard server error: ${errorMessage(err)}`);
    }
  });
  child.stdin?.on("error", (err) => {
    if (!stopping) {
      logger.warn(
        `[factory] dashboard server token handoff failed: ${errorMessage(err)}`,
      );
    }
  });
  try {
    child.stdin?.write(`${generateDashboardToken()}\n`);
  } catch (err) {
    logger.warn(
      `[factory] dashboard server token handoff failed: ${errorMessage(err)}`,
    );
  }
  const ready = await waitForReady(
    child,
    opts.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS,
    stderrChunks,
  );
  if (ready) {
    logger.info(`[factory] dashboard: ${ready.redirectPath}`);
  }
  child.on("exit", (code, signal) => {
    if (!stopping && code !== 0) {
      const detail = stderrChunks.join("").trim();
      logger.warn(
        `[factory] dashboard server exited during launch (${signal ?? `code ${code}`})${detail ? `: ${detail}` : ""}`,
      );
    }
  });
  return {
    ...(ready ? { ready } : {}),
    async stop() {
      stopping = true;
      child.stdin?.end();
      await stopChildProcess(child);
    },
  };
}
