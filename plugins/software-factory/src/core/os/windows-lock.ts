/**
 * Locking-process identification through Restart Manager (`rstrtmgr.dll`):
 * registering a locked file names the processes holding it. Identification
 * is for error reporting only; it never authorizes signalling a holder.
 * Directory paths are not registrable resources, so callers probe files.
 * For directory locks Restart Manager cannot register, a holder is instead
 * identified through its process environment block (PEB), via
 * `windowsCwdOf`: a directory holder is matched when its working directory
 * is that directory or inside it.
 */

import { dlopen, FFIType, ptr } from "bun:ffi";
import * as fs from "node:fs";
import { logger } from "../logger.js";
import type { LockingProcess } from "./types.js";
import { openCwdSymbols, windowsCwdOf } from "./windows-cwd.js";

/** Size of one `RM_PROCESS_INFO`: unique process (12) plus two wide names and four scalar fields. */
const ENTRY_BYTES = 668;
/** Offset of `AppName` (`WCHAR[256]`) inside `RM_PROCESS_INFO`. */
const APP_NAME_OFFSET = 12;
const APP_NAME_CHARS = 256;

type RmStartSession = (handle: unknown, flags: number, key: unknown) => number;
type RmRegisterResources = (
  handle: number,
  count: number,
  files: unknown,
  apps: number,
  appList: unknown,
  services: number,
  serviceList: unknown,
) => number;
type RmGetList = (
  handle: number,
  needed: unknown,
  count: unknown,
  info: unknown,
  reasons: unknown,
) => number;
type RmEndSession = (handle: number) => number;

interface RmSymbols {
  readonly start: RmStartSession;
  readonly register: RmRegisterResources;
  readonly getList: RmGetList;
  readonly end: RmEndSession;
}

let cached: RmSymbols | undefined;
let warned = false;
let rmSessionCounter = 0;

function reportFailure(err: unknown): void {
  if (warned) return;
  warned = true;
  logger.warn(
    `could not identify locking processes through Restart Manager: ${err instanceof Error ? err.message : String(err)}`,
  );
}

