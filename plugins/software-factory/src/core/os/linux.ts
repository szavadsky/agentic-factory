/** The Linux driver: the process table is `/proc`; the sandbox wrapper is a spec. */

import { SEAM_ENV } from "../seam-marker.js";
import {
  availableMemoryApi,
  consoleApi,
  noJobApi,
  packageBinaryApi,
  pathApi,
  posixSpawnApi,
  posixTempRoot,
  priorityApi,
  sandboxApi,
  signalApi,
} from "./shared.js";
import type {
  LockingProcess,
  Os,
  OsPrimitives,
  OsProcess,
  ProcessCommand,
} from "./types.js";

/** The kernel marks a working directory that no longer exists this way. */
const DELETED_SUFFIX = " (deleted)";

/** `stat` is `pid (comm) state ppid pgrp ...`; comm may hold spaces and parens. */
function statFields(
  stat: string,
): { state: string; ppid: number; pgid: number } | undefined {
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const state = fields[0];
  if (state === undefined) return undefined;
  const ppid = Number(fields[1]);
  const pgid = Number(fields[2]);
  if (!Number.isInteger(ppid) || !Number.isInteger(pgid)) return undefined;
  return { state, ppid, pgid };
}

/** Field 22 of `stat`: start time in clock ticks since boot. */
function statStartTime(stat: string): string | undefined {
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const start = fields[19];
  return start !== undefined && /^\d+$/.test(start) ? start : undefined;
}

/** Last entry of `NSpid:` in `/proc/<pid>/status`: PID in the innermost namespace. */
function statusNsPid(status: string): number | undefined {
  const match = /^NSpid:\s*(.+)$/m.exec(status);
  if (!match?.[1]) return undefined;
  const parts = match[1].trim().split(/\s+/);
  const inner = parts[parts.length - 1];
  return inner !== undefined && /^\d+$/.test(inner) ? Number(inner) : undefined;
}

function checkNamespaceProcEntry(
  primitives: OsPrimitives,
  entry: string,
  pidNs: string,
  nsPid: number,
  startTime: string | undefined,
): boolean | undefined {
  let entryNs: string;
  try {
    entryNs = primitives.readLink(`/proc/${entry}/ns/pid`).trim();
  } catch {
    return undefined;
  }
  if (entryNs !== pidNs) return undefined;
  let status: string;
  try {
    status = primitives.readText(`/proc/${entry}/status`);
  } catch {
    return undefined;
  }
  if (statusNsPid(status) !== nsPid) return undefined;
  let stat: string;
  try {
    stat = primitives.readText(`/proc/${entry}/stat`);
  } catch {
    return true;
  }
  const fields = statFields(stat);
  if (fields?.state === "Z" || fields?.state === "X") return undefined;
  if (startTime !== undefined) {
    const currentStart = statStartTime(stat);
    if (currentStart !== undefined && currentStart !== startTime) return false;
  }
  return true;
}

/**
 * Checks a PID belonging to another PID namespace via `/proc/<host>/ns/pid`,
 * `NSpid`, and `stat` start time. Returns `true` when a matching live process
 * is visible, `false` when that namespace PID has a different start time (PID
 * reuse), and `undefined` when visibility cannot settle liveness.
 */
function linuxIsProcessAliveInNamespace(
  primitives: OsPrimitives,
  pidNs: string,
  nsPid: number,
  startTime?: string,
): boolean | undefined {
  let entries: string[];
  try {
    entries = primitives.listDir("/proc");
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const match = checkNamespaceProcEntry(
      primitives,
      entry,
      pidNs,
      nsPid,
      startTime,
    );
    if (match !== undefined) return match;
  }
  return undefined;
}

/** A process's working directory, without the kernel's deleted marker. */
function processCwd(primitives: OsPrimitives, pid: number): string | undefined {
  try {
    const link = primitives.readLink(`/proc/${pid}/cwd`);
    return link.endsWith(DELETED_SUFFIX)
      ? link.slice(0, -DELETED_SUFFIX.length)
      : link;
  } catch {
    return undefined;
  }
}

/** The seam marker in a process's environment; same-user only. */
function processSeam(
  primitives: OsPrimitives,
  pid: number,
): string | undefined {
  try {
    const prefix = `${SEAM_ENV}=`;
    const entry = primitives
      .readText(`/proc/${pid}/environ`)
      .split("\0")
      .find((item) => item.startsWith(prefix));
    return entry === undefined ? undefined : entry.slice(prefix.length);
  } catch {
    return undefined;
  }
}

/** Every process the kernel exposes, or undefined when /proc is unavailable; cwd when that link is readable. */
function linuxProcessTable(primitives: OsPrimitives): OsProcess[] | undefined {
  let entries: string[];
  try {
    entries = primitives.listDir("/proc");
  } catch {
    return undefined;
  }
  const processes: OsProcess[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    let stat: string;
    try {
      stat = primitives.readText(`/proc/${pid}/stat`);
    } catch {
      continue;
    }
    const fields = statFields(stat);
    if (fields === undefined) continue;
    if (fields.state === "Z" || fields.state === "X") continue;
    const process: OsProcess = { pid, ppid: fields.ppid, pgid: fields.pgid };
    const cwd = processCwd(primitives, pid);
    if (cwd !== undefined) process.cwd = cwd;
    const seam = processSeam(primitives, pid);
    if (seam !== undefined) process.seam = seam;
    processes.push(process);
  }
  return processes;
}

