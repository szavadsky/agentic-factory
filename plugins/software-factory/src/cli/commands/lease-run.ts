/**
 * Executes one command under an already-held lease, passing stdio and exit
 * code through and ensuring every descendant in the command's process group
 * (POSIX) or Job Object (Windows) ends before returning to release the lease.
 */

import { type ChildProcess, spawn } from "node:child_process";
import nodeOs from "node:os";
import { childEnv } from "../../core/env.js";
import { terminateAndDrainJob } from "../../core/job-drain.js";
import { logger } from "../../core/logger.js";
import type { Lease } from "../../core/lease-store-types.js";
import { hostOs } from "../../core/os/index.js";
import type { JobContainment, Os } from "../../core/os/types.js";

const TERMINATE_GRACE_MS = 1_000;
const KILL_WAIT_MS = 2_000;
const GROUP_POLL_MS = 20;
const STREAM_DRAIN_MS = 500;
const COMMAND_GATE_SCRIPT =
  'IFS= read -r _ <&3 || exit 125; exec 3<&-; exec "$@"';
const FORWARDED_SIGNALS: readonly NodeJS.Signals[] = [
  "SIGINT",
  "SIGTERM",
  "SIGHUP",
];

/** Converts a POSIX/Node signal name into its conventional `128 + signum` exit code. */
export function signalExitCode(signal: NodeJS.Signals): number {
  const num = nodeOs.constants.signals[signal];
  return typeof num === "number" ? 128 + num : 1;
}