/** The Restart Manager binding, opened on first use; undefined when unavailable. */
function openRm(): RmSymbols | undefined {
  if (cached !== undefined) return cached;
  try {
    const symbols = dlopen("rstrtmgr.dll", {
      RmStartSession: {
        args: [FFIType.ptr, FFIType.u32, FFIType.ptr],
        returns: FFIType.u32,
      },
      RmRegisterResources: {
        args: [
          FFIType.u32,
          FFIType.u32,
          FFIType.ptr,
          FFIType.u32,
          FFIType.ptr,
          FFIType.u32,
          FFIType.ptr,
        ],
        returns: FFIType.u32,
      },
      RmGetList: {
        args: [FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
        returns: FFIType.u32,
      },
      RmEndSession: { args: [FFIType.u32], returns: FFIType.u32 },
    }).symbols as unknown as Record<string, unknown>;
    cached = {
      start: symbols.RmStartSession as RmStartSession,
      register: symbols.RmRegisterResources as RmRegisterResources,
      getList: symbols.RmGetList as RmGetList,
      end: symbols.RmEndSession as RmEndSession,
    };
    return cached;
  } catch (err) {
    reportFailure(err);
    return undefined;
  }
}

/** Reads a NUL-terminated UTF-16LE name at `offset`, at most 256 characters. */
function readWideName(buffer: Uint8Array, offset: number): string {
  const view = new DataView(
    buffer.buffer,
    buffer.byteOffset,
    buffer.byteLength,
  );
  let name = "";
  for (let i = 0; i < APP_NAME_CHARS; i += 1) {
    const at = offset + i * 2;
    if (at + 2 > view.byteLength) break;
    const code = view.getUint16(at, true);
    if (code === 0) break;
    name += String.fromCharCode(code);
  }
  return name;
}

/**
 * Identifies the processes locking any of `paths` in a single Restart Manager
 * session. Returns a map from pid to app name (undefined when the process
 * reports none), or undefined when Restart Manager cannot answer.
 */
function rmLockers(
  symbols: RmSymbols,
  paths: readonly string[],
): Map<number, string | undefined> | undefined {
  if (paths.length === 0) return new Map();
  // On x64 a HANDLE is 8 bytes.
  const handleBuffer = new Uint8Array(8);
  // `RmStartSession` takes a 32-WCHAR session key buffer.
  const keyBuffer = new Uint8Array(64);
  const sessionKey = `sf-lock-${process.pid}-${rmSessionCounter++}`;
  for (let i = 0; i < sessionKey.length; i += 1) {
    const code = sessionKey.charCodeAt(i);
    keyBuffer[i * 2] = code & 0xff;
    keyBuffer[i * 2 + 1] = code >> 8;
  }
  if (symbols.start(ptr(handleBuffer), 0, ptr(keyBuffer)) !== 0)
    return undefined;
  const handle = Number(
    new DataView(
      handleBuffer.buffer,
      handleBuffer.byteOffset,
      handleBuffer.byteLength,
    ).getBigUint64(0, true),
  );
  try {
    // Null-terminated UTF-16LE copies of the paths, kept alive for the call.
    const encodedPaths = paths.map((path) => {
      const encoded = new Uint8Array(path.length * 2 + 2);
      for (let i = 0; i < path.length; i += 1) {
        const code = path.charCodeAt(i);
        encoded[i * 2] = code & 0xff;
        encoded[i * 2 + 1] = code >> 8;
      }
      return encoded;
    });
    // Pointer array referencing those copies (Windows pointers are 64-bit).
    const filePointers = new Uint8Array(encodedPaths.length * 8);
    const pointerView = new DataView(filePointers.buffer);
    encodedPaths.forEach((encoded, index) => {
      pointerView.setBigUint64(index * 8, BigInt(ptr(encoded)), true);
    });
    const registerRc = symbols.register(
      handle,
      encodedPaths.length,
      ptr(filePointers),
      0,
      null,
      0,
      null,
    );
    if (registerRc !== 0) return undefined;

    // Probe with no buffer to learn how many processes are locking the files.
    const ERROR_MORE_DATA = 234;
    const needed = new Uint32Array(1);
    const count = new Uint32Array(1);
    const reasons = new Uint32Array(1);
    const probeRc = symbols.getList(
      handle,
      ptr(needed),
      ptr(count),
      null,
      ptr(reasons),
    );
    if (probeRc !== 0 && probeRc !== ERROR_MORE_DATA) return undefined;
    const total = needed[0] ?? 0;
    if (total === 0) return new Map<number, string | undefined>();

    const info = new Uint8Array(total * ENTRY_BYTES);
    count[0] = total;
    const listRc = symbols.getList(
      handle,
      ptr(needed),
      ptr(count),
      ptr(info),
      ptr(reasons),
    );
    if (listRc !== 0) return undefined;

    const infoView = new DataView(
      info.buffer,
      info.byteOffset,
      info.byteLength,
    );
    const lockers = new Map<number, string | undefined>();
    const found = Math.min(count[0] ?? total, total);
    for (let i = 0; i < found; i += 1) {
      const entryOffset = i * ENTRY_BYTES;
      const pid = infoView.getUint32(entryOffset, true);
      const appName = readWideName(info, entryOffset + APP_NAME_OFFSET);
      lockers.set(pid, appName === "" ? undefined : appName);
    }
    return lockers;
  } finally {
    symbols.end(handle);
  }
}

/**
 * The processes locking any of `paths`, each attributed to a locked path, or
 * undefined when Restart Manager cannot answer. A batch session identifies
 * the pids; per-file sessions then attribute them, stopping as soon as every
 * pid maps to a path.
 */
export function windowsLockingProcesses(
  paths: readonly string[],
): LockingProcess[] | undefined {
  const filePaths = paths.filter((path) => {
    try {
      return fs.statSync(path).isFile();
    } catch {
      return false;
    }
  });
  if (filePaths.length === 0) return [];
  const symbols = openRm();
  if (symbols === undefined) return undefined;
  const batch = rmLockers(symbols, filePaths);
  if (batch === undefined) return undefined;
  if (batch.size === 0) return [];

  const unmapped = new Map(batch);
  const lockers: LockingProcess[] = [];
  for (const path of filePaths) {
    if (unmapped.size === 0) break;
    const perFile = rmLockers(symbols, [path]);
    if (perFile === undefined) return undefined;
    for (const [pid, appName] of perFile) {
      const batchName = unmapped.get(pid);
      if (batchName === undefined && !unmapped.has(pid)) continue;
      unmapped.delete(pid);
      const name = appName ?? batchName;
      lockers.push({
        pid,
        lockedPath: path,
        ...(name === undefined ? {} : { appName: name }),
      });
    }
  }
  return lockers;
}

/**
 * Normalizes a directory path for comparison: forward slashes become
 * backslashes, duplicate separators and `.` segments collapse, `..` segments
 * resolve where possible, trailing separators are dropped (except at a
 * root), and the result is lower-cased for Windows' case-insensitive paths.
 */
function normalizeDirPath(dirPath: string): string {
  const slashes = dirPath.replace(/\//g, "\\");
  let prefix = "";
  let rest = slashes;
  if (slashes.startsWith("\\\\")) {
    prefix = "\\\\";
    rest = slashes.replace(/^\\+/, "");
  } else if (/^[a-zA-Z]:/.test(slashes)) {
    prefix = slashes.slice(0, 2);
    rest = slashes.slice(2);
    if (rest.startsWith("\\")) prefix += "\\";
    rest = rest.replace(/^\\+/, "");
  } else if (slashes.startsWith("\\")) {
    prefix = "\\";
    rest = slashes.replace(/^\\+/, "");
  }
  const segments: string[] = [];
  for (const segment of rest.split("\\")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.length > 0 && segments[segments.length - 1] !== "..") {
        segments.pop();
      } else if (prefix === "") {
        segments.push(segment);
      }
      continue;
    }
    segments.push(segment);
  }
  return `${prefix}${segments.join("\\")}`.toLowerCase();
}

