/**
 * Process working-directory reading through the process environment block
 * (PEB): identification for error reporting only, never kill authorization.
 */

import { dlopen, FFIType, ptr } from "bun:ffi";

/** `PROCESS_QUERY_INFORMATION | PROCESS_VM_READ`, needed to read a PEB. */
const PROCESS_QUERY_AND_VM_READ = 0x0400 | 0x0010;
/** `ProcessBasicInformation` for `NtQueryInformationProcess`. */
const PROCESS_BASIC_INFORMATION = 0;
/** Offset of the PEB pointer within `PROCESS_BASIC_INFORMATION`. */
const PEB_OFFSET = 8;
/** Offset of the `ProcessParameters` pointer within the PEB (x64). */
const PROCESS_PARAMETERS_OFFSET = 0x20;
/** Offset of the `CURDIR` within `RTL_USER_PROCESS_PARAMETERS` (x64). */
const CURDIR_OFFSET = 0x38;
/** Offset of the buffer pointer within a `UNICODE_STRING`. */
const UNICODE_STRING_BUFFER_OFFSET = 8;

type OpenProcessFn = (
  access: number,
  inheritHandle: number,
  pid: number,
) => bigint;
type CloseHandleFn = (handle: bigint) => number;
type ReadProcessMemoryFn = (
  handle: bigint,
  address: bigint,
  buffer: unknown,
  size: bigint,
  bytesRead: unknown,
) => number;
type NtQueryInformationProcessFn = (
  handle: bigint,
  infoClass: number,
  info: unknown,
  infoLength: number,
  returnLength: unknown,
) => number;

interface CwdSymbols {
  readonly openProcess: OpenProcessFn;
  readonly closeHandle: CloseHandleFn;
  readonly readProcessMemory: ReadProcessMemoryFn;
  readonly ntQueryInformationProcess: NtQueryInformationProcessFn;
}

let cachedCwdSymbols: CwdSymbols | undefined;

/**
 * The kernel32/ntdll binding for reading a process working directory, opened
 * on first use.
 */
export function openCwdSymbols(): CwdSymbols | undefined {
  if (cachedCwdSymbols !== undefined) return cachedCwdSymbols;
  try {
    const kernel32 = dlopen("kernel32.dll", {
      OpenProcess: {
        args: [FFIType.u32, FFIType.u32, FFIType.u32],
        returns: FFIType.u64,
      },
      CloseHandle: { args: [FFIType.u64], returns: FFIType.u32 },
      ReadProcessMemory: {
        args: [FFIType.u64, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr],
        returns: FFIType.u32,
      },
    }).symbols as unknown as Record<string, unknown>;
    const ntdll = dlopen("ntdll.dll", {
      NtQueryInformationProcess: {
        args: [FFIType.u64, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr],
        returns: FFIType.u32,
      },
    }).symbols as unknown as Record<string, unknown>;
    cachedCwdSymbols = {
      openProcess: kernel32.OpenProcess as OpenProcessFn,
      closeHandle: kernel32.CloseHandle as CloseHandleFn,
      readProcessMemory: kernel32.ReadProcessMemory as ReadProcessMemoryFn,
      ntQueryInformationProcess:
        ntdll.NtQueryInformationProcess as NtQueryInformationProcessFn,
    };
    return cachedCwdSymbols;
  } catch {
    return undefined;
  }
}

/** Reads `size` bytes from `address` in the process behind `handle`; undefined on failure. */
function readProcessMemoryBytes(
  symbols: CwdSymbols,
  handle: bigint,
  address: bigint,
  size: number,
): Uint8Array | undefined {
  const buffer = new Uint8Array(size);
  const bytesRead = new Uint8Array(8);
  const ok = symbols.readProcessMemory(
    handle,
    address,
    ptr(buffer),
    BigInt(size),
    ptr(bytesRead),
  );
  if (ok === 0) return undefined;
  const readView = new DataView(
    bytesRead.buffer,
    bytesRead.byteOffset,
    bytesRead.byteLength,
  );
  const read = readView.getBigUint64(0, true);
  if (read !== BigInt(size)) return undefined;
  return buffer;
}

/** Reads the little-endian pointer at the start of an 8-byte remote buffer. */
function remotePointer(bytes: Uint8Array): bigint {
  return new DataView(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength,
  ).getBigUint64(0, true);
}

/**
 * The current working directory of `pid`, read from its process environment
 * block (PEB), or undefined on any failure. This identifies the holder of a
 * directory lock, which Restart Manager cannot register.
 */
export function windowsCwdOf(pid: number): string | undefined {
  try {
    const symbols = openCwdSymbols();
    if (symbols === undefined) return undefined;
    const handle = symbols.openProcess(PROCESS_QUERY_AND_VM_READ, 0, pid);
    if (handle === 0n) return undefined;
    try {
      const basic = new Uint8Array(48);
      const status = symbols.ntQueryInformationProcess(
        handle,
        PROCESS_BASIC_INFORMATION,
        ptr(basic),
        basic.length,
        null,
      );
      if (status !== 0) return undefined;
      const basicView = new DataView(
        basic.buffer,
        basic.byteOffset,
        basic.byteLength,
      );
      const peb = basicView.getBigUint64(PEB_OFFSET, true);
      if (peb === 0n) return undefined;

      const parametersBytes = readProcessMemoryBytes(
        symbols,
        handle,
        peb + BigInt(PROCESS_PARAMETERS_OFFSET),
        8,
      );
      if (parametersBytes === undefined) return undefined;
      const processParameters = remotePointer(parametersBytes);
      if (processParameters === 0n) return undefined;

      // `CURDIR.DosPath` is a UNICODE_STRING: length (u16) at +0x00, buffer at +8.
      const dosPathBytes = readProcessMemoryBytes(
        symbols,
        handle,
        processParameters + BigInt(CURDIR_OFFSET),
        UNICODE_STRING_BUFFER_OFFSET + 8,
      );
      if (dosPathBytes === undefined) return undefined;
      const dosPathView = new DataView(
        dosPathBytes.buffer,
        dosPathBytes.byteOffset,
        dosPathBytes.byteLength,
      );
      const byteLength = dosPathView.getUint16(0, true);
      const dosPath = dosPathView.getBigUint64(
        UNICODE_STRING_BUFFER_OFFSET,
        true,
      );
      if (byteLength === 0 || dosPath === 0n) return undefined;

      const pathBytes = readProcessMemoryBytes(
        symbols,
        handle,
        dosPath,
        byteLength,
      );
      if (pathBytes === undefined) return undefined;
      const pathView = new DataView(
        pathBytes.buffer,
        pathBytes.byteOffset,
        pathBytes.byteLength,
      );
      let cwd = "";
      for (let i = 0; i + 1 < pathBytes.length; i += 2) {
        const code = pathView.getUint16(i, true);
        if (code === 0) break;
        cwd += String.fromCharCode(code);
      }
      return cwd === "" ? undefined : cwd;
    } finally {
      symbols.closeHandle(handle);
    }
  } catch {
    return undefined;
  }
}