/** The wanted paths a process holds open or sits in, deleted suffix stripped and deduplicated. */
function matchedPathsForPid(
  primitives: OsPrimitives,
  pid: number,
  wanted: ReadonlySet<string>,
): string[] {
  let fds: string[];
  try {
    fds = primitives.listDir(`/proc/${pid}/fd`);
  } catch {
    fds = [];
  }
  const matched: string[] = [];
  const seen = new Set<string>();
  for (const fd of fds) {
    let target: string;
    try {
      target = primitives.readLink(`/proc/${pid}/fd/${fd}`);
    } catch {
      continue;
    }
    const stripped = target.endsWith(DELETED_SUFFIX)
      ? target.slice(0, -DELETED_SUFFIX.length)
      : target;
    if (!wanted.has(stripped) || seen.has(stripped)) continue;
    seen.add(stripped);
    matched.push(stripped);
  }
  const cwd = processCwd(primitives, pid);
  if (cwd !== undefined && wanted.has(cwd) && !seen.has(cwd)) {
    seen.add(cwd);
    matched.push(cwd);
  }
  return matched;
}

/**
 * Processes holding any of `paths` open, by matching `/proc/<pid>/fd` symlink
 * targets and the `/proc/<pid>/cwd` symlink target (both without the kernel's
 * deleted marker) against them. Our own process is excluded. Undefined when
 * /proc cannot be listed.
 */
function linuxLockingProcesses(
  primitives: OsPrimitives,
  paths: readonly string[],
): LockingProcess[] | undefined {
  let entries: string[];
  try {
    entries = primitives.listDir("/proc");
  } catch {
    return undefined;
  }
  const wanted = new Set(
    paths.map((path) =>
      path.endsWith(DELETED_SUFFIX)
        ? path.slice(0, -DELETED_SUFFIX.length)
        : path,
    ),
  );
  const locking: LockingProcess[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid) continue;
    for (const lockedPath of matchedPathsForPid(primitives, pid, wanted)) {
      locking.push({ pid, lockedPath });
    }
  }
  return locking;
}

/** Exact argv from `/proc/<pid>/cmdline`, or undefined when unreadable or empty. */
function linuxProcessCommand(
  primitives: OsPrimitives,
  pid: number,
): ProcessCommand | undefined {
  try {
    const argv = primitives.readText(`/proc/${pid}/cmdline`).split("\0");
    while (argv.length > 0 && argv[argv.length - 1] === "") argv.pop();
    return argv.length > 0 ? { argv } : undefined;
  } catch {
    return undefined;
  }
}

/** The Linux driver over injected primitives. */
export function linuxOs(primitives: OsPrimitives): Os {
  return {
    platform: "linux",
    processes: () => linuxProcessTable(primitives),
    processCommand: (pid) => linuxProcessCommand(primitives, pid),
    lockingProcesses: (paths) => linuxLockingProcesses(primitives, paths),
    processLineage: (pid) => {
      try {
        const fields = statFields(primitives.readText(`/proc/${pid}/stat`));
        if (fields === undefined) return undefined;
        const command = primitives.readText(`/proc/${pid}/cmdline`);
        return { ppid: fields.ppid, command };
      } catch {
        return undefined;
      }
    },
    processStartTime: (pid) => {
      try {
        return statStartTime(primitives.readText(`/proc/${pid}/stat`));
      } catch {
        return undefined;
      }
    },
    bootId: () => {
      try {
        const id = primitives
          .readText("/proc/sys/kernel/random/boot_id")
          .trim();
        return id === "" ? undefined : id;
      } catch {
        return undefined;
      }
    },
    pidNamespace: () => {
      try {
        const ns = primitives.readLink("/proc/self/ns/pid").trim();
        return ns === "" ? undefined : ns;
      } catch {
        return undefined;
      }
    },
    isProcessAliveInNamespace: (pidNs, nsPid, startTime) =>
      linuxIsProcessAliveInNamespace(primitives, pidNs, nsPid, startTime),
    isInitialPidNamespace: () => {
      try {
        primitives.readLink("/proc/1/ns/pid");
        return false;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "EACCES" || code === "EPERM") return true;
        return undefined;
      }
    },
    ...signalApi(primitives),
    ...priorityApi(primitives),
    ...availableMemoryApi(),
    ...noJobApi(),
    ...posixSpawnApi(),
    nativeTempRoot: posixTempRoot,
    shellScratchProblems: () => [],
    ...pathApi(),
    ...packageBinaryApi(primitives, [""]),
    ...consoleApi(),
    ...sandboxApi(),
    shell: (command) => ({ executable: "bash", args: ["-c", command] }),
  };
}
