/**
 * The macOS driver: process state and seam markers come from `ps`, and
 * working directories from `lsof`, since there is no `/proc`.
 */

import nodeOs from "node:os";
import { SEAM_ENV } from "../seam-marker.js";
import {
  consoleApi,
  errorCode,
  noJobApi,
  packageBinaryApi,
  pathApi,
  posixSpawnApi,
  posixTempRoot,
  priorityApi,
  sandboxApi,
  signalApi,
} from "./shared.js";
import type { LockingProcess, Os, OsPrimitives, OsProcess } from "./types.js";

const PS = "/bin/ps";
/** Pins `lstart` to one rendering: ps otherwise follows the caller's time zone and locale. */
const PINNED_PS = "/usr/bin/env";
const PINNED_PS_ARGS = ["TZ=UTC", "LC_ALL=C", PS] as const;
const PS_ARGS = ["-axo", "pid=,ppid=,pgid=,stat=,lstart="] as const;
const PS_START_ARGS = ["-o", "lstart=", "-p"] as const;
const PS_STAT_ARGS = ["-o", "stat=", "-p"] as const;
const PS_LINEAGE_ARGS = ["-o", "ppid=,command=", "-p"] as const;
const PS_COMMAND_ARGS = ["-o", "command=", "-p"] as const;
const PS_ENV_ARGS = ["eww", "-ax", "-o", "pid=,command="] as const;
const LSOF = "/usr/sbin/lsof";
const LSOF_ARGS = ["-a", "-d", "cwd", "-Fpn"] as const;
const VM_STAT = "/usr/bin/vm_stat";
const MEMORY_CACHE_MS = 1_000;

/** `pid ppid pgid [stat [lstart]]`; `lstart` keeps its inner spacing. */
const PS_ROW = /^\s*(\d+)\s+(\d+)\s+(\d+)(?:\s+(\S+)(?:\s+(\S.*?))?)?\s*$/;

/** One process per row; other lines and exited processes are ignored. */
function parsePs(text: string): OsProcess[] {
  const processes: OsProcess[] = [];
  for (const line of text.split("\n")) {
    const match = PS_ROW.exec(line);
    if (match === null) continue;
    const state = match[4];
    if (state?.startsWith("Z") || state?.startsWith("X")) continue;
    const pid = Number(match[1]);
    const pgid = Number(match[3]);
    if (pid <= 0 || pgid <= 0) continue;
    const startToken = match[5];
    processes.push({
      pid,
      ppid: Number(match[2]),
      pgid,
      ...(startToken === undefined ? {} : { startToken }),
    });
  }
  return processes;
}

/** `lsof -Fpn` records: `p<pid>` opens a process, `n<path>` names its cwd. */
function parseLsof(text: string): Map<number, string> {
  const cwds = new Map<number, string>();
  let pid: number | undefined;
  for (const line of text.split("\n")) {
    if (line.startsWith("p")) {
      const parsed = Number(line.slice(1));
      pid = Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
    } else if (line.startsWith("n") && pid !== undefined) {
      cwds.set(pid, line.slice(1));
    }
  }
  return cwds;
}

/** Working directories lsof could read; an unreadable set adds no cwds. */
function cwdTable(primitives: OsPrimitives): Map<number, string> {
  try {
    return parseLsof(primitives.exec(LSOF, LSOF_ARGS));
  } catch {
    return new Map();
  }
}

/**
 * Processes holding any of `paths` open, per `lsof -Fpn -- <paths>`:
 * `p<pid>` opens a process, `n<path>` names an open file. Only entries
 * naming a wanted path are kept; `undefined` when lsof cannot run.
 */
function darwinLockingProcesses(
  primitives: OsPrimitives,
  paths: readonly string[],
): LockingProcess[] | undefined {
  let text: string;
  try {
    text = primitives.exec(LSOF, ["-Fpn", "--", ...paths]);
  } catch {
    return undefined;
  }
  const wanted = new Set(paths);
  const seen = new Set<string>();
  const locking: LockingProcess[] = [];
  let pid: number | undefined;
  for (const line of text.split("\n")) {
    if (line.startsWith("p")) {
      const parsed = Number(line.slice(1));
      pid = Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
    } else if (line.startsWith("n") && pid !== undefined) {
      const filePath = line.slice(1);
      if (!wanted.has(filePath)) continue;
      const key = `${pid}\0${filePath}`;
      if (seen.has(key)) continue;
      seen.add(key);
      locking.push({ pid, lockedPath: filePath });
    }
  }
  return locking;
}

/**
 * Markers `ps eww` prints after each command line. A marker is a single
 * token, so the first `FACTORY_SEAM=` token on a pid's line is its own.
 */
function parsePsSeams(text: string): Map<number, string> {
  const seams = new Map<number, string>();
  const pattern = new RegExp(`(?:^|\\s)${SEAM_ENV}=(\\S+)`);
  for (const line of text.split("\n")) {
    const pid = Number(line.trim().split(/\s+/)[0]);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const match = pattern.exec(line);
    if (match?.[1] !== undefined) seams.set(pid, match[1]);
  }
  return seams;
}

/**
 * Available bytes from `vm_stat`: free, inactive and speculative pages
 * multiplied by the header's page size. `undefined` if any value is missing
 * or invalid.
 */
