/**
 * The Windows driver: the process table is a CIM query, group kill is
 * `taskkill /T`, and the shell is Git for Windows `sh` on PATH.
 *
 * Windows exposes neither a process's cwd nor its environment to other
 * processes, so `processes()` carries no `cwd`/`seam`: marker-based reaping
 * (strays, launch takeover) finds nothing, and seam ends rely on the ppid
 * tree walk plus `taskkill /T`. Each process is its own group (`pgid` is the
 * pid); `isGroupAlive` reads the leader, and `killGroup` takes the tree.
 */

import fs from "node:fs";
import { logger } from "../logger.js";
import { normalizedDirs, pathApi, priorityApi, signalApi } from "./shared.js";
import type { Os, OsPrimitives, OsProcess } from "./types.js";

const POWERSHELL = "powershell.exe";
const PROCESS_QUERY =
  "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId," +
  "@{n='CreationDate';e={if ($_.CreationDate) { $_.CreationDate.ToString('o') } else { '' }}} | " +
  "ConvertTo-Csv -NoTypeInformation";
const BOOT_QUERY =
  "(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToString('o')";

/** A CIM query costs ~1 s, so start-time reads share one fresh table. */
const START_TIME_CACHE_TTL_MS = 5_000;

/** One `ConvertTo-Csv` row: three double-quoted fields, no embedded quotes. */
function parseCsvRow(line: string): [string, string, string] | undefined {
  if (!line.startsWith('"') || !line.endsWith('"')) return undefined;
  const fields = line.slice(1, -1).split('","');
  if (fields.length !== 3) return undefined;
  const [pid, ppid, creation] = fields as [string, string, string];
  return [pid.trim(), ppid.trim(), creation.trim()];
}

function positiveInt(text: string): number | undefined {
  if (!/^\d+$/.test(text)) return undefined;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : undefined;
}

/** The CIM process table; empty when the query cannot run or parses to nothing. */
function windowsProcessTable(primitives: OsPrimitives): {
  processes: OsProcess[];
  creations: Map<number, string>;
} {
  const empty = { processes: [], creations: new Map<number, string>() };
  let output: string;
  try {
    output = primitives.exec(POWERSHELL, [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      PROCESS_QUERY,
    ]);
  } catch {
    return empty;
  }
  const processes: OsProcess[] = [];
  const creations = new Map<number, string>();
  const [, ...rows] = output.split("\n");
  for (const row of rows) {
    const fields = parseCsvRow(row.trim());
    if (fields === undefined) continue;
    const pid = positiveInt(fields[0]);
    const ppid = positiveInt(fields[1]);
    if (pid === undefined || ppid === undefined) continue;
    processes.push({ pid, ppid, pgid: pid });
    if (fields[2] !== "") creations.set(pid, fields[2]);
  }
  return { processes, creations };
}

/** Liveness and tree kill. The leader stands for the group; `taskkill /T` takes the tree. */
function windowsSignalApi(
  primitives: OsPrimitives,
): Pick<Os, "isProcessAlive" | "isGroupAlive" | "killGroup"> {
  const { isProcessAlive } = signalApi(primitives);
  return {
    isProcessAlive,
    isGroupAlive: (pgid) => (pgid <= 0 ? false : isProcessAlive(pgid)),
    killGroup: (pgid, signal) => {
      if (pgid <= 0) return;
      try {
        primitives.exec("taskkill", [
          "/PID",
          String(pgid),
          "/T",
          ...(signal === "SIGKILL" ? ["/F"] : []),
        ]);
      } catch {
        // Best-effort like the POSIX group kill: a dead group is the outcome.
      }
    },
  };
}

/** No sandbox wrapper exists on Windows; a configured one is a preflight error. */
function windowsSandboxApi(): Pick<
  Os,
  "sandboxBaseProblems" | "ensureSandboxDirs" | "turnSandbox" | "sandboxedSpec"
> {
  return {
    sandboxBaseProblems: (base) => [
      `sandbox binary "${base.binary.trim() || "<unset>"}" is not supported on Windows: run without a sandbox`,
    ],
    ensureSandboxDirs: (dirs) => {
      const resolved = normalizedDirs(dirs);
      for (const dir of resolved) {
        fs.mkdirSync(dir, { recursive: true });
      }
      return resolved;
    },
    turnSandbox: (base) => {
      throw new Error(
        `sandbox binary "${base.binary.trim() || "<unset>"}" is not supported on Windows: run without a sandbox`,
      );
    },
    sandboxedSpec: (executable, args, sandbox) => {
      if (!sandbox) return { executable, args: [...args] };
      return {
        executable: sandbox.binary,
        args: [...sandbox.args, "--", executable, ...args],
      };
    },
  };
}

/** The Windows driver over injected primitives. */
export function windowsOs(primitives: OsPrimitives): Os {
  let startTimes: { at: number; creations: Map<number, string> } | undefined;
  let boot: string | undefined;
  let bootRead = false;
  const creationOf = (pid: number): string | undefined => {
    if (
      startTimes === undefined ||
      Date.now() - startTimes.at >= START_TIME_CACHE_TTL_MS
    ) {
      const table = windowsProcessTable(primitives);
      startTimes = { at: Date.now(), creations: table.creations };
    }
    return startTimes.creations.get(pid);
  };
  return {
    processes: () => {
      const table = windowsProcessTable(primitives);
      startTimes = { at: Date.now(), creations: table.creations };
      return table.processes;
    },
    processStartTime: (pid) => {
      if (pid <= 0) return undefined;
      try {
        return creationOf(pid);
      } catch (err) {
        logger.warn(
          `could not read start time of pid ${pid}: ${err instanceof Error ? err.message : String(err)}`,
        );
        return undefined;
      }
    },
    bootId: () => {
      if (bootRead) return boot;
      bootRead = true;
      try {
        const id = primitives
          .exec(POWERSHELL, [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            BOOT_QUERY,
          ])
          .trim();
        boot = id === "" ? undefined : id;
      } catch {
        boot = undefined;
      }
      return boot;
    },
    ...windowsSignalApi(primitives),
    ...priorityApi(primitives),
    ...pathApi(),
    ...windowsSandboxApi(),
    // Gate commands are POSIX sh; Git for Windows ships sh.exe on PATH.
    shell: (command) => ({ executable: "sh", args: ["-c", command] }),
  };
}
