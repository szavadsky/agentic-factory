/**
 * The Windows native tree kill: `TerminateProcess` over the ppid tree the
 * native process table reports, in-process through `bun:ffi` — no
 * `taskkill` spawn inside a timed sweep.
 */

import { dlopen, FFIType } from "bun:ffi";
import type { WindowsProcessReader, WindowsProcessRow } from "./types.js";
import type { WindowsKillSymbols } from "./windows-kill-types.js";

/** `PROCESS_TERMINATE`: the access right `TerminateProcess` requires. */
const PROCESS_TERMINATE = 0x0001;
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
    terminateProcess: (pid) => {
      const handle = symbols.OpenProcess(PROCESS_TERMINATE, 0, pid);
      if (!handle) return false;
      try {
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

/** The ppid tree under `root`: root first, then breadth-first children, cycle-guarded. */
function treePids(root: number, rows: WindowsProcessRow[]): number[] {
  const children = new Map<number, number[]>();
  for (const row of rows) {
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
  for (const pid of treePids(root, rows)) {
    kill.terminateProcess(pid);
  }
}