/** The file and directory paths produced by {@link splitLockPaths}. */
interface LockPathSplit {
  readonly files: string[];
  readonly dirs: string[];
}

/**
 * Splits `paths` into files and directories. Existing paths are judged by
 * `stat`; paths that cannot be stat'ed (e.g. a missing path that a lock is
 * nevertheless reported against) are judged by shape: a trailing separator
 * means a directory, and otherwise an extensionless final segment means a
 * directory while a dotted final segment means a file.
 */
function splitLockPaths(paths: readonly string[]): LockPathSplit {
  const files: string[] = [];
  const dirs: string[] = [];
  for (const path of paths) {
    let isFile: boolean | undefined;
    let isDir: boolean | undefined;
    try {
      const stat = fs.statSync(path);
      isFile = stat.isFile();
      isDir = stat.isDirectory();
    } catch {
      // Unknown path: judge by trailing separator or extensionless tail.
      if (path.endsWith("\\") || path.endsWith("/")) {
        isDir = true;
      } else {
        const tail = path.split(/[\\/]/).pop() ?? "";
        const dot = tail.lastIndexOf(".");
        if (dot <= 0 || dot === tail.length - 1) isDir = true;
        else isFile = true;
      }
    }
    if (isDir) dirs.push(path);
    else if (isFile) files.push(path);
    else files.push(path);
  }
  return { files, dirs };
}

/**
 * Whether a normalized cwd is a normalized directory itself or inside it.
 * The descendant check uses the directory plus a trailing-separator
 * boundary (unless the directory already ends with a separator, as a root
 * does), so a sibling sharing a name prefix, such as `c:\work-other` for
 * `c:\work`, does not match.
 */
function cwdIsDirOrInside(
  normalizedCwd: string,
  normalizedDir: string,
): boolean {
  if (normalizedCwd === normalizedDir) return true;
  const prefix = normalizedDir.endsWith("\\")
    ? normalizedDir
    : `${normalizedDir}\\`;
  return normalizedCwd.startsWith(prefix);
}

/** `path` with trailing separators removed; a lone root is left intact. */
function trimTrailingSeparators(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  if (trimmed === "") return path;
  if (/^[a-zA-Z]:$/.test(trimmed)) return `${trimmed}\\`;
  return trimmed;
}

/**
 * Identifies holders of directory locks by process working directory: a pid
 * is a locker of a directory when the cwd read from its PEB (see
 * {@link windowsCwdOf}) normalizes to that directory or to a path inside
 * it. Our own pid is never reported. Returns undefined when the cwd reader
 * is unavailable, so callers can tell "cannot answer" apart from "no holder
 * found". An exact cwd match reports the probed directory as the locked
 * path; a cwd inside a probed directory reports the process's own cwd,
 * trimmed of trailing separators, instead.
 */
function cwdLockersForDirs(
  dirs: readonly string[],
  pids: readonly number[],
): LockingProcess[] | undefined {
  if (dirs.length === 0) return [];
  if (openCwdSymbols() === undefined) return undefined;
  const wanted = dirs.map((dir) => ({
    dir,
    normalized: normalizeDirPath(dir),
  }));
  const lockers: LockingProcess[] = [];
  const seen = new Set<number>();
  for (const pid of pids) {
    if (pid === process.pid || seen.has(pid)) continue;
    seen.add(pid);
    const cwd = windowsCwdOf(pid);
    if (cwd === undefined) continue;
    const normalizedCwd = normalizeDirPath(cwd);
    const exact = wanted.find((entry) => entry.normalized === normalizedCwd);
    if (exact !== undefined) {
      lockers.push({ pid, lockedPath: exact.dir });
      continue;
    }
    const inside = wanted.find((entry) =>
      cwdIsDirOrInside(normalizedCwd, entry.normalized),
    );
    if (inside !== undefined) {
      lockers.push({
        pid,
        lockedPath: trimTrailingSeparators(cwd.trim()),
      });
    }
  }
  return lockers;
}

/**
 * The processes locking any of `paths`: Restart Manager identifies holders
 * of files, and PEB cwd matching identifies holders of directories, over
 * the candidate `pids` (directory lockers are only sought when `pids` are
 * defined). Results merge by pid with the Restart Manager (file) entry
 * winning. Undefined only when neither source can answer.
 */
export function windowsLockingProcessesComposite(
  paths: readonly string[],
  pids: readonly number[] | undefined,
): LockingProcess[] | undefined {
  if (paths.length === 0) return [];
  const { files, dirs } = splitLockPaths(paths);
  const fileLockers =
    files.length > 0 ? windowsLockingProcesses(files) : undefined;
  const dirLockers =
    dirs.length > 0 && pids !== undefined
      ? cwdLockersForDirs(dirs, pids)
      : undefined;
  if (fileLockers === undefined && dirLockers === undefined) return undefined;
  const byPid = new Map<number, LockingProcess>();
  for (const locker of fileLockers ?? []) byPid.set(locker.pid, locker);
  for (const locker of dirLockers ?? []) {
    if (!byPid.has(locker.pid)) byPid.set(locker.pid, locker);
  }
  return [...byPid.values()];
}
