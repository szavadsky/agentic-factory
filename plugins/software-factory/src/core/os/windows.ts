/**
 * The Windows driver: the process table is one
 * `NtQuerySystemInformation(SystemProcessInformation)` call through `bun:ffi`;
 * group kill is a native tree kill (`TerminateProcess` over the ppid tree
 * from the native table, no spawn), and the shell is Git for Windows' real
 * `usr/bin/sh.exe`, resolved from PATH, because the `bin/sh.exe` launcher's
 * pid is not the shell running the command.
 *
 * Windows exposes neither a process's cwd nor its environment to other
 * processes, so `processes()` carries no `cwd`/`seam`: marker-based reaping
 * (strays, launch takeover) finds nothing, and seam ends rely on the ppid
 * tree walk plus native tree kill. Each process is its own group (`pgid` is the
 * pid); `isGroupAlive` reads the leader, and `killGroup` takes the tree.
 */

import { dlopen, FFIType } from "bun:ffi";
import fs from "node:fs";
import nodeOs from "node:os";
import path from "node:path";
import { logger } from "../logger.js";
import { scriptPath } from "../package-root.js";
import { stampScratchOwner } from "../scratch-owner.js";
import { normalizedDirs, pathApi, priorityApi, signalApi } from "./shared.js";
import type {
  LockingProcess,
  Os,
  OsPrimitives,
  OsProcess,
  ResolvedWindowsShell,
  WindowsProcessReader,
  WindowsProcessRow,
} from "./types.js";
import { windowsJobApi } from "./windows-job.js";
import type { WindowsJobSymbols } from "./windows-job-types.js";
import { killProcessTree } from "./windows-kill.js";
import type { WindowsKillSymbols } from "./windows-kill-types.js";
import { windowsSpawnApi } from "./windows-create-process.js";
import { windowsShellScratchApi } from "./windows-scratch.js";
import { windowsLockingProcessesComposite } from "./windows-lock.js";

/** The hidden-console wrapper script, run by the factory's own Bun. */
const CONSOLE_WRAPPER = scriptPath(
  "src/core/os/console-wrapper.ts",
  "bin/console-wrapper.js",
);

/** `SystemProcessInformation`: one entry per live process. */
const SYSTEM_PROCESS_INFORMATION = 5;
/** `SystemTimeOfDayInformation`: its first field is the kernel's per-boot FILETIME. */
const SYSTEM_TIME_OF_DAY_INFORMATION = 3;
/** Six 8-byte fields; the BootTime field at offset 0 is the only one read. */
const TIME_OF_DAY_BYTES = 48;
/** `STATUS_INFO_LENGTH_MISMATCH` (0xC0000004); the call then returns the needed length. */
const STATUS_INFO_LENGTH_MISMATCH = -1073741820;
/** ~450 processes fill ~800 KiB; a short buffer grows by the length the call reports. */
const INITIAL_TABLE_BYTES = 1 << 20;
const TABLE_HEADROOM_BYTES = 64 * 1024;
/** x64 `SYSTEM_PROCESS_INFORMATION` offsets from the entry start. */
const ENTRY_CREATE_TIME = 32;
const ENTRY_PID = 80;
const ENTRY_PPID = 88;
/** Windows FILETIME ticks (100 ns since 1601-01-01 UTC) of the Unix epoch. */
const FILETIME_UNIX_EPOCH = 116_444_736_000_000_000n;
const TICKS_PER_MS = 10_000n;
const TICKS_PER_SECOND = 10_000_000n;
/** CIM keeps microseconds: floor the raw tick before formatting so tokens match. */
const CIM_TICKS_PER_US = 10n;
/** SYSTEMTIME: year, month, day-of-week, day, hour, minute, second, ms. */
const SYSTEMTIME_FIELDS = 8;
/** The ntdll call shape; tests inject a fake without bun:ffi's symbol marker. */
type NtQuery = (
  infoClass: number,
  buffer: Uint8Array,
  length: number,
  needed: Uint32Array,
) => number;
let ntQuery: NtQuery | undefined;
let toLocalTime: ReturnType<typeof openKernel32> | undefined;

/** The ntdll binding, opened on first use so a non-Windows test can build the driver. */
function openNtdll() {
  return dlopen("ntdll.dll", {
    NtQuerySystemInformation: {
      args: [FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr],
      returns: FFIType.i32,
    },
  }).symbols.NtQuerySystemInformation;
}