function spawnFailureExitCode(err: NodeJS.ErrnoException): number {
  if (err.code === "ENOENT") return 127;
  if (err.code === "EACCES" || err.code === "EPERM") return 126;
  return 1;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function spawnCommandProcess(
  executable: string,
  args: readonly string[],
  lease: Lease | undefined,
  extraEnv?: Record<string, string | undefined>,
): ChildProcess {
  const gated = lease !== undefined;
  return spawn(
    gated ? "/bin/sh" : executable,
    gated ? ["-c", COMMAND_GATE_SCRIPT, "sh", executable, ...args] : [...args],
    {
      cwd: process.cwd(),
      env: childEnv({
        set: { ...(lease ? lease.env() : {}), ...(extraEnv ?? {}) },
      }),
      detached: true,
      stdio: gated ? ["inherit", "inherit", "inherit", "pipe"] : "inherit",
      windowsHide: true,
    },
  );
}

function restoreLeaseOwner(lease: Lease | undefined): void {
  if (lease === undefined) return;
  try {
    lease.restoreOwner();
  } catch (err) {
    logger.warn(
      `could not restore lease owner: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function bindCommandAndOpenGate(
  child: ChildProcess,
  lease: Lease | undefined,
  terminate: () => Promise<void>,
): void {
  if (lease === undefined || child.pid === undefined) return;
  const gate = child.stdio[3];
  try {
    lease.bindCommand(child.pid);
    if (gate === null || gate === undefined || !("write" in gate)) {
      throw new Error("lease command gate pipe was not created");
    }
    gate.end("go\n");
  } catch (err) {
    if (gate !== null && gate !== undefined && "end" in gate) gate.end();
    restoreLeaseOwner(lease);
    void terminate();
    throw err;
  }
}

async function waitForGroupGone(
  os: Os,
  pgid: number,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (!os.isGroupAlive(pgid)) return true;
    if (Date.now() >= deadline) return false;
    await delay(GROUP_POLL_MS);
  }
}

async function terminateProcessGroup(os: Os, pgid: number): Promise<void> {
  if (pgid <= 0 || !os.isGroupAlive(pgid)) return;
  os.killGroup(pgid, "SIGTERM");
  const drained = await waitForGroupGone(os, pgid, TERMINATE_GRACE_MS);
  if (drained) return;
  os.killGroup(pgid, "SIGKILL");
  await waitForGroupGone(os, pgid, KILL_WAIT_MS);
}

async function runPosixCommand(
  os: Os,
  executable: string,
  args: readonly string[],
  lease: Lease | undefined,
  extraEnv?: Record<string, string | undefined>,
  stop?: AbortSignal,
): Promise<number> {
  let childPid: number | undefined;
  let interruptedBy: NodeJS.Signals | undefined;
  let termination: Promise<void> | undefined;

  const ensureTerminated = (): Promise<void> => {
    if (termination !== undefined) return termination;
    termination =
      childPid !== undefined && childPid > 0
        ? terminateProcessGroup(os, childPid)
        : Promise.resolve();
    return termination;
  };

  const listeners = new Map<NodeJS.Signals, () => void>();
  for (const sig of FORWARDED_SIGNALS) {
    const handler = () => {
      if (interruptedBy !== undefined) return;
      interruptedBy = sig;
      void ensureTerminated();
    };
    listeners.set(sig, handler);
    process.on(sig, handler);
  }
  const onStop = () => void ensureTerminated();
  stop?.addEventListener("abort", onStop);

  try {
    const result = await new Promise<
      | { kind: "exit"; code: number | null; signal: NodeJS.Signals | null }
      | { kind: "error"; error: NodeJS.ErrnoException }
    >((resolve) => {
      const child = spawnCommandProcess(executable, args, lease, extraEnv);
      childPid = child.pid;
      let settled = false;
      child.once("error", (error) => {
        if (settled) return;
        settled = true;
        restoreLeaseOwner(lease);
        resolve({ kind: "error", error });
      });
      child.once("exit", (code, signal) => {
        if (settled) return;
        settled = true;
        restoreLeaseOwner(lease);
        resolve({ kind: "exit", code, signal });
      });

      bindCommandAndOpenGate(child, lease, ensureTerminated);
    });

    if (result.kind === "error") {
      logger.error(
        `Error: failed to execute "${executable}": ${result.error.message}`,
      );
      return spawnFailureExitCode(result.error);
    }

    await ensureTerminated();

    if (interruptedBy !== undefined) return signalExitCode(interruptedBy);
    if (result.signal !== null) return signalExitCode(result.signal);
    return result.code ?? 1;
  } finally {
    stop?.removeEventListener("abort", onStop);
    for (const [sig, handler] of listeners) {
      process.removeListener(sig, handler);
    }
  }
}

async function runWindowsJobCommand(
  os: Os,
  job: JobContainment,
  executable: string,
  args: readonly string[],
  lease: Lease | undefined,
  extraEnv?: Record<string, string | undefined>,
  stop?: AbortSignal,
): Promise<number> {
  let interruptedBy: NodeJS.Signals | undefined;
  let termination: Promise<void> | undefined;

  const ensureTerminated = (): Promise<void> => {
    if (termination !== undefined) return termination;
    termination = (async () => {
      const result = await terminateAndDrainJob(job);
      if (result.terminateError !== undefined) {
        logger.warn(
          `could not terminate lease job: ${result.terminateError instanceof Error ? result.terminateError.message : String(result.terminateError)}`,
        );
      }
      if (!result.drained && result.membershipError === undefined) {
        logger.warn("lease job did not drain before releasing the lease");
      }
    })();
    return termination;
  };

  const listeners = new Map<NodeJS.Signals, () => void>();
  for (const sig of FORWARDED_SIGNALS) {
    const handler = () => {
      if (interruptedBy !== undefined) return;
      interruptedBy = sig;
      void ensureTerminated();
    };
    listeners.set(sig, handler);
    process.on(sig, handler);
  }
  const onStop = () => void ensureTerminated();
  stop?.addEventListener("abort", onStop);

  let childStdin: NodeJS.WritableStream | undefined;
  try {
    let child: ReturnType<Os["spawnProcess"]>;
    try {
      child = os.spawnProcess(
        {
          executable,
          args,
          cwd: process.cwd(),
          env: childEnv({
            set: { ...(lease ? lease.env() : {}), ...(extraEnv ?? {}) },
          }),
          detached: true,
        },
        job,
      );
      if (child.pid !== undefined) lease?.bindCommand(child.pid);
    } catch (err) {
      const error =
        err instanceof Error
          ? (err as NodeJS.ErrnoException)
          : (new Error(String(err)) as NodeJS.ErrnoException);
      logger.error(
        `Error: failed to execute "${executable}": ${error.message}`,
      );
      return spawnFailureExitCode(error);
    }

    childStdin = child.stdin;
    child.stdout.pipe(process.stdout, { end: false });
    child.stderr.pipe(process.stderr, { end: false });
    process.stdin.pipe(child.stdin);

    let stdoutEnded = false;
    let stderrEnded = false;
    const waitOutput = new Promise<void>((resolve) => {
      const done = () => {
        if (stdoutEnded && stderrEnded) resolve();
      };
      child.stdout.once("end", () => {
        stdoutEnded = true;
        done();
      });
      child.stdout.once("close", () => {
        stdoutEnded = true;
        done();
      });
      child.stderr.once("end", () => {
        stderrEnded = true;
        done();
      });
      child.stderr.once("close", () => {
        stderrEnded = true;
        done();
      });
    });

    const result = await new Promise<
      | { kind: "exit"; code: number | null; signal: NodeJS.Signals | null }
      | { kind: "error"; error: NodeJS.ErrnoException }
    >((resolve) => {
      let settled = false;
      child.once("error", (error) => {
        if (settled) return;
        settled = true;
        restoreLeaseOwner(lease);
        resolve({ kind: "error", error });
      });
      child.once("exit", (code, signal) => {
        if (settled) return;
        settled = true;
        restoreLeaseOwner(lease);
        resolve({ kind: "exit", code, signal });
      });
    });

    await ensureTerminated();
    await Promise.race([waitOutput, delay(STREAM_DRAIN_MS)]);

    if (result.kind === "error") {
      logger.error(
        `Error: failed to execute "${executable}": ${result.error.message}`,
      );
      return spawnFailureExitCode(result.error);
    }
    if (interruptedBy !== undefined) return signalExitCode(interruptedBy);
    if (result.signal !== null) return signalExitCode(result.signal);
    return result.code ?? 1;
  } finally {
    if (childStdin !== undefined) {
      process.stdin.unpipe(childStdin);
      process.stdin.pause();
    }
    stop?.removeEventListener("abort", onStop);
    for (const [sig, handler] of listeners) {
      process.removeListener(sig, handler);
    }
    try {
      job.close();
    } catch {
      // Closing an already-terminated job handle is best-effort on exit.
    }
  }
}

/**
 * Spawns `executable` with `args`, passes stdio through, terminates all of
 * its descendants when it exits, receives a termination signal or `stop`
 * aborts, and returns the command's exit code.
 */
export async function runCommandUnderLease(
  executable: string,
  args: readonly string[],
  lease?: Lease,
  extraEnv?: Record<string, string | undefined>,
  stop?: AbortSignal,
): Promise<number> {
  const os = hostOs();
  const job = os.createJobContainment();
  if (job !== undefined) {
    return runWindowsJobCommand(
      os,
      job,
      executable,
      args,
      lease,
      extraEnv,
      stop,
    );
  }
  return runPosixCommand(os, executable, args, lease, extraEnv, stop);
}
