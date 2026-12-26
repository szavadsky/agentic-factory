/**
 * The Windows job surface: one job per seam owns every process enrolled in
 * it, including descendants of members that exit at once. Children inherit
 * the job (no breakaway is allowed), so membership is captured at the launch
 * boundary instead of by watching the process table.
 */

import { dlopen, FFIType } from "bun:ffi";
import type { JobContainment, Os } from "./types.js";
import type { WindowsJobSymbols } from "./windows-job-types.js";

/** `JobObjectExtendedLimitInformation`. */
const EXTENDED_LIMIT_INFORMATION = 9;
/** `JobObjectBasicProcessIdList`. */
const BASIC_PROCESS_ID_LIST = 3;
/** `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`. */
const KILL_ON_JOB_CLOSE = 0x0000_2000;
/** `LimitFlags` (in `JOBOBJECT_BASIC_LIMIT_INFORMATION`) offset within the extended limit info. */
const LIMIT_FLAGS_OFFSET = 16;
/** `sizeof(JOB_OBJECT_EXTENDED_LIMIT_INFORMATION)` on x64. */
const EXTENDED_LIMIT_BYTES = 144;
/** Initial pids per membership query; the buffer grows to hold every member. */
const LIST_PID_SLOTS = 16;
/** `ERROR_MORE_DATA`: the membership buffer was too small for the list. */
const ERROR_MORE_DATA = 234;

let nativeSymbols: WindowsJobSymbols | undefined;

/** kernel32's job calls, bound once on first use. */
function openJobSymbols(): WindowsJobSymbols {
  const library = dlopen("kernel32.dll", {
    CreateJobObjectW: {
      args: [FFIType.ptr, FFIType.ptr],
      returns: FFIType.ptr,
    },
    SetInformationJobObject: {
      args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32],
      returns: FFIType.i32,
    },
    AssignProcessToJobObject: {
      args: [FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
    CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
    QueryInformationJobObject: {
      args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32, FFIType.ptr],
      returns: FFIType.i32,
    },
    TerminateJobObject: {
      args: [FFIType.ptr, FFIType.u32],
      returns: FFIType.i32,
    },
    GetLastError: { args: [], returns: FFIType.u32 },
  }).symbols;
  const symbols = library as unknown as {
    CreateJobObjectW: (a: null, b: null) => number;
    SetInformationJobObject: (
      job: number,
      infoClass: number,
      buffer: ArrayBuffer,
      length: number,
    ) => number;
    AssignProcessToJobObject: (job: number, process: number) => number;
    CloseHandle: (handle: number) => number;
    QueryInformationJobObject: (
      job: number,
      infoClass: number,
      buffer: ArrayBuffer,
      length: number,
      returned: Uint32Array | null,
    ) => number;
    TerminateJobObject: (job: number, exitCode: number) => number;
    GetLastError: () => number;
  };
  return {
    createJobObject: () => symbols.CreateJobObjectW(null, null),
    setKillOnJobClose: (job, enabled) => {
      const buffer = new ArrayBuffer(EXTENDED_LIMIT_BYTES);
      new DataView(buffer).setUint32(
        LIMIT_FLAGS_OFFSET,
        enabled ? KILL_ON_JOB_CLOSE : 0,
        true,
      );
      return (
        symbols.SetInformationJobObject(
          job,
          EXTENDED_LIMIT_INFORMATION,
          buffer,
          EXTENDED_LIMIT_BYTES,
        ) !== 0
      );
    },
    assignHandle: (job, process) =>
      symbols.AssignProcessToJobObject(job, process) !== 0,
    assignedPids: (job) => {
      let slots = LIST_PID_SLOTS;
      for (;;) {
        const buffer = new ArrayBuffer(8 + slots * 8);
        const view = new DataView(buffer);
        const returned = new Uint32Array(1);
        const ok = symbols.QueryInformationJobObject(
          job,
          BASIC_PROCESS_ID_LIST,
          buffer,
          buffer.byteLength,
          returned,
        );
        if (ok === 0) {
          if (symbols.GetLastError() !== ERROR_MORE_DATA) return undefined;
          const neededBytes = returned[0] ?? 0;
          const neededSlots = Math.ceil(Math.max(0, neededBytes - 8) / 8);
          slots = Math.max(slots * 2, neededSlots);
          continue;
        }
        const assigned = view.getUint32(0, true);
        const listed = view.getUint32(4, true);
        if (listed < assigned && slots < assigned) {
          slots = assigned;
          continue;
        }
        const count = Math.min(listed, slots);
        const pids: number[] = [];
        for (let index = 0; index < count; index += 1) {
          pids.push(Number(view.getBigUint64(8 + index * 8, true)));
        }
        return pids;
      }
    },
    terminateJobObject: (job) => symbols.TerminateJobObject(job, 1) !== 0,
    closeHandle: (job) => {
      symbols.CloseHandle(job);
    },
    lastError: () => symbols.GetLastError(),
  };
}

/** The native job surface, opened once; an injected surface never opens it. */
function nativeJobSymbols(): WindowsJobSymbols {
  nativeSymbols ??= openJobSymbols();
  return nativeSymbols;
}

/**
 * One job's containment over its handle. Creation limits the job to
 * kill-on-job-close; enrollment of a suspended process throws naming the
 * Win32 error, and a failed creation throws before any handle can leak.
 */
function jobContainment(symbols: WindowsJobSymbols): JobContainment {
  const job = symbols.createJobObject();
  if (job === 0) {
    throw new Error(
      `could not create a Windows job object (error ${symbols.lastError()})`,
    );
  }
  let closed = false;
  try {
    if (!symbols.setKillOnJobClose(job, true)) {
      throw new Error(
        `could not limit a Windows job object (error ${symbols.lastError()})`,
      );
    }
  } catch (error) {
    symbols.closeHandle(job);
    throw error;
  }
  const requireOpen = (): number => {
    if (closed) throw new Error("the Windows job object is closed");
    return job;
  };
  return {
    enrollProcess: (processHandle) => {
      if (!symbols.assignHandle(requireOpen(), processHandle as number)) {
        throw new Error(
          `could not enroll the suspended process in its Windows job (error ${symbols.lastError()})`,
        );
      }
    },
    activeProcesses: () => symbols.assignedPids(requireOpen()),
    terminate: () => {
      if (!symbols.terminateJobObject(requireOpen())) {
        throw new Error(
          `could not terminate the Windows job (error ${symbols.lastError()})`,
        );
      }
    },
    release: () => {
      if (closed) return;
      if (!symbols.setKillOnJobClose(requireOpen(), false)) {
        throw new Error(
          `could not release the Windows job without terminating its members (error ${symbols.lastError()})`,
        );
      }
      closed = true;
      symbols.closeHandle(job);
    },
    close: () => {
      if (closed) return;
      closed = true;
      symbols.closeHandle(job);
    },
  };
}

/** The driver's job containment over injected kernel32 symbols. */
export function windowsJobApi(
  symbols?: WindowsJobSymbols,
): Pick<Os, "createJobContainment"> {
  return {
    createJobContainment: () => jobContainment(symbols ?? nativeJobSymbols()),
  };
}