/** kernel32's timezone conversion, opened on first use for the same reason. */
function openKernel32() {
  return dlopen("kernel32.dll", {
    SystemTimeToTzSpecificLocalTime: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
  }).symbols.SystemTimeToTzSpecificLocalTime;
}

/** The NTSTATUS in the driver's error text, unsigned and zero-padded. */
function ntstatusText(status: number): string {
  return `0x${(status >>> 0).toString(16).toUpperCase().padStart(8, "0")}`;
}

/** One SYSTEMTIME's civil time as epoch ms, by UTC arithmetic on its fields. */
function systemTimeToEpochMs(fields: Uint16Array): number {
  return Date.UTC(
    fields[0] ?? 0,
    (fields[1] ?? 1) - 1,
    fields[3] ?? 1,
    fields[4] ?? 0,
    fields[5] ?? 0,
    fields[6] ?? 0,
  );
}

/**
 * The host's offset from UTC at `epochMs`, in minutes east of UTC, computed by
 * Windows with its own DST rules. The JS zone is not usable: `bun test` runs
 * under UTC while CIM's token is local, and an inherited `TZ` would split them
 * the same way.
 */
function windowsOffsetMinutes(epochMs: number): number {
  const utc = new Date(epochMs);
  const universal = new Uint16Array(SYSTEMTIME_FIELDS);
  universal[0] = utc.getUTCFullYear();
  universal[1] = utc.getUTCMonth() + 1;
  universal[2] = utc.getUTCDay();
  universal[3] = utc.getUTCDate();
  universal[4] = utc.getUTCHours();
  universal[5] = utc.getUTCMinutes();
  universal[6] = utc.getUTCSeconds();
  universal[7] = utc.getUTCMilliseconds();
  const local = new Uint16Array(SYSTEMTIME_FIELDS);
  toLocalTime ??= openKernel32();
  if (toLocalTime(null, universal, local) === 0) {
    throw new Error(
      `SystemTimeToTzSpecificLocalTime failed for ${utc.toISOString()}`,
    );
  }
  return Math.round(
    (systemTimeToEpochMs(local) - systemTimeToEpochMs(universal)) / 60_000,
  );
}

/** Entries chain by `NextEntryOffset`; x64 fixes where the three fields sit. */
function parseProcessTable(buffer: Uint8Array): WindowsProcessRow[] {
  const view = new DataView(
    buffer.buffer,
    buffer.byteOffset,
    buffer.byteLength,
  );
  const rows: WindowsProcessRow[] = [];
  let offset = 0;
  while (offset + ENTRY_PPID + 8 <= buffer.byteLength) {
    rows.push({
      pid: Number(view.getBigUint64(offset + ENTRY_PID, true)),
      ppid: Number(view.getBigUint64(offset + ENTRY_PPID, true)),
      createTicks: view.getBigUint64(offset + ENTRY_CREATE_TIME, true),
    });
    const next = view.getUint32(offset, true);
    if (next === 0) break;
    offset += next;
  }
  return rows;
}

/**
 * The ntdll binding, opened once; an injected query never opens it.
 */
function nativeQuery(): NtQuery {
  ntQuery ??= openNtdll();
  return ntQuery;
}

/**
 * One `SystemProcessInformation` read. A failed call throws naming the
 * NTSTATUS; there is no CIM fallback, which would hide the latency the table
 * exists to remove.
 */
export function readProcessTable(
  query: NtQuery = nativeQuery(),
): WindowsProcessRow[] {
  let bytes = INITIAL_TABLE_BYTES;
  for (;;) {
    const buffer = new Uint8Array(bytes);
    const needed = new Uint32Array(1);
    const status = query(SYSTEM_PROCESS_INFORMATION, buffer, bytes, needed);
    if (status === STATUS_INFO_LENGTH_MISMATCH) {
      bytes = Math.max((needed[0] ?? 0) + TABLE_HEADROOM_BYTES, bytes * 2);
      continue;
    }
    if (status !== 0) {
      throw new Error(
        `NtQuerySystemInformation(SystemProcessInformation) failed with NTSTATUS ${ntstatusText(status)}`,
      );
    }
    return parseProcessTable(buffer);
  }
}