export function parseVmStatAvailableBytes(text: string): number | undefined {
  const sizeMatch = /page size of (\d[\d,]*) bytes/i.exec(text);
  const rawSize = sizeMatch?.[1];
  if (rawSize === undefined) return undefined;
  const pageSize = Number(rawSize.replace(/,/g, ""));
  if (!Number.isSafeInteger(pageSize) || pageSize <= 0) return undefined;
  const counts = new Map<string, number>();
  for (const line of text.split("\n")) {
    const match = /^Pages (free|inactive|speculative):\s*([\d,]+)\.?\s*$/.exec(
      line.trim(),
    );
    const kind = match?.[1];
    const rawCount = match?.[2];
    if (kind === undefined || rawCount === undefined) continue;
    const count = Number(rawCount.replace(/,/g, ""));
    if (Number.isSafeInteger(count) && count >= 0) counts.set(kind, count);
  }
  const free = counts.get("free");
  const inactive = counts.get("inactive");
  const speculative = counts.get("speculative");
  if (free === undefined || inactive === undefined || speculative === undefined)
    return undefined;
  const available = (free + inactive + speculative) * pageSize;
  return Number.isSafeInteger(available) ? available : undefined;
}

/** Markers `ps eww` could read; an unreadable set marks nothing. */
function seamTable(primitives: OsPrimitives): Map<number, string> {
  try {
    return parsePsSeams(primitives.exec(PS, PS_ENV_ARGS));
  } catch {
    return new Map();
  }
}

/** The process table, with cwds joined in when `lsof` reports them. */
function darwinProcessTable(primitives: OsPrimitives): OsProcess[] | undefined {
  let ps: string;
  try {
    ps = primitives.exec(PINNED_PS, [...PINNED_PS_ARGS, ...PS_ARGS]);
  } catch {
    return undefined;
  }
  const cwds = cwdTable(primitives);
  const seams = seamTable(primitives);
  return parsePs(ps).map((process) => {
    const cwd = cwds.get(process.pid);
    const seam = seams.get(process.pid);
    return {
      ...process,
      ...(cwd === undefined ? {} : { cwd }),
      ...(seam === undefined ? {} : { seam }),
    };
  });
}

/** The macOS driver over injected primitives. */
export function darwinOs(primitives: OsPrimitives): Os {
  const signal = signalApi(primitives);
  let bootProbed = false;
  let boot: string | undefined;
  let memoryCache: { at: number; bytes: number } | undefined;
  return {
    platform: "darwin",
    processes: () => darwinProcessTable(primitives),
    processCommand: (pid) => {
      try {
        const line = primitives
          .exec(PS, [...PS_COMMAND_ARGS, String(pid)])
          .trim();
        return line === "" ? undefined : { line };
      } catch {
        return undefined;
      }
    },
    lockingProcesses: (paths) => darwinLockingProcesses(primitives, paths),
    processLineage: (pid) => {
      try {
        const line = primitives.exec(PS, [...PS_LINEAGE_ARGS, String(pid)]);
        const match = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
        const [, ppid, command] = match ?? [];
        return ppid === undefined || command === undefined
          ? undefined
          : { ppid: Number(ppid), command };
      } catch {
        return undefined;
      }
    },
    processStartTime: (pid) => {
      try {
        const start = primitives
          .exec(PINNED_PS, [...PINNED_PS_ARGS, ...PS_START_ARGS, String(pid)])
          .trim();
        return start === "" ? undefined : start;
      } catch {
        return undefined;
      }
    },
    bootId: () => {
      if (bootProbed) return boot;
      bootProbed = true;
      try {
        const id = primitives
          .exec("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"])
          .trim();
        boot = id === "" ? undefined : id;
      } catch {
        boot = undefined;
      }
      return boot;
    },
    ...signal,
    // Signal probe first: only ESRCH proves absence; EPERM or a probe error
    // leaves the pid occupied. A zombie still answers signal 0 but reports a
    // Z stat. Empty or failed ps status proves nothing, so it falls back to
    // the shared signal rule — claims survive an unobservable holder.
    isProcessAlive: (pid) => {
      if (!Number.isInteger(pid) || pid <= 0) return false;
      try {
        primitives.signal(pid, 0);
      } catch (error) {
        if (errorCode(error) === "ESRCH") return false;
      }
      try {
        const stat = primitives.exec(PS, [...PS_STAT_ARGS, String(pid)]).trim();
        if (stat !== "") return !stat.startsWith("Z");
      } catch {
        // Unreadable process status proves nothing; the signal rule decides.
      }
      return signal.isProcessAlive(pid);
    },
    ...priorityApi(primitives),
    ...noJobApi(),
    ...posixSpawnApi(),
    nativeTempRoot: posixTempRoot,
    shellScratchProblems: () => [],
    ...packageBinaryApi(primitives, [""]),
    ...pathApi(),
    ...consoleApi(),
    ...sandboxApi(),
    // vm_stat is sampled at most once per second; the cached value covers
    // both successful reads and the freemem fallback.
    availableMemoryBytes: () => {
      const now = Date.now();
      if (memoryCache !== undefined && now - memoryCache.at < MEMORY_CACHE_MS) {
        return memoryCache.bytes;
      }
      let bytes: number | undefined;
      try {
        bytes = parseVmStatAvailableBytes(primitives.exec(VM_STAT, []));
      } catch {
        // Unreadable vm_stat output; fall back to Node's estimate.
      }
      const result = bytes ?? nodeOs.freemem();
      memoryCache = { at: now, bytes: result };
      return result;
    },
    // macOS has shipped bash at this path since 10.0; the default zsh is not
    // a drop-in for gate commands written for bash.
    shell: (command) => ({ executable: "/bin/bash", args: ["-c", command] }),
  };
}
