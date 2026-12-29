/**
 * The members Linux and macOS share: both use POSIX `kill(2)` semantics and
 * forward-slash repo paths, so only the process table differs.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import nodeOs from "node:os";
import path from "node:path";
import { logger } from "../logger.js";
import { nodeSpawnedProcess } from "./spawned-process.js";
import type { Os, OsPrimitives } from "./types.js";

/** The errno code a thrown host primitive carries, when any. */
export function errorCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null | undefined)?.code;
}

/**
 * Liveness and group kill. `ESRCH` alone proves absence: `EPERM` means the
 * process exists under another user.
 */
export function signalApi(
  primitives: OsPrimitives,
): Pick<Os, "isProcessAlive" | "isGroupAlive" | "killGroup"> {
  return {
    isProcessAlive: (pid) => {
      if (!Number.isInteger(pid) || pid <= 0) return false;
      try {
        primitives.signal(pid, 0);
        return true;
      } catch (err) {
        return errorCode(err) !== "ESRCH";
      }
    },
    isGroupAlive: (pgid) => {
      if (pgid <= 0) return false;
      try {
        primitives.signal(-pgid, 0);
        return true;
      } catch (err) {
        return errorCode(err) !== "ESRCH";
      }
    },
    killGroup: (pgid, signal) => {
      if (pgid <= 0) return;
      try {
        primitives.signal(-pgid, signal);
        return;
      } catch (err) {
        if (errorCode(err) === "ESRCH") return;
      }
      try {
        primitives.signal(pgid, signal);
      } catch {
        // The leader is gone too, which is the outcome the caller wants.
      }
    },
  };
}

/** Same `setpriority(2)` on both systems; a refusal costs only the courtesy. */
export function priorityApi(
  primitives: OsPrimitives,
): Pick<Os, "lowerPriority"> {
  return {
    lowerPriority: (niceness) => {
      try {
        primitives.setPriority(niceness);
      } catch (err) {
        logger.warn(
          `could not lower scheduling priority to nice ${niceness}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
  };
}

/** Repo paths use `/` on every supported system; native paths use `path.sep`. */
export function pathApi(): Pick<
  Os,
  "repoPath" | "repoPathParts" | "joinRepoPath"
> {
  const repoPath = (native: string): string => native.split(path.sep).join("/");
  return {
    repoPath,
    repoPathParts: (rel) => repoPath(rel).split("/"),
    joinRepoPath: (...parts) => parts.filter((part) => part !== "").join("/"),
  };
}

/** POSIX spawns stay direct: no hidden-console wrapper and no report side channel. */
export function consoleApi(): Pick<Os, "consoleSpec"> {
  return {
    consoleSpec: (executable, args) => ({ executable, args: [...args] }),
  };
}

/** One command line as the configured wrapper runs it, or unchanged when none is set. */
export function sandboxApi(): Pick<Os, "sandboxedSpec"> {
  return {
    sandboxedSpec: (executable, args, sandbox) => {
      if (!sandbox) return { executable, args: [...args] };
      return {
        executable: sandbox.binary,
        args: [...sandbox.args, "--", executable, ...args],
      };
    },
  };
}

/** The POSIX temp root: `/tmp` is the host's, not a shell mount. */
export function posixTempRoot(): string {
  return "/tmp";
}

export function pathExists(
  primitives: OsPrimitives,
  candidate: string,
): boolean {
  return primitives.exists?.(candidate) ?? fs.existsSync(candidate);
}

/** No job containment on POSIX; the operation is unavailable. */
export function noJobApi(): Pick<Os, "createJobContainment"> {
  return {
    createJobContainment: () => undefined,
  };
}

export function packageBinaryApi(
  primitives: OsPrimitives,
  suffixes: readonly string[],
): Pick<Os, "packageBinary"> {
  return {
    packageBinary: (binDir, name) => {
      for (const suffix of suffixes) {
        const candidate = path.join(binDir, `${name}${suffix}`);
        if (pathExists(primitives, candidate)) return candidate;
      }
      return undefined;
    },
  };
}

/**
 * Ordinary piped spawn, with no job: POSIX process groups own members, so
 * no extra containment is needed. Uses node `spawn` with the request's
 * cwd/env/detached, `windowsHide` true and piped stdio, wrapped via
 * `nodeSpawnedProcess`.
 */
export function posixSpawnApi(): Pick<Os, "spawnProcess"> {
  return {
    spawnProcess: (request) => {
      const child = spawn(request.executable, [...request.args], {
        cwd: request.cwd,
        env: request.env,
        detached: request.detached,
        windowsHide: true,
        stdio: "pipe",
      });
      return nodeSpawnedProcess(child, request.executable);
    },
  };
}

/** Host-reported free memory on Linux and Windows. */
export function availableMemoryApi(): Pick<Os, "availableMemoryBytes"> {
  return {
    availableMemoryBytes: () => nodeOs.freemem(),
  };
}