/** The kernel's per-boot FILETIME (100 ns ticks), read without a spawn. */
function nativeBootFiletime100ns(): bigint {
  const buffer = new Uint8Array(TIME_OF_DAY_BYTES);
  const needed = new Uint32Array(1);
  const status = nativeQuery()(
    SYSTEM_TIME_OF_DAY_INFORMATION,
    buffer,
    TIME_OF_DAY_BYTES,
    needed,
  );
  if (status !== 0) {
    throw new Error(
      `NtQuerySystemInformation(SystemTimeOfDayInformation) failed with NTSTATUS ${ntstatusText(status)}`,
    );
  }
  return new DataView(buffer.buffer).getBigUint64(0, true);
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/**
 * The CIM `CreationDate.ToString('o')` token for `ticks`: local wall clock at
 * the creation instant, seven fractional digits, `offsetMinutes` east of UTC.
 * CIM stores microseconds, so the raw 100 ns tick is floored first.
 */
export function cimStartToken(ticks: bigint, offsetMinutes: number): string {
  const floored = ticks - (ticks % CIM_TICKS_PER_US);
  const epochMs = Number((floored - FILETIME_UNIX_EPOCH) / TICKS_PER_MS);
  const wall = new Date(epochMs + offsetMinutes * 60_000);
  const fraction = String(floored % TICKS_PER_SECOND).padStart(7, "0");
  const abs = Math.abs(offsetMinutes);
  const sign = offsetMinutes < 0 ? "-" : "+";
  return (
    `${wall.getUTCFullYear()}-${pad2(wall.getUTCMonth() + 1)}-${pad2(wall.getUTCDate())}` +
    `T${pad2(wall.getUTCHours())}:${pad2(wall.getUTCMinutes())}:${pad2(wall.getUTCSeconds())}` +
    `.${fraction}${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`
  );
}

/**
 * The boot token: the kernel stores one boot time per boot, so separate
 * processes agree exactly, unlike now-minus-tick whose clocks quantize apart.
 */
export function bootIdToken(bootFiletime100ns: bigint): string {
  return new Date(
    Number((bootFiletime100ns - FILETIME_UNIX_EPOCH) / TICKS_PER_MS),
  ).toISOString();
}

/** The creation instant in epoch ms; 0 ticks means the source did not report one. */
function epochMsOf(ticks: bigint): number | undefined {
  return ticks === 0n
    ? undefined
    : Number((ticks - FILETIME_UNIX_EPOCH) / TICKS_PER_MS);
}

/** The token for one row, or absent when the source reports no creation time. */
function startToken(
  row: WindowsProcessRow,
  offsetMinutesAt: (epochMs: number) => number,
): string | undefined {
  const epochMs = epochMsOf(row.createTicks);
  if (epochMs === undefined) return undefined;
  return cimStartToken(row.createTicks, offsetMinutesAt(epochMs));
}

/** Liveness and tree kill. The leader stands for the group; native forceful termination (`TerminateProcess` over the ppid tree from the native table, no spawn) for every signal. */
function windowsSignalApi(
  primitives: OsPrimitives,
  readTable: WindowsProcessReader,
  killSymbols?: WindowsKillSymbols,
): Pick<Os, "isProcessAlive" | "isGroupAlive" | "killGroup"> {
  const { isProcessAlive } = signalApi(primitives);
  return {
    isProcessAlive,
    isGroupAlive: (pgid) => (pgid <= 0 ? false : isProcessAlive(pgid)),
    killGroup: (pgid, _signal) => {
      if (pgid <= 0) return;
      try {
        killProcessTree(pgid, readTable, killSymbols);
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

/**
 * The real `usr/bin/sh.exe` behind a `sh.exe` found on PATH: the `bin/sh.exe`
 * launcher's pid is not the shell that runs the command, so gate commands
 * must spawn the real shell (directly, when PATH already holds `usr/bin`).
 * `pathAdditions` puts the install's arch bin (if present) and `usr/bin`
 * first, so tools the shell launches resolve to Git's own.
 */
export function resolveWindowsShell(
  pathValue: string | undefined,
  exists: (candidate: string) => boolean,
): ResolvedWindowsShell | undefined {
  if (pathValue === undefined) return undefined;
  const win = path.win32;
  for (const rawEntry of pathValue.split(";")) {
    const entry = rawEntry.trim().replace(/^"|"$/g, "").trim();
    if (entry === "") continue;
    if (!exists(win.join(entry, "sh.exe"))) continue;
    const segments = entry.split(/[\\/]+/).filter((part) => part !== "");
    const last = (segments.at(-1) ?? "").toLowerCase();
    const secondLast = (segments.at(-2) ?? "").toLowerCase();
    let root: string | undefined;
    if (last === "bin" && secondLast === "usr") {
      root = win.dirname(win.dirname(entry));
    } else if (last === "bin") {
      root = win.dirname(entry);
    }
    if (root === undefined) continue;
    const executable = win.join(root, "usr", "bin", "sh.exe");
    if (!exists(executable)) continue;
    const usrBin = win.join(root, "usr", "bin");
    const archBin = [
      win.join(root, "ucrt64", "bin"),
      win.join(root, "mingw64", "bin"),
    ].find((candidate) => exists(candidate));
    return {
      executable,
      pathAdditions: archBin === undefined ? [usrBin] : [archBin, usrBin],
    };
  }
  return undefined;
}
/** The Windows driver over injected primitives and process-table reader. */
export function windowsOs(
  primitives: OsPrimitives,
  readTable: WindowsProcessReader = readProcessTable,
  offsetMinutesAt: (epochMs: number) => number = windowsOffsetMinutes,
  jobSymbols?: WindowsJobSymbols,
  readBootFiletime100ns: () => bigint = nativeBootFiletime100ns,
  killSymbols?: WindowsKillSymbols,
): Os {
  let boot: string | undefined;
  let bootRead = false;
  let shellBaseCache: ResolvedWindowsShell | undefined;
  let shellBaseRead = false;
  const shellBase = (): ResolvedWindowsShell | undefined => {
    if (!shellBaseRead) {
      shellBaseRead = true;
      shellBaseCache = resolveWindowsShell(process.env.PATH, fs.existsSync);
    }
    return shellBaseCache;
  };
  let tableFailureLogged = false;
  let startFailureLogged = false;
  const reportTableFailure = (err: unknown): void => {
    if (tableFailureLogged) return;
    tableFailureLogged = true;
    logger.warn(
      `could not read the Windows process table: ${err instanceof Error ? err.message : String(err)}`,
    );
  };
  const reportStartFailure = (err: unknown): void => {
    if (startFailureLogged) return;
    startFailureLogged = true;
    logger.warn(
      `could not read Windows process start times: ${err instanceof Error ? err.message : String(err)}`,
    );
  };
  const table = (): WindowsProcessRow[] | undefined => {
    try {
      return readTable();
    } catch (err) {
      reportTableFailure(err);
      return undefined;
    }
  };
  return {
    platform: "windows",
    processes: () => {
      const rows = table();
      return rows?.map((row) => {
        const process: OsProcess = {
          pid: row.pid,
          ppid: row.ppid,
          pgid: row.pid,
        };
        const startedAt = epochMsOf(row.createTicks);
        if (startedAt !== undefined) process.startedAt = startedAt;
        return process;
      });
    },
    lockingProcesses: (paths) =>
      windowsLockingProcessesComposite(
        paths,
        table()?.map((row) => row.pid),
      ),
    processStartTime: (pid) => {
      if (pid <= 0) return undefined;
      const row = table()?.find((entry) => entry.pid === pid);
      if (row === undefined) return undefined;
      try {
        return startToken(row, offsetMinutesAt);
      } catch (err) {
        reportStartFailure(err);
        return undefined;
      }
    },
    bootId: () => {
      if (bootRead) return boot;
      bootRead = true;
      try {
        boot = bootIdToken(readBootFiletime100ns());
      } catch {
        boot = undefined;
      }
      return boot;
    },
    ...windowsSignalApi(primitives, readTable, killSymbols),
    ...priorityApi(primitives),
    ...windowsShellScratchApi(primitives),
    ...pathApi(),
    ...windowsSandboxApi(),
    ...windowsJobApi(jobSymbols),
    ...windowsSpawnApi(),
    // The wrapper starts the harness on a hidden console and reports the
    // harness pid, spawn/exit times or start error once.
    consoleSpec: (executable, args) => {
      const dir = fs.mkdtempSync(
        path.join(nodeOs.tmpdir(), "factory-console-"),
      );
      stampScratchOwner(dir);
      const reportPath = path.join(dir, "report.json");
      return {
        executable: process.execPath,
        args: [CONSOLE_WRAPPER, reportPath, executable, ...args],
        reportPath,
      };
    },
    // Gate commands are POSIX sh, run by Git for Windows' real usr/bin/sh.exe
    // (the bin/sh.exe launcher's pid is not the shell running the command).
    shell: (command) => {
      const resolved = shellBase();
      if (resolved === undefined) {
        return { executable: "sh", args: ["-c", command] };
      }
      return {
        executable: resolved.executable,
        args: ["-c", command],
        env: {
          PATH: [...resolved.pathAdditions, process.env.PATH]
            .filter(Boolean)
            .join(";"),
        },
      };
    },
  };
}
