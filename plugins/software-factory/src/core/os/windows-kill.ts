/**
 * The Windows native tree kill: `TerminateProcess` over the ppid tree the
 * native process table reports, in-process through `bun:ffi` — no
 * `taskkill` spawn inside a timed sweep.
 */

import { dlopen, FFIType, ptr } from "bun:ffi";
import type { WindowsProcessReader, WindowsProcessRow } from "./types.js";
import type { WindowsKillSymbols } from "./windows-kill-types.js";

/** `PROCESS_TERMINATE`: the access right `TerminateProcess` requires. */
const PROCESS_TERMINATE = 0x0001;
/** `PROCESS_QUERY_LIMITED_INFORMATION`: enough to read creation time from the same handle. */
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
/** The exit code `TerminateProcess` reports for a killed process. */
const TERMINATE_EXIT_CODE = 1;

let nativeKillSymbols: WindowsKillSymbols | undefined;

/**
 * The kernel32 kill binding, opened on first use so a non-Windows test can
 * build the driver: opened on first kill, never at driver build.
 */
function openKillSymbols(): WindowsKillSymbols {
  const { symbols } = dlopen("kernel32.dll", {
    OpenProcess: {
      args: [FFIType.u32, FFIType.u32, FFIType.u32],
      returns: FFIType.ptr,
    },
    GetProcessTimes: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
    TerminateProcess: {
      args: [FFIType.ptr, FFIType.u32],
      returns: FFIType.u32,
    },
    CloseHandle: {
      args: [FFIType.ptr],
      returns: FFIType.u32,
    },
  });
  return {
    terminateProcess: (pid, createTicks) => {
      const handle = symbols.OpenProcess(
        PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION,
        0,
        pid,
      );
      if (!handle) return false;
      try {
        if (createTicks !== 0n) {
          const creation = new BigUint64Array(1);
          const exit = new BigUint64Array(1);
          const kernel = new BigUint64Array(1);
          const user = new BigUint64Array(1);
          if (
            symbols.GetProcessTimes(
              handle,
              ptr(creation),
              ptr(exit),
              ptr(kernel),
              ptr(user),
            ) === 0
          ) {
            return false;
          }
          if (creation[0] !== createTicks) return false;
        }
        return symbols.TerminateProcess(handle, TERMINATE_EXIT_CODE) !== 0;
      } finally {
        symbols.CloseHandle(handle);
      }
    },
  };
}

/** The native kill binding, opened once on first kill. */
function nativeKill(): WindowsKillSymbols {
  nativeKillSymbols ??= openKillSymbols();
  return nativeKillSymbols;
}

/**
 * Whether a row's ppid really names its parent. Windows never rewrites
 * InheritedFromUniqueProcessId and pids are reused, so a row created before
 * its supposed parent is an unrelated orphan inheriting a recycled ppid. Zero
 * ticks on either side is unknown, so such rows stay admitted; ticks are
 * floored to milliseconds (10_000 per ms), the seam-tree `startedAt`
 * granularity. An exited root cannot vouch for the rows naming its pid, system
 * orphans included, so only rows at least `orphanFloor` old count there.
 */
function isChildRow(
  row: WindowsProcessRow,
  parent: WindowsProcessRow | undefined,
  root: number,
  orphanFloor: bigint | undefined,
): boolean {
  if (parent === undefined) {
    if (row.ppid !== root) return true;
    return orphanFloor !== undefined && row.createTicks >= orphanFloor;
  }
  if (row.createTicks === 0n || parent.createTicks === 0n) return true;
  return row.createTicks / 10_000n >= parent.createTicks / 10_000n;
}

/** The ppid tree under `root`: root first, then breadth-first children, cycle-guarded. */
function treePids(root: number, rows: WindowsProcessRow[]): number[] {
  const byPid = new Map<number, WindowsProcessRow>();
  for (const row of rows) {
    byPid.set(row.pid, row);
  }
  // Whatever we started is no older than this process.
  const orphanFloor = byPid.has(root)
    ? undefined
    : byPid.get(process.pid)?.createTicks;
  const children = new Map<number, number[]>();
  for (const row of rows) {
    if (!isChildRow(row, byPid.get(row.ppid), root, orphanFloor)) continue;
    const siblings = children.get(row.ppid);
    if (siblings) siblings.push(row.pid);
    else children.set(row.ppid, [row.pid]);
  }
  const order: number[] = [];
  const seen = new Set<number>([root]);
  const queue: number[] = [root];
  while (queue.length > 0) {
    const pid = queue.shift() ?? root;
    order.push(pid);
    for (const child of children.get(pid) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      queue.push(child);
    }
  }
  return order;
}

/**
 * Forcefully terminates `root` and its ppid-tree descendants from one
 * native table read. A failed table read still terminates the root alone.
 */
export function killProcessTree(
  root: number,
  readTable: WindowsProcessReader,
  killSymbols?: WindowsKillSymbols,
): void {
  const kill = killSymbols ?? nativeKill();
  let rows: WindowsProcessRow[] = [];
  try {
    rows = readTable();
  } catch {
    rows = [];
  }
  const createTicksByPid = new Map<number, bigint>();
  for (const row of rows) {
    createTicksByPid.set(row.pid, row.createTicks);
  }
  for (const pid of treePids(root, rows)) {
    kill.terminateProcess(pid, createTicksByPid.get(pid) ?? 0n);
  }
}
